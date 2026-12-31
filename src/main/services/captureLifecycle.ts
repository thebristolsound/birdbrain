import { createReadStream, existsSync, readFileSync } from 'fs'
import { createHash, randomUUID } from 'crypto'
import { basename, dirname, join } from 'path'
import {
  defaultCaptureStore,
  parseArtifactFilename,
  StagedRestoreError
} from '@main/services/captureStore'
import type { CaptureArtifactType, CaptureStore } from '@main/services/captureStore'
import * as captureRepo from '@main/services/db/captureRepo'
import * as personaRepo from '@main/services/db/personaRepo'
import { getExhibit, listExhibits } from '@main/services/db/exhibitRepo'
import { listDerivedFilesForExhibit } from '@main/services/db/derivedFileRepo'
import { nextExhibitNumber } from '@main/services/exhibitNumbering'
import * as extractedDataRepo from '@main/services/db/extractedDataRepo'
import { recordSlowOp } from '@main/services/diagnostics'
import type { ExtractionClient, ExtractionOutcome } from '@main/services/extraction/processClient'
import {
  buildExhibitFields,
  writeFieldBuild,
  rebuildCaseFields
} from '@main/services/search/fieldIndex'
import { getInstallationId } from '@main/services/installationId'
import {
  authorChainOf,
  entryReachesMembers,
  getManifestHead,
  readCaseChains,
  readManifestSnapshot,
  readSharedCaseSnapshot,
  withCaptureEntry,
  withDeletionEntry,
  withManifestSlot,
  ManifestRollback
} from '@main/services/manifest'
import type {
  AuthorChain,
  CaptureChainEntry,
  CaptureEntryContext,
  CaseChains,
  ManifestImportEntry,
  SharedCaseSnapshot
} from '@main/services/manifest'
import { captureRowOf } from '@main/services/captureRow'
import { reconcileCaptureTrustedTime, resolveTrustedTime } from '@main/services/trustedTime'
import type { SelectorLifecycle } from '@main/services/selectorLifecycle'
import { OperatorNameRequiredError, trimmedOperatorName } from '@main/services/operatorName'
import { currentEgress, type CaptureEgress } from '@main/services/egress'
import { resolveToolVersion } from '@main/services/toolVersion'
import { fetchCertChain as defaultFetchCertChain } from '@main/services/tlsCertChain'
import type { TlsCertChainResult } from '@main/services/tlsCertChain'
import type {
  BoundTlsAbsence,
  BrowserConnection,
  BrowserFamily,
  Capture,
  CaptureEvent,
  CaptureMethod,
  CaptureSource,
  ConsentSuppression,
  HashVerification,
  LinkProvenance,
  PassiveCaptureRule,
  Persona,
  TlsRefetchSkip
} from '@shared/types'
import type { BatchDeleteOutcome, BatchDeleteResult, DuplicateCaptureResult } from '@shared/ipc'
import { ManifestEntrySchema } from '@shared/schemas'
import type {
  BoundTls,
  CaptureInventory,
  CaptureUploadSource,
  ScreenshotStatus,
  ScrollToLoadRecord
} from '@shared/schemas'
import {
  IMPORT_ID_MAP_FILENAME,
  MANUAL_DEDUPE_WINDOW_MS,
  MAX_SCREENSHOT_SIZE
} from '@shared/constants'
import { canonicalStringify } from '@shared/verify'
import {
  carriedIdMapName,
  composeIdMaps,
  isIdMapDigest,
  parseIdMap,
  renamesOntoSignedId
} from '@main/services/importIdMaps'
import { recordedHttpStatus } from '@shared/httpStatus'
import * as caseRepo from '@main/services/db/caseRepo'
import {
  blockedSkipReason,
  caseExclusionOutcome,
  matchCaseExclusion
} from '@main/services/exclusionPolicy'
import { createSessionService } from '@main/services/session'
import type { SessionService } from '@main/services/session'
import { logger } from '@main/services/logger'
import { ident, tag } from '@main/services/logSafe'

// Injectable corroboration-only TLS cert-chain re-fetcher (#123). Defaults to the
// real Node tls.connect implementation; tests inject a stub to stay hermetic.
export type FetchCertChain = (url: string) => Promise<TlsCertChainResult | null>

export interface IngestParams {
  caseId: string
  url: string
  title: string
  timestamp: string
  stream: ReadableStream<Uint8Array>
  // The page's text, or undefined when none was read. '' is a page whose text is empty. Every
  // caller states which, so a new one cannot leave the text out unnoticed (#2164).
  textContent: string | undefined
  headers: Record<string, string>
  browserVersion: string
  userAgent: string
  // The status the acquiring path recorded for the stored response. 0 is the
  // wire schema's "no status field arrived" value and is read as unrecorded;
  // see recordedHttpStatus.
  httpStatus: number
  // The URL the stored bytes were served from, passed ONLY by a path that
  // resolved one and saw it differ from the URL it requested (R7, #797). A path
  // that ingests under the URL it asked for passes nothing: repeating the
  // requested URL here would claim a redirect that was never observed.
  finalUrl?: string
  extensionVersion?: string
  operatorId: string
  operatorName: string
  toolVersion: string
  method?: CaptureMethod
  supersedesCaptureId?: string
  consentSuppression?: ConsentSuppression
  screenshot?: Buffer
  // The Egress a background render sent the page through, when it was not Direct
  // (ADR-0032 rule 5). The entry then records its kind, the Operator's label and
  // `userAgent`. Passed only by a path that sent the page itself; an extension
  // capture's page loaded in the Operator's own browser and passes none.
  egress?: CaptureEgress
  // Set by the lifecycle while the Egress is not Direct: the TLS Cert Chain
  // re-fetch opens a raw socket the proxy cannot carry, so it does not run, and
  // the entry says so (rule 3). For every method, extension included.
  tlsSkipped?: TlsRefetchSkip
  // Passed only by a Capture link job, after the recapture queue read the hash from the
  // source's verified entry (ADR-0040). The entry and the row then carry all three.
  linkSource?: LinkSource
  // The Persona the page loaded under (ADR-0030), schema 7. The entry signs the id and label
  // as passed and the row mirrors them. Ingest never takes the label from the Persona's row, so
  // renaming the Persona later leaves this Capture's label as it was, but a `background` Capture
  // needs that row to exist (`PersonaRowGoneError`). A Persona also turns on the strict
  // parse described below, which refuses an empty id or label.
  persona?: Pick<Persona, 'id' | 'label'>
  // The capture engine's inventory and Scroll-to-load record (schema 6), passed
  // by the routes whose files a capture engine took: `background`, `launched`,
  // `launched-passive` (which never scrolls, so it passes no record) and
  // `companion`. The entry signs them as given and the row mirrors them. When any
  // capture engine field is given, ingest parses the whole entry with the strict
  // schema before signing it (strictCaptureEntry), so a shape the verifier would
  // refuse, such as an `inventory` that marks the screenshot present when no
  // `screenshot` is given, fails the ingest and nothing is written.
  inventory?: CaptureInventory
  scrollToLoad?: ScrollToLoadRecord
  // The Transaction Record's `.warc.gz` bytes and Bound TLS Details or why they
  // are absent (schema 6), passed by the same routes, except that `companion`
  // passes only `boundTlsAbsent`. The entry signs the record's hash and the row
  // mirrors all three; the strict parse above refuses a hash the inventory does
  // not mark present, and `boundTls` beside `boundTlsAbsent`.
  transactionRecord?: Buffer
  boundTls?: BoundTls
  boundTlsAbsent?: BoundTlsAbsence
  // The PDF's bytes (schema 6), passed by the same routes but `launched-passive`,
  // which takes no PDF. The entry signs its hash and the row mirrors it; the strict
  // parse above refuses a hash the inventory does not mark present.
  pdf?: Buffer
  // The id to store the Capture under, when the acquiring path already named it:
  // the Transaction Record's `warcinfo` carries the id. Otherwise ingest picks one.
  captureId?: string
  // The launched browser that took a `launched` Capture (schema 7, decision D12): the product and
  // version `Browser.getVersion` reported, and the product family the engine launched. The entry
  // signs all three; the row keeps the version in `browser_version` (`browserVersion` above).
  launchedBrowser?: LaunchedBrowserIdentity
  // The rule that took a `launched-passive` Capture (decision D12). The entry signs it and no
  // Selector; the row does not mirror it.
  passiveRule?: PassiveCaptureRule
}

export interface LaunchedBrowserIdentity {
  product: string
  version: string
  family: BrowserFamily
  // How the engine connected to it (schema 8, ADR-0034 as amended on 2026-12-01). Every
  // `launched` Capture states it, the pipe included.
  connection: BrowserConnection
}

// A link Capture's source as the ingest records it (ADR-0040). The entry signs `signed`,
// whose `linkedFromCaptureId` is the id the source's own entry signs, as a `deletion` entry
// names a Capture (#1815). The row keeps `rowId` instead, so the viewer opens the source and
// an archive import remaps it; the two differ only after an import renamed the source's row.
export interface LinkSource {
  signed: LinkProvenance
  rowId: string
}

export interface IngestResult {
  capture: Capture
  contentHash: string
}

// The route a request-shaped capture arrives by: the three wire sources, plus
// the capture-then-attach route (#392). The extension reports an attach
// capture as a manual one, but the manual dedup window must not refuse it: an
// attach that found no capture is the first sighting on that route, and any
// manual capture of the URL seconds earlier would have been found by the
// lookup that precedes it.
export type AdmissionRoute = CaptureUploadSource | 'attach'

// A clicked Capture in the browser Birdbrain launched (#1832). It is not a wire
// source: the capture server's schema is unchanged, and only the launched
// browser's engine builds one. The engine names the Capture Session's Active
// Case at the moment of the trigger, and the URL is the page's address at the
// cut, moved by any same-document navigation. The exclusion policy is checked
// against both that address and the committed URL the page loaded from, and a
// match on either refuses. Every artifact arrives taken, so admission reads
// nothing more from the page.
export interface LaunchedAdmissionRequest {
  route: 'launched'
  caseId: string
  url: string
  // The URL the page's document committed at; absent or equal to `url` when no
  // same-document navigation moved the address.
  committedUrl?: string
  title: string
  timestamp: string
  captureId: string
  mhtml: Buffer
  screenshot: Buffer
  textContent: string | undefined
  httpStatus: number
  userAgent: string
  browser: LaunchedBrowserIdentity
  // The Persona the browser was launched under, as the launch read it (#1833); absent for a
  // throwaway browser profile. The entry signs both and the row mirrors them.
  persona?: Pick<Persona, 'id' | 'label'>
  // Absent for Direct.
  egress?: CaptureEgress
  inventory: CaptureInventory
  scrollToLoad?: ScrollToLoadRecord
  transactionRecord?: Buffer
  boundTls?: BoundTls
  boundTlsAbsent?: BoundTlsAbsence
  pdf?: Buffer
}

// A passive Capture in the browser Birdbrain launched (#600), which only that browser's passive
// scheduler builds. It carries what a clicked one does but Scroll-to-load and the PDF, which a
// passive Capture never takes, and the rule that took it. Admission runs the clicked route's
// checks, except that an exclusion pattern that times out refuses the page (decision D13).
export interface PassiveAdmissionRequest extends Omit<
  LaunchedAdmissionRequest,
  'route' | 'scrollToLoad' | 'pdf'
> {
  route: 'launched-passive'
  passiveRule: PassiveCaptureRule
}

// A Capture the Companion's engine took in the Operator's own browser (#2380; Companion design,
// D12). Nothing builds one yet. `url` and `timestamp` are the page's address and the app's clock
// at the cut, and every file arrives taken, as on the launched route. The engine was not attached
// when the page loaded, so the request has no place for a status, response headers, a final
// address, Bound TLS Details or a Transaction Record; and the page did not go through the Egress,
// so it names none.
export interface CompanionAdmissionRequest extends Pick<
  LaunchedAdmissionRequest,
  'caseId' | 'url' | 'title' | 'timestamp' | 'mhtml' | 'textContent' | 'inventory' | 'pdf'
> {
  route: 'companion'
  // Absent when it failed or the setting is off; `inventory` gives the reason.
  screenshot?: Buffer
  // `requested: false` when the Operator did not ask for it.
  scrollToLoad: ScrollToLoadRecord
  // What the Companion says of itself and its browser. The row keeps all three, and no entry
  // signs them.
  extensionVersion: string
  browserVersion: string
  userAgent: string
}

// How a page asks for a Capture through the Companion: the Operator's click, or a Tag or Note on
// a page the Case has no Capture of.
export type CompanionTrigger = Extract<AdmissionRoute, 'manual' | 'attach'>

// The Background Job behind a request, as the activity feed names it: every event of a job
// carries its id and its Batch's, and a Capture link job's events carry its source too
// (ADR-0040), because the exclusion skip names the final address and not the job's.
export interface BackgroundJobIdentity {
  jobId: string
  batchId: string
  linkedFrom?: NonNullable<CaptureEvent['linkedFrom']>
  // The name of the job's Persona, for its events alone: the ingest stamps `page.persona`.
  personaLabel?: string
  // The address the job was queued for. The `stored` event and a Case refusal name it,
  // whatever address the render ended on.
  url: string
}

// A rendered Background Job (#recapture). Not a wire source: only the recapture queue builds
// one, once the hidden window has returned its page. `page` is what the ingest takes, with
// `url` the address the bytes came from; the lifecycle fills in the operator and the method.
export interface BackgroundAdmissionRequest {
  route: 'background'
  job: BackgroundJobIdentity
  // When the job started, which the `stored` event's duration counts from.
  startedAt: number
  // Said on the `stored` event: the queue's reading of the page, such as a login wall.
  warning?: string
  page: Omit<IngestParams, 'operatorId' | 'operatorName' | 'method'>
}

// What an acquiring path hands `admit`: the wire payload minus transport, with
// no policy applied yet. Everything `IngestParams` derives (operator, tool
// version, the resolved case) is the lifecycle's to fill in.
export interface AdmissionRequest {
  route: AdmissionRoute
  // Named by every route but 'auto', which takes the Active Case from the
  // session. Empty and absent both mean "not named".
  caseId?: string
  url: string
  // Empty falls back to the URL.
  title: string
  // The app's clock when the Capture Server had the whole request: the capture time the entry
  // signs and the row keeps (#931). Never a time the caller sent. A `Date`, so that text from a
  // request does not fit.
  receivedAt: Date
  stream: ReadableStream<Uint8Array>
  textContent: string | undefined
  headers: Record<string, string>
  browserVersion: string
  userAgent: string
  httpStatus: number
  extensionVersion: string
  // Read whole only once the request is admitted. Oversized is dropped and
  // reported, never refused.
  screenshot?: Blob | Buffer
}

export type AdmissionRefusal =
  | { kind: 'operator_name_required' }
  | { kind: 'no_active_session' }
  | { kind: 'no_active_case' }
  | { kind: 'missing_case_id' }
  | { kind: 'case_not_found' }
  | { kind: 'case_archived' }
  | { kind: 'excluded'; pattern: string }
  | { kind: 'duplicate' }
  // The ingest itself threw. The extension and launched routes log it and report it on the
  // activity feed here, and the caller only maps it. The background route hands it back
  // unreported: the queue reports every failed job.
  | { kind: 'failed'; error: unknown }

export type AdmissionOutcome =
  | {
      ok: true
      capture: Capture
      contentHash: string
      screenshotStatus: ScreenshotStatus
      screenshotWarning?: string
    }
  | { ok: false; refusal: AdmissionRefusal }

export interface CaptureLifecycleDeps {
  selectorLifecycle: SelectorLifecycle
  // Non-blocking hand-off to the trusted-timestamp worker (#120). Optional so
  // tests and code paths that don't care about timestamping can omit it.
  enqueueTimestamp?: (captureId: string) => void
  // Injectable corroboration-only TLS cert-chain re-fetcher (#123). Optional;
  // defaults to the real Node tls.connect implementation. Tests inject a stub.
  fetchTlsCertChain?: FetchCertChain
  // Capture Store owning on-disk artifact layout (#142). Optional; defaults to
  // the store bound to the storage-root singleton. Tests inject their own.
  store?: CaptureStore
  // The Active Case and the session capture count, which `admit` reads and
  // moves (#228). Optional: a lifecycle built without one owns a private
  // session that never has an Active Case, so an 'auto' capture is refused
  // rather than filed somewhere. Main supplies the one the server holds.
  sessionService?: SessionService
  // Capture activity for the renderer feed, and the new-capture broadcast.
  // Both optional so a headless lifecycle emits nothing.
  emitCaptureEvent?: (event: CaptureEvent) => void
  emitNewCapture?: (capture: Capture) => void
  // The extraction utility process (#598). Optional for headless/test callers,
  // which fall back to the inline field builder. Main supplies the real client.
  extraction?: ExtractionClient
  // Whether the Egress is Direct right now (ADR-0032). Optional; defaults to the
  // installation's setting. Tests inject it.
  egressIsDirect?: () => boolean
}

export interface CaptureLifecycle {
  ingest: (params: IngestParams) => Promise<IngestResult>
  // Admission policy for every route the extension has into a case, then the
  // ingest: operator gate, case resolution, exclusion, the manual dedup
  // window, the screenshot cap, the session count and the activity events.
  // Refusals are outcomes, never throws. The transport that calls this maps
  // the outcome to a status code and nothing else. The launched route runs the
  // same operator gate, case resolution and exclusion check, and passes
  // `method: 'launched'` to the ingest. The background route runs the checks
  // `screenBackground` describes, passes `method: 'background'`, and leaves the
  // operator gate to the ingest. The passive route (#600) runs `screenPassive`'s checks and passes
  // `method: 'launched-passive'` and the rule that took the page. The companion route (#2380) runs
  // the checks of `screenCompanion` again on the address at the cut, all but the click window, and
  // passes `method: 'companion'`.
  admit: (
    request:
      | AdmissionRequest
      | LaunchedAdmissionRequest
      | PassiveAdmissionRequest
      | BackgroundAdmissionRequest
      | CompanionAdmissionRequest
  ) => Promise<AdmissionOutcome>
  // The companion route's checks before the Companion attaches to the tab (#2380; Companion
  // design, D5), so a refused Capture never shows the browser's debugging bar: the operator gate,
  // the Case and the exclusion policy, then for a click the manual dedup window. A refusal emits
  // its activity event, except one for the Case: that emits none, here or in `admit`, so the
  // caller has to report it. Passing a click starts the window, so ask once for each Capture.
  // `admit` does not read the window. Null when the page may be attached to.
  screenCompanion: (
    trigger: CompanionTrigger,
    caseId: string,
    url: string
  ) => AdmissionRefusal | null
  // The background route's checks wherever a job can still be stopped: as it is queued, as it
  // starts, and, inside `admit`, on the address its render ended on. The Case must not be
  // archived, and the exclusion policy must admit the address, with the `skipped` event
  // admit would emit for an exclusion or, once the job is named, for an archived Case.
  // `job` is absent while the job is being queued: the Case must then exist too, the feed
  // hears of an exclusion with no job named and of a Case refusal not at all, and the queue
  // returns the reason to its caller. Once a job is named, a Case that no longer exists is
  // not refused: the job's ingest fails, as it did before this route existed, and the queue
  // reports that failure. The operator gate is not here. The queue refuses to schedule
  // without a name, and the ingest refuses to sign without one. Null when the address would
  // be admitted.
  screenBackground: (
    caseId: string,
    url: string,
    job?: BackgroundJobIdentity
  ) => AdmissionRefusal | null
  // The launched route's checks before the engine takes anything from the page
  // (spec, "The Capture sequence", step 1): the operator gate, the case, and
  // the exclusion policy on the committed URL and the current address, with
  // the activity event admit would emit. Null when a Capture of the page would
  // be admitted.
  screenLaunched: (caseId: string, url: string, committedUrl?: string) => AdmissionRefusal | null
  // A launched Capture the engine abandoned because a new document committed, or
  // the page's address changed, before every artifact was taken: nothing is
  // stored, and the activity feed says so.
  abandonedLaunched: (url: string) => void
  // The passive route's checks before the engine collects anything (#600): those of
  // `screenLaunched`, except that an exclusion pattern that times out counts as a match
  // (decision D13), with the `skipped` event that names it.
  screenPassive: (caseId: string, url: string, committedUrl?: string) => AdmissionRefusal | null
  // A page the passive scheduler did not take, as a `skipped` event with its reason.
  skippedPassive: (url: string, skipReason: string) => void
  // A passive Capture the engine started and could not store, as a `failed` event.
  failedPassive: (url: string, error: string) => void
  // `reason` is recorded on the manifest deletion entry. Pass it whenever the
  // deletion is not an operator deleting evidence — a chain reader has no other
  // way to tell such a deletion from a real removal (#580). No caller passes one
  // since the pipeline self-test stopped deleting from a case (#614). Only chains
  // written while it did — between #580 and #614 — carry its `pipeline-test`;
  // older ones hold its capture entry with no deletion at all. Throws
  // OperatorNameRequiredError, writing nothing, when a `deletion` entry is due and no
  // operator name is set (X47), and UnconfirmedExhibitIdError, writing nothing, when no signed
  // record confirms the id the entry would name the Capture by (ADR-0059); `deleteMany` reports
  // both refusals as outcomes.
  delete: (captureId: string, reason?: string) => Promise<boolean>
  // Batch delete over a same-case id set (#394). Prefix-commit over the manifest
  // chain: one ordinary deletion entry per capture, in order, until the first
  // per-capture failure rolls its own entry back and the rest are left
  // untouched. Per-capture failures are outcomes, never throws; a cross-case
  // id fails the whole call before any write. Contract:
  // docs/specs/2026-08-19-batch-ops-interface-brief.md.
  deleteMany: (caseId: string, captureIds: string[]) => Promise<BatchDeleteResult>
  // Startup sweep over every Case, archived ones included, for staged deletes a crash interrupted
  // (#1786): restores files whose row is live, purges the rest. Never throws.
  recoverPendingDeletes: () => Promise<void>
  // The post-ingest work a local Capture gets (Selector matching, data extraction, the field
  // build) for another member's Capture that sync has just written (#1811). No timestamp.
  processReceived: (
    capture: Pick<Capture, 'id' | 'caseId' | 'url'>,
    textContent: string | undefined
  ) => void
  // Applies another member's signed deletion: removes the row and its files and writes no entry.
  // False, touching nothing, when the row is missing or is this installation's own Capture.
  removeReceived: (captureId: string) => Promise<boolean>
  // Byte copy of an existing capture into a second row of the same case (#827).
  // The copy observed nothing itself, so it gets its own artifacts, its own
  // signed manifest entry marked `method: 'duplicate'`, and a link back to what
  // it was copied from — never a second row over the source's bytes. Refusals
  // are outcomes, not throws; see DuplicateCaptureRefusal.
  duplicate: (captureId: string) => Promise<DuplicateCaptureResult>
  verify: (captureId: string) => Promise<HashVerification>
  reprocessCase: (caseId: string) => Promise<{ processed: number; failed: string[] }>
}

// Thrown by deleteMany before any write when an id's row lives in another case.
export class BatchCrossCaseError extends Error {
  constructor(public readonly captureIds: string[]) {
    super('Capture ids belong to a different case: ' + captureIds.join(', '))
    this.name = 'BatchCrossCaseError'
  }
}

// The per-capture delete outcome plus the error that produced it, so `delete`
// can keep surfacing unexpected faults (an unlink that threw) as throws while
// `deleteMany` reports the same fault as a `rolled_back` outcome.
interface DeleteOneResult {
  outcome: BatchDeleteOutcome
  cause?: unknown
}

// What a `deletion` entry needs from the case's own chain: the id it names the Capture by, or
// undefined when no signed record confirms one (ADR-0059), and whether the Capture's `capture`
// entry is in the chain's current segment, from its last `import` on. A member reads another
// member's chain only from there, so a Capture before it, one this copy imported, never reached
// any other member (#1877).
interface DeletionChain {
  idOf: (capture: Capture) => string | undefined
  reachesMembers: (capture: Capture) => boolean
}

// `rolled_back.error` crosses the preload bridge, so it carries the error's
// name and errno code only — an fs message would otherwise hand the renderer
// an absolute storage path.
function outcomeError(err: unknown): string {
  if (!(err instanceof Error)) return 'UnknownError'
  const { code } = err as NodeJS.ErrnoException
  return typeof code === 'string' && code.length > 0 ? `${err.name} (${code})` : err.name
}

// What `admitTaken` fills in for every route that shares it. A route names the rest, and its method.
type TakenParam =
  | 'caseId'
  | 'url'
  | 'title'
  | 'timestamp'
  | 'stream'
  | 'textContent'
  | 'headers'
  | 'userAgent'
  | 'operatorId'
  | 'operatorName'
  | 'toolVersion'
  | 'screenshot'
  | 'inventory'

// Why a Background Job was refused, as its `skipped` event, its job row and an enqueue's
// rejection all say it. Only the three refusals the background screen returns have a wording
// of their own; a Case that cannot be resolved for any other reason reads as not found.
export function backgroundRefusalReason(refusal: AdmissionRefusal): string {
  if (refusal.kind === 'excluded') return blockedSkipReason(refusal.pattern)
  return refusal.kind === 'case_archived' ? 'Case is archived' : 'Case not found'
}

// What the Case's exclusion policy says of one address: the pattern that refuses it and the
// reason its `skipped` event gives, or null to admit it.
type ExclusionScreen = (
  address: string,
  caseId: string
) => { pattern: string; skipReason: string } | null

// Every route but the passive one: a pattern that times out admits the Capture.
const clickedExclusion: ExclusionScreen = (address, caseId) => {
  const pattern = matchCaseExclusion(address, caseId)
  return pattern === null ? null : { pattern, skipReason: blockedSkipReason(pattern) }
}

// The passive route (decision D13, ruled 2026-10-10): a pattern that times out refuses the page
// as one that matched does, under a reason of its own.
const passiveExclusion: ExclusionScreen = (address, caseId) => {
  const outcome = caseExclusionOutcome(address, caseId)
  if (outcome.kind === 'no-match') return null
  const { kind, pattern } = outcome
  const skipReason =
    kind === 'match' ? blockedSkipReason(pattern) : `Exclusion pattern timed out: ${pattern}`
  return { pattern, skipReason }
}

// The re-fetch runs only for an https page (fetchCertChain), so only those can
// record that it was skipped. An address that does not parse counts: the re-fetch
// would have tried it.
function wouldRefetchTls(url: string): boolean {
  try {
    return new URL(url).protocol === 'https:'
  } catch {
    return true
  }
}

// `appendManifestEntry` signs what it is given, and an entry the strict schema refuses breaks
// the Case's chain for every reader. Run before signing on the ingest of a Capture that
// carries the capture engine's fields (schema 6) or a Persona (schema 7), it refuses such an
// entry instead.
function strictCaptureEntry(entry: Readonly<Record<string, unknown>>): void {
  const parsed = ManifestEntrySchema.safeParse(entry)
  if (parsed.success) return
  const issues = parsed.error.issues.map(({ path, message }) => `${path.join('.')}: ${message}`)
  throw new Error(`The capture entry fails the strict schema, so it was not signed: ${issues}`)
}

function carriesCaptureEngineField(params: IngestParams): boolean {
  const { inventory, scrollToLoad, transactionRecord, boundTls, boundTlsAbsent, pdf } = params
  return [inventory, scrollToLoad, transactionRecord, boundTls, boundTlsAbsent, pdf].some(
    (field) => field !== undefined
  )
}

// Thrown by the ingest of a `background` Capture whose Persona has no row, live or deleted: a
// restore replaced the database after the job started, and the Capture would name a Persona the
// restored copy lacks.
export class PersonaRowGoneError extends Error {
  constructor(personaId: string) {
    super(`Persona ${personaId} has no row in the database`)
    this.name = 'PersonaRowGoneError'
  }
}

// End-to-end MHTML ingest:
// 1. Stream-write + hash to disk (through the Capture Store)
// 2. Inside withCaptureEntry's write-ahead seam: write sidecar files (.txt, .png) and insert the
//    DB row. Any failure re-throws, so the seam rolls the manifest back to its anchor and the
//    store cleans up the written artifacts — the manifest never records a capture that didn't land.
export async function ingestMhtmlCapture(
  params: IngestParams,
  fetchTlsCertChain: FetchCertChain = defaultFetchCertChain,
  store: CaptureStore = defaultCaptureStore
): Promise<IngestResult> {
  const captureId = params.captureId ?? randomUUID()
  const {
    rel: mhtmlPath,
    hash,
    sizeBytes
  } = await store.writeMhtmlStream(params.caseId, captureId, params.stream)

  const caseDir = store.caseDir(params.caseId)

  // Content-address the screenshot and extracted text (#118). Compute the
  // digests BEFORE the manifest entry is appended so the same hex binds the
  // signed manifest body AND the DB mirror. Hash the EXACT bytes written to
  // disk: the raw screenshot buffer and the UTF-8 encoding of textContent.
  // Omitted (left undefined) when the artifact is absent so legacy/no-screenshot
  // entries keep their original canonical body and chain hash.
  const screenshotHash = params.screenshot
    ? createHash('sha256').update(params.screenshot).digest('hex')
    : undefined
  const textHash = params.textContent
    ? createHash('sha256').update(Buffer.from(params.textContent, 'utf-8')).digest('hex')
    : undefined
  const transactionRecordHash = params.transactionRecord
    ? createHash('sha256').update(params.transactionRecord).digest('hex')
    : undefined
  const pdfHash = params.pdf ? createHash('sha256').update(params.pdf).digest('hex') : undefined

  // Anchor the captured response headers into the signed manifest body (#119),
  // but only when present. Omitted (not {}) so headerless/legacy entries keep
  // their original canonical body and chain hash.
  const anchoredHeaders =
    params.headers && Object.keys(params.headers).length > 0 ? params.headers : undefined

  // Transaction provenance (R7, #797). The status is anchored only when one was
  // actually recorded, and the SAME derivation feeds the DB row, so a capture
  // ingested here has the report printing exactly what the entry anchors. Rows
  // written before R7 keep their fabricated 200 and are outside that guarantee
  // — see src/shared/httpStatus.ts. The final URL is anchored
  // exactly as the acquiring path resolved it — an empty string is not a URL,
  // so it is dropped rather than written as a claim about nothing.
  const anchoredHttpStatus = recordedHttpStatus(params.httpStatus)
  const anchoredFinalUrl =
    params.finalUrl !== undefined && params.finalUrl !== '' ? params.finalUrl : undefined

  // Corroboration-only TLS cert re-fetch (#123, ADR-0002). Runs AFTER the capture
  // content is stored, from the main process — it records whatever cert the origin
  // serves now, NOT the cert bound to the captured transaction. Fail-soft by
  // contract (fetchCertChain never throws); we still guard defensively so a re-
  // fetch problem can NEVER fail the capture. Omitted (undefined) for non-https
  // URLs so those entries keep their original canonical body and chain hash.
  let tls: TlsCertChainResult | undefined
  if (!params.tlsSkipped) {
    try {
      tls = (await fetchTlsCertChain(params.url)) ?? undefined
    } catch (err) {
      logger.error(
        'captureLifecycle',
        'captureLifecycle.tls_refetch_failed',
        { captureId: ident(captureId) },
        err
      )
      tls = undefined
    }
  }

  // The write-ahead manifest entry + rollback-on-throw is owned by withCaptureEntry.
  // Every path re-throws so the seam rolls the manifest back to its anchor; the outer
  // catch then delegates ALL artifact cleanup (mhtml + sidecars) to the store, covering
  // both the pre-callback manifest failure (only the mhtml written) and a failure inside
  // the callback (sidecars written too). The store never touches manifest.jsonl.
  try {
    // From the number through the row insert or the rollback, on the Case's manifest slot
    // (`withManifestSlot`), the one a delete, a batch delete, a duplicate and the timestamp
    // worker's stamps take, so an ingest waits for whichever holds it across awaits. Between
    // two ingests the synchronous seam callback below is what keeps a rollback from dropping
    // the other's entry. The stream write and the TLS re-fetch above stay outside. Nothing in
    // this body waits on the slot again, which is not reentrant.
    return await withManifestSlot(caseDir, async () => {
      const exhibitNumber = nextExhibitNumber(params.caseId, store)
      const entry: CaptureEntryContext = {
        captureId,
        caseId: params.caseId,
        url: params.url,
        timestamp: params.timestamp,
        contentHash: hash,
        screenshotHash,
        textHash,
        headers: anchoredHeaders,
        httpStatus: anchoredHttpStatus,
        finalUrl: anchoredFinalUrl,
        tls,
        sizeBytes,
        method: params.method,
        supersedesCaptureId: params.supersedesCaptureId,
        consentSuppression: params.consentSuppression,
        exhibitNumber,
        // Omitted for Direct, so those entries keep the canonical body they had.
        egressKind: params.egress?.kind,
        egressLabel: params.egress?.label,
        userAgent: params.egress ? params.userAgent : undefined,
        tlsSkipped: params.tlsSkipped,
        ...params.linkSource?.signed,
        personaId: params.persona?.id,
        personaLabel: params.persona?.label,
        inventory: params.inventory,
        scrollToLoad: params.scrollToLoad,
        transactionRecordHash,
        boundTls: params.boundTls,
        boundTlsAbsent: params.boundTlsAbsent,
        pdfHash,
        browserProduct: params.launchedBrowser?.product,
        browserVersion: params.launchedBrowser?.version,
        browserFamily: params.launchedBrowser?.family,
        browserConnection: params.launchedBrowser?.connection,
        passiveRule: params.passiveRule,
        operatorId: params.operatorId,
        operatorName: params.operatorName,
        toolVersion: params.toolVersion
      }
      return await withCaptureEntry(
        caseDir,
        entry,
        // Synchronous, so a throw truncates in the same turn: an async callback would
        // roll back a microtask later, after another appender could have appended.
        (manifestResult) => {
          // Read in the turn that inserts the row, so no restore can land in between.
          if (
            params.method === 'background' &&
            params.persona &&
            personaRepo.getPersonaLabel(params.persona.id) === undefined
          ) {
            throw new PersonaRowGoneError(params.persona.id)
          }

          // Write plain text content to disk for the viewer's Text tab
          if (params.textContent) {
            store.writeText(params.caseId, captureId, params.textContent)
          }

          // Write screenshot to disk
          let screenshotPath: string | undefined
          if (params.screenshot) {
            screenshotPath = store.writeScreenshot(params.caseId, captureId, params.screenshot).rel
          }

          if (params.transactionRecord) {
            store.writeTransactionRecord(params.caseId, captureId, params.transactionRecord)
          }

          if (params.pdf) {
            store.writePdf(params.caseId, captureId, params.pdf)
          }

          const capture = captureRepo.insertCapture(
            captureRowOf(
              { ...entry, ...manifestResult },
              {
                caseId: params.caseId,
                title: params.title,
                textContent: params.textContent,
                textRead: params.textContent !== undefined,
                mhtmlPath,
                screenshotPath,
                extensionVersion: params.extensionVersion,
                browserVersion: params.browserVersion,
                userAgent: params.userAgent,
                emptyHeaderSet: Boolean(params.headers) && anchoredHeaders === undefined,
                linkedFromRowId: params.linkSource?.rowId
              }
            )
          )
          return { capture, contentHash: hash }
        },
        carriesCaptureEngineField(params) ||
          params.persona !== undefined ||
          params.launchedBrowser !== undefined
          ? { check: strictCaptureEntry }
          : {}
      )
    })
  } catch (err) {
    // Best-effort cleanup: never let an unlink failure mask the ingest error.
    try {
      store.deleteArtifacts(params.caseId, captureId)
    } catch {
      /* ignore */
    }
    throw err
  }
}

async function computeVerification(
  capture: NonNullable<ReturnType<typeof captureRepo.getCapture>>,
  store: CaptureStore,
  record: boolean
): Promise<HashVerification> {
  // Trusted time is ORTHOGONAL to integrity, so resolve it once up front and
  // attach it to every result regardless of the integrity outcome. Derived from
  // the manifest alone; a legacy/un-stamped capture simply reports none/pending.
  // Reconcile here so the DB mirror self-heals on read, e.g. a stamp landed in
  // the manifest but the worker hasn't refreshed the column yet.
  const tt = record
    ? reconcileCaptureTrustedTime(capture, store)
    : resolveTrustedTime(
        store.caseDir(capture.caseId),
        capture.hash,
        getExhibit(capture.id)?.authorInstallationId
      )
  const trusted = { trustedTime: tt.trustedTime, tsaName: tt.tsaName, stampedAt: tt.stampedAt }

  const base = {
    captureId: capture.id,
    url: capture.url,
    title: capture.title,
    storedHash: capture.hash,
    ...trusted
  }

  if (capture.format !== 'mhtml' || !capture.mhtmlPath) {
    return {
      ...base,
      computedHash: '',
      status: 'legacy',
      reason: 'Legacy HTML capture (pre-MHTML era)'
    }
  }

  const absPath = store.resolveAbsolute(capture.mhtmlPath)
  const hasher = createHash('sha256')
  try {
    await new Promise<void>((resolve, reject) => {
      const rs = createReadStream(absPath)
      rs.on('data', (chunk) => hasher.update(chunk))
      rs.on('end', () => resolve())
      rs.on('error', reject)
    })
  } catch (err) {
    return {
      ...base,
      computedHash: '',
      status: 'missing',
      reason: 'MHTML file unreadable: ' + String(err)
    }
  }
  const computed = hasher.digest('hex')

  // The chain the capture's author signed: the local one for this
  // installation's own, another member's chain in a Shared Case (#1511).
  const { chain } = authorChainOf(readCaseChains(store.caseDir(capture.caseId)), {
    authorInstallationId: getExhibit(capture.id)?.authorInstallationId ?? null,
    manifestIndex: capture.manifestIndex ?? null,
    contentHash: capture.hash
  })
  // Checked before `valid`, which is also false here: an entry from a newer
  // schema means this build cannot read the chain, not that it is broken (X25).
  if (chain.unsupported) {
    return {
      ...base,
      computedHash: computed,
      status: 'verifier-too-old',
      manifestIndex: capture.manifestIndex,
      chainValid: false,
      reason: chain.reason
    }
  }
  if (!chain.valid) {
    return {
      ...base,
      computedHash: computed,
      status: 'chain-broken',
      manifestIndex: capture.manifestIndex,
      chainValid: false,
      reason: chain.reason
    }
  }
  // A valid chain can be TRUNCATED: removing trailing entries (including this
  // capture's own record) leaves a shorter, still-internally-valid chain, so
  // chain validity alone can't vouch for a specific capture (#X-2). Confirm this
  // capture's content hash is actually anchored at its recorded index before
  // trusting the stored-hash comparison below. A capture with no manifestIndex
  // predates the chain (legacy) and is grandfathered past this check.
  if (
    typeof capture.manifestIndex === 'number' &&
    chain.captureHashesByIndex.get(capture.manifestIndex) !== capture.hash
  ) {
    return {
      ...base,
      computedHash: computed,
      status: 'chain-broken',
      manifestIndex: capture.manifestIndex,
      chainValid: true,
      reason: 'Capture not anchored in manifest chain'
    }
  }
  if (computed !== capture.hash) {
    return {
      ...base,
      computedHash: computed,
      status: 'tampered',
      manifestIndex: capture.manifestIndex,
      chainValid: true
    }
  }

  // The MHTML bytes + chain are intact. Now bind the sidecar artifacts (#118)
  // to the SIGNED manifest entry, not the `captures` DB mirror (#234): the
  // mirror is a cache re-derived from the same ingest write, so an attacker
  // (or a bug) that edits a sidecar file and its mirror row together would
  // fool a check that trusted the mirror. `entry` is guaranteed present here
  // when manifestIndex is a number — the anchoring check above already
  // confirmed this index resolves in the verified chain. A capture with no
  // manifestIndex predates the chain (legacy) and has no entry to bind to;
  // verifySidecars treats that the same as an entry with no recorded hash —
  // grandfathered, not checked.
  const entry: CaptureChainEntry | undefined =
    typeof capture.manifestIndex === 'number'
      ? chain.captureEntriesByIndex.get(capture.manifestIndex)
      : undefined
  const sidecarFailure = await verifySidecars(capture, store, entry)
  if (sidecarFailure) {
    return {
      ...base,
      computedHash: computed,
      status: sidecarFailure.status,
      manifestIndex: capture.manifestIndex,
      chainValid: true,
      reason: sidecarFailure.reason
    }
  }

  return {
    ...base,
    computedHash: computed,
    status: 'verified',
    manifestIndex: capture.manifestIndex,
    chainValid: true
  }
}

interface SidecarFailure {
  status: 'tampered' | 'missing'
  reason: string
}

// Recomputes the sidecar digests (the screenshot, the text, the Transaction
// Record and the PDF) against the hashes recorded in the SIGNED manifest
// capture entry (#234) — never the `captures` row's hash columns, which are an
// unauthoritative DB mirror (see the caller). Returns undefined when
// everything binds. An entry with no recorded hash for an artifact is not
// checked for that artifact — same grandfathering the mirror-based check had.
//
// An absent file is `missing`, never `tampered`: it shows nothing about whether
// any bytes changed (#1661). It does not end the scan: a mismatch in any file
// is reported ahead of an absent one, so an absent screenshot cannot mask an
// altered text file.
async function verifySidecars(
  capture: NonNullable<ReturnType<typeof captureRepo.getCapture>>,
  store: CaptureStore,
  entry: CaptureChainEntry | undefined
): Promise<SidecarFailure | undefined> {
  // The Transaction Record and the PDF are hashed as they stream from disk, as
  // the MHTML is, so a large file never sits whole in the main process.
  const sidecars: Array<{
    hash: string | undefined
    type: CaptureArtifactType
    label: string
    streamed: boolean
  }> = [
    { hash: entry?.screenshotHash, type: 'png', label: 'Screenshot', streamed: false },
    { hash: entry?.textHash, type: 'txt', label: 'Extracted text', streamed: false },
    {
      hash: entry?.transactionRecordHash,
      type: 'warc.gz',
      label: 'Transaction Record',
      streamed: true
    },
    { hash: entry?.pdfHash, type: 'pdf', label: 'PDF', streamed: true }
  ]
  let absent: SidecarFailure | undefined

  for (const { hash, type, label, streamed } of sidecars) {
    if (!hash) continue
    let computed: string | null
    if (streamed) {
      computed = await store.hashArtifact(capture.caseId, capture.id, type)
    } else {
      const buf = store.readArtifact(capture.caseId, capture.id, type)
      computed = buf ? createHash('sha256').update(buf).digest('hex') : null
    }
    if (computed === null) {
      absent ??= {
        status: 'missing',
        reason: label + ' missing: expected ' + hash.slice(0, 12) + '...'
      }
      continue
    }
    if (computed !== hash) {
      return {
        status: 'tampered',
        reason: label + ' hash mismatch: expected ' + hash + ', got ' + computed
      }
    }
  }

  return absent
}

// Streams the MHTML file from disk, recomputes SHA-256, and checks the manifest chain.
// `record: false` is the read-only path (ADR-0038): the same verdict, with
// nothing written back to the database.
export async function verifyCapture(
  captureId: string,
  store: CaptureStore = defaultCaptureStore,
  { record = true }: { record?: boolean } = {}
): Promise<HashVerification> {
  const capture = captureRepo.getCapture(captureId)
  if (!capture) {
    return {
      captureId,
      url: '',
      title: '',
      storedHash: '',
      computedHash: '',
      status: 'missing',
      reason: 'Capture not found',
      trustedTime: 'none'
    }
  }

  const result = await computeVerification(capture, store, record)
  if (!record) return result

  // Persist so the UI can rehydrate across remounts/sessions and export can read
  // a stable snapshot without re-hashing when nothing has changed on disk. The
  // trusted-time mirror was already reconciled inside computeVerification.
  captureRepo.setCaptureVerification(captureId, {
    status: result.status,
    computedHash: result.computedHash,
    verifiedAt: new Date().toISOString()
  })

  return result
}

// Whether the signed entry at a row's manifest index is the entry for THAT
// row (#827). `entry` is the case id and row id the entry names — a `capture`
// entry's `captureId`, an `exhibit` entry's `exhibitId` — so a Capture and any
// other Exhibit kind bind the same way. Direct equality is the native case. A
// case that arrived by archive import is the reason this is not just equality:
// the manifest is immutable, so its entries keep the source installation's
// case id and row ids, while import mints a fresh case id and remaps any row
// id that collided with a local row. Both are resolved through the case's own
// signed custody records — the `import` entries in the same verified manifest
// read, and the id map they anchor by hash.
export function entryDescribesRow(
  entry: { caseId: string; rowId: string },
  row: { id: string; caseId: string },
  custody: Custody,
  caseDir: string
): boolean {
  return describesRow(entry, row, custody.imports, () =>
    readAnchoredIdMap(caseDir, row.caseId, custody)
  )
}

// One verified read of a Case's chain: its `import` entries, and every entry,
// which say which ids are signed identities.
type Custody = Pick<AuthorChain, 'entries' | 'imports'>

// `entryDescribesRow` for a caller binding many rows of one case directory in
// one pass: the anchored id map is read and hashed at most once per row case
// id instead of once per call, which made a pass over a renamed import cost
// the square of its renamed rows.
export function rowDescriber(
  caseDir: string,
  custody: Custody
): (entry: { caseId: string; rowId: string }, row: { id: string; caseId: string }) => boolean {
  const maps = new Map<string, Record<string, unknown> | undefined>()
  return (entry, row) =>
    describesRow(entry, row, custody.imports, () => {
      if (!maps.has(row.caseId)) {
        maps.set(row.caseId, readAnchoredIdMap(caseDir, row.caseId, custody))
      }
      return maps.get(row.caseId)
    })
}

function describesRow(
  entry: { caseId: string; rowId: string },
  row: { id: string; caseId: string },
  imports: ManifestImportEntry[],
  idMap: () => Record<string, unknown> | undefined
): boolean {
  const custodyCaseIds = new Set<string>([row.caseId])
  for (const imported of imports) {
    custodyCaseIds.add(imported.caseId)
    custodyCaseIds.add(imported.sourceCaseId)
  }
  if (!custodyCaseIds.has(entry.caseId)) return false
  if (entry.rowId === row.id) return true
  // Only an id-collision remap can leave the entry naming a different row, and
  // only the maps the import entries of this case's verified chain anchor may
  // say so: its own import's, composed over the earlier imports' (#1017).
  return idMap()?.[entry.rowId] === row.id
}

// The id a `deletion` entry names a Capture by (#1815): the `captureId` its
// own `capture` entry carries when an import renamed the row, since both
// package verifiers count an entry deleted only by that id. The rename is
// accepted only through a `rowDescriber`; any other row keeps its own id.
// `entries` and the describer must come from one verified read of the chain.
export function signedCaptureId(
  row: { id: string; caseId: string; manifestIndex?: number },
  entries: Record<string, unknown>[],
  describes: ReturnType<typeof rowDescriber>
): string {
  const { id, manifestIndex } = row
  if (typeof manifestIndex !== 'number') return id
  const parsed = ManifestEntrySchema.safeParse(entries[manifestIndex])
  if (!parsed.success || parsed.data.type !== 'capture' || parsed.data.index !== manifestIndex) {
    return id
  }
  const { caseId, captureId } = parsed.data
  if (captureId === id) return id
  return describes({ caseId, rowId: captureId }, row) ? captureId : id
}

// The ids `capture` and `exhibit` entries acquired an Exhibit under (ADR-0059, rule 1). No other
// entry naming an id, a `deletion` among them, confirms it.
export function acquiredIds(entries: readonly Record<string, unknown>[]): Set<string> {
  const ids = new Set<string>()
  for (const { type, captureId, exhibitId } of entries) {
    const id = type === 'capture' ? captureId : type === 'exhibit' ? exhibitId : undefined
    if (typeof id === 'string') ids.add(id)
  }
  return ids
}

// The ids the Case's chains acquired an Exhibit under: the local Manifest's, and those of every
// member and lineage chain, which are read only when the local ones do not answer.
export interface CaseAcquiredIds {
  local: ReadonlySet<string>
  others: () => ReadonlySet<string>
}

// Every entry the Shared Case walk accepted, the set Package Verification reads beside the local
// Manifest. Empty for a Case nobody shared or forked.
export function acceptedEntries(shared: SharedCaseSnapshot): Record<string, unknown>[] {
  return [...(shared.verification?.entries.values() ?? [])].flat()
}

// The id a signed entry may name an Exhibit by (ADR-0059): its own id when the local Manifest
// acquired it under that id; else the one Chain Id the anchored id map renamed to it, when one of
// the Case's chains acquired that id; else its own id when another of the Case's chains acquired
// it. Undefined otherwise, and the writer refuses. `custody` is a verified read of the local
// Manifest, or undefined when that does not verify: no rename is confirmed then (rule 6). It and
// the id maps are read at most once, and only for a row the local ids do not answer.
export function confirmedIdResolver(
  caseDir: string,
  custody: () => Custody | undefined,
  acquired: CaseAcquiredIds
): (row: { id: string; caseId: string }) => string | undefined {
  let verified: { custody: Custody | undefined } | undefined
  const renamedTo = new Map<string, Map<string, string[]>>()
  const chainIdsOf = ({ id, caseId }: { id: string; caseId: string }): string[] => {
    verified ??= { custody: custody() }
    if (!verified.custody) return []
    let byRow = renamedTo.get(caseId)
    if (!byRow) {
      byRow = new Map()
      const map = readAnchoredIdMap(caseDir, caseId, verified.custody) ?? {}
      for (const [from, to] of Object.entries(map)) {
        if (typeof to === 'string' && from !== to) byRow.set(to, [...(byRow.get(to) ?? []), from])
      }
      renamedTo.set(caseId, byRow)
    }
    return byRow.get(id) ?? []
  }
  const isAcquired = (id: string): boolean => acquired.local.has(id) || acquired.others().has(id)
  return (row) => {
    if (acquired.local.has(row.id)) return row.id
    const renamed = chainIdsOf(row).filter(isAcquired)
    if (renamed.length === 1) return renamed[0]
    if (renamed.length === 0 && acquired.others().has(row.id)) return row.id
    return undefined
  }
}

// `confirmedIdResolver` over one read of a Case directory's chains.
export function caseIdResolver(
  caseDir: string,
  chains: CaseChains
): (row: { id: string; caseId: string }) => string | undefined {
  const { own } = chains
  let others: ReadonlySet<string> | undefined
  return confirmedIdResolver(caseDir, () => (own.chain.valid ? own : undefined), {
    local: acquiredIds(own.entries),
    others: () => (others ??= acquiredIds(acceptedEntries(chains.shared())))
  })
}

// A delete refused because the Case's signed records do not confirm the id its `deletion` entry
// would name the Capture by (ADR-0059, rule 2). Nothing was written and the Capture is intact.
export class UnconfirmedExhibitIdError extends Error {
  constructor(public readonly captureId: string) {
    super(`No signed record confirms the id of Capture ${captureId}`)
    this.name = 'UnconfirmedExhibitIdError'
  }
}

// The id-collision remap archive import wrote into this case directory, read
// back ONLY when its digest matches the `idMapSha256` the import's signed entry
// anchors — an unanchored file in the case directory must not be able to point
// a row at another capture's entry. Undefined (so the binding fails closed)
// when this case did not arrive by import, when the file is absent or
// unparseable, or when it does not hash to what the chain recorded. A row
// renamed at an earlier import in the chain resolves through that import's
// map, which the archive carried and the import kept (#1017). Those maps are
// anchored only by digests their exporter signed, so the archive's rules apply
// here again, to whatever file is on disk: every earlier map must be present
// and pass `parseIdMap` and `composeIdMaps`, the Case's Shared Case walk, if it
// has one, must pass, none may rename onto an id a `capture` or `exhibit` entry
// on any of the Case's chains signs, and no row of this case may keep an id
// they rename away. Otherwise none counts and only this import's own renames
// resolve, as before.
function readAnchoredIdMap(
  caseDir: string,
  caseId: string,
  { entries, imports }: Custody
): Record<string, unknown> | undefined {
  const at = imports.findIndex((imported) => imported.caseId === caseId)
  if (at === -1) return undefined
  const custody = imports[at]
  let text: string
  let payload: unknown
  try {
    text = readFileSync(join(caseDir, IMPORT_ID_MAP_FILENAME), 'utf-8')
    payload = JSON.parse(text)
  } catch {
    return undefined
  }
  const digest = createHash('sha256')
    .update(Buffer.from(canonicalStringify(payload), 'utf-8'))
    .digest('hex')
  if (digest !== custody.idMapSha256) return undefined
  if (typeof payload !== 'object' || payload === null || !('remapped' in payload)) return undefined
  const { remapped } = payload
  if (typeof remapped !== 'object' || remapped === null) return undefined
  const own = { ...remapped }
  if (at === 0) return own
  const maps: Array<Map<string, string>> = []
  for (const earlier of imports.slice(0, at)) {
    if (!isIdMapDigest(earlier.idMapSha256)) return own
    let carried: string
    try {
      carried = readFileSync(join(caseDir, carriedIdMapName(earlier.idMapSha256)), 'utf-8')
    } catch {
      return own
    }
    const map = parseIdMap(carried, earlier, { canonical: true })
    if (!map) return own
    maps.push(map)
  }
  const ownMap = parseIdMap(text, custody, { canonical: false })
  if (!ownMap) return own
  const composed = composeIdMaps([...maps, ownMap])
  if (!composed || renamesOntoSignedId(maps, entries)) return own
  const renamedAway = Object.entries(composeIdMaps(maps)?.record ?? {})
    .filter(([from, to]) => from !== to)
    .flatMap(([from]) => [from, ownMap.get(from) ?? from])
  if (renamedAway.length > 0 && holdsRow(caseId, renamedAway)) return own
  const shared = sharedEntries(caseDir)
  return shared && !renamesOntoSignedId(maps, shared) ? composed.record : own
}

// The entries of every member and lineage chain the Shared Case walk accepts,
// which sign ids the custody chain may not: a fork's custody chain is the
// Owner's. The archive's check reads them too, and like it this refuses when
// the walk fails, since a chain it drops would leave its signed ids unchecked.
function sharedEntries(caseDir: string): Record<string, unknown>[] | null {
  const { verification } = readSharedCaseSnapshot(caseDir, readManifestSnapshot(caseDir))
  if (verification && !verification.valid) return null
  return [...(verification?.entries.values() ?? [])].flat()
}

// Whether a row of this case, Capture or other Exhibit, has any of these ids.
// The case's ids are read whole: an earlier map can rename more rows than
// SQLite binds parameters in one `IN (...)`.
function holdsRow(caseId: string, ids: string[]): boolean {
  const held = new Set([
    ...captureRepo.collectCapturesForCase(caseId).map((row) => row.id),
    ...listExhibits(caseId).map(({ id }) => id)
  ])
  return ids.some((id) => held.has(id))
}

// The screenshot cap. An oversized artifact is dropped and reported, never
// refused: a silently missing artifact would let the extension report a clean
// capture that lost one.
async function readScreenshot(
  field: Blob | Buffer | undefined
): Promise<{ screenshot?: Buffer; screenshotWarning?: string }> {
  if (field === undefined) return {}
  const bytes = Buffer.isBuffer(field) ? field.byteLength : field.size
  if (bytes > MAX_SCREENSHOT_SIZE) {
    const screenshotWarning = `Screenshot not stored: ${(bytes / (1024 * 1024)).toFixed(1)} MB is over the ${MAX_SCREENSHOT_SIZE / (1024 * 1024)} MB limit`
    logger.warn('captureLifecycle', 'capture.screenshot_dropped', {
      reason: tag('too_large', 'screenshotDropReason'),
      bytes
    })
    return { screenshotWarning }
  }
  return { screenshot: Buffer.isBuffer(field) ? field : Buffer.from(await field.arrayBuffer()) }
}

export function createCaptureLifecycle(deps: CaptureLifecycleDeps): CaptureLifecycle {
  const sessionService = deps.sessionService ?? createSessionService()
  const emitCaptureEvent = deps.emitCaptureEvent ?? (() => {})
  const emitNewCapture = deps.emitNewCapture ?? (() => {})
  // Manual capture dedup: "caseId:url" -> timestamp of the last admitted
  // capture. Instance state, so a fresh lifecycle starts with an empty window.
  const manualDedup = new Map<string, number>()
  const store = deps.store ?? defaultCaptureStore

  // Page decoding, extraction, and field indexing run in the utility process;
  // this side names the stored files and writes the rows. Diagnostics records
  // the process-measured duration for each operation, not main-process blocking time.
  // Resolves true when the extraction succeeded (or there is no extractor to run),
  // false when it failed; the error is logged here, not thrown. A reprocess also resolves
  // false when the page file is gone by the time it is read, when it is empty or damaged,
  // and when a page that yields no HTML would clear rows an earlier read found. In the last
  // two any rows stay. A sound page with no HTML and no rows is no failure, because a
  // Capture of an image or an XHTML page is one.
  async function runCaptureProcessing(
    captureId: string,
    caseId: string,
    url: string,
    { reprocess = false } = {}
  ): Promise<boolean> {
    const { extraction } = deps
    if (!extraction) return true
    try {
      const outcome = await extraction.extract({
        mhtmlPath: store.artifactPaths(caseId, captureId, 'mhtml').abs,
        htmlPath: store.artifactPaths(caseId, captureId, 'html').abs,
        fieldUrl: url,
        textPath: store.artifactPaths(caseId, captureId, 'txt').abs
      })
      recordSlowOp('data-extraction', url, outcome.durationMs)
      // The lookup and inserts run in one turn of the main process, so a
      // Capture deleted while its extraction ran gets no rows.
      if (captureRepo.getCapture(captureId)) {
        saveFieldBuild(captureId, url, outcome.fieldBuild)
        if (outcome.ok) {
          // The log keeps an error's code and drops its message, so the code is the reason.
          if (reprocess && outcome.noHtml === 'unreadable-page') {
            throw Object.assign(new Error('The stored page is empty or damaged'), {
              code: 'EXTRACTION_PAGE_UNREADABLE'
            })
          }
          if (
            reprocess &&
            outcome.noHtml === 'empty-page' &&
            extractedDataRepo.hasExtractedDataForCapture(captureId)
          ) {
            throw Object.assign(new Error('The stored page holds no HTML'), {
              code: 'EXTRACTION_PAGE_NO_HTML'
            })
          }
          extractedDataRepo.replaceExtractedDataForCapture(captureId, caseId, url, outcome.rows)
        }
      }
      if (!outcome.ok) throw outcome.error
      return !(reprocess && outcome.noHtml === 'no-file')
    } catch (err) {
      logger.error(
        'captureLifecycle',
        'capture.extraction_failed',
        { captureId: ident(captureId) },
        err
      )
      return false
    }
  }

  // Writes the field build the process reported. An outcome with no build is a
  // process failure (exit, timeout, dispose at quit), not a build the extractor
  // ran and failed, so it writes no row: a Capture with no row is one the next
  // Case open builds through ensureCaseFields, where a `failed` row would wait
  // for a reprocess.
  function saveFieldBuild(
    captureId: string,
    url: string,
    fieldBuild: ExtractionOutcome['fieldBuild']
  ): void {
    if (!fieldBuild) return
    recordSlowOp('field-index', url, fieldBuild.durationMs)
    let error: Error | undefined
    if (!fieldBuild.ok) {
      error = new Error(fieldBuild.error.message)
      error.name = fieldBuild.error.name
      if (fieldBuild.error.code) Object.assign(error, { code: fieldBuild.error.code })
    }
    const result = fieldBuild.ok
      ? fieldBuild.result
      : { fields: [], textHash: null, outcome: 'failed' as const, skippedJson: null }
    try {
      writeFieldBuild(captureId, result, error)
    } catch (err) {
      logger.error(
        'captureLifecycle',
        'searchFields.build_failed',
        { captureId: ident(captureId) },
        err
      )
    }
  }

  function runFieldBuild(captureId: string, url: string): void {
    const t0 = performance.now()
    try {
      buildExhibitFields(captureId, store)
    } catch (err) {
      logger.error(
        'captureLifecycle',
        'searchFields.build_failed',
        { captureId: ident(captureId) },
        err
      )
    } finally {
      recordSlowOp('field-index', url, performance.now() - t0)
    }
  }

  function runPostCaptureWork(
    captureId: string,
    caseId: string,
    url: string,
    textContent: string | undefined
  ): void {
    setImmediate(() => {
      try {
        if (textContent !== undefined) {
          deps.selectorLifecycle.runActiveSelectorsForCapture(captureId, caseId, textContent)
        }
      } catch (err) {
        logger.error(
          'captureLifecycle',
          'captureLifecycle.selector_match_failed',
          { captureId: ident(captureId) },
          err
        )
      }

      if (deps.extraction) void runCaptureProcessing(captureId, caseId, url)
      else runFieldBuild(captureId, url)
    })
  }

  // Per-case serialisation for delete, deleteMany and duplicate (#394), on the manifest's slot so
  // the timestamp worker queues on the same one (#639). An ingest takes that slot too, in
  // `ingestMhtmlCapture`. Callers queue in memory; there is no busy error.
  function withCaseSlot<T>(caseId: string, fn: () => Promise<T>): Promise<T> {
    return withManifestSlot(store.caseDir(caseId), fn)
  }

  // The single-capture delete body, shared by `delete` and `deleteMany`.
  // A per-capture fault is reported as a `rolled_back` outcome whose `stage`
  // names the call that threw; for an MHTML capture the manifest seam has
  // already rolled the entry back by then. The two throws left are faults no
  // outcome can state honestly: the manifest rollback itself failed, or a
  // staged file could not be moved back (StagedRestoreError).
  //
  // Files are staged, not unlinked (#1786): an unlink cannot be undone, so a
  // fault on the second file used to leave the first one gone under a
  // `rolled_back` outcome. Staging renames them aside, the row delete commits,
  // and only then are they purged. Every fault before the commit moves them
  // back, which is what `rolled_back` claims.
  async function deleteOne(
    capture: Capture,
    deletionChain: DeletionChain,
    reason?: string
  ): Promise<DeleteOneResult> {
    const captureId = capture.id
    // Decision 10: only the author writes `deletion` for their Exhibit. A deletion here would
    // name a teammate's Capture in this installation's chain, and the next sync brings it back.
    if (isReceived(captureId)) {
      return { outcome: { captureId, status: 'rejected', reason: 'not_author' } }
    }
    if (capture.format === 'mhtml') {
      const operatorName = trimmedOperatorName()
      if (!operatorName) {
        return { outcome: { captureId, status: 'rejected', reason: 'operator_name_required' } }
      }
      const signedId = deletionChain.idOf(capture)
      if (signedId === undefined) {
        return { outcome: { captureId, status: 'rejected', reason: 'unconfirmed_id' } }
      }
      const caseDir = store.caseDir(capture.caseId)
      const headBefore = getManifestHead(caseDir).nextIndex
      let stage: 'artifacts' | 'db' = 'artifacts'
      try {
        await withDeletionEntry(
          caseDir,
          {
            captureId: signedId,
            caseId: capture.caseId,
            contentHash: capture.hash,
            operatorId: getInstallationId(),
            operatorName,
            toolVersion: resolveToolVersion(),
            ...(reason !== undefined ? { reason } : {})
          },
          () => {
            // Files aside first, DB row second: a staging fault leaves row,
            // files and (after the seam's rollback) manifest as they were.
            store.stageArtifacts(capture.caseId, captureId, derivedFileNames(capture))
            stage = 'db'
            deleteRowOrRestore(capture, deletionChain.reachesMembers(capture))
          }
        )
      } catch (err) {
        // `rolled_back` asserts the entry is not in the chain and the files
        // are back. A failed rollback truncate (the #622 artefact) or a failed
        // restore makes that claim false, so surface it as a throw.
        if (err instanceof StagedRestoreError) throw err
        if (getManifestHead(caseDir).nextIndex !== headBefore) throw err
        return {
          outcome: { captureId, status: 'rolled_back', stage, error: outcomeError(err) },
          cause: err
        }
      }
      purgeAfterCommit(capture)
      return { outcome: { captureId, status: 'deleted' } }
    }

    // Legacy html capture: no manifest entry exists for it, so none is written
    // (as before). Same stage, commit, purge order as the MHTML branch.
    return removeUnmanifested(capture, false)
  }

  // Removes a Capture's row and files without writing a manifest entry: a legacy html capture,
  // which has none, or a received one, whose author's chain already holds the deletion (#1811).
  // `chained` is whether other members hold the Capture: a received one only.
  function removeUnmanifested(capture: Capture, chained: boolean): DeleteOneResult {
    const captureId = capture.id
    try {
      store.stageArtifacts(capture.caseId, captureId, derivedFileNames(capture))
    } catch (err) {
      if (err instanceof StagedRestoreError) throw err
      return {
        outcome: { captureId, status: 'rolled_back', stage: 'artifacts', error: outcomeError(err) },
        cause: err
      }
    }
    let deleted: boolean
    try {
      deleted = captureRepo.deleteCapture(captureId, chained)
    } catch (err) {
      store.restoreStaged(capture.caseId, captureId)
      throw err
    }
    if (!deleted) {
      // The row vanishing between snapshot and delete is the same "not there"
      // the snapshot would have reported; its files go back where they were.
      store.restoreStaged(capture.caseId, captureId)
      return { outcome: { captureId, status: 'rejected', reason: 'not_found' } }
    }
    purgeAfterCommit(capture)
    return { outcome: { captureId, status: 'deleted_unmanifested' } }
  }

  // The id each `deletion` entry names its Capture by, and whether the Capture
  // reaches other members, for one delete or one batch under the case slot. A
  // batch appends only `deletion` entries, so the existing entries and imports
  // stay fixed across it, and one read serves every row. A row whose own id a
  // `capture` or `exhibit` entry of the local Manifest acquired keeps it, read
  // from the raw lines with no verification: where the chain does not verify,
  // the row's own id is what rule 6 of ADR-0059 signs anyway. Any other row
  // takes one verified read, for the first such row, and one read of the id
  // maps: deleting rows can only relax that read, never tighten it, so the batch
  // keeps the stricter answer. Only an archive import writes an `import` entry,
  // and it writes the anchored id map beside it, so without that file every
  // chained Capture is in the current segment.
  function deletionChainOf(caseDir: string): DeletionChain {
    let local: Set<string> | undefined
    let read: { own: AuthorChain; confirmed: ReturnType<typeof caseIdResolver> } | undefined
    const readOnce = (): NonNullable<typeof read> => {
      if (!read) {
        const chains = readCaseChains(caseDir)
        read = { own: chains.own, confirmed: caseIdResolver(caseDir, chains) }
      }
      return read
    }
    const mapped = existsSync(join(caseDir, IMPORT_ID_MAP_FILENAME))
    return {
      idOf: (capture) => {
        local ??= acquiredIds(readManifestSnapshot(caseDir).entries)
        if (local.has(capture.id)) return capture.id
        const { own, confirmed } = readOnce()
        // A delete on a Case whose local Manifest does not verify keeps signing the row's own id
        // (ADR-0059, rule 6).
        return own.chain.valid ? confirmed(capture) : capture.id
      },
      reachesMembers: ({ manifestIndex }) =>
        manifestIndex !== undefined &&
        (!mapped || entryReachesMembers(manifestIndex, readOnce().own.imports))
    }
  }

  // A Derived File an archive import restored keeps the name its signed entry
  // gives it, which for a renamed Capture is not the row's own id (#1813), so
  // the store's own naming misses it. Read before the row delete cascades its
  // rows away. A file named for another Capture of this Case is left alone.
  function derivedFileNames(capture: Capture): string[] {
    return listDerivedFilesForExhibit(capture.id).flatMap(({ path }) => {
      if (dirname(path) !== capture.caseId) return []
      const name = basename(path)
      const named = parseArtifactFilename(name)?.captureId
      if (named === undefined) return []
      if (named !== capture.id && captureRepo.getCapture(named)?.caseId === capture.caseId) {
        return []
      }
      return [name]
    })
  }

  function isReceived(captureId: string): boolean {
    return typeof getExhibit(captureId)?.authorInstallationId === 'string'
  }

  // The commit step of a staged delete. A failed or refused row delete puts
  // the staged files back before the error reaches the manifest seam.
  function deleteRowOrRestore(capture: Capture, chained: boolean): void {
    let deleted: boolean
    try {
      deleted = captureRepo.deleteCapture(capture.id, chained)
    } catch (err) {
      store.restoreStaged(capture.caseId, capture.id)
      throw err
    }
    if (!deleted) {
      store.restoreStaged(capture.caseId, capture.id)
      throw new ManifestRollback()
    }
  }

  // Past the commit the row is gone and the entry is permanent, so a purge
  // fault must not change the outcome. The leftover directory is logged and
  // swept by recoverPendingDeletes.
  function purgeAfterCommit(capture: Capture): void {
    try {
      store.purgeStaged(capture.caseId, capture.id)
    } catch (err) {
      logger.error(
        'captureLifecycle',
        'captureLifecycle.delete_purge_failed',
        { captureId: ident(capture.id) },
        err
      )
    }
  }

  // Resolves staging directories a crash or a failed restore left in a Case
  // (#1786). A live row means the delete never committed: its files go back.
  // A missing row means it did: the leftovers are purged. Never throws, so a
  // stuck file cannot block deleting other captures; a failure is logged and
  // retried on the next pass.
  function recoverCase(caseId: string): void {
    let staged: string[]
    try {
      staged = store.listStagedDeletes(caseId)
    } catch (err) {
      logger.error('captureLifecycle', 'captureLifecycle.delete_recovery_failed', undefined, err)
      return
    }
    for (const captureId of staged) {
      try {
        if (captureRepo.getCapture(captureId)) store.restoreStaged(caseId, captureId)
        else store.purgeStaged(caseId, captureId)
      } catch (err) {
        logger.error(
          'captureLifecycle',
          'captureLifecycle.delete_recovery_failed',
          { captureId: ident(captureId) },
          err
        )
      }
    }
  }

  // Which case a request lands in, or why it cannot. Case resolution runs
  // BEFORE the exclusion check (#400): exclusions are per-case, and 'override'
  // mode has to be able to bypass the global list, so the mode cannot be known
  // until the case is. Observable consequence, pinned in the tests: an
  // excluded URL with a missing, unknown or archived case answers the case
  // refusal rather than the exclusion one, and emits no 'skipped' event.
  function resolveAdmittedCase(
    request: Pick<AdmissionRequest, 'route' | 'caseId'>
  ): { caseId: string } | { refusal: AdmissionRefusal } {
    if (request.route === 'auto') {
      const session = sessionService.snapshot()
      if (!session.sessionActive) return { refusal: { kind: 'no_active_session' } }
      if (!session.activeCaseId) return { refusal: { kind: 'no_active_case' } }
      return { caseId: session.activeCaseId }
    }
    if (!request.caseId) return { refusal: { kind: 'missing_case_id' } }
    const caseData = caseRepo.getCase(request.caseId)
    if (!caseData) return { refusal: { kind: 'case_not_found' } }
    if (caseData.archived) return { refusal: { kind: 'case_archived' } }
    return { caseId: request.caseId }
  }

  // The operator gate, the case, and the exclusion policy, with the activity
  // event each refusal emits. Every route runs them in this order. The launched
  // route passes the committed URL too, so a page loaded from an excluded
  // address is refused after a same-document navigation moves it elsewhere.
  // The passive route passes its own exclusion rule.
  function screenAdmission(
    source: CaptureSource,
    url: string,
    caseRequest: Pick<AdmissionRequest, 'route' | 'caseId'>,
    committedUrl?: string,
    excluded: ExclusionScreen = clickedExclusion
  ): { caseId: string; operatorName: string } | { refusal: AdmissionRefusal } {
    const now = (): string => new Date().toISOString()
    const operatorName = trimmedOperatorName()
    if (!operatorName) {
      emitCaptureEvent({
        type: 'failed',
        source,
        url,
        timestamp: now(),
        error: 'Operator name required'
      })
      return { refusal: { kind: 'operator_name_required' } }
    }

    const resolved = resolveAdmittedCase(caseRequest)
    if ('refusal' in resolved) {
      // Passive capture has no caller to answer, so the activity feed names the refused Case.
      if (source === 'launched-passive') {
        const skipReason = backgroundRefusalReason(resolved.refusal)
        emitCaptureEvent({ type: 'skipped', source, url, timestamp: now(), skipReason })
      }
      return resolved
    }
    const { caseId } = resolved

    // The list blocks every capture route into this case, manual included
    // (ruled 2026-08-21). An operator who excludes a URL from a case means
    // it, and a rule that permits the one route that currently works would
    // be worse than no rule.
    const screened = committedUrl && committedUrl !== url ? [committedUrl, url] : [url]
    for (const address of screened) {
      const blocked = excluded(address, caseId)
      if (!blocked) continue
      const { pattern, skipReason } = blocked
      emitCaptureEvent({ type: 'skipped', source, url: address, timestamp: now(), skipReason })
      return { refusal: { kind: 'excluded', pattern } }
    }
    return { caseId, operatorName }
  }

  // The manual dedup window: refuses a click on a page the Case admitted a click of a moment ago,
  // with the `skipped` event, and starts the window for one it lets through.
  function refuseRepeatedClick(caseId: string, url: string): AdmissionRefusal | null {
    const dedupeKey = caseId + ':' + url
    const lastSeen = manualDedup.get(dedupeKey)
    if (lastSeen && Date.now() - lastSeen < MANUAL_DEDUPE_WINDOW_MS) {
      emitCaptureEvent({
        type: 'skipped',
        source: 'manual',
        url,
        timestamp: new Date().toISOString(),
        skipReason: 'Duplicate manual capture'
      })
      return { kind: 'duplicate' }
    }
    manualDedup.set(dedupeKey, Date.now())
    return null
  }

  // What the launched, passive and companion routes share. Their engine hands over every file
  // already taken, so once `screen` passes, the ingest follows with `fields`, what the route
  // signs or stores beside the page. Each names the Case, as every route but 'auto' does.
  async function admitTaken(
    source: CaptureSource,
    request: LaunchedAdmissionRequest | PassiveAdmissionRequest | CompanionAdmissionRequest,
    screen: () => ReturnType<typeof screenAdmission>,
    fields: Omit<IngestParams, TakenParam> & { method: CaptureMethod }
  ): Promise<AdmissionOutcome> {
    const { url, mhtml, screenshot } = request
    const now = (): string => new Date().toISOString()
    const startTime = Date.now()
    try {
      const screened = screen()
      if ('refusal' in screened) return { ok: false, refusal: screened.refusal }
      const { caseId, operatorName } = screened

      emitCaptureEvent({ type: 'received', source, url, timestamp: now() })

      const { capture, contentHash } = await lifecycle.ingest({
        caseId,
        url,
        title: request.title || url,
        timestamp: request.timestamp,
        stream: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(mhtml.buffer, mhtml.byteOffset, mhtml.byteLength))
            controller.close()
          }
        }),
        textContent: request.textContent,
        headers: {},
        userAgent: request.userAgent,
        operatorId: getInstallationId(),
        operatorName,
        toolVersion: resolveToolVersion(),
        screenshot,
        inventory: request.inventory,
        ...fields
      })

      emitNewCapture(capture)
      emitCaptureEvent({
        type: 'stored',
        captureId: capture.id,
        source,
        url,
        timestamp: now(),
        durationMs: Date.now() - startTime
      })
      return { ok: true, capture, contentHash, screenshotStatus: screenshot ? 'saved' : 'none' }
    } catch (err) {
      logger.error('captureLifecycle', 'capture.failed', undefined, err)
      emitCaptureEvent({
        type: 'failed',
        source,
        url,
        timestamp: now(),
        error: err instanceof Error ? err.message : String(err)
      })
      return { ok: false, refusal: { kind: 'failed', error: err } }
    }
  }

  // The launched route (#1832). The manual dedup window does not apply to it
  // (open question Q1, answered here for the maintainer to confirm): the window
  // swallows a double-click on the extension's button, while the launched
  // browser's engine takes one Capture at a time and refuses a second click
  // until the first has finished, and two Captures of one navigation are
  // ADR-0035's overlap, each complete alone. The passive route (#600) shares it: its Capture
  // Method and its events' source are the route's name, and its exclusion rule is its own.
  function admitLaunched(
    request: LaunchedAdmissionRequest | PassiveAdmissionRequest
  ): Promise<AdmissionOutcome> {
    const { route, browser } = request
    return admitTaken(
      route,
      request,
      () =>
        screenAdmission(
          route,
          request.url,
          { route: 'manual', caseId: request.caseId },
          request.committedUrl,
          route === 'launched-passive' ? passiveExclusion : clickedExclusion
        ),
      {
        method: route,
        browserVersion: browser.version,
        httpStatus: request.httpStatus,
        egress: request.egress,
        persona: request.persona,
        transactionRecord: request.transactionRecord,
        boundTls: request.boundTls,
        boundTlsAbsent: request.boundTlsAbsent,
        captureId: request.captureId,
        launchedBrowser: browser,
        ...(request.route === 'launched'
          ? { scrollToLoad: request.scrollToLoad, pdf: request.pdf }
          : { passiveRule: request.passiveRule })
      }
    )
  }

  // The companion route's events name `manual`, as those of the extension's own clicks and
  // capture-then-attach do.
  const screenCompanionPage = (caseId: string, url: string): ReturnType<typeof screenAdmission> =>
    screenAdmission('manual', url, { route: 'manual', caseId })

  // The companion route (#2380). The click window is not read here: `screenCompanion` started it
  // for this same click. The entry says `not-recorded` for the Bound TLS Details of every
  // `companion` Capture, so the request cannot leave it out.
  function admitCompanion(request: CompanionAdmissionRequest): Promise<AdmissionOutcome> {
    return admitTaken('manual', request, () => screenCompanionPage(request.caseId, request.url), {
      method: 'companion',
      browserVersion: request.browserVersion,
      extensionVersion: request.extensionVersion,
      httpStatus: 0,
      boundTlsAbsent: 'not-recorded',
      scrollToLoad: request.scrollToLoad,
      pdf: request.pdf
    })
  }

  // A job's events carry its id and its Batch's, a Capture link job's its source, and those of a
  // job with a Persona its name.
  function emitJobEvent(
    { jobId, batchId, linkedFrom, personaLabel }: BackgroundJobIdentity,
    event: CaptureEvent
  ): void {
    emitCaptureEvent({
      ...event,
      jobId,
      batchId,
      ...(linkedFrom ? { linkedFrom } : {}),
      ...(personaLabel !== undefined ? { personaLabel } : {})
    })
  }

  // The background route's screen: the Case, then the exclusion policy, in the order every
  // route runs them. A job refused for an archived Case is skipped, so the feed hears it here.
  // A Case that is gone refuses a job only while it is being queued. It took a queued job's
  // row with it, and a job already running is left to fail at its ingest, so the operator
  // reads the same failure as before.
  function screenBackgroundJob(
    caseId: string,
    url: string,
    job?: BackgroundJobIdentity
  ): AdmissionRefusal | null {
    const now = (): string => new Date().toISOString()
    const source: CaptureSource = 'recapture'
    const resolved = resolveAdmittedCase({ route: 'manual', caseId })
    if ('refusal' in resolved) {
      if (!job) return resolved.refusal
      if (resolved.refusal.kind === 'case_archived') {
        emitJobEvent(job, {
          type: 'skipped',
          source,
          url: job.url,
          timestamp: now(),
          skipReason: backgroundRefusalReason(resolved.refusal)
        })
        return resolved.refusal
      }
    }
    const blocked = matchCaseExclusion(url, caseId)
    if (!blocked) return null
    const skipped: CaptureEvent = {
      type: 'skipped',
      source,
      url,
      timestamp: now(),
      skipReason: blockedSkipReason(blocked)
    }
    if (job) emitJobEvent(job, skipped)
    else emitCaptureEvent(skipped)
    return { kind: 'excluded', pattern: blocked }
  }

  // The background route (#recapture). No dedup window: the queue never applied one. A throw
  // from the ingest, the operator gate's included, comes back as the `failed`
  // refusal with nothing emitted and nothing logged here: the queue reports a job's failure,
  // whose event also covers a render that failed before any page reached admission.
  async function admitBackground(request: BackgroundAdmissionRequest): Promise<AdmissionOutcome> {
    const { job, page } = request
    const refusal = screenBackgroundJob(page.caseId, page.url, job)
    if (refusal) return { ok: false, refusal }
    try {
      const stored = await lifecycle.ingest({
        ...page,
        method: 'background',
        operatorId: getInstallationId(),
        operatorName: trimmedOperatorName()
      })
      // Read back from the database, as the queue has always done before it broadcasts.
      const capture = captureRepo.getCapture(stored.capture.id) ?? stored.capture
      emitNewCapture(capture)
      emitJobEvent(job, {
        type: 'stored',
        captureId: capture.id,
        source: 'recapture',
        url: job.url,
        timestamp: new Date().toISOString(),
        durationMs: Date.now() - request.startedAt,
        warning: request.warning
      })
      return { ok: true, capture, contentHash: stored.contentHash, screenshotStatus: 'saved' }
    } catch (err) {
      return { ok: false, refusal: { kind: 'failed', error: err } }
    }
  }

  const lifecycle: CaptureLifecycle = {
    abandonedLaunched(url) {
      emitCaptureEvent({
        type: 'failed',
        source: 'launched',
        url,
        timestamp: new Date().toISOString(),
        error: 'Capture abandoned: the page changed or the tab crashed while it was being captured'
      })
    },

    screenBackground: (caseId, url, job) => screenBackgroundJob(caseId, url, job),

    screenLaunched(caseId, url, committedUrl) {
      const screened = screenAdmission('launched', url, { route: 'manual', caseId }, committedUrl)
      return 'refusal' in screened ? screened.refusal : null
    },

    screenCompanion(trigger, caseId, url) {
      const screened = screenCompanionPage(caseId, url)
      if ('refusal' in screened) return screened.refusal
      return trigger === 'manual' ? refuseRepeatedClick(caseId, url) : null
    },

    screenPassive(caseId, url, committedUrl) {
      const screened = screenAdmission(
        'launched-passive',
        url,
        { route: 'manual', caseId },
        committedUrl,
        passiveExclusion
      )
      return 'refusal' in screened ? screened.refusal : null
    },

    skippedPassive(url, skipReason) {
      const timestamp = new Date().toISOString()
      emitCaptureEvent({ type: 'skipped', source: 'launched-passive', url, timestamp, skipReason })
    },

    failedPassive(url, error) {
      const timestamp = new Date().toISOString()
      emitCaptureEvent({ type: 'failed', source: 'launched-passive', url, timestamp, error })
    },

    async ingest(params) {
      // The extension and launched routes have passed the operator gate by here. The background
      // route hands over whatever name is set, so a job whose name was cleared after it was
      // queued is refused here.
      const operatorName = params.operatorName.trim()
      if (!operatorName) throw new OperatorNameRequiredError()
      const egressIsDirect = deps.egressIsDirect ?? (() => currentEgress().kind === 'direct')
      const tlsSkipped =
        params.tlsSkipped ??
        ((params.egress !== undefined || !egressIsDirect()) && wouldRefetchTls(params.url)
          ? 'egress-not-direct'
          : undefined)
      const result = await ingestMhtmlCapture(
        { ...params, operatorName, tlsSkipped },
        deps.fetchTlsCertChain ?? defaultFetchCertChain,
        store
      )
      // Hand off to the trusted-timestamp worker without blocking the capture.
      deps.enqueueTimestamp?.(result.capture.id)
      runPostCaptureWork(result.capture.id, params.caseId, params.url, params.textContent)
      return result
    },

    async admit(request) {
      if (request.route === 'launched' || request.route === 'launched-passive') {
        return admitLaunched(request)
      }
      if (request.route === 'background') return admitBackground(request)
      if (request.route === 'companion') return admitCompanion(request)
      const { route, url } = request
      const source: CaptureSource = route === 'attach' ? 'manual' : route
      const now = (): string => new Date().toISOString()
      // Read at entry: `durationMs` on the stored event covers the policy checks and the
      // screenshot read too.
      const startTime = Date.now()
      try {
        const screened = screenAdmission(source, url, request)
        if ('refusal' in screened) return { ok: false, refusal: screened.refusal }
        const { caseId, operatorName } = screened

        if (route === 'manual') {
          const refusal = refuseRepeatedClick(caseId, url)
          if (refusal) return { ok: false, refusal }
        }

        emitCaptureEvent({ type: 'received', source, url, timestamp: now() })

        const { screenshot, screenshotWarning } = await readScreenshot(request.screenshot)

        // No `method` passed: the row defaults to 'extension', which is honest
        // for every route here — the bytes came from the operator's own
        // browser tab (R2), never from a hidden window.
        const { capture, contentHash } = await lifecycle.ingest({
          caseId,
          url,
          title: request.title || url,
          timestamp: request.receivedAt.toISOString(),
          stream: request.stream,
          textContent: request.textContent,
          headers: request.headers,
          browserVersion: request.browserVersion,
          userAgent: request.userAgent,
          httpStatus: request.httpStatus,
          extensionVersion: request.extensionVersion,
          operatorId: getInstallationId(),
          operatorName,
          toolVersion: resolveToolVersion(),
          screenshot
        })

        if (route === 'auto') sessionService.countCapture()
        emitNewCapture(capture)
        emitCaptureEvent({
          type: 'stored',
          captureId: capture.id,
          source,
          url,
          timestamp: now(),
          durationMs: Date.now() - startTime,
          screenshotWarning
        })
        return {
          ok: true,
          capture,
          contentHash,
          screenshotStatus: screenshotWarning ? 'dropped' : screenshot ? 'saved' : 'none',
          screenshotWarning
        }
      } catch (err) {
        logger.error('captureLifecycle', 'capture.failed', undefined, err)
        emitCaptureEvent({
          type: 'failed',
          source,
          url,
          timestamp: now(),
          error: err instanceof Error ? err.message : String(err)
        })
        return { ok: false, refusal: { kind: 'failed', error: err } }
      }
    },

    async delete(captureId, reason) {
      const probe = captureRepo.getCapture(captureId)
      if (!probe) return false
      return withCaseSlot(probe.caseId, async () => {
        recoverCase(probe.caseId)
        // Re-read under the slot: a batch ahead of us in the queue may have
        // removed it while we waited.
        const capture = captureRepo.getCapture(captureId)
        if (!capture) return false
        const deletionChain = deletionChainOf(store.caseDir(capture.caseId))
        const { outcome, cause } = await deleteOne(capture, deletionChain, reason)
        if (cause !== undefined && !(cause instanceof ManifestRollback)) throw cause
        if (outcome.status === 'rejected' && outcome.reason === 'operator_name_required') {
          throw new OperatorNameRequiredError()
        }
        if (outcome.status === 'rejected' && outcome.reason === 'unconfirmed_id') {
          throw new UnconfirmedExhibitIdError(captureId)
        }
        return outcome.status === 'deleted' || outcome.status === 'deleted_unmanifested'
      })
    },

    processReceived({ id, caseId, url }, textContent) {
      // No timestamp hand-off and no new-capture event: the author stamps their own Capture,
      // and nothing was captured here.
      runPostCaptureWork(id, caseId, url, textContent)
    },

    async removeReceived(captureId) {
      const probe = captureRepo.getCapture(captureId)
      if (!probe || !isReceived(captureId)) return false
      return withCaseSlot(probe.caseId, async () => {
        recoverCase(probe.caseId)
        const capture = captureRepo.getCapture(captureId)
        if (!capture || !isReceived(captureId)) return false
        const { outcome, cause } = removeUnmanifested(capture, true)
        if (cause !== undefined) throw cause
        return outcome.status === 'deleted_unmanifested'
      })
    },

    async deleteMany(caseId, captureIds) {
      return withCaseSlot(caseId, async () => {
        recoverCase(caseId)
        // Snapshot validation happens under the slot, not before it: a batch
        // queued behind another must see the rows the earlier batch removed as
        // not_found, not as live rows it then fails to delete.
        const uniqueIds = [...new Set(captureIds)]
        const byId = new Map(captureRepo.getCapturesByIds(uniqueIds).map((c) => [c.id, c]))
        const crossCase = uniqueIds.filter((id) => {
          const row = byId.get(id)
          return row !== undefined && row.caseId !== caseId
        })
        if (crossCase.length > 0) throw new BatchCrossCaseError(crossCase)

        const caseDir = store.caseDir(caseId)
        const baseIndex = getManifestHead(caseDir).nextIndex
        const deletionChain = deletionChainOf(caseDir)
        const outcomes: BatchDeleteOutcome[] = []
        const seen = new Set<string>()
        let haltedAt: string | undefined

        for (const id of captureIds) {
          if (seen.has(id)) {
            outcomes.push({ captureId: id, status: 'rejected', reason: 'duplicate' })
            continue
          }
          seen.add(id)
          const capture = byId.get(id)
          if (!capture) {
            outcomes.push({ captureId: id, status: 'rejected', reason: 'not_found' })
            continue
          }
          if (haltedAt !== undefined) {
            outcomes.push({ captureId: id, status: 'not_attempted' })
            continue
          }
          const { outcome } = await deleteOne(capture, deletionChain)
          outcomes.push(outcome)
          if (outcome.status === 'rolled_back') haltedAt = id
        }

        const deletedIds = outcomes
          .filter((o) => o.status === 'deleted' || o.status === 'deleted_unmanifested')
          .map((o) => o.captureId)
        const failedIds = outcomes
          .filter((o) => o.status === 'rolled_back' || o.status === 'not_attempted')
          .map((o) => o.captureId)
        const committedEntries = outcomes.filter((o) => o.status === 'deleted').length
        return {
          outcomes,
          deletedIds,
          failedIds,
          ...(haltedAt !== undefined ? { haltedAt } : {}),
          manifest: { baseIndex, committedEntries }
        }
      })
    },

    async recoverPendingDeletes() {
      let caseIds: string[]
      try {
        caseIds = caseRepo.listAllCaseIds()
      } catch (err) {
        logger.error('captureLifecycle', 'captureLifecycle.delete_recovery_failed', undefined, err)
        return
      }
      for (const id of caseIds) {
        await withCaseSlot(id, async () => recoverCase(id))
      }
    },

    async duplicate(captureId) {
      const probe = captureRepo.getCapture(captureId)
      if (!probe) return { status: 'rejected', reason: 'not_found' }
      // The gate `admit` applies to every ingest. The duplicate is signed by
      // whoever asks for it, not by the source's operator.
      const operatorName = trimmedOperatorName()
      if (!operatorName) return { status: 'rejected', reason: 'operator_name_required' }

      // Under the case slot for the same reason deletes are: this appends to
      // the case's one manifest file and rolls back by truncation.
      return withCaseSlot(probe.caseId, async () => {
        const source = captureRepo.getCapture(captureId)
        if (!source) return { status: 'rejected', reason: 'not_found' }

        // One gate covering legacy, missing, tampered and chain-broken sources.
        // Copying any of those would mint a fresh, internally consistent,
        // signed entry for bytes that no longer stand up — the duplicate would
        // verify while the thing it was taken from does not.
        const verification = await verifyCapture(captureId, store)
        if (verification.status !== 'verified') {
          return { status: 'rejected', reason: 'not_verified', detail: verification.status }
        }

        const caseDir = store.caseDir(source.caseId)
        // Re-anchor from the SIGNED entry, never from the captures row: the row
        // mirrors these fields but Settings → Database can hand-edit it, and
        // re-signing an edited mirror would launder it onto the chain.
        // It is read from the chain its author signed (#1511), as verifyCapture
        // reads it: in a Shared Case another member's index counts along that
        // member's chain. That chain is verified over the SAME snapshot the entry
        // is read from, so the verify above cannot vouch for values a rewrite
        // slipped in between the two reads.
        const { manifestIndex } = source
        const { chain, entries, imports } = authorChainOf(readCaseChains(caseDir), {
          authorInstallationId: getExhibit(source.id)?.authorInstallationId ?? null,
          manifestIndex: manifestIndex ?? null,
          contentHash: source.hash
        })
        const entryRead = ManifestEntrySchema.safeParse(
          entries.find(({ index }) => index === manifestIndex)
        )
        if (!chain.valid || !entryRead.success || entryRead.data.type !== 'capture') {
          return { status: 'rejected', reason: 'not_verified', detail: 'entry-unreadable' }
        }
        const sourceEntry = entryRead.data
        // The row's manifestIndex is as hand-editable as the fields above, and
        // duplicates share content hashes by design — so an edited index can
        // land on a DIFFERENT capture's same-hash entry, whose url/timestamp/
        // headers/tls would then be re-signed as this source's provenance.
        // Bind the entry to the row it must describe.
        if (
          !entryDescribesRow(
            { caseId: sourceEntry.caseId, rowId: sourceEntry.captureId },
            source,
            { entries, imports },
            caseDir
          )
        ) {
          return { status: 'rejected', reason: 'not_verified', detail: 'entry-mismatch' }
        }

        const duplicateId = randomUUID()
        // Flipped when withCaptureEntry commits: past that point the entry and
        // row are permanent, and the catch below must not delete files a
        // committed record points at.
        let committed = false
        try {
          const { artifacts } = await store.copyArtifacts(source.caseId, source.id, duplicateId)
          const mhtml = artifacts.mhtml
          // copyArtifacts hashes the destination file, so this compares what
          // landed against what the chain anchors — closing the window between
          // the verify above and the copy.
          if (!mhtml || mhtml.hash !== sourceEntry.contentHash) {
            store.deleteArtifacts(source.caseId, duplicateId)
            return { status: 'rejected', reason: 'copy_mismatch' }
          }
          // Sidecars get the same treatment as the MHTML: each copy is checked
          // against the hash the source's SIGNED entry recorded, and only those
          // recorded hashes are re-anchored. A source entry from before sidecar
          // anchoring (#118) records none — verify skipped its files, so
          // anchoring a freshly computed hash here would give possibly-tampered
          // bytes the first chain anchor they ever had. The files are still
          // copied (the duplicate stays usable); they stay exactly as
          // unanchored as the source's.
          if (sourceEntry.screenshotHash && artifacts.png?.hash !== sourceEntry.screenshotHash) {
            store.deleteArtifacts(source.caseId, duplicateId)
            return { status: 'rejected', reason: 'copy_mismatch' }
          }
          if (sourceEntry.textHash && artifacts.txt?.hash !== sourceEntry.textHash) {
            store.deleteArtifacts(source.caseId, duplicateId)
            return { status: 'rejected', reason: 'copy_mismatch' }
          }
          if (
            sourceEntry.transactionRecordHash &&
            artifacts['warc.gz']?.hash !== sourceEntry.transactionRecordHash
          ) {
            store.deleteArtifacts(source.caseId, duplicateId)
            return { status: 'rejected', reason: 'copy_mismatch' }
          }
          if (sourceEntry.pdfHash && artifacts.pdf?.hash !== sourceEntry.pdfHash) {
            store.deleteArtifacts(source.caseId, duplicateId)
            return { status: 'rejected', reason: 'copy_mismatch' }
          }

          const duplicatedAt = new Date().toISOString()
          // The duplicate's search text comes from ITS OWN copied .txt bytes,
          // never the source's `capture_texts` mirror: the mirror is editable
          // state that can drift from the artifact, and a source with indexed
          // text but no sidecar would make the copy searchable for bytes it
          // does not own. Searchable exactly as far as its own artifacts reach.
          const copiedText = artifacts.txt
            ? store.readArtifact(source.caseId, duplicateId, 'txt')?.toString('utf-8')
            : // Empty text has no .txt file, so the source's row is what says it was read (#2164).
              source.textRead && !sourceEntry.textHash
              ? ''
              : undefined
          // A copy is a new Exhibit and takes a number of its own, with no
          // await before the append below (see nextExhibitNumber).
          const exhibitNumber = nextExhibitNumber(source.caseId, store)
          const entry: CaptureEntryContext = {
            captureId: duplicateId,
            caseId: source.caseId,
            // `url` and `timestamp` describe the observation the bytes came
            // from, which is the source's — dating them to now would claim
            // the page was seen again. When the copy was made is
            // `duplicatedAt`; who made it is `operatorId`/`operatorName`.
            url: sourceEntry.url,
            timestamp: sourceEntry.timestamp,
            contentHash: mhtml.hash,
            screenshotHash: sourceEntry.screenshotHash,
            textHash: sourceEntry.textHash,
            headers: sourceEntry.headers,
            // Re-anchored from the source's SIGNED entry, never from its row
            // (R7, #797). A source captured before R7 anchored no status and
            // no final URL, so the copy's entry states none either — reading
            // the hand-editable mirror here would give the copy a chain
            // anchor its source never had.
            httpStatus: sourceEntry.httpStatus,
            finalUrl: sourceEntry.finalUrl,
            tls: sourceEntry.tls,
            method: 'duplicate',
            duplicateOfCaptureId: source.id,
            duplicatedAt,
            consentSuppression: sourceEntry.consentSuppression,
            exhibitNumber,
            // The Egress the source was sent through, re-anchored from its signed
            // entry like `tls` above (ADR-0032).
            egressKind: sourceEntry.egressKind,
            egressLabel: sourceEntry.egressLabel,
            userAgent: sourceEntry.userAgent,
            tlsSkipped: sourceEntry.tlsSkipped,
            // The capture engine's facts about the copied files (D11 of
            // docs/plans/2026-10-10-capture-engine-first-slice.md). No
            // `boundTls` or `boundTlsAbsent`: `CONTEXT.md` has Bound TLS
            // Details absent for `duplicate` Captures.
            inventory: sourceEntry.inventory,
            scrollToLoad: sourceEntry.scrollToLoad,
            transactionRecordHash: sourceEntry.transactionRecordHash,
            pdfHash: sourceEntry.pdfHash,
            // The Persona (ruling 4 of 2026-11-05) and the launched browser the source was
            // taken under (schema 7), re-anchored from its signed entry like `tls` above.
            personaId: sourceEntry.personaId,
            personaLabel: sourceEntry.personaLabel,
            browserProduct: sourceEntry.browserProduct,
            browserVersion: sourceEntry.browserVersion,
            browserFamily: sourceEntry.browserFamily,
            browserConnection: sourceEntry.browserConnection,
            // The rule that took a passive source, which the schema admits on a `duplicate`.
            passiveRule: sourceEntry.passiveRule,
            sizeBytes: mhtml.sizeBytes,
            operatorId: getInstallationId(),
            operatorName,
            toolVersion: resolveToolVersion()
          }
          const capture = await withCaptureEntry(caseDir, entry, (manifestResult) =>
            captureRepo.insertCapture(
              captureRowOf(
                { ...entry, ...manifestResult },
                {
                  caseId: source.caseId,
                  title: source.title,
                  textContent: copiedText,
                  textRead: source.textRead,
                  mhtmlPath: mhtml.rel,
                  screenshotPath: artifacts.png?.rel,
                  // The acquiring browser as the source's row has it: the copy observed nothing.
                  extensionVersion: source.extensionVersion,
                  browserVersion: source.browserVersion,
                  userAgent: source.userAgent
                }
              )
            )
          )

          committed = true

          // No separate hand-off to the timestamp worker: the duplicate's
          // content hash is the source's, so a token over that hash already
          // anchors these bytes and a second request would ask the TSA to date
          // the same observation twice. The mirror is resolved from the
          // manifest instead, which gives the copy whatever axis value the
          // shared hash has — 'rfc3161' when a token exists, 'pending' while
          // the source is still eligible and unstamped, which does put the copy
          // in the retry queue. Whichever row is stamped, the entry anchors
          // both.
          try {
            reconcileCaptureTrustedTime(capture, store)
          } catch (reconcileErr) {
            // Rebuildable mirror only — it self-heals on the next read
            // (computeVerification reconciles), so a failure here must not
            // fail a duplicate whose entry, row and files are committed.
            logger.error(
              'captureLifecycle',
              'captureLifecycle.duplicate_reconcile_failed',
              { captureId: ident(duplicateId) },
              reconcileErr
            )
          }
          // A copy is a new Exhibit with selector matches and search field records of its
          // own, so it takes the same post-capture work as ingest, over its own copied text.
          runPostCaptureWork(duplicateId, source.caseId, sourceEntry.url, copiedText)
          return { status: 'duplicated', capture: captureRepo.getCapture(duplicateId) ?? capture }
        } catch (err) {
          // Pre-commit only: the manifest seam has already rolled its own entry
          // back, and the copied files are namespaced by the new id, so the
          // source is untouched. Past the commit the entry and row are
          // permanent, and deleting the files would strand a committed capture
          // without its evidence.
          if (!committed) {
            try {
              store.deleteArtifacts(source.caseId, duplicateId)
            } catch (cleanupErr) {
              // The original failure is what the caller must see, so a failed
              // cleanup is logged rather than thrown over it — but it is logged:
              // the copies it left behind are unreferenced bytes in the case
              // directory, and silence is what makes them unattributable later.
              logger.error(
                'captureLifecycle',
                'captureLifecycle.duplicate_cleanup_failed',
                { captureId: ident(duplicateId) },
                cleanupErr
              )
            }
          }
          throw err
        }
      })
    },

    verify(captureId) {
      return verifyCapture(captureId, store)
    },

    async reprocessCase(caseId) {
      const captures = captureRepo.listCaptures(caseId)
      const failed: string[] = []
      for (const cap of captures) {
        await new Promise<void>((resolve) => setImmediate(resolve))
        // Swallow per-capture errors so one bad capture doesn't poison the batch.
        try {
          // Deleted since the list was read: there is nothing left to reprocess.
          if (!captureRepo.getCapture(cap.id)) continue
          // A Capture with no stored page has nothing to re-read: clear its stale rows
          // and report it. Otherwise runCaptureProcessing replaces the rows only when
          // extraction succeeds, so the old data stays if the page cannot be read.
          // With no page to decode, the search build runs in the main process and only
          // records that the page is gone, which takes the Capture's fields out of search.
          const hasSource =
            existsSync(store.artifactPaths(caseId, cap.id, 'mhtml').abs) ||
            existsSync(store.artifactPaths(caseId, cap.id, 'html').abs)
          if (!hasSource) {
            extractedDataRepo.deleteExtractedDataForCapture(cap.id)
            runFieldBuild(cap.id, cap.url)
            failed.push(cap.id)
          } else if (!(await runCaptureProcessing(cap.id, caseId, cap.url, { reprocess: true }))) {
            failed.push(cap.id)
          }
        } catch (err) {
          failed.push(cap.id)
          logger.error(
            'captureLifecycle',
            'captureLifecycle.reprocess_failed',
            { captureId: ident(cap.id) },
            err
          )
        }
      }
      if (!deps.extraction) {
        try {
          await rebuildCaseFields(caseId, store)
        } catch (err) {
          logger.error(
            'captureLifecycle',
            'searchFields.ensure_failed',
            { caseId: ident(caseId) },
            err
          )
        }
      }
      // A Capture deleted at any point while the batch ran is in neither count.
      const remaining = new Set(captureRepo.listCaptures(caseId).map(({ id }) => id))
      return {
        processed: captures.filter(({ id }) => remaining.has(id)).length,
        failed: failed.filter((id) => remaining.has(id))
      }
    }
  }
  return lifecycle
}
