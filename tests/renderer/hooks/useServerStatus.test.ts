// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import { createElement } from 'react'
import { renderHook, act, waitFor } from '@testing-library/react'
import { QueryClientProvider, useQuery } from '@tanstack/react-query'

// Mock the router module so we don't pull in the full route tree, and so we can
// assert navigation intent and control the current pathname. vi.hoisted keeps
// these refs available inside the hoisted vi.mock factory.
const { navigate, routerState, diagnosticsLog, listBatches } = vi.hoisted(() => ({
  listBatches: vi.fn<() => Promise<BackgroundBatch[]>>(async () => []),
  navigate: vi.fn(),
  routerState: { location: { pathname: '/' } },
  diagnosticsLog: vi.fn(async () => {})
}))
vi.mock('@renderer/router', () => ({
  router: {
    navigate,
    get state() {
      return routerState
    }
  }
}))

import { useServerStatus } from '@renderer/hooks/useServerStatus'
import { useAppStore } from '@renderer/stores/appStore'
import { useStatusStore } from '@renderer/stores/statusStore'
import { notify } from '@renderer/lib/notify'
import { queryClient } from '@renderer/lib/queryClient'
import { queryKeys } from '@renderer/lib/api/keys'
import { useSessionMutations } from '@renderer/lib/api/session'
import type { Capture, LaunchedBrowserStatus } from '@shared/types'
import type {
  BackgroundBatch,
  BackgroundJobView,
  DeepLinkTarget,
  ExtensionAttachEvent,
  ExtensionConnectionEvent,
  SessionStateEvent
} from '@shared/ipc'
import { fakeBridge } from '../fakeBridge'

// Registry of the callbacks the hook subscribes with, keyed by channel.
type Handlers = {
  extension?: (p: ExtensionConnectionEvent) => void
  session?: (s: { sessionActive: boolean; activeCaseId?: string | null }) => void
  capture?: (e: unknown) => void
  newCapture?: (c: Capture) => void
  extensionAttach?: (e: ExtensionAttachEvent) => void
  selectorRematched?: (p: { caseId: string }) => void
  sharingChanged?: (p: { caseId: string }) => void
  deepLink?: (t: DeepLinkTarget) => void
  launchedBrowser?: (s: LaunchedBrowserStatus) => void
  popOut?: (e: { poppedOut: boolean }) => void
  recaptureJob?: (job: BackgroundJobView) => void
}

// What main holds when the hook mounts. The default is no Capture Session.
const idle: SessionStateEvent = { sessionActive: false, activeCaseId: null, captureCount: 0 }

function installBirdbrain(
  handlers: Handlers,
  unsubs: Record<string, ReturnType<typeof vi.fn>>,
  snapshot: () => Promise<SessionStateEvent>
) {
  const register = (key: keyof Handlers, unsubKey: string) => (cb: unknown) => {
    handlers[key] = cb as never
    unsubs[unsubKey] = unsubs[unsubKey] ?? vi.fn()
    return unsubs[unsubKey]
  }
  fakeBridge({
    session: { snapshot, activateCase: vi.fn(), start: vi.fn() },
    diagnostics: { log: diagnosticsLog },
    recapture: { listBatches },
    onExtensionConnection: register('extension', 'extension'),
    onSessionStateChanged: register('session', 'session'),
    onCaptureActivity: register('capture', 'capture'),
    onNewCapture: register('newCapture', 'newCapture'),
    onExtensionAttach: register('extensionAttach', 'extensionAttach'),
    onSelectorRematched: register('selectorRematched', 'selectorRematched'),
    onSharingChanged: register('sharingChanged', 'sharingChanged'),
    onDeepLinkNavigate: register('deepLink', 'deepLink'),
    onLaunchedBrowserStatus: register('launchedBrowser', 'launchedBrowser'),
    onLaunchedBrowserPopOut: register('popOut', 'popOut'),
    // Two followers listen here: the waiting jobs, and the ends of Batches.
    onRecaptureJob: (cb: (job: BackgroundJobView) => void) => {
      const earlier = handlers.recaptureJob
      handlers.recaptureJob = (job) => {
        earlier?.(job)
        cb(job)
      }
      return (unsubs[`recaptureJob${Object.keys(unsubs).length}`] = vi.fn())
    }
  })
}

function makeCapture(caseId: string, id: string): Capture {
  return {
    id,
    caseId,
    url: 'https://example.test',
    title: 'Example',
    hash: 'a'.repeat(64),
    timestamp: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    format: 'mhtml',
    method: 'extension'
  } satisfies Capture
}

describe('useServerStatus', () => {
  let handlers: Handlers
  let unsubs: Record<string, ReturnType<typeof vi.fn>>
  let snapshot: Mock<() => Promise<SessionStateEvent>>

  beforeEach(() => {
    handlers = {}
    unsubs = {}
    snapshot = vi.fn(async () => idle)
    navigate.mockClear()
    diagnosticsLog.mockClear()
    routerState.location.pathname = '/'
    installBirdbrain(handlers, unsubs, () => snapshot())
    // Reset shared store state used across assertions.
    useAppStore.getState().setConnectedToExtension(false)
    useAppStore.getState().setSessionActive(false)
    useAppStore.getState().setActiveCaseId(null)
    queryClient.clear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('opens and selects the exact capture requested by a card', async () => {
    navigate.mockResolvedValueOnce(undefined)
    renderHook(() => useServerStatus())
    await act(async () => handlers.deepLink?.({ caseId: 'case-4', captureId: 'cap-9' }))
    expect(navigate).toHaveBeenCalledWith({
      to: '/cases/$caseId/captures',
      params: { caseId: 'case-4' },
      search: { captureId: 'cap-9' }
    })
    expect(useAppStore.getState().selectedCaptureId).toBe('cap-9')
  })

  it('mirrors extension connection state and its versions into the store', () => {
    renderHook(() => useServerStatus())
    act(() => handlers.extension?.({ connected: true, version: '0.9.2', appVersion: '0.9.4' }))
    expect(useAppStore.getState().connectedToExtension).toBe(true)
    expect(useAppStore.getState().extensionVersions).toEqual({
      version: '0.9.2',
      appVersion: '0.9.4'
    })
    act(() => handlers.extension?.({ connected: false, version: null, appVersion: '0.9.4' }))
    expect(useAppStore.getState().connectedToExtension).toBe(false)
    expect(useAppStore.getState().extensionVersions).toBeNull()
  })

  it('updates session active state and appends capture activity', () => {
    renderHook(() => useServerStatus())
    act(() => handlers.session?.({ sessionActive: true }))
    expect(useAppStore.getState().sessionActive).toBe(true)

    const before = useAppStore.getState().captureEvents.length
    act(() => handlers.capture?.({ type: 'success', url: 'https://x.test' }))
    expect(useAppStore.getState().captureEvents.length).toBe(before + 1)
  })

  it('navigates to the active case when not already viewing it', () => {
    renderHook(() => useServerStatus())
    act(() => handlers.session?.({ sessionActive: true, activeCaseId: 'case-9' }))
    expect(navigate).toHaveBeenCalledWith({
      to: '/cases/$caseId',
      params: { caseId: 'case-9' }
    })
  })

  it('keeps the Active Case each session event names', () => {
    renderHook(() => useServerStatus())
    act(() => handlers.session?.({ sessionActive: false, activeCaseId: 'case-9' }))
    expect(useAppStore.getState().activeCaseId).toBe('case-9')
    act(() => handlers.session?.({ sessionActive: false, activeCaseId: null }))
    expect(useAppStore.getState().activeCaseId).toBeNull()
  })

  // A stop still names its Case. Stopping from the dashboard or Settings must not pull the
  // Operator into it (the revision assessment's build notes).
  it('does not follow a stopped Capture Session into its Case', () => {
    routerState.location.pathname = '/settings'
    renderHook(() => useServerStatus())
    act(() => handlers.session?.({ sessionActive: true, activeCaseId: 'case-9' }))
    navigate.mockClear()
    routerState.location.pathname = '/'
    act(() => handlers.session?.({ sessionActive: false, activeCaseId: 'case-9' }))
    expect(navigate).not.toHaveBeenCalled()
    expect(useAppStore.getState().sessionActive).toBe(false)
    expect(useAppStore.getState().activeCaseId).toBe('case-9')
  })

  // The extension's popup activates a Case with no Capture Session running.
  it('still opens a Case the extension activates while no Capture Session runs', () => {
    renderHook(() => useServerStatus())
    act(() => handlers.session?.({ sessionActive: false, activeCaseId: 'case-3' }))
    expect(navigate).toHaveBeenCalledWith({ to: '/cases/$caseId', params: { caseId: 'case-3' } })
  })

  // Main pushes the session state for the Case that a Case screen opened. On a busy machine that
  // push arrived after the Operator had left, and pulled them back into the Case.
  describe('a Case this window opens itself', () => {
    const opened: SessionStateEvent = {
      sessionActive: false,
      activeCaseId: 'case-3',
      captureCount: 0
    }
    const intoCase = (caseId: string) => ({ to: '/cases/$caseId', params: { caseId } })
    const push = (state = opened) => act(() => handlers.session?.(state))

    /** Mounts the hook, activates case-3 through `mutation` and waits for main's `reply`. */
    async function activate(
      mutation: 'openCase' | 'activateCase',
      reply: () => Promise<SessionStateEvent> = async () => opened
    ) {
      vi.mocked(window.birdbrain.session.activateCase).mockImplementation(reply)
      const { result } = renderHook(
        () => {
          useServerStatus()
          return useSessionMutations()
        },
        {
          wrapper: ({ children }) =>
            createElement(QueryClientProvider, { client: queryClient }, children)
        }
      )
      await act(async () => {
        await result.current[mutation].mutateAsync('case-3').catch(() => {})
      })
      return result
    }

    it('leaves an Operator who left on the dashboard when the push follows the reply', async () => {
      await activate('openCase')
      push()
      expect(navigate).not.toHaveBeenCalled()
      expect(useAppStore.getState().activeCaseId).toBe('case-3')
    })

    it('leaves them there when the push comes before the reply', async () => {
      await activate('openCase', async () => {
        handlers.session?.(opened)
        return opened
      })
      expect(navigate).not.toHaveBeenCalled()
    })

    it('follows the extension into that Case afterwards', async () => {
      await activate('openCase')
      push()
      push()
      expect(navigate).toHaveBeenCalledExactlyOnceWith(intoCase('case-3'))
    })

    it('follows the extension into another Case while the push is still to come', async () => {
      await activate('openCase')
      push({ ...opened, activeCaseId: 'case-4' })
      expect(navigate).toHaveBeenCalledExactlyOnceWith(intoCase('case-4'))
      push()
      expect(navigate).toHaveBeenCalledTimes(1)
    })

    // Main pushes nothing for these, so the next push that names the Case is the extension's.
    it.each([
      ['a pin refuses', async () => ({ ...opened, activeCaseId: 'case-9' })],
      ['fails', () => Promise.reject(new Error('Case not found'))]
    ])('waits for no push after an activation that %s', async (_, reply) => {
      await activate('openCase', reply)
      push()
      expect(navigate).toHaveBeenCalledExactlyOnceWith(intoCase('case-3'))
    })

    // The capture menu opens the Case, then starts the session, and main pushes for each.
    it('leaves an Operator who left during a Capture Session start, and follows the next', async () => {
      const recording = { ...opened, sessionActive: true }
      const mutations = await activate('openCase')
      vi.mocked(window.birdbrain.session.start).mockResolvedValue(recording)
      await act(async () => {
        await mutations.current.start.mutateAsync('case-3')
      })
      push()
      push(recording)
      expect(navigate).not.toHaveBeenCalled()
      expect(useAppStore.getState().sessionActive).toBe(true)
      push(recording)
      expect(navigate).toHaveBeenCalledExactlyOnceWith(intoCase('case-3'))
    })

    // Main pushes nothing for a start it refuses, and names another Case when that Case was opened
    // before the start arrived. Neither leaves a push naming case-3 to wait for.
    it.each([
      ['fails', () => Promise.reject(new Error('No active case selected'))],
      [
        'records into another Case',
        async () => ({ ...opened, sessionActive: true, activeCaseId: 'case-9' })
      ]
    ])('waits for no push after a start that %s', async (_, reply) => {
      const mutations = await activate('openCase')
      push()
      vi.mocked(window.birdbrain.session.start).mockImplementation(reply)
      await act(async () => {
        await mutations.current.start.mutateAsync('case-3').catch(() => {})
      })
      expect(navigate).not.toHaveBeenCalled()
      push()
      expect(navigate).toHaveBeenCalledExactlyOnceWith(intoCase('case-3'))
    })

    it('still opens the Case a launch from another screen activates', async () => {
      await activate('activateCase')
      push()
      expect(navigate).toHaveBeenCalledExactlyOnceWith(intoCase('case-3'))
    })
  })

  // #815: a reload starts the store Idle, and main pushes only on a change, so the Dashboard read
  // Idle through a running Capture Session until a Case route activated.
  describe('reading the Capture Session from main at mount', () => {
    const active: SessionStateEvent = {
      sessionActive: true,
      activeCaseId: 'case-9',
      captureCount: 2
    }

    function deferred(): {
      promise: Promise<SessionStateEvent>
      resolve: (s: SessionStateEvent) => void
    } {
      let resolve: (s: SessionStateEvent) => void = () => {}
      const promise = new Promise<SessionStateEvent>((r) => (resolve = r))
      return { promise, resolve }
    }

    it('shows a running Capture Session without entering its Case', async () => {
      snapshot.mockResolvedValue(active)
      renderHook(() => useServerStatus())
      await waitFor(() => expect(useAppStore.getState().sessionActive).toBe(true))
      expect(useAppStore.getState().activeCaseId).toBe('case-9')
      expect(snapshot).toHaveBeenCalledTimes(1)
      expect(navigate).not.toHaveBeenCalled()
    })

    // Started active, so a read that never wrote the store would fail here.
    it('reads Idle when main holds no Capture Session', async () => {
      useAppStore.setState({ sessionActive: true, activeCaseId: 'case-1' })
      renderHook(() => useServerStatus())
      await waitFor(() => expect(useAppStore.getState().sessionActive).toBe(false))
      expect(useAppStore.getState().activeCaseId).toBeNull()
      expect(navigate).not.toHaveBeenCalled()
    })

    it('asks main again rather than reading a cached snapshot', async () => {
      queryClient.setQueryData(queryKeys.session, active)
      useAppStore.setState({ sessionActive: true })
      renderHook(() => useServerStatus())
      await waitFor(() => expect(useAppStore.getState().sessionActive).toBe(false))
      expect(snapshot).toHaveBeenCalledTimes(1)
    })

    it('yields to a pushed state that lands before the read returns', async () => {
      const read = deferred()
      snapshot.mockReturnValue(read.promise)
      routerState.location.pathname = '/cases/case-9/overview'
      renderHook(() => useServerStatus())
      act(() => handlers.session?.(active))
      await act(async () => {
        read.resolve(idle)
        await read.promise
      })
      expect(useAppStore.getState().sessionActive).toBe(true)
      expect(useAppStore.getState().activeCaseId).toBe('case-9')
    })

    it('writes nothing once unmounted', async () => {
      const read = deferred()
      snapshot.mockReturnValue(read.promise)
      const { unmount } = renderHook(() => useServerStatus())
      unmount()
      await act(async () => {
        read.resolve(active)
        await read.promise
      })
      expect(useAppStore.getState().sessionActive).toBe(false)
      expect(useAppStore.getState().activeCaseId).toBeNull()
    })

    it('leaves the store Idle and logs the failure when the read fails', async () => {
      snapshot.mockRejectedValue(new Error('main is gone'))
      renderHook(() => useServerStatus())
      await waitFor(() =>
        expect(diagnosticsLog).toHaveBeenCalledWith(
          expect.objectContaining({ code: 'query.failed', context: { domain: 'session' } })
        )
      )
      expect(useAppStore.getState().sessionActive).toBe(false)
      expect(useAppStore.getState().activeCaseId).toBeNull()
    })
  })

  it('does not navigate when already on that case', () => {
    routerState.location.pathname = '/cases/case-9/captures'
    renderHook(() => useServerStatus())
    act(() => handlers.session?.({ sessionActive: true, activeCaseId: 'case-9' }))
    expect(navigate).not.toHaveBeenCalled()
  })

  it('prepends a new capture into the cache and invalidates counts', () => {
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
    queryClient.setQueryData(queryKeys.captures('case-1'), [makeCapture('case-1', 'old')])

    renderHook(() => useServerStatus())
    act(() => handlers.newCapture?.(makeCapture('case-1', 'new')))

    const list = queryClient.getQueryData<Capture[]>(queryKeys.captures('case-1'))
    expect(list?.map((c) => c.id)).toEqual(['new', 'old'])
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.captureCounts })
    // The dashboard feed does not remount while it is being looked at (#403).
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.recentActivityAll })
    // An open Data screen refetches its inventory and ledger (#1552).
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.exhibitInventory('case-1') })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.manifestSnapshot('case-1') })
    // Its selector matches are written at ingest, so an active selector filter
    // re-resolves rather than leaving the new capture out of its list (#1203).
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: queryKeys.selectorMatchingCapturesAll('case-1')
    })
    // The new row's Selector chip comes from the read of the whole Case (#812).
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: queryKeys.captureMatchingSelectorsForCase('case-1')
    })
    // An open Signals screen counts the new Capture among the matches, as it does in the total.
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.selectorMatchCounts('case-1') })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.selectorCoverage('case-1') })
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: queryKeys.selectorCaptureMatrix('case-1')
    })
  })

  // #683: one row is not the list. Cached as if it were, it cleared a failed read and showed a
  // count of 1.
  describe('a new capture for a Case whose captures were not read', () => {
    const key = queryKeys.captures('case-2')
    const stored = [makeCapture('case-2', 'first'), makeCapture('case-2', 'older')]
    const newCapture = () => act(async () => handlers.newCapture?.(stored[0]))
    const cachedIds = () => queryClient.getQueryData<Capture[]>(key)?.map((c) => c.id)

    /** Mounts the hook beside a screen that reads the captures through `list`. */
    function mountWith(list: () => Promise<Capture[]>) {
      renderHook(
        () => {
          useServerStatus()
          useQuery({ queryKey: key, queryFn: list })
        },
        {
          wrapper: ({ children }) =>
            createElement(QueryClientProvider, { client: queryClient }, children)
        }
      )
    }

    it('caches no partial list when nothing has read them', async () => {
      renderHook(() => useServerStatus())
      await newCapture()
      expect(cachedIds()).toBeUndefined()
    })

    it('reads the list again after a failed read, and keeps the failure if that fails too', async () => {
      const list = vi.fn<() => Promise<Capture[]>>().mockRejectedValue(new Error('locked'))
      mountWith(list)
      await waitFor(() => expect(queryClient.getQueryState(key)?.status).toBe('error'))

      await newCapture()
      await waitFor(() => expect(list).toHaveBeenCalledTimes(2))
      await waitFor(() => expect(queryClient.getQueryState(key)?.status).toBe('error'))
      expect(cachedIds()).toBeUndefined()

      list.mockResolvedValue(stored)
      await newCapture()
      await waitFor(() => expect(cachedIds()).toEqual(['first', 'older']))
    })

    // The held read may have run before the capture was stored, so its answer can lack it.
    it('reads the list again when a first read was under way', async () => {
      let answer: (rows: Capture[]) => void = () => {}
      const list = vi
        .fn<() => Promise<Capture[]>>()
        .mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
        .mockResolvedValue(stored)
      mountWith(list)
      await newCapture()
      expect(cachedIds()).toBeUndefined()

      await act(async () => answer([stored[1]]))
      await waitFor(() => expect(cachedIds()).toEqual(['first', 'older']))
      expect(list).toHaveBeenCalledTimes(2)
    })
  })

  // #812: each is one read for the Case, so a Capture stored after it began needs another.
  it.each([
    ['selector matches', queryKeys.captureMatchingSelectorsForCase('case-2')],
    ['match counts', queryKeys.selectorMatchCounts('case-2')],
    ['selector coverage', queryKeys.selectorCoverage('case-2')],
    ['coverage strip', queryKeys.selectorCaptureMatrix('case-2')]
  ])('reads the %s again when a first read was under way', async (_name, key) => {
    let answer: (matches: object) => void = () => {}
    const read = vi
      .fn<() => Promise<object>>()
      .mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
      .mockResolvedValue({ first: ['acme'] })
    renderHook(
      () => {
        useServerStatus()
        useQuery({ queryKey: key, queryFn: read })
      },
      {
        wrapper: ({ children }) =>
          createElement(QueryClientProvider, { client: queryClient }, children)
      }
    )
    await act(async () => handlers.newCapture?.(makeCapture('case-2', 'first')))

    await act(async () => answer({}))
    await waitFor(() => expect(queryClient.getQueryData(key)).toEqual({ first: ['acme'] }))
    expect(read).toHaveBeenCalledTimes(2)
  })

  // #852: the extension attach routes bypass the mutation hooks, so this
  // listener is the only thing that refetches the case an operator is looking
  // at. The tag case checks which cached reads go stale; the note case checks
  // the keys the listener names.
  it('stales every tag read when the extension applies a tag', () => {
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
    const tagReads = [
      queryKeys.tagsList,
      queryKeys.tagsForCapture('cap-4'),
      queryKeys.tagsForCapture('cap-other'),
      queryKeys.noteTagsForCase('case-4'),
      queryKeys.tagUsageCounts('case-4'),
      queryKeys.tagCountForCase('case-4'),
      queryKeys.tagCaptureMatrix('case-4')
    ]
    for (const key of tagReads) queryClient.setQueryData<unknown>(key, [])
    renderHook(() => useServerStatus())
    act(() => handlers.extensionAttach?.({ kind: 'tag', caseId: 'case-4', captureId: 'cap-4' }))

    // The event carries no tag id, so the listener cannot tell an existing tag
    // from a deleted one the apply restored on other captures and notes.
    const fresh = tagReads.filter((key) => !queryClient.getQueryState(key)?.isInvalidated)
    expect(fresh).toEqual([])
    // A tag apply changes no note, and refetching the notes views on it would
    // hide a real drift behind a refetch that happens to succeed.
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: queryKeys.notes('case-4') })
  })

  it('invalidates note caches when the extension creates a note', () => {
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
    renderHook(() => useServerStatus())
    act(() => handlers.extensionAttach?.({ kind: 'note', caseId: 'case-5', captureId: 'cap-5' }))

    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.notes('case-5') })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.noteCount('case-5') })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['notes', 'search', 'case-5'] })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.noteReferenceEdges('case-5') })
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: queryKeys.tagsForCapture('cap-5') })
  })

  // The listener refetches; it never writes what the event said into the cache.
  // A displayed Tag or Note therefore comes from the database, not from this
  // event's account of the write.
  it('does not seed any cache from the attach payload', () => {
    queryClient.setQueryData(queryKeys.notes('case-6'), [])
    renderHook(() => useServerStatus())
    act(() => handlers.extensionAttach?.({ kind: 'note', caseId: 'case-6', captureId: 'cap-6' }))
    expect(queryClient.getQueryData(queryKeys.notes('case-6'))).toEqual([])
  })

  it('invalidates selector caches on rematch', () => {
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
    renderHook(() => useServerStatus())
    act(() => handlers.selectorRematched?.({ caseId: 'case-3' }))
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: queryKeys.selectorMatchCounts('case-3')
    })
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: queryKeys.selectorCoverage('case-3')
    })
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: queryKeys.selectorMatchingCapturesAll('case-3')
    })
    // The matrix backs the coverage strip and the Signals rail's "Appears in"
    // list; without it those showed pre-rescan membership beside a moved count.
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: queryKeys.selectorCaptureMatrix('case-3')
    })
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: queryKeys.captureMatchingSelectorsForCase('case-3')
    })
    // The rail's record of the last rescan is complete only now (#1136).
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: queryKeys.selectorLatestRescans('case-3')
    })
    // The dashboard's feed counts each Capture's matches, and nothing remounts it here (#675).
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.recentActivityAll })
  })

  // A join or a sync round moved a Shared Case in the main process with no
  // mutation here (#1882): the Case list and the Case's own caches are refetched.
  it("refetches the Case list and the Case's caches when a Shared Case changes", () => {
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
    renderHook(() => useServerStatus())
    act(() => handlers.sharingChanged?.({ caseId: 'case-7' }))
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.cases })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.captures('case-7') })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.captureCounts })
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: queryKeys.exhibitInventory('case-7')
    })
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: queryKeys.manifestSnapshot('case-7')
    })
    // The Members tab and the sync pill (#1514) read these two.
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.sharingMembers('case-7') })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.sharingSyncState('case-7') })
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: queryKeys.captureMatchingSelectorsForCase('case-7')
    })
  })

  // #2546: a sync round can bring a member's annotations to the Capture that is open.
  it('reads the annotations of an open Capture again when a Shared Case changes', () => {
    queryClient.setQueryData(queryKeys.annotations('cap-7'), { annotations: null })
    renderHook(() => useServerStatus())
    act(() => handlers.sharingChanged?.({ caseId: 'case-7' }))
    expect(queryClient.getQueryState(queryKeys.annotations('cap-7'))?.isInvalidated).toBe(true)
  })

  it('writes each launched browser status into its query', () => {
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
    renderHook(() => useServerStatus())
    const browser = {
      family: 'chrome' as const,
      label: 'Google Chrome',
      caseId: 'case-1',
      version: null,
      connection: 'pipe' as const,
      extensionWarnings: [],
      sessionStartedAt: null,
      tabs: []
    }
    act(() => handlers.launchedBrowser?.({ state: 'starting', browser, step: 'browser' }))
    expect(queryClient.getQueryData(queryKeys.launchedBrowserStatus)).toEqual({
      state: 'starting',
      browser,
      step: 'browser'
    })
    expect(invalidate).not.toHaveBeenCalled()
    // An open browser has had its version saved, which the found-browsers list shows.
    const open: LaunchedBrowserStatus = {
      state: 'open',
      browser: { ...browser, version: '149.0.7827.55' }
    }
    act(() => handlers.launchedBrowser?.(open))
    expect(queryClient.getQueryData(queryKeys.launchedBrowserStatus)).toEqual(open)
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.launchedBrowsers })
  })

  it('writes whether the panel is popped out into its query', () => {
    renderHook(() => useServerStatus())
    act(() => handlers.popOut?.({ poppedOut: true }))
    expect(queryClient.getQueryData(queryKeys.launchedBrowserPopOut)).toBe(true)
    act(() => handlers.popOut?.({ poppedOut: false }))
    expect(queryClient.getQueryData(queryKeys.launchedBrowserPopOut)).toBe(false)
  })

  // #2448: the Tool report tab reads which addresses wait from this query.
  it('adds a queued job to the waiting jobs that were read for its Case', async () => {
    const key = queryKeys.waitingJobs('case-1')
    queryClient.setQueryData(key, new Map())
    renderHook(() => useServerStatus())
    act(() =>
      handlers.recaptureJob?.({
        jobId: 'j1',
        batchId: 'b1',
        caseId: 'case-1',
        url: 'https://a.example/',
        state: 'queued',
        attempts: 0,
        queuedAt: '2026-12-28T09:00:00.000Z'
      })
    )
    await waitFor(() =>
      expect(queryClient.getQueryData(key)).toEqual(new Map([['j1', 'https://a.example/']]))
    )
  })

  it('says when a Batch has ended with failures (#2124)', async () => {
    const attention = vi.spyOn(notify, 'attention').mockImplementation(() => {})
    listBatches.mockResolvedValue([
      {
        batchId: 'b2',
        caseId: 'case-1',
        caseName: 'Ferry Line',
        kind: 'pasted',
        counts: { queued: 0, held: 0, running: 0, stored: 0, skipped: 0, failed: 1, cancelled: 0 },
        endedAt: '2026-12-28T09:05:00.000Z'
      }
    ])
    renderHook(() => useServerStatus())
    act(() =>
      handlers.recaptureJob?.({
        jobId: 'j2',
        batchId: 'b2',
        caseId: 'case-1',
        url: 'https://a.example/',
        state: 'failed',
        attempts: 1,
        queuedAt: '2026-12-28T09:00:00.000Z'
      })
    )
    await waitFor(() => expect(attention).toHaveBeenCalledTimes(1))
    expect(attention.mock.calls[0][0]).toBe('Batch of 1 ended with 1 failure')
    expect(useStatusStore.getState().newFailures).toEqual({ b2: { caseId: 'case-1', count: 1 } })
  })

  it('routes deep links to settings, its Operator section or the dashboard', () => {
    renderHook(() => useServerStatus())
    act(() => handlers.deepLink?.('settings'))
    expect(navigate).toHaveBeenLastCalledWith({ to: '/settings' })
    act(() => handlers.deepLink?.('settings-operator'))
    expect(navigate).toHaveBeenLastCalledWith({
      to: '/settings',
      search: { section: 'operator' }
    })
    act(() => handlers.deepLink?.('dashboard'))
    expect(navigate).toHaveBeenCalledWith({ to: '/' })
  })

  it('unsubscribes every channel on unmount', () => {
    const { unmount } = renderHook(() => useServerStatus())
    unmount()
    for (const fn of Object.values(unsubs)) {
      expect(fn).toHaveBeenCalledTimes(1)
    }
    expect(Object.keys(unsubs)).toHaveLength(12)
  })
})
