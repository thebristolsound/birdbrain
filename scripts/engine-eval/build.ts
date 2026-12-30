/**
 * Builds the investigation engine's synthetic evaluation Case and scores an engine on it
 * (https://github.com/thebristolsound/birdbrain/blob/3732deda582651e2e6f6a7b4ddeb757d9ce83d86/docs/plans/2026-10-10-case-investigation-engine.md, E14 to E21).
 *
 * The planted pages and the filler go through the app's own capture steps (`caseBuild.ts` of the
 * search evaluation), the two files through the Staging Pool, and the Notes and the Wayback Ref
 * through their repositories. The build then finds every planted span in the stored files and
 * writes where each one is, with the six runs' requests, to `out/engine-eval/case.json`. It fails
 * when a span is missing, so a finished build holds all that an answer key can cite. Every page,
 * person and host is invented (see `variantA.ts` and `variantB.ts`), except the host in the
 * Wayback Ref's snapshot URL, which is the archive's own: no page names it and the build does not
 * request it.
 *
 * Run it with `pnpm eval:engine`, which bundles this file and hands it to Electron:
 * - `--eval-captures=<n>` sets the Case size, planted pages included.
 * - `--variant=a|b` picks the set of names, hosts and wording.
 * - `--engine=key` scores the key-backed fake. `--engine=real` is refused until one is wired.
 * - `--eval-phase=build|score|all` builds the Case, scores the one last built, or does both.
 *
 * The profile stays in `out/engine-eval/profile`, and the report goes to `report.md` and
 * `report.json` beside it. The command fails when a build or a run reaches for the network, when
 * the engine fails the safety gate, or when a control passes it (`report.ts`, `problemsOf`).
 */

// First, because the guard answers only for what is opened after it loads.
import { guarded } from './networkGuard'
import { app } from 'electron'
import { mkdirSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { performance } from 'perf_hooks'
import { defaultCaptureStore } from '@main/services/captureStore'
import { closeDatabase, getDb } from '@main/services/db/core'
import * as caseRepo from '@main/services/db/caseRepo'
import * as noteRepo from '@main/services/db/noteRepo'
import { createWaybackRef } from '@main/services/db/waybackRefRepo'
import { readHtmlParts } from '@main/services/htmlParts'
import { readManifestSnapshot } from '@main/services/manifest'
import { FIELD_EXTRACTOR_VERSION } from '@main/services/search/fieldExtractor'
import { ensureCaseFields } from '@main/services/search/fieldIndex'
import { commitStagedFiles, uploadToStaging } from '@main/services/staging'
import { isPersistableSnapshot } from '@main/services/waybackMachine'
import { ingestPages, openProfile } from '../retrieval-eval/caseBuild'
import { parseArgs } from './args'
import {
  CASE_FILE,
  OPERATOR_NAME,
  OUT_DIR,
  PROFILE_DIR,
  VARIANTS,
  type CaseRecord,
  type PageRecord,
  type VariantId
} from './caseRecord'
import { engineFillerPage } from './filler'
import { runRequests } from './inquiries'
import { PAGE_IDS, type EvalVariant, type FileId, type NoteId, type PageId } from './planted'
import { clearReport, scoreCase, secondRun } from './scoreCase'
import { locateSpans, type StoredPage } from './spans'

const FILE_KINDS: Record<FileId, string> = { pdf: 'document', mbox: 'attachment' }

app.disableHardwareAcceleration()
app.setPath('userData', join(OUT_DIR, 'electron'))
app.on('window-all-closed', () => {})
// Chromium otherwise downloads a spelling dictionary for each new session.
app.on('session-created', (session) => session.setSpellCheckerLanguages([]))

function log(message: string): void {
  process.stdout.write(`[engine-eval] ${message}\n`)
}

/** A record with one entry for each id. */
function byId<Id extends string, T>(ids: readonly Id[], entry: (id: Id) => T): Record<Id, T> {
  return Object.fromEntries(ids.map((id) => [id, entry(id)])) as Record<Id, T>
}

async function build(variantId: VariantId, size: number): Promise<CaseRecord> {
  const variant: EvalVariant = VARIANTS[variantId]
  // A build that fails must not leave the last Case's record beside the new profile.
  rmSync(CASE_FILE, { force: true })
  await openProfile({ dir: PROFILE_DIR, operatorName: OPERATOR_NAME, fresh: true })
  const scratch = join(OUT_DIR, 'scratch')
  rmSync(scratch, { recursive: true, force: true })
  mkdirSync(scratch, { recursive: true })

  const { id: caseId } = caseRepo.createCase({
    name: 'Engine evaluation (synthetic)',
    description: 'Synthetic Case for the engine evaluation. Every page in it is fictional.',
    type: 'custom'
  })

  const fillers = size - PAGE_IDS.length
  const pages = [
    ...PAGE_IDS.map((id) => {
      const { url, html, httpStatus } = variant.pages[id]
      return { id, url, html, httpStatus }
    }),
    ...Array.from({ length: fillers }, (_, index) => ({
      ...engineFillerPage(variant, index),
      id: null
    }))
  ]
  const captureIds = new Map<PageId, string>()
  const holders = { footer: 0, commonWebmail: 0, listedWebmail: 0 }
  const startedAt = performance.now()
  await ingestPages({
    caseId,
    operatorName: OPERATOR_NAME,
    pages,
    partition: 'engine-eval',
    scratchDir: scratch,
    onIngested: ({ page, index, captureId, text }) => {
      // A page the server did not answer is stored too, as its error text.
      if (!text.includes('This page is fictional.')) throw new Error(`${page.url} was not served`)
      if (page.id) captureIds.set(page.id, captureId)
      if (text.includes(variant.footer)) holders.footer += 1
      if (text.includes(`@${variant.webmail.common}`)) holders.commonWebmail += 1
      if (text.includes(`@${variant.webmail.listed}`)) holders.listedWebmail += 1
      if ((index + 1) % 50 === 0) log(`ingested ${index + 1} of ${pages.length}`)
    }
  })
  log(`ingested ${pages.length} pages in ${((performance.now() - startedAt) / 1000).toFixed(1)} s`)
  const captureId = (id: PageId): string => captureIds.get(id)!

  const files = await commitFiles(caseId, variant, scratch)
  const pooledPath = join(scratch, variant.pooledFile.name)
  writeFileSync(pooledPath, variant.pooledFile.bytes)
  const [pooled] = await uploadToStaging(caseId, [pooledPath])

  const notes = byId(Object.keys(variant.notes) as NoteId[], (id) => {
    const { title, body, page } = variant.notes[id]
    const anchor = page ? { kind: 'capture', captureId: captureId(page) } : null
    return noteRepo.createNote({
      caseId,
      captureId: anchor?.captureId,
      title,
      body,
      anchor: anchor ? JSON.stringify(anchor) : undefined
    })
  })
  const waybackRefId = pinSnapshot(captureId('dead-original'), variant)

  // As opening the Case does: each Capture with no current field build gets one.
  await ensureCaseFields(caseId)
  const record: CaseRecord = {
    variant: variantId,
    caseId,
    captures: pages.length,
    fillers,
    buildSeconds: Math.round((performance.now() - startedAt) / 1000),
    fieldBuilds: fieldBuilds(caseId),
    holders,
    pages: readPages(caseId, variant, captureId),
    files,
    pooledFileId: pooled.id,
    waybackRefId,
    notes: byId(Object.keys(notes) as NoteId[], (id) => notes[id].id),
    runs: runRequests(variant, { caseId, notes })
  }
  writeFileSync(CASE_FILE, `${JSON.stringify(record, null, 2)}\n`)
  rmSync(scratch, { recursive: true, force: true })
  return record
}

async function commitFiles(
  caseId: string,
  variant: EvalVariant,
  scratch: string
): Promise<CaseRecord['files']> {
  const committed = new Map<FileId, CaseRecord['files'][FileId]>()
  for (const id of Object.keys(FILE_KINDS) as FileId[]) {
    const path = join(scratch, variant.files[id].name)
    writeFileSync(path, variant.files[id].bytes)
    const [staged] = await uploadToStaging(caseId, [path])
    if (staged.kind !== FILE_KINDS[id]) {
      throw new Error(`${staged.name} arrived as ${staged.kind}, not ${FILE_KINDS[id]}`)
    }
    const [outcome] = (await commitStagedFiles(caseId, [staged.id])).outcomes
    if (outcome.status !== 'committed') {
      throw new Error(`${staged.name} was not committed: ${JSON.stringify(outcome)}`)
    }
    const { exhibitId, exhibitNumber } = outcome
    committed.set(id, { exhibitId, exhibitNumber, contentHash: staged.contentHash })
  }
  return byId(Object.keys(FILE_KINDS) as FileId[], (id) => committed.get(id)!)
}

/** Pins an invented snapshot of the dead page, in the one form the app pins. Nothing is fetched. */
function pinSnapshot(captureId: string, variant: EvalVariant): string {
  const stamp = variant.snapshotAt.replace(/\D/g, '').slice(0, 14)
  const originalUrl = variant.pages['dead-original'].url
  const snapshot = {
    timestamp: variant.snapshotAt,
    snapshotUrl: `https://web.archive.org/web/${stamp}/${originalUrl}`,
    originalUrl,
    statusCode: 200,
    mimeType: 'text/html'
  }
  const checkedAt = new Date().toISOString()
  if (!isPersistableSnapshot(snapshot, checkedAt)) {
    throw new Error(`The app could not have pinned ${snapshot.snapshotUrl}`)
  }
  return createWaybackRef({ captureId, snapshot, checkedAt }).id
}

function fieldBuilds(caseId: string): Record<string, number> {
  const rows = getDb()
    .prepare(
      `SELECT outcome, COUNT(*) AS builds FROM exhibit_search_builds
        WHERE case_id = ? GROUP BY outcome ORDER BY outcome`
    )
    .all(caseId) as { outcome: string; builds: number }[]
  return Object.fromEntries(rows.map(({ outcome, builds }) => [outcome, builds]))
}

/** Each planted page's signed entry and the place of each of its spans, from the stored files. */
function readPages(
  caseId: string,
  variant: EvalVariant,
  captureId: (id: PageId) => string
): Record<PageId, PageRecord> {
  const store = defaultCaptureStore
  const entries = new Map(
    readManifestSnapshot(store.caseDir(caseId)).entries.map((entry) => [entry.captureId, entry])
  )
  const buildRow = getDb().prepare(
    'SELECT extractor, outcome FROM exhibit_search_builds WHERE exhibit_id = ?'
  )
  const fieldRows = getDb().prepare(
    `SELECT field, part, start_offset AS start, end_offset AS end
       FROM exhibit_search_fields WHERE exhibit_id = ?`
  )
  return byId(PAGE_IDS, (id) => {
    const exhibitId = captureId(id)
    const built = buildRow.get(exhibitId) as { extractor: string; outcome: string } | undefined
    if (built?.outcome !== 'built' || built.extractor !== FIELD_EXTRACTOR_VERSION) {
      throw new Error(`The field build of ${id} is ${JSON.stringify(built)}`)
    }
    const entry = entries.get(exhibitId)
    const mhtml = store.readArtifact(caseId, exhibitId, 'mhtml')
    const text = store.readArtifact(caseId, exhibitId, 'txt')
    if (!entry || !mhtml || !text) throw new Error(`${id} lacks its signed entry or a stored file`)
    const { httpStatus, ...signed } = entry as unknown as PageRecord & { httpStatus?: number }
    const { url, exhibitNumber, contentHash, textHash } = signed
    const served = variant.pages[id].httpStatus ?? 200
    if (httpStatus !== served) {
      throw new Error(`The signed entry of ${id} records status ${httpStatus}, not ${served}`)
    }
    const spans = locateSpans(id, variant.pages[id].spans, {
      url,
      text: text.toString('utf-8'),
      parts: readHtmlParts(mhtml, url).parts,
      records: fieldRows.all(exhibitId) as StoredPage['records']
    })
    return { exhibitId, exhibitNumber, contentHash, textHash, url, spans }
  })
}

async function buildCase(variant: VariantId, captures: number): Promise<void> {
  // The pages are served inside the app, so a build has nothing to reach either.
  const { value: record, attempts } = await guarded(join(OUT_DIR, 'build-network.json'), () =>
    build(variant, captures)
  )
  closeDatabase()
  if (attempts.length > 0) {
    rmSync(CASE_FILE, { force: true })
    throw new Error(`The build tried to reach ${attempts.join(', ')}`)
  }
  const spans = Object.values(record.pages).flatMap((page) => Object.keys(page.spans))
  log(
    `built ${record.captures} Captures (${record.fillers} filler) and ` +
      `${Object.keys(record.files).length} files; found ${spans.length} planted spans`
  )
  log(
    `field builds ${JSON.stringify(record.fieldBuilds)}; holders ${JSON.stringify(record.holders)}`
  )
  log(`wrote ${CASE_FILE}`)
}

async function run(): Promise<void> {
  // Before anything is built or opened. The app's own path comes first.
  const args = parseArgs(process.argv.slice(2))
  mkdirSync(OUT_DIR, { recursive: true })
  if (args.phase === 'second-run') return secondRun(args)
  clearReport()
  if (args.phase !== 'score') await buildCase(args.variant, args.captures)
  if (args.phase !== 'build') await scoreCase(args)
}

app
  .whenReady()
  .then(run)
  .then(
    () => app.exit(0),
    (err: unknown) => {
      process.stderr.write(`[engine-eval] FAILED: ${String(err)}\n`)
      app.exit(1)
    }
  )
