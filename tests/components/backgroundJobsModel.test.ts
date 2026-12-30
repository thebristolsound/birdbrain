import { describe, it, expect } from 'vitest'
import type { BackgroundBatch, BackgroundJobState, BackgroundJobView } from '@shared/ipc'
import {
  addressText,
  batchEndText,
  batchTitle,
  countsText,
  endedText,
  jobLine,
  orderBatches,
  previewJobs,
  sumCounts
} from '@renderer/components/status/backgroundJobsModel'

// Main's own sentences, copied because a component test cannot import from main: `recapture.ts`
// stores the first two, and `blockedSkipReason` in `exclusionPolicy.ts` writes the third.
const INTERRUPTED_JOB_ERROR = 'Birdbrain closed while this job was running'
const QUEUE_STOPPED_JOB_ERROR = 'The background queue stopped while this job was running'
const IGNORED_BY_ADMIN_RULE = 'Ignored by your rule */admin'

const NONE: Record<BackgroundJobState, number> = {
  queued: 0,
  held: 0,
  running: 0,
  stored: 0,
  skipped: 0,
  failed: 0,
  cancelled: 0
}

const batch = (
  batchId: string,
  counts: Partial<Record<BackgroundJobState, number>>,
  rest: Partial<BackgroundBatch> = {}
): BackgroundBatch => ({
  batchId,
  caseId: 'case-a',
  caseName: 'Ferry Line',
  kind: 'pasted',
  counts: { ...NONE, ...counts },
  ...rest
})

const job = (
  state: BackgroundJobState,
  rest: Partial<BackgroundJobView> = {}
): BackgroundJobView => ({
  jobId: `job-${state}`,
  batchId: 'b',
  caseId: 'case-a',
  url: 'https://ferrylog.example/crew',
  state,
  attempts: 1,
  queuedAt: '2026-12-30T10:00:00.000Z',
  ...rest
})

const text = (view: BackgroundJobView, heldSince?: 'close' | 'restore') =>
  jobLine(view, heldSince).text

// Frames 3 and 5 of the accepted drawing in #2124 give the words.
describe('jobLine', () => {
  it('tells a job behind its busy site from one waiting in line', () => {
    const behind = job('queued', { place: { site: 'ferrylog.example', ahead: 6 } })
    expect(text(behind)).toBe('Waiting for ferrylog.example · 6 ahead on this site')
    const inLine = [1, 2, 3, 4, 9, 11, 12, 13, 21, 22, 103, 111, 1012].map((place) =>
      text(job('queued', { place: { inLine: place } }))
    )
    expect(inLine).toEqual(
      '1st 2nd 3rd 4th 9th 11th 12th 13th 21st 22nd 103rd 111th 1012th'
        .split(' ')
        .map((place) => `Waiting · ${place} in line`)
    )
    expect(text(job('queued'))).toBe('Waiting')
  })

  it('says why a held job waits', () => {
    expect(text(job('held'), 'close')).toBe('Held since Birdbrain last closed')
    expect(text(job('held'), 'restore')).toBe('Held after a restore')
  })

  it('folds the seven phases into three, and says when a cancel comes too late', () => {
    const phases = [
      undefined,
      'loading',
      'settling',
      'scrolling',
      'artifacts',
      'transaction-record',
      'pdf',
      'ingesting'
    ] as const
    expect(phases.map((phase) => text(job('running', { phase })))).toEqual([
      'Loading',
      'Loading',
      'Loading',
      'Scrolling',
      'Saving',
      'Saving',
      'Saving',
      'Saving · cannot be cancelled now'
    ])
  })

  it('carries the warning of a stored job', () => {
    expect(text(job('stored'))).toBe('Stored')
    const warned = job('stored', {
      warning: 'This may be a sign-in page. The job used no Persona.'
    })
    expect(jobLine(warned)).toEqual({
      text: 'Stored with a warning: this may be a sign-in page. The job used no Persona.',
      mark: 'warning'
    })
  })

  it('names the rule, the Case or the refusal that skipped a job', () => {
    const skipped = (failureKind: string | undefined, error: string | undefined) => {
      const line = jobLine(job('skipped', { failureKind, error }))
      return [line.text, line.detail]
    }
    expect(skipped('excluded', IGNORED_BY_ADMIN_RULE)).toEqual([
      'Skipped: ignored by your rule */admin',
      undefined
    ])
    expect(skipped('case', 'Case is archived')).toEqual(['Skipped: Case is archived', undefined])
    expect(skipped('refused-address', 'Redirects to a private address')).toEqual([
      'Skipped: refused address',
      'Redirects to a private address'
    ])
    expect(skipped('link-source', 'Link source not found')).toEqual([
      'Skipped: link source refused',
      'Link source not found'
    ])
    expect(skipped('persona-gone', 'Mara was deleted, so this attempt was stopped.')).toEqual([
      'Skipped: Mara was deleted, so this attempt was stopped.',
      undefined
    ])
    expect(skipped(undefined, undefined)).toEqual(['Skipped', undefined])
  })

  it('names what failed, with the stored reason beneath', () => {
    const failed = (failureKind: string | undefined, rest: Partial<BackgroundJobView> = {}) => {
      const line = jobLine(job('failed', { failureKind, ...rest }))
      return [line.text, line.detail]
    }
    const error = 'Timed out after 120 s'
    expect(failed('timeout', { phase: 'settling', error })).toEqual([
      'Failed: timed out while loading',
      undefined
    ])
    expect(failed('timeout', { phase: 'scrolling', error })[0]).toBe(
      'Failed: timed out while scrolling'
    )
    expect(failed('timeout', { phase: 'pdf', error })[0]).toBe('Failed: timed out while saving')
    // A job that timed out in an earlier version has no phase.
    expect(failed('timeout', { error })[0]).toBe('Failed: timed out')
    expect(failed('render', { error: 'net::ERR_NAME_NOT_RESOLVED' })).toEqual([
      'Failed: could not render',
      'net::ERR_NAME_NOT_RESOLVED'
    ])
    expect(failed('ingest', { error: 'ENOSPC' })).toEqual(['Failed: could not store', 'ENOSPC'])
    expect(failed('link-source-error', { error: 'EIO' })).toEqual([
      'Failed: its link source could not be checked',
      'EIO'
    ])
    expect(failed(undefined, { error: 'Odd' })).toEqual(['Failed', 'Odd'])
  })

  it('reads an interrupted job apart from a page that failed, with the reason it stored', () => {
    const interrupted = (error: string) =>
      jobLine(job('failed', { failureKind: 'interrupted', error }))
    expect(interrupted(INTERRUPTED_JOB_ERROR)).toEqual({
      text: 'Interrupted: Birdbrain closed before it finished',
      mark: 'interrupted'
    })
    // The same kind covers a queue that stopped while the app stayed open.
    expect(interrupted(QUEUE_STOPPED_JOB_ERROR).text).toBe(
      `Interrupted: ${QUEUE_STOPPED_JOB_ERROR}`
    )
  })

  it('gives the reason of a job stopped by a deleted Persona, and not of an ordinary cancel', () => {
    expect(jobLine(job('cancelled', { error: 'Cancelled' }))).toEqual({
      text: 'Cancelled',
      mark: 'waiting'
    })
    const stopped = 'This job was stopped because Mara was being deleted.'
    expect(jobLine(job('cancelled', { error: stopped })).detail).toBe(stopped)
  })
})

describe('the Batch header', () => {
  it('names what queued the Batch and its Case', () => {
    const counts = { stored: 8, running: 2, queued: 15 }
    expect(batchTitle(batch('a', counts))).toBe('Batch of 25 · Ferry Line')
    expect(batchTitle(batch('a', counts, { kind: 'recapture' }))).toBe('Recapture · Ferry Line')
    expect(batchTitle(batch('a', { stored: 1 }, { kind: 'link' }))).toBe(
      'Capture link · Ferry Line'
    )
  })

  it('counts each state that has jobs, endings first', () => {
    expect(countsText({ ...NONE, stored: 8, running: 2, queued: 15 })).toBe(
      '8 stored · 2 running · 15 waiting'
    )
    expect(countsText({ ...NONE, held: 1, failed: 2, skipped: 3, cancelled: 4 })).toBe(
      '2 failed · 3 skipped · 4 cancelled · 1 held'
    )
    expect(countsText(NONE)).toBe('')
  })

  it('adds the counts of every Batch', () => {
    const sum = sumCounts([
      batch('a', { running: 1, queued: 3 }),
      batch('b', { queued: 2, held: 4 })
    ])
    expect(sum).toEqual({ ...NONE, running: 1, queued: 5, held: 4 })
  })

  it('gives the time a Batch ended, with the date on another day', () => {
    const now = new Date(2026, 11, 30, 15, 0).getTime()
    expect(endedText(new Date(2026, 11, 30, 9, 5).toISOString(), now)).toBe('ended 09:05')
    expect(endedText(new Date(2026, 11, 28, 22, 12).toISOString(), now)).toBe('ended Dec 28, 22:12')
    expect(endedText(new Date(2025, 11, 30, 9, 5).toISOString(), now)).toBe(
      'ended Dec 30, 2025, 09:05'
    )
  })

  it('puts held Batches first, then the ones at work, then the latest to end', () => {
    const order = orderBatches([
      batch('ended-first', { stored: 1 }, { endedAt: '2026-12-29T10:00:00.000Z' }),
      batch('at-work-1', { running: 1 }),
      batch('ended-last', { failed: 1 }, { endedAt: '2026-12-30T10:00:00.000Z' }),
      batch('at-work-2', { queued: 1 }),
      batch('held', { held: 1 }, { heldSince: 'close' })
    ])
    expect(order.map(({ batchId }) => batchId)).toEqual([
      'held',
      'at-work-1',
      'at-work-2',
      'ended-last',
      'ended-first'
    ])
  })
})

describe('batchEndText', () => {
  it('says how a Batch ended, in the words of frame 4', () => {
    expect(batchEndText(batch('a', { stored: 22, failed: 3 }))).toEqual({
      title: 'Batch of 25 ended with 3 failures',
      description:
        '22 stored in Ferry Line. The failures stay in Background Jobs until you retry or dismiss them.'
    })
  })

  it('reads right for one failure, nothing stored, and a Batch that was not pasted', () => {
    const { title, description } = batchEndText(batch('a', { failed: 1 }, { kind: 'recapture' }))
    expect(title).toBe('Recapture ended with 1 failure')
    expect(description).toBe(
      'None stored in Ferry Line. The failure stays in Background Jobs until you retry or dismiss it.'
    )
    expect(batchEndText(batch('a', { failed: 1 }, { kind: 'link' })).title).toBe(
      'Capture link ended with 1 failure'
    )
  })
})

describe('previewJobs', () => {
  const list = (...states: BackgroundJobState[]) =>
    states.map((state, i) => job(state, { jobId: `${i}` }))
  const ids = (jobs: BackgroundJobView[]) => jobs.map(({ jobId }) => jobId).join(' ')

  it('keeps what runs, then what failed, then what waits, in the order they were queued', () => {
    const jobs = list('stored', 'stored', 'running', 'cancelled', 'failed', 'queued', 'queued')
    expect(ids(previewJobs(jobs, 4))).toBe('2 4 5 6')
    expect(ids(previewJobs(jobs, 2))).toBe('2 4')
  })

  it('leaves held jobs out, which send nothing until their Batch resumes', () => {
    expect(ids(previewJobs(list('failed', 'held', 'held'), 4))).toBe('0')
  })
})

describe('addressText', () => {
  it('drops the scheme and a bare trailing slash', () => {
    expect(addressText('https://ferrylog.example/crew?id=2#top')).toBe(
      'ferrylog.example/crew?id=2#top'
    )
    expect(addressText('http://ferrylog.example/')).toBe('ferrylog.example')
    expect(addressText('https://ferrylog.example/crew/')).toBe('ferrylog.example/crew/')
  })
})
