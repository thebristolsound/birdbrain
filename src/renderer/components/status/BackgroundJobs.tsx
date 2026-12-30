import { useEffect, useState, type ComponentProps, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Loader2, TriangleAlert } from 'lucide-react'
import type { BackgroundBatch, BackgroundJobView } from '@shared/ipc'
import { Button, ReadFailed } from '@renderer/components/ui'
import {
  backgroundBatchesQueryOptions,
  batchJobsQueryOptions,
  followBackgroundJobs,
  useCancelBackgroundJobs,
  useDismissBackgroundJobs,
  useResumeHeldBatch,
  useRetryBackgroundJobs
} from '@renderer/lib/api/recapture'
import { formatCaptureTimestampFull } from '@renderer/lib/formatRelativeTime'
import { cn } from '@renderer/lib/utils'
import {
  addressText,
  batchTitle,
  batchTotal,
  countsText,
  endedText,
  heldText,
  jobLine,
  orderBatches,
  previewJobs,
  sumCounts,
  type JobMark
} from '@renderer/components/status/backgroundJobsModel'
import { useKeptFocus } from '@renderer/components/status/useKeptFocus'

// The Background Jobs list of the status popover (#2124, frames 3 and 5 of its accepted drawing):
// every Batch of every Case, held ones first, each with its rows and what the Operator can do with
// them. It is mounted only while the popover is open, and follows main's job events while it is.

/**
 * A Batch of up to this many rows shows them all, and a longer one folds behind "Show all". A held
 * Batch of more than one row folds whatever its length.
 */
const UNFOLDED_ROWS = 6
/** The rows a folded Batch shows. */
const FOLDED_ROWS = 4
/**
 * A Batch of up to this many rows is read while it is folded, for the rows it shows then. A longer
 * one sends only its counts until "Show all", which then draws this many rows at a time.
 */
export const ROWS_AT_ONCE = 500

export function BackgroundJobs({ id, className }: { id?: string; className?: string }) {
  const queryClient = useQueryClient()
  useEffect(() => followBackgroundJobs(queryClient), [queryClient])
  const { data: batches, isError, error, refetch } = useQuery(backgroundBatchesQueryOptions)
  const root = useKeptFocus()
  const totals = batches && sumCounts(batches)
  // The day the list was opened, which decides whether an end is told with its date.
  const [openedAt] = useState(() => Date.now())

  return (
    <section
      ref={root}
      id={id}
      tabIndex={-1}
      aria-label="Background Jobs"
      data-testid="background-jobs"
      className={cn(
        'overflow-y-auto border-t border-border',
        'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring',
        className
      )}
    >
      <div className="flex items-baseline justify-between gap-2 px-2.5 py-2">
        <h3 className="whitespace-nowrap font-display text-[10px] font-semibold uppercase tracking-wider text-text-faint">
          Background Jobs
        </h3>
        {totals && (
          <span data-testid="background-jobs-totals" className="text-[11px] text-text-muted">
            {countsText({ ...totals, stored: 0, failed: 0, skipped: 0, cancelled: 0 })}
          </span>
        )}
      </div>
      {/* A failed read leaves the rows below out of date, so it is said above them too. */}
      {isError && (
        <ReadFailed
          compact
          what="background jobs"
          error={error}
          onRetry={() => void refetch()}
          className="px-2.5 pb-2"
        />
      )}
      {!batches && !isError && <Note>Reading background jobs…</Note>}
      {batches?.length === 0 && !isError && <Note>No background jobs.</Note>}
      {batches &&
        orderBatches(batches).map((batch) => (
          <Batch key={batch.batchId} batch={batch} openedAt={openedAt} />
        ))}
    </section>
  )
}

function Note({ children }: { children: ReactNode }) {
  return <div className="px-2.5 pb-2 text-[11px] text-text-muted">{children}</div>
}

function Batch({ batch, openedAt }: { batch: BackgroundBatch; openedAt: number }) {
  const { batchId, caseId, counts, heldSince, endedAt } = batch
  const [open, setOpen] = useState(false)
  const [limit, setLimit] = useState(ROWS_AT_ONCE)
  const total = batchTotal(batch)
  const held = counts.held > 0
  // A held Batch sends nothing until it resumes, so its header says all there is to say.
  const folds = total > UNFOLDED_ROWS || (held && total > 1)
  const folded = folds && !open
  const reads = !folded || (total <= ROWS_AT_ONCE && counts.held < total)
  const jobs = useQuery({ ...batchJobsQueryOptions(batchId), enabled: reads })
  const rows = !reads || !jobs.data ? [] : folded ? previewJobs(jobs.data, FOLDED_ROWS) : jobs.data
  const resume = useResumeHeldBatch()
  const cancel = useCancelBackgroundJobs()
  const retry = useRetryBackgroundJobs()
  const title = batchTitle(batch)
  const named = (action: string) => ({ 'aria-label': `${action} · ${title}` })

  return (
    <div role="group" aria-label={title} data-testid="background-batch" data-batch-id={batchId}>
      <div
        tabIndex={-1}
        data-focus-stop=""
        className={cn(
          'border-t border-border bg-surface px-2.5 py-1.5 text-[11px]',
          'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring'
        )}
      >
        <div className="flex flex-wrap items-center justify-end gap-x-2 gap-y-1">
          {held && <Mark mark="interrupted" />}
          <h4 className="min-w-0 grow basis-40 break-words font-medium text-text-primary">
            {title}
            {held && ` · held ${heldText(heldSince)}`}
          </h4>
          {!held && (
            <span className="text-text-muted">
              {/* The rows of a short Batch are all in view, so its end needs no counts. */}
              {(!endedAt || folds) && countsText(counts)}
              {endedAt && (
                <span title={formatCaptureTimestampFull(endedAt)}>
                  {folds && ' · '}
                  {endedText(endedAt, openedAt)}
                </span>
              )}
            </span>
          )}
          {held && (
            <ActionButton
              {...named('Resume')}
              variant="outline"
              off={resume.isPending}
              onClick={() => resume.mutate({ caseId, batchId })}
            >
              Resume
            </ActionButton>
          )}
          {!endedAt && (
            <ActionButton
              {...named('Cancel all')}
              variant="ghost"
              off={cancel.isPending}
              onClick={() => cancel.mutate({ batchId })}
            >
              Cancel all
            </ActionButton>
          )}
          {endedAt && counts.failed > 0 && (
            <ActionButton
              {...named(`Retry ${counts.failed} failed`)}
              variant="outline"
              off={retry.isPending}
              onClick={() => retry.mutate({ caseId, target: { batchId, failedOnly: true } })}
            >
              Retry {counts.failed} failed
            </ActionButton>
          )}
        </div>
        {held && (
          <div className="pl-5 text-text-muted">
            Nothing is sent until you resume it.
            {counts.held < total && ` ${countsText(counts)}`}
          </div>
        )}
      </div>
      {reads && jobs.isError && (
        <ReadFailed
          compact
          what="this Batch"
          error={jobs.error}
          onRetry={() => void jobs.refetch()}
          className="border-t border-border px-2.5 py-1.5"
        />
      )}
      {reads && jobs.isPending && (
        <div className="border-t border-border px-2.5 py-1.5 text-[11px] text-text-muted">
          Reading…
        </div>
      )}
      <ul>
        {rows.slice(0, limit).map((job) => (
          <JobRow key={job.jobId} job={job} heldSince={heldSince} />
        ))}
      </ul>
      {folds && (
        <div className="flex gap-3 border-t border-border px-2.5 py-1.5 text-[11px]">
          <button
            type="button"
            aria-expanded={open}
            {...named(open ? 'Show fewer' : `Show all ${total}`)}
            className={LINK}
            onClick={() => {
              setOpen(!open)
              setLimit(ROWS_AT_ONCE)
            }}
          >
            {open ? 'Show fewer' : `Show all ${total}`}
          </button>
          {open && rows.length > limit && (
            <button type="button" className={LINK} onClick={() => setLimit(limit + ROWS_AT_ONCE)}>
              Show {Math.min(ROWS_AT_ONCE, rows.length - limit)} more
            </button>
          )}
        </div>
      )}
    </div>
  )
}

// `off` leaves the button in the Tab order: a disabled one drops focus, and the VPN warning that a
// Resume or a Retry raises would have no button to give it back to.
function ActionButton({
  off,
  onClick,
  ...props
}: { off: boolean } & ComponentProps<typeof Button>) {
  return (
    <Button
      size="xs"
      className="h-6 px-2 text-[11px] aria-disabled:cursor-default aria-disabled:opacity-50"
      aria-disabled={off || undefined}
      onClick={off ? undefined : onClick}
      {...props}
    />
  )
}

/** A button that reads as a link, here and where the popover links to this list. */
export const LINK =
  'rounded-sm text-accent underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring'

function JobRow({
  job,
  heldSince
}: {
  job: BackgroundJobView
  heldSince?: BackgroundBatch['heldSince']
}) {
  const { text, mark, detail } = jobLine(job, heldSince)
  return (
    <li
      tabIndex={-1}
      data-focus-stop=""
      data-testid="background-job"
      className={cn(
        'grid grid-cols-[12px_minmax(0,1fr)_auto] items-start gap-2 border-t border-border px-2.5 py-1.5 text-[11px] leading-[15px]',
        'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring'
      )}
    >
      <Mark mark={mark} />
      <div className="min-w-0">
        <div title={job.url} className="truncate font-mono text-text-primary">
          {addressText(job.url)}
        </div>
        <div
          className={cn('break-words', mark === 'failed' ? 'text-danger-fg' : 'text-text-muted')}
        >
          {text}
        </div>
        {detail && <div className="break-words text-text-muted">{detail}</div>}
      </div>
      <JobActions job={job} />
    </li>
  )
}

// What each state allows: a job that has not ended can be cancelled, a failed or cancelled one can
// be retried, and each one that left no Capture can be dismissed. A skipped job is not retried,
// because the same rule would refuse it again.
function JobActions({ job }: { job: BackgroundJobView }) {
  const { jobId, caseId, state, attempts } = job
  const cancel = useCancelBackgroundJobs()
  const retry = useRetryBackgroundJobs()
  const dismiss = useDismissBackgroundJobs()
  // The attempt a cancel is ending. A running job takes a moment to stop after main accepts it.
  const [stopping, setStopping] = useState<number | null>(null)
  const address = addressText(job.url)
  const waiting = state === 'queued' || state === 'held' || state === 'running'
  const canRetry = state === 'failed' || state === 'cancelled'
  const cancelling = cancel.isPending || (state === 'running' && stopping === attempts)

  return (
    <div className="flex gap-1">
      {waiting && (
        <ActionButton
          variant="ghost"
          aria-label={`${cancelling ? 'Cancelling' : 'Cancel'} ${address}`}
          off={cancelling || job.phase === 'ingesting'}
          onClick={() =>
            cancel.mutate(
              { jobId },
              { onSuccess: ({ cancelled }) => setStopping(cancelled > 0 ? attempts : null) }
            )
          }
        >
          {cancelling ? 'Cancelling…' : 'Cancel'}
        </ActionButton>
      )}
      {canRetry && (
        <ActionButton
          variant="outline"
          aria-label={`Retry ${address}`}
          off={retry.isPending || dismiss.isPending}
          onClick={() => retry.mutate({ caseId, target: { jobId } })}
        >
          Retry
        </ActionButton>
      )}
      {(canRetry || state === 'skipped') && (
        <ActionButton
          variant="ghost"
          aria-label={`Dismiss ${address}`}
          off={retry.isPending || dismiss.isPending}
          onClick={() => dismiss.mutate({ jobId })}
        >
          Dismiss
        </ActionButton>
      )}
    </div>
  )
}

const DOT: Record<Exclude<JobMark, 'running' | 'failed'>, string> = {
  waiting: 'h-1.5 w-1.5 bg-text-faint',
  stored: 'h-1.5 w-1.5 bg-success-fg',
  warning: 'h-2 w-2 border-[1.5px] border-warning-fg',
  interrupted: 'h-2 w-2 border-[1.5px] border-dashed border-text-muted'
}

function Mark({ mark }: { mark: JobMark }) {
  return (
    <span className="flex h-[15px] w-3 shrink-0 items-center justify-center" aria-hidden="true">
      {mark === 'running' ? (
        <Loader2 className="h-3 w-3 animate-spin text-accent" />
      ) : mark === 'failed' ? (
        <TriangleAlert className="h-3 w-3 text-danger-fg" />
      ) : (
        <span className={cn('rounded-full', DOT[mark])} />
      )}
    </span>
  )
}
