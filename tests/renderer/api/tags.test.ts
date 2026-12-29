import { describe, it, expect, vi } from 'vitest'
import { QueryClient } from '@tanstack/react-query'
import {
  invalidateAfterTagApply,
  invalidateTagCounts,
  noteTagsForCaseQueryOptions,
  tagCapturesWithAnyQueryOptions,
  tagsQueryOptions
} from '@renderer/lib/api/tags'
import { queryKeys } from '@renderer/lib/api/keys'
import { fakeBridge } from '../fakeBridge'

// What a membership write by the tag mutations stales, and what the
// extension-attach listener stales (#852).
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

  // An extension apply is find-or-create plus attach, and the event carries no
  // tag id. The tag may be a deleted one the apply restored, which shows again on
  // every capture and note that kept it, so one prefix covers them all.
  it('invalidates the whole tag prefix after an extension apply', () => {
    const { client, keys } = spyOnClient()

    invalidateAfterTagApply(client, 'cap-1')

    expect(keys()).toEqual([queryKeys.tags])
  })

  // Read off the cache rather than the call list, so this holds whichever keys
  // the function names (#876).
  it('stales an unrelated capture and the note tags after an extension apply', () => {
    const client = new QueryClient()
    const isStale = (key: readonly unknown[]) => client.getQueryState(key)?.isInvalidated
    const keys = [
      tagsQueryOptions.queryKey,
      queryKeys.tagsForCapture('cap-1'),
      queryKeys.tagsForCapture('cap-2'),
      queryKeys.noteTagsForCase('case-1')
    ]
    for (const key of keys) client.setQueryData<unknown>(key, [])

    invalidateAfterTagApply(client, 'cap-1')

    expect(keys.map(isStale)).toEqual([true, true, true, true])
  })
})

describe('noteTagsForCaseQueryOptions (#859)', () => {
  it('keys by case, under the prefix a note tag write clears', () => {
    const { queryKey } = noteTagsForCaseQueryOptions('case1')

    expect(queryKey).toEqual(['tags', 'noteTags', 'case1'])
    expect(queryKey.slice(0, 2)).toEqual([...queryKeys.noteTagsAll])
  })

  it('is disabled without a case', () => {
    expect(noteTagsForCaseQueryOptions('').enabled).toBe(false)
    expect(noteTagsForCaseQueryOptions('case1').enabled).toBe(true)
  })

  it('asks main for the note tags of the case', async () => {
    const byNote = { n1: [{ id: 't1', name: 'evidence', own: true, others: [] }] }
    const noteTagsForCase = vi.fn(async () => byNote)
    fakeBridge({ tags: { noteTagsForCase } })

    await expect(
      new QueryClient().fetchQuery(noteTagsForCaseQueryOptions('case1'))
    ).resolves.toEqual(byNote)
    expect(noteTagsForCase).toHaveBeenCalledExactlyOnceWith('case1')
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
