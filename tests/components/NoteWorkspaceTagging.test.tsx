// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { Editor } from '@tiptap/react'
import type { Note } from '@shared/types'

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ caseId: 'case-1' }),
  useNavigate: () => vi.fn(),
  useBlocker: vi.fn()
}))
vi.mock('@renderer/lib/notify', () => ({
  notify: { error: vi.fn(), warn: vi.fn(), success: vi.fn(), info: vi.fn() }
}))

import { NotesOverview } from '@renderer/components/notes/NotesOverview'
import { notify } from '@renderer/lib/notify'
import { useAppStore } from '@renderer/stores/appStore'
import { fakeBridge } from '../renderer/fakeBridge'
import { stubResizeObserver } from './resizeObserverStub'

const NOTE: Note = {
  id: 'note-1',
  caseId: 'case-1',
  title: 'Payments',
  body: 'wire transfer',
  createdAt: '2026-08-24T00:00:00Z',
  updatedAt: '2026-08-24T00:00:00Z'
}

const create = vi.fn()
const update = vi.fn()
const applyToNote = vi.fn()

beforeEach(() => {
  vi.clearAllMocks()
  stubResizeObserver()
  localStorage.clear()
  window.matchMedia = vi
    .fn()
    .mockReturnValue({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })
  useAppStore.getState().setSelectedNoteId(null)
  let stored = NOTE
  create.mockImplementation(async () => ({ ...NOTE, id: 'note-2' }))
  update.mockImplementation(async (draft: Partial<Note>) => (stored = { ...stored, ...draft }))
  applyToNote.mockImplementation(async () => ({ tag: { id: 't1', name: 'wire-transfer' } }))
  fakeBridge({
    notes: {
      list: vi.fn(async () => [stored]),
      create,
      update,
      captureDeletions: vi.fn(async () => [])
    },
    captures: { list: vi.fn(async () => []) },
    selectors: { list: vi.fn(async () => []), matchCounts: vi.fn(async () => ({})) },
    tags: {
      list: vi.fn(async () => []),
      usageCountsForCase: vi.fn(async () => ({})),
      applyToNote
    }
  })
})

afterEach(cleanup)

async function openNote(): Promise<Editor> {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
  })
  render(
    <QueryClientProvider client={client}>
      <NotesOverview />
    </QueryClientProvider>
  )
  const body = (await screen.findByTestId('note-body-input')) as HTMLElement & { editor: Editor }
  expect(body.textContent).toBe('wire transfer')
  return body.editor
}

/**
 * Select the whole body with a real DOM Range, release the mouse, then apply the
 * Tag action. The editor reads the passage from its own document, so a stubbed
 * Selection would read as empty.
 */
async function tagTheBody(editor: Editor): Promise<void> {
  const { dom } = editor.view
  const range = document.createRange()
  range.selectNodeContents(dom.querySelector('p')!)
  const selection = window.getSelection()!
  selection.removeAllRanges()
  selection.addRange(range)
  fireEvent.mouseUp(dom)
  fireEvent.click(await screen.findByTestId('note-selection-tag'))
  await act(async () => {
    fireEvent.click(screen.getByTestId('note-selection-confirm-submit'))
  })
}

describe('Notes workspace tagging (#874)', () => {
  it('tags the open note, and creates none', async () => {
    const editor = await openNote()

    await tagTheBody(editor)

    await waitFor(() =>
      expect(applyToNote).toHaveBeenCalledExactlyOnceWith({
        noteId: 'note-1',
        name: 'wire-transfer'
      })
    )
    expect(create).not.toHaveBeenCalled()
  })

  it('saves an unsaved edit before it applies the tag', async () => {
    const editor = await openNote()
    act(() => void editor.commands.insertContentAt(1, 'second '))
    expect(update).not.toHaveBeenCalled()

    await tagTheBody(editor)

    await waitFor(() =>
      expect(applyToNote).toHaveBeenCalledExactlyOnceWith({
        noteId: 'note-1',
        name: 'second-wire-transfer'
      })
    )
    expect(update).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        id: 'note-1',
        bodyDoc: expect.stringContaining('second wire transfer')
      })
    )
    expect(update.mock.invocationCallOrder[0]).toBeLessThan(applyToNote.mock.invocationCallOrder[0])
    expect(create).not.toHaveBeenCalled()
  })

  it('applies no tag when the unsaved edit cannot be saved', async () => {
    update.mockRejectedValue(new Error('disk full'))
    const editor = await openNote()
    act(() => void editor.commands.insertContentAt(1, 'second '))

    await tagTheBody(editor)

    await waitFor(() =>
      expect(notify.error).toHaveBeenCalledWith(
        "Couldn't apply the tag",
        expect.objectContaining({
          cause: expect.objectContaining({ message: 'Save the note before tagging it' })
        })
      )
    )
    expect(applyToNote).not.toHaveBeenCalled()
    expect(create).not.toHaveBeenCalled()
  })
})
