import { randomUUID } from 'crypto'
import { freemem } from 'os'
import { Readable } from 'stream'
import { finished } from 'stream/promises'
import {
  MEMORY_GATE_RETRY_MS,
  MIN_FREE_MEMORY_BYTES,
  jobSite,
  queuePlaces
} from '@main/services/backgroundJobPool'
import { isDatabaseOpen } from '@main/services/db/core'
import * as backgroundJobRepo from '@main/services/db/backgroundJobRepo'
import type { JobEnd, RunningAttempt, SettledJobs } from '@main/services/db/backgroundJobRepo'
import * as captureRepo from '@main/services/db/captureRepo'
import * as personaRepo from '@main/services/db/personaRepo'
import { getExhibit } from '@main/services/db/exhibitRepo'
import {
  backgroundRefusalReason,
  entryDescribesRow,
  PersonaRowGoneError,
  verifyCapture,
  type AdmissionRefusal,
  type BackgroundJobIdentity,
  type CaptureLifecycle,
  type LinkSource
} from '@main/services/captureLifecycle'
import { defaultCaptureStore } from '@main/services/captureStore'
import type { CaptureEgress } from '@main/services/egress'
import { RefusedAddressError, refusedAddressClass } from '@main/services/localAddressPolicy'
import { authorChainOf, readCaseChains } from '@main/services/manifest'
import { OperatorNameRequiredError, trimmedOperatorName } from '@main/services/operatorName'
import { resolveToolVersion } from '@main/services/toolVersion'
import { logger } from '@main/services/logger'
import { ident, tag } from '@main/services/logSafe'
import type {
  BackgroundJobFailureKind,
  BackgroundJobStep,
  LogContext
} from '@main/services/logSafe'
import type { TransactionRecordOutcome } from '@main/services/transactionRecorder'
import { finishFields } from '../../packages/capture-finish/inventory'
import type { ImageSourcePinning, ScreenshotRecord } from '../../packages/capture-finish/inventory'
import type { PdfOutcome } from '../../packages/capture-finish/pdf'
import { ManifestEntrySchema } from '@shared/schemas'
import type { ScrollToLoadRecord } from '@shared/schemas'
import type { CaptureEvent, ConsentSuppression, HashVerification } from '@shared/types'
import type {
  BackgroundBatch,
  BackgroundJobPhase,
  BackgroundJobView,
  EnqueueResult,
  LinkedFrom,
  RecaptureCancelResult,
  RecaptureJobTarget,
  RecaptureEnqueuePayload,
  RecaptureListJobsQuery,
  RecaptureQueueStatus,
  RecaptureRetryTarget
} from '@shared/ipc'

// Re-exported for two test files, one type each: tests/main/services/recapture.test.ts imports
// `ScreenshotRecord` from here, and tests/main/services/backgroundRenderer.test.ts imports
// `PdfOutcome`.
export type { PdfOutcome, ScreenshotRecord }

export interface RenderedPage {
  // The live renderer hands over a Node ReadStream on its temp file, so the fd
  // is already open by the time this object exists and `cleanup()` only unlinks
  // the path. `destroy` is optional because the contract is only an async
  // iterable, but any path that abandons the stream has to call it (#766).
  mhtmlStream: AsyncIterable<Uint8Array> & { destroy?: () => void }
  screenshot: Buffer
  screenshotRecord: ScreenshotRecord
  // How the Scroll-to-load phase ended (D5).
  scrollToLoad: ScrollToLoadRecord
  // The images pinned to their displayed source before the save, and how many
  // of them had not loaded when it ran, parsed with the strict schema (D4).
  imageSourcePinning: ImageSourcePinning
  // Undefined when the page had no text to read, which is not a page whose text is empty (#2164).
  text: string | undefined
  title: string
  finalUrl: string
  httpStatus: number
  userAgent: string
  browserVersion: string
  // Set when consent/cookie-notice filter lists were active while rendering.
  consentSuppression?: ConsentSuppression
  // The Egress the render was sent through, when it was not Direct (ADR-0032).
  egress?: CaptureEgress
  // The Transaction Record and Bound TLS Details, or why the record is absent
  // (step 9 of docs/plans/2026-10-10-capture-engine-first-slice.md).
  transactionRecord: TransactionRecordOutcome
  // The PDF, printed last, or why it is absent (step 10).
  pdf: PdfOutcome
  // Releases renderer-owned resources (tmp file, window). Always called.
  cleanup: () => Promise<void>
}

export type RenderStep = Exclude<BackgroundJobStep, 'ingest'>

// `captureId` is the id the Capture is stored under, which the Transaction
// Record's `warcinfo` names; `toolVersion` is the Birdbrain version it names.
// `onStep` hears each step as the render starts it, and nothing after the render
// ends, so the last step it heard is the one a failed render reached. Aborting
// `signal` ends the render as its deadline does, with `RecaptureCancelled`, unless
// something else ended it first. `onEnd` hears, once, that the render will return
// no page; the render can take up to 2 s more to wind down before it rejects. `personaId` names
// the Persona whose session the render opens; without it the render opens a session of its own.
export type RenderPage = (
  url: string,
  opts: {
    timeoutMs: number
    captureId: string
    toolVersion: string
    onStep?: (step: RenderStep) => void
    signal?: AbortSignal
    onEnd?: () => void
    personaId?: string
  }
) => Promise<RenderedPage>

// The renderer's deadline and the queue's fallback both throw it, so a job's log
// line can tell a timeout from a render that threw.
export class RecaptureTimeout extends Error {
  constructor(ms: number) {
    super(`Timed out after ${ms / 1000} s`)
    this.name = 'RecaptureTimeout'
  }
}

// The renderer throws it when the consent blocker failed to enable on a Persona's session and the
// undo of that enable failed too. The queue then starts no further job under that Persona (#2404).
// A disable that throws as a render ends is logged, and does not throw this.
export class PersonaSessionUnusable extends Error {
  constructor(cause: unknown) {
    super(
      "The consent blocker failed on this Persona's session and could not be undone. Restart Birdbrain to capture with this Persona again.",
      { cause }
    )
    this.name = 'PersonaSessionUnusable'
  }
}

export const CANCELLED_JOB_ERROR = 'Cancelled'

// What the Operator reads when a Persona stops a job. The first and the warning are the accepted
// drawing's sentences (#1499, "Design input", frames 3 and 9); a Persona id that names no row has
// no label to give them.
const UNNAMED_PERSONA = 'This Persona'

export const personaDeletedAtEnqueue = (label = UNNAMED_PERSONA): string =>
  `${label} was deleted, so nothing was queued. Choose another Persona or none, then capture again.`

// An earlier attempt of the same job may have reached the site, so this one speaks for itself only.
// A deleted Persona keeps its row and label; an id with no row is one a restored database lacks.
export const personaDeletedBeforeStart = (label?: string): string =>
  label === undefined
    ? "This job's Persona is no longer in the database, so this attempt was stopped before it sent anything to the site."
    : `${label} was deleted, so this attempt was stopped before it sent anything to the site.`

// Requests had gone out by then, so this row does not say that nothing was sent. It is used only
// once the Persona is gone, and a restore that drops the Persona stops the job the same way.
export const personaDeletedDuringRender = (label: string): string =>
  `This job was stopped because ${label} was being deleted or was no longer in the database. Nothing was stored.`

export const personaSessionUnusable = (label: string): string =>
  `${label}'s session could not be reset after an earlier render, so this attempt was stopped before it sent anything to the site. Restart Birdbrain to capture with ${label} again.`

export const personaSignInWarning = (label: string): string =>
  `This may be a sign-in page. ${label}'s cookies may have expired or may not cover this site.`

export const LINK_PERSONA_ERROR = 'A link capture takes no Persona'

// The renderer throws it when the job's signal ends the render.
export class RecaptureCancelled extends Error {
  constructor() {
    super(CANCELLED_JOB_ERROR)
    this.name = 'RecaptureCancelled'
  }
}

// The phase each render step belongs to (docs/specs/2026-11-09-batch-capture-throughput-design.md,
// "Job state for #2124"). The ingest is the seventh, which the queue enters itself.
const PHASE_OF_STEP: Record<RenderStep, BackgroundJobPhase> = {
  setup: 'loading',
  load: 'loading',
  'network-idle': 'loading',
  scroll: 'scrolling',
  'post-scroll-idle': 'scrolling',
  settle: 'settling',
  images: 'settling',
  artifacts: 'artifacts',
  'transaction-record': 'transaction-record',
  pdf: 'pdf'
}

export interface RecaptureJob {
  // Set by `enqueue`, on every event the job emits: a new id per job, one Batch id per call.
  jobId: string
  batchId: string
  url: string
  caseId: string
  supersedesCaptureId?: string
  // Set by Capture link (ADR-0040). `runJob` checks the source before it renders.
  linkedFrom?: LinkedFrom
  // The Persona the job was queued with. `runJob` reads it once, before it renders.
  personaId?: string
  // The Persona's name as the job was built, for its events. Held here because a restore can
  // have the database closed when an event goes out. Absent when the id names no row.
  personaLabel?: string
}

// One Persona covers every job of an `enqueue` call, so a request names none.
export type RecaptureJobRequest = Omit<
  RecaptureJob,
  'jobId' | 'batchId' | 'personaId' | 'personaLabel'
>

export interface RecaptureDeps {
  renderPage: RenderPage
  captureLifecycle: CaptureLifecycle
  // The queue's own events: a job queued, started, cancelled, failed, or skipped for a reason
  // that is not admission's. Admission reports an excluded address, an archived Case and a
  // stored Capture through the lifecycle.
  emitEvent: (event: CaptureEvent) => void
  // Hears every change of a job's state, with the row as it now reads.
  emitJob?: (job: BackgroundJobView) => void
  timeoutMs?: number
  // How many jobs run at once, 1 unless given; `resolveBackgroundWorkers` gives the app's.
  concurrency?: number
  // Free memory in bytes, `os.freemem()` unless given.
  freeMemory?: () => number
}

export interface RecaptureService {
  // `personaId` is the Persona every job of the call renders under. A call that names no live
  // Persona queues nothing and rejects every address. Once the call has stored its jobs it answers
  // as accepted: a failure after that is logged, because a call that throws reads as one that
  // queued nothing, and a second call would queue every address again.
  enqueue: (jobs: RecaptureJobRequest[], options?: { personaId?: string }) => EnqueueResult
  // Capture link's route (ADR-0040): one job, whose URL is the link address.
  enqueueLink: (payload: RecaptureEnqueuePayload) => EnqueueResult
  status: () => RecaptureQueueStatus
  // The pass before the queue runs at startup. `finishRestore` runs it after a restore too.
  recoverStoredJobs: () => void
  // Read before a restore closes the database: the jobs this session has queued or is running.
  // None when no database is open, as after a restore that left the file unreadable. It also notes
  // which jobs are held, which is how `listBatches` tells the ones the restore brings back.
  beginRestore: () => BackgroundJobView[]
  // After a restore re-opens the database: the startup pass, which first writes back the rows of
  // the jobs this process is still running, so each one's end is recorded, and a `failed` event
  // for each job read by `beginRestore` that the restored copy does not hold.
  finishRestore: (before: BackgroundJobView[]) => void
  // Starts the queue loop again. The restore handlers call it after a restore that failed and
  // left the session's own database open: the close may have stopped the loop with jobs queued.
  restartQueue: () => void
  // A read of one Batch gives each queued job its place; a read of a Case gives none.
  listJobs: (query: RecaptureListJobsQuery) => BackgroundJobView[]
  // Every Batch that has rows, across Cases, oldest first.
  listBatches: () => BackgroundBatch[]
  // Sets the Batch's `held` jobs `queued`, behind the jobs already queued at the resume. Refused,
  // with the reason enqueue gives, while no operator name is set; the jobs stay held.
  resume: (batchId: string) => { resumed: number; reason?: string }
  dismiss: (target: RecaptureJobTarget) => { dismissed: number }
  // Ends the target's queued and held jobs `cancelled`, and aborts each of its running jobs unless
  // that job is past the cut-off: its render has returned its page, and the job ends as the ingest
  // does, or something else has already ended its render. `refused` counts such jobs.
  cancel: (target: RecaptureJobTarget) => RecaptureCancelResult
  // Queues the target's failed and cancelled jobs again, or a Batch's failed ones alone, behind the
  // jobs already queued. Refused, with the reason enqueue gives, while no operator name is set; the
  // rows stay as they ended.
  retry: (target: RecaptureRetryTarget) => { retried: number; reason?: string }
  // Runs `clear`, which deletes the Persona or, after a restore that dropped its row, does
  // nothing, once nothing of the queue uses its session: no job under it starts from the call
  // until `clear` settles, each of its running jobs is stopped as cancel stops one, and every one
  // of its renders has ended. A job past cancel's cut-off ends as its ingest decides first. The
  // end of a job stopped here is recorded once `clear` has settled, and before this does: for a
  // Persona that is gone when `clear` fulfilled, and as an ordinary cancel when it failed.
  withPersonaStopped: <T>(personaId: string, clear: () => Promise<T>) => Promise<T>
  // resolves when the queue drains — used by tests only
  idle: () => Promise<void>
}

const DEFAULT_TIMEOUT_MS = 120_000

// A `stored` row repeats its Capture's address outside the Manifest, so it goes after a week. A
// row that ended without a Capture stays until the Operator dismisses it or deletes its Case.
export const STORED_JOB_RETENTION_MS = 7 * 24 * 60 * 60 * 1000

export const INTERRUPTED_JOB_ERROR = 'Birdbrain closed while this job was running'

export const RESTORE_REMOVED_JOB_ERROR = 'A database restore removed this job'
export const RESTORE_REMOVED_CAPTURE_ERROR = "A database restore removed this job's Capture"

export const QUEUE_STOPPED_JOB_ERROR = 'The background queue stopped while this job was running'

// How a job ended, as its row records it. `logStored` writes a stored job's log line.
type JobOutcome = Omit<JobEnd, 'finishedAt'> & { logStored?: () => void }

// A job a worker slot is running, which cancel reads. `ended` is set once its render will return
// no page, and `ingesting` once the job holds the page: the queue sets it, and the phase
// `ingesting`, as soon as the render's promise resolves, before anything else of the job runs.
interface ActiveJob {
  job: RecaptureJob
  // The row as the claim read it, which a restore writes back.
  claimed: BackgroundJobView
  captureId: string
  // The Persona as the job read it when it started, which its Capture is stamped with.
  persona?: { id: string; label: string }
  // Set when a delete of the job's Persona, or a restore that dropped its row, stopped the job.
  // Resolves to whether the Persona is gone, which a delete that fails leaves false.
  personaGone?: Promise<boolean>
  // Settles when `runJob` has returned or thrown, and never rejects. A stopped job's row is
  // written later, once `personaGone` has settled.
  renderEnded?: Promise<void>
  // Settles when the job has ended and its row is written.
  worker?: Promise<void>
  controller: AbortController
  ended: boolean
  ingesting: boolean
  phase?: BackgroundJobPhase
  phaseWriteFailed: boolean
}

const targets = (target: RecaptureJobTarget, { jobId, batchId }: RecaptureJob): boolean =>
  'jobId' in target ? target.jobId === jobId : target.batchId === batchId

// Every caller has just used the database, so it is open for the Persona's name too.
function jobOf({
  jobId,
  batchId,
  url,
  caseId,
  supersedesCaptureId,
  linkedFrom,
  personaId
}: BackgroundJobView): RecaptureJob {
  const personaLabel = personaId === undefined ? undefined : personaRepo.getPersonaLabel(personaId)
  return { jobId, batchId, url, caseId, supersedesCaptureId, linkedFrom, personaId, personaLabel }
}

const LOGIN_TITLE_RE = /\b(log ?in|sign ?in|sign ?up|authenticate|two-factor|verification)\b/i
const LOGIN_PATH_RE = /(^|\/)(login|signin|sign-in|auth|sso|accounts?\/(login|signin))([/?#]|$)/i

// A site often redirects between its bare host and its www form, which says nothing about
// being signed in.
const hostWithoutWww = (url: URL): string => url.hostname.replace(/^www\./, '')

// Heuristic only — a clean-session recapture of a gated page usually lands on a
// login wall. The capture is still stored (what the clean session saw is still
// evidence); this only drives a warning on the completion event.
export function looksLikeLoginWall(input: {
  requestedUrl: string
  finalUrl: string
  title: string
}): boolean {
  if (LOGIN_TITLE_RE.test(input.title)) return true
  try {
    const requested = new URL(input.requestedUrl)
    const final = new URL(input.finalUrl)
    if (hostWithoutWww(requested) !== hostWithoutWww(final)) return true
    if (LOGIN_PATH_RE.test(final.pathname)) return true
  } catch {
    // Unparseable URL — no opinion.
  }
  return false
}

// A redirect is a change of destination, not a change of spelling (R7, #797).
// `job.url` is the operator's raw input — AddUrlsBox trims whitespace and
// nothing else — while `rendered.finalUrl` is `wc.getURL()`, Chromium's
// canonical form: it lowercases the host, supplies the empty path, drops a
// default port and percent-encodes non-ASCII. Comparing the two as strings
// reports a redirect for `https://example.com` -> `https://example.com/`, and
// the entry then carries a signed claim that the capture was taken somewhere
// other than where it was aimed. Canonicalizing both sides first means only a
// real change of destination is anchored. An unparseable side falls back to its
// own text, so the comparison still happens and never throws.
export function redirectedFinalUrl(requestedUrl: string, finalUrl: string): string | undefined {
  return canonicalizeUrl(finalUrl) === canonicalizeUrl(requestedUrl) ? undefined : finalUrl
}

function canonicalizeUrl(raw: string): string {
  try {
    return new URL(raw).href
  } catch {
    return raw
  }
}

const SHA256_HEX = /^[0-9a-f]{64}$/

// The words getProvenanceColor.ts shows for each status.
const LINK_SOURCE_STATUS: Record<Exclude<HashVerification['status'], 'verified'>, string> = {
  tampered: 'Changed since capture',
  'chain-broken': 'Chain broken',
  missing: 'Missing',
  legacy: 'Legacy HTML',
  'verifier-too-old': 'Verifier too old'
}

// `verified` arrives here only when the bytes match the row and not the entry read before them.
export const linkSourceRefusal = (status: HashVerification['status']): string =>
  status === 'verified'
    ? 'Link source does not match its Manifest Entry'
    : `Link source does not verify (${LINK_SOURCE_STATUS[status]})`

// The link provenance a Capture link job signs (ADR-0040), or why the job is refused. The
// row only finds the source: Settings -> Database can edit it, so the Content Hash comes
// from the source's `capture` entry on the chain that verified, bound to this row as the
// Duplicate path binds its source, and the source's bytes must still hash to it. The
// manifest writer runs no schema check, so a hash the strict schema would refuse in
// `linkedFromContentHash` is refused here instead.
async function readLinkSource(
  job: RecaptureJob,
  { captureId, linkHref }: LinkedFrom
): Promise<{ source: LinkSource } | { refused: string }> {
  if (job.url !== linkHref) return { refused: 'Link address differs from the queued address' }
  const source = captureRepo.getCapture(captureId)
  if (!source) return { refused: 'Link source not found' }
  if (source.caseId !== job.caseId) return { refused: 'Link source is in another case' }
  const { manifestIndex } = source
  if (manifestIndex === undefined) return { refused: 'Link source has no manifest entry' }
  const caseDir = defaultCaptureStore.caseDir(source.caseId)
  const { chain, entries, imports } = authorChainOf(readCaseChains(caseDir), {
    authorInstallationId: getExhibit(captureId)?.authorInstallationId ?? null,
    manifestIndex,
    contentHash: source.hash
  })
  const parsed = ManifestEntrySchema.safeParse(entries.find(({ index }) => index === manifestIndex))
  if (
    !chain.valid ||
    !parsed.success ||
    parsed.data.type !== 'capture' ||
    !entryDescribesRow(
      { caseId: parsed.data.caseId, rowId: parsed.data.captureId },
      source,
      { entries, imports },
      caseDir
    )
  ) {
    return { refused: 'Link source has no verified manifest entry' }
  }
  const { contentHash } = parsed.data
  if (!SHA256_HEX.test(contentHash)) {
    return { refused: 'Link source Content Hash is not lower-case SHA-256 hex' }
  }
  const { status, computedHash } = await verifyCapture(captureId, defaultCaptureStore, {
    record: false
  })
  if (status !== 'verified' || computedHash !== contentHash) {
    return { refused: linkSourceRefusal(status) }
  }
  // The entry names the source by the id its own entry signs (maintainer ruling, 2026-10-26).
  const signed = { linkedFromCaptureId: parsed.data.captureId, linkedFromContentHash: contentHash }
  return { source: { signed: { ...signed, linkHref }, rowId: captureId } }
}

function validateUrl(raw: string): string | null {
  try {
    const u = new URL(raw)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'Only http/https URLs supported'
    const refused = refusedAddressClass(raw)
    return refused ? `Points at ${refused}` : null
  } catch {
    return 'Invalid URL'
  }
}

export function createRecaptureService(deps: RecaptureDeps): RecaptureService {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const concurrency = deps.concurrency ?? 1
  const freeMemory = deps.freeMemory ?? freemem
  // The running jobs by job id, in the order they started, and the promise of each.
  const runs = new Map<string, ActiveJob>()
  const workers = new Set<Promise<void>>()
  // The renders that have not settled, by Persona. A job the queue's own deadline ended leaves
  // its render winding down for up to 2 s, on a session the next job under that Persona would
  // open.
  const openRenders = new Map<string, Set<Promise<void>>>()
  // The Personas a delete is clearing or a restore is stopping, whose queued jobs wait for it.
  const stopping = new Map<string, number>()
  // The Personas whose session a render could not reset. Kept until the app closes.
  const unusableSessions = new Set<string>()
  // The jobs held just before the last restore. A restore that starts with no database open keeps
  // the ones read before the restore that lost it.
  let heldBeforeRestore = new Set<string>()
  // The held jobs a restore in this process brought back: `held` after it, and not just before it.
  // Every other held job has waited since the app last closed.
  let heldByRestore = new Set<string>()
  let memoryRetry: NodeJS.Timeout | undefined
  let memoryHeld = false

  // Every event names its job and Batch, so the renderer can tell two jobs for one address apart.
  // A Capture link job also names its source, because the exclusion skip names the final address
  // rather than `job.url` (ADR-0040), and a job with a Persona names it (#2434).
  function emitJobEvent(
    { jobId, batchId, linkedFrom, personaLabel }: RecaptureJob,
    event: CaptureEvent
  ): void {
    deps.emitEvent({
      ...event,
      jobId,
      batchId,
      ...(linkedFrom ? { linkedFrom } : {}),
      ...(personaLabel !== undefined ? { personaLabel } : {})
    })
  }

  // A view the window cannot take is logged and dropped: the job's row and render go on, and a
  // throw here would otherwise reach the IPC call that queued the job, or end its worker slot.
  function emitJob(view: BackgroundJobView): void {
    try {
      deps.emitJob?.(view)
    } catch (err) {
      logger.warn(
        'backgroundRenderer',
        'backgroundRenderer.job_view_failed',
        { caseId: ident(view.caseId) },
        err
      )
    }
  }

  // A step of `enqueue` that follows the store. The jobs exist by then, so a failure is logged and
  // the next step still runs.
  function afterStore(
    code: 'backgroundRenderer.job_view_failed' | 'backgroundRenderer.job_queue_failed',
    step: () => void
  ): void {
    try {
      step()
    } catch (err) {
      logger.error('backgroundRenderer', code, undefined, err)
    }
  }

  // The phase is progress, not the job's end, so a row the database cannot take, as while a
  // restore has it closed, does not end the render; `finishJob` records the end. The first such
  // failure of a job is logged.
  function enterPhase(run: ActiveJob, phase: BackgroundJobPhase): void {
    if (run.phase === phase) return
    run.phase = phase
    let view: BackgroundJobView | undefined
    try {
      view = backgroundJobRepo.setJobPhase(run.job.jobId, phase)
    } catch (err) {
      if (!run.phaseWriteFailed) {
        run.phaseWriteFailed = true
        logger.warn(
          'backgroundRenderer',
          'backgroundRenderer.job_phase_failed',
          { captureId: ident(run.captureId), caseId: ident(run.job.caseId) },
          err
        )
      }
      return
    }
    if (view) emitJob(view)
  }

  // A cancelled job ends with a `skipped` event, which replaces its row in the activity feed.
  function emitCancelled(job: RecaptureJob, skipReason = CANCELLED_JOB_ERROR): void {
    emitJobEvent(job, {
      type: 'skipped',
      source: 'recapture',
      url: job.url,
      timestamp: new Date().toISOString(),
      skipReason
    })
  }

  // Holds the Persona's session until the render settles, then looks for work if the render's
  // job had already ended: a job waiting for this Persona has nothing else to start it.
  function holdSession(personaId: string, jobId: string, rendering: Promise<unknown>): void {
    const open = openRenders.get(personaId) ?? new Set<Promise<void>>()
    openRenders.set(personaId, open)
    const settled: Promise<void> = rendering
      .then(
        () => {},
        () => {}
      )
      .then(() => {
        open.delete(settled)
        if (open.size === 0) openRenders.delete(personaId)
        if (!runs.has(jobId)) drain()
      })
    open.add(settled)
  }

  function recover(running?: RunningAttempt[]): void {
    const now = Date.now()
    const restored = backgroundJobRepo.recoverJobsAtStartup({
      now: new Date(now).toISOString(),
      storedBefore: new Date(now - STORED_JOB_RETENTION_MS).toISOString(),
      interruptedError: INTERRUPTED_JOB_ERROR,
      running
    })
    for (const job of restored.running) emitJob(job)
    reportSettled(restored)
    for (const job of restored.held) emitJob(job)
  }

  function reportSettled({ stored, interrupted }: SettledJobs): void {
    // Stored, not interrupted: the Capture landed before the job's row was ended, and a second
    // run of the job would take a second observation of the page.
    for (const job of stored) {
      logger.info('backgroundRenderer', 'backgroundRenderer.job_stored', {
        ...(job.captureId ? { captureId: ident(job.captureId) } : {}),
        caseId: ident(job.caseId)
      })
      emitJob(job)
    }
    for (const { job, captureId } of interrupted) {
      logger.warn('backgroundRenderer', 'backgroundRenderer.job_failed', {
        ...(captureId ? { captureId: ident(captureId) } : {}),
        caseId: ident(job.caseId),
        failureKind: tag('interrupted', 'backgroundJobFailureKind')
      })
      emitJob(job)
    }
  }

  // A throw between a job's claim and the write of its end stops that job's slot and leaves the
  // row `running` with no job behind it. Such rows are settled when the slot stops and again each
  // time a slot looks for work, so a database that refused the first write gets a second.
  // `exceptJobIds` names the jobs the slots are running, whose rows stay as they are.
  function settleOrphans(): void {
    reportSettled(
      backgroundJobRepo.settleRunningJobs({
        now: new Date().toISOString(),
        interruptedError: QUEUE_STOPPED_JOB_ERROR,
        exceptJobIds: [...runs.keys()]
      })
    )
  }

  // `captureId` is the id the attempt's row names, and `timestamp` the Capture's, both taken as
  // the row is claimed.
  async function runJob(
    run: ActiveJob,
    { captureId, timestamp }: { captureId: string; timestamp: string }
  ): Promise<JobOutcome> {
    const { job } = run
    const { signal } = run.controller
    const emitEvent = (event: CaptureEvent): void => emitJobEvent(job, event)
    emitEvent({
      type: 'received',
      source: 'recapture',
      url: job.url,
      timestamp,
      supersedesCaptureId: job.supersedesCaptureId
    })

    let rendered: RenderedPage | undefined
    const started = Date.now()
    const toolVersion = resolveToolVersion()
    // The job's log lines name it by the id its render's lines carry, and its Case, never by its
    // address (logSafe.ts), and say how long it ran, as its terminal event does.
    const jobContext = (): LogContext => ({
      captureId: ident(captureId),
      caseId: ident(job.caseId),
      ms: Date.now() - started
    })
    const logSkipped = (failureKind: BackgroundJobFailureKind): void => {
      logger.info('backgroundRenderer', 'backgroundRenderer.job_skipped', {
        ...jobContext(),
        failureKind: tag(failureKind, 'backgroundJobFailureKind')
      })
    }
    // Where a throw would leave the job: the step it reached, and the failure kind it is logged
    // under unless it ran out of time. Everything after the render returns counts as the ingest.
    let step: BackgroundJobStep | undefined
    let stage: 'link-source-error' | 'render' | 'ingest' = 'render'
    // The slot words the end and tells the feed: a delete that stopped the job may still fail.
    const endCancelled = (): JobOutcome => {
      logger.info('backgroundRenderer', 'backgroundRenderer.job_cancelled', {
        ...jobContext(),
        ...(step ? { step: tag(step, 'backgroundJobStep') } : {})
      })
      return { state: 'cancelled' }
    }
    // The job's Persona stops it before this attempt sends anything. It never renders on another
    // session.
    const endWithoutPersona = (
      failureKind: 'persona-gone' | 'persona-session',
      error: string
    ): JobOutcome => {
      emitEvent({
        type: 'skipped',
        source: 'recapture',
        url: job.url,
        timestamp: new Date().toISOString(),
        skipReason: error,
        ...(failureKind === 'persona-gone' ? { personaGone: true } : {})
      })
      logSkipped(failureKind)
      return { state: 'skipped', failureKind, error }
    }
    // The job as admission names it on the feed.
    const feedJob: BackgroundJobIdentity = {
      jobId: job.jobId,
      batchId: job.batchId,
      url: job.url,
      ...(job.linkedFrom ? { linkedFrom: job.linkedFrom } : {}),
      ...(job.personaLabel !== undefined ? { personaLabel: job.personaLabel } : {})
    }
    // Admission refused the job, for an excluded address or for its Case. It has told the
    // feed, and the job's row and the log say why. A job whose Case is gone is not refused:
    // admission leaves it to fail at its ingest.
    const endRefused = (refusal: AdmissionRefusal): JobOutcome => {
      const failureKind = refusal.kind === 'excluded' ? 'excluded' : 'case'
      logSkipped(failureKind)
      return { state: 'skipped', failureKind, error: backgroundRefusalReason(refusal) }
    }
    try {
      // The Case and the list can change while a job waits, held across a restart included,
      // so admission's answer at `enqueue` (#400) is asked for again before anything is sent.
      const unadmitted = deps.captureLifecycle.screenBackground(job.caseId, job.url, feedJob)
      if (unadmitted) return endRefused(unadmitted)

      // The one read of the Persona (ADR-0030): its id names the session the render opens, and
      // the label it has now is the one the Capture is stamped with. A deleted Persona's row
      // still gives its label; an id with no row, as after a restore, gives none.
      if (job.personaId !== undefined) {
        const live = personaRepo.getPersona(job.personaId)
        if (!live) {
          return endWithoutPersona(
            'persona-gone',
            personaDeletedBeforeStart(personaRepo.getPersonaLabel(job.personaId))
          )
        }
        if (unusableSessions.has(live.id)) {
          return endWithoutPersona('persona-session', personaSessionUnusable(live.label))
        }
        run.persona = { id: live.id, label: live.label }
      }
      const { persona } = run

      let linkSource: LinkSource | undefined
      if (job.linkedFrom) {
        stage = 'link-source-error'
        const read = await readLinkSource(job, job.linkedFrom)
        // Cancelled while the link source was checked: nothing has been sent.
        if (signal.aborted) return endCancelled()
        if ('refused' in read) {
          emitEvent({
            type: 'skipped',
            source: 'recapture',
            url: job.url,
            timestamp: new Date().toISOString(),
            skipReason: read.refused
          })
          logSkipped('link-source')
          return { state: 'skipped', failureKind: 'link-source', error: read.refused }
        }
        linkSource = read.source
        stage = 'render'
      }

      // The renderer honors timeoutMs itself; race defensively so a hung
      // implementation can never hold a worker slot.
      let fallbackTimer: NodeJS.Timeout | undefined
      const fallbackTimeout = new Promise<never>((_, reject) => {
        fallbackTimer = setTimeout(() => {
          run.ended = true
          reject(new RecaptureTimeout(timeoutMs))
        }, timeoutMs)
      })

      try {
        const rendering = deps.renderPage(job.url, {
          timeoutMs,
          captureId,
          toolVersion,
          signal,
          onStep: (reached) => {
            step = reached
            enterPhase(run, PHASE_OF_STEP[reached])
          },
          onEnd: () => {
            run.ended = true
          },
          ...(persona ? { personaId: persona.id } : {})
        })
        if (persona) holdSession(persona.id, job.jobId, rendering)
        rendered = await Promise.race([rendering, fallbackTimeout])
      } finally {
        clearTimeout(fallbackTimer)
      }
      // A render that went on to return its page after a cancel stores nothing.
      if (signal.aborted) {
        rendered.mhtmlStream.destroy?.()
        return endCancelled()
      }
      // From here cancel is refused: the job ends as the ingest decides, and the manifest seam
      // inside it is never interrupted.
      run.ingesting = true
      stage = 'ingest'
      step = 'ingest'
      enterPhase(run, 'ingesting')

      // `enqueue` refused a link that points at a local address; a redirect the renderer
      // did not see as a hop still lands here (#1726). Nothing reaches the database or the
      // manifest. The event names `job.url` so it replaces the job's in-flight entry.
      const refused = refusedAddressClass(rendered.finalUrl)
      if (refused) {
        rendered.mhtmlStream.destroy?.()
        const skipReason = `Redirects to ${refused}`
        emitEvent({
          type: 'skipped',
          source: 'recapture',
          url: job.url,
          timestamp: new Date().toISOString(),
          skipReason
        })
        logSkipped('refused-address')
        return { state: 'skipped', failureKind: 'refused-address', error: skipReason }
      }

      const loginWall = looksLikeLoginWall({
        requestedUrl: job.url,
        finalUrl: rendered.finalUrl,
        title: rendered.title
      })
      // A Persona's session is neither clean nor known to be signed out, so its warning says
      // what was sent (#1499, accepted wording).
      const warning = !loginWall
        ? undefined
        : persona
          ? personaSignInWarning(persona.label)
          : 'This may be a sign-in page. The job used no Persona, so it ran signed out.'

      // Admission's last word (#400). `enqueue` could only judge the URL the operator asked
      // for; what gets persisted is `rendered.finalUrl`, so a recapture that redirects into an
      // excluded URL is refused here, after the render and before the ingest, and nothing
      // reaches the database or the manifest. An admitted page is ingested, broadcast and
      // reported as stored by the lifecycle.
      const ingestStartedAt = Date.now()
      const admitted = await deps.captureLifecycle.admit({
        route: 'background',
        job: feedJob,
        startedAt: started,
        warning,
        page: {
          captureId,
          caseId: job.caseId,
          url: rendered.finalUrl,
          title: rendered.title || job.url,
          timestamp,
          stream: rendered.mhtmlStream as unknown as ReadableStream<Uint8Array>,
          textContent: rendered.text,
          headers: {},
          browserVersion: rendered.browserVersion,
          userAgent: rendered.userAgent,
          httpStatus: rendered.httpStatus,
          // The renderer is the one acquiring path that knows both URLs, so it is
          // the one that can state a redirect (R7, #797). The capture is stored
          // under the URL the bytes came from — `url` above — which on its own
          // cannot tell a reader whether that is where the operator aimed. When
          // the two differ as destinations, the entry says so; when they agree,
          // nothing is written, because there is no redirect to record.
          finalUrl: redirectedFinalUrl(job.url, rendered.finalUrl),
          toolVersion,
          screenshot: rendered.screenshot,
          supersedesCaptureId: job.supersedesCaptureId,
          consentSuppression: rendered.consentSuppression,
          egress: rendered.egress,
          linkSource,
          ...(persona ? { persona } : {}),
          scrollToLoad: rendered.scrollToLoad,
          ...finishFields({
            mhtml: rendered.imageSourcePinning,
            screenshot: rendered.screenshotRecord,
            transactionRecord: rendered.transactionRecord,
            pdf: rendered.pdf
          })
        }
      })
      if (!admitted.ok) {
        // The ingest threw, the operator gate's refusal included: the job fails as any other
        // failure of its run does, below.
        if (admitted.refusal.kind === 'failed') throw admitted.refusal.error
        // Nothing consumes the rendered stream on this path, and the unlink in
        // `cleanup()` removes only the directory entry — the open fd would keep
        // the deleted temp file's blocks pinned for the life of the main
        // process. Batch recapture fans out one job per capture, so that is one
        // fd and one multi-megabyte file per blocked job (#766).
        rendered.mhtmlStream.destroy?.()
        return endRefused(admitted.refusal)
      }
      const ingestMs = Date.now() - ingestStartedAt

      // Said only once the Capture is stored, so a job that then fails or is skipped
      // never reports a stored Capture.
      if (!rendered.transactionRecord.present) {
        const { error, timeLeftMs } = rendered.transactionRecord
        logger.error(
          'backgroundRenderer',
          'backgroundRenderer.transaction_record_failed',
          { captureId: ident(captureId), ...(timeLeftMs === undefined ? {} : { timeLeftMs }) },
          error
        )
      }
      if (!rendered.pdf.present) {
        logger.error(
          'backgroundRenderer',
          'backgroundRenderer.pdf_failed',
          undefined,
          rendered.pdf.error
        )
      }

      // The queue loop logs the stored line once the row is written, outside this `try`, so a
      // log call that throws cannot change how a stored job ends.
      const stored = { ...jobContext(), ingestMs }
      return {
        state: 'stored',
        warning,
        logStored: () => {
          logger.info('backgroundRenderer', 'backgroundRenderer.job_stored', stored)
        }
      }
    } catch (err) {
      // A cancel that `cancel` accepted ends the job cancelled whatever its wind-down threw: it
      // aborts only before the ingest, so nothing was stored. Once the deadline or a refused hop
      // has ended the render, `cancel` refuses the job and the render keeps that error.
      if (err instanceof RecaptureCancelled || signal.aborted) return endCancelled()
      // Past the cut-off when a restore dropped the Persona's row, so its ingest refused instead.
      if (err instanceof PersonaRowGoneError) {
        run.personaGone = Promise.resolve(true)
        return endCancelled()
      }
      // The session may still hold consent filters, so a later Capture on it could record a
      // Consent Suppression state the session did not have. This job fails as its render did.
      if (err instanceof PersonaSessionUnusable && run.persona) {
        unusableSessions.add(run.persona.id)
      }
      if (err instanceof RefusedAddressError) {
        emitEvent({
          type: 'skipped',
          source: 'recapture',
          url: job.url,
          timestamp: new Date().toISOString(),
          skipReason: err.message
        })
        logSkipped('refused-address')
        return { state: 'skipped', failureKind: 'refused-address', error: err.message }
      }
      const error = err instanceof Error ? err.message : String(err)
      emitEvent({
        type: 'failed',
        source: 'recapture',
        url: job.url,
        timestamp: new Date().toISOString(),
        durationMs: Date.now() - started,
        error
      })
      const failureKind = err instanceof RecaptureTimeout ? 'timeout' : stage
      logger.warn(
        'backgroundRenderer',
        'backgroundRenderer.job_failed',
        {
          ...jobContext(),
          failureKind: tag(failureKind, 'backgroundJobFailureKind'),
          ...(step ? { step: tag(step, 'backgroundJobStep') } : {})
        },
        err
      )
      return { state: 'failed', failureKind, error }
    } finally {
      // Ingest can reject before it starts reading, leaving the renderer's file open.
      const stream = rendered?.mhtmlStream
      const closed =
        stream instanceof Readable
          ? finished(stream, { cleanup: true }).catch((err: unknown) => {
              if (
                err instanceof Error &&
                'code' in err &&
                err.code === 'ERR_STREAM_PREMATURE_CLOSE'
              ) {
                return
              }
              logger.error(
                'backgroundRenderer',
                'backgroundRenderer.cleanup_failed',
                undefined,
                err
              )
            })
          : undefined
      stream?.destroy?.()
      await closed
      await rendered?.cleanup().catch((err) => {
        logger.error('backgroundRenderer', 'backgroundRenderer.cleanup_failed', undefined, err)
      })
    }
  }

  // Up to `concurrency` jobs at once, each slot claiming its next row as its last job ends. A slot
  // claims only a job whose site has none running, read from this process's runs rather than the
  // rows, which a restore can replace while a render goes on. Nor does it claim a job whose Persona
  // has a job running or a render not yet settled, because the two would share one session's
  // consent blocking and request listeners, or one being cleared. A job does not start beside another
  // while free memory is under the floor; the slot looks again after `MEMORY_GATE_RETRY_MS`, and
  // when a running job ends. Any throw between a claim and the write of the job's end stops that
  // slot, as does one while a slot settles and reports rows before it looks for work: a database
  // it cannot read or write (a restore closes it), or an event or log call that throws. The next
  // enqueue, resume, retry or `restartQueue`, or another job's end, starts it again.
  function drain(): void {
    clearTimeout(memoryRetry)
    memoryRetry = undefined
    try {
      settleOrphans()
    } catch (err) {
      logger.error('backgroundRenderer', 'backgroundRenderer.job_queue_failed', undefined, err)
      return
    }
    while (runs.size < concurrency) {
      const busy = new Set([...runs.values()].map(({ job }) => jobSite(job.url)))
      const busyPersonas = new Set([
        ...[...runs.values()].flatMap(({ job }) => job.personaId ?? []),
        ...openRenders.keys(),
        ...stopping.keys()
      ])
      const runnable = (url: string, personaId: string | null): boolean =>
        !busy.has(jobSite(url)) && (personaId === null || !busyPersonas.has(personaId))
      const attempt = { captureId: randomUUID(), timestamp: new Date().toISOString() }
      let claimed: BackgroundJobView | undefined
      try {
        // The first job always starts, as a single worker's would.
        if (runs.size > 0 && backgroundJobRepo.hasRunnableQueued(runnable)) {
          const free = freeMemory()
          if (free < MIN_FREE_MEMORY_BYTES) {
            if (!memoryHeld) {
              memoryHeld = true
              logger.info('backgroundRenderer', 'backgroundRenderer.job_memory_held', {
                bytes: free,
                count: runs.size
              })
            }
            memoryRetry = setTimeout(drain, MEMORY_GATE_RETRY_MS)
            return
          }
        }
        memoryHeld = false
        claimed = backgroundJobRepo.claimNextQueued(
          { startedAt: attempt.timestamp, captureId: attempt.captureId },
          runnable
        )
      } catch (err) {
        logger.error('backgroundRenderer', 'backgroundRenderer.job_queue_failed', undefined, err)
        return
      }
      if (!claimed) return
      start(claimed, attempt)
    }
  }

  function start(
    claimed: BackgroundJobView,
    attempt: { captureId: string; timestamp: string }
  ): void {
    emitJob(claimed)
    const run: ActiveJob = {
      // Nothing awaits between this read of the Persona's name and the one in `runJob`, so the
      // job's events carry the name its Capture is stamped with.
      job: jobOf(claimed),
      claimed,
      captureId: attempt.captureId,
      controller: new AbortController(),
      ended: false,
      ingesting: false,
      phaseWriteFailed: false
    }
    runs.set(claimed.jobId, run)
    const worker: Promise<void> = (async () => {
      try {
        const running = runJob(run, attempt)
        run.renderEnded = running.then(
          () => {},
          () => {}
        )
        let outcome = await running
        if (outcome.state === 'cancelled') {
          const personaGone = await run.personaGone
          const error =
            personaGone && run.persona
              ? personaDeletedDuringRender(run.persona.label)
              : CANCELLED_JOB_ERROR
          emitCancelled(run.job, error)
          outcome = { ...outcome, error }
        }
        // A restore can replace the database after the ingest committed and before the job's
        // cleanup returns. The copy then holds no such Capture, and nothing corrects a `stored` row.
        if (
          outcome.state === 'stored' &&
          captureRepo.getCapture(attempt.captureId)?.caseId !== claimed.caseId
        ) {
          logger.warn('backgroundRenderer', 'backgroundRenderer.job_failed', {
            captureId: ident(attempt.captureId),
            caseId: ident(claimed.caseId),
            failureKind: tag('interrupted', 'backgroundJobFailureKind')
          })
          outcome = {
            state: 'failed',
            failureKind: 'interrupted',
            error: RESTORE_REMOVED_CAPTURE_ERROR
          }
        }
        const { logStored, ...end } = outcome
        const ended = backgroundJobRepo.finishJob(claimed.jobId, {
          ...end,
          finishedAt: new Date().toISOString()
        })
        if (ended) emitJob(ended)
        logStored?.()
      } finally {
        runs.delete(claimed.jobId)
      }
      drain()
    })()
      .catch((err: unknown) => {
        logger.error('backgroundRenderer', 'backgroundRenderer.job_queue_failed', undefined, err)
        try {
          settleOrphans()
        } catch {
          // The database refused this write as well, or the report of it threw. The stop is
          // logged above, and the loop settles the row when it next starts.
        }
      })
      .finally(() => {
        workers.delete(worker)
      })
    workers.add(worker)
    run.worker = worker
  }

  const service: RecaptureService = {
    enqueue(requests, { personaId } = {}) {
      const batchId = randomUUID()
      // The operator gate (X47), first as at admission: a job that cannot be signed is refused
      // before its render contacts the site. Ingest checks again for a name cleared meanwhile.
      if (!trimmedOperatorName()) {
        const { message: reason } = new OperatorNameRequiredError()
        return {
          batchId,
          accepted: 0,
          jobIds: [],
          rejected: requests.map(({ url }) => ({ url, reason }))
        }
      }
      // The Persona, beside the operator gate: a call that names one that is deleted, or that
      // was never there, queues nothing, so no job is left to end at its start. The label of a
      // deleted Persona's row is still readable.
      const persona = personaId === undefined ? undefined : personaRepo.getPersona(personaId)
      if (personaId !== undefined && !persona) {
        const reason = personaDeletedAtEnqueue(personaRepo.getPersonaLabel(personaId))
        return {
          batchId,
          accepted: 0,
          jobIds: [],
          rejected: requests.map(({ url }) => ({ url, reason })),
          personaDeleted: reason
        }
      }
      const rejected: Array<{ url: string; reason: string }> = []
      const accepted: RecaptureJob[] = []
      for (const request of requests) {
        const job: RecaptureJob = {
          ...request,
          jobId: randomUUID(),
          batchId,
          ...(persona ? { personaId: persona.id, personaLabel: persona.label } : {})
        }
        // The address first, then admission's answer for it (#400): the Case must exist and
        // not be archived, and the exclusion list blocks every capture route, manual included.
        // This is the recapture route's first enforcement point, and `enqueue` is its only
        // producer: both IPC handlers funnel through here. A refusal is returned as a rejection
        // because the renderer call sites that queue a recapture already show a rejection's
        // reason, so the operator is told why without a new result state.
        const invalid = validateUrl(job.url)
        const refusal = invalid ? null : deps.captureLifecycle.screenBackground(job.caseId, job.url)
        const reason = invalid ?? (refusal ? backgroundRefusalReason(refusal) : null)
        if (reason) {
          rejected.push({ url: job.url, reason })
          continue
        }
        accepted.push(job)
      }
      const queuedAt = new Date().toISOString()
      backgroundJobRepo.insertQueuedJobs(
        accepted.map(
          ({ jobId, batchId, caseId, url, supersedesCaptureId, linkedFrom, personaId }) => ({
            id: jobId,
            batchId,
            caseId,
            url,
            supersedesCaptureId,
            linkedFrom,
            personaId,
            queuedAt
          })
        )
      )
      // Every `queued` event goes out before `drain` starts the first job and emits its `received`.
      for (const job of accepted) {
        afterStore('backgroundRenderer.job_view_failed', () =>
          emitJobEvent(job, {
            type: 'queued',
            source: 'recapture',
            url: job.url,
            timestamp: queuedAt,
            supersedesCaptureId: job.supersedesCaptureId
          })
        )
      }
      if (accepted.length > 0) {
        afterStore('backgroundRenderer.job_view_failed', () => {
          for (const view of backgroundJobRepo.listJobs({ batchId })) emitJob(view)
        })
        afterStore('backgroundRenderer.job_queue_failed', drain)
      }
      return {
        batchId,
        accepted: accepted.length,
        jobIds: accepted.map(({ jobId }) => jobId),
        rejected
      }
    },
    // The checks the payload alone can answer, so the menu reports them at once. The source's
    // entry and bytes are checked when the job runs, before the render: a source deleted or
    // altered during the render is still named, with the hash its signed entry records.
    enqueueLink({ urls, caseId, supersedesCaptureId, linkedFrom, personaId }) {
      const { captureId, linkHref } = linkedFrom ?? {}
      const refuse = (reason: string): EnqueueResult => ({
        batchId: randomUUID(),
        accepted: 0,
        jobIds: [],
        rejected: [{ url: typeof linkHref === 'string' ? linkHref : '', reason }]
      })
      if (typeof captureId !== 'string' || typeof linkHref !== 'string' || !captureId) {
        return refuse('Invalid link source')
      }
      if (supersedesCaptureId !== undefined) return refuse('A link capture supersedes nothing')
      if (personaId !== undefined) return refuse(LINK_PERSONA_ERROR)
      if (urls.length !== 1 || urls[0] !== linkHref) {
        return refuse('Capture link takes exactly the link address')
      }
      const source = captureRepo.getCapture(captureId)
      if (!source) return refuse('Link source not found')
      if (source.caseId !== caseId) return refuse('Link source is in another case')
      return service.enqueue([{ url: linkHref, caseId, linkedFrom: { captureId, linkHref } }])
    },
    status() {
      const { queued, running, held } = backgroundJobRepo.countActiveJobs()
      return {
        pending: queued + running,
        queued,
        running,
        held,
        heldBatches: backgroundJobRepo.listHeldBatches(),
        concurrency,
        // The first running job's address, until its readers move to the job view.
        activeUrl: runs.values().next().value?.job.url ?? null
      }
    },
    recoverStoredJobs: () => recover(),
    beginRestore() {
      if (isDatabaseOpen()) {
        heldBeforeRestore = new Set(backgroundJobRepo.listHeldJobs().map(({ jobId }) => jobId))
      }
      return backgroundJobRepo.listActiveJobs()
    },
    restartQueue: () => drain(),
    finishRestore(before) {
      recover(
        [...runs.values()].map(({ claimed, phase, captureId }) => ({
          job: { ...claimed, ...(phase ? { phase } : {}) },
          captureId
        }))
      )
      heldByRestore = new Set(
        backgroundJobRepo
          .listHeldJobs()
          .map(({ jobId }) => jobId)
          .filter((jobId) => !heldBeforeRestore.has(jobId) || heldByRestore.has(jobId))
      )
      const finishedAt = new Date().toISOString()
      for (const view of before) {
        // A running job's row was written back above, so it reports its own end; a job the
        // restored copy holds was handled above.
        if (runs.has(view.jobId) || backgroundJobRepo.getJob(view.jobId)) continue
        emitJobEvent(jobOf(view), {
          type: 'failed',
          source: 'recapture',
          url: view.url,
          timestamp: finishedAt,
          error: RESTORE_REMOVED_JOB_ERROR
        })
        emitJob({ ...view, state: 'failed', error: RESTORE_REMOVED_JOB_ERROR, finishedAt })
      }
    },
    listJobs(query) {
      const views = backgroundJobRepo.listJobs(query)
      if ('caseId' in query || !views.some(({ state }) => state === 'queued')) return views
      const places = queuePlaces(
        backgroundJobRepo.listQueuedAddresses(),
        [...runs.values()].map(({ job }) => job.url)
      )
      return views.map((view) => {
        const place = places.get(view.jobId)
        return place ? { ...view, place } : view
      })
    },
    listBatches() {
      const broughtBack = new Set(
        backgroundJobRepo
          .listHeldJobs()
          .filter(({ jobId }) => heldByRestore.has(jobId))
          .map(({ batchId }) => batchId)
      )
      return backgroundJobRepo
        .listBatches()
        .map((batch) =>
          batch.counts.held > 0
            ? { ...batch, heldSince: broughtBack.has(batch.batchId) ? 'restore' : 'close' }
            : batch
        )
    },
    resume(batchId) {
      // The operator gate (X47), as at enqueue: a held job that cannot be signed is not rendered.
      if (!trimmedOperatorName()) {
        return { resumed: 0, reason: new OperatorNameRequiredError().message }
      }
      const resumed = backgroundJobRepo.resumeBatch(batchId, new Date().toISOString())
      for (const view of resumed) emitJob(view)
      if (resumed.length > 0) drain()
      return { resumed: resumed.length }
    },
    dismiss: (target) => ({ dismissed: backgroundJobRepo.dismissJobs(target) }),
    cancel(target) {
      const ended = backgroundJobRepo.cancelWaitingJobs(target, {
        error: CANCELLED_JOB_ERROR,
        finishedAt: new Date().toISOString()
      })
      for (const view of ended) {
        emitCancelled(jobOf(view))
        logger.info('backgroundRenderer', 'backgroundRenderer.job_cancelled', {
          caseId: ident(view.caseId)
        })
        emitJob(view)
      }
      let cancelled = ended.length
      let refused = 0
      for (const run of runs.values()) {
        if (!targets(target, run.job)) continue
        // A job an earlier cancel aborted is ending cancelled.
        if (run.controller.signal.aborted) {
          cancelled++
          continue
        }
        if (run.ingesting || run.ended) {
          refused++
          continue
        }
        run.controller.abort()
        cancelled++
      }
      return { cancelled, refused }
    },
    retry(target) {
      // The operator gate (X47), as at enqueue and resume: a retry that cannot be signed is not
      // rendered.
      if (!trimmedOperatorName()) {
        return { retried: 0, reason: new OperatorNameRequiredError().message }
      }
      const retriedAt = new Date().toISOString()
      const retried = backgroundJobRepo.retryJobs(target, retriedAt)
      for (const view of retried) {
        emitJobEvent(jobOf(view), {
          type: 'queued',
          source: 'recapture',
          url: view.url,
          timestamp: retriedAt,
          supersedesCaptureId: view.supersedesCaptureId
        })
      }
      for (const view of retried) emitJob(view)
      if (retried.length > 0) drain()
      return { retried: retried.length }
    },
    async withPersonaStopped(personaId, clear) {
      stopping.set(personaId, (stopping.get(personaId) ?? 0) + 1)
      try {
        const using = [...runs.values()].filter(({ job }) => job.personaId === personaId)
        const stopped = using.filter(
          (run) => !(run.controller.signal.aborted || run.ingesting || run.ended)
        )
        let settleGone: (gone: boolean) => void = () => {}
        const personaGone = new Promise<boolean>((resolve) => (settleGone = resolve))
        try {
          for (const run of stopped) {
            run.personaGone = personaGone
            run.controller.abort()
          }
          // The worker of a job stopped here waits for `personaGone`, so waiting for it before
          // `clear` would never end.
          await Promise.all([
            ...using.map((run) => (stopped.includes(run) ? run.renderEnded : run.worker)),
            ...(openRenders.get(personaId) ?? [])
          ])
          const result = await clear()
          settleGone(true)
          return result
        } finally {
          // Without effect once it is true. A promise left unsettled would hold the jobs for good.
          settleGone(false)
          await Promise.all(stopped.map(({ worker }) => worker))
        }
      } finally {
        const left = (stopping.get(personaId) ?? 1) - 1
        if (left > 0) stopping.set(personaId, left)
        else stopping.delete(personaId)
        // The Persona's queued jobs start now, and end as its row then reads.
        drain()
      }
    },
    async idle() {
      while (workers.size > 0) await Promise.all(workers)
    }
  }
  return service
}
