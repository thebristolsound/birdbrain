import { getDb, isDatabaseOpen } from '@main/services/db/core'
import type {
  BackgroundBatch,
  BackgroundBatchKind,
  BackgroundJobPhase,
  BackgroundJobState,
  BackgroundJobView,
  HeldBatch,
  RecaptureJobTarget,
  RecaptureListJobsQuery,
  RecaptureRetryTarget
} from '@shared/ipc'

// The background job queue's rows (docs/specs/2026-11-09-batch-capture-throughput-design.md,
// "Stored job table"). A row is the job's state, not evidence: nothing that verifies a Capture
// reads this table.

export interface NewBackgroundJob {
  id: string
  batchId: string
  caseId: string
  url: string
  supersedesCaptureId?: string
  linkedFrom?: { captureId: string; linkHref: string }
  // The Persona the job renders under. The row stores the id and never the label.
  personaId?: string
  queuedAt: string
}

export type TerminalJobState = Extract<
  BackgroundJobState,
  'stored' | 'skipped' | 'failed' | 'cancelled'
>

export interface JobEnd {
  state: TerminalJobState
  failureKind?: string
  error?: string
  warning?: string
  finishedAt: string
}

interface JobRow {
  id: string
  batch_id: string
  case_id: string
  url: string
  supersedes_capture_id: string | null
  linked_from_capture_id: string | null
  link_href: string | null
  persona_id: string | null
  state: BackgroundJobState
  phase: BackgroundJobPhase | null
  attempts: number
  queued_at: string
  resumed_at: string | null
  started_at: string | null
  finished_at: string | null
  capture_id: string | null
  failure_kind: string | null
  error: string | null
  warning: string | null
}

// Insertion order breaks a tie in `queued_at`, which one Batch's rows share to the millisecond.
const QUEUE_ORDER = 'ORDER BY queued_at, rowid'

// The claim's order: a resumed or retried job queues from the moment the Operator resumed or
// retried it, so it runs after the jobs already queued then, and ahead of the ones queued after.
const CLAIM_ORDER = 'ORDER BY COALESCE(resumed_at, queued_at), queued_at, rowid'

// The rows the Operator can dismiss: each is the only record of why a URL left no Capture.
const DISMISSABLE = "state IN ('failed', 'skipped', 'cancelled')"

// The column and value a target names its rows by.
function targetColumn(target: RecaptureJobTarget): [string, string] {
  return 'jobId' in target ? ['id', target.jobId] : ['batch_id', target.batchId]
}

function toView(row: JobRow): BackgroundJobView {
  const { linked_from_capture_id: linkedCaptureId, link_href: linkHref } = row
  return {
    jobId: row.id,
    batchId: row.batch_id,
    caseId: row.case_id,
    url: row.url,
    state: row.state,
    ...((row.state === 'running' || row.failure_kind === 'timeout') &&
      row.phase !== null && { phase: row.phase }),
    attempts: row.attempts,
    queuedAt: row.queued_at,
    ...(row.started_at !== null && { startedAt: row.started_at }),
    ...(row.finished_at !== null && { finishedAt: row.finished_at }),
    // `capture_id` is set when the attempt starts; it names a Capture only once one is stored.
    ...(row.state === 'stored' && row.capture_id !== null && { captureId: row.capture_id }),
    ...(row.failure_kind !== null && { failureKind: row.failure_kind }),
    ...(row.error !== null && { error: row.error }),
    ...(row.warning !== null && { warning: row.warning }),
    ...(row.supersedes_capture_id !== null && { supersedesCaptureId: row.supersedes_capture_id }),
    ...(linkedCaptureId !== null &&
      linkHref !== null && { linkedFrom: { captureId: linkedCaptureId, linkHref } }),
    ...(row.persona_id !== null && { personaId: row.persona_id })
  }
}

export function getJob(id: string): BackgroundJobView | undefined {
  const row = getDb().prepare('SELECT * FROM background_jobs WHERE id = ?').get(id) as
    JobRow | undefined
  return row ? toView(row) : undefined
}

// One transaction, so a Batch is stored whole or not at all.
export function insertQueuedJobs(jobs: NewBackgroundJob[]): void {
  const db = getDb()
  const insert = db.prepare(
    `INSERT INTO background_jobs
       (id, batch_id, case_id, url, supersedes_capture_id, linked_from_capture_id, link_href,
        persona_id, state, queued_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)`
  )
  db.transaction(() => {
    for (const job of jobs) {
      insert.run(
        job.id,
        job.batchId,
        job.caseId,
        job.url,
        job.supersedesCaptureId ?? null,
        job.linkedFrom?.captureId ?? null,
        job.linkedFrom?.linkHref ?? null,
        job.personaId ?? null,
        job.queuedAt
      )
    }
  })()
}

// Whether a `queued` row may start now, from its address and the Persona it was queued with,
// null for none.
export type Runnable = (url: string, personaId: string | null) => boolean

// The id of the first `queued` row in claim order that `runnable` accepts.
function firstRunnable(runnable: Runnable): string | undefined {
  const rows = getDb()
    .prepare(
      `SELECT id, url, persona_id FROM background_jobs WHERE state = 'queued' ${CLAIM_ORDER}`
    )
    .iterate() as IterableIterator<{ id: string; url: string; persona_id: string | null }>
  // Leaving the loop early ends the read, so another statement can run after it.
  for (const { id, url, persona_id: personaId } of rows) if (runnable(url, personaId)) return id
  return undefined
}

export function hasRunnableQueued(runnable: Runnable): boolean {
  return firstRunnable(runnable) !== undefined
}

// Takes the first `queued` row in claim order that `runnable` accepts, and marks it `running`. The
// read and the update run in one transaction, synchronously on the main process's one connection,
// so two callers cannot claim the same row. `held` rows are never claimed.
export function claimNextQueued(
  attempt: { startedAt: string; captureId: string },
  runnable: Runnable = () => true
): BackgroundJobView | undefined {
  const db = getDb()
  return db.transaction(() => {
    const id = firstRunnable(runnable)
    if (id === undefined) return undefined
    const row = db
      .prepare(
        `UPDATE background_jobs
            SET state = 'running', attempts = attempts + 1, started_at = ?, capture_id = ?
          WHERE id = ? AND state = 'queued'
          RETURNING *`
      )
      .get(attempt.startedAt, attempt.captureId, id) as JobRow | undefined
    return row ? toView(row) : undefined
  })()
}

// Records the phase a `running` row is in. Any other row is left as it is, as by `finishJob`.
export function setJobPhase(id: string, phase: BackgroundJobPhase): BackgroundJobView | undefined {
  const row = getDb()
    .prepare(`UPDATE background_jobs SET phase = ? WHERE id = ? AND state = 'running' RETURNING *`)
    .get(phase, id) as JobRow | undefined
  return row ? toView(row) : undefined
}

// Ends a `running` row. A row that is no longer `running`, or is gone, is left as it is: its
// Case was deleted, or the queue settled it when its loop stopped. A timeout keeps the phase the
// render had reached, which is what the Operator reads about it; every other end clears it.
export function finishJob(id: string, end: JobEnd): BackgroundJobView | undefined {
  const row = getDb()
    .prepare(
      `UPDATE background_jobs
          SET state = ?, phase = CASE WHEN ? THEN phase END, failure_kind = ?, error = ?,
              warning = ?, finished_at = ?
        WHERE id = ? AND state = 'running'
        RETURNING *`
    )
    .get(
      end.state,
      end.state === 'failed' && end.failureKind === 'timeout' ? 1 : 0,
      end.failureKind ?? null,
      end.error ?? null,
      end.warning ?? null,
      end.finishedAt,
      id
    ) as JobRow | undefined
  return row ? toView(row) : undefined
}

export function listJobs(query: RecaptureListJobsQuery): BackgroundJobView[] {
  const [column, value] =
    'caseId' in query ? ['case_id', query.caseId] : ['batch_id', query.batchId]
  const rows = getDb()
    .prepare(`SELECT * FROM background_jobs WHERE ${column} = ? ${QUEUE_ORDER}`)
    .all(value) as JobRow[]
  return rows.map(toView)
}

// Every `queued` row's address, in the order the claim looks at them.
export function listQueuedAddresses(): Array<{ jobId: string; url: string }> {
  return getDb()
    .prepare(`SELECT id AS jobId, url FROM background_jobs WHERE state = 'queued' ${CLAIM_ORDER}`)
    .all() as Array<{ jobId: string; url: string }>
}

// The jobs this session has queued or is running: after the startup pass, every such row is one.
// None when no database is open: a restore can start in that state, after one that left the file
// unreadable, and there is then no row to read.
export function listActiveJobs(): BackgroundJobView[] {
  if (!isDatabaseOpen()) return []
  const rows = getDb()
    .prepare(`SELECT * FROM background_jobs WHERE state IN ('queued', 'running') ${QUEUE_ORDER}`)
    .all() as JobRow[]
  return rows.map(toView)
}

export function resumeBatch(batchId: string, resumedAt: string): BackgroundJobView[] {
  const rows = getDb()
    .prepare(
      `UPDATE background_jobs SET state = 'queued', resumed_at = ?
        WHERE batch_id = ? AND state = 'held'
        RETURNING *`
    )
    .all(resumedAt, batchId) as JobRow[]
  return rows.map(toView)
}

export function dismissJobs(target: RecaptureJobTarget): number {
  const [column, value] = targetColumn(target)
  return getDb()
    .prepare(`DELETE FROM background_jobs WHERE ${column} = ? AND ${DISMISSABLE}`)
    .run(value).changes
}

// Ends the target's `queued` and `held` rows `cancelled`. A `running` row ends through its render.
export function cancelWaitingJobs(
  target: RecaptureJobTarget,
  end: { error: string; finishedAt: string }
): BackgroundJobView[] {
  const [column, value] = targetColumn(target)
  const rows = getDb()
    .prepare(
      `UPDATE background_jobs SET state = 'cancelled', error = ?, finished_at = ?
        WHERE ${column} = ? AND state IN ('queued', 'held')
        RETURNING *`
    )
    .all(end.error, end.finishedAt, value) as JobRow[]
  return rows.map(toView)
}

// Queues the target's `failed` and `cancelled` rows again, or with `failedOnly` its `failed` rows
// alone, clearing what the last attempt recorded. `attempts` and `capture_id` change when the worker
// claims the row, as for any attempt. A `skipped` row is not retried: the rule that refused it would
// refuse it again. Nor is a row whose attempt's Capture is in its Case: a retry would store a second
// one.
export function retryJobs(target: RecaptureRetryTarget, retriedAt: string): BackgroundJobView[] {
  const [column, value] = targetColumn(target)
  const states =
    'batchId' in target && target.failedOnly
      ? "state = 'failed'"
      : "state IN ('failed', 'cancelled')"
  const rows = getDb()
    .prepare(
      `UPDATE background_jobs
          SET state = 'queued', resumed_at = ?, phase = NULL, started_at = NULL,
              finished_at = NULL, capture_id = NULL, failure_kind = NULL, error = NULL,
              warning = NULL
        WHERE ${column} = ? AND ${states}
          AND NOT EXISTS (
            SELECT 1 FROM captures c
             WHERE c.id = background_jobs.capture_id AND c.case_id = background_jobs.case_id
          )
        RETURNING *`
    )
    .all(retriedAt, value) as JobRow[]
  return rows.map(toView)
}

export function countActiveJobs(): { queued: number; running: number; held: number } {
  const rows = getDb()
    .prepare(
      `SELECT state, COUNT(*) AS n FROM background_jobs
        WHERE state IN ('queued', 'running', 'held') GROUP BY state`
    )
    .all() as Array<{ state: 'queued' | 'running' | 'held'; n: number }>
  const counts = { queued: 0, running: 0, held: 0 }
  for (const { state, n } of rows) counts[state] = n
  return counts
}

export function listHeldBatches(): HeldBatch[] {
  return getDb()
    .prepare(
      `SELECT j.batch_id AS batchId, j.case_id AS caseId, c.name AS caseName, COUNT(*) AS held
         FROM background_jobs j JOIN cases c ON c.id = j.case_id
        WHERE j.state = 'held'
        GROUP BY j.batch_id, j.case_id
        ORDER BY MIN(j.queued_at), MIN(j.rowid)`
    )
    .all() as HeldBatch[]
}

export function listHeldJobs(): Array<{ jobId: string; batchId: string }> {
  return getDb()
    .prepare("SELECT id AS jobId, batch_id AS batchId FROM background_jobs WHERE state = 'held'")
    .all() as Array<{ jobId: string; batchId: string }>
}

interface BatchRow {
  batchId: string
  caseId: string
  caseName: string
  kind: BackgroundBatchKind
  queued: number
  held: number
  running: number
  stored: number
  skipped: number
  failed: number
  cancelled: number
  lastFinishedAt: string | null
}

// Every Batch that has rows, oldest first. One call queues one kind of job, so any row that
// carries a link source or a superseded Capture names the kind of its whole Batch.
export function listBatches(): Array<Omit<BackgroundBatch, 'heldSince'>> {
  const rows = getDb()
    .prepare(
      `SELECT j.batch_id AS batchId, j.case_id AS caseId, c.name AS caseName,
              CASE WHEN COUNT(j.linked_from_capture_id) > 0 THEN 'link'
                   WHEN COUNT(j.supersedes_capture_id) > 0 THEN 'recapture'
                   ELSE 'pasted' END AS kind,
              SUM(j.state = 'queued') AS queued, SUM(j.state = 'held') AS held,
              SUM(j.state = 'running') AS running, SUM(j.state = 'stored') AS stored,
              SUM(j.state = 'skipped') AS skipped, SUM(j.state = 'failed') AS failed,
              SUM(j.state = 'cancelled') AS cancelled, MAX(j.finished_at) AS lastFinishedAt
         FROM background_jobs j JOIN cases c ON c.id = j.case_id
        GROUP BY j.batch_id, j.case_id
        ORDER BY MIN(j.queued_at), MIN(j.rowid)`
    )
    .all() as BatchRow[]
  return rows.map(({ batchId, caseId, caseName, kind, lastFinishedAt, ...counts }) => {
    const ended = counts.queued + counts.held + counts.running === 0
    return {
      batchId,
      caseId,
      caseName,
      kind,
      counts,
      ...(ended && lastFinishedAt !== null && { endedAt: lastFinishedAt })
    }
  })
}

// A job this process is running when a restore re-opens the database: its row as the claim read
// it, with the phase it has reached, and the id its attempt stores the Capture under.
export interface RunningAttempt {
  job: BackgroundJobView
  captureId: string
}

export interface SettledJobs {
  // The rows that were `running` whose attempt's Capture is in their Case, now `stored`.
  stored: BackgroundJobView[]
  // The other rows that were `running`, now `failed` as `interrupted`, each with the id its
  // attempt named, which the job's log lines carry.
  interrupted: Array<{ job: BackgroundJobView; captureId: string | null }>
}

export interface StartupRecovery extends SettledJobs {
  // After a restore, the rows of the jobs this process is still running, written back as running.
  running: BackgroundJobView[]
  held: BackgroundJobView[]
  deletedStored: number
}

interface SettleParams {
  now: string
  interruptedError: string
  exceptJobIds: string[]
}

// Settles every `running` row but those named: no job of this process stands behind it. The
// ingest inserts the Capture row last, after the manifest append and the files, and each claim
// names a new Capture id, so a Capture under the row's id in the row's Case is this attempt's,
// whole, and the row is `stored`. Any other row is `failed` as `interrupted`. The caller holds the
// transaction.
function settleRunning(
  db: ReturnType<typeof getDb>,
  { now, interruptedError, exceptJobIds }: SettleParams
): { stored: JobRow[]; interrupted: JobRow[] } {
  const except = JSON.stringify(exceptJobIds)
  const stored = db
    .prepare(
      `UPDATE background_jobs
          SET state = 'stored', phase = NULL, finished_at = ?
        WHERE state = 'running' AND id NOT IN (SELECT value FROM json_each(?))
          AND EXISTS (
            SELECT 1 FROM captures c
             WHERE c.id = background_jobs.capture_id AND c.case_id = background_jobs.case_id
          )
        RETURNING *`
    )
    .all(now, except) as JobRow[]
  const interrupted = db
    .prepare(
      `UPDATE background_jobs
          SET state = 'failed', phase = NULL, failure_kind = 'interrupted', error = ?,
              finished_at = ?
        WHERE state = 'running' AND id NOT IN (SELECT value FROM json_each(?))
        RETURNING *`
    )
    .all(interruptedError, now, except) as JobRow[]
  return { stored, interrupted }
}

const settledViews = ({
  stored,
  interrupted
}: {
  stored: JobRow[]
  interrupted: JobRow[]
}): SettledJobs => ({
  stored: stored.map(toView),
  interrupted: interrupted.map((row) => ({ job: toView(row), captureId: row.capture_id }))
})

// The same settling while the app runs: the queue calls it when its loop stops on a throw and
// when the loop next starts, for a row the stop left `running`. `exceptJobIds` are the jobs the
// process is running.
export function settleRunningJobs(params: SettleParams): SettledJobs {
  const db = getDb()
  return settledViews(db.transaction(() => settleRunning(db, params))())
}

// The pass before the queue runs ("Restart and snapshot restore" in the design), in one
// transaction: a running job ended with the process, stored if its Capture landed and
// interrupted otherwise, a queued job waits for the Operator, and a stored row past retention
// goes, because its Capture is the lasting record.
// After a restore, `running` are the jobs this process is still running. The restored copy can
// hold each one's row in any state or not at all, so each is written back first as the process
// knows it, `running` under its attempt's Capture id, and `finishJob` then records its end. The
// restore stops a job whose Persona the restored copy lacks, as a Persona delete does. A job whose
// Case the restored copy lacks gets no row; its ingest fails as it does when the Case is deleted.
export function recoverJobsAtStartup(params: {
  now: string
  storedBefore: string
  interruptedError: string
  running?: RunningAttempt[]
}): StartupRecovery {
  const db = getDb()
  const attempts = params.running ?? []
  const restoreRunning = db.prepare(
    `INSERT INTO background_jobs
       (id, batch_id, case_id, url, supersedes_capture_id, linked_from_capture_id, link_href,
        persona_id, state, phase, attempts, queued_at, started_at, capture_id)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM cases WHERE id = ?)
     ON CONFLICT (id) DO UPDATE
        SET state = 'running', phase = excluded.phase, attempts = excluded.attempts,
            started_at = excluded.started_at, capture_id = excluded.capture_id,
            finished_at = NULL, failure_kind = NULL, error = NULL, warning = NULL
     RETURNING *`
  )
  return db.transaction(() => {
    const running: JobRow[] = []
    for (const { job, captureId } of attempts) {
      const row = restoreRunning.get(
        job.jobId,
        job.batchId,
        job.caseId,
        job.url,
        job.supersedesCaptureId ?? null,
        job.linkedFrom?.captureId ?? null,
        job.linkedFrom?.linkHref ?? null,
        job.personaId ?? null,
        job.phase ?? null,
        job.attempts,
        job.queuedAt,
        job.startedAt ?? null,
        captureId,
        job.caseId
      ) as JobRow | undefined
      if (row) running.push(row)
    }
    const settled = settleRunning(db, {
      now: params.now,
      interruptedError: params.interruptedError,
      exceptJobIds: attempts.map(({ job }) => job.jobId)
    })
    const held = db
      .prepare(`UPDATE background_jobs SET state = 'held' WHERE state = 'queued' RETURNING *`)
      .all() as JobRow[]
    const deletedStored = db
      .prepare(
        `DELETE FROM background_jobs
          WHERE state = 'stored' AND COALESCE(finished_at, queued_at) < ?`
      )
      .run(params.storedBefore).changes
    return {
      running: running.map(toView),
      ...settledViews(settled),
      held: held.map(toView),
      deletedStored
    }
  })()
}
