// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { followNoteSaveRequests, useNoteSave } from '@renderer/lib/noteSaves'
import { fakeBridge } from './fakeBridge'

const noteUnsaved = vi.fn<(unsaved: boolean) => Promise<void>>(async () => {})
const notesSaved = vi.fn<(requestId: number, saved: boolean) => Promise<void>>(async () => {})
let ask: (payload: { requestId: number }) => void
let stop: () => void

beforeEach(() => {
  noteUnsaved.mockClear()
  notesSaved.mockClear()
  fakeBridge({
    app: { noteUnsaved, notesSaved },
    onSaveNotes: (listener: typeof ask) => {
      ask = listener
      return () => {}
    }
  })
  stop = followNoteSaveRequests()
})
afterEach(() => stop())

const reports = () => noteUnsaved.mock.calls.map(([unsaved]) => unsaved)

async function askToSave(requestId: number) {
  ask({ requestId })
  await act(async () => {})
}

describe('saving notes for a quit', () => {
  it('tells main that the page is there, and answers when no note is open', async () => {
    expect(reports()).toEqual([false])
    await askToSave(4)
    expect(notesSaved.mock.calls).toEqual([[4, true]])
  })

  it('reports a change of the whole page only, not every keystroke', () => {
    const first = renderHook(() => useNoteSave(async () => true))
    const second = renderHook(() => useNoteSave(async () => true))
    first.result.current(true)
    first.result.current(true)
    second.result.current(true)
    first.result.current(false)
    expect(reports()).toEqual([false, true])
    second.unmount()
    expect(reports()).toEqual([false, true, false])
    first.unmount()
  })

  it('saves every open note and answers once all are stored', async () => {
    let finish!: (saved: boolean) => void
    const slow = vi.fn(() => new Promise<boolean>((resolve) => (finish = resolve)))
    const quick = vi.fn(async () => true)
    const first = renderHook(() => useNoteSave(slow))
    const second = renderHook(() => useNoteSave(quick))
    await askToSave(1)
    expect(slow).toHaveBeenCalledTimes(1)
    expect(quick).toHaveBeenCalledTimes(1)
    expect(notesSaved).not.toHaveBeenCalled()
    finish(true)
    await act(async () => {})
    expect(notesSaved.mock.calls).toEqual([[1, true]])
    first.unmount()
    second.unmount()
  })

  it.each([
    ['answers false', async () => false],
    ['rejects', async () => Promise.reject(new Error('Disk full'))]
  ])('answers that a note is not saved when its save %s', async (_, save) => {
    const failing = renderHook(() => useNoteSave(save))
    const saved = renderHook(() => useNoteSave(async () => true))
    await askToSave(2)
    expect(notesSaved.mock.calls).toEqual([[2, false]])
    failing.unmount()
    saved.unmount()
  })
})
