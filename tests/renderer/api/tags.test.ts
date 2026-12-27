import { describe, it, expect, vi } from 'vitest'
import { QueryClient } from '@tanstack/react-query'
import {
  invalidateAfterTagApply,
  invalidateTagCounts,
  tagCapturesWithAnyQueryOptions,
  tagsQueryOptions
} from '@renderer/lib/api/tags'
import { queryKeys } from '@renderer/lib/api/keys'
import { fakeBridge } from '../fakeBridge'

// The invalidation lists the tag mutations and the extension-attach listener
// share (#852). Asserted here, beside the mutations, so the two callers cannot
// drift apart without a failing test.
describe('tag cache invalidation', () => {
  const spyOnClient = () => {
    const client = new QueryClient()
    const spy = vi.spyOn(client, 'invalidateQueries')
    const keys = (): unknown[] => spy.mock.calls.map(([filters]) => filters?.queryKey)
    return { client, keys }
  }

  // The capture list's tag filter (#918) and the batch picker's selection
  // counts (#665) are in the list: both are membership derived, so a write
  // that moves a count also moves what they show.
  it('invalidates every read derived from tag membership', () => {
    const { client, keys } = spyOnClient()

    invalidateTagCounts(client)

    expect(keys()).toEqual([
      ['tags', 'usageCounts'],
      ['tags', 'caseCount'],
      ['tags', 'captureMatrix'],
      ['tags', 'capturesWithAnyTag'],
      ['tags', 'selectionCounts']
    ])
  })

  // An extension apply is find-or-create plus attach, so it stales the tag list
  // (a new tag may exist), that capture's tags, and every count.
  it('covers the tag list, the capture the tag landed on, and the counts', () => {
    const { client, keys } = spyOnClient()

    invalidateAfterTagApply(client, 'cap-1')

    expect(keys()).toEqual([
      queryKeys.tagsList,
      queryKeys.tagsForCapture('cap-1'),
      ['tags', 'usageCounts'],
      ['tags', 'caseCount'],
      ['tags', 'captureMatrix'],
      ['tags', 'capturesWithAnyTag'],
      ['tags', 'selectionCounts']
    ])
  })

  // Read off the cache rather than the call list: a prefix key names no capture
  // and still stales every one of them (#876).
  it('leaves an unrelated capture and every note valid', () => {
    const client = new QueryClient()
    const isStale = (key: readonly unknown[]) => client.getQueryState(key)?.isInvalidated
    const keys = [
      tagsQueryOptions.queryKey,
      queryKeys.tagsForCapture('cap-1'),
      queryKeys.tagsForCapture('cap-2'),
      queryKeys.tagsForNote('note-1')
    ]
    for (const key of keys) client.setQueryData<unknown>(key, [])

    invalidateAfterTagApply(client, 'cap-1')

    expect(keys.map(isStale)).toEqual([true, true, false, false])
  })
})

describe('tagCapturesWithAnyQueryOptions (#918)', () => {
  it('keys under the prefix the membership invalidation clears', () => {
    const { queryKey } = tagCapturesWithAnyQueryOptions('case1', ['t1', 't2'])

    expect(queryKey).toEqual(['tags', 'capturesWithAnyTag', 'case1', 't1', 't2'])
    expect(queryKey.slice(0, 2)).toEqual([...queryKeys.tagCapturesWithAnyAll])
  })

  it('is disabled without a case or without a tag', () => {
    expect(tagCapturesWithAnyQueryOptions('', ['t1']).enabled).toBe(false)
    expect(tagCapturesWithAnyQueryOptions('case1', []).enabled).toBe(false)
    expect(tagCapturesWithAnyQueryOptions('case1', ['t1']).enabled).toBe(true)
  })

  it('asks main for the captures carrying any of the given tags', async () => {
    const capturesWithAnyTag = vi.fn(async () => ['c1', 'c2'])
    fakeBridge({ tags: { capturesWithAnyTag } })
    const client = new QueryClient()

    await expect(
      client.fetchQuery(tagCapturesWithAnyQueryOptions('case1', ['t1', 't2']))
    ).resolves.toEqual(['c1', 'c2'])
    expect(capturesWithAnyTag).toHaveBeenCalledWith('case1', ['t1', 't2'])
  })
})
