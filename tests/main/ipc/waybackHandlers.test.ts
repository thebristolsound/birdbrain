import { beforeEach, describe, expect, it, vi } from 'vitest'
import { IpcFailure } from '@main/ipcWrap'
import type { IpcCaller } from '@main/ipc/handlers'
import type { Capture, WaybackRef } from '@shared/types'

const captureRepo = vi.hoisted(() => ({ getCapture: vi.fn() }))
const waybackRefRepo = vi.hoisted(() => ({
  listWaybackRefs: vi.fn(),
  listWaybackRefsForCase: vi.fn(),
  createWaybackRef: vi.fn(),
  deleteWaybackRef: vi.fn()
}))
const lookupSnapshots = vi.hoisted(() => vi.fn())
const currentEgress = vi.hoisted(() => vi.fn(() => ({ kind: 'direct' as const })))
const egressFetch = vi.hoisted(() => vi.fn())

vi.mock('@main/services/db/captureRepo', () => captureRepo)
vi.mock('@main/services/db/waybackRefRepo', () => waybackRefRepo)
vi.mock('@main/services/egress', () => ({ currentEgress, egressFetch }))
vi.mock('@main/services/waybackMachine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@main/services/waybackMachine')>()
  return { ...actual, lookupSnapshots }
})
vi.mock('@main/services/waybackLinkCheck', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@main/services/waybackLinkCheck')>()
  return {
    ...actual,
    lookupLinkSnapshots: vi.fn(actual.lookupLinkSnapshots),
    runLinkBatch: vi.fn((run: Parameters<typeof actual.runLinkBatch>[0]) =>
      actual.runLinkBatch({ ...run, pauseMs: 0 })
    )
  }
})

const { lookupLinkSnapshots, runLinkBatch } = await import('@main/services/waybackLinkCheck')
const { waybackHandlers } = await import('@main/ipc/waybackHandlers')

const DIRECT = { kind: 'direct' } as const
const EMPTY = { snapshots: [], closestIndex: null, checkedAt: '2026-10-26T00:00:00.000Z' }
const STORED_CAPTURE = {
  id: 'cap-1',
  caseId: 'case-1',
  url: 'https://news.example/story',
  title: 'Story',
  hash: 'h',
  timestamp: '2026-08-01T12:00:00.000Z',
  format: 'mhtml'
} as Capture

function makeCaller() {
  const send = vi.fn()
  const listeners = new Set<() => void>()
  const caller: IpcCaller = {
    send,
    onLeave: (stop) => {
      listeners.add(stop)
      return () => {
        listeners.delete(stop)
      }
    }
  }
  const leave = () => {
    for (const fn of [...listeners]) fn()
  }
  return { send, caller, leave, listenerCount: () => listeners.size }
}

const sites = (n: number) => Array.from({ length: n }, (_, i) => `https://site${i}.example/`)

describe('waybackHandlers', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    currentEgress.mockReturnValue(DIRECT)
    captureRepo.getCapture.mockReturnValue(STORED_CAPTURE)
  })

  it('wayback:lookup reads the Capture URL and calls lookupSnapshots through egressFetch', async () => {
    const handlers = waybackHandlers()
    const { caller } = makeCaller()
    lookupSnapshots.mockResolvedValueOnce({
      snapshots: [
        {
          timestamp: '2020-01-15T12:00:00.000Z',
          snapshotUrl: 'https://web.archive.org/web/20200115120000/https://news.example/story',
          originalUrl: 'https://news.example/story',
          statusCode: 200
        }
      ],
      closestIndex: 0,
      checkedAt: '2026-06-30T00:00:00.000Z'
    })

    const result = await handlers['wayback:lookup'](caller, 'cap-1')
    expect(lookupSnapshots).toHaveBeenCalledWith(
      'https://news.example/story',
      '2026-08-01T12:00:00.000Z',
      { fetchImpl: egressFetch }
    )
    expect(result.closestIndex).toBe(0)
  })

  describe('wayback:lookupLink', () => {
    it('looks the link up against the stored page, through Egress, asking for 20', async () => {
      const handlers = waybackHandlers()
      const { caller } = makeCaller()
      lookupSnapshots.mockResolvedValueOnce(EMPTY)

      const result = await handlers['wayback:lookupLink'](caller, {
        captureId: 'cap-1',
        url: 'https://elsewhere.example/a'
      })
      expect(result).toEqual({ ...EMPTY, countIsMinimum: false })
      expect(lookupLinkSnapshots).toHaveBeenCalledExactlyOnceWith(
        'https://elsewhere.example/a',
        '2026-08-01T12:00:00.000Z',
        egressFetch
      )
      expect(lookupSnapshots).toHaveBeenCalledExactlyOnceWith(
        'https://elsewhere.example/a',
        '2026-08-01T12:00:00.000Z',
        { fetchImpl: expect.any(Function), limit: 20 }
      )
    })

    it.each([
      ['http://127.0.0.1/admin', 'Points at a loopback address'],
      ['http://192.168.1.1/', 'Points at a private address'],
      ['http://intranet/', 'Points at a private network'],
      ['http://printer.local/', 'Points at a private network'],
      ['http://wiki../', 'Points at a private network'],
      ['mailto:someone@example.com', 'Not a web address'],
      ['javascript:alert(1)', 'Not a web address']
    ])('refuses %s without contacting archive.org', async (url, reason) => {
      const handlers = waybackHandlers()
      const { caller } = makeCaller()

      await expect(
        handlers['wayback:lookupLink'](caller, { captureId: 'cap-1', url })
      ).rejects.toMatchObject({ message: reason, code: 'WAYBACK_LINK_REFUSED' })
      expect(lookupLinkSnapshots).not.toHaveBeenCalled()
      expect(lookupSnapshots).not.toHaveBeenCalled()
    })

    it('rejects an unknown Capture without contacting archive.org', async () => {
      const handlers = waybackHandlers()
      const { caller } = makeCaller()
      captureRepo.getCapture.mockReturnValueOnce(undefined)

      await expect(
        handlers['wayback:lookupLink'](caller, {
          captureId: 'no-such-capture',
          url: 'https://elsewhere.example/a'
        })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' })
      expect(lookupSnapshots).not.toHaveBeenCalled()
    })

    it.each([[null], ['https://elsewhere.example/a'], [{ captureId: 'x' }], [{ url: 'x' }]])(
      'rejects malformed payload %j without contacting archive.org',
      async (payload) => {
        const handlers = waybackHandlers()
        const { caller } = makeCaller()

        await expect(
          handlers['wayback:lookupLink'](caller, payload as never)
        ).rejects.toMatchObject({ code: 'INVALID_WAYBACK_LINK_PAYLOAD' })
        expect(lookupSnapshots).not.toHaveBeenCalled()
      }
    )

    it('reports a failed lookup with its message', async () => {
      const handlers = waybackHandlers()
      const { caller } = makeCaller()
      lookupSnapshots.mockRejectedValueOnce(new Error('Wayback CDX responded 503 Unavailable'))

      await expect(
        handlers['wayback:lookupLink'](caller, {
          captureId: 'cap-1',
          url: 'https://elsewhere.example/a'
        })
      ).rejects.toMatchObject({
        message: 'Wayback CDX responded 503 Unavailable',
        code: 'WAYBACK_LOOKUP_FAILED'
      })
    })
  })

  describe('wayback:lookupLinks', () => {
    it('sends the confirmed list through Egress and reports progress per Capture', async () => {
      const handlers = waybackHandlers()
      const { caller, send } = makeCaller()
      lookupSnapshots.mockResolvedValueOnce(EMPTY).mockResolvedValueOnce(EMPTY)

      const res = await handlers['wayback:lookupLinks'](caller, {
        captureId: 'cap-1',
        urls: ['https://a.example/', 'https://b.example/'],
        egress: DIRECT
      })
      expect(res).toEqual({ answered: 2, failed: 0, notChecked: 0, stopped: null })
      expect(runLinkBatch).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          urls: ['https://a.example/', 'https://b.example/'],
          pageCapturedAt: '2026-08-01T12:00:00.000Z',
          fetchImpl: egressFetch
        })
      )
      expect(send.mock.calls).toEqual([
        [
          'event:waybackLinkProgress',
          { captureId: 'cap-1', url: 'https://a.example/', state: 'checking' }
        ],
        [
          'event:waybackLinkProgress',
          {
            captureId: 'cap-1',
            url: 'https://a.example/',
            state: 'answered',
            result: { ...EMPTY, countIsMinimum: false }
          }
        ],
        [
          'event:waybackLinkProgress',
          { captureId: 'cap-1', url: 'https://b.example/', state: 'checking' }
        ],
        [
          'event:waybackLinkProgress',
          {
            captureId: 'cap-1',
            url: 'https://b.example/',
            state: 'answered',
            result: { ...EMPTY, countIsMinimum: false }
          }
        ]
      ])
    })

    it('sends a list of 50 and refuses 51 before reading entries', async () => {
      const handlers = waybackHandlers()
      const { caller } = makeCaller()
      vi.mocked(runLinkBatch).mockResolvedValueOnce({
        answered: 0,
        failed: 0,
        notChecked: 0,
        stopped: null
      })

      await handlers['wayback:lookupLinks'](caller, {
        captureId: 'cap-1',
        urls: sites(50),
        egress: DIRECT
      })
      expect(vi.mocked(runLinkBatch).mock.calls[0][0].urls).toHaveLength(50)

      for (const urls of [sites(51), Array.from({ length: 51 }, () => 1)]) {
        await expect(
          handlers['wayback:lookupLinks'](caller, {
            captureId: 'cap-1',
            urls: urls as string[],
            egress: DIRECT
          })
        ).rejects.toMatchObject({
          message: 'A Wayback batch sends at most 50 addresses',
          code: 'WAYBACK_BATCH_TOO_LARGE'
        })
      }
      expect(runLinkBatch).toHaveBeenCalledTimes(1)
    })

    it.each([
      ['http://ex ample.com/', 'Not a web address: http://ex ample.com/'],
      ['http://intranet/', 'Points at a private network: http://intranet/'],
      ['http://127.0.0.1/admin', 'Points at a loopback address: http://127.0.0.1/admin']
    ])('refuses the whole list when main refuses %s', async (bad, error) => {
      const handlers = waybackHandlers()
      const { caller } = makeCaller()

      await expect(
        handlers['wayback:lookupLinks'](caller, {
          captureId: 'cap-1',
          urls: [...sites(49), bad],
          egress: DIRECT
        })
      ).rejects.toMatchObject({ message: error, code: 'WAYBACK_LINK_REFUSED' })
      expect(runLinkBatch).not.toHaveBeenCalled()
    })

    it('refuses a duplicate address and refuses a changed Egress route', async () => {
      const handlers = waybackHandlers()
      const { caller } = makeCaller()

      await expect(
        handlers['wayback:lookupLinks'](caller, {
          captureId: 'cap-1',
          urls: ['https://a.example/', 'https://b.example/', 'https://a.example/'],
          egress: DIRECT
        })
      ).rejects.toMatchObject({
        message: 'The batch lists an address twice',
        code: 'WAYBACK_LINK_REFUSED'
      })

      await expect(
        handlers['wayback:lookupLinks'](caller, {
          captureId: 'cap-1',
          urls: ['https://a.example/'],
          egress: { kind: 'proxy', proxyUrl: 'socks5://127.0.0.1:1080', label: '' }
        })
      ).rejects.toMatchObject({
        message: 'The Egress is no longer the one you confirmed, so nothing was sent.',
        code: 'WAYBACK_EGRESS_CHANGED'
      })
      expect(runLinkBatch).not.toHaveBeenCalled()
    })

    it('runs one batch at a time, and cancels before the next request', async () => {
      const handlers = waybackHandlers()
      const { caller } = makeCaller()
      let answer: (value: unknown) => void = () => {}
      lookupSnapshots.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))

      const running = handlers['wayback:lookupLinks'](caller, {
        captureId: 'cap-1',
        urls: ['https://a.example/', 'https://b.example/'],
        egress: DIRECT
      })
      await vi.waitFor(() => expect(lookupSnapshots).toHaveBeenCalledOnce())

      await expect(
        handlers['wayback:lookupLinks'](caller, {
          captureId: 'cap-1',
          urls: ['https://c.example/'],
          egress: DIRECT
        })
      ).rejects.toMatchObject({ code: 'WAYBACK_BATCH_RUNNING' })

      expect(handlers['wayback:cancelLookupLinks'](caller, 'another-capture')).toBe(false)
      expect(handlers['wayback:cancelLookupLinks'](caller, 'cap-1')).toBe(true)

      answer(EMPTY)
      await expect(running).resolves.toEqual({
        answered: 1,
        failed: 0,
        notChecked: 1,
        stopped: 'cancelled'
      })
      expect(lookupSnapshots).toHaveBeenCalledOnce()
      expect(handlers['wayback:cancelLookupLinks'](caller, 'cap-1')).toBe(false)
    })

    it('stops before the next request when the calling window leaves and unsubscribes on exit', async () => {
      const handlers = waybackHandlers()
      const { caller, leave, listenerCount } = makeCaller()
      let answer: (value: unknown) => void = () => {}
      lookupSnapshots.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))

      const running = handlers['wayback:lookupLinks'](caller, {
        captureId: 'cap-1',
        urls: ['https://a.example/', 'https://b.example/'],
        egress: DIRECT
      })
      await vi.waitFor(() => expect(lookupSnapshots).toHaveBeenCalledOnce())
      expect(listenerCount()).toBe(1)

      leave()
      answer(EMPTY)
      await expect(running).resolves.toMatchObject({ answered: 1, stopped: 'cancelled' })
      expect(lookupSnapshots).toHaveBeenCalledOnce()
      expect(listenerCount()).toBe(0)
    })

    it.each([
      [null],
      [{ captureId: 'x', urls: 'https://a.example/', egress: DIRECT }],
      [{ captureId: 'x', urls: [1], egress: DIRECT }],
      [{ captureId: 'x', urls: [] }],
      [{ captureId: 'x', urls: [], egress: null }],
      [{ urls: [], egress: DIRECT }]
    ])('rejects malformed batch payload %j', async (payload) => {
      const handlers = waybackHandlers()
      const { caller } = makeCaller()

      await expect(handlers['wayback:lookupLinks'](caller, payload as never)).rejects.toMatchObject(
        { code: 'INVALID_WAYBACK_LINK_PAYLOAD' }
      )
      expect(runLinkBatch).not.toHaveBeenCalled()
    })
  })

  it('pins, lists, lists for Case, and unpins a Wayback Ref while rejecting forged URLs', async () => {
    const handlers = waybackHandlers()
    const { caller } = makeCaller()
    const snapshot = {
      timestamp: '2020-01-15T12:00:00.000Z',
      snapshotUrl: 'https://web.archive.org/web/20200115120000/https://example.com/',
      originalUrl: 'https://example.com/',
      statusCode: 200
    }
    const created = { id: 'ref-1', captureId: 'cap-1', ...snapshot } as unknown as WaybackRef
    waybackRefRepo.createWaybackRef.mockReturnValue(created)
    waybackRefRepo.listWaybackRefs.mockReturnValue([created])
    waybackRefRepo.listWaybackRefsForCase.mockReturnValue([
      { ...created, captureTimestamp: '2026-08-01T12:00:00.000Z' }
    ])
    waybackRefRepo.deleteWaybackRef.mockReturnValue(true)

    await expect(
      handlers['wayback:pin'](caller, {
        captureId: 'cap-1',
        snapshot,
        checkedAt: '2026-06-30T00:00:00.000Z'
      })
    ).resolves.toEqual(created)
    expect(handlers['wayback:list'](caller, 'cap-1')).toEqual([created])
    expect(handlers['wayback:listForCase'](caller, 'case-1')).toHaveLength(1)
    await expect(handlers['wayback:unpin'](caller, 'ref-1')).resolves.toBe(true)

    await expect(
      handlers['wayback:pin'](caller, {
        captureId: 'cap-1',
        snapshot: {
          ...snapshot,
          snapshotUrl: 'https://evil.example/web/20200115120000/https://example.com/'
        },
        checkedAt: '2026-06-30T00:00:00.000Z'
      })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof IpcFailure && err.code === 'WAYBACK_INVALID_SNAPSHOT'
    )
  })
})
