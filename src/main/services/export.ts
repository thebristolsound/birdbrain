import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'fs'
import { createHash } from 'crypto'
import { tmpdir } from 'os'
import { join } from 'path'
import * as caseRepo from '@main/services/db/caseRepo'
import * as captureRepo from '@main/services/db/captureRepo'
import { listExhibits } from '@main/services/db/exhibitRepo'
import {
  exhibitCitationResolver,
  listCaseMembers,
  type ExhibitCitationResolver
} from '@main/services/db/caseMemberRepo'
import { listDerivedFilesForCase } from '@main/services/db/derivedFileRepo'
import { logUnrecovered, restoreDerivedFiles } from '@main/services/derivedFileRecovery'
import { verifyCaseDerivedFiles, verifyExhibit } from '@main/services/exhibits'
import * as noteRepo from '@main/services/db/noteRepo'
import { casePins } from '@main/services/db/pinNoteRepo'
import * as waybackRefRepo from '@main/services/db/waybackRefRepo'
import { ensureCaseDir, getStorageRoot } from '@main/services/storage'
import { defaultCaptureStore, STAGING_SUBDIRECTORY } from '@main/services/captureStore'
import { IpcFailure } from '@main/ipcWrap'
import { pinsIncluded, type AnnotationGroup } from '@shared/annotationGroups'
import {
  acceptedEntries,
  acquiredIds,
  confirmedIdResolver,
  type CaptureLifecycle
} from '@main/services/captureLifecycle'
import {
  getAnnotationsByAuthor,
  getImageAnnotationsByAuthor,
  listAnnotatedCaptureIds,
  listAnnotatedImageIds,
  type AuthorAnnotations
} from '@main/services/annotations'
import {
  annotateScreenshot,
  covers,
  imageMayHoldRedaction,
  mayHoldRedaction,
  planAnnotations,
  redactImage,
  summarizeAnnotations,
  undrawnOnImage,
  type RedactedImage
} from '@main/services/reportAnnotations'
import { THUMBNAIL_DERIVATION } from '@main/services/exhibitBackfill'
import { getSettings } from '@main/services/settings'
import { getInstallationId } from '@main/services/installationId'
import { getPublicKeyPem } from '@main/services/signingKey'
import {
  appendManifestEntry,
  createArtifactAccumulator,
  importEntriesOf,
  initManifest,
  readCaseChains,
  MIN_READER_SCHEMA_VERSION,
  packageHash as computePackageHash,
  readChainFileSnapshots,
  readEntries,
  readEntriesStrict,
  readManifestSnapshot,
  readSharedCaseSnapshot,
  rollbackManifestEntry
} from '@main/services/manifest'
import { buildTrustedTimeIndex } from '@main/services/trustedTime'
import type {
  ArtifactAccumulator,
  ChainFileSnapshot,
  ExportVerificationResult,
  HashedZipSource,
  ManifestSnapshot,
  SharedCaseSnapshot
} from '@main/services/manifest'
import { writeStoredZip } from '@main/services/zip'
import { documentFile, readPackageFile } from '@main/services/packageFile'
import {
  buildTrustedTimeIndexFromEntries,
  entryTimeLimitsFromEntries,
  extractTimestampTokenCertificatesPem,
  listedServicesIn,
  SHARED_CASE_SCHEMA_VERSION,
  verifyManifestChainText
} from '@shared/verify'
import type { EntryTimeLimit, SharedCaseMember } from '@shared/verify'
import { KNOWN_TSA_SERVICES } from '@shared/verify/tsaServices'
import { PACKAGE_ROOT_FILES } from '../../packages/evidence-package-layout/index'
import {
  decidePackageContents,
  readOnce,
  type DerivedFileContents,
  type PackageByteSource,
  type PackageContents,
  type PackageFile
} from '../../packages/evidence-package-contents/index'
import type { TrustedTimeResult } from '@shared/verify'
import {
  buildCertification,
  type CertificationCaptureInput,
  type SigningKeyRange
} from '@main/services/certification'
import { resolveToolVersion } from '@main/services/toolVersion'
import {
  buildReportParts,
  holdsCompanionCapture,
  resolveCaptureEngineFacts,
  resolveLinkSources
} from '@main/services/reportHtml'
import type {
  CaptureEngineEntry,
  EntrySignatureStatus,
  ExportDerivedFile,
  ExportFileExhibit,
  ExportSharedCase,
  ExportSharedCaseMember,
  LinkSourceEntry,
  ReportData
} from '@main/services/reportHtml'
import { buildVerifyRunbook } from '@main/services/verifyRunbook'
import { VERIFY_SCRIPT } from '@main/services/verifyScript'
import { EVIDENCE_INDEX_SCHEMA_VERSION, WORKING_COPY_MARKER_FILENAME } from '@shared/schemas'
import { MANIFEST_FILENAME, MANIFEST_SCHEMA_VERSION } from '@shared/constants'
import { extractNoteMentions } from '@shared/noteDoc'
import type {
  Capture,
  DeletedCaptureSite,
  DeletedCaptureSummary,
  DerivedFile,
  Exhibit,
  ExhibitVerification,
  ExportContentsSummary,
  ExportDialogPreflight,
  ExportOptions,
  ExportPreflight,
  FileTally,
  HashVerification,
  AnnotationPin,
  Note,
  TrustedTime,
  UndrawnAgreement,
  UndrawnAnnotation,
  UndrawnCapture,
  WaybackRef
} from '@shared/types'

// The report renderer owns this shape. Aliasing rather than restating it keeps
// the two from drifting apart, since every field here exists to be rendered.
type ExportData = ReportData

/**
 * Every entry the package vouches for: the local chain's, and in a Shared Case
 * the accepted entries of every other member and lineage chain. A remote
 * Exhibit's trusted time and entry signature are its author's, read from its
 * author's chain exactly as the package verifier reads them.
 */
function caseEntriesOf(
  manifest: ManifestSnapshot,
  sharedCase: SharedCaseSnapshot
): Record<string, unknown>[] {
  const verification = sharedCase.verification
  if (!verification) return manifest.entries
  const remote = [...verification.entries]
    .filter(([id]) => id !== verification.localInstallationId)
    .flatMap(([, accepted]) => accepted)
  return [...manifest.entries, ...remote]
}

/**
 * The capture engine's fields per Capture, from the snapshot the package is
 * built from. The local chain is verified over that same read, so no earlier
 * verification of a separate read vouches for values written in between.
 * Another member's entries are the accepted entries of a chain the Shared Case
 * walk verified (caseEntriesOf). A Duplicate's source is looked up in every
 * verified chain, because a member can duplicate another member's Capture.
 */
export function resolveExportCaptureEngine(
  manifest: ManifestSnapshot,
  sharedCase: SharedCaseSnapshot
): Map<string, CaptureEngineEntry> {
  const localVerified = verifyManifestChainText(manifest.jsonl.toString('utf-8'), {
    publicKeyPem: getPublicKeyPem()
  }).valid
  const remote = caseEntriesOf(manifest, sharedCase).slice(manifest.entries.length)
  return new Map([
    ...resolveCaptureEngineFacts(manifest.entries, localVerified, [...remote, ...manifest.entries]),
    ...resolveCaptureEngineFacts(
      remote,
      true,
      localVerified ? [...manifest.entries, ...remote] : remote
    )
  ])
}

/**
 * A link Capture's source per Capture (ADR-0040), from the same snapshot and over the same
 * chain verdicts as resolveExportCaptureEngine, so a row edit never reaches the report.
 */
export function resolveExportLinkSources(
  manifest: ManifestSnapshot,
  sharedCase: SharedCaseSnapshot
): Map<string, LinkSourceEntry> {
  const localVerified = verifyManifestChainText(manifest.jsonl.toString('utf-8'), {
    publicKeyPem: getPublicKeyPem()
  }).valid
  const remote = caseEntriesOf(manifest, sharedCase).slice(manifest.entries.length)
  return new Map([
    ...resolveLinkSources(manifest.entries, localVerified),
    ...resolveLinkSources(remote, true)
  ])
}

function exportSharedCaseMember(member: SharedCaseMember): ExportSharedCaseMember {
  const { installationId, memberCode, operatorName, role, revokedAt } = member
  return { installationId, memberCode, operatorName, role, revoked: revokedAt !== undefined }
}

/**
 * The Shared Case the export states, from the walk over the snapshot it
 * encloses. Null for a Case never shared or forked, which keeps its documents
 * and index exactly as they were before Shared Cases. `inExport` says which
 * Exhibits the export's scope holds.
 */
export function resolveExportSharedCase(
  sharedCase: SharedCaseSnapshot,
  inExport: (exhibitId: string) => boolean
): ExportSharedCase | null {
  const verification = sharedCase.verification
  if (!verification) return null
  const citationByExhibitId = new Map(
    [...verification.citations.values()].map((c) => [c.exhibitId, c.citation])
  )
  return {
    verified: verification.valid,
    finding: verification.reason ?? null,
    members: verification.members.map(exportSharedCaseMember),
    lineage: verification.lineage.map(({ sourceCaseId, members }) => ({
      sourceCaseId,
      members: members.map(exportSharedCaseMember)
    })),
    exclusions: verification.exclusions.map((exclusion) => ({
      exhibitId: exclusion.exhibitId,
      citation: citationByExhibitId.get(exclusion.exhibitId) ?? null,
      authorInstallationId: exclusion.authorInstallationId,
      excludedBy: exclusion.operatorName,
      excludedAt: exclusion.timestamp,
      manifestIndex: exclusion.index,
      reason: exclusion.reason ?? null,
      sourceCaseId: exclusion.sourceCaseId ?? null,
      inExport: inExport(exclusion.exhibitId)
    })),
    chainPaths: sharedCase.chains.map((chain) => chain.path)
  }
}

interface ManifestTimestampEntry {
  [key: string]: unknown
  index: number
  type: 'timestamp'
  captureContentHash: string
  tsaToken?: string
}

export async function verifyCaptures(
  captures: Capture[],
  captureLifecycle: CaptureLifecycle,
  onItem?: (done: number, total: number) => void
): Promise<HashVerification[]> {
  const results: HashVerification[] = []
  for (const [index, capture] of captures.entries()) {
    // Delegate to the MHTML-aware pipeline so export-time verification matches the
    // badge's manual flow: streams bytes, checks the manifest chain, and persists
    // the outcome back onto the capture row.
    results.push(await captureLifecycle.verify(capture.id))
    onItem?.(index + 1, captures.length)
  }
  return results
}

/**
 * The one trusted-time resolution an export gets: the summary counts and the
 * per-capture rows printed beneath them, produced in a single pass over a single
 * index (#492).
 *
 * They are two views of one resolution because resolving twice is what let them
 * contradict each other — the timestamp worker appends to the manifest at any
 * moment, so two reads taken either side of an await can disagree about the same
 * capture, and the document then claims "0 remaining captures (1 pending)" above
 * a timestamped row.
 *
 * The captures.trustedTimeStatus mirror feeds neither view: it is rebuildable
 * state that can disagree with the tokens actually retained. A capture absent
 * from the index resolves 'none' — the honest floor, not whatever the mirror
 * last held.
 *
 * `byContentHash` is keyed by content hash, which is what the trusted-time index
 * carries; `byCaptureId` re-keys the same result objects by capture id. Whole
 * objects, not just `.trustedTime`: `stampFor` has already parsed the TSA name
 * and asserted time out of the token, and dropping them makes a stamped row
 * print the two fallback phrases of trustedTimeDisclosure.ts in place of both.
 */
export interface ExportTrustedTime {
  preflight: ExportPreflight
  byCaptureId: Map<string, TrustedTimeResult>
}

const UNSTAMPED: TrustedTimeResult = { trustedTime: 'none' }

// Placeholder for the window inside generateReport between building ExportData
// and resolving the real counts from the manifest snapshot, which happens before
// anything reads them. The zeroes are NOT a safe default: rendered by mistake
// they read as a case with nothing to disclose, which is the opposite of the
// truth. So nothing counts a disclosure from this — report.html folds every
// figure it prints out of its own rows, and evidence.json's warnings block is
// the only reader left.
const UNRESOLVED_PREFLIGHT: ExportPreflight = {
  captureCount: 0,
  stampedCaptureCount: 0,
  unstampedCaptureCount: 0,
  pendingCaptureCount: 0,
  noneCaptureCount: 0
}

export function resolveExportTrustedTime(
  captures: Capture[],
  byContentHash: Map<string, TrustedTimeResult>
): ExportTrustedTime {
  const counts: Record<TrustedTime, number> = { rfc3161: 0, pending: 0, none: 0 }
  const byCaptureId = new Map<string, TrustedTimeResult>()

  for (const capture of captures) {
    const resolved = byContentHash.get(capture.hash) ?? UNSTAMPED
    counts[resolved.trustedTime]++
    byCaptureId.set(capture.id, resolved)
  }

  return {
    preflight: {
      captureCount: captures.length,
      stampedCaptureCount: counts.rfc3161,
      unstampedCaptureCount: counts.pending + counts.none,
      pendingCaptureCount: counts.pending,
      noneCaptureCount: counts.none
    },
    byCaptureId
  }
}

/**
 * The time each exported Capture with no token of its own had its Manifest
 * Entry signed no earlier than (#798), keyed by row id. Each chain is read on
 * its own: the limit comes from the chain that holds the Capture's entry, and a
 * token in another member's chain gives none. The local chain is verified over
 * this same snapshot, and the rest are the chains the Shared Case walk
 * verified; one that did not verify gives no limit. A Duplicate is left out,
 * and so is an id more than one `capture` entry carries, because nothing here
 * says which of them is the Capture's own.
 */
export function resolveExportTimeLimits(
  captures: Capture[],
  trustedTime: Map<string, TrustedTimeResult>,
  manifest: ManifestSnapshot,
  sharedCase: SharedCaseSnapshot,
  chainIdOf: (id: string) => string
): Map<string, EntryTimeLimit> {
  const unstamped = captures.filter(
    ({ id, method }) => method !== 'duplicate' && trustedTime.get(id)?.trustedTime !== 'rfc3161'
  )
  if (unstamped.length === 0) return new Map()
  const localVerified = verifyManifestChainText(manifest.jsonl.toString('utf-8'), {
    publicKeyPem: getPublicKeyPem()
  }).valid
  const { verification } = sharedCase
  const chains = [
    { entries: manifest.entries, verified: localVerified },
    ...[...(verification?.entries ?? [])]
      .filter(([id]) => id !== verification?.localInstallationId)
      .map(([, entries]) => ({ entries, verified: true }))
  ]
  const byChainId = new Map<string, Array<EntryTimeLimit | undefined>>()
  for (const { entries, verified } of chains) {
    const limits = verified ? entryTimeLimitsFromEntries<Record<string, unknown>>(entries) : null
    for (const entry of entries) {
      if (entry.type !== 'capture' || typeof entry.captureId !== 'string') continue
      const named = byChainId.get(entry.captureId) ?? []
      byChainId.set(entry.captureId, [...named, limits?.get(entry)])
    }
  }
  return new Map(
    unstamped.flatMap(({ id }): Array<[string, EntryTimeLimit]> => {
      const [limit, ...others] = byChainId.get(chainIdOf(id)) ?? []
      return limit && others.length === 0 ? [[id, limit]] : []
    })
  )
}

/**
 * Pairs each capture with its trusted-time resolution for certification.html,
 * which accepts no capture without one (#1110). resolveExportTrustedTime sets an
 * entry for every capture it is given, and generateReport gives it the list it
 * packages, so an absent entry is a broken invariant: refuse rather than
 * certify a state nothing resolved.
 */
export function pairCapturesWithTrustedTime(
  captures: Capture[],
  byCaptureId: Map<string, TrustedTimeResult>,
  timeLimits: Map<string, EntryTimeLimit>
): CertificationCaptureInput[] {
  return captures.map((capture) => {
    const trustedTime = byCaptureId.get(capture.id)
    if (trustedTime === undefined) {
      throw new Error(`certification: no trusted time resolved for capture ${capture.id}`)
    }
    return { capture, trustedTime, timeLimit: timeLimits.get(capture.id) }
  })
}

/**
 * Per-capture signature status, folded out of the same manifest snapshot the
 * package is built from (#581). Pre-signing entries carry no `signature` and are
 * grandfathered by manifestChain.ts, so the report has to name them rather than
 * present them as plain "Verified".
 *
 * The discriminator is `schemaVersion`, not `toolVersion`: schemaVersion is what
 * the verifier itself branches on, and reading the version that decides
 * enforcement keeps this from drifting away from it. Absent schemaVersion means
 * a v1 entry, matching readEntries' lenient dialect.
 *
 * Where a capture has more than one entry — a recapture supersedes an earlier
 * one — the LAST entry wins, since that is the entry the package's own chain
 * position cites.
 *
 * Every capture's row id is a key. A capture its own id names no entry for
 * takes the status of the entry under its chain name (`chainIdOf`, see
 * resolveChainNames), so a capture an import renamed reads its inherited entry
 * (#1472).
 */
export function resolveEntrySignatures(
  captures: Capture[],
  entries: Record<string, unknown>[],
  chainIdOf: (id: string) => string
): Map<string, EntrySignatureStatus> {
  const byCaptureId = new Map<string, EntrySignatureStatus>()

  for (const entry of entries) {
    if (entry.type !== 'capture' || typeof entry.captureId !== 'string') continue
    const schemaVersion = typeof entry.schemaVersion === 'number' ? entry.schemaVersion : 1
    byCaptureId.set(
      entry.captureId,
      schemaVersion >= 2 && typeof entry.signature === 'string' ? 'signed' : 'unsigned-legacy'
    )
  }

  // Captures with no chain entry are stated as such rather than left absent, so
  // a missing key in the report can only mean a capture this export never saw.
  for (const capture of captures) {
    if (byCaptureId.has(capture.id)) continue
    byCaptureId.set(capture.id, byCaptureId.get(chainIdOf(capture.id)) ?? 'no-entry')
  }

  return byCaptureId
}

/**
 * The manifest schema a verifier must read to verify the package (ADR-0023):
 * the highest `schemaVersion` among the entries it encloses. Every member and
 * lineage chain is read from the bytes the package ships, not from the entries
 * the Shared Case walk accepted: the package ships every line, accepted or not.
 * A value that is not a whole number names no version. The floor is the export
 * entry's stamp: `export-entry.json` is appended after the package is sealed,
 * so its line cannot be read here.
 */
export function resolveRequiredReaderSchemaVersion(
  manifest: ManifestSnapshot,
  sharedCase: SharedCaseSnapshot
): number {
  const chains = sharedCase.chains.map(({ jsonl }) => readEntries(jsonl.toString('utf-8')))
  return [manifest.entries, ...chains]
    .flat()
    .reduce<number>(
      (required, { schemaVersion }) =>
        typeof schemaVersion === 'number' && Number.isInteger(schemaVersion)
          ? Math.max(required, schemaVersion)
          : required,
      MIN_READER_SCHEMA_VERSION.export
    )
}

/**
 * Chain-vs-case reconciliation (#580). The manifest is append-only, so a
 * capture entry with no matching deletion entry is a standing claim that the
 * case still holds that capture. If the case does not hold it, the chain and
 * the tool's own records disagree and a reader has no way to account for the
 * difference — which is what a third-party review of an alpha export found,
 * reading it as unexplained missing evidence.
 *
 * `caseCaptures` is the FULL live capture list, never a selection-scoped
 * subset (#398, ADR-0009): a capture the operator deliberately left out of a
 * selection export is accounted for by the signed export entry's scope, not an
 * orphan — reporting it here would present designed behaviour as a gap and
 * bury real orphans in noise.
 *
 * Resolved once, from the same snapshot, and consumed by both report.html and
 * evidence.json. Two derivations could disagree, and a document that contradicts
 * its own machine-readable index is worse than one that says nothing.
 *
 * Existing chains carry self-test entries that predate the fix, so this reports
 * rather than throws: the point is to make an old package explainable, not to
 * refuse to export it.
 */
export function resolveUnreconciledChainCaptures(
  caseCaptures: Capture[],
  entries: Record<string, unknown>[]
): string[] {
  const deletedCaptureIds = new Set(
    entries.filter((e) => e.type === 'deletion').map((e) => e.captureId)
  )
  const heldCaptureIds = new Set(caseCaptures.map((c) => c.id))
  return [
    ...new Set(
      entries
        .filter((e) => e.type === 'capture')
        .map((e) => e.captureId)
        .filter(
          (id): id is string =>
            typeof id === 'string' && !deletedCaptureIds.has(id) && !heldCaptureIds.has(id)
        )
    )
  ]
}

/**
 * Live manifest read, for the pre-export dialog: nothing is being packaged, so
 * there is no snapshot to resolve against and the freshest answer is the right
 * one. generateReport deliberately does not call this — it resolves once from
 * the snapshot it packages.
 */
export function getExportPreflight(caseId: string, captureIds?: string[]): ExportDialogPreflight {
  // Scoped to the selection when the dialog was opened from the selection
  // toolbar: an unstamped capture the operator did not select is not going to
  // export, so counting it would warn about evidence the package will not
  // contain (PR #842 review).
  const allCaptures = captureRepo.listCaptures(caseId)
  const allExhibits = listExhibits(caseId)
  const scope = scopeExhibits(allCaptures, allExhibits, captureIds)
  const { captures } = scope
  const caseDir = join(getStorageRoot(), caseId)
  const chains = readOtherChains(caseDir)
  const index = buildTrustedTimeIndex(caseDir, allExhibits)
  const annotated = annotatedAmong(caseId, captures)
  const hasArrived = annotated.length > 0 ? arrivedCaptures(caseId) : () => false
  const layers = annotated.map(({ id }) => ({
    id,
    authors: getAnnotationsByAuthor(id, hasArrived(id))
  }))
  const listedNotes = noteRepo.listShownNotes(caseId)
  const noteScope = resolveNoteScope(caseId, allCaptures, allExhibits, scope)
  const countNotes = (withPins: boolean): number =>
    selectNotes(listedNotes, withPins, captureIds ? noteScope : null).notes.length
  return {
    ...resolveExportTrustedTime(captures, index).preflight,
    // Never scoped to the selection: every export that carries the Manifest carries
    // all of it (ADR-0009) and every other chain, deleted Captures' entries included.
    deletedCaptures: readDeletedCaptures(caseId, caseDir, chains),
    // A chain that could not be opened is still one the Case directory holds.
    carriesOtherManifests: chains === null || chains.length > 0,
    annotations: {
      ...summarizeAnnotations(
        layers.map(({ authors }) => authors),
        annotatedImages(caseId, scope.fileExhibits).map(({ authors }) => authors)
      ),
      pagesLeftOutCount: pagesLeftOut(captures, partlyHidden(layers, new Set())).size
    },
    contents: {
      ...tallyCaptureFiles(captures),
      noteCount: { withPins: countNotes(true), withoutPins: countNotes(false) }
    },
    holdsExhibits: captures.length > 0 || scope.fileExhibits.length > 0
  }
}

type CaptureFileTallies = Pick<ExportContentsSummary, 'pageArchives' | 'screenshots'> // layout-exempt: field names

/**
 * The page archives and screenshots an export of these Captures would hold, for the dialog to
 * state (#1555). A file is looked for and measured, and never read. So a screenshot is told from
 * another by its recorded hash, and one with no recorded hash is counted on its own.
 */
function tallyCaptureFiles(captures: Capture[]): CaptureFileTallies {
  const sizeOf = ({ caseId, id }: Capture, type: 'mhtml' | 'png'): number | undefined =>
    statSync(defaultCaptureStore.artifactPaths(caseId, id, type).abs, { throwIfNoEntry: false })
      ?.size
  const tally = (sizes: number[]): FileTally => ({
    files: sizes.length,
    bytes: sizes.reduce((sum, size) => sum + size, 0)
  })
  const recorded = new Map<string, number>()
  const unrecorded: number[] = []
  let captureCount = 0
  for (const capture of captures) {
    const size = sizeOf(capture, 'png')
    if (size === undefined) continue
    captureCount++
    if (capture.screenshotHash) recorded.set(capture.screenshotHash, size)
    else unrecorded.push(size)
  }
  return {
    pageArchives: tally(captures.flatMap((capture) => sizeOf(capture, 'mhtml') ?? [])),
    screenshots: {
      captureCount,
      stored: tally([...recorded.values(), ...unrecorded]),
      recorded: tally([...recorded.values()])
    }
  }
}

function annotatedAmong(caseId: string, captures: Capture[]): Capture[] {
  const annotated = new Set(listAnnotatedCaptureIds(caseId))
  return captures.filter(({ id }) => annotated.has(id))
}

/** Those of these Exhibits that are images with a stored layer, with every author's annotations. */
function annotatedImages(
  caseId: string,
  fileExhibits: Exhibit[]
): Array<{ exhibit: Exhibit; authors: AuthorAnnotations[] }> {
  if (fileExhibits.length === 0) return []
  const annotated = new Set(listAnnotatedImageIds(caseId))
  return fileExhibits
    .filter(({ id }) => annotated.has(id))
    .map((exhibit) => ({ exhibit, authors: getImageAnnotationsByAuthor(exhibit.id) }))
}

/**
 * The uploaded images whose own bytes this export may not hold (#1195). Only a Working Copy
 * applies a Redaction to one, on the terms it applies one to a Capture, and with screenshots left
 * out as well: the image ships whatever that choice is. An Evidence Package holds every original.
 */
function imagesToRedact(
  caseId: string,
  options: ExportOptions,
  fileExhibits: Exhibit[]
): Array<{ exhibit: Exhibit; authors: AuthorAnnotations[] }> {
  const applies =
    options.exportClass === 'working-copy' &&
    options.include.annotations === 'burned' &&
    !(options.withoutAnnotations ?? []).includes('redactions')
  if (!applies) return []
  return annotatedImages(caseId, fileExhibits).filter(({ authors }) =>
    imageMayHoldRedaction(authors)
  )
}

/**
 * Stops an export that would leave out annotations the Operator did not agree to leave out
 * (#2550), or an uploaded image whose Redaction it cannot draw (#1195). Nothing is written before
 * every image is ready, so a stopped export leaves no file and no Manifest Entry. The dialog asks
 * about every one listed; the message names the first.
 */
export class UndrawnAnnotations extends IpcFailure {
  constructor(public readonly captures: [UndrawnCapture, ...UndrawnCapture[]]) {
    const [{ title, citation, reason, image }] = captures
    super(
      `The export stopped at the ${image ? 'image' : 'Capture'} "${title}" (Exhibit ${citation}), ` +
        `and no file was written. ${reason}`
    )
  }
}

/**
 * Stops a selection export that includes an Exhibit no signed record of the Case confirms an id
 * for (ADR-0059, rule 3): its `export` entry would sign a list the Case's chains may not bear out.
 * Thrown before anything is written, so it leaves no file and no Manifest Entry. The message names
 * the first such Exhibit.
 */
export class UnconfirmedSelection extends IpcFailure {
  constructor(name: string, citation: string | undefined) {
    super(
      `The export stopped at "${name}" (Exhibit ${citation ?? 'number not recorded'}), and no ` +
        "file was written. The Case's signed records do not confirm which entry this Exhibit " +
        'is, so a selection that includes it cannot be signed. Export the whole Case, or a ' +
        'selection without it.',
      'EXPORT_UNCONFIRMED_ID'
    )
  }
}

/**
 * The ids a selection's `export` entry lists its Exhibits by (ADR-0059, rule 3), read from the
 * snapshot the package encloses: each Exhibit's confirmed id, never one resolveChainNames inferred
 * or the row id it falls back to. The local Manifest is verified only when a row's own id is not
 * among the ids its entries acquired; where it does not verify no rename is confirmed (rule 6).
 * Throws UnconfirmedSelection when an Exhibit has no confirmed id.
 */
function confirmedSelection(
  caseDir: string,
  manifest: ManifestSnapshot,
  sharedCase: SharedCaseSnapshot,
  selected: Array<{ id: string; caseId: string; name: string; citation: string | undefined }>
): string[] {
  let others: ReadonlySet<string> | undefined
  const confirmed = confirmedIdResolver(
    caseDir,
    () =>
      manifest.jsonl.length === 0 ||
      verifyManifestChainText(manifest.jsonl.toString('utf-8'), { publicKeyPem: getPublicKeyPem() })
        .valid
        ? { entries: manifest.entries, imports: importEntriesOf(manifest) }
        : undefined,
    {
      local: acquiredIds(manifest.entries),
      others: () => (others ??= acquiredIds(acceptedEntries(sharedCase)))
    }
  )
  return selected.map((exhibit) => {
    const id = confirmed(exhibit)
    if (id === undefined) throw new UnconfirmedSelection(exhibit.name, exhibit.citation)
    return id
  })
}

function undrawnCapture(
  capture: Capture,
  citation: string | undefined,
  undrawn: UndrawnAnnotation
): UndrawnCapture {
  return {
    captureId: capture.id,
    citation: citation ?? 'number not recorded',
    title: capture.title || capture.url,
    ...undrawn
  }
}

function undrawnImage(
  exhibit: Exhibit,
  citation: string,
  undrawn: UndrawnAnnotation
): UndrawnCapture {
  return { captureId: exhibit.id, image: true, citation, title: exhibit.name, ...undrawn }
}

/**
 * The Captures whose annotations this export could not draw, and the uploaded images whose
 * Redactions it could not, found from the stored annotations alone, so the dialog can ask before
 * the Operator chooses a file. generateReport makes the same check and also meets the ones that
 * fail only as they are drawn.
 */
export function findUndrawnAnnotations(caseId: string, options: ExportOptions): UndrawnCapture[] {
  if (options.include.annotations !== 'burned') return []
  const exhibits = listExhibits(caseId)
  const { captures, fileExhibits } = resolveScopedExhibits(
    captureRepo.listCaptures(caseId),
    exhibits,
    options.captureIds
  )
  const cite = exhibitCitationResolver(caseId, 'export')
  const without = new Set(options.withoutAnnotations)
  const agreed = agreementsIn(options)
  const source = caseDirectoryByteSource()
  const drawnOn = options.include.screenshots ? annotatedAmong(caseId, captures) : []
  const undrawnCaptures = drawnOn.flatMap((capture) => {
    const { undrawn } = planAnnotations(getAnnotationsByAuthor(capture.id), '', without)
    if (!undrawn || covers(agreed.get(capture.id), undrawn)) return []
    // A Capture whose screenshot is gone has no image to draw on or to leave out.
    if (!source.captureFile(capture, 'png')) return []
    const exhibit = exhibits.find(({ id }) => id === capture.id)
    return [undrawnCapture(capture, exhibit && cite(exhibit), undrawn)]
  })
  const undrawnImages = imagesToRedact(caseId, options, fileExhibits).flatMap(
    ({ exhibit, authors }) => {
      const undrawn = undrawnOnImage(authors)
      if (!undrawn || covers(agreed.get(exhibit.id), undrawn)) return []
      // As above: an image whose file is gone is in no export.
      if (!exhibit.path || !source.storedFile(exhibit.path)) return []
      return [undrawnImage(exhibit, cite(exhibit), undrawn)]
    }
  )
  return [...undrawnCaptures, ...undrawnImages]
}

const agreementsIn = ({ undrawnAccepted = [] }: ExportOptions): Map<string, UndrawnAgreement> =>
  new Map(undrawnAccepted.map((agreement) => [agreement.captureId, agreement]))

/**
 * Tells the Captures whose annotations with no author nothing signed shows to be this Operator's.
 *
 * An archive brings such rows too, whoever exported it: its header is not signed, and no chain
 * covers the rows, the author it gives a Capture included. So a Capture counts as made here only
 * when its signed entry follows the last import in this Case's chain, verified under this
 * installation's key, or stands in the verified chain of the member who made it. One that the
 * signed history of a source Case names came with it, whatever any row or later entry says. A chain
 * that is missing or does not verify, and a Capture that no chain names, count as having arrived.
 */
function arrivedCaptures(caseId: string): (captureId: string) => boolean {
  const caseDir = join(getStorageRoot(), caseId)
  const manifest = readManifestSnapshot(caseDir)
  const { valid } = verifyManifestChainText(manifest.jsonl.toString('utf-8'), {
    publicKeyPem: getPublicKeyPem()
  })
  const capturesIn = (entries: Record<string, unknown>[]) =>
    entries.filter(({ type }) => type === 'capture').map(({ captureId }) => captureId)
  const lastImport = manifest.entries.map(({ type }) => type).lastIndexOf('import')
  const arrived = new Set(capturesIn(manifest.entries.slice(0, lastImport + 1)))
  const madeHere = new Set(valid ? capturesIn(manifest.entries) : [])
  const { verification } = readSharedCaseSnapshot(caseDir, manifest)
  const authors = new Map<unknown, string | null>(
    listExhibits(caseId).map((exhibit) => [exhibit.id, exhibit.authorInstallationId])
  )
  for (const [key, accepted] of verification?.entries ?? []) {
    // `<source Case>/<installation>` is a lineage chain, of a Case this one was forked from.
    const isLineage = key.includes('/')
    for (const id of capturesIn(accepted)) {
      if (isLineage) arrived.add(id)
      else if (authors.get(id) === key) madeHere.add(id)
    }
  }
  return (captureId) => arrived.has(captureId) || !madeHere.has(captureId)
}

/**
 * The Captures a Redaction hides part of, by row id. A Working Copy leaves out the thumbnail and
 * the saved page of each (#2615): both are as captured, and would show what the Redaction hides.
 * That is each Capture with a Redaction to print or an annotation that could be one, and each whose
 * image this export leaves out.
 *
 * `stored` holds the stored annotations, since an export without screenshots draws none. `drawn`
 * is what this export drew, which the dialog's count has not got.
 */
function partlyHidden(
  stored: ReadonlyArray<{ id: string; authors: readonly AuthorAnnotations[] }>,
  without: ReadonlySet<AnnotationGroup>,
  drawn?: ExportData
): Set<string> {
  const hidden = stored.filter(({ id, authors }) => {
    const printed = drawn?.annotations.get(id)
    if (printed && !drawn?.screenshots.has(id)) return true
    if (printed?.drawn.some(({ counts }) => counts.redact)) return true
    return mayHoldRedaction(authors, without)
  })
  return new Set(hidden.map(({ id }) => id))
}

/**
 * Those of the Captures in `hidden` that have a saved page to leave out. The dialog counts them and
 * the Working Copy names them. The file is looked for and not read.
 */
function pagesLeftOut(captures: Capture[], hidden: ReadonlySet<string>): Set<string> {
  const { artifactPaths, existsRelative } = defaultCaptureStore
  const held = captures.filter(
    ({ id, caseId }) => hidden.has(id) && existsRelative(artifactPaths(caseId, id, 'mhtml').rel)
  )
  return new Set(held.map(({ id }) => id))
}

// Files a system file browser can write into a folder it shows, in lower case: the names match
// whatever their letter case.
const SYSTEM_FILES: ReadonlySet<string> = new Set(['.ds_store', 'thumbs.db', 'desktop.ini'])

// Whether a directory holds nothing but system files and directories that hold nothing else. A
// symbolic link is neither, so it counts as an item and is not followed. `except` names one
// directory directly inside `dir` to pass over. Throws when a directory cannot be listed.
function holdsNothing(dir: string, except?: string): boolean {
  return readdirSync(dir, { withFileTypes: true }).every((item) =>
    item.isDirectory()
      ? item.name === except || holdsNothing(join(dir, item.name))
      : item.isFile() && SYSTEM_FILES.has(item.name.toLowerCase())
  )
}

// Whether a Case directory is absent, or holds only the Staging Pool, empty directories and system
// files. A Case that never had a Manifest looks like this: creating it writes no directory, pooling
// a file writes only the Staging Pool (ADR-0024), and a failed first commit leaves an empty one.
// It does not prove there never was a Manifest: deleting every Capture leaves an empty
// `.pending-delete`, which counts as an empty directory by the ruling on #2444.
function holdsNoCaseFiles(caseDir: string): boolean {
  try {
    if (!lstatSync(caseDir, { throwIfNoEntry: false })) return true
    return holdsNothing(caseDir, STAGING_SUBDIRECTORY)
  } catch {
    return false
  }
}

// Whether a roster names a member whose chain the Case directory does not hold. The rosters are
// `case_members`, for this Case, and the `member-add` entries of every chain, for this Case and for
// each earlier one it was copied from. A chain the Manifest records a merge from is named too: that
// is how the loss of the Owner's own chain shows, since the roster entries go with it. A revoked
// member's chain is still asked for when the chain that revokes them, the Owner's, holds an earlier
// merge of it. One the Owner never merged is not, as in package verification: sync stores nothing
// of it after the revocation, so another member's merge of it asks for no file either.
//
// The chain an installation wrote for a Case is a file of its own, or entries of that Case at the
// start of the chain that continues it: a copied Case's Owner writes on from the earlier Owner's.
function lacksNamedChain(
  caseId: string,
  own: Record<string, unknown>[],
  chains: ChainFileSnapshot[],
  others: Record<string, unknown>[][]
): boolean {
  const key = (inCase: unknown, installationId: unknown): string =>
    JSON.stringify([inCase, installationId])
  const held = new Set([
    key(caseId, getInstallationId()),
    ...[...others, own].flat().map((entry) => key(entry.caseId, entry.operatorId)),
    ...chains.map((chain) => key(chain.sourceCaseId ?? caseId, chain.installationId))
  ])
  const named = new Set(
    listCaseMembers(caseId)
      .filter(({ revokedAtIndex }) => revokedAtIndex === null)
      .map(({ installationId }) => key(caseId, installationId))
  )
  const mergedBy = ({ type, caseId: inCase, heads }: Record<string, unknown>): string[] =>
    type === 'merge' && Array.isArray(heads)
      ? heads.map((head) => key(inCase, head?.installationId))
      : []
  for (const chain of [...others, own]) {
    const merged = new Set<string>()
    for (const entry of chain) {
      const member = key(entry.caseId, entry.memberInstallationId)
      if (entry.type === 'member-add') named.add(member)
      if (entry.type === 'member-revoke' && !merged.has(member)) named.delete(member)
      for (const head of mergedBy(entry)) merged.add(head)
    }
  }
  for (const head of own.flatMap(mergedBy)) named.add(head)
  return [...named].some((chain) => !held.has(chain))
}

// Each other member's chain and each chain kept from an earlier Case, or null when one of them
// cannot be opened.
function readOtherChains(caseDir: string): ChainFileSnapshot[] | null {
  try {
    return readChainFileSnapshots(caseDir)
  } catch {
    return null
  }
}

// The deletions of every chain an Evidence Package or a Case Archive carries: the Manifest, each
// other member's chain and each chain kept from an earlier Case (#2438). By the ruling on #2438,
// one chain that cannot be opened, holds a line that is not a JSON object, or is missing though a
// roster names its member leaves the whole count unreadable, never a partial number.
//
// readManifestSnapshot returns no entries for a missing file, which would count as no deletions,
// so a missing Manifest reads as zero only where the Case directory holds no Case files, and as
// unreadable anywhere else. So a Case whose Captures were all deleted, and which then loses only its
// Manifest, can read as zero. A read of the Manifest that throws fails the whole preflight, which
// the dialog shows as a failed read.
function readDeletedCaptures(
  caseId: string,
  caseDir: string,
  chains: ChainFileSnapshot[] | null
): DeletedCaptureSummary {
  if (!existsSync(join(caseDir, MANIFEST_FILENAME))) {
    return holdsNoCaseFiles(caseDir)
      ? { status: 'read', count: 0, sites: [] }
      : { status: 'unreadable' }
  }
  const own = readEntriesStrict(readManifestSnapshot(caseDir).jsonl.toString('utf-8'))
  if (chains === null) return { status: 'unreadable' }
  const others = chains.flatMap(({ jsonl }) => {
    const entries = readEntriesStrict(jsonl.toString('utf-8'))
    return entries === null ? [] : [entries]
  })
  if (own === null || others.length < chains.length) return { status: 'unreadable' }
  if (lacksNamedChain(caseId, own, chains, others)) return { status: 'unreadable' }
  // The Manifest last, so its entry answers where two chains hold one for the same Capture.
  return { status: 'read', ...resolveDeletedCaptures([...others.flat(), ...own]) }
}

function siteOf(url: unknown): string | null {
  if (typeof url !== 'string') return null
  try {
    return new URL(url).hostname || null
  } catch {
    return null
  }
}

/**
 * The Captures the given chains record a deletion for, and the sites their
 * entries name (#608). The count is distinct Captures across `deletion` entries,
 * where one id in two Cases is two Captures and one id in two chains of a Case is
 * one (#2438). Each one's site is the host of the address in its Case's last
 * `capture` entry, the one resolveEntrySignatures also reads; for a Capture a copied
 * Case brought with it, whose entry names the earlier Case, the last of any Case. A
 * Capture with no such entry, or no address a host can be read from, counts under a
 * null site, so the sites always add up to the count. Only hosts leave this
 * function: the dialog shows no full address.
 */
export function resolveDeletedCaptures(entries: Record<string, unknown>[]): {
  count: number
  sites: DeletedCaptureSite[]
} {
  const inCase = (caseId: unknown, captureId: string): string => JSON.stringify([caseId, captureId])
  const deleted = new Map<string, string>()
  for (const { type, captureId, caseId } of entries) {
    if (type === 'deletion' && typeof captureId === 'string') {
      deleted.set(inCase(caseId, captureId), captureId)
    }
  }
  const deletedIds = new Set(deleted.values())
  const siteInCase = new Map<string, string | null>()
  const siteInAnyCase = new Map<string, string | null>()
  for (const { type, captureId, caseId, url } of entries) {
    if (type === 'capture' && typeof captureId === 'string' && deletedIds.has(captureId)) {
      const site = siteOf(url)
      siteInCase.set(inCase(caseId, captureId), site)
      siteInAnyCase.set(captureId, site)
    }
  }
  const counts = new Map<string | null, number>()
  for (const [key, id] of deleted) {
    const site = (siteInCase.has(key) ? siteInCase.get(key) : siteInAnyCase.get(id)) ?? null
    counts.set(site, (counts.get(site) ?? 0) + 1)
  }
  const sites = [...counts].map(([site, count]) => ({ site, count }))
  // Most first, then by name; the sites with no host last.
  sites.sort(
    (a, b) =>
      Number(a.site === null) - Number(b.site === null) ||
      b.count - a.count ||
      (a.site ?? '').localeCompare(b.site ?? '')
  )
  return { count: deleted.size, sites }
}

/**
 * Whether a note travels with a selection export (#985).
 *
 * A note carries two independent pointers at a Capture. `capture_id` is the
 * column the app itself lists a Capture's notes by (`CaptureDetailsPanel`);
 * `anchor` is the structured pointer, and all four anchor kinds embed a
 * `captureId`. Four write paths set `notes.anchor_json` — `createNote`,
 * `updateNote`, the archive importer and the Database Admin hatch — and
 * `assertAnchorInCase` requires only that the anchored Capture belong to the
 * note's own Case, so a stored row may carry an anchor and a NULL
 * `capture_id`, or two pointers naming different Captures. Neither shape is a
 * corruption to be ignored.
 *
 * Attachment is `capture_id`, per the maintainer correction of 2026-08-31,
 * which names that column as the app's own definition of a Capture's notes and
 * withdraws the anchor-only reading as one that would ship an empty notes.md
 * for every export the shipped interface can produce. The anchor is read, but
 * only to withhold: a note attached to a selected Capture that also points at
 * another of the Case's Captures the export leaves out does not travel, which
 * is the 2026-08-30 ruling's own ground — a note that names a withheld Capture
 * discloses what the selection was drawn to withhold.
 *
 * A Capture Mention in the note's body is a third pointer, read the same way:
 * it prints the Capture's label into notes.md, so one naming a Case Capture
 * outside the selection withholds the note on the same ground. So does a Mention
 * of a committed file, which prints the file's name (#1192), and one of a pin's
 * Note, whose label names the Capture or image the pin is on (#2540).
 *
 * An anchor or Mention naming an Exhibit the Case no longer holds is ignored
 * rather than treated as outside the selection. `anchor_json` and `body_doc`
 * are plain TEXT that keep the deleted id, so a stale one is a dangling
 * pointer, not a statement about the selection. `notes.capture_id` is
 * cleared when its Capture goes, except in a Shared Case, where it keeps the
 * deleted id as signed (#1877) and holds the note back as outside the
 * selection, as a NULL one does.
 *
 * The predicate is a strict subset of both live candidate answers to
 * maintainer question 1 — read `capture_id`, or read either pointer — so every
 * note it withholds that those answers would ship is withheld, and it ships
 * nothing either of them would hold back. `notes follow the selection scope`
 * pins that property against both predicates rather than leaving it asserted
 * here. It is not a subset of the withdrawn anchor-only reading, and it does
 * not settle the question: answering it narrows or widens this one expression.
 *
 * The Note of a pin on an image Exhibit has no `capture_id`, so the test reads the image its pin
 * is on (#2540, storage design "One rule for a pin's note"). `selectedIds` holds the selected
 * Captures and the selected Exhibits of every other kind, `caseIds` those of the whole Case, and
 * `pinnedOn` the Capture or image each pin of the Case is on, by the id the pin shares with its Note.
 */
export function noteTravelsWithSelection(
  note: Note,
  selectedIds: ReadonlySet<string>,
  caseIds: ReadonlySet<string>,
  pinnedOn: ReadonlyMap<string, string>
): boolean {
  const attachedTo = note.pin?.onImage ? note.pin.captureId : note.captureId
  if (attachedTo === undefined || !selectedIds.has(attachedTo)) return false
  const pointers = [note.anchor?.captureId, ...mentionedExhibits(note.bodyDoc, pinnedOn)]
  return pointers.every((id) => id === undefined || !caseIds.has(id) || selectedIds.has(id))
}

// The Captures and files a note's Mentions name: a Capture or file Mention's own, and for a Mention
// of a pin's Note the one the pin is on. A switch with no default, so that a new Mention type fails
// to compile here until its rule is written.
function mentionedExhibits(
  bodyDoc: string | undefined,
  pinnedOn: ReadonlyMap<string, string>
): Array<string | undefined> {
  if (!bodyDoc) return []
  return extractNoteMentions(bodyDoc).map(({ targetType, targetId }): string | undefined => {
    switch (targetType) {
      case 'capture':
      case 'exhibit':
        return targetId
      case 'note':
        return pinnedOn.get(targetId)
      case 'selector':
      case 'tag':
        return undefined
    }
  })
}

/** What the legend prints for a pin whose note the selection keeps back, after its number. */
export const PIN_NOTE_LEFT_OUT = '(note left out: it mentions a Capture outside this selection)'

/** The same, when every Exhibit it mentions outside the selection is a file (#1192). */
export const PIN_NOTE_LEFT_OUT_FILE = '(note left out: it mentions a file outside this selection)'

/**
 * What the legend prints in place of a pin's note that may not leave with a selection export, or
 * null when the note travels (storage design 2026-12-17, "One rule for a pin's note"; #2540). The
 * note is kept back when it mentions a Capture or file of the Case outside the selection, or a pin
 * on one. notes.md applies the same test, so neither prints what the other leaves out. The pin's
 * own Capture is selected, or the pin would not be printed.
 */
function pinNoteLeftOut(
  pin: Pick<AnnotationPin, 'bodyDoc'>,
  selectedIds: ReadonlySet<string>,
  caseIds: ReadonlySet<string>,
  captureIds: ReadonlySet<string>,
  pinnedOn: ReadonlyMap<string, string>
): string | null {
  const outside = mentionedExhibits(pin.bodyDoc ?? undefined, pinnedOn).filter(
    (id) => id !== undefined && caseIds.has(id) && !selectedIds.has(id)
  )
  if (outside.length === 0) return null
  return outside.some((id) => id !== undefined && captureIds.has(id))
    ? PIN_NOTE_LEFT_OUT
    : PIN_NOTE_LEFT_OUT_FILE
}

export function isPinNote(note: Note): boolean {
  return note.pin !== undefined && !note.pin.captureDeleted
}

/**
 * What `noteTravelsWithSelection` reads to tell a note's pointers in the selection from others.
 * `captureIds` is for `pinNoteLeftOut`, which names a Capture or a file as the cause.
 */
interface NoteScope {
  selectedIds: ReadonlySet<string>
  caseIds: ReadonlySet<string>
  captureIds: ReadonlySet<string>
  pinnedOn: ReadonlyMap<string, string>
}

function resolveNoteScope(
  caseId: string,
  allCaptures: Capture[],
  allExhibits: Exhibit[],
  scope: ExportScope
): NoteScope {
  return {
    selectedIds: new Set([...scope.captures, ...scope.fileExhibits].map(({ id }) => id)),
    caseIds: new Set([...allCaptures, ...allExhibits].map(({ id }) => id)),
    captureIds: new Set(allCaptures.map(({ id }) => id)),
    pinnedOn: new Map(casePins(caseId).map((pin) => [pin.id, pin.captureId]))
  }
}

/**
 * The Notes an export's notes.md holds, and how many it leaves out on each ground. The one rule of
 * the export and of the count its dialog states first (#1555).
 *
 * A pin's note leaves only with its pin (#2540): with pins off, notes.md holds the other Notes
 * and says how many pin notes it leaves out. Notes are scoped with the Exhibits on a selection
 * export (#985): `noteTravelsWithSelection` holds the rule and its grounds. `selection` is null
 * for the whole Case.
 */
function selectNotes(
  listed: Note[],
  withPins: boolean,
  selection: NoteScope | null
): { notes: Note[]; pinNotesLeftOut: number; omittedNoteCount: number } {
  const caseNotes = withPins ? listed : listed.filter((note) => !isPinNote(note))
  const notes = selection
    ? caseNotes.filter((note) =>
        noteTravelsWithSelection(note, selection.selectedIds, selection.caseIds, selection.pinnedOn)
      )
    : caseNotes
  return {
    notes,
    pinNotesLeftOut: listed.length - caseNotes.length,
    omittedNoteCount: caseNotes.length - notes.length
  }
}

// The pins of each of `captures`, in the order given: the report sorts them by snapshot time and
// leaves pins of one time as they come. A pin on any other Capture is dropped.
function groupWaybackRefs(captures: Capture[], refs: WaybackRef[]): Map<string, WaybackRef[]> {
  const byCaptureId = new Map(captures.map(({ id }): [string, WaybackRef[]] => [id, []]))
  for (const ref of refs) byCaptureId.get(ref.captureId)?.push(ref)
  return byCaptureId
}

/** The images one export drew annotations on, kept on disk until it ends (#2304). */
interface DrawnImages {
  keep: (image: Buffer) => PackageFile
  remove: () => void
}

/**
 * Drawing is asynchronous and nothing may be awaited while the package is written, so a drawn
 * image waits in a file. The directory is made for the first one, and only this user can open it.
 */
function createDrawnImages(): DrawnImages {
  let dir: string | undefined
  let kept = 0
  return {
    keep: (image) => {
      dir ??= mkdtempSync(join(tmpdir(), 'birdbrain-export-'))
      const path = join(dir, `${kept++}.png`)
      writeFileSync(path, image)
      return readPackageFile(path)
    },
    remove: () => {
      if (dir === undefined) return
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
      } catch {
        // The export's own outcome stands: its file is already written, or its error is on the way.
      }
    }
  }
}

export async function generateReport(
  caseId: string,
  options: ExportOptions,
  captureLifecycle: CaptureLifecycle,
  onProgress?: (step: string, percent: number) => void
): Promise<void> {
  // An image drawn for the export shows Case content, so it goes when the export ends or fails.
  const drawnImages = createDrawnImages()
  try {
    await writeExport(caseId, options, captureLifecycle, drawnImages, onProgress)
  } finally {
    drawnImages.remove()
  }
}

async function writeExport(
  caseId: string,
  options: ExportOptions,
  captureLifecycle: CaptureLifecycle,
  drawnImages: DrawnImages,
  onProgress?: (step: string, percent: number) => void
): Promise<void> {
  const settings = getSettings()
  if (!settings.operatorName?.trim()) {
    throw new Error(
      'Operator name required. Configure your name in Birdbrain settings before exporting.'
    )
  }

  const workingCopy = options.exportClass === 'working-copy'

  const caseData = caseRepo.getCase(caseId)
  if (!caseData) throw new Error(`Case not found: ${caseId}`)

  onProgress?.('Loading captures...', 10)
  const allCaptures = captureRepo.listCaptures(caseId)
  const allExhibits = listExhibits(caseId)
  // An export always shows the Member Code when the Case has a roster
  // (decision 7); the app's one-member hiding rule does not apply here.
  const cite = exhibitCitationResolver(caseId, 'export')
  // Every kind the case holds is packaged, reported and certified (ADR-0023,
  // #1156). The X44 refusal that stood here until this ticket — an Evidence
  // Package refused outright while a committed attachment existed — was the
  // honest answer while the package covered Captures only; it is not needed
  // once the package covers every kind.
  const scope = resolveScopedExhibits(allCaptures, allExhibits, options.captureIds)
  const { captures } = scope
  const scoped = options.captureIds !== undefined

  // Operator notes as package content (#399). Null means excluded; an empty
  // array means the toggle was on and the case simply has none — notes.md is
  // still written then, so "no notes existed" stays distinguishable from
  // "notes were excluded".
  //
  // `selectNotes` holds the rule. A pin whose Note is not written yet is listed by its own text, as
  // the Notes screen lists it and the legend prints it. The counts of Notes left out are stated
  // rather than left to be counted, exactly as the excluded-Exhibit count is: without them a
  // notes.md holding three of the Case's ten notes reads as the operator's complete work product.
  const noteScope = resolveNoteScope(caseId, allCaptures, allExhibits, scope)
  const { selectedIds, caseIds, captureIds, pinnedOn } = noteScope
  const { notes, pinNotesLeftOut, omittedNoteCount } = options.include.notes
    ? selectNotes(noteRepo.listShownNotes(caseId), pinsIncluded(options), scoped ? noteScope : null)
    : { notes: null, pinNotesLeftOut: 0, omittedNoteCount: 0 }

  // Build export data
  const data: ExportData = {
    caseId,
    caseName: caseData.name,
    caseDescription: caseData.description,
    dateRange:
      captures.length > 0
        ? { first: captures[captures.length - 1].timestamp, last: captures[0].timestamp }
        : null,
    exportTimestamp: new Date().toISOString(),
    captures,
    verifications: [],
    screenshots: new Map(),
    annotations: new Map(),
    installationId: getInstallationId(),
    operatorName: settings.operatorName,
    operatorRole: settings.operatorRole ?? '',
    operatorOrganization: settings.operatorOrganization ?? '',
    tsaUrl: settings.tsaUrl,
    tsaEnabled: settings.tsaEnabled,
    toolVersion: resolveToolVersion(),
    // Filled in below, once the awaited stages are done and the manifest can be
    // snapshotted at the same instant the package is built from. Nothing reads
    // these before then.
    preflight: UNRESOLVED_PREFLIGHT,
    manifestHead: null,
    packagedPaths: new Map(),
    chainIdByCaptureId: new Map(),
    entriesUnderCarriedKeys: false,
    trustedTimeByCaptureId: new Map(),
    timeLimitByCaptureId: new Map(),
    entrySignatureByCaptureId: new Map(),
    captureEngineByCaptureId: new Map(),
    linkSourceByCaptureId: new Map(),
    unreconciledChainCaptureIds: [],
    // Resolved from the manifest snapshot below, never from the authority in Settings.
    tsaTrust: { roots: [], unlistedToken: false, unlistedRequiredToken: false },
    // Pinned archive.org references (#401), from one read of the whole Case
    // (#872) scoped to the exported Captures, so a pin on a capture outside the
    // selection does not appear in a package that does not contain the exhibit
    // it hangs off. Corroboration only: nothing is fetched from archive.org
    // here, and no artefact is added to the package.
    waybackRefsByCaptureId: groupWaybackRefs(
      captures,
      waybackRefRepo.listWaybackRefsForCase(caseId)
    ),
    fileExhibits: [],
    exhibitNumberByCaptureId: new Map(
      allExhibits
        .filter((exhibit) => exhibit.kind === 'capture')
        .map((exhibit) => [exhibit.id, exhibit.exhibitNumber])
    ),
    exhibitCitationByCaptureId: new Map(
      allExhibits
        .filter((exhibit) => exhibit.kind === 'capture')
        .map((exhibit) => [exhibit.id, cite(exhibit)])
    ),
    derivedFilesByCaptureId: new Map(),
    selectionScope: scoped
      ? {
          selectedCaptureCount: captures.length,
          caseCaptureCount: allCaptures.length,
          excludedExhibitCount: scope.excludedExhibitCount,
          omittedNoteCount
        }
      : null,
    // Resolved from the manifest snapshot below, with the chains beside it.
    sharedCase: null
  }

  // Filled by the verification run below when one is asked for; empty otherwise,
  // which the documents state as "not verified in this export" rather than as a
  // clean result.
  let exhibitVerifications = new Map<string, ExhibitVerification>()

  if (options.include.auditTrail) {
    onProgress?.('Verifying capture integrity...', 10)
    // Per-item progress across the 10–50% band so a large case advances
    // continuously instead of parking on a single milestone.
    data.verifications = await verifyCaptures(captures, captureLifecycle, (done, total) =>
      onProgress?.(`Verifying capture ${done} of ${total}...`, 10 + Math.round((done / total) * 40))
    )
    if (scope.fileExhibits.length > 0) {
      onProgress?.('Verifying exhibit integrity...', 50)
      exhibitVerifications = await verifyFileExhibits(caseId, scope.fileExhibits)
    }
  }

  // Every Exhibit file and Derived File this export encloses is read through
  // this, once, for its hash. The report's screenshot and the zip's bytes are
  // read again, and a read that differs from the first stops the export.
  const source = readOnce(caseDirectoryByteSource())
  // captureId -> sha256 of the raw on-disk screenshot.
  const screenshotDigests = new Map<string, string>()
  const withoutGroups = new Set(options.withoutAnnotations)
  const agreed = agreementsIn(options)
  const annotatedCaptures =
    options.include.annotations === 'burned' ? annotatedAmong(caseId, captures) : []
  // Read ahead of the one snapshot the documents share: a Case's `import` entries are written as it
  // is created, and a Capture's entry before its annotations, so no later append changes the answer
  // for a Capture this export covers.
  const hasArrived = annotatedCaptures.length > 0 ? arrivedCaptures(caseId) : () => false
  const undrawnCaptures = new Map<string, UndrawnCapture>()
  // Capture or image Exhibit id -> the annotations its last answer was made from.
  const answered = new Map<string, string>()
  // A pin's note that mentions a Capture or file this selection leaves out is kept back, as in
  // notes.md, and the pin keeps its number (#2540).
  const withAllowedPinNotes = (author: AuthorAnnotations): AuthorAnnotations => ({
    ...author,
    pins: author.pins.map((pin) => {
      const leftOut = scoped
        ? pinNoteLeftOut(pin, selectedIds, caseIds, captureIds, pinnedOn)
        : null
      return leftOut === null ? pin : { ...pin, body: leftOut }
    })
  })

  const authorsOn = (cap: Capture) =>
    getAnnotationsByAuthor(cap.id, hasArrived(cap.id)).map(withAllowedPinNotes)
  const drawScreenshot = async (cap: Capture, screenshot: PackageFile): Promise<void> => {
    const authors = authorsOn(cap)
    answered.set(cap.id, JSON.stringify(authors))
    const annotated = await annotateScreenshot(screenshot, authors, settings.operatorName, {
      without: withoutGroups,
      agreed: agreed.get(cap.id)
    })
    undrawnCaptures.delete(cap.id)
    if ('undrawn' in annotated) {
      const citation = data.exhibitCitationByCaptureId.get(cap.id)
      undrawnCaptures.set(cap.id, undrawnCapture(cap, citation, annotated.undrawn))
      return
    }
    // None when a Redaction could not be drawn: the stored screenshot never stands in for it, and
    // neither does an earlier copy.
    const shown =
      annotated.image === 'stored'
        ? screenshot
        : annotated.image && drawnImages.keep(annotated.image)
    if (shown) data.screenshots.set(cap.id, shown)
    else data.screenshots.delete(cap.id)
    data.annotations.set(cap.id, annotated.annotations)
  }

  if (options.include.screenshots) {
    onProgress?.('Loading screenshots...', 60)
    const total = captures.length
    for (const [index, cap] of captures.entries()) {
      // Emit before the early-continue so skipped (screenshot-less) captures
      // still advance the 60–80% band.
      onProgress?.(
        `Loading screenshot ${index + 1} of ${total}...`,
        60 + Math.round(((index + 1) / total) * 20)
      )
      const screenshot = source.captureFile(cap, 'png')
      if (!screenshot) continue

      // Digest the raw bytes, not the possibly-annotated copy: the package
      // content-addresses the unannotated original.
      screenshotDigests.set(cap.id, screenshot.sha256)
      if (options.include.annotations === 'burned') await drawScreenshot(cap, screenshot)
      else data.screenshots.set(cap.id, screenshot)
    }
  }
  // Those drawn above whose annotations have changed since and may hold a Redaction.
  const screenshotsToDraw = () =>
    captures.filter((cap) => {
      const read = answered.get(cap.id)
      if (read === undefined) return false
      const authors = authorsOn(cap)
      return read !== JSON.stringify(authors) && mayHoldRedaction(authors, withoutGroups)
    })
  // Every image with a Redaction gets an entry here, so nothing below can enclose the image itself
  // or a file made from it. A sync can bring a Redaction while an image or a screenshot is drawn, to
  // that one or to another. So all are read again after each round, and one whose annotations are
  // not those its copy was made from is drawn again, until a round finds none. Nothing is awaited
  // after that. One that loses its last Redaction meanwhile keeps the copy that has it.
  const redactedImages = new Map<string, RedactedImage>()
  const imageCopies = new Map<string, PackageFile | null>()
  const undrawnImages = new Map<string, UndrawnCapture>()
  const imagesToDraw = () =>
    imagesToRedact(caseId, options, scope.fileExhibits)
      .map((image) => ({ ...image, read: JSON.stringify(image.authors) }))
      .filter(({ exhibit, read }) => answered.get(exhibit.id) !== read)
  for (;;) {
    const staleScreenshots = screenshotsToDraw()
    const images = imagesToDraw()
    if (staleScreenshots.length === 0 && images.length === 0) break
    for (const cap of staleScreenshots) {
      const screenshot = source.captureFile(cap, 'png')
      if (screenshot) await drawScreenshot(cap, screenshot)
    }
    for (const { exhibit, authors, read } of images) {
      const stored = exhibit.path ? source.storedFile(exhibit.path) : null
      const redacted = await redactImage(stored, authors, agreed.get(exhibit.id))
      answered.set(exhibit.id, read)
      undrawnImages.delete(exhibit.id)
      if ('undrawn' in redacted) {
        undrawnImages.set(exhibit.id, undrawnImage(exhibit, cite(exhibit), redacted.undrawn))
        continue
      }
      imageCopies.set(exhibit.id, redacted.copy && drawnImages.keep(redacted.copy))
      // The copy is in its file now, and is not held here as well.
      redactedImages.set(exhibit.id, { ...redacted, copy: null })
    }
  }
  const [firstUndrawn, ...otherUndrawn] = [...undrawnCaptures.values(), ...undrawnImages.values()]
  if (firstUndrawn) throw new UndrawnAnnotations([firstUndrawn, ...otherUndrawn])

  // From here to the signed `export` entry nothing is awaited. A Derived File is stored and signed
  // while an export prepares, and the chain the package encloses requires each one it names. So
  // the files are found only now, and one whose row was lost gets it back first (#2299).
  const included = new Set([...captures, ...scope.fileExhibits].map(({ id }) => id))
  const chains = readCaseChains(join(getStorageRoot(), caseId))
  const { lost } = restoreDerivedFiles(caseId, scope.fileExhibits, defaultCaptureStore, chains)
  // No row stands for a lost file, so `decidePackageContents` would not miss it, and the package
  // would lack a file its own chain requires. The marker of a Working Copy counts it.
  for (const { exhibitId } of lost) logUnrecovered(workingCopy ? 'warn' : 'info', exhibitId)
  const [firstLost] = lost
  if (firstLost && !workingCopy) {
    const parent = scope.fileExhibits.find(({ id }) => id === firstLost.exhibitId)!
    throw new IpcFailure(
      `The export stopped at "${parent.name}" (Exhibit ${cite(parent)}), and no file was ` +
        `written. A signed record names a file read from it, ${firstLost.path}, which is missing ` +
        'or has changed since. Put the original file back, or export a Working Copy, which leaves ' +
        'it out. If another member added this Exhibit and the file has not arrived yet, sync the ' +
        'Case.'
    )
  }
  const derivedByExhibitId = groupDerivedFiles(listDerivedFilesForCase(caseId))
  // NOT gated on the audit-trail toggle, because this decides what the package
  // CONTAINS and not only what it reports: a Derived File the chain does not
  // anchor (X34 — a legacy thumbnail whose source screenshot could not be
  // verified) must not ship, and that question has to be answered on every
  // export. Resolved through the same binding predicate the standalone verifier
  // uses, so the app and the verifier cannot disagree about which files the
  // chain covers.
  const derivedVerifications = verifyCaseDerivedFiles(
    caseId,
    allExhibits.filter(({ id }) => included.has(id)),
    defaultCaptureStore,
    (path) => source.storedFile(path)?.sha256 ?? null,
    chains
  )

  // One manifest snapshot, taken after every awaited stage and shared by the
  // report and the package. Reading it twice would let the timestamp worker
  // append between the two, so report.html could cite a head the bundled
  // manifest.jsonl does not end at — telling reviewers to reconcile a valid
  // package against a stale hash.
  const manifest = readManifestSnapshot(join(getStorageRoot(), caseId))
  // The other member and lineage chains, read straight after with nothing
  // awaited between, so the package encloses one state of the Case directory.
  const sharedCase = readSharedCaseSnapshot(join(getStorageRoot(), caseId), manifest)
  const caseEntries = caseEntriesOf(manifest, sharedCase)
  data.manifestHead = manifest.head
  // The ids the documents below write for an Exhibit are the chain's (see
  // resolveChainNames); lookups into this export's own maps keep the row id.
  // Resolved over every row of the Case, so no row takes an id another holds.
  const chainNames = resolveChainNames(
    allCaptures,
    allExhibits.filter((exhibit) => exhibit.kind !== 'capture'),
    caseEntries
  )
  const chainIdOf = (id: string): string => chainNames.get(id)?.id ?? id
  // The entry signs confirmed ids; the documents may still use the inferred names (ADR-0059).
  const signedSelection = scoped
    ? confirmedSelection(join(getStorageRoot(), caseId), manifest, sharedCase, [
        ...captures.map(({ id, caseId: rowCaseId, title, url }) => ({
          id,
          caseId: rowCaseId,
          name: title || url,
          citation: data.exhibitCitationByCaptureId.get(id)
        })),
        ...scope.fileExhibits.map((exhibit) => ({
          id: exhibit.id,
          caseId: exhibit.caseId,
          name: exhibit.name,
          citation: cite(exhibit)
        }))
      ])
    : undefined
  // An exclusion names the Exhibit by the id its chain carries.
  const inScope = new Set([...captures, ...scope.fileExhibits].map(({ id }) => chainIdOf(id)))
  data.sharedCase = resolveExportSharedCase(sharedCase, (id) => inScope.has(id))
  data.chainIdByCaptureId = new Map(captures.map(({ id }) => [id, chainIdOf(id)]))
  data.entriesUnderCarriedKeys = signingKeyRanges(manifest.entries, getPublicKeyPem()).some(
    ({ carriedByImportAt }) => carriedByImportAt !== null
  )
  // Asked of every Capture and not of `annotatedCaptures`: one first annotated since that list was
  // read is drawn above all the same.
  const hidden =
    workingCopy && options.include.annotations === 'burned'
      ? partlyHidden(
          captures.map(({ id }) => ({ id, authors: getAnnotationsByAuthor(id) })),
          withoutGroups,
          data
        )
      : new Set<string>()
  // The one decision of what this export encloses, read by the report,
  // evidence.json, the Certification and the zip builders. An Evidence Package
  // encloses every screenshot a signed capture entry anchors, whatever
  // include.screenshots says (#1986); the option still governs the image the
  // report reproduces, which comes from data.screenshots, filled only when it
  // is on.
  const contents = decidePackageContents({
    form: workingCopy
      ? {
          kind: 'working-copy',
          pageArchives: options.include.captures,
          pagesHeldBack: hidden,
          // The copy the report would reproduce: annotation-burned when
          // the option says so.
          operatorScreenshots: data.screenshots,
          redactedImages: imageCopies
        }
      : { kind: 'evidence-package', screenshots: options.include.screenshots },
    entries: caseEntries,
    chainNames,
    captures,
    fileExhibits: scope.fileExhibits,
    derivedFiles: new Map(
      [...derivedByExhibitId].map(([id, files]) => [
        id,
        hidden.has(id)
          ? files.filter(({ derivation }) => derivation !== THUMBNAIL_DERIVATION)
          : files
      ])
    ),
    derivedVerifications,
    source
  })
  data.packagedPaths = new Map(
    captures.map((capture) => {
      const { pageArchive, screenshot, timestampTokenPath } = contents.ofCapture(capture.id)
      return [
        capture.id,
        {
          pageArchive: pageArchive?.path ?? null,
          screenshot: screenshot?.path ?? null,
          timestampToken: timestampTokenPath,
          // The digest of the image the exhibit reproduces, so that the report
          // can label the image with the digest of what it shows.
          screenshotDigest: screenshotDigests.get(capture.id) ?? screenshot?.sha256 ?? null
        }
      ]
    })
  )

  data.tsaTrust = resolveTsaTrust(
    caseEntries,
    contents.timestampTokens.map(({ content }) => Buffer.concat([...content.chunks()]))
  )

  // Resolved from the snapshot above and nowhere else — see resolveExportTrustedTime.
  const trustedTimeByHash = buildTrustedTimeIndexFromEntries(caseEntries)
  const trustedTime = resolveExportTrustedTime(captures, trustedTimeByHash)
  data.preflight = trustedTime.preflight
  data.trustedTimeByCaptureId = trustedTime.byCaptureId
  data.timeLimitByCaptureId = resolveExportTimeLimits(
    captures,
    trustedTime.byCaptureId,
    manifest,
    sharedCase,
    chainIdOf
  )
  data.entrySignatureByCaptureId = resolveEntrySignatures(captures, caseEntries, chainIdOf)
  data.captureEngineByCaptureId = resolveExportCaptureEngine(manifest, sharedCase)
  data.linkSourceByCaptureId = resolveExportLinkSources(manifest, sharedCase)
  data.fileExhibits = buildFileExhibitRecords(scope.fileExhibits, {
    verifications: exhibitVerifications,
    trustedTimeByHash,
    entrySignatures: resolveExhibitEntrySignatures(scope.fileExhibits, caseEntries, chainIdOf),
    chainNames,
    contents,
    cite
  })
  data.derivedFilesByCaptureId = new Map(
    captures.map((capture) => [
      capture.id,
      describeDerivedFiles(contents.ofCapture(capture.id).derivedFiles)
    ])
  )
  // Reconciled against the FULL case, not the exported selection — see the
  // resolver's comment for why a deliberately unselected capture is no orphan.
  // A row the chain names by another id is held under that id.
  data.unreconciledChainCaptureIds = resolveUnreconciledChainCaptures(
    allCaptures.map((capture) => ({ ...capture, id: chainIdOf(capture.id) })),
    manifest.entries
  )

  const packageMeta: PackageMeta = {
    caseNumber: caseData.caseNumber,
    isDemo: caseData.isDemo,
    purposeOrAuthority: options.purposeOrAuthority,
    notes: notes?.map((note) => noteNamedByChain(note, chainIdOf)) ?? null,
    pinNotesLeftOut,
    pagesLeftOut: options.include.captures ? pagesLeftOut(captures, hidden) : new Set(),
    // A redacted image leaves out every file made from it, so none of its files is missing.
    lostDerivedFileCount: lost.filter(({ exhibitId }) => !redactedImages.has(exhibitId)).length,
    redactedImages: new Map(
      [...redactedImages].map(([id, { redactions, leftOut }]) => [
        chainIdOf(id),
        {
          // Of a file that is gone there is nothing to say but what was made from it.
          copied: Boolean(imageCopies.get(id)),
          redactions,
          leftOut,
          hadDerivedFiles:
            derivedByExhibitId.has(id) || lost.some(({ exhibitId }) => exhibitId === id)
        }
      ])
    ),
    deletedCaptureIds: new Set(
      (notes ?? []).flatMap(({ captureId }) =>
        captureId && captureRepo.getCapture(captureId) === undefined ? [captureId] : []
      )
    )
  }
  let zip: EvidenceZipResult
  if (workingCopy) {
    // No report, no certification: the Working Copy deliberately carries no
    // evidentiary documents at all (#399, ADR-0010).
    onProgress?.('Packaging working copy...', 90)
    zip = buildWorkingCopyZip(caseId, data, packageMeta, contents)
  } else {
    onProgress?.('Generating report...', 80)
    const report = documentFile(buildReportParts(data, options))
    onProgress?.('Packaging evidence...', 90)
    zip = buildEvidenceZip(caseId, data, report, manifest, sharedCase, packageMeta, contents)
  }
  const { entries, packageHash, verificationResult } = zip

  // Record the export as a signed, hash-chained audit entry (#124) — for
  // BOTH classes: a Working Copy extraction must not go silent on the audit
  // trail, it is recorded and marked as one (#399). Ordering is deliberate:
  // the entries (and thus packageHash) are built from the manifest tail
  // BEFORE this append, so packageHash does not — and must not — cover this
  // entry. The bundled manifest.jsonl copy therefore lags the live case
  // manifest by exactly this one entry; the entry itself ships beside it as
  // export-entry.json, so a reviewer can still reconcile the two files.
  //
  // Write-ahead + rollback (#398): the entry is appended BEFORE the zip is
  // written so its signed line can be packaged. If the append throws, nothing
  // has been written; if the zip write then fails, the manifest is truncated
  // back to its anchor so it never records an export that produced no
  // package. Everything between the snapshot read above and this append is
  // synchronous, so the entry's prevHash is the bundled chain head — the link
  // the verifier checks before trusting the entry's scope.
  const caseDir = join(getStorageRoot(), caseId)
  // Creating a Case writes no Case directory, so one with no stored record gets it here (#2475).
  // One that has a record and no directory has lost it: the export fails, rather than sign a new
  // chain in place of the lost one. hasStoredRecord says what it reads and what it cannot see.
  if (!caseRepo.hasStoredRecord(caseId)) ensureCaseDir(caseId)
  initManifest(caseDir)
  const appended = appendManifestEntry(caseDir, {
    type: 'export',
    caseId,
    timestamp: data.exportTimestamp,
    operatorId: data.installationId,
    operatorName: data.operatorName,
    toolVersion: resolveToolVersion(),
    packageHash,
    verificationResult,
    // Omitted — never ''/[]/null — on case-scoped exports so their entries
    // stay byte-identical to pre-scope ones (#398, ADR-0009).
    //
    // The list carries the Exhibit ids in scope, of every kind (#1156, D3):
    // a Capture's Exhibit id IS its capture id, so the field's name, shape
    // and meaning are unchanged and a capture-only selection produces the
    // same entry it always did. It is the package's only signed statement of
    // what it encloses, so an Exhibit left out has to be accounted for here
    // or the verifier has nothing to read its absence from. Each id is the
    // one the Exhibit's own entry carries, which is the id the verifier
    // matches it against (#1657), and a confirmed one (ADR-0059).
    ...(signedSelection ? { scope: 'selection' as const, captureIds: signedSelection } : {}),
    // Omitted — never 'evidence'/null — on evidence exports, the same
    // omit-when-absent discipline as `scope` (#399, ADR-0010).
    ...(workingCopy ? { exportClass: 'working-copy' as const } : {})
  })
  try {
    // The signed line itself, unshifted exactly like evidence.json: outside
    // `artifacts` and outside packageHash, which was computed before the
    // entry existed — covering it would be circular. This is the package's
    // trusted statement of its own scope: the verifier checks its signature,
    // its prevHash against the bundled chain head, and its recomputed
    // entryHash before trusting captureIds (#398).
    //
    // Not shipped in a Working Copy: with no bundled manifest or signing key
    // the line proves nothing there, and shipping evidence-shaped material
    // in a non-evidentiary export is exactly what the class split forbids.
    if (!workingCopy) entries.unshift({ name: PACKAGE_ROOT_FILES.exportEntry, data: appended.line })
    writeStoredZip(options.outputPath, entries)
  } catch (err) {
    rollbackManifestEntry(caseDir, appended.anchorBytes)
    throw err
  }
  onProgress?.('Complete', 100)
}

// Per-package facts that ride beside ExportData (which is the report
// renderer's shape and deliberately not widened here): the Case fields the
// Certification and the Working Copy marker state, and the notes packaged as
// content. `notes` null means excluded; [] means included-but-none.
// `deletedCaptureIds` are the Captures those notes link that this database no
// longer holds: a note of a Shared Case keeps its link to a deleted Capture
// (#1877). A link to a live Capture of another Case is not among them.
interface PackageMeta {
  caseNumber?: string
  isDemo: boolean
  purposeOrAuthority?: string
  notes: Note[] | null
  // Pin notes left out of notes.md because this export does not include pins (#2540).
  pinNotesLeftOut: number
  // The Captures whose saved page a Working Copy leaves out, by row id (#2615).
  pagesLeftOut: ReadonlySet<string>
  // Signed Derived Files that have no row and no file with the signed bytes (#2299).
  lostDerivedFileCount: number
  // What a Working Copy says of each uploaded image with a Redaction, by its chain id (#1195).
  redactedImages: ReadonlyMap<string, RedactedImageFacts>
  deletedCaptureIds: ReadonlySet<string>
}

interface RedactedImageFacts extends Pick<RedactedImage, 'redactions' | 'leftOut'> {
  copied: boolean
  hadDerivedFiles: boolean
}

/** The Exhibits one export covers, and what a selection leaves behind. */
interface ExportScope {
  captures: Capture[]
  /** Committed Exhibits of every other kind, in Exhibit Number order. */
  fileExhibits: Exhibit[]
  /** Committed non-Capture Exhibits the case holds and this export omits. */
  excludedExhibitCount: number
}

/**
 * Resolves the exported Exhibit set (#398, and #1156 D3).
 *
 * `captureIds` carries Exhibit ids, not a second id space: a Capture's Exhibit
 * id IS its capture id (X35), so a selection naming an attachment needs no new
 * key on ExportOptions and no manifest schema bump — the signed export entry
 * keeps the field and the shape it has always had.
 *
 * A selection must name at least one Exhibit and every id must exist in the
 * case: silently narrowing what the operator asked to export would sign a scope
 * the operator never chose.
 */
function resolveScopedExhibits(
  allCaptures: Capture[],
  allExhibits: Exhibit[],
  captureIds?: string[]
): ExportScope {
  if (captureIds?.length === 0) {
    throw new Error('Selection-scoped export requires at least one exhibit')
  }
  const scope = scopeExhibits(allCaptures, allExhibits, captureIds)
  const found = new Set([...scope.captures, ...scope.fileExhibits].map(({ id }) => id))
  const missing = [...new Set(captureIds)].filter((id) => !found.has(id))
  if (missing.length > 0) {
    throw new Error(`Selected exhibits not found in this case: ${missing.join(', ')}`)
  }
  return scope
}

/**
 * The Exhibits a selection covers, without the refusals above: the preflight counts an empty
 * selection as nothing and passes over an id the Case no longer holds.
 */
function scopeExhibits(
  allCaptures: Capture[],
  allExhibits: Exhibit[],
  captureIds?: string[]
): ExportScope {
  const committed = allExhibits.filter((exhibit) => exhibit.kind !== 'capture')
  if (captureIds === undefined) {
    return { captures: allCaptures, fileExhibits: committed, excludedExhibitCount: 0 }
  }
  const selected = new Set(captureIds)
  const fileExhibits = committed.filter((exhibit) => selected.has(exhibit.id))
  return {
    captures: allCaptures.filter((c) => selected.has(c.id)),
    fileExhibits,
    excludedExhibitCount: committed.length - fileExhibits.length
  }
}

/**
 * Per-entry signature status for committed Exhibits, read from the same
 * manifest snapshot `resolveEntrySignatures` reads for Captures and folded the
 * same way: the LAST `exhibit` entry for an id wins, an Exhibit its own id
 * names no entry for is looked up under its chain name, and an Exhibit with no
 * entry under either is stated as `no-entry` rather than left absent.
 */
export function resolveExhibitEntrySignatures(
  exhibits: Exhibit[],
  entries: Record<string, unknown>[],
  chainIdOf: (id: string) => string
): Map<string, EntrySignatureStatus> {
  const byExhibitId = new Map<string, EntrySignatureStatus>()
  for (const entry of entries) {
    if (entry.type !== 'exhibit' || typeof entry.exhibitId !== 'string') continue
    // `exhibit` entries are schema 3 by construction, so they are signed or
    // they are not entries this build wrote; the discriminator is the same one
    // the capture axis uses rather than the entry type's minimum version.
    const schemaVersion = typeof entry.schemaVersion === 'number' ? entry.schemaVersion : 1
    byExhibitId.set(
      entry.exhibitId,
      schemaVersion >= 2 && typeof entry.signature === 'string' ? 'signed' : 'unsigned-legacy'
    )
  }
  for (const exhibit of exhibits) {
    if (byExhibitId.has(exhibit.id)) continue
    byExhibitId.set(exhibit.id, byExhibitId.get(chainIdOf(exhibit.id)) ?? 'no-entry')
  }
  return byExhibitId
}

/** How a signed entry names one Exhibit: its id, and a non-Capture Exhibit's storage path. */
export interface ChainName {
  id: string
  path: string | null
}

/**
 * The name each renamed Exhibit's signed entry gives it, keyed by row id
 * (#1657). An archive import that renames a colliding row id leaves the
 * inherited entry naming the id it was signed under, and both verifiers look
 * for an Exhibit's file, its index rows and its place in a signed selection
 * under the entry's id. So every document an export writes names a renamed
 * Exhibit the way its entry does.
 *
 * A row counts as renamed only when no entry of its kind, in any chain the
 * package encloses, carries its own id: a row its own id is signed under keeps
 * it whatever its stored index says, since that index is editable and can land
 * on another row's entry for the same bytes. A renamed row takes the id of the
 * entry at its own index, of its kind and over its bytes (a Shared Case's
 * chains share index numbers), and only when that is one id, held by no other
 * row of the Case and claimed by no other renamed row. Any other row is absent
 * here and keeps its own name.
 */
export function resolveChainNames(
  captures: Capture[],
  exhibits: Exhibit[],
  entries: Record<string, unknown>[]
): Map<string, ChainName> {
  const idIn = (entry: Record<string, unknown>, type: 'capture' | 'exhibit'): unknown =>
    entry.type !== type ? undefined : type === 'capture' ? entry.captureId : entry.exhibitId
  const byIndex = new Map<number, Record<string, unknown>[]>()
  const signedIds = new Set<string>()
  for (const entry of entries) {
    for (const type of ['capture', 'exhibit'] as const) {
      const id = idIn(entry, type)
      if (typeof id === 'string') signedIds.add(`${type}:${id}`)
    }
    if (typeof entry.index !== 'number') continue
    const atIndex = byIndex.get(entry.index) ?? []
    atIndex.push(entry)
    byIndex.set(entry.index, atIndex)
  }
  const rows = [
    ...captures.map(({ id, manifestIndex, hash }) => ({
      id,
      index: manifestIndex,
      contentHash: hash,
      type: 'capture' as const
    })),
    ...exhibits.map(({ id, manifestSeq, contentHash }) => ({
      id,
      index: manifestSeq,
      contentHash,
      type: 'exhibit' as const
    }))
  ]
  const rowIds = new Set(rows.map(({ id }) => id))
  const claims = new Map<string, Array<{ rowId: string; name: ChainName }>>()
  for (const { id: rowId, index, contentHash, type } of rows) {
    if (typeof index !== 'number' || signedIds.has(`${type}:${rowId}`)) continue
    const candidates = (byIndex.get(index) ?? []).flatMap((entry): ChainName[] => {
      const id = idIn(entry, type)
      if (typeof id !== 'string' || entry.contentHash !== contentHash) return []
      return [{ id, path: typeof entry.path === 'string' ? entry.path : null }]
    })
    if (new Set(candidates.map(({ id }) => id)).size !== 1) continue
    const [name] = candidates
    if (rowIds.has(name.id)) continue
    claims.set(name.id, [...(claims.get(name.id) ?? []), { rowId, name }])
  }
  const names = new Map<string, ChainName>()
  for (const claimants of claims.values()) {
    if (claimants.length === 1) names.set(claimants[0].rowId, claimants[0].name)
  }
  return names
}

/** A note as notes.md states it: what it points at, in the ids the chain uses. */
function noteNamedByChain(note: Note, chainIdOf: (id: string) => string): Note {
  return {
    ...note,
    ...(note.captureId ? { captureId: chainIdOf(note.captureId) } : {}),
    ...(note.anchor
      ? { anchor: { ...note.anchor, captureId: chainIdOf(note.anchor.captureId) } }
      : {}),
    ...(note.pin ? { pin: { ...note.pin, captureId: chainIdOf(note.pin.captureId) } } : {})
  }
}

/**
 * Verifies committed non-Capture Exhibits through the app's own Exhibit verify
 * path (X37), so `exhibits:verify` and an export's verification run cannot
 * report different states for the same bytes. Captures keep the MHTML-aware
 * capture path above for exactly the same reason.
 */
async function verifyFileExhibits(
  caseId: string,
  exhibits: Exhibit[],
  onItem?: (done: number, total: number) => void
): Promise<Map<string, ExhibitVerification>> {
  const results = new Map<string, ExhibitVerification>()
  for (const [index, exhibit] of exhibits.entries()) {
    results.set(exhibit.id, await verifyExhibit(caseId, exhibit.id))
    onItem?.(index + 1, exhibits.length)
  }
  return results
}

/**
 * The Derived Files of one Exhibit as the documents report them (X17): the
 * row's facts beside what the contents decision found for it. A file no
 * manifest line names is not enclosed and not listed in evidence.json, and the
 * omission is disclosed by whatever each class carries: report.html and the
 * certification's contents line in an Evidence Package, the count in
 * WORKING-COPY.json in a Working Copy.
 */
function describeDerivedFiles(decided: readonly DerivedFileContents[]): ExportDerivedFile[] {
  return decided.map(({ file, anchoring, enclosed }) => ({
    id: file.id,
    derivation: file.derivation,
    toolVersion: file.toolVersion,
    contentHash: file.contentHash,
    storedPath: file.path,
    anchoring,
    packagedPath: enclosed?.path ?? null,
    manifestIndex: file.manifestSeq
  }))
}

/** Everything the report, the certification and evidence.json say about one
 * committed non-Capture Exhibit, resolved once from the snapshot the package is
 * built from — the same discipline the capture axes follow (#492, #611). */
interface FileExhibitInputs {
  verifications: Map<string, ExhibitVerification>
  trustedTimeByHash: Map<string, TrustedTimeResult>
  entrySignatures: Map<string, EntrySignatureStatus>
  chainNames: Map<string, ChainName>
  contents: PackageContents
  cite: ExhibitCitationResolver
}

function buildFileExhibitRecords(
  exhibits: Exhibit[],
  inputs: FileExhibitInputs
): ExportFileExhibit[] {
  return exhibits.map((exhibit) => {
    const decided = inputs.contents.ofFileExhibit(exhibit.id)
    const verification = inputs.verifications.get(exhibit.id)
    // Named as its signed entry names it — see resolveChainNames. Everything
    // keyed above and below still reads the row's own id.
    const named = inputs.chainNames.get(exhibit.id)
    return {
      id: named?.id ?? exhibit.id,
      kind: exhibit.kind,
      origin: exhibit.origin,
      exhibitNumber: exhibit.exhibitNumber,
      citation: inputs.cite(exhibit),
      name: exhibit.name,
      contentHash: exhibit.contentHash,
      storedPath: exhibit.path,
      sizeBytes: exhibit.sizeBytes,
      committedAt: exhibit.committedAt,
      manifestIndex: exhibit.manifestSeq,
      packagedPath: decided.enclosed?.path ?? null,
      timestampTokenPath: decided.timestampTokenPath,
      derivedFiles: describeDerivedFiles(decided.derivedFiles),
      trustedTime: inputs.trustedTimeByHash.get(exhibit.contentHash) ?? UNSTAMPED,
      entrySignature: inputs.entrySignatures.get(exhibit.id) ?? 'no-entry',
      ...(verification !== undefined ? { verification } : {})
    }
  })
}

/**
 * What the package holds, counted by kind (ADR-0023). The Certification's
 * contents line and the Working Copy marker both state these: "1 capture" over
 * a package that also encloses three committed documents describes something
 * the package is not.
 */
function exhibitKindCounts(data: ExportData): {
  exhibitCountsByKind: Record<string, number>
  derivedFileCount: number
  unanchoredDerivedFileCount: number
  unverifiableDerivedFileCount: number
  missingDerivedFileCount: number
} {
  const exhibitCountsByKind: Record<string, number> = {}
  let derivedFileCount = 0
  let unanchoredDerivedFileCount = 0
  let unverifiableDerivedFileCount = 0
  let missingDerivedFileCount = 0
  // Two axes, not one. ENCLOSURE is decided by `packagedPath` alone — the same
  // field the zip and evidence.json are built from — and partitions the Case's
  // Derived Files three ways. ANCHORING is a separate disclosure over the same
  // files: counting a `chain-unverified` file as unverifiable INSTEAD of
  // answering the enclosure question put a file whose bytes could not be read
  // under the certification's "enclosed" clause, which the zip and the report
  // both correctly omitted.
  const count = (files: ExportDerivedFile[]): void => {
    for (const file of files) {
      if (file.packagedPath) derivedFileCount++
      else if (file.anchoring === 'no-entry') unanchoredDerivedFileCount++
      // A manifest entry names it and the export's single read of its bytes
      // failed, so it is in neither the package nor evidence.json.
      else missingDerivedFileCount++
      if (file.anchoring === 'chain-unverified') unverifiableDerivedFileCount++
    }
  }
  for (const exhibit of data.fileExhibits) {
    exhibitCountsByKind[exhibit.kind] = (exhibitCountsByKind[exhibit.kind] ?? 0) + 1
    count(exhibit.derivedFiles)
  }
  for (const files of data.derivedFilesByCaptureId.values()) count(files)
  return {
    exhibitCountsByKind,
    derivedFileCount,
    unanchoredDerivedFileCount,
    unverifiableDerivedFileCount,
    missingDerivedFileCount
  }
}

/** Derived Files grouped by the Exhibit they were computed from. */
function groupDerivedFiles(files: DerivedFile[]): Map<string, DerivedFile[]> {
  const byExhibitId = new Map<string, DerivedFile[]>()
  for (const file of files) {
    const existing = byExhibitId.get(file.exhibitId)
    if (existing) existing.push(file)
    else byExhibitId.set(file.exhibitId, [file])
  }
  return byExhibitId
}

interface EvidenceZipResult {
  // Zip entries ready for writeStoredZip. Returned unwritten so the caller can
  // append the export manifest entry first and unshift its signed line as
  // export-entry.json before sealing the package (#398).
  entries: ArtifactAccumulator['entries']
  packageHash: string
  verificationResult: ExportVerificationResult
}

/**
 * The Case directory as the byte source of an export (#1156 round 5). The
 * contents decision reads each file it encloses through this, once, and every
 * downstream fact about that file (the zip entry, the evidence.json row, the
 * report's enclosure sentence, the certification's counts) comes from what
 * that one read returned. A probe at classification and a second read at
 * assembly is what let report.html name a path the zip did not contain.
 *
 * That read hashes the file in chunks and keeps none of it (#932). The zip
 * writer and the report's screenshot read the file again, and each of those
 * reads stops the export when its bytes are not the ones the first read
 * hashed (`readPackageFile`).
 *
 * `verifyCaseDerivedFiles` takes its hash of a Derived File from this read. It
 * is not the only read of an Exhibit's bytes: when the audit trail is included
 * `verifyExhibit` hashes committed Exhibits and `verifyCaptures` hashes each
 * file a Capture's signed entry anchors. A read failure there is the `missing`
 * verification status the documents render. What this read decides, and nothing
 * else does, is whether the file is in the package.
 *
 * A non-Capture Exhibit or a Derived File that exists and cannot be read (a
 * lock, a permission, a disconnected share) reads as null, the same answer as
 * an absent file. Where a signed entry records the file, an Evidence Package
 * export stops on that null (`ExportForm` in the contents package, #2225);
 * otherwise the file is disclosed as not enclosed and the export carries on.
 *
 * A Capture's own file is different. `CaptureStore.artifactFile` does not
 * catch, so one that is present but unreadable fails the whole export with
 * that error and writes no package: loud, and never a package narrowed
 * without saying so.
 */
function caseDirectoryByteSource(): PackageByteSource {
  return {
    captureFile: ({ caseId, id }, type) => defaultCaptureStore.artifactFile(caseId, id, type),
    storedFile: (storedPath) => {
      try {
        return readPackageFile(defaultCaptureStore.resolveAbsolute(storedPath))
      } catch {
        return null
      }
    }
  }
}

/**
 * The index rows of an Exhibit's Derived Files (X31).
 *
 * The index lists exactly what the package encloses, and nothing else — it
 * writes a row only where `packagedPath` is set, which is set only where the
 * export's single read of the bytes succeeded. A file no entry names is
 * neither packaged nor listed, so the index cannot attribute to an Exhibit a
 * file nothing in the chain says was computed from it. A file that IS anchored
 * but whose bytes could not be read is not listed either; an Evidence Package
 * export stops on one (`ExportForm` in the contents package, #2225), so only a
 * Working Copy, which is not verifiable (ADR-0010), reaches that case.
 */
function derivedFileRows(
  files: ExportDerivedFile[]
): Array<{ derivation: string; contentHash: string; path: string }> {
  return files.flatMap(({ derivation, contentHash, packagedPath }) =>
    packagedPath ? [{ derivation, contentHash, path: packagedPath }] : []
  )
}

/** One committed non-Capture Exhibit as evidence.json lists it. */
function describeExhibit(exhibit: ExportFileExhibit, enclosed: boolean) {
  return {
    id: exhibit.id,
    kind: exhibit.kind,
    origin: exhibit.origin,
    exhibitNumber: exhibit.exhibitNumber,
    name: exhibit.name,
    contentHash: exhibit.contentHash,
    path: enclosed ? exhibit.packagedPath : null,
    sizeBytes: exhibit.sizeBytes,
    committedAt: exhibit.committedAt,
    manifestIndex: exhibit.manifestIndex,
    trustedTime: exhibit.trustedTime.trustedTime,
    tsaName: exhibit.trustedTime.tsaName,
    stampedAt: exhibit.trustedTime.stampedAt,
    timestampTokenPaths: exhibit.timestampTokenPath ? [exhibit.timestampTokenPath] : []
  }
}

/**
 * Which key signed which entries of the bundled chain (#1657), by the rule the
 * package verifier applies (the KEY RULE in `@shared/verify/manifestChain`) and
 * verify.sh step 2 repeats: an entry verifies under the key the first `import`
 * entry after it carries, or under this installation's key when none follows.
 */
function signingKeyRanges(
  entries: Record<string, unknown>[],
  publicKeyPem: string
): SigningKeyRange[] {
  const fingerprint = (pem: string): string => sha256(Buffer.from(pem, 'utf-8'))
  const ranges: SigningKeyRange[] = []
  let fromIndex = 0
  entries.forEach(({ type, sourcePublicKeyPem }, position) => {
    if (type !== 'import' || typeof sourcePublicKeyPem !== 'string') return
    if (position > fromIndex) {
      ranges.push({
        fromIndex,
        toIndex: position - 1,
        fingerprint: fingerprint(sourcePublicKeyPem),
        carriedByImportAt: position
      })
    }
    fromIndex = position
  })
  if (entries.length > fromIndex) {
    ranges.push({
      fromIndex,
      toIndex: entries.length - 1,
      fingerprint: fingerprint(publicKeyPem),
      carriedByImportAt: null
    })
  }
  return ranges
}

/**
 * Which roots a package encloses and what the report says of the rest (#587). A
 * listed root is enclosed when a token in the chains names its service, in any
 * chain, over an Exhibit or an entry, a deleted Capture's token included. The
 * authority in Settings plays no part: it says who is asked next, not who signed.
 */
export function resolveTsaTrust(
  caseEntries: Record<string, unknown>[],
  enclosedTokens: Buffer[]
): ReportData['tsaTrust'] {
  const named = new Set<string>()
  let unlistedToken = false
  let unlistedRequiredToken = enclosedTokens.some((token) => listedServicesIn(token).length === 0)
  for (const { subject, tsaToken } of caseEntries.filter(isTimestampEntry)) {
    if (typeof tsaToken !== 'string') continue
    const services = listedServicesIn(Buffer.from(tsaToken, 'base64'))
    services.forEach(({ name }) => named.add(name))
    if (services.length > 0) continue
    unlistedToken = true
    if (subject === 'entry') unlistedRequiredToken = true
  }
  return {
    roots: KNOWN_TSA_SERVICES.filter(({ name }) => named.has(name)),
    unlistedToken,
    unlistedRequiredToken
  }
}

function tsaTrustNote({ roots, unlistedToken }: ReportData['tsaTrust']): string | null {
  const sentences = [
    ...(roots.length > 0
      ? [
          'Each enclosed root is a convenience copy. Compare its SHA-256 fingerprint with the ' +
            'value the service publishes before you rely on it.'
        ]
      : []),
    ...(unlistedToken
      ? [
          'At least one token names a service whose root this package does not enclose. Obtain ' +
            'that root yourself, from a source outside this package.'
        ]
      : [])
  ]
  return sentences.length > 0 ? sentences.join(' ') : null
}

function buildEvidenceZip(
  caseId: string,
  data: ExportData,
  report: HashedZipSource,
  manifest: ManifestSnapshot,
  sharedCase: SharedCaseSnapshot,
  meta: PackageMeta,
  contents: PackageContents
): EvidenceZipResult {
  const { entries, artifacts, add } = createArtifactAccumulator()

  const manifestJsonl = manifest.jsonl
  const caseEntries = caseEntriesOf(manifest, sharedCase)
  const latestManifestEntry = manifest.head

  const chainIdOf = (id: string): string => data.chainIdByCaptureId.get(id) ?? id
  for (const token of contents.timestampTokens) add(token.path, token.content)
  // Certificate material is gathered from every token the manifest carries,
  // including one the contents decision refuses to enclose: the bundle is
  // chain-building material for the authority rather than a claim about any
  // Exhibit, and narrowing it is not what #1108 ruled on.
  //
  // Deduped by PEM block: every token of one authority carries the same
  // responder/intermediate certs, and a chain repeated per token is noise a
  // verifier has to wade through (#579).
  const timestampTokenCertPems = new Set<string>()
  for (const entry of caseEntries.filter(isTimestampEntry)) {
    if (typeof entry.tsaToken !== 'string') continue
    const token = Buffer.from(entry.tsaToken, 'base64')
    try {
      for (const pem of splitPemBlocks(extractTimestampTokenCertificatesPem(token))) {
        timestampTokenCertPems.add(pem)
      }
    } catch {
      // A malformed token contributes no certificate material to the TSA chain
      // bundle, and the contents decision keeps it out of the package too.
    }
  }

  const publicKeyPem = getPublicKeyPem()

  add(PACKAGE_ROOT_FILES.manifest, manifestJsonl)
  // Every other member's chain and every lineage chain, byte-for-byte and
  // under the name it has in the Case directory: each verifies under its own
  // member's key, which the Owner's `member-add` entries carry.
  for (const chain of sharedCase.chains) add(chain.path, chain.jsonl)
  add(PACKAGE_ROOT_FILES.report, report)
  add(
    PACKAGE_ROOT_FILES.certification,
    buildCertification(
      {
        caseName: data.caseName,
        caseNumber: meta.caseNumber,
        isDemo: meta.isDemo,
        purposeOrAuthority: meta.purposeOrAuthority,
        manifestHead: data.manifestHead,
        signingKeyFingerprint: sha256(Buffer.from(publicKeyPem, 'utf-8')),
        signingKeyRanges: signingKeyRanges(manifest.entries, publicKeyPem),
        contents: {
          captureCount: data.captures.filter(({ method }) => method !== 'duplicate').length,
          duplicateCount: data.captures.filter(({ method }) => method === 'duplicate').length,
          // Captures whose screenshot the package encloses, which with
          // screenshots off is more than the report reproduces.
          screenshotCount: data.captures.filter(({ id }) => data.packagedPaths.get(id)?.screenshot)
            .length,
          noteCount: meta.notes?.length ?? 0,
          ...exhibitKindCounts(data)
        },
        exportTimestamp: data.exportTimestamp,
        installationId: data.installationId,
        operatorName: data.operatorName,
        operatorRole: data.operatorRole,
        operatorOrganization: data.operatorOrganization,
        tsaUrl: data.tsaUrl,
        tsaEnabled: data.tsaEnabled,
        captures: pairCapturesWithTrustedTime(
          data.captures,
          data.trustedTimeByCaptureId,
          data.timeLimitByCaptureId
        ),
        entrySignatureByCaptureId: data.entrySignatureByCaptureId,
        // Numbered Captures only, the rule report.html cites by.
        exhibitCitationByCaptureId: new Map(
          [...data.exhibitCitationByCaptureId].filter(
            ([id]) => (data.exhibitNumberByCaptureId.get(id) ?? 0) > 0
          )
        ),
        // The same single resolution the report renders, so the two documents
        // cannot report different states for one Exhibit (#492, #611).
        exhibits: data.fileExhibits.map((exhibit) => ({
          id: exhibit.id,
          kind: exhibit.kind,
          name: exhibit.name,
          exhibitNumber: exhibit.exhibitNumber,
          trustedTime: exhibit.trustedTime,
          entrySignature: exhibit.entrySignature
        })),
        sharedCase: data.sharedCase,
        // Read from the signed entries the report reads, never from the rows.
        holdsBackgroundPersona: data.captures.some(({ id }) => {
          const engine = data.captureEngineByCaptureId.get(chainIdOf(id))
          return engine?.chainVerified === true && engine.backgroundPersonaLabel !== undefined
        }),
        holdsCompanionCapture: holdsCompanionCapture(data)
      },
      resolveToolVersion()
    )
  )
  add(PACKAGE_ROOT_FILES.signingPublicKey, publicKeyPem)
  add(
    PACKAGE_ROOT_FILES.verifyRunbook,
    buildVerifyRunbook(
      {
        requiredSchemaVersion: resolveRequiredReaderSchemaVersion(manifest, sharedCase),
        readerSchemaVersion: MANIFEST_SCHEMA_VERSION,
        // The version report.html names, so the two documents cannot disagree.
        appVersion: data.toolVersion
      },
      {
        // Read from the signed entries the report reads, never from the rows.
        holdsPassiveCapture: data.captures.some(
          ({ id }) =>
            data.captureEngineByCaptureId.get(chainIdOf(id))?.launchedMethod === 'launched-passive'
        ),
        holdsCompanionCapture: holdsCompanionCapture(data)
      }
    )
  )
  // The runbook's executable form (#584). Written through add() like every other
  // packaged document, so it lands in artifacts[] and in packageHash: a script
  // that verifies the package is worth no more than the package's own account of
  // it, and step 1 re-hashes it along with everything else.
  add(PACKAGE_ROOT_FILES.verifyScript, VERIFY_SCRIPT)
  // Operator notes as package content (#399): written through add() so the
  // file participates in packageHash and the artifact index like every other
  // packaged document. Written even when the case has none — "0 notes existed"
  // must stay distinguishable from "notes were excluded" (the Court exhibit).
  if (meta.notes !== null) {
    add(
      PACKAGE_ROOT_FILES.notes,
      buildNotesMarkdown(
        data.caseName,
        data.exportTimestamp,
        meta.notes,
        data.selectionScope,
        meta.deletedCaptureIds,
        meta.pinNotesLeftOut
      )
    )
  }

  // Anchor and chain-building material ship as separate files (#579): a single
  // bundle that mixes the token-carried cross-signed root with the self-signed
  // one makes `openssl ts -verify -CAfile` resolve the wrong root and fail, and
  // leaves ambiguous which certificate the verifier is being asked to trust.
  const { roots } = data.tsaTrust
  add(PACKAGE_ROOT_FILES.tsaIntermediates, [...timestampTokenCertPems].join('\n') + '\n')
  for (const { rootFile, rootPem } of roots) add(rootFile, rootPem)
  const digicertRoot = roots.find(({ rootFile }) => rootFile === PACKAGE_ROOT_FILES.tsaRoot)

  // Every enclosed file, in the order the contents decision gives: each
  // Capture's own files, then each other Exhibit's file and Derived Files
  // under the kind subdirectory the Case store uses, then each Capture's
  // Derived Files. The paths come from the same helpers the standalone
  // verifier derives them with, so a file this writes is a file the verifier
  // looks for.
  for (const file of contents.files) add(file.path, file.content)

  const capturesMissingContent = data.captures
    .filter(({ id }) => contents.ofCapture(id).pageArchive === null)
    .map(({ id }) => id)
  const captureEvidence = data.captures.map((capture) => {
    const id = chainIdOf(capture.id)
    const { pageArchive, screenshot, transactionRecord, pdf, timestampTokenPath } =
      contents.ofCapture(capture.id)
    const verification = data.verifications.find((v) => v.captureId === capture.id)
    // Same single resolution report.html and certification.html render, for the
    // same reason plus one this artifact has on its own: the package verifier
    // re-derives the axis from the bundled manifest.jsonl (evidencePackage.ts,
    // `chain.trustedTimes`), and that file IS this snapshot. Reading anything else
    // here — the verification's earlier manifest read, or the DB mirror — puts
    // evidence.json at odds with the manifest it ships beside.
    const trusted = data.trustedTimeByCaptureId.get(capture.id) ?? UNSTAMPED

    // The screenshot is content-addressed (#118): its file name is the sha256
    // of the raw on-disk bytes, not of the possibly-annotated report copy, so
    // the digest matches the screenshotHash anchored at ingest. The .txt
    // sidecar's integrity is bound by textSha256 below and the signed entry;
    // it is not re-bundled (its content already surfaces in report.html and
    // the MHTML page).
    return {
      id,
      title: capture.title,
      url: capture.url,
      capturedAt: capture.timestamp,
      manifestIndex: capture.manifestIndex,
      entryHash: capture.entryHash,
      storedHash: capture.hash,
      integrityStatus: verification?.status,
      trustedTime: trusted.trustedTime,
      tsaName: trusted.tsaName,
      stampedAt: trusted.stampedAt,
      mhtmlPath: pageArchive?.path ?? null,
      mhtmlSha256: pageArchive?.sha256 ?? null,
      screenshotPath: screenshot?.path ?? null,
      screenshotSha256: screenshot?.sha256 ?? null,
      transactionRecordPath: transactionRecord?.path ?? null,
      transactionRecordSha256: transactionRecord?.sha256 ?? null,
      pdfPath: pdf?.path ?? null,
      pdfSha256: pdf?.sha256 ?? null,
      textSha256: capture.textHash ?? null,
      // Corroboration-only TLS cert chain (#123, ADR-0002). NOT bound to the
      // captured transaction — the origin was re-contacted from the main process
      // AFTER storage, so this records the cert served at `refetchedAt`, which
      // differs from `capturedAt`. Surfaced labelled as corroboration; both
      // timestamps are present so a reviewer understands the interval.
      tlsCorroboration: capture.tlsCertChain ?? null,
      // evidence.json keeps this as a list; an Exhibit has at most one token path.
      timestampTokenPaths: timestampTokenPath ? [timestampTokenPath] : []
    }
  })

  // Every committed Exhibit of every other kind, keyed by Exhibit id with the
  // stored extension (D1), with its Derived Files beside it.
  const exhibitsMissingContent = data.fileExhibits
    .filter(({ packagedPath }) => !packagedPath)
    .map(({ id }) => id)
  const exhibitEvidence = data.fileExhibits.map((exhibit) => ({
    ...describeExhibit(exhibit, exhibit.packagedPath !== null),
    derivedFiles: derivedFileRows(exhibit.derivedFiles)
  }))

  // A Capture is an Exhibit too (X35), so it appears in the same list — the
  // index a reader consults to see what the package holds is one list over
  // every kind, not one per kind.
  const captureExhibits = data.captures.map((capture) => {
    const derived = data.derivedFilesByCaptureId.get(capture.id) ?? []
    // Total over the captures by construction: `insertCapture` writes the
    // Exhibit row in the same transaction, and the v34 migration numbered every
    // Capture that predates it.
    const number = data.exhibitNumberByCaptureId.get(capture.id) ?? 0
    const id = chainIdOf(capture.id)
    return {
      id,
      kind: 'capture',
      origin: capture.method ?? 'extension',
      exhibitNumber: number,
      name: capture.title,
      contentHash: capture.hash,
      path: contents.ofCapture(capture.id).pageArchive?.path ?? null,
      derivedFiles: derivedFileRows(derived)
    }
  })

  const evidence = {
    // 3 added `verificationMaterials.tsaRoots` (#587), 2 the additive `exhibits`
    // list below, and the package's era (#853).
    // Every evidence-class zip is sealed with export-entry.json, so this
    // version is also the index's statement that one was written — which is
    // what lets the verifier read its absence as a stripped file.
    schemaVersion: EVIDENCE_INDEX_SCHEMA_VERSION,
    generatedBy: 'Birdbrain',
    exportedAt: data.exportTimestamp,
    case: {
      id: caseId,
      name: data.caseName,
      description: data.caseDescription ?? null,
      // Case number and demo status (#399/#405): informational — the schema is
      // non-strict, so older verifiers strip rather than reject them.
      caseNumber: meta.caseNumber ?? null,
      isDemo: meta.isDemo,
      dateRange: data.dateRange
    },
    operator: {
      installationId: data.installationId,
      name: data.operatorName,
      role: data.operatorRole,
      organization: data.operatorOrganization
    },
    warnings: {
      unstampedCaptureCount: data.preflight.unstampedCaptureCount,
      pendingCaptureCount: data.preflight.pendingCaptureCount,
      noneCaptureCount: data.preflight.noneCaptureCount,
      missingContentCaptureCount: capturesMissingContent.length,
      // Committed Exhibits of other kinds whose stored bytes could not be read
      // at export time, counted rather than left to be noticed by absence.
      missingContentExhibitCount: exhibitsMissingContent.length,
      missingContentExhibitIds: exhibitsMissingContent,
      // Captures the chain still claims but the package does not contain (#580).
      unreconciledChainCaptureCount: data.unreconciledChainCaptureIds.length,
      unreconciledChainCaptureIds: data.unreconciledChainCaptureIds,
      tsaTrustAnchorNote: tsaTrustNote(data.tsaTrust)
    },
    verificationMaterials: {
      manifestPath: PACKAGE_ROOT_FILES.manifest,
      manifestHeadIndex: latestManifestEntry?.index ?? null,
      manifestHeadHash: latestManifestEntry?.entryHash ?? null,
      // Informational pointer only: the file is unshifted by generateReport
      // after this index is built, and the verifier reads it by its fixed name.
      exportEntryPath: PACKAGE_ROOT_FILES.exportEntry,
      signingPublicKeyPath: PACKAGE_ROOT_FILES.signingPublicKey,
      // `tsa-root.pem` alone, for a reader of an earlier index. `tsaRoots` has them all.
      tsaRootPath: digicertRoot?.rootFile ?? null,
      tsaRootSha256: digicertRoot?.rootSha256 ?? null,
      // Informational: every tool takes the file names and the fingerprints from its
      // own list, never from this one.
      tsaRoots: roots.map(({ name, rootFile, rootSha256 }) => ({
        service: name,
        path: rootFile,
        sha256: rootSha256
      })),
      tsaIntermediatesPath: PACKAGE_ROOT_FILES.tsaIntermediates,
      tsaCaChainBundled: roots.length > 0,
      reportPath: PACKAGE_ROOT_FILES.report
    },
    // Informational like every index field: the verifier re-derives the roster
    // and the exclusions from the enclosed chains. Omitted for a Case never
    // shared or forked, so its index is unchanged.
    ...(data.sharedCase
      ? { sharedCase: { manifestSchemaVersion: SHARED_CASE_SCHEMA_VERSION, ...data.sharedCase } }
      : {}),
    captures: captureEvidence,
    // Every Exhibit the package holds, of every kind, in Exhibit Number order
    // (ADR-0023). Additive: `captures` above keeps its rows and its shape.
    exhibits: [...captureExhibits, ...exhibitEvidence].sort(
      (a, b) => a.exhibitNumber - b.exhibitNumber
    ),
    artifacts
  }

  entries.unshift({
    name: PACKAGE_ROOT_FILES.evidenceIndex,
    data: JSON.stringify(evidence, null, 2)
  })

  // Recipe owned by packageHash() in @shared/verify/packageHash. evidence.json itself is
  // excluded from `artifacts` (it is unshifted above, not run through `add`),
  // which is what keeps packageHash independent of the entry it informs.
  return {
    entries,
    packageHash: computePackageHash(artifacts),
    verificationResult: foldVerificationResult(data)
  }
}

// overallValid means every capture has a passing verification. An empty
// verification set (e.g. auditTrail-excluded exports and Working Copies) must
// NOT report true: [].every(...) is true, but no verification ran, so the
// package is unverified.
function foldVerificationResult(data: ExportData): ExportVerificationResult {
  const captureCount = data.captures.length
  const verifiedCount = data.verifications.filter((v) => v.status === 'verified').length
  return {
    overallValid: captureCount > 0 && verifiedCount === captureCount,
    captureCount,
    verifiedCount,
    tamperedCount: data.verifications.filter((v) => v.status === 'tampered').length,
    missingCount: data.verifications.filter((v) => v.status === 'missing').length
  }
}

const WORKING_COPY_STATEMENT =
  'This is a non-evidentiary Working Copy export produced by Birdbrain. It is not an ' +
  'evidence package: it contains no certification, no signed manifest, no signing key and ' +
  'no verification materials, and it cannot be verified.'

const PAGE_LEFT_OUT =
  'The saved page is left out, because this Capture has a Redaction and the page would show ' +
  'what it hides.'

// Not approved yet (#1195).
const REDACTED_COPY =
  'This file is a PNG copy that Birdbrain made for this export, with each Redaction drawn in ' +
  'solid black. It is not the uploaded image, which is left out. It holds none of the data ' +
  'stored in the image file, and only the first picture of an animation.'

const DERIVED_FILES_LEFT_OUT =
  'The files Birdbrain made from this image are left out, because the image has a Redaction and ' +
  'they could show or describe what it hides.'

/** What the index says of an uploaded image with a Redaction, and nothing of any other file. */
function redactionRow(redacted: RedactedImageFacts | undefined) {
  if (!redacted) return {}
  const { copied, redactions, leftOut, hadDerivedFiles } = redacted
  return {
    ...(copied && { redactedCopy: { redactions, statement: REDACTED_COPY } }),
    ...(leftOut !== null && { imageLeftOut: leftOut }),
    ...(hadDerivedFiles && { derivedFilesLeftOut: DERIVED_FILES_LEFT_OUT })
  }
}

/**
 * The Working Copy zip (#399, ADR-0010): page archives, the operator-facing
 * screenshots, operator notes, and the WORKING-COPY.json marker that names the
 * class — nothing else. Unlike the Evidence Package's, its page archives ship
 * only when include.captures is set (#844), and the page of a Capture that a
 * Redaction hides part of does not (#2615). An uploaded image with a Redaction
 * ships as a redacted copy, without the files made from it (#1195). No
 * manifest.jsonl, no report, no certification, no signing key, no
 * evidence.json, no VERIFY.md and no TSA material: every one of those is
 * evidentiary-shaped, and shipping any of them would blur the two classes back
 * together.
 *
 * The marker doubles as the human-readable index (path + sha256 per file), is
 * unshifted like evidence.json — outside `artifacts` and outside packageHash —
 * and is what the standalone verifier keys its "not a verifiable object"
 * outcome on.
 */
function buildWorkingCopyZip(
  caseId: string,
  data: ExportData,
  meta: PackageMeta,
  contents: PackageContents
): EvidenceZipResult {
  const { entries, artifacts, add } = createArtifactAccumulator()
  // Named as the Evidence Package names them — see resolveChainNames.
  const chainIdOf = (id: string): string => data.chainIdByCaptureId.get(id) ?? id

  // Every enclosed file, in the order the contents decision gives: each
  // Capture's page archive, operator-facing screenshot and Derived Files, then
  // each other Exhibit's file and Derived Files.
  for (const file of contents.files) add(file.path, file.content)

  const captureIndex = data.captures.map((capture) => {
    const { pageArchive, screenshot } = contents.ofCapture(capture.id)
    const leftOut = data.annotations.get(capture.id)?.leftOut ?? []
    return {
      id: chainIdOf(capture.id),
      title: capture.title,
      url: capture.url,
      capturedAt: capture.timestamp,
      pagePath: pageArchive?.path ?? null,
      ...(meta.pagesLeftOut.has(capture.id) && { pageLeftOut: PAGE_LEFT_OUT }),
      screenshotPath: screenshot?.path ?? null,
      // The only place a Working Copy can say it, having no report. Absent when nothing is missing.
      ...(leftOut.length > 0 && { annotationsLeftOut: leftOut }),
      derivedFiles: derivedFileRows(data.derivedFilesByCaptureId.get(capture.id) ?? [])
    }
  })

  // The same committed Exhibits of every other kind the Evidence Package ships
  // (#1156), in the same layout and with the same Derived Files beside them.
  // What the Working Copy still does NOT carry is the material that makes a
  // package verifiable — no manifest, no signed entry, no certification — so
  // the class split is untouched: this is the operator's working set of the
  // Case's files, not a second evidentiary object.
  const exhibitIndex = data.fileExhibits.map((exhibit) => ({
    id: exhibit.id,
    kind: exhibit.kind,
    origin: exhibit.origin,
    exhibitNumber: exhibit.exhibitNumber,
    name: exhibit.name,
    committedAt: exhibit.committedAt,
    path: exhibit.packagedPath,
    ...redactionRow(meta.redactedImages.get(exhibit.id)),
    derivedFiles: derivedFileRows(exhibit.derivedFiles)
  }))

  if (meta.notes !== null) {
    add(
      PACKAGE_ROOT_FILES.notes,
      buildNotesMarkdown(
        data.caseName,
        data.exportTimestamp,
        meta.notes,
        data.selectionScope,
        meta.deletedCaptureIds,
        meta.pinNotesLeftOut
      )
    )
  }

  const counts = exhibitKindCounts(data)
  const marker = {
    exportClass: 'working-copy' as const,
    statement: WORKING_COPY_STATEMENT,
    generatedBy: 'Birdbrain',
    toolVersion: data.toolVersion,
    exportedAt: data.exportTimestamp,
    case: {
      id: caseId,
      name: data.caseName,
      caseNumber: meta.caseNumber ?? null,
      isDemo: meta.isDemo,
      ...(meta.isDemo
        ? {
            demoStatement:
              'This case is the demonstration case seeded by Birdbrain. The captures it was ' +
              'seeded with are fixture data supplied with the tool, not evidence.'
          }
        : {})
    },
    operator: {
      installationId: data.installationId,
      name: data.operatorName,
      role: data.operatorRole,
      organization: data.operatorOrganization
    },
    purposeOrAuthority: meta.purposeOrAuthority ?? null,
    contents: {
      captureCount: data.captures.length,
      screenshotCount: data.screenshots.size,
      noteCount: meta.notes?.length ?? 0,
      ...counts,
      missingDerivedFileCount: counts.missingDerivedFileCount + meta.lostDerivedFileCount
    },
    captures: captureIndex,
    exhibits: exhibitIndex,
    artifacts
  }

  // Unshifted, not add()ed, exactly like evidence.json: the marker indexes the
  // artifacts, so packageHash must stay independent of it.
  entries.unshift({ name: WORKING_COPY_MARKER_FILENAME, data: JSON.stringify(marker, null, 2) })

  return {
    entries,
    packageHash: computePackageHash(artifacts),
    verificationResult: foldVerificationResult(data)
  }
}

/**
 * What a selection export's notes.md says about its own scope (#985). The
 * fields are a subset of the report's `selectionScope` and are read from that
 * same object, so the two documents cannot state different numbers. They do
 * not state them in the same places: report.html mentions notes.md only when
 * the scope actually left a note out, matching how it treats the excluded
 * Exhibit count, while this header states the scope on every selection export
 * — a Working Copy has no report, so "none left out" has to be legible here.
 */
export interface NotesSelectionScope {
  selectedCaptureCount: number
  caseCaptureCount: number
  omittedNoteCount: number
}

/**
 * A line that reads as the structure of `notes.md`: a rule, a heading underline, a heading, or one
 * of the fact lines `buildNotesMarkdown` prints. A label added there belongs here too.
 */
const NOTE_STRUCTURE_LINE = new RegExp(
  '^ {0,3}(?:' +
    [
      '([-*_])(?:[ \\t]*\\1){2,}[ \\t]*$',
      '(?:=+|-+)[ \\t]*$',
      '#{1,6}(?:[ \\t]|$)',
      '[-*+][ \\t]+(?:Pin|Created|Updated|Attached to capture|Attached to image|Anchored to capture|Source URL):'
    ].join('|') +
    ')'
)

/**
 * Puts one backslash before each line of a note's text that would read as the start of another
 * note (#2189). Every other line keeps its bytes. Lines end at LF, CRLF or a lone CR only, so the
 * `m` flag, which also breaks at U+2028 and U+2029, is not used.
 */
function escapeNoteStructure(text: string): string {
  return text.replace(/[^\r\n]+/g, (line) =>
    NOTE_STRUCTURE_LINE.test(line) ? line.replace(/^ */, '$&\\') : line
  )
}

/**
 * Operator notes rendered as one Markdown document (#399). Notes are operator
 * work product: the header says so, and says what integrity cover the file has
 * (packageHash + the artifact index) and has not (the capture manifest chain).
 *
 * On a selection export the header also says that the file is a subset and how
 * many of the Case's notes the scope left out (#985). The Working Copy carries
 * no report and no certification, so for that class this header is the only
 * place a recipient can read the omission — which is why the statement lives
 * here and not only in report.html.
 */
export function buildNotesMarkdown(
  caseName: string,
  exportedAt: string,
  notes: Note[],
  scope?: NotesSelectionScope | null,
  deletedCaptureIds?: ReadonlySet<string>,
  pinNotesLeftOut = 0
): string {
  const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim()
  const head = [
    `# Operator notes — ${oneLine(caseName)}`,
    '',
    `Exported ${exportedAt}. ${notes.length} note${notes.length === 1 ? '' : 's'}.`,
    '',
    'Operator work product: these notes were written by the operator in Birdbrain. They are',
    'not captured page content and are not anchored in the capture manifest chain.',
    ...(scope
      ? [
          '',
          `Selection-scoped export: this export covers ${scope.selectedCaptureCount} of the ` +
            `case's ${scope.caseCaptureCount} captures, and this`,
          `file holds the notes attached to them. ${scope.omittedNoteCount} ` +
            `note${scope.omittedNoteCount === 1 ? '' : 's'} in the case ` +
            `${scope.omittedNoteCount === 1 ? 'is' : 'are'} not included`,
          'here: a note attached to no capture, or to a capture outside the selection, is left',
          'behind by the scope, and so is a note attached to a selected capture that also points',
          "at another of the case's captures this export leaves out.",
          // An image Exhibit's pins are printed nowhere else (#2540).
          ...(notes.some((note) => note.pin?.onImage)
            ? ['It also holds the notes on pins on the images in the selection.']
            : [])
        ]
      : []),
    // A pin's note leaves the app only with its pin (#2540).
    ...(pinNotesLeftOut > 0
      ? [
          '',
          `Pin notes left out: ${pinNotesLeftOut} note${pinNotesLeftOut === 1 ? '' : 's'} on ` +
            `pins ${pinNotesLeftOut === 1 ? 'is' : 'are'} not included here, because this ` +
            'export does not include pins.'
        ]
      : [])
  ]
  const sections = notes.map((note) => {
    const facts = [
      // A pin's Note has no title; the pin it belongs to names it (#2540).
      ...(note.pin ? [`- Pin: ${note.pin.number}`] : []),
      `- Created: ${note.createdAt}`,
      `- Updated: ${note.updatedAt}`,
      // A note in a Shared Case keeps its link to a deleted Capture (#1877),
      // which the package does not carry; the line says so, as the screens do.
      ...(note.captureId
        ? [
            `- Attached to capture: ${note.captureId}` +
              (deletedCaptureIds?.has(note.captureId)
                ? ' (deleted capture, not in this export)'
                : '')
          ]
        : []),
      ...(note.pin?.onImage ? [`- Attached to image: ${note.pin.captureId}`] : []),
      // The anchor is a second, independent pointer at a Capture, and the
      // selection scope reads it to withhold (#985), so a recipient has to be
      // able to see it: on a scoped package it is either a second selected
      // Capture or a Capture the Case no longer holds, and in both cases the
      // reader can only reconcile the note against the header by reading it.
      // Printed only when it names a Capture the line above does not.
      ...(note.anchor && note.anchor.captureId !== note.captureId
        ? [`- Anchored to capture: ${note.anchor.captureId}`]
        : []),
      ...(note.sourceUrl ? [`- Source URL: ${note.sourceUrl}`] : [])
    ]
    // The blank line before '---' matters: a rule directly under a text line
    // would turn that line into a setext heading.
    return [
      '',
      '',
      '---',
      '',
      `## ${oneLine(note.title) || (note.pin ? `Pin ${note.pin.number}` : 'Untitled note')}`,
      '',
      ...facts,
      '',
      escapeNoteStructure(note.body.trim()) || '_(no text)_'
    ].join('\n')
  })
  return head.join('\n') + sections.join('') + '\n'
}

function isTimestampEntry(entry: Record<string, unknown>): entry is ManifestTimestampEntry {
  return (
    entry.type === 'timestamp' &&
    typeof entry.index === 'number' &&
    typeof entry.captureContentHash === 'string'
  )
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

function splitPemBlocks(pem: string): string[] {
  return pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? []
}
