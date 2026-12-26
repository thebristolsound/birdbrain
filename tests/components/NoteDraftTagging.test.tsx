// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useState } from 'react'
import type { Editor } from '@tiptap/react'
import type { ReactNode } from 'react'
import type { Note } from '@shared/types'

vi.mock('@renderer/lib/notify', () => ({
  notify: { error: vi.fn(), warn: vi.fn(), success: vi.fn(), info: vi.fn() }
}))

import { AddNoteModal } from '@renderer/components/notes/AddNoteModal'
import { fakeBridge } from '../renderer/fakeBridge'

const CASE_ID = 'case-1'

function wrap(children: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={client}>{children}</QueryClientProvider>)
}

function noteRow(id: string): Note {
  return {
    id,
    caseId: CASE_ID,
    title: 'draft',
    body: '',
    createdAt: '2026-08-24T00:00:00Z',
    updatedAt: '2026-08-24T00:00:00Z'
  }
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

interface Stubs {
  create: ReturnType<typeof vi.fn>
  update: ReturnType<typeof vi.fn>
  applyToNote: ReturnType<typeof vi.fn>
}

function stubBridge(): Stubs {
  const create = vi.fn(async () => noteRow('note-1'))
  const update = vi.fn(async () => noteRow('note-1'))
  const applyToNote = vi.fn(async () => ({ tag: { id: 't1', name: 'wire-transfer' } }))
  fakeBridge({
    notes: { create, update, list: vi.fn(async () => []) },
    captures: { list: vi.fn(async () => []) },
    selectors: { list: vi.fn(async () => []), matchCounts: vi.fn(async () => ({})) },
    tags: {
      list: vi.fn(async () => []),
      usageCountsForCase: vi.fn(async () => ({})),
      applyToNote
    }
  })
  return { create, update, applyToNote }
}

/**
 * Write `text` in the note and select it with a real DOM Range, then release
 * the mouse. The editor reads the passage from its own document, so a stubbed
 * Selection would read as empty.
 * What is under test here is the draft lifecycle the Tag action forces, not
 * the geometry — that has its own test.
 */
function selectInEditor(text: string): void {
  const { editor } = screen.getByTestId('add-note-body') as HTMLElement & { editor: Editor }
  act(() => void editor.commands.insertContent(text))
  const dom = editor.view.dom
  expect(dom.textContent).toBe(text)
  const range = document.createRange()
  range.selectNodeContents(dom.querySelector('p')!)
  const selection = window.getSelection()!
  selection.removeAllRanges()
  selection.addRange(range)
  fireEvent.mouseUp(dom)
}

async function tagTheSelection(): Promise<void> {
  fireEvent.click(await screen.findByTestId('note-selection-tag'))
  await act(async () => {
    fireEvent.click(screen.getByTestId('note-selection-confirm-submit'))
  })
}

beforeEach(() => {
  vi.restoreAllMocks()
})

afterEach(cleanup)

describe('AddNoteModal draft tagging (#391)', () => {
  function renderModal() {
    return wrap(
      <AddNoteModal
        open
        caseId={CASE_ID}
        captureId="cap-1"
        captureTitle="Sign-in page"
        captureUrl="https://meridian-trust.example/login"
        onClose={vi.fn()}
      />
    )
  }

  it('writes the draft out against its capture, then updates on Save', async () => {
    const { create, update, applyToNote } = stubBridge()
    renderModal()

    selectInEditor('wire transfer')
    await tagTheSelection()

    await waitFor(() => expect(create).toHaveBeenCalledTimes(1))
    // captureId travels with the create, so main's R15 rule reaches the
    // capture as well as the note.
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ caseId: CASE_ID, captureId: 'cap-1' })
    )
    expect(applyToNote).toHaveBeenCalledWith({ noteId: 'note-1', name: 'wire-transfer' })

    await act(async () => {
      fireEvent.click(screen.getByTestId('add-note-submit'))
    })
    expect(create).toHaveBeenCalledTimes(1)
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ id: 'note-1' }))
  })

  /**
   * Keeps the modal mounted and swaps its capture props, so closing it and
   * reopening on another capture is a prop change, not a remount. No current
   * screen does this; the captures route unmounts the modal on close.
   */
  function ReopenHarness() {
    const [open, setOpen] = useState(true)
    const [capture, setCapture] = useState({ id: 'cap-1', title: 'Sign-in page' })
    return (
      <>
        <button
          data-testid="reopen-on-cap-2"
          onClick={() => {
            setCapture({ id: 'cap-2', title: 'Profile page' })
            setOpen(true)
          }}
        />
        <AddNoteModal
          open={open}
          caseId={CASE_ID}
          captureId={capture.id}
          captureTitle={capture.title}
          captureUrl={`https://meridian-trust.example/${capture.id}`}
          onClose={() => setOpen(false)}
        />
      </>
    )
  }

  it('closing a tagged draft does not leave Save pointed at the note it wrote out', async () => {
    const { create, update } = stubBridge()
    create.mockImplementationOnce(async () => noteRow('note-1'))
    create.mockImplementationOnce(async () => noteRow('note-2'))
    wrap(<ReopenHarness />)

    selectInEditor('wire transfer')
    await tagTheSelection()
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByText('Cancel'))
    fireEvent.click(screen.getByTestId('reopen-on-cap-2'))
    fireEvent.change(screen.getByTestId('add-note-title'), { target: { value: 'Note B' } })
    await act(async () => {
      fireEvent.click(screen.getByTestId('add-note-submit'))
    })

    expect(update).not.toHaveBeenCalled()
    expect(create).toHaveBeenLastCalledWith(
      expect.objectContaining({ captureId: 'cap-2', title: 'Note B' })
    )
  })

  it('a create still in flight at close does not rebind the modal reopened on another capture (#890)', async () => {
    const { create, update } = stubBridge()
    const pending = deferred<Note>()
    create.mockImplementationOnce(() => pending.promise)
    create.mockImplementationOnce(async () => noteRow('note-2'))
    wrap(<ReopenHarness />)

    selectInEditor('wire transfer')
    await tagTheSelection()
    expect(create).toHaveBeenCalledTimes(1)
    expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ captureId: 'cap-1' }))

    fireEvent.click(screen.getByText('Cancel'))
    fireEvent.click(screen.getByTestId('reopen-on-cap-2'))
    await act(async () => {
      pending.resolve(noteRow('note-1'))
    })

    fireEvent.change(screen.getByTestId('add-note-title'), { target: { value: 'Note B' } })
    await act(async () => {
      fireEvent.click(screen.getByTestId('add-note-submit'))
    })

    // Note A keeps its title and body; note B is created against its own capture.
    expect(update).not.toHaveBeenCalled()
    expect(create).toHaveBeenCalledTimes(2)
    expect(create).toHaveBeenLastCalledWith(
      expect.objectContaining({ captureId: 'cap-2', title: 'Note B' })
    )
  })
})
