// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import type { Editor } from '@tiptap/react'
import type { Capture, Note } from '@shared/types'

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ caseId: 'case1' }),
  useNavigate: () => vi.fn(),
  useBlocker: vi.fn()
}))
vi.mock('@renderer/router', () => ({
  router: { navigate: vi.fn(), state: { location: { pathname: '/' } } }
}))
vi.mock('@renderer/components/captures/ForensicsTab', () => ({ ForensicsTab: () => null }))
vi.mock('@renderer/components/captures/CaptureMethodSection', () => ({
  CaptureMethodSection: () => null
}))
vi.mock('@renderer/components/captures/TagEditorPopover', () => ({
  TagEditorPopover: () => null
}))

import { CaptureDetailsPanel } from '@renderer/components/captures/CaptureDetailsPanel'
import { NotesOverview } from '@renderer/components/notes/NotesOverview'
import { useServerStatus } from '@renderer/hooks/useServerStatus'
import { queryKeys } from '@renderer/lib/api/keys'
import { queryClient } from '@renderer/lib/queryClient'
import { useAppStore } from '@renderer/stores/appStore'
import { noteDocToText, parseNoteDoc } from '@shared/noteDoc'
import { fakeBridge } from '../renderer/fakeBridge'
import { stubMatchMedia } from './matchMediaStub'
import { stubResizeObserver } from './resizeObserverStub'

// The open quick note, and the open note in Notes until a row is chosen, are the newest one. A
// member's newer note that a sync round brought used to take the place of the note being typed, and
// what was typed in it was never stored (review of #2540). Each test uses the app's own listener,
// query client and editors.

const capture: Capture = {
  id: 'cap1',
  caseId: 'case1',
  url: 'https://example.com',
  title: 'Example',
  hash: 'h',
  timestamp: '2026-08-01T12:00:00.000Z',
  createdAt: '2026-08-01T12:00:01.000Z',
  format: 'mhtml',
  method: 'extension'
}

const note = (id: string, body: string, at: string): Note => ({
  id,
  caseId: 'case1',
  captureId: 'cap1',
  title: id,
  body,
  createdAt: at,
  updatedAt: at
})
const MINE = note('mine', 'Mine', '2026-12-18T09:00:00.000Z')
const THEIRS = note('theirs', 'Colleague text', '2026-12-18T10:00:00.000Z')

let stored: Note[]
let finishRound: (payload: { caseId: string }) => void
const update = vi.fn()
const create = vi.fn()

beforeEach(() => {
  stubMatchMedia(true)
  stubResizeObserver()
  queryClient.clear()
  useAppStore.getState().setSelectedNoteId(null)
  stored = []
  update.mockReset()
  update.mockImplementation(async ({ id, ...change }: { id: string }) => ({
    ...stored.find((n) => n.id === id),
    ...change
  }))
  create.mockReset()
  create.mockImplementation(async (made: Partial<Note>) => ({ ...MINE, ...made }))
  const on = () => () => {}
  fakeBridge({
    session: {
      snapshot: vi.fn(async () => ({ sessionActive: false, activeCaseId: null, captureCount: 0 }))
    },
    diagnostics: { log: vi.fn(async () => {}) },
    onExtensionConnection: on,
    onSessionStateChanged: on,
    onCaptureActivity: on,
    onNewCapture: on,
    onExtensionAttach: on,
    onSelectorRematched: on,
    onDeepLinkNavigate: on,
    onLaunchedBrowserStatus: on,
    onLaunchedBrowserPopOut: on,
    onSharingChanged: (listener: typeof finishRound) => {
      finishRound = listener
      return () => {}
    },
    notes: {
      list: vi.fn(async () => [...stored]),
      update,
      create,
      search: vi.fn(async () => []),
      captureDeletions: vi.fn(async () => [])
    },
    tags: {
      list: vi.fn(async () => []),
      getForCapture: vi.fn(async () => []),
      usageCountsForCase: vi.fn(async () => ({}))
    },
    selectors: { list: vi.fn(async () => []), matchCounts: vi.fn(async () => ({})) },
    captures: { listFavorites: vi.fn(async () => []), list: vi.fn(async () => []) },
    settings: { get: vi.fn(async () => ({})), update: vi.fn() }
  } as never)
})
afterEach(cleanup)

function Listening({ children }: { children: ReactNode }) {
  useServerStatus()
  return <>{children}</>
}

const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 200))))

async function show(screenUnderTest: ReactNode) {
  render(
    <QueryClientProvider client={queryClient}>
      <Listening>{screenUnderTest}</Listening>
    </QueryClientProvider>
  )
  await settle()
}

const quickNote = (
  <CaptureDetailsPanel
    capture={capture}
    caseId="case1"
    onCollapse={vi.fn()}
    onOpenExternal={vi.fn()}
    onCopyUrl={vi.fn()}
    onCopyHash={vi.fn()}
    onDuplicate={vi.fn()}
    isDuplicating={false}
    onDelete={vi.fn()}
    onOpenAddNote={vi.fn()}
  />
)

// Types in the open note, and lets a round bring the member's newer note before it is stored.
async function typeThenSync(testId: string, text: string) {
  const field = (await screen.findByTestId(testId)) as HTMLElement & { editor?: Editor }
  await waitFor(() => expect(field.editor).toBeTruthy())
  act(() => {
    field.editor!.commands.focus('end')
    field.editor!.commands.insertContent(text)
  })
  stored = [THEIRS, ...stored]
  act(() => finishRound({ caseId: 'case1' }))
  await settle()
  expect(update).not.toHaveBeenCalled()
  expect(create).not.toHaveBeenCalled()
}

const textOf = (bodyDoc: string) => noteDocToText(parseNoteDoc(bodyDoc))
const AUTOSAVE = { timeout: 4000 }

describe('a sync round that brings a newer note while the Operator types', () => {
  it('stores what was typed in the first quick note on a Capture', async () => {
    await show(quickNote)
    await typeThenSync('inline-note-editor', 'Half typed finding')
    expect(screen.getByTestId('inline-note-editor').textContent).toBe('Half typed finding')
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1), AUTOSAVE)
    expect(textOf(create.mock.calls[0][0].bodyDoc)).toBe('Half typed finding')
  })

  it('stores what was typed in a quick note stored before', async () => {
    stored = [MINE]
    await show(quickNote)
    await typeThenSync('inline-note-editor', ' and more')
    expect(screen.getByTestId('inline-note-editor').textContent).toBe('Mine and more')
    await waitFor(() => expect(update).toHaveBeenCalled(), AUTOSAVE)
    expect(update.mock.calls[0][0].id).toBe('mine')
    expect(textOf(update.mock.calls[0][0].bodyDoc)).toBe('Mine and more')
  })

  it('stores what was typed in Notes before a row is chosen', async () => {
    stored = [MINE]
    await show(<NotesOverview />)
    await typeThenSync('note-body-input', ' and more')
    expect(screen.getByTestId('note-body-input').textContent).toBe('Mine and more')
    await waitFor(() => expect(update).toHaveBeenCalled(), AUTOSAVE)
    expect(update.mock.calls[0][0].id).toBe('mine')
    expect(textOf(update.mock.calls[0][0].bodyDoc)).toBe('Mine and more')
  })

  it('keeps a note chosen in Notes open, and stores what was typed in it', async () => {
    stored = [MINE]
    useAppStore.getState().setSelectedNoteId('mine')
    await show(<NotesOverview />)
    await typeThenSync('note-body-input', ' and more')
    await waitFor(() => expect(update).toHaveBeenCalled(), AUTOSAVE)
    expect(textOf(update.mock.calls[0][0].bodyDoc)).toBe('Mine and more')
    await settle()
    expect(screen.getByTestId('note-body-input').textContent).toBe('Mine and more')
  })
})

// With no refresh during a round, opening Notes is what shows the notes a round brought.
describe('Notes opened after a sync round', () => {
  it("reads its list again, so a member's note just asked for is the one that opens", async () => {
    queryClient.setQueryData(queryKeys.notes('case1'), [MINE])
    stored = [MINE, THEIRS]
    useAppStore.getState().setSelectedNoteId('theirs')
    await show(<NotesOverview />)
    await waitFor(() =>
      expect(screen.getByTestId('note-body-input').textContent).toBe('Colleague text')
    )
  })
})
