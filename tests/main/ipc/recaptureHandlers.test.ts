import { beforeEach, describe, expect, it, vi } from 'vitest'
import { IpcFailure } from '@main/ipcWrap'
import type { IpcCaller } from '@main/ipc/handlers'
import type { Capture } from '@shared/types'

const getCapturesByIds = vi.hoisted(() => vi.fn())
vi.mock('@main/services/db/captureRepo', () => ({ getCapturesByIds }))

const { recaptureHandlers } = await import('@main/ipc/recaptureHandlers')

const caller: IpcCaller = { send: vi.fn() }

function fakeRecaptureService() {
  return {
    enqueue: vi.fn(() => ({ batchId: 'batch-1', queued: 1, skipped: [] })),
    enqueueLink: vi.fn(() => ({ batchId: 'batch-1', queued: 1, skipped: [] })),
    status: vi.fn(() => ({
      pending: 0,
      queued: 0,
      running: 0,
      held: 0,
      heldBatches: [],
      concurrency: 1,
      activeUrl: null
    })),
    listJobs: vi.fn(() => []),
    listBatches: vi.fn(() => []),
    resume: vi.fn(() => ({ resumed: 2 })),
    dismiss: vi.fn(() => ({ dismissed: 1 })),
    cancel: vi.fn(() => ({ cancelled: 3, refused: 1 })),
    retry: vi.fn(() => ({ retried: 2 }))
  }
}

function expectFailureCode(fn: () => unknown, code: string): void {
  try {
    fn()
    expect.unreachable(`Expected IpcFailure(${code})`)
  } catch (err) {
    expect(err).toBeInstanceOf(IpcFailure)
    expect(err).toMatchObject({ code })
  }
}

describe('recaptureHandlers', () => {
  beforeEach(() => {
    getCapturesByIds.mockReset()
  })

  it('recapture:enqueue fans urls out to jobs', () => {
    const service = fakeRecaptureService()
    const handlers = recaptureHandlers({ recaptureService: service as never })

    handlers['recapture:enqueue'](caller, {
      urls: ['https://a.com/', 'https://b.com/'],
      caseId: 'case-1',
      supersedesCaptureId: 'cap-9'
    })
    expect(service.enqueue).toHaveBeenCalledWith([
      { url: 'https://a.com/', caseId: 'case-1', supersedesCaptureId: 'cap-9' },
      { url: 'https://b.com/', caseId: 'case-1', supersedesCaptureId: 'cap-9' }
    ])
  })

  // ADR-0040: a payload naming a link source goes to the link route whole, so the queue
  // sees `urls` as sent and checks it against the link address itself.
  it('recapture:enqueue hands a Capture link payload to the link route', () => {
    const service = fakeRecaptureService()
    const handlers = recaptureHandlers({ recaptureService: service as never })
    const payload = {
      urls: ['https://a.com/page'],
      caseId: 'case-1',
      linkedFrom: { captureId: 'cap-1', linkHref: 'https://a.com/page' }
    }

    handlers['recapture:enqueue'](caller, payload)
    expect(service.enqueueLink).toHaveBeenCalledWith(payload)
    expect(service.enqueue).not.toHaveBeenCalled()
  })

  it('recapture:enqueue rejects malformed payloads without reaching the service', () => {
    const service = fakeRecaptureService()
    const handlers = recaptureHandlers({ recaptureService: service as never })

    for (const payload of [undefined, {}, { caseId: 'case-1' }, { urls: 'not-an-array' }]) {
      expectFailureCode(
        () => handlers['recapture:enqueue'](caller, payload as never),
        'INVALID_RECAPTURE_PAYLOAD'
      )
    }
    expect(service.enqueue).not.toHaveBeenCalled()
  })

  // Missing input fails: an absent link is a first-time capture, but a link that is present
  // and names nothing would be signed as `supersedesCaptureId: ''`.
  it('recapture:enqueue refuses a recapture link that names no Capture, queueing nothing', () => {
    const service = fakeRecaptureService()
    const handlers = recaptureHandlers({ recaptureService: service as never })
    const urls = ['https://a.com/page']
    const linkedFrom = { captureId: 'cap-1', linkHref: 'https://a.com/page' }

    for (const payload of [
      { urls, caseId: 'case-1', supersedesCaptureId: '' },
      { urls, caseId: 'case-1', supersedesCaptureId: '   ' },
      { urls, caseId: 'case-1', supersedesCaptureId: null },
      { urls, caseId: 'case-1', supersedesCaptureId: 42 },
      { urls, caseId: 'case-1', supersedesCaptureId: '', linkedFrom }
    ]) {
      expectFailureCode(
        () => handlers['recapture:enqueue'](caller, payload as never),
        'INVALID_RECAPTURE_LINK'
      )
    }
    expect(service.enqueue).not.toHaveBeenCalled()
    expect(service.enqueueLink).not.toHaveBeenCalled()
  })

  // #2404: one Persona id covers every job of the call, and only the two enqueue channels read it.
  it('recapture:enqueue hands the Persona id to the queue beside the jobs', () => {
    const service = fakeRecaptureService()
    const handlers = recaptureHandlers({ recaptureService: service as never })

    handlers['recapture:enqueue'](caller, {
      urls: ['https://a.com/', 'https://b.com/'],
      caseId: 'case-1',
      personaId: 'persona-1'
    })
    expect(service.enqueue).toHaveBeenCalledWith(
      [
        { url: 'https://a.com/', caseId: 'case-1', supersedesCaptureId: undefined },
        { url: 'https://b.com/', caseId: 'case-1', supersedesCaptureId: undefined }
      ],
      { personaId: 'persona-1' }
    )
  })

  it('recapture:enqueue hands a Persona id with a link source to the link route', () => {
    const service = fakeRecaptureService()
    const handlers = recaptureHandlers({ recaptureService: service as never })
    const payload = {
      urls: ['https://a.com/page'],
      caseId: 'case-1',
      linkedFrom: { captureId: 'cap-1', linkHref: 'https://a.com/page' },
      personaId: 'persona-1'
    }

    handlers['recapture:enqueue'](caller, payload)
    expect(service.enqueueLink).toHaveBeenCalledWith(payload)
    expect(service.enqueue).not.toHaveBeenCalled()
  })

  it('recapture:enqueueCaptures hands the Persona id to the queue for every Capture', () => {
    const service = fakeRecaptureService()
    const handlers = recaptureHandlers({ recaptureService: service as never })
    getCapturesByIds.mockReturnValue([
      { id: 'cap-1', caseId: 'case-1', url: 'https://example.com/1' },
      { id: 'cap-2', caseId: 'case-1', url: 'https://example.com/2' }
    ] as Capture[])

    handlers['recapture:enqueueCaptures'](caller, {
      caseId: 'case-1',
      captureIds: ['cap-1', 'cap-2'],
      personaId: 'persona-1'
    })
    expect(service.enqueue).toHaveBeenCalledWith(
      [
        { url: 'https://example.com/1', caseId: 'case-1', supersedesCaptureId: 'cap-1' },
        { url: 'https://example.com/2', caseId: 'case-1', supersedesCaptureId: 'cap-2' }
      ],
      { personaId: 'persona-1' }
    )
  })

  it('both enqueue channels refuse a Persona id that is not a non-empty string, queueing nothing', () => {
    const service = fakeRecaptureService()
    const handlers = recaptureHandlers({ recaptureService: service as never })
    getCapturesByIds.mockReturnValue([
      { id: 'cap-1', caseId: 'case-1', url: 'https://example.com/1' }
    ] as Capture[])

    for (const personaId of ['', 42, null, { id: 'persona-1' }]) {
      expectFailureCode(
        () =>
          handlers['recapture:enqueue'](caller, {
            urls: ['https://a.com/'],
            caseId: 'case-1',
            personaId: personaId as never
          }),
        'INVALID_RECAPTURE_PAYLOAD'
      )
      expectFailureCode(
        () =>
          handlers['recapture:enqueueCaptures'](caller, {
            caseId: 'case-1',
            captureIds: ['cap-1'],
            personaId: personaId as never
          }),
        'INVALID_RECAPTURE_PAYLOAD'
      )
    }
    expect(service.enqueue).not.toHaveBeenCalled()
    expect(service.enqueueLink).not.toHaveBeenCalled()
  })

  it('recapture:enqueueCaptures refuses cross-case ids and a Capture whose id is blank', () => {
    const service = fakeRecaptureService()
    const handlers = recaptureHandlers({ recaptureService: service as never })

    getCapturesByIds.mockReturnValueOnce([
      { id: 'cap-other', caseId: 'case-2', url: 'https://example.com/other' }
    ] as Capture[])
    expectFailureCode(
      () =>
        handlers['recapture:enqueueCaptures'](caller, {
          caseId: 'case-1',
          captureIds: ['cap-other']
        }),
      'BATCH_CROSS_CASE'
    )

    getCapturesByIds.mockReturnValueOnce([
      { id: 'cap-1', caseId: 'case-1', url: 'https://example.com/1' },
      { id: '   ', caseId: 'case-1', url: 'https://example.com/blank' }
    ] as Capture[])
    expectFailureCode(
      () =>
        handlers['recapture:enqueueCaptures'](caller, {
          caseId: 'case-1',
          captureIds: ['cap-1', '   ']
        }),
      'INVALID_RECAPTURE_LINK'
    )
    expect(service.enqueue).not.toHaveBeenCalled()
  })

  it('recapture:queueStatus reads the service status', () => {
    const service = fakeRecaptureService()
    const handlers = recaptureHandlers({ recaptureService: service as never })

    expect(handlers['recapture:queueStatus'](caller)).toEqual({
      pending: 0,
      queued: 0,
      running: 0,
      held: 0,
      heldBatches: [],
      concurrency: 1,
      activeUrl: null
    })
    expect(service.status).toHaveBeenCalledTimes(1)
  })

  it('recapture:listJobs takes a Case or a Batch, never both or neither', () => {
    const service = fakeRecaptureService()
    const handlers = recaptureHandlers({ recaptureService: service as never })

    handlers['recapture:listJobs'](caller, { caseId: 'case-1' })
    handlers['recapture:listJobs'](caller, { batchId: 'batch-1' })
    expect(service.listJobs.mock.calls).toEqual([[{ caseId: 'case-1' }], [{ batchId: 'batch-1' }]])

    for (const query of [undefined, {}, { caseId: 'c', batchId: 'b' }, { caseId: 7 }]) {
      expectFailureCode(
        () => handlers['recapture:listJobs'](caller, query as never),
        'INVALID_RECAPTURE_PAYLOAD'
      )
    }
    expect(service.listJobs).toHaveBeenCalledTimes(2)
  })

  it('recapture:listBatches reads every Batch', () => {
    const service = fakeRecaptureService()
    const handlers = recaptureHandlers({ recaptureService: service as never })

    expect(handlers['recapture:listBatches'](caller)).toEqual([])
    expect(service.listBatches).toHaveBeenCalledTimes(1)
  })

  it('recapture:resume hands the Batch id to the queue', () => {
    const service = fakeRecaptureService()
    const handlers = recaptureHandlers({ recaptureService: service as never })

    expect(handlers['recapture:resume'](caller, { batchId: 'batch-1' })).toEqual({ resumed: 2 })
    expect(service.resume).toHaveBeenCalledWith('batch-1')

    for (const payload of [undefined, {}, { batchId: '' }, 'batch-1']) {
      expectFailureCode(
        () => handlers['recapture:resume'](caller, payload as never),
        'INVALID_RECAPTURE_PAYLOAD'
      )
    }
    expect(service.resume).toHaveBeenCalledTimes(1)
  })

  it('recapture:dismiss takes a job or a Batch, never both or neither', () => {
    const service = fakeRecaptureService()
    const handlers = recaptureHandlers({ recaptureService: service as never })

    handlers['recapture:dismiss'](caller, { jobId: 'job-1' })
    handlers['recapture:dismiss'](caller, { batchId: 'batch-1' })
    expect(service.dismiss.mock.calls).toEqual([[{ jobId: 'job-1' }], [{ batchId: 'batch-1' }]])

    for (const target of [null, {}, { jobId: 'j', batchId: 'b' }]) {
      expectFailureCode(
        () => handlers['recapture:dismiss'](caller, target as never),
        'INVALID_RECAPTURE_PAYLOAD'
      )
    }
    expect(service.dismiss).toHaveBeenCalledTimes(2)
  })

  it.each([
    { channel: 'recapture:cancel', method: 'cancel', result: { cancelled: 3, refused: 1 } },
    { channel: 'recapture:retry', method: 'retry', result: { retried: 2 } }
  ] as const)(
    '$channel takes a job or a Batch, never both or neither',
    ({ channel, method, result }) => {
      const service = fakeRecaptureService()
      const handlers = recaptureHandlers({ recaptureService: service as never })

      expect(handlers[channel](caller, { jobId: 'job-1' })).toEqual(result)
      handlers[channel](caller, { batchId: 'batch-1' })
      expect(service[method].mock.calls).toEqual([[{ jobId: 'job-1' }], [{ batchId: 'batch-1' }]])

      for (const target of [
        undefined,
        null,
        'job-1',
        {},
        { jobId: '' },
        { batchId: 7 },
        { jobId: 'j', batchId: 'b' }
      ]) {
        expectFailureCode(
          () => handlers[channel](caller, target as never),
          'INVALID_RECAPTURE_PAYLOAD'
        )
      }
      expect(service[method]).toHaveBeenCalledTimes(2)
    }
  )

  it('recapture:retry takes a Batch with only its failed jobs, and refuses a flag it cannot read', () => {
    const service = fakeRecaptureService()
    const handlers = recaptureHandlers({ recaptureService: service as never })

    handlers['recapture:retry'](caller, { batchId: 'batch-1', failedOnly: true })
    handlers['recapture:retry'](caller, { batchId: 'batch-1', failedOnly: false })
    expect(service.retry.mock.calls).toEqual([
      [{ batchId: 'batch-1', failedOnly: true }],
      [{ batchId: 'batch-1' }]
    ])

    for (const target of [
      { batchId: 'batch-1', failedOnly: 'yes' },
      { batchId: 'batch-1', failedOnly: null },
      { jobId: 'job-1', failedOnly: true }
    ]) {
      expectFailureCode(
        () => handlers['recapture:retry'](caller, target as never),
        'INVALID_RECAPTURE_PAYLOAD'
      )
    }
    expect(service.retry).toHaveBeenCalledTimes(2)
  })
})
