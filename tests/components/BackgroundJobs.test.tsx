// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { BackgroundBatch, BackgroundJobState, BackgroundJobView } from '@shared/ipc'
import { notify } from '@renderer/lib/notify'
import { BackgroundJobs, ROWS_AT_ONCE } from '@renderer/components/status/BackgroundJobs'
import { fakeBridge } from '../renderer/fakeBridge'

// The list as frame 3 of the accepted drawing in #2124 shows it.

const batch = (
  batchId: string,
  counts: Partial<Record<BackgroundJobState, number>>,
  rest: Partial<BackgroundBatch> = {}
): BackgroundBatch => ({
  batchId,
  caseId: 'case-a',
  caseName: 'Ferry Line',
  kind: 'pasted',
  counts: {
    queued: 0,
    held: 0,
    running: 0,
    stored: 0,
    skipped: 0,
    failed: 0,
    cancelled: 0,
    ...counts
  },
  ...rest
})

const job = (
  jobId: string,
  state: BackgroundJobState,
  rest: Partial<BackgroundJobView> = {}
): BackgroundJobView => ({
  jobId,
  batchId: 'b1',
  caseId: 'case-a',
  url: `https://ferrylog.example/${jobId}`,
  state,
  attempts: 1,
  queuedAt: '2026-12-30T10:00:00.000Z',
  ...rest
})

const ENDED = { endedAt: '2026-12-29T10:12:00.000Z' }

let push: (job: BackgroundJobView) => void
let batches: BackgroundBatch[]
let jobs: Record<string, BackgroundJobView[]>
const listBatches = vi.fn<() => Promise<BackgroundBatch[]>>()
const listJobs = vi.fn<(query: { batchId: string }) => Promise<BackgroundJobView[]>>()
const cancel = vi.fn<(target: unknown) => Promise<{ cancelled: number; refused: number }>>()
const retry = vi.fn<(target: unknown) => Promise<{ retried: number; reason?: string }>>()
const dismiss = vi.fn<(target: unknown) => Promise<{ dismissed: number }>>()
const resume = vi.fn<(target: unknown) => Promise<{ resumed: number; reason?: string }>>()
const checkVpnWarning = vi.fn(async () => ({ caseId: 'case-a', warn: false, canMute: false }))

beforeEach(() => {
  batches = []
  jobs = {}
  listBatches.mockReset().mockImplementation(async () => batches)
  listJobs.mockReset().mockImplementation(async ({ batchId }) => jobs[batchId] ?? [])
  cancel.mockReset().mockResolvedValue({ cancelled: 1, refused: 0 })
  retry.mockReset().mockResolvedValue({ retried: 1 })
  dismiss.mockReset().mockResolvedValue({ dismissed: 1 })
  resume.mockReset().mockResolvedValue({ resumed: 1 })
  checkVpnWarning.mockClear()
})

afterEach(cleanup)

function show() {
  fakeBridge({
    recapture: { listBatches, listJobs, cancel, retry, dismiss, resume },
    egress: { checkVpnWarning },
    onRecaptureJob: (callback: typeof push) => {
      push = callback
      return () => {}
    }
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <BackgroundJobs />
    </QueryClientProvider>
  )
}

const group = (title: string) => screen.findByRole('group', { name: title })
const rowOf = async (jobId: string) =>
  (await screen.findByText(`ferrylog.example/${jobId}`)).closest('li')!
const actions = (row: HTMLElement) =>
  within(row)
    .queryAllByRole('button')
    .map(
      (button) =>
        `${button.textContent}${button.getAttribute('aria-disabled') === 'true' ? ' (off)' : ''}`
    )
const rowNames = (within_: HTMLElement) =>
  within(within_)
    .queryAllByTestId('background-job')
    .map((row) => row.querySelector('[title]')!.textContent!.split('/')[1])

describe('BackgroundJobs', () => {
  it('totals what is at work, and heads each Batch with its counts and Cancel all', async () => {
    batches = [
      batch('b1', { stored: 1, running: 1, queued: 1 }),
      batch('b2', { held: 4 }, { caseName: 'Harbor Survey', heldSince: 'close' })
    ]
    show()
    const running = await group('Batch of 3 · Ferry Line')
    expect(screen.getByTestId('background-jobs-totals').textContent).toBe(
      '1 running · 1 waiting · 4 held'
    )
    expect(within(running).getByText('1 stored · 1 running · 1 waiting')).toBeTruthy()

    fireEvent.click(within(running).getByRole('button', { name: /^Cancel all/ }))
    await waitFor(() => expect(cancel).toHaveBeenCalledWith({ batchId: 'b1' }))
    expect(checkVpnWarning).not.toHaveBeenCalled()
  })

  it('heads a held Batch with Resume, and shows none of its rows until asked', async () => {
    batches = [batch('b1', { held: 4 }, { heldSince: 'close' })]
    jobs.b1 = ['h1', 'h2', 'h3', 'h4'].map((id) => job(id, 'held'))
    show()
    const held = await group('Batch of 4 · Ferry Line')
    expect(held.textContent).toContain('held since Birdbrain last closed')
    expect(held.textContent).toContain('Nothing is sent until you resume it.')
    expect(rowNames(held)).toEqual([])
    expect(listJobs).not.toHaveBeenCalled()

    fireEvent.click(within(held).getByRole('button', { name: 'Resume · Batch of 4 · Ferry Line' }))
    await waitFor(() => expect(resume).toHaveBeenCalledWith({ batchId: 'b1' }))
    expect(checkVpnWarning).toHaveBeenCalledWith({ caseId: 'case-a' }, 'site')

    fireEvent.click(within(held).getByRole('button', { name: /^Show all 4/ }))
    expect(actions(await rowOf('h2'))).toEqual(['Cancel'])
  })

  // An app that closed part way leaves one interrupted job beside the ones it holds.
  it('shows what ended badly in a held Batch, which its Resume does not run again', async () => {
    batches = [batch('b1', { failed: 1, held: 2 }, { heldSince: 'close' })]
    jobs.b1 = [job('f1', 'failed', { failureKind: 'interrupted' }), job('h1', 'held')]
    show()
    const held = await group('Batch of 3 · Ferry Line')
    await rowOf('f1')
    expect(rowNames(held)).toEqual(['f1'])
    expect(held.textContent).toContain('1 failed · 2 held')
  })

  it('offers each row the actions its state allows', async () => {
    batches = [batch('b1', { stored: 1, failed: 2, skipped: 1, cancelled: 1, running: 1 })]
    jobs.b1 = [
      job('stored', 'stored'),
      job('failed', 'failed', { failureKind: 'timeout', phase: 'loading' }),
      job('interrupted', 'failed', { failureKind: 'interrupted' }),
      job('skipped', 'skipped', { failureKind: 'excluded', error: 'Ignored by your rule */x' }),
      job('cancelled', 'cancelled', { error: 'Cancelled' }),
      job('running', 'running', { phase: 'pdf' })
    ]
    show()
    const allowed: Record<string, string[]> = {}
    for (const { jobId } of jobs.b1) allowed[jobId] = actions(await rowOf(jobId))
    expect(allowed).toEqual({
      stored: [],
      failed: ['Retry', 'Dismiss'],
      interrupted: ['Retry', 'Dismiss'],
      skipped: ['Dismiss'],
      cancelled: ['Retry', 'Dismiss'],
      running: ['Cancel']
    })
    const failed = await rowOf('failed')
    expect(within(failed).getByText('Failed: timed out while loading')).toBeTruthy()
    expect(within(failed).getByText('ferrylog.example/failed').getAttribute('title')).toBe(
      'https://ferrylog.example/failed'
    )
  })

  it('turns Cancel off while a job is stored, and says so', async () => {
    batches = [batch('b1', { running: 1 })]
    jobs.b1 = [job('r1', 'running', { phase: 'pdf' })]
    show()
    expect(actions(await rowOf('r1'))).toEqual(['Cancel'])
    act(() => push(job('r1', 'running', { phase: 'ingesting' })))
    const row = await rowOf('r1')
    expect(within(row).getByText('Saving · cannot be cancelled now')).toBeTruthy()
    expect(actions(row)).toEqual(['Cancel (off)'])
    fireEvent.click(within(row).getByRole('button'))
    await act(async () => {})
    expect(cancel).not.toHaveBeenCalled()
  })

  it('reads Cancelling until the running job has stopped', async () => {
    batches = [batch('b1', { running: 1 })]
    jobs.b1 = [job('r1', 'running')]
    show()
    const button = await screen.findByRole('button', { name: 'Cancel ferrylog.example/r1' })
    fireEvent.click(button)
    await waitFor(() => expect(cancel).toHaveBeenCalledWith({ jobId: 'r1' }))
    // Main has accepted the cancel and the queue was read again: the render is still winding down.
    await waitFor(() => expect(listJobs.mock.calls.length).toBeGreaterThan(1))
    await waitFor(async () => expect(actions(await rowOf('r1'))).toEqual(['Cancelling… (off)']))

    batches = [batch('b1', { cancelled: 1 }, ENDED)]
    jobs.b1 = [job('r1', 'cancelled', { error: 'Cancelled' })]
    act(() => push(jobs.b1[0]))
    await waitFor(async () => expect(actions(await rowOf('r1'))).toEqual(['Retry', 'Dismiss']))
  })

  // Its row stays in place through the retry, so what the cancel left behind must not count again.
  it('offers Cancel for a job that runs again after a cancel', async () => {
    batches = [batch('b1', { running: 1 })]
    jobs.b1 = [job('r1', 'running')]
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel ferrylog.example/r1' }))
    await waitFor(async () => expect(actions(await rowOf('r1'))).toEqual(['Cancelling… (off)']))

    const becomes = async (next: BackgroundJobView, expected: string[]) => {
      jobs.b1 = [next]
      act(() => push(next))
      await waitFor(async () => expect(actions(await rowOf('r1'))).toEqual(expected))
    }
    await becomes(job('r1', 'cancelled'), ['Retry', 'Dismiss'])
    await becomes(job('r1', 'running', { attempts: 2 }), ['Cancel'])
  })

  // Until then the button stands over a row that is out of date, and a second press would act on it.
  it.each([
    ['Cancel', { queued: 1 }, job('j1', 'queued'), 'Cancel ferrylog.example/j1', cancel],
    ['Cancel all', { queued: 1 }, job('j1', 'queued'), /^Cancel all/, cancel],
    ['Dismiss', { failed: 1 }, job('j1', 'failed'), 'Dismiss ferrylog.example/j1', dismiss],
    ['Retry', { failed: 1 }, job('j1', 'failed'), 'Retry ferrylog.example/j1', retry],
    ['Retry failed', { failed: 1 }, job('j1', 'failed'), /^Retry 1 failed/, retry],
    ['Resume', { held: 1 }, job('j1', 'held'), /^Resume/, resume]
  ])('keeps %s off until the queue is read again', async (_, counts, row, name, call) => {
    batches = [batch('b1', counts, 'failed' in counts ? ENDED : {})]
    jobs.b1 = [row]
    show()
    await rowOf('j1')
    const button = screen.getByRole('button', { name })
    let answer = () => {}
    listJobs.mockImplementation(() => new Promise((resolve) => (answer = () => resolve(jobs.b1))))
    const reads = listJobs.mock.calls.length

    fireEvent.click(button)
    await waitFor(() => expect(listJobs.mock.calls.length).toBeGreaterThan(reads))
    // The call itself has answered. Give a button that waits only for it the time to come back.
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)))
    expect(button.getAttribute('aria-disabled')).toBe('true')
    const others = within(await rowOf('j1')).queryAllByRole('button')
    if (row.state === 'failed' && typeof name === 'string') {
      expect(others.map((other) => other.getAttribute('aria-disabled'))).toEqual(['true', 'true'])
    }
    fireEvent.click(button)
    await act(async () => {})
    expect(call).toHaveBeenCalledTimes(1)

    await act(async () => answer())
    await waitFor(() => expect(button.hasAttribute('aria-disabled')).toBe(false))
  })

  it('says that a cancel was refused, and leaves the row to end by itself', async () => {
    const warn = vi.spyOn(notify, 'warn').mockImplementation(() => {})
    cancel.mockResolvedValue({ cancelled: 0, refused: 1 })
    batches = [batch('b1', { running: 1 })]
    jobs.b1 = [job('r1', 'running', { phase: 'pdf' })]
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel ferrylog.example/r1' }))
    await waitFor(() => expect(warn).toHaveBeenCalledWith('Cancel refused: already saving'))
    await waitFor(async () => expect(actions(await rowOf('r1'))).toEqual(['Cancel']))
    warn.mockRestore()
  })

  it('retries one job past the VPN warning, and dismisses one without it', async () => {
    batches = [batch('b1', { failed: 2 }, ENDED)]
    jobs.b1 = [job('f1', 'failed'), job('f2', 'failed')]
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss ferrylog.example/f1' }))
    await waitFor(() => expect(dismiss).toHaveBeenCalledWith({ jobId: 'f1' }))
    expect(checkVpnWarning).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Retry ferrylog.example/f2' }))
    await waitFor(() => expect(retry).toHaveBeenCalledWith({ jobId: 'f2' }))
    expect(checkVpnWarning).toHaveBeenCalledWith({ caseId: 'case-a' }, 'site')
  })

  it('retries only the failed jobs of an ended Batch, with one warning', async () => {
    batches = [batch('b1', { failed: 2, cancelled: 1 }, { ...ENDED, kind: 'recapture' })]
    show()
    const ended = await group('Recapture · Ferry Line')
    // Its rows are all in view, so no counts stand beside the end.
    await waitFor(() =>
      expect(ended.textContent).toMatch(
        /^Recapture · Ferry Lineended Dec 29.* \d\d:12Retry 2 failed$/
      )
    )
    expect(within(ended).queryByRole('button', { name: /^Cancel all/ })).toBeNull()
    fireEvent.click(within(ended).getByRole('button', { name: /^Retry 2 failed/ }))
    await waitFor(() => expect(retry).toHaveBeenCalledWith({ batchId: 'b1', failedOnly: true }))
    expect(checkVpnWarning).toHaveBeenCalledTimes(1)
  })

  it('folds a long Batch to its first rows of interest, behind Show all', async () => {
    batches = [batch('b1', { stored: 5, running: 1, queued: 4 })]
    jobs.b1 = [
      ...[1, 2, 3, 4, 5].map((n) => job(`s${n}`, 'stored')),
      job('r1', 'running'),
      ...[1, 2, 3, 4].map((n) => job(`q${n}`, 'queued'))
    ]
    show()
    const long = await group('Batch of 10 · Ferry Line')
    await rowOf('r1')
    expect(rowNames(long)).toEqual(['r1', 'q1', 'q2', 'q3'])

    const toggle = within(long).getByRole('button', { name: /^Show all 10/ })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle)
    expect(rowNames(long)).toHaveLength(10)
    fireEvent.click(within(long).getByRole('button', { name: /^Show fewer/ }))
    expect(rowNames(long)).toHaveLength(4)
  })

  // Main has no limit on a Batch, and a read of its rows is whole.
  it('asks only for the counts of a very long Batch until Show all, then draws it in parts', async () => {
    const total = ROWS_AT_ONCE + 20
    batches = [batch('b1', { stored: total }, ENDED)]
    jobs.b1 = Array.from({ length: total }, (_, i) => job(`s${i}`, 'stored'))
    show()
    const long = await group(`Batch of ${total} · Ferry Line`)
    expect(long.textContent).toContain(`${total} stored · ended Dec 29`)
    expect(listJobs).not.toHaveBeenCalled()

    fireEvent.click(within(long).getByRole('button', { name: /^Show all/ }))
    fireEvent.click(await within(long).findByText('Show 20 more'))
    expect(rowNames(long)).toHaveLength(total)
    expect(within(long).queryByText(/ more$/)).toBeNull()
  })

  it('follows the jobs as they change, with a new place for one that waits', async () => {
    batches = [batch('b1', { running: 1, queued: 1 })]
    jobs.b1 = [
      job('r1', 'running'),
      job('q1', 'queued', { place: { site: 'ferrylog.example', ahead: 1 } })
    ]
    show()
    await screen.findByText('Waiting for ferrylog.example · 1 ahead on this site')

    batches = [batch('b1', { stored: 1, queued: 1 })]
    jobs.b1 = [job('r1', 'stored'), job('q1', 'queued', { place: { inLine: 1 } })]
    act(() => push(jobs.b1[0]))
    await screen.findByText('Waiting · 1st in line')
    expect(screen.getByText('1 stored · 1 waiting')).toBeTruthy()
  })

  // #683: a list that could not be read is not an empty one.
  it('says when the Batches or the rows of one could not be read, with a Retry', async () => {
    listBatches.mockRejectedValueOnce(new Error('database is locked'))
    listJobs.mockRejectedValueOnce(new Error('disk I/O error'))
    batches = [batch('b1', { failed: 1 }, ENDED)]
    jobs.b1 = [job('f1', 'failed')]
    show()
    const failed = await screen.findByTestId('read-failed')
    expect(failed.textContent).toContain('Failed to load background jobs: database is locked')
    expect(screen.queryByText('No background jobs.')).toBeNull()

    fireEvent.click(within(failed).getByRole('button', { name: 'Retry' }))
    const rows = await screen.findByText(/Failed to load this Batch: disk I\/O error/)
    fireEvent.click(within(rows.parentElement!).getByRole('button', { name: 'Retry' }))
    await rowOf('f1')
    expect(screen.queryByTestId('read-failed')).toBeNull()
  })

  it('says so when an empty list could not be read again', async () => {
    show()
    await screen.findByText('No background jobs.')
    listBatches.mockRejectedValue(new Error('database is locked'))
    act(() => push(job('q1', 'queued')))
    await screen.findByText(/Failed to load background jobs/)
    expect(screen.queryByText('No background jobs.')).toBeNull()
  })

  it('keeps focus in the list when the button that was pressed goes away', async () => {
    batches = [batch('b1', { failed: 2 }, ENDED)]
    jobs.b1 = [job('f1', 'failed'), job('f2', 'failed')]
    show()
    const button = await screen.findByRole('button', { name: 'Dismiss ferrylog.example/f1' })
    button.focus()
    batches = [batch('b1', { failed: 1 }, ENDED)]
    jobs.b1 = [jobs.b1[1]]
    fireEvent.click(button)
    await waitFor(() => expect(screen.queryByText('ferrylog.example/f1')).toBeNull())
    // The row that took its place.
    const next = await rowOf('f2')
    await waitFor(() => expect(document.activeElement).toBe(next))

    within(next)
      .getByRole('button', { name: /^Dismiss/ })
      .focus()
    batches = []
    fireEvent.click(document.activeElement!)
    await screen.findByText('No background jobs.')
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('region', { name: 'Background Jobs' }))
    )
  })
})
