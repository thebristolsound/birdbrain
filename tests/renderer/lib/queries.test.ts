// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createElement, type ReactNode } from 'react'
import { act, renderHook } from '@testing-library/react'
import {
  MutationObserver,
  QueryClient,
  QueryClientProvider,
  type MutationMeta
} from '@tanstack/react-query'
import { queryKeys } from '@renderer/lib/api/keys'
import { casesQueryOptions, caseQueryOptions, useCasesMutations } from '@renderer/lib/api/cases'
import {
  capturesQueryOptions,
  captureCountsQueryOptions,
  captureContentQueryOptions,
  captureThumbnailQueryOptions,
  captureMhtmlUrlQueryOptions,
  captureMatchingSelectorsForCaseQueryOptions,
  captureFavoritesQueryOptions,
  searchQueryOptions,
  useCapturesMutations
} from '@renderer/lib/api/captures'
import {
  tagsQueryOptions,
  tagsForCaptureQueryOptions,
  noteTagsForCaseQueryOptions,
  tagCountForCaseQueryOptions,
  tagUsageCountsForCaseQueryOptions,
  tagCaptureMatrixQueryOptions,
  tagCapturesWithAnyQueryOptions,
  tagSelectionCountsQueryOptions,
  useTagsMutations
} from '@renderer/lib/api/tags'
import {
  selectorsQueryOptions,
  selectorMatchCountsQueryOptions,
  selectorCoverageQueryOptions,
  useSelectorsMutations
} from '@renderer/lib/api/selectors'
import {
  notesQueryOptions,
  noteCountQueryOptions,
  notesSearchQueryOptions,
  noteReferenceEdgesQueryOptions,
  useNotesMutations
} from '@renderer/lib/api/notes'
import {
  extractedDataCategoriesQueryOptions,
  extractedDataSubcategoriesQueryOptions,
  extractedDataItemsQueryOptions,
  extractedDataCountQueryOptions,
  extractedDataSearchQueryOptions,
  useExtractedDataMutations
} from '@renderer/lib/api/extractedData'
import { annotationsQueryOptions, useAnnotationsMutations } from '@renderer/lib/api/annotations'
import {
  settingsQueryOptions,
  identityQueryOptions,
  useSettingsMutations
} from '@renderer/lib/api/settings'
import { useRecaptureMutations } from '@renderer/lib/api/recapture'
import { queryClient } from '@renderer/lib/queryClient'
import { notify } from '@renderer/lib/notify'
import { fakeBridge, quietVpnWarning } from '../fakeBridge'

vi.mock('@renderer/lib/notify', () => ({ notify: { error: vi.fn() } }))

// Build a fully-stubbed window.birdbrain whose every method records calls and
// resolves to a sentinel value, so queryFns/mutationFns can be exercised.
function installBirdbrainMock() {
  const fn = () => vi.fn().mockResolvedValue('ok')
  const api = {
    cases: {
      list: fn(),
      get: fn(),
      create: fn(),
      update: fn(),
      delete: fn(),
      deleteDemo: fn(),
      getAutoCapturePolicy: fn(),
      setAutoCapturePolicy: fn()
    },
    captures: {
      list: fn(),
      countsByCase: fn(),
      getContent: fn(),
      getThumbnail: fn(),
      getMhtmlUrl: fn(),
      matchingSelectorsForCase: fn(),
      listFavorites: fn(),
      delete: fn(),
      toggleFavorite: fn(),
      deleteMany: vi.fn().mockResolvedValue({
        outcomes: [{ captureId: 'cap1', status: 'deleted' }],
        deletedIds: ['cap1'],
        failedIds: [],
        manifest: { baseIndex: 0, committedEntries: 1 }
      }),
      setFavoriteMany: vi.fn().mockResolvedValue({ affected: 2 }),
      duplicate: vi.fn()
    },
    recapture: { enqueue: fn(), queueStatus: fn(), enqueueCaptures: fn() },
    egress: quietVpnWarning(),
    search: fn(),
    tags: {
      list: fn(),
      getForCapture: fn(),
      countForCase: fn(),
      usageCountsForCase: fn(),
      captureMatrix: fn(),
      create: fn(),
      update: fn(),
      delete: fn(),
      addToCapture: fn(),
      removeFromCapture: fn(),
      addToCaptures: vi.fn().mockResolvedValue({ affected: 2 }),
      findOrCreate: fn(),
      applyToNote: vi.fn().mockResolvedValue({ tag: { id: 't1', name: 't' } }),
      removeFromNote: vi.fn().mockResolvedValue({ removed: true, others: [], captureId: 'cap1' }),
      restoreToNote: fn(),
      merge: fn()
    },
    selectors: {
      list: fn(),
      matchCounts: fn(),
      coverage: fn(),
      captureMatrix: fn(),
      create: fn(),
      update: fn(),
      delete: fn(),
      bulkCreate: fn()
    },
    notes: {
      list: fn(),
      count: fn(),
      search: fn(),
      create: fn(),
      update: fn(),
      delete: fn(),
      referenceEdges: fn()
    },
    extractedData: {
      categories: fn(),
      subcategories: fn(),
      items: fn(),
      count: fn(),
      search: fn(),
      reprocess: fn()
    },
    annotations: { get: fn(), save: fn(), upsertPin: fn(), deletePin: fn(), delete: fn() },
    settings: { get: fn(), update: fn(), getIdentity: fn() }
  }
  fakeBridge(api)
  return api
}

let api: ReturnType<typeof installBirdbrainMock>

beforeEach(() => {
  api = installBirdbrainMock()
})

describe('queryKeys', () => {
  it('produces stable, hierarchical keys', () => {
    expect(queryKeys.cases).toEqual(['cases'])
    expect(queryKeys.case('c1')).toEqual(['cases', 'c1'])
    expect(queryKeys.captures('c1')).toEqual(['captures', 'c1'])
    expect(queryKeys.captureContent('cap1', 'png')).toEqual(['captures', 'content', 'cap1', 'png'])
    expect(queryKeys.captureFavorites('c1')).toEqual(['captures', 'favorites', 'c1'])
    expect(queryKeys.search('c1', 'foo')).toEqual(['search', 'c1', 'foo'])
    expect(queryKeys.tagsForCapture('cap1')).toEqual(['tags', 'capture', 'cap1'])
    expect(queryKeys.selectorMatchCounts('c1')).toEqual(['selectors', 'matchCounts', 'c1'])
    expect(queryKeys.selectorMatchingCaptures('c1', ['s1', 's2'])).toEqual([
      'selectors',
      'matchingCaptures',
      'c1',
      's1',
      's2'
    ])
    expect(queryKeys.notesSearch('c1', 'q')).toEqual(['notes', 'search', 'c1', 'q'])
    expect(queryKeys.noteReferenceEdges('c1')).toEqual(['notes', 'referenceEdges', 'c1'])
    expect(queryKeys.extractedDataItems('c1', 'ioc', 'email')).toEqual([
      'extractedData',
      'items',
      'c1',
      'ioc',
      'email'
    ])
    expect(queryKeys.extractedDataSearch('c1', 'gmail')).toEqual([
      'extractedData',
      'search',
      'c1',
      'gmail'
    ])
    expect(queryKeys.annotations('cap1')).toEqual(['annotations', 'cap1'])
    expect(queryKeys.settings).toEqual(['settings'])
  })
})

describe('queryOptions queryFns', () => {
  it('wire each query option to the matching window.birdbrain method', async () => {
    await casesQueryOptions.queryFn?.({} as never)
    expect(api.cases.list).toHaveBeenCalled()

    expect(caseQueryOptions('c1').queryKey).toEqual(['cases', 'c1'])
    await caseQueryOptions('c1').queryFn?.({} as never)
    expect(api.cases.get).toHaveBeenCalledWith('c1')

    const capOpts = capturesQueryOptions('c1')
    expect(capOpts.enabled).toBe(true)
    await capOpts.queryFn?.({} as never)
    expect(api.captures.list).toHaveBeenCalledWith('c1')
    expect(capturesQueryOptions('').enabled).toBe(false)

    await captureCountsQueryOptions.queryFn?.({} as never)
    expect(api.captures.countsByCase).toHaveBeenCalled()

    await captureContentQueryOptions('cap1', 'html').queryFn?.({} as never)
    expect(api.captures.getContent).toHaveBeenCalledWith('cap1', 'html')

    await captureThumbnailQueryOptions('cap1').queryFn?.({} as never)
    expect(api.captures.getThumbnail).toHaveBeenCalledWith('cap1')

    await captureMhtmlUrlQueryOptions('cap1').queryFn?.({} as never)
    expect(api.captures.getMhtmlUrl).toHaveBeenCalledWith('cap1')

    const matchOpts = captureMatchingSelectorsForCaseQueryOptions('c1')
    expect(matchOpts.enabled).toBe(true)
    await matchOpts.queryFn?.({} as never)
    expect(api.captures.matchingSelectorsForCase).toHaveBeenCalledWith('c1')
    expect(captureMatchingSelectorsForCaseQueryOptions('').enabled).toBe(false)

    await captureFavoritesQueryOptions('c1').queryFn?.({} as never)
    expect(api.captures.listFavorites).toHaveBeenCalledWith('c1')

    const searchOpts = searchQueryOptions('c1', 'foo')
    expect(searchOpts.enabled).toBe(true)
    await searchOpts.queryFn?.({} as never)
    expect(api.search).toHaveBeenCalledWith('c1', 'foo')
    expect(searchQueryOptions('c1', '   ').enabled).toBe(false)
    expect(searchQueryOptions('', 'foo').enabled).toBe(false)

    await tagsQueryOptions.queryFn?.({} as never)
    expect(api.tags.list).toHaveBeenCalled()
    await tagsForCaptureQueryOptions('cap1').queryFn?.({} as never)
    expect(api.tags.getForCapture).toHaveBeenCalledWith('cap1')
    await tagCountForCaseQueryOptions('c1').queryFn?.({} as never)
    expect(api.tags.countForCase).toHaveBeenCalledWith('c1')
    await tagUsageCountsForCaseQueryOptions('c1').queryFn?.({} as never)
    expect(api.tags.usageCountsForCase).toHaveBeenCalledWith('c1')

    await selectorsQueryOptions('c1').queryFn?.({} as never)
    expect(api.selectors.list).toHaveBeenCalledWith('c1')
    await selectorMatchCountsQueryOptions('c1').queryFn?.({} as never)
    expect(api.selectors.matchCounts).toHaveBeenCalledWith('c1')
    await selectorCoverageQueryOptions('c1').queryFn?.({} as never)
    expect(api.selectors.coverage).toHaveBeenCalledWith('c1')

    await notesQueryOptions('c1').queryFn?.({} as never)
    expect(api.notes.list).toHaveBeenCalledWith('c1')
    await noteCountQueryOptions('c1').queryFn?.({} as never)
    expect(api.notes.count).toHaveBeenCalledWith('c1')
    const notesSearch = notesSearchQueryOptions('c1', 'q')
    expect(notesSearch.enabled).toBe(true)
    await notesSearch.queryFn?.({} as never)
    expect(api.notes.search).toHaveBeenCalledWith('c1', 'q')
    expect(notesSearchQueryOptions('c1', '  ').enabled).toBe(false)
    await noteReferenceEdgesQueryOptions('c1').queryFn?.({} as never)
    expect(api.notes.referenceEdges).toHaveBeenCalledWith('c1')
    expect(noteReferenceEdgesQueryOptions('').enabled).toBe(false)

    await extractedDataCategoriesQueryOptions('c1').queryFn?.({} as never)
    expect(api.extractedData.categories).toHaveBeenCalledWith('c1')
    await extractedDataSubcategoriesQueryOptions('c1', 'ioc').queryFn?.({} as never)
    expect(api.extractedData.subcategories).toHaveBeenCalledWith('c1', 'ioc')
    await extractedDataItemsQueryOptions('c1', 'ioc', 'email').queryFn?.({} as never)
    expect(api.extractedData.items).toHaveBeenCalledWith('c1', 'ioc', 'email')
    await extractedDataCountQueryOptions('c1').queryFn?.({} as never)
    expect(api.extractedData.count).toHaveBeenCalledWith('c1')
    expect(extractedDataSubcategoriesQueryOptions('c1', '').enabled).toBe(false)
    expect(extractedDataItemsQueryOptions('c1', 'ioc', '').enabled).toBe(false)
    await extractedDataSearchQueryOptions('c1', 'gmail').queryFn?.({} as never)
    expect(api.extractedData.search).toHaveBeenCalledWith('c1', 'gmail')
    expect(extractedDataSearchQueryOptions('c1', '  ').enabled).toBe(false)

    await annotationsQueryOptions('cap1').queryFn?.({} as never)
    expect(api.annotations.get).toHaveBeenCalledWith('cap1')

    await settingsQueryOptions.queryFn?.({} as never)
    expect(api.settings.get).toHaveBeenCalled()
    await identityQueryOptions.queryFn?.({} as never)
    expect(api.settings.getIdentity).toHaveBeenCalled()
  })
})

// --- Mutation hooks: assert cache invalidation behaviour --------------------

function setup() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
  })
  const invalidate = vi.spyOn(client, 'invalidateQueries').mockResolvedValue()
  const setQueryData = vi.spyOn(client, 'setQueryData')
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children)
  return { client, invalidate, setQueryData, wrapper }
}

function invalidatedKeys(spy: { mock: { calls: readonly unknown[][] } }) {
  return spy.mock.calls.map((c) => (c[0] as { queryKey: unknown }).queryKey)
}

describe('useCasesMutations', () => {
  it('invalidates case lists on create/update/remove', async () => {
    const { invalidate, wrapper } = setup()
    const { result } = renderHook(() => useCasesMutations(), { wrapper })

    await act(async () => {
      await result.current.create.mutateAsync({ name: 'X' })
    })
    expect(api.cases.create).toHaveBeenCalled()
    expect(invalidatedKeys(invalidate)).toContainEqual(['cases'])

    invalidate.mockClear()
    await act(async () => {
      await result.current.update.mutateAsync({ id: 'c1', name: 'Y' })
    })
    expect(invalidatedKeys(invalidate)).toContainEqual(['cases'])
    expect(invalidatedKeys(invalidate)).toContainEqual(['cases', 'c1'])

    invalidate.mockClear()
    await act(async () => {
      await result.current.remove.mutateAsync('c1')
    })
    expect(invalidatedKeys(invalidate)).toContainEqual(['cases'])
    // A Case's held background jobs go with it, so the status control's held count is read again.
    expect(invalidatedKeys(invalidate)).toContainEqual(['recaptureQueue'])
  })

  // On the app's own client, so a second toast from its global handler would be counted.
  describe('when a delete fails', () => {
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children)

    async function failWith(err: Error) {
      vi.mocked(notify.error).mockClear()
      const invalidate = vi.spyOn(queryClient, 'invalidateQueries').mockResolvedValue()
      api.cases.delete.mockRejectedValue(err)
      const { result } = renderHook(() => useCasesMutations(), { wrapper })
      await act(async () => {
        await expect(result.current.remove.mutateAsync('c1')).rejects.toBe(err)
      })
      const keys = invalidatedKeys(invalidate)
      invalidate.mockRestore()
      return keys
    }

    it('names the folder left behind and drops the deleted Case from the lists', async () => {
      const message = 'The case was deleted, but its files were not fully removed: /captures/c1'
      const err = Object.assign(new Error(message), { code: 'CASE_FILES_LEFT' })

      const keys = await failWith(err)
      expect(notify.error).toHaveBeenCalledExactlyOnceWith(message, {
        code: 'mutation.failed',
        cause: err
      })
      expect(keys).toContainEqual(['cases'])
      expect(keys).toContainEqual(['recaptureQueue'])
    })

    it.each([
      ['a refusal with another code', { code: 'SQLITE_BUSY' }],
      ['an error with no code', {}]
    ])('keeps the general sentence for %s', async (_, extra) => {
      const err = Object.assign(new Error('Database is busy, please try again'), extra)

      await failWith(err)
      expect(notify.error).toHaveBeenCalledExactlyOnceWith("Couldn't delete case.", {
        code: 'mutation.failed',
        cause: err
      })
    })
  })

  // The tour's delete takes the demonstration Case's held background jobs with it too.
  it('reads the queue again when the demonstration Case is deleted', async () => {
    const { invalidate, wrapper } = setup()
    api.cases.deleteDemo.mockResolvedValue(true)
    const { result } = renderHook(() => useCasesMutations(), { wrapper })

    await act(async () => {
      await result.current.removeDemo.mutateAsync('demo')
    })
    expect(invalidatedKeys(invalidate)).toContainEqual(['cases'])
    expect(invalidatedKeys(invalidate)).toContainEqual(['tags'])
    expect(invalidatedKeys(invalidate)).toContainEqual(['recaptureQueue'])
  })
})

// A deletion changes what the notes on the Capture name and link to, and for a Shared Case who
// deleted it (#2540).
function expectNotesReadAgain(keys: unknown[]) {
  expect(keys).toContainEqual(['notes', 'c1'])
  expect(keys).toContainEqual(['notes', 'count', 'c1'])
  expect(keys).toContainEqual(['notes', 'search', 'c1'])
  expect(keys).toContainEqual(['notes', 'captureDeletions', 'c1'])
}

describe('useCapturesMutations', () => {
  it('invalidates captures + counts on remove and favorites on toggle', async () => {
    const { invalidate, wrapper } = setup()
    const { result } = renderHook(() => useCapturesMutations('c1'), { wrapper })

    await act(async () => {
      await result.current.remove.mutateAsync('cap1')
    })
    expect(invalidatedKeys(invalidate)).toContainEqual(['captures', 'c1'])
    expect(invalidatedKeys(invalidate)).toContainEqual(['captureCounts'])
    expectNotesReadAgain(invalidatedKeys(invalidate))

    invalidate.mockClear()
    await act(async () => {
      await result.current.toggleFavorite.mutateAsync('cap1')
    })
    expect(invalidatedKeys(invalidate)).toContainEqual(['captures', 'favorites', 'c1'])
    expect(invalidatedKeys(invalidate)).toContainEqual(['captures', 'c1'])
  })
})

// A copy sends no new-Capture event, so its row gets its Selector chip from this alone (#812).
describe('useCapturesMutations.duplicate', () => {
  it.each([
    ['duplicated', 1],
    ['rejected', 0]
  ])('marks the selector matches stale %s: %i time(s)', async (status, times) => {
    api.captures.duplicate.mockResolvedValue({ status })
    const { invalidate, wrapper } = setup()
    const { result } = renderHook(() => useCapturesMutations('c1'), { wrapper })

    await act(async () => {
      await result.current.duplicate.mutateAsync('cap1')
    })
    const matchKeys = invalidatedKeys(invalidate).filter(
      (key) => JSON.stringify(key) === JSON.stringify(['captures', 'matchingSelectors', 'c1'])
    )
    expect(matchKeys).toHaveLength(times)
  })
})

// The database is right as soon as a delete or a copy returns, so a screen that still holds an older
// read has to read again (#998, #1014).
describe('the reads a delete or a copy of a Capture makes old', () => {
  const readsOf = (caseId: string) => ({
    captures: queryKeys.captures(caseId),
    inventory: queryKeys.exhibitInventory(caseId),
    manifest: queryKeys.manifestSnapshot(caseId),
    matchCounts: queryKeys.selectorMatchCounts(caseId),
    coverage: queryKeys.selectorCoverage(caseId),
    captureMatrix: queryKeys.selectorCaptureMatrix(caseId),
    matchingCaptures: queryKeys.selectorMatchingCaptures(caseId, ['s1']),
    extractedCategories: queryKeys.extractedDataCategories(caseId),
    extractedSubcategories: queryKeys.extractedDataSubcategories(caseId, 'links'),
    extractedItems: queryKeys.extractedDataItems(caseId, 'links', 'internal'),
    extractedCount: queryKeys.extractedDataCount(caseId),
    extractedSearch: queryKeys.extractedDataSearch(caseId, 'ferry'),
    search: queryKeys.search(caseId, 'ferry'),
    fieldSearch: queryKeys.fieldSearch(caseId, 'ferry')
  })
  const everyRead = Object.keys(readsOf('c1'))

  function setupSeeded() {
    const client = new QueryClient()
    for (const caseId of ['c1', 'c2'])
      for (const key of Object.values(readsOf(caseId))) client.setQueryData<unknown>(key, 'seeded')
    client.setQueryData<unknown>(queryKeys.recentActivity(10), 'seeded')
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children)
    const { result } = renderHook(() => useCapturesMutations('c1'), { wrapper })
    const old = (key: readonly unknown[]) => client.getQueryState(key)?.isInvalidated
    const oldReads = (caseId: string) =>
      Object.entries(readsOf(caseId))
        .filter(([, key]) => old(key))
        .map(([name]) => name)
    return { result, oldReads, activityIsOld: () => old(queryKeys.recentActivity(10)) }
  }

  it.each(['remove', 'removeMany', 'duplicate'] as const)(
    "%s marks every one of the Case's reads old, and no other Case's",
    async (mutation) => {
      api.captures.duplicate.mockResolvedValue({ status: 'duplicated' })
      const { result, oldReads, activityIsOld } = setupSeeded()
      expect(oldReads('c1')).toEqual([])

      await act(async () => {
        if (mutation === 'removeMany') await result.current.removeMany.mutateAsync(['cap1'])
        else await result.current[mutation].mutateAsync('cap1')
      })

      expect(oldReads('c1')).toEqual(everyRead)
      expect(oldReads('c2')).toEqual([])
      expect(activityIsOld()).toBe(true)
    }
  )

  it('a refused copy marks none of them old', async () => {
    api.captures.duplicate.mockResolvedValue({ status: 'rejected', reason: 'not_found' })
    const { result, oldReads, activityIsOld } = setupSeeded()

    await act(async () => {
      await result.current.duplicate.mutateAsync('cap1')
    })

    expect(oldReads('c1')).toEqual([])
    expect(activityIsOld()).toBe(false)
  })
})

describe('useCapturesMutations batch hooks (#394)', () => {
  it('removeMany invalidates captures, counts and favorites when something was deleted', async () => {
    const { invalidate, wrapper } = setup()
    const { result } = renderHook(() => useCapturesMutations('c1'), { wrapper })

    await act(async () => {
      await result.current.removeMany.mutateAsync(['cap1', 'cap2'])
    })
    expect(api.captures.deleteMany).toHaveBeenCalledWith({
      caseId: 'c1',
      captureIds: ['cap1', 'cap2']
    })
    const keys = invalidatedKeys(invalidate)
    expect(keys).toContainEqual(['captures', 'c1'])
    expect(keys).toContainEqual(['captureCounts'])
    expect(keys).toContainEqual(['captures', 'favorites', 'c1'])
    expectNotesReadAgain(keys)
  })

  it('removeMany still invalidates when every id was not_found: the cache showed rows already gone', async () => {
    api.captures.deleteMany.mockResolvedValue({
      outcomes: [{ captureId: 'ghost', status: 'rejected', reason: 'not_found' }],
      deletedIds: [],
      failedIds: [],
      manifest: { baseIndex: 0, committedEntries: 0 }
    })
    const { invalidate, wrapper } = setup()
    const { result } = renderHook(() => useCapturesMutations('c1'), { wrapper })

    await act(async () => {
      await result.current.removeMany.mutateAsync(['ghost'])
    })
    expect(invalidatedKeys(invalidate)).toContainEqual(['captures', 'c1'])
  })

  it('removeMany invalidates nothing when the batch deleted nothing and saw no stale ids', async () => {
    api.captures.deleteMany.mockResolvedValue({
      outcomes: [
        { captureId: 'cap1', status: 'rolled_back', stage: 'artifacts', error: 'Error (EBUSY)' },
        { captureId: 'cap1', status: 'rejected', reason: 'duplicate' }
      ],
      deletedIds: [],
      failedIds: ['cap1'],
      haltedAt: 'cap1',
      manifest: { baseIndex: 0, committedEntries: 0 }
    })
    const { invalidate, wrapper } = setup()
    const { result } = renderHook(() => useCapturesMutations('c1'), { wrapper })

    await act(async () => {
      await result.current.removeMany.mutateAsync(['cap1', 'cap1'])
    })
    expect(invalidate).not.toHaveBeenCalled()
  })

  it('setFavoriteMany invalidates favorites and captures', async () => {
    const { invalidate, wrapper } = setup()
    const { result } = renderHook(() => useCapturesMutations('c1'), { wrapper })

    await act(async () => {
      await result.current.setFavoriteMany.mutateAsync({ captureIds: ['cap1'], favorite: true })
    })
    expect(api.captures.setFavoriteMany).toHaveBeenCalledWith({
      caseId: 'c1',
      captureIds: ['cap1'],
      favorite: true
    })
    expect(invalidatedKeys(invalidate)).toContainEqual(['captures', 'favorites', 'c1'])
    expect(invalidatedKeys(invalidate)).toContainEqual(['captures', 'c1'])
  })
})

describe('useTagsMutations.addToCaptures (#394)', () => {
  it('invalidates each capture tag list and the tag counts', async () => {
    const { invalidate, wrapper } = setup()
    const { result } = renderHook(() => useTagsMutations('c1'), { wrapper })

    await act(async () => {
      await result.current.addToCaptures.mutateAsync({ captureIds: ['cap1', 'cap2'], tagId: 't1' })
    })
    expect(api.tags.addToCaptures).toHaveBeenCalledWith({
      caseId: 'c1',
      captureIds: ['cap1', 'cap2'],
      tagId: 't1'
    })
    const keys = invalidatedKeys(invalidate)
    expect(keys).toContainEqual(['tags', 'capture', 'cap1'])
    expect(keys).toContainEqual(['tags', 'capture', 'cap2'])
    expect(keys).toContainEqual(['tags', 'usageCounts'])
    expect(keys).toContainEqual(['tags', 'caseCount'])
  })

  it('rejects without a caseId instead of sending an unguarded batch', async () => {
    const { wrapper } = setup()
    const { result } = renderHook(() => useTagsMutations(), { wrapper })
    await expect(
      result.current.addToCaptures.mutateAsync({ captureIds: ['cap1'], tagId: 't1' })
    ).rejects.toThrow('caseId')
    expect(api.tags.addToCaptures).not.toHaveBeenCalled()
  })
})

describe('useRecaptureMutations.enqueueCaptures (#394)', () => {
  it('sends the case-scoped batch and invalidates the queue', async () => {
    const { invalidate, wrapper } = setup()
    const { result } = renderHook(() => useRecaptureMutations('c1'), { wrapper })

    await act(async () => {
      await result.current.enqueueCaptures.mutateAsync({ captureIds: ['cap1', 'cap2'] })
    })
    expect(api.recapture.enqueueCaptures).toHaveBeenCalledWith({
      caseId: 'c1',
      captureIds: ['cap1', 'cap2']
    })
    expect(invalidatedKeys(invalidate)).toContainEqual(['recaptureQueue'])
  })
})

describe('useTagsMutations', () => {
  it('invalidates tags and tag counts across operations', async () => {
    const { invalidate, wrapper } = setup()
    const { result } = renderHook(() => useTagsMutations(), { wrapper })

    await act(async () => {
      await result.current.create.mutateAsync({ name: 't', color: '#fff' })
    })
    expect(invalidatedKeys(invalidate)).toContainEqual(['tags'])

    invalidate.mockClear()
    await act(async () => {
      await result.current.remove.mutateAsync('t1')
    })
    const keys = invalidatedKeys(invalidate)
    expect(keys).toContainEqual(['tags'])
    expect(keys).toContainEqual(['tags', 'usageCounts'])
    expect(keys).toContainEqual(['tags', 'caseCount'])

    invalidate.mockClear()
    await act(async () => {
      await result.current.addToCapture.mutateAsync({ captureId: 'cap1', tagId: 't1' })
    })
    expect(invalidatedKeys(invalidate)).toContainEqual(['tags', 'capture', 'cap1'])

    invalidate.mockClear()
    await act(async () => {
      await result.current.removeFromCapture.mutateAsync({ captureId: 'cap1', tagId: 't1' })
    })
    expect(invalidatedKeys(invalidate)).toContainEqual(['tags', 'capture', 'cap1'])

    invalidate.mockClear()
    await act(async () => {
      await result.current.update.mutateAsync({ id: 't1', name: 'n', color: '#000' })
    })
    expect(invalidatedKeys(invalidate)).toContainEqual(['tags'])
  })

  // #876: an unspied client, because what matters is which cached reads go stale
  // under prefix matching, not which keys the hook names.
  describe('against a cache holding every tag read', () => {
    const TAG_READS = {
      list: tagsQueryOptions.queryKey,
      noteTags: noteTagsForCaseQueryOptions('c1').queryKey,
      cap1: tagsForCaptureQueryOptions('cap1').queryKey,
      cap2: tagsForCaptureQueryOptions('cap2').queryKey,
      caseCount: tagCountForCaseQueryOptions('c1').queryKey,
      usageCounts: tagUsageCountsForCaseQueryOptions('c1').queryKey,
      captureMatrix: tagCaptureMatrixQueryOptions('c1').queryKey,
      capturesWithAnyTag: tagCapturesWithAnyQueryOptions('c1', ['t1']).queryKey,
      selectionCounts: tagSelectionCountsQueryOptions('c1', ['cap1', 'cap2']).queryKey
    }
    const EVERY_READ = Object.keys(TAG_READS)

    function setupSeeded() {
      const client = new QueryClient()
      for (const key of Object.values(TAG_READS)) client.setQueryData<unknown>(key, 'seeded')
      // The tag main reports applying, so the list vouches for it.
      client.setQueryData(TAG_READS.list, [{ id: 't1', name: 't', color: '#336699' }])
      const wrapper = ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client }, children)
      const { result } = renderHook(() => useTagsMutations('c1'), { wrapper })
      const stale = () =>
        Object.entries(TAG_READS)
          .filter(([, key]) => client.getQueryState(key)?.isInvalidated)
          .map(([name]) => name)
      return { client, result, stale }
    }

    it('stales only the list and the note tags when the tagged note has no capture', async () => {
      const { result, stale } = setupSeeded()
      expect(stale()).toEqual([])

      await act(async () => {
        await result.current.applyToNote.mutateAsync({ noteId: 'note1', name: 't' })
      })

      expect(stale()).toEqual(['list', 'noteTags'])
    })

    it('also stales the capture and the membership reads when main tagged a capture', async () => {
      api.tags.applyToNote.mockResolvedValue({ tag: { id: 't1', name: 't' }, captureId: 'cap1' })
      const { result, stale } = setupSeeded()

      await act(async () => {
        await result.current.applyToNote.mutateAsync({ noteId: 'note1', name: 't' })
      })

      expect(stale()).toEqual(EVERY_READ.filter((name) => name !== 'cap2'))
    })

    // Neither touches the Capture's own tag (#2284), so no read of Captures goes stale.
    it.each(['removeFromNote', 'restoreToNote'] as const)(
      'stales only the list and the note tags on %s',
      async (write) => {
        const { result, stale } = setupSeeded()

        await act(async () => {
          await result.current[write].mutateAsync({ noteId: 'note1', tagId: 't1' })
        })

        expect(api.tags[write]).toHaveBeenCalledExactlyOnceWith({ noteId: 'note1', tagId: 't1' })
        expect(stale()).toEqual(['list', 'noteTags'])
      }
    )

    // Applying a name can restore a deleted tag, which then shows again on every
    // capture and note that kept it. The list leaves deleted tags out, so a tag
    // it does not hold may be a restored one.
    it('stales every tag read when the applied tag is not in the cached list', async () => {
      api.tags.applyToNote.mockResolvedValue({ tag: { id: 't-restored', name: 'old' } })
      const { result, stale } = setupSeeded()

      await act(async () => {
        await result.current.applyToNote.mutateAsync({ noteId: 'note1', name: 'old' })
      })

      expect(stale()).toEqual(EVERY_READ)
    })

    it('stales every tag read when the tag list was never read', async () => {
      const { client, result, stale } = setupSeeded()
      client.removeQueries({ queryKey: TAG_READS.list })

      await act(async () => {
        await result.current.applyToNote.mutateAsync({ noteId: 'note1', name: 't' })
      })

      expect(stale()).toEqual(EVERY_READ.filter((name) => name !== 'list'))
    })

    it('stales every tag read when the cached list holds the tag but is invalidated', async () => {
      const { client, result, stale } = setupSeeded()
      await client.invalidateQueries({ queryKey: TAG_READS.list })
      expect(stale()).toEqual(['list'])

      await act(async () => {
        await result.current.applyToNote.mutateAsync({ noteId: 'note1', name: 't' })
      })

      expect(stale()).toEqual(EVERY_READ)
    })

    // The per-capture lists and the note tags hold tag names and colors, so a write to the
    // tag itself can stale any of them.
    it.each<[string, (tags: ReturnType<typeof useTagsMutations>) => Promise<unknown>]>([
      ['create', (tags) => tags.create.mutateAsync({ name: 't' })],
      ['findOrCreate', (tags) => tags.findOrCreate.mutateAsync({ name: 't' })],
      ['update', (tags) => tags.update.mutateAsync({ id: 't1', name: 'n' })],
      ['remove', (tags) => tags.remove.mutateAsync('t1')],
      ['merge', (tags) => tags.merge.mutateAsync({ sourceId: 't1', targetId: 't2' })]
    ])('stales every tag read on %s', async (_name, run) => {
      const { result, stale } = setupSeeded()

      await act(async () => {
        await run(result.current)
      })

      expect(stale()).toEqual(EVERY_READ)
    })
  })
})

describe('useSelectorsMutations', () => {
  it('invalidates selector list, match counts, coverage and matching captures on every op', async () => {
    const { invalidate, wrapper } = setup()
    const { result } = renderHook(() => useSelectorsMutations('c1'), { wrapper })

    for (const run of [
      () => result.current.create.mutateAsync({ caseId: 'c1', pattern: 'p', isRegex: false }),
      () => result.current.update.mutateAsync({ id: 's1', pattern: 'p', isRegex: false }),
      () => result.current.remove.mutateAsync('s1'),
      () => result.current.bulkCreate.mutateAsync({ caseId: 'c1', selectors: [] })
    ]) {
      invalidate.mockClear()
      await act(async () => {
        await run()
      })
      const keys = invalidatedKeys(invalidate)
      expect(keys).toContainEqual(['selectors', 'c1'])
      expect(keys).toContainEqual(['selectors', 'matchCounts', 'c1'])
      expect(keys).toContainEqual(['selectors', 'coverage', 'c1'])
      // Not a prefix of ['selectors', 'c1'], so it needs its own line (#1203).
      expect(keys).toContainEqual(['selectors', 'matchingCaptures', 'c1'])
      // The captures list draws its Selector chips from this one (#812).
      expect(keys).toContainEqual(['captures', 'matchingSelectors', 'c1'])
    }
  })
})

// #868: a caller that reports its own failures opts out for its hook instance
// only, so the other callers of the same mutation still get the global notice.
describe('the global failure notice on the shared tag and selector writes', () => {
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: queryClient }, children)

  beforeEach(() => {
    vi.mocked(notify.error).mockClear()
    api.selectors.create.mockRejectedValue(new Error('disk full'))
    api.tags.findOrCreate.mockRejectedValue(new Error('disk full'))
    api.tags.addToCapture.mockRejectedValue(new Error('disk full'))
  })
  afterEach(() => queryClient.clear())

  const failEach = async (options?: { toast: false }) => {
    const { result } = renderHook(
      () => ({
        selectors: useSelectorsMutations('c1', options),
        tags: useTagsMutations('c1', options)
      }),
      { wrapper }
    )
    const { selectors, tags } = result.current
    await act(async () => {
      const failed = await Promise.allSettled([
        selectors.create.mutateAsync({ caseId: 'c1', pattern: 'p', isRegex: false }),
        tags.findOrCreate.mutateAsync({ name: 't' }),
        tags.addToCapture.mutateAsync({ captureId: 'cap1', tagId: 't1' })
      ])
      expect(failed.map(({ status }) => status)).toEqual(['rejected', 'rejected', 'rejected'])
    })
    return vi.mocked(notify.error).mock.calls.map(([message]) => message)
  }

  it('is raised once per failure by default, and not for a caller that opted out', async () => {
    expect(await failEach({ toast: false })).toEqual([])
    expect((await failEach()).sort()).toEqual([
      "Couldn't add tag to capture.",
      "Couldn't create selector.",
      "Couldn't create tag."
    ])
  })

  // At run time a wrong value or a misspelled field still raises the notice, so
  // the type is what catches it: pnpm typecheck fails if either line compiles.
  it('is silenced only by the exact opt-out, which the meta type enforces', async () => {
    const optOut: MutationMeta = { toast: false }
    // @ts-expect-error toast is a boolean
    const wrongValue: MutationMeta = { toast: 'false' }
    // @ts-expect-error no such field
    const misspelled: MutationMeta = { toats: false }

    const notices = async (meta: MutationMeta) => {
      vi.mocked(notify.error).mockClear()
      const mutationFn = () => Promise.reject(new Error('disk full'))
      await new MutationObserver(queryClient, { mutationFn, meta }).mutate().catch(() => undefined)
      return vi.mocked(notify.error).mock.calls.length
    }
    expect(await notices(optOut)).toBe(0)
    expect(await notices(wrongValue)).toBe(1)
    expect(await notices(misspelled)).toBe(1)
  })
})

describe('useNotesMutations', () => {
  // The reference-edges key is asserted explicitly because ['notes', caseId]
  // does not prefix-match ['notes', 'referenceEdges', caseId]: without its own
  // invalidation line the Overview map would survive every note write (#402).
  it('invalidates notes, count, search and reference edges on create/update/remove', async () => {
    const { invalidate, wrapper } = setup()
    const { result } = renderHook(() => useNotesMutations('c1'), { wrapper })

    for (const run of [
      () => result.current.create.mutateAsync({ caseId: 'c1', body: 'x' }),
      () => result.current.update.mutateAsync({ id: 'n1', body: 'y' }),
      () => result.current.remove.mutateAsync('n1')
    ]) {
      invalidate.mockClear()
      await act(async () => {
        await run()
      })
      const keys = invalidatedKeys(invalidate)
      expect(keys).toContainEqual(['notes', 'c1'])
      expect(keys).toContainEqual(['notes', 'count', 'c1'])
      expect(keys).toContainEqual(['notes', 'search', 'c1'])
      expect(keys).toContainEqual(['notes', 'referenceEdges', 'c1'])
    }
  })
})

describe('useExtractedDataMutations', () => {
  it('invalidates all extracted-data queries on reprocess', async () => {
    const { invalidate, wrapper } = setup()
    const { result } = renderHook(() => useExtractedDataMutations('c1'), { wrapper })

    await act(async () => {
      await result.current.reprocess.mutateAsync()
    })
    const keys = invalidatedKeys(invalidate)
    expect(keys).toContainEqual(['extractedData', 'categories', 'c1'])
    expect(keys).toContainEqual(['extractedData', 'count', 'c1'])
    expect(keys).toContainEqual(['extractedData', 'subcategories', 'c1'])
    expect(keys).toContainEqual(['extractedData', 'items', 'c1'])
    expect(keys).toContainEqual(['extractedData', 'search', 'c1'])
    expect(keys).toContainEqual(['search', 'fields', 'c1'])
  })
})

describe('useAnnotationsMutations', () => {
  it('invalidates the capture annotations on save/pin/delete', async () => {
    const { invalidate, wrapper } = setup()
    const { result } = renderHook(() => useAnnotationsMutations('cap1'), { wrapper })

    for (const run of [
      () =>
        result.current.save.mutateAsync({
          captureId: 'cap1',
          shapes: [],
          imageWidth: 1,
          imageHeight: 1
        }),
      () => result.current.upsertPin.mutateAsync({ captureId: 'cap1', body: 'b' }),
      () => result.current.deletePin.mutateAsync('pin1'),
      () => result.current.deleteAll.mutateAsync('cap1')
    ]) {
      invalidate.mockClear()
      await act(async () => {
        await run()
      })
      expect(invalidatedKeys(invalidate)).toContainEqual(['annotations', 'cap1'])
    }
  })

  // An editor opened before a save answers starts from the cache (#2530).
  describe('save', () => {
    const box = {
      kind: 'rect' as const,
      id: 'box',
      x: 1,
      y: 2,
      w: 3,
      h: 4,
      stroke: '#000',
      strokeWidth: 2
    }
    const params = { captureId: 'cap1', shapes: [box], imageWidth: 640, imageHeight: 480 }

    async function sendHeld(held: unknown) {
      const { client, invalidate, wrapper } = setup()
      client.setQueryData(queryKeys.annotations('cap1'), held)
      let fail: (e: Error) => void = () => {}
      api.annotations.save.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)))
      const { result } = renderHook(() => useAnnotationsMutations('cap1'), { wrapper })
      act(() => result.current.save.mutate(params))
      await vi.waitFor(() => expect(api.annotations.save).toHaveBeenCalled())
      return { client, invalidate, fail: (e: Error) => fail(e) }
    }

    it('holds the layer being sent before the save answers', async () => {
      const stored = {
        captureId: 'cap1',
        schemaVersion: 1,
        shapes: [],
        imageWidth: 10,
        imageHeight: 10,
        updatedAt: 'save-1',
        updatedBy: null
      }
      const { client } = await sendHeld({ annotations: stored, pins: [] })
      expect(client.getQueryData(queryKeys.annotations('cap1'))).toEqual({
        annotations: {
          ...stored,
          shapes: [box],
          imageWidth: 640,
          imageHeight: 480,
          // Not the stored layer's: an editor takes a layer only when its version changes.
          updatedAt: expect.stringMatching(/^pending:/)
        },
        pins: []
      })
    })

    // The editor's own saves (#2535): the same bookkeeping, with no toast when they fail.
    it('holds the layer a quiet save sends, and drops it when that save fails', async () => {
      const { client, wrapper } = setup()
      client.setQueryData(queryKeys.annotations('cap1'), { annotations: null, pins: [] })
      let fail: (e: Error) => void = () => {}
      api.annotations.save.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)))
      const { result } = renderHook(() => useAnnotationsMutations('cap1'), { wrapper })
      act(() => result.current.saveQuietly.mutate(params))
      await vi.waitFor(() =>
        expect(client.getQueryData(queryKeys.annotations('cap1'))).toMatchObject({
          annotations: { shapes: [box], updatedAt: expect.stringMatching(/^pending:/) }
        })
      )
      await act(async () => fail(new Error('disk full')))
      await vi.waitFor(() =>
        expect(client.getQueryData(queryKeys.annotations('cap1'))).toEqual({
          annotations: null,
          pins: []
        })
      )
    })

    it('holds a first layer too, and reads the layer again when the save fails', async () => {
      const { client, invalidate, fail } = await sendHeld({ annotations: null, pins: [] })
      expect(client.getQueryData(queryKeys.annotations('cap1'))).toMatchObject({
        annotations: { captureId: 'cap1', shapes: [box], imageWidth: 640, imageHeight: 480 }
      })
      invalidate.mockClear()
      await act(async () => fail(new Error('disk full')))
      await vi.waitFor(() =>
        expect(invalidatedKeys(invalidate)).toContainEqual(['annotations', 'cap1'])
      )
      expect(client.getQueryData(queryKeys.annotations('cap1'))).toEqual({
        annotations: null,
        pins: []
      })
    })

    it('leaves a layer that replaced the failed one in the cache alone', async () => {
      const { client, invalidate, fail } = await sendHeld({ annotations: null, pins: [] })
      const newer = { annotations: { updatedAt: 'save-2', shapes: [] }, pins: [] }
      client.setQueryData(queryKeys.annotations('cap1'), newer)
      invalidate.mockClear()
      await act(async () => fail(new Error('disk full')))
      await vi.waitFor(() =>
        expect(invalidatedKeys(invalidate)).toContainEqual(['annotations', 'cap1'])
      )
      expect(client.getQueryData(queryKeys.annotations('cap1'))).toEqual(newer)
    })

    describe('with several unanswered', () => {
      const layer = (updatedAt: string) => ({
        captureId: 'cap1',
        schemaVersion: 1,
        shapes: [],
        imageWidth: 10,
        imageHeight: 10,
        updatedAt,
        updatedBy: null
      })

      // Each save goes out from a hook of its own that is gone before the answer, as an editor's
      // is when the Operator moves to another Capture.
      async function sendEach(held: unknown, count: number) {
        const { client, invalidate, wrapper } = setup()
        const key = queryKeys.annotations('cap1')
        if (held !== undefined) client.setQueryData(key, held)
        api.annotations.save.mockClear()
        const replies: Array<{ ok: (stored: unknown) => void; fail: (e: Error) => void }> = []
        const send = async () => {
          const number = replies.length + 1
          api.annotations.save.mockImplementationOnce(
            () => new Promise((ok, fail) => replies.push({ ok, fail }))
          )
          const { result, unmount } = renderHook(() => useAnnotationsMutations('cap1'), { wrapper })
          act(() => result.current.save.mutate({ ...params, imageWidth: number }))
          await vi.waitFor(() => expect(replies).toHaveLength(number))
          unmount()
        }
        for (let i = 0; i < count; i++) await send()
        invalidate.mockClear()
        return {
          client,
          send,
          // '2 ok' stores the second save's layer as `save-2`; '2 fails' refuses it.
          answer: (what: string) =>
            act(async () => {
              const [number, outcome] = what.split(' ')
              const reply = replies[Number(number) - 1]
              if (outcome === 'ok') reply.ok(layer(`save-${number}`))
              else if (outcome === 'removes') reply.ok(null)
              else reply.fail(new Error('disk full'))
              await new Promise((resolve) => setTimeout(resolve, 0))
            }),
          version: () =>
            client.getQueryData<{ annotations: { updatedAt: string } | null }>(key)?.annotations
              ?.updatedAt ?? null,
          pendingWidth: () =>
            client.getQueryData<{ annotations: { imageWidth: number } | null }>(key)?.annotations
              ?.imageWidth,
          reads: () => invalidatedKeys(invalidate).length
        }
      }

      const PENDING = expect.stringMatching(/^pending:/)
      // `then` is the cached layer's version after each answer.
      it.each([
        { answers: ['1 ok', '2 ok'], then: [PENDING, 'save-2'] },
        { answers: ['1 ok', '2 fails'], then: [PENDING, 'save-1'] },
        { answers: ['1 fails', '2 ok'], then: [PENDING, 'save-2'] },
        { answers: ['1 fails', '2 fails'], then: [PENDING, 'stored'] },
        { answers: ['2 ok', '1 ok'], then: ['save-2', 'save-2'] },
        { answers: ['2 ok', '1 fails'], then: ['save-2', 'save-2'] },
        { answers: ['2 fails', '1 ok'], then: ['stored', 'save-1'] },
        { answers: ['2 fails', '1 fails'], then: ['stored', 'stored'] },
        { answers: ['1 ok', '2 fails', '3 fails'], then: [PENDING, PENDING, 'save-1'] },
        { answers: ['2 ok', '1 ok', '3 fails'], then: [PENDING, PENDING, 'save-2'] },
        { answers: ['3 fails', '2 ok', '1 ok'], then: ['stored', 'save-2', 'save-2'] }
      ])('ends on the newest stored layer, answered $answers', async ({ answers, then }) => {
        const held = { annotations: layer('stored'), pins: [] }
        const { answer, version, pendingWidth, reads } = await sendEach(held, answers.length)
        for (const [i, what] of answers.entries()) {
          await answer(what)
          expect(version()).toEqual(then[i])
          if (then[i] === PENDING) expect(pendingWidth()).toBe(answers.length)
          // Read again once, after the last answer: an earlier read could replace a pending layer.
          expect(reads()).toBe(i === answers.length - 1 ? 1 : 0)
        }
      })

      it('goes back to no layer when nothing was stored before them', async () => {
        const { client, answer } = await sendEach({ annotations: null, pins: [] }, 3)
        for (const what of ['1 fails', '2 fails', '3 fails']) await answer(what)
        expect(client.getQueryData(queryKeys.annotations('cap1'))).toEqual({
          annotations: null,
          pins: []
        })
      })

      // A save that leaves no annotation answers with no layer.
      it('holds no layer once the newest save removed it', async () => {
        const { answer, version } = await sendEach({ annotations: layer('stored'), pins: [] }, 2)
        await answer('1 ok')
        await answer('2 removes')
        expect(version()).toBeNull()
      })

      it('goes back to a layer first read after the first save was sent', async () => {
        const { client, send, answer, version } = await sendEach(undefined, 1)
        client.setQueryData(queryKeys.annotations('cap1'), {
          annotations: layer('stored'),
          pins: []
        })
        await send()
        expect(version()).toEqual(PENDING)
        await answer('1 fails')
        await answer('2 fails')
        expect(version()).toBe('stored')
      })

      it('goes back to the older save, not to a read from before it', async () => {
        const read = { annotations: layer('stored'), pins: [] }
        const { client, answer, version } = await sendEach(read, 2)
        // As the read after a pin change leaves it.
        client.setQueryData(queryKeys.annotations('cap1'), read)
        await answer('1 ok')
        await answer('2 fails')
        expect(version()).toBe('save-1')
      })

      it('starts over from what is stored once all are answered', async () => {
        const { send, answer, version } = await sendEach(
          { annotations: layer('stored'), pins: [] },
          2
        )
        await answer('1 ok')
        await answer('2 ok')
        await send()
        expect(version()).toEqual(PENDING)
        await answer('3 fails')
        expect(version()).toBe('save-2')
      })
    })
  })
})

describe('useSettingsMutations', () => {
  // A save of the operator name also rereads the inventories (X47); tests/renderer/api/settings
  // pins that. Every other setting writes the cache and nothing else.
  it('writes the settings cache without invalidating anything', async () => {
    const { invalidate, setQueryData, wrapper } = setup()
    api.settings.update.mockResolvedValue({ theme: 'dark' })
    const { result } = renderHook(() => useSettingsMutations(), { wrapper })

    await act(async () => {
      await result.current.update.mutateAsync({ theme: 'dark' })
    })
    expect(setQueryData).toHaveBeenCalledWith(['settings'], { theme: 'dark' })
    expect(invalidate).not.toHaveBeenCalled()
  })
})
