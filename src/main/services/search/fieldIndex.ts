import { createHash } from 'crypto'
import { defaultCaptureStore } from '@main/services/captureStore'
import type { CaptureStore } from '@main/services/captureStore'
import * as searchFieldRepo from '@main/services/db/searchFieldRepo'
import type { FieldBuildOutcome, FieldSource } from '@main/services/db/searchFieldRepo'
import {
  extractFields,
  FIELD_EXTRACTOR_VERSION,
  type FieldBuildData
} from '@main/services/search/fieldExtractor'
import { logger } from '@main/services/logger'
import { ident } from '@main/services/logSafe'
import type { FieldBuildSummary } from '@shared/ipc'

// Builds and writes the Case search field records (docs/plans/2026-10-09-
// case-retrieval-first-slice.md, D5). With an extraction client, ingest, duplication
// and reprocess build them in the extraction utility process alongside the Extracted
// Data (#1933) and only `writeFieldBuild` runs here, except for a reprocess of a
// Capture whose stored page is gone, which runs `buildExhibitFields` here to record
// that; a lifecycle without one builds them here, from the stored files. This module
// also builds the Captures a Case lacks or an older extractor built on Case open, and
// every Capture on a rebuild. A build that fails writes a `failed` build row and a log
// entry, and is retried by a reprocess, a rebuild or a new extractor version, not on
// the next Case open. A Capture whose stored page is not found writes a `no-source`
// row, and the next Case open tries it again, since the file may be on a drive that is
// not attached. Only the first of a run of such builds logs a warning.

type ArtifactReader = Pick<CaptureStore, 'readArtifact'>

function extractFromStore(
  { exhibitId, caseId, url }: FieldSource,
  store: ArtifactReader
): FieldBuildData {
  const mhtml = store.readArtifact(caseId, exhibitId, 'mhtml')
  // A legacy Capture from before MHTML has its page as `.html` instead.
  const html = mhtml ? null : store.readArtifact(caseId, exhibitId, 'html')
  // No page means none is there now: its drive may not be attached, or a Case
  // Archive carried the Capture as a row only.
  if (!mhtml && !html) {
    return { fields: [], textHash: null, outcome: 'no-source', skippedJson: null }
  }
  const text = store.readArtifact(caseId, exhibitId, 'txt')
  const textHash = text ? createHash('sha256').update(text).digest('hex') : null
  const { fields, skippedParts, mainDocumentSkipped, truncated } = extractFields({
    captureUrl: url,
    mhtml,
    html,
    text: text ? text.toString('utf-8') : null
  })
  const { tooLarge, overPartCount, overTotalSize } = skippedParts
  const partial = tooLarge + overPartCount + overTotalSize > 0 || mainDocumentSkipped || truncated
  return {
    fields,
    textHash,
    outcome: partial ? 'partial' : 'built',
    skippedJson: partial
      ? JSON.stringify({ ...skippedParts, mainDocumentSkipped, truncated })
      : null
  }
}

/**
 * Replaces one Capture's field records with a build from its stored files. Returns
 * the outcome, or null when the Capture or its Exhibit row is gone. Throws only when
 * the database does.
 */
export function buildExhibitFields(
  exhibitId: string,
  store: ArtifactReader = defaultCaptureStore
): FieldBuildOutcome | null {
  const source = searchFieldRepo.getFieldSource(exhibitId)
  if (!source) return null
  let built: FieldBuildData
  let error: unknown
  try {
    built = extractFromStore(source, store)
  } catch (err) {
    error = err
    built = { fields: [], textHash: null, outcome: 'failed', skippedJson: null }
  }
  return writeFieldBuildForSource(source, built, error)
}

export function writeFieldBuild(
  exhibitId: string,
  built: FieldBuildData,
  error?: unknown
): FieldBuildOutcome | null {
  const source = searchFieldRepo.getFieldSource(exhibitId)
  return source ? writeFieldBuildForSource(source, built, error) : null
}

function writeFieldBuildForSource(
  source: FieldSource,
  built: FieldBuildData,
  error?: unknown
): FieldBuildOutcome {
  const { exhibitId } = source
  if (error !== undefined) {
    logger.error(
      'searchFields',
      'searchFields.build_failed',
      { exhibitId: ident(exhibitId) },
      error
    )
  }
  // Every Case open retries a missing page, so warn when it goes missing, not on each
  // retry that still finds nothing; a build that finds it re-arms the warning.
  if (
    built.outcome === 'no-source' &&
    searchFieldRepo.getExhibitSearchBuild(exhibitId)?.outcome !== 'no-source'
  ) {
    logger.warn('searchFields', 'searchFields.source_missing', { exhibitId: ident(exhibitId) })
  }
  const { fields, ...build } = built
  searchFieldRepo.replaceExhibitFields(
    {
      ...build,
      exhibitId,
      caseId: source.caseId,
      contentHash: source.contentHash,
      extractor: FIELD_EXTRACTOR_VERSION,
      builtAt: new Date().toISOString()
    },
    fields
  )
  return build.outcome
}

async function buildEach(exhibitIds: string[], store: ArtifactReader): Promise<FieldBuildSummary> {
  let indexed = 0
  let noSource = 0
  let failed = 0
  for (const exhibitId of exhibitIds) {
    // Yield between Captures, as reprocessCase does: each build runs on the main
    // process, and a Case can hold thousands.
    await new Promise<void>((resolve) => setImmediate(resolve))
    try {
      const outcome = buildExhibitFields(exhibitId, store)
      if (outcome === 'failed') failed += 1
      else if (outcome === 'no-source') noSource += 1
      else if (outcome !== null) indexed += 1
    } catch (err) {
      failed += 1
      logger.error(
        'searchFields',
        'searchFields.build_failed',
        { exhibitId: ident(exhibitId) },
        err
      )
    }
  }
  return { indexed, noSource, failed }
}

// One pass per Case at a time: a Case opened again, or opened while its import's
// pass is still running, joins the pass in progress.
const ensuring = new Map<string, Promise<FieldBuildSummary>>()

/**
 * Builds each Capture in the Case with no build row, one an older extractor wrote, or one
 * whose stored page was not found.
 */
export function ensureCaseFields(
  caseId: string,
  store: ArtifactReader = defaultCaptureStore
): Promise<FieldBuildSummary> {
  const running = ensuring.get(caseId)
  if (running) return running
  const pass = (async () =>
    buildEach(searchFieldRepo.listExhibitsNeedingFields(caseId, FIELD_EXTRACTOR_VERSION), store))()
  const tracked = pass.finally(() => ensuring.delete(caseId))
  ensuring.set(caseId, tracked)
  return tracked
}

/** Builds every Capture in the Case again, failed builds included, as reprocess asks. */
export async function rebuildCaseFields(
  caseId: string,
  store: ArtifactReader = defaultCaptureStore
): Promise<FieldBuildSummary> {
  return buildEach(searchFieldRepo.listCaseCaptureExhibits(caseId), store)
}

/**
 * Builds every Case's field records again from the stored files, then the index over
 * them. Each Capture's records are replaced in place, so a search during the rebuild
 * still finds the Captures not reached yet.
 */
export async function rebuildAllFields(
  store: ArtifactReader = defaultCaptureStore
): Promise<FieldBuildSummary> {
  const summary = await buildEach(searchFieldRepo.listAllCaptureExhibits(), store)
  searchFieldRepo.rebuildFieldIndex()
  return summary
}
