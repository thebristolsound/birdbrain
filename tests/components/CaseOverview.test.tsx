// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest'
import { act, render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import type { CreateTodoParams, UpdateTodoParams } from '@shared/ipc'
import type { Capture, Case, Note, Selector, Tag, Todo } from '@shared/types'

vi.mock('@renderer/hooks/useReduceMotion', () => ({ useReduceMotion: () => true }))

const navigate = vi.hoisted(() => vi.fn())
const route = vi.hoisted(() => ({ caseId: 'case1' }))

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ ...route }),
  useNavigate: () => navigate
}))

import { CaseOverview } from '@renderer/components/overview/CaseOverview'
import { useAppStore } from '@renderer/stores/appStore'
import { fakeBridge } from '../renderer/fakeBridge'
import { INVENTORY, LEDGER_PDF } from '../renderer/dataFixtures'

const CASE: Case = {
  id: 'case1',
  name: 'Acme investigation',
  description: 'A case',
  isDemo: false,
  archived: false,
  createdAt: '2026-08-01T00:00:00.000Z',
  updatedAt: '2026-08-01T00:00:00.000Z'
}

const CAPTURES: Capture[] = [
  {
    id: 'cap1',
    caseId: 'case1',
    url: 'https://example.com/a',
    title: 'Alpha',
    hash: 'h1',
    timestamp: '2026-08-02T00:00:00.000Z',
    createdAt: '2026-08-02T00:00:00.000Z',
    format: 'mhtml',
    method: 'extension',
    lastVerifiedStatus: 'verified'
  },
  {
    id: 'cap2',
    caseId: 'case1',
    url: 'https://test.org/b',
    title: 'Bravo',
    hash: 'h2',
    timestamp: '2026-08-03T00:00:00.000Z',
    createdAt: '2026-08-03T00:00:00.000Z',
    format: 'mhtml',
    method: 'extension',
    lastVerifiedStatus: 'tampered',
    exhibitNumber: 2,
    exhibitCitation: 'NK-2'
  }
]

const SELECTORS: Selector[] = [
  {
    id: 'sel1',
    caseId: 'case1',
    pattern: 'acme',
    isRegex: false,
    enabled: true,
    createdAt: '2026-08-01T00:00:00.000Z'
  }
]

const TAGS: Tag[] = [{ id: 'tag1', name: 'evidence', color: '#22c55e' }]

const NOTES: Note[] = [
  {
    id: 'n1',
    caseId: 'case1',
    title: 'Lead note',
    body: 'body',
    createdAt: '2026-08-04T00:00:00.000Z',
    updatedAt: '2026-08-04T00:00:00.000Z'
  },
  {
    id: 'n2',
    caseId: 'case1',
    title: 'Follow-up',
    body: 'body',
    createdAt: '2026-08-03T00:00:00.000Z',
    updatedAt: '2026-08-03T00:00:00.000Z'
  }
]

const REFERENCE_EDGES = [
  { noteId: 'n1', targetType: 'capture' as const, targetId: 'cap1', mentionCount: 1 },
  { noteId: 'n1', targetType: 'note' as const, targetId: 'n2', mentionCount: 1 }
]

const todo = (id: string, text: string, completedAt: string | null = null): Todo => ({
  id,
  caseId: 'case1',
  text,
  createdAt: '2026-08-04T00:00:00.000Z',
  completedAt
})

/** The to-do channels over a list in memory, which lists the items in the order they are held. */
function todoBridge(...stored: Todo[]) {
  let items = stored
  return {
    list: vi.fn<(caseId: string) => Promise<Todo[]>>(async () => items),
    create: vi.fn(async ({ text }: CreateTodoParams) => {
      const item = todo(`added-${items.length}`, text)
      items = [...items, item]
      return item
    }),
    update: vi.fn(async ({ id, text, completed }: UpdateTodoParams) => {
      items = items.map((item) =>
        item.id !== id
          ? item
          : {
              ...item,
              text: text ?? item.text,
              completedAt:
                completed === undefined
                  ? item.completedAt
                  : completed
                    ? '2026-08-05T00:00:00.000Z'
                    : null
            }
      )
      return items.find((item) => item.id === id)!
    }),
    delete: vi.fn(async (id: string) => {
      items = items.filter((item) => item.id !== id)
    })
  }
}

let updateSelector: ReturnType<typeof vi.fn>

function seedBridge(over: Record<string, unknown> = {}) {
  updateSelector = vi.fn(async () => SELECTORS[0])
  fakeBridge({
    cases: { get: vi.fn(async () => CASE) },
    captures: {
      list: vi.fn(async () => CAPTURES),
      getThumbnail: vi.fn(async () => null)
    },
    selectors: {
      list: vi.fn(async () => SELECTORS),
      matchCounts: vi.fn(async () => ({ sel1: 4 })),
      update: updateSelector
    },
    tags: {
      list: vi.fn(async () => TAGS),
      countForCase: vi.fn(async () => 1),
      usageCountsForCase: vi.fn(async () => ({ tag1: 3 }))
    },
    notes: {
      list: vi.fn(async () => NOTES),
      referenceEdges: vi.fn(async () => REFERENCE_EDGES),
      create: vi.fn(async () => NOTES[0])
    },
    todos: todoBridge(todo('todo1', 'Call the registrar')),
    ...over
  })
}

// Two file Mentions: of a committed file, and one that holds a Capture's id.
function seedFileMentions(inventory: ReturnType<typeof vi.fn>) {
  const edge = { noteId: 'n1', targetType: 'exhibit' as const, mentionCount: 1 }
  seedBridge({
    exhibits: { inventory },
    notes: {
      list: vi.fn(async () => NOTES),
      referenceEdges: vi.fn(async () => [
        { ...edge, targetId: 'file-a' },
        { ...edge, targetId: 'cap-a' }
      ])
    }
  })
}

function renderOverview() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
  return render(<CaseOverview />, { wrapper: Wrapper })
}

beforeEach(() => {
  route.caseId = 'case1'
  navigate.mockClear()
  localStorage.clear()
  seedBridge()
})

afterEach(cleanup)

describe('CaseOverview', () => {
  it('renders the consolidated bands once the case loads', async () => {
    renderOverview()

    await waitFor(() => expect(screen.getByTestId('case-overview')).toBeTruthy())
    expect(screen.getByTestId('overview-link-map')).toBeTruthy()
    expect(screen.getByTestId('overview-quick-notes')).toBeTruthy()
    expect(screen.getByTestId('overview-tags-block')).toBeTruthy()
    expect(screen.getByTestId('overview-selectors-block')).toBeTruthy()
  })

  it('shows a skeleton until the case query resolves', () => {
    renderOverview()

    expect(screen.queryByTestId('case-overview')).toBeNull()
  })

  it('drives the five metrics from the case’s own data', async () => {
    renderOverview()

    await waitFor(() =>
      expect(screen.getByTestId('overview-metric-captures').textContent).toBe('2')
    )
    expect(screen.getByTestId('overview-metric-sources').textContent).toBe('2')
    expect(screen.getByTestId('overview-metric-selectors').textContent).toBe('1')
    expect(screen.getByTestId('overview-metric-tags').textContent).toBe('1')
    expect(screen.getByTestId('overview-metric-notes').textContent).toBe('2')
  })

  // The ruled deviation from the mock's consolidated branch, which drops this
  // card: it is the app's only case-level verified/tampered display.
  it('keeps the evidence-integrity card and its verify bucketing', async () => {
    renderOverview()

    await waitFor(() => expect(screen.getByText('Evidence integrity')).toBeTruthy())
    expect(screen.getByTitle('Matched the recorded hash when last checked: 1')).toBeTruthy()
    expect(screen.getByTitle('Changed since capture: 1')).toBeTruthy()
  })

  it('files missing and chain-broken captures under their own labels, not Changed since capture', async () => {
    seedBridge({
      captures: {
        list: vi.fn(async () => [
          CAPTURES[0],
          { ...CAPTURES[1], lastVerifiedStatus: 'missing' },
          { ...CAPTURES[1], id: 'cap3', lastVerifiedStatus: 'chain-broken' }
        ]),
        getThumbnail: vi.fn(async () => null)
      }
    })
    renderOverview()

    await waitFor(() => expect(screen.getByTitle('Missing: 1')).toBeTruthy())
    expect(screen.getByTitle('Chain check failed: 1')).toBeTruthy()
    expect(screen.getByTitle('Matched the recorded hash when last checked: 1')).toBeTruthy()
    expect(screen.queryByTitle(/^Changed since capture/)).toBeNull()
  })

  it('renders no selector-coverage card', async () => {
    renderOverview()

    await waitFor(() => expect(screen.getByTestId('case-overview')).toBeTruthy())
    expect(screen.queryByText('Selector coverage')).toBeNull()
  })

  it('draws the map from the reference edges', async () => {
    renderOverview()

    await waitFor(() => expect(screen.getAllByTestId('overview-map-node')).toHaveLength(3))
    expect(screen.getByTestId('overview-map-count').textContent).toBe('3 nodes · 1 backlinks')
  })

  it('labels a mapped capture with its current title, not the cached Mention text', async () => {
    renderOverview()

    await waitFor(() => expect(screen.getByTitle('Alpha')).toBeTruthy())
  })

  // The inventory read checks each file on disk, so it runs only for a case that needs it.
  it('reads no inventory while no note mentions a file', async () => {
    const inventory = vi.fn(async () => ({ caseId: 'case1', rows: INVENTORY }))
    seedBridge({ exhibits: { inventory } })
    renderOverview()

    await waitFor(() => expect(screen.getByTitle('Alpha')).toBeTruthy())
    expect(inventory).not.toHaveBeenCalled()
  })

  it('draws a mentioned file with its name, and its type in the legend', async () => {
    seedFileMentions(vi.fn(async () => ({ caseId: 'case1', rows: [...INVENTORY, LEDGER_PDF] })))
    renderOverview()

    expect(await screen.findByTitle('ledger.pdf')).toBeTruthy()
    // A Capture's id in a file Mention names no file.
    expect(screen.getByTitle('(missing file)')).toBeTruthy()
    const legend = screen.getByTestId('overview-map-legend-exhibit')
    expect(legend.textContent).toBe('file')
    expect(legend.title).toBe('Hide file nodes')
  })

  it('shows the failure on the map when a mentioned file cannot be named', async () => {
    seedFileMentions(
      vi.fn(async () => {
        throw new Error('database is locked')
      })
    )
    renderOverview()

    const failed = await screen.findByTestId('read-failed')
    expect(failed.textContent).toContain('Failed to load files: database is locked')
  })

  it('hides the since-last-visit card on a first visit', async () => {
    renderOverview()

    await waitFor(() => expect(screen.getByTestId('case-overview')).toBeTruthy())
    expect(screen.queryByTestId('overview-since-last-visit')).toBeNull()
  })

  it('shows the since-last-visit card and the metric deltas once a prior visit exists', async () => {
    localStorage.setItem('birdbrain:lastVisit:case1', '2026-08-01T12:00:00.000Z')
    renderOverview()

    await waitFor(() => expect(screen.getByTestId('overview-since-last-visit')).toBeTruthy())
    // Deltas stay in both places, matching the prototype: the metric row's `+2`
    // and the card's tiles are the same fact at two levels of detail.
    expect(screen.getByTestId('overview-metric-captures').parentElement?.textContent).toContain(
      '+2'
    )
  })

  /** The card a block sits in: its heading, its link and the block. */
  function cardOf(blockTestId: string) {
    return within(screen.getByTestId(blockTestId).parentElement as HTMLElement)
  }

  it.each(['overview-selectors-block', 'overview-tags-block'])(
    'opens Signals from the one link on the %s card',
    async (blockTestId) => {
      renderOverview()
      await waitFor(() => expect(screen.getByTestId(blockTestId)).toBeTruthy())

      expect(cardOf(blockTestId).getAllByRole('button')).toHaveLength(1)
      fireEvent.click(cardOf(blockTestId).getByRole('button', { name: 'Edit in Signals' }))

      expect(navigate).toHaveBeenCalledTimes(1)
      expect(navigate).toHaveBeenCalledWith({
        to: '/cases/$caseId/signals',
        params: { caseId: 'case1' }
      })
    }
  )

  it('puts the Selectors card above the Tags card, with no count in its heading', async () => {
    renderOverview()
    await waitFor(() => expect(screen.getByTestId('overview-tags-block')).toBeTruthy())

    const selectorsCard = screen.getByTestId('overview-selectors-block')
      .parentElement as HTMLElement
    const tagsCard = screen.getByTestId('overview-tags-block').parentElement as HTMLElement
    expect(
      selectorsCard.compareDocumentPosition(tagsCard) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    // The heading row is the title and the link: the count is on each row and in the stat tile.
    const heading = selectorsCard.firstElementChild as HTMLElement
    expect(heading.textContent).toBe('SelectorsEdit in Signals')
  })

  it('shows each Selector with its Captures and each Tag with its count', async () => {
    renderOverview()

    await waitFor(() =>
      expect(screen.getByTestId('overview-selector-row').textContent).toBe('acme4 Captures')
    )
    await waitFor(() =>
      expect(screen.getByTestId('overview-tag-chip').textContent).toBe('evidence3')
    )
  })

  it('opens a mapped note on double-click', async () => {
    renderOverview()

    await waitFor(() => expect(screen.getAllByTestId('overview-map-node').length).toBe(3))
    const noteNode = screen
      .getAllByTestId('overview-map-node')
      .find((n) => n.dataset.nodeKey === 'note:n1')
    fireEvent.doubleClick(noteNode!)

    expect(useAppStore.getState().selectedNoteId).toBe('n1')
    expect(navigate).toHaveBeenCalledWith({
      to: '/cases/$caseId/notes',
      params: { caseId: 'case1' }
    })
  })

  it('cites a recent capture by the resolved Exhibit citation, and only when it has one (#1510)', async () => {
    renderOverview()

    await waitFor(() => expect(screen.getAllByTestId('overview-recent-item').length).toBe(2))
    const chips = screen.getAllByTestId('overview-recent-citation')
    expect(chips.map((c) => c.textContent)).toEqual(['NK-2'])
  })

  it('opens a recent capture into the captures screen', async () => {
    renderOverview()

    await waitFor(() => expect(screen.getAllByTestId('overview-recent-item').length).toBe(2))
    fireEvent.click(screen.getAllByTestId('overview-recent-item')[0])

    expect(useAppStore.getState().selectedCaptureId).toBe('cap2')
    expect(navigate).toHaveBeenCalledWith({
      to: '/cases/$caseId/captures',
      params: { caseId: 'case1' }
    })
  })

  // Its siblings all read the gap step; a literal here left the strip at the
  // comfortable spacing on every step (#1540).
  it('spaces the recent captures strip with the density gap', async () => {
    renderOverview()

    const strip = await screen.findByTestId('overview-recent-captures')
    expect(strip.className).toContain('gap-[var(--d-gap)]')
    expect(strip.className).not.toContain('gap-4')
  })

  it('adds and toggles nothing on the Selectors and Tags cards, and keeps the quick note', async () => {
    renderOverview()
    await waitFor(() => expect(screen.getByTestId('overview-selector-row')).toBeTruthy())
    await waitFor(() => expect(screen.getByTestId('overview-tag-chip')).toBeTruthy())

    expect(screen.queryAllByRole('switch')).toHaveLength(0)
    for (const blockTestId of ['overview-selectors-block', 'overview-tags-block']) {
      expect(cardOf(blockTestId).queryAllByRole('textbox')).toHaveLength(0)
    }
    expect(screen.getAllByRole('textbox')).toEqual([
      screen.getByTestId('overview-quick-note-input'),
      screen.getByRole('textbox', { name: 'Add a to-do item' })
    ])
    expect(updateSelector).not.toHaveBeenCalled()
  })

  it('does not carry a typed quick note to another Case', async () => {
    const create = vi.fn(async () => NOTES[0])
    seedBridge({
      notes: {
        list: vi.fn(async () => NOTES),
        referenceEdges: vi.fn(async () => REFERENCE_EDGES),
        create
      }
    })
    const { rerender } = renderOverview()
    const field = () => screen.findByTestId<HTMLInputElement>('overview-quick-note-input')
    const submit = async () => fireEvent.submit((await field()).form!)
    // Moves the window to another Case. The route keeps this screen mounted.
    const openCase = (caseId: string) => {
      route.caseId = caseId
      rerender(<CaseOverview />)
    }
    await field()
    // Each Case is opened once first. A read still to come would close the card and hide the fault.
    openCase('case2')
    await field()
    openCase('case1')
    fireEvent.change(await field(), { target: { value: 'Call the registrar' } })
    expect((await field()).value).toBe('Call the registrar')

    openCase('case2')
    expect((await field()).value).toBe('')
    await submit()
    expect(create).not.toHaveBeenCalled()

    // The other Case's own note is still saved there.
    fireEvent.change(await field(), { target: { value: 'Check the mooring' } })
    await submit()
    expect(create).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ caseId: 'case2', title: 'Check the mooring' })
    )
  })

  it('routes the map header and the quick-notes header to the notes screen', async () => {
    renderOverview()

    await waitFor(() => expect(screen.getAllByText('All notes')).toHaveLength(2))
    for (const button of screen.getAllByText('All notes')) fireEvent.click(button)

    expect(navigate).toHaveBeenCalledTimes(2)
    for (const call of navigate.mock.calls) {
      expect(call[0]).toEqual({ to: '/cases/$caseId/notes', params: { caseId: 'case1' } })
    }
  })

  it('routes the capture-facing headers to the captures screen', async () => {
    renderOverview()

    await waitFor(() => expect(screen.getAllByText('All captures')).toHaveLength(3))
    for (const label of ['View all', 'Open timeline', 'All sources']) {
      expect(screen.queryByText(label)).toBeNull()
    }
    for (const button of screen.getAllByText('All captures')) fireEvent.click(button)

    expect(navigate).toHaveBeenCalledTimes(3)
    for (const call of navigate.mock.calls) {
      expect(call[0]).toEqual({ to: '/cases/$caseId/captures', params: { caseId: 'case1' } })
    }
  })
})

describe('the to-do list (#41)', () => {
  const REGISTRAR = 'Call the registrar'
  const MOORING = 'Check the mooring'

  /** The overview over a list of these items, once it shows them. */
  async function renderTodos(...stored: Todo[]) {
    const todos = todoBridge(...stored)
    seedBridge({ todos })
    const { rerender } = renderOverview()
    const field = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Add a to-do item' })
    const list = () => within(screen.getByTestId('overview-todos'))
    const button = (name: string) => list().getByRole('button', { name })
    const box = (name: string) => list().getByRole<HTMLInputElement>('checkbox', { name })
    const items = () =>
      list()
        .queryAllByRole('checkbox')
        .map((el) => el.getAttribute('aria-label'))
    /** Opens an item's text for editing and returns the field. */
    const edit = (name: string) => {
      fireEvent.click(button(`Edit ${name}`))
      return list().getByRole<HTMLInputElement>('textbox', { name: `Edit ${name}` })
    }
    /** Moves the window to another Case. The route keeps this screen mounted. */
    const openCase = (caseId: string) => {
      route.caseId = caseId
      rerender(<CaseOverview />)
    }
    return { todos, field, button, box, items, edit, openCase }
  }

  const submit = (field: HTMLInputElement) => fireEvent.submit(field.form!)

  /** Holds the next call of a to-do channel open until the returned function is called. */
  function holdNext<A extends unknown[], R>(channel: Mock<(...args: A) => Promise<R>>) {
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    const answer = channel.getMockImplementation()!
    channel.mockImplementationOnce(async (...args) => {
      await held
      return answer(...args)
    })
    return () => release()
  }

  /** Lets everything that waits on no held call finish and show. */
  const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)))

  it('says so when the list is empty', async () => {
    const { items } = await renderTodos()
    expect(screen.getByText('No to-do items yet.')).toBeTruthy()
    expect(items()).toEqual([])
  })

  it('shows the items in the order main lists them, for this Case', async () => {
    const { todos, items, box } = await renderTodos(
      todo('b', MOORING),
      todo('a', REGISTRAR, '2026-08-05T00:00:00.000Z')
    )
    expect(items()).toEqual([MOORING, REGISTRAR])
    expect(box(MOORING).checked).toBe(false)
    expect(box(REGISTRAR).checked).toBe(true)
    expect(todos.list).toHaveBeenCalledWith('case1')
    expect(screen.queryByText('No to-do items yet.')).toBeNull()
  })

  it('adds the typed line to this Case on Enter, and clears the field', async () => {
    const { todos, field, items } = await renderTodos()
    fireEvent.change(field, { target: { value: ` ${REGISTRAR} ` } })
    submit(field)

    await waitFor(() => expect(items()).toEqual([REGISTRAR]))
    expect(todos.create).toHaveBeenCalledExactlyOnceWith({ caseId: 'case1', text: REGISTRAR })
    expect(field.value).toBe('')
  })

  it('brings the added item into view, which a long list can hold below its fold', async () => {
    const scrolled: unknown[] = []
    // jsdom has no layout, so it has no scrollIntoView to spy on.
    HTMLElement.prototype.scrollIntoView = function () {
      scrolled.push(this.textContent)
    }
    try {
      const { field } = await renderTodos(todo('a', REGISTRAR))
      expect(scrolled).toEqual([])
      fireEvent.change(field, { target: { value: MOORING } })
      submit(field)
      await waitFor(() => expect(scrolled).toEqual([MOORING]))
    } finally {
      Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
    }
  })

  it('adds nothing from a blank line', async () => {
    const { todos, field } = await renderTodos()
    fireEvent.change(field, { target: { value: '   ' } })
    submit(field)
    expect(todos.create).not.toHaveBeenCalled()
  })

  it('keeps the text when the add fails', async () => {
    const { todos, field } = await renderTodos()
    todos.create.mockRejectedValueOnce(new Error('database is locked'))
    fireEvent.change(field, { target: { value: REGISTRAR } })
    submit(field)

    await waitFor(() => expect(todos.list).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(field.readOnly).toBe(false))
    expect(field.value).toBe(REGISTRAR)
  })

  it('takes no typing while an add is being saved, which would be cleared with it', async () => {
    const { todos, field } = await renderTodos()
    const releaseList = holdNext(todos.list)
    fireEvent.change(field, { target: { value: REGISTRAR } })
    submit(field)
    // At once, before the next key.
    expect(field.readOnly).toBe(true)
    await waitFor(() => expect(todos.list).toHaveBeenCalledTimes(2))
    await settle()
    expect(field.value).toBe(REGISTRAR)
    expect(field.readOnly).toBe(true)

    releaseList()
    await waitFor(() => expect(field.value).toBe(''))
    await waitFor(() => expect(field.readOnly).toBe(false))
  })

  it('adds one item when Enter is pressed twice', async () => {
    const { todos, field, items } = await renderTodos()
    fireEvent.change(field, { target: { value: REGISTRAR } })
    submit(field)
    submit(field)
    await waitFor(() => expect(items()).toEqual([REGISTRAR]))
    await settle()
    expect(todos.create).toHaveBeenCalledTimes(1)
  })

  it('does not carry typed text to another Case', async () => {
    const { openCase } = await renderTodos()
    const current = () =>
      screen.findByRole<HTMLInputElement>('textbox', { name: 'Add a to-do item' })
    // Each Case is opened once first. A read still to come would close the card and hide the fault.
    openCase('case2')
    await current()
    openCase('case1')
    fireEvent.change(await current(), { target: { value: REGISTRAR } })
    expect((await current()).value).toBe(REGISTRAR)

    openCase('case2')
    expect((await current()).value).toBe('')
  })

  it('ticks and unticks an item', async () => {
    const { todos, box } = await renderTodos(todo('a', REGISTRAR), todo('b', MOORING))
    fireEvent.click(box(REGISTRAR))
    await waitFor(() => expect(box(REGISTRAR).checked).toBe(true))
    expect(todos.update).toHaveBeenLastCalledWith({ id: 'a', completed: true })
    expect(box(MOORING).checked).toBe(false)

    fireEvent.click(box(REGISTRAR))
    await waitFor(() => expect(box(REGISTRAR).checked).toBe(false))
    expect(todos.update).toHaveBeenLastCalledWith({ id: 'a', completed: false })
  })

  it('keeps a tick on screen until the list is read again', async () => {
    const { todos, box } = await renderTodos(todo('a', REGISTRAR))
    const releaseList = holdNext(todos.list)
    fireEvent.click(box(REGISTRAR))
    await waitFor(() => expect(todos.list).toHaveBeenCalledTimes(2))
    await settle()
    expect(box(REGISTRAR).checked).toBe(true)

    releaseList()
    await settle()
    expect(box(REGISTRAR).checked).toBe(true)
  })

  it('shows the item unticked again when the tick fails', async () => {
    const { todos, box } = await renderTodos(todo('a', REGISTRAR))
    todos.update.mockRejectedValueOnce(new Error('database is locked'))
    fireEvent.click(box(REGISTRAR))
    await waitFor(() => expect(todos.list).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(box(REGISTRAR).checked).toBe(false))
  })

  it('edits the text in place, and gives the focus back after Enter', async () => {
    const { todos, edit, button } = await renderTodos(todo('a', REGISTRAR))
    const input = edit(REGISTRAR)
    expect(input.value).toBe(REGISTRAR)
    expect(document.activeElement).toBe(input)

    fireEvent.change(input, { target: { value: ` ${MOORING} ` } })
    submit(input)
    await waitFor(() => expect(button(`Edit ${MOORING}`)).toBeTruthy())
    expect(todos.update).toHaveBeenCalledExactlyOnceWith({ id: 'a', text: MOORING })
    expect(document.activeElement).toBe(button(`Edit ${MOORING}`))
  })

  it('saves the edit when the field is left, and leaves the focus where it went', async () => {
    const { todos, edit, button, field } = await renderTodos(todo('a', REGISTRAR))
    const input = edit(REGISTRAR)
    fireEvent.change(input, { target: { value: MOORING } })
    field.focus()

    await waitFor(() => expect(button(`Edit ${MOORING}`)).toBeTruthy())
    expect(todos.update).toHaveBeenCalledExactlyOnceWith({ id: 'a', text: MOORING })
    expect(document.activeElement).toBe(field)
  })

  it('keeps the edit field open until the list is read again', async () => {
    const { todos, edit, button } = await renderTodos(todo('a', REGISTRAR))
    const releaseList = holdNext(todos.list)
    const input = edit(REGISTRAR)
    fireEvent.change(input, { target: { value: MOORING } })
    submit(input)
    expect(input.readOnly).toBe(true)
    await waitFor(() => expect(todos.list).toHaveBeenCalledTimes(2))
    await settle()
    expect(input.isConnected).toBe(true)
    expect(input.value).toBe(MOORING)
    // Typing now would be lost when the field closes.
    expect(input.readOnly).toBe(true)

    releaseList()
    await waitFor(() => expect(button(`Edit ${MOORING}`)).toBeTruthy())
  })

  it('saves an edit once when the field is left while the save from Enter runs', async () => {
    const { todos, edit, button, field } = await renderTodos(todo('a', REGISTRAR))
    const releaseUpdate = holdNext(todos.update)
    const input = edit(REGISTRAR)
    fireEvent.change(input, { target: { value: MOORING } })
    submit(input)
    await waitFor(() => expect(todos.update).toHaveBeenCalledTimes(1))
    await settle()
    field.focus()

    releaseUpdate()
    await waitFor(() => expect(button(`Edit ${MOORING}`)).toBeTruthy())
    expect(todos.update).toHaveBeenCalledExactlyOnceWith({ id: 'a', text: MOORING })
  })

  it('writes nothing on Escape, or from an unchanged or empty value', async () => {
    const { todos, edit, button } = await renderTodos(todo('a', REGISTRAR))
    const cancelled = edit(REGISTRAR)
    fireEvent.change(cancelled, { target: { value: MOORING } })
    fireEvent.keyDown(cancelled, { key: 'Escape' })
    expect(document.activeElement).toBe(button(`Edit ${REGISTRAR}`))

    submit(edit(REGISTRAR))
    expect(button(`Edit ${REGISTRAR}`)).toBeTruthy()

    const emptied = edit(REGISTRAR)
    fireEvent.change(emptied, { target: { value: '  ' } })
    fireEvent.blur(emptied)
    expect(button(`Edit ${REGISTRAR}`).textContent).toBe(REGISTRAR)

    expect(todos.update).not.toHaveBeenCalled()
  })

  it('keeps the edit open with its text when the save fails', async () => {
    const { todos, edit, button } = await renderTodos(todo('a', REGISTRAR))
    todos.update.mockRejectedValueOnce(new Error('database is locked'))
    const input = edit(REGISTRAR)
    fireEvent.change(input, { target: { value: MOORING } })
    submit(input)
    await waitFor(() => expect(todos.list).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(input.readOnly).toBe(false))
    expect(input.isConnected).toBe(true)
    expect(input.value).toBe(MOORING)

    submit(input)
    await waitFor(() => expect(button(`Edit ${MOORING}`)).toBeTruthy())
    expect(todos.update).toHaveBeenCalledTimes(2)
  })

  it('deletes one item, and puts the focus it held in the add field', async () => {
    const { todos, button, items, field } = await renderTodos(
      todo('a', REGISTRAR),
      todo('b', MOORING)
    )
    button(`Delete ${REGISTRAR}`).focus()
    fireEvent.click(button(`Delete ${REGISTRAR}`))

    await waitFor(() => expect(items()).toEqual([MOORING]))
    expect(todos.delete).toHaveBeenCalledExactlyOnceWith('a')
    await waitFor(() => expect(document.activeElement).toBe(field))
  })

  it('drops an item that is gone when a change to it is refused', async () => {
    const { todos, box, items } = await renderTodos(todo('a', REGISTRAR))
    todos.update.mockRejectedValueOnce(new Error('This to-do item no longer exists'))
    todos.list.mockResolvedValue([])
    fireEvent.click(box(REGISTRAR))
    await waitFor(() => expect(items()).toEqual([]))
    expect(screen.getByText('No to-do items yet.')).toBeTruthy()
  })
})

describe('CaseOverview when a read fails (#683)', () => {
  const locked = () =>
    vi.fn(async () => {
      throw new Error('database is locked')
    })

  // Each empty text the screen can show, all false for a Case whose read failed.
  const EMPTY_COPY = [
    'No captures yet.',
    'No captures to verify yet.',
    'No sources captured yet.',
    'No selectors defined yet.',
    'No Tags applied in this Case yet.',
    'No notes yet.',
    'No to-do items yet.',
    'No notes in this case yet.',
    'No Mentions to map yet.'
  ]

  /** Fails one read of the seeded bridge and leaves the others working. */
  function failRead(
    namespace: 'captures' | 'selectors' | 'tags' | 'notes' | 'todos',
    method: string
  ) {
    const target = window.birdbrain[namespace] as unknown as Record<string, unknown>
    const working = target[method]
    target[method] = locked()
    return () => {
      target[method] = working
    }
  }

  function expectNoEmptyCopy() {
    for (const copy of EMPTY_COPY) expect(screen.queryByText(copy)).toBeNull()
  }

  async function failures(count: number, what: string) {
    await waitFor(() => expect(screen.queryAllByTestId('read-failed')).toHaveLength(count))
    for (const failed of screen.getAllByTestId('read-failed')) {
      expect(failed.textContent).toContain(`Failed to load ${what}: database is locked`)
    }
  }

  it.each([
    // The map cannot name a mentioned Capture without the list, so it fails with the four cards.
    ['captures', 'list', 'captures', 5, ['captures', 'sources']],
    ['selectors', 'list', 'selectors', 1, ['selectors']],
    ['selectors', 'matchCounts', 'selector match counts', 1, []],
    ['tags', 'list', 'tags', 1, []],
    ['tags', 'usageCountsForCase', 'tag counts', 1, []],
    ['tags', 'countForCase', 'the tag count', 1, ['tags']],
    ['notes', 'list', 'notes', 2, ['notes']],
    ['notes', 'referenceEdges', 'note mentions', 1, []],
    ['todos', 'list', 'to-do items', 1, []]
  ] as const)(
    'shows a failed %s.%s read in the cards that need it, with no empty text and no 0',
    async (namespace, method, what, cards, unreadTiles) => {
      const repair = failRead(namespace, method)
      renderOverview()

      await failures(cards, what)
      expectNoEmptyCopy()
      const tiles = ['captures', 'sources', 'selectors', 'tags', 'notes'] as const
      for (const tile of tiles) {
        const text = () => screen.getByTestId(`overview-metric-${tile}`).textContent
        if ((unreadTiles as readonly string[]).includes(tile)) expect(text()).toBe('—')
        else await waitFor(() => expect(text()).toMatch(/^[1-9]/))
      }

      repair()
      fireEvent.click(screen.getAllByRole('button', { name: 'Retry' })[0])
      await waitFor(() => expect(screen.queryByTestId('read-failed')).toBeNull())
      expectNoEmptyCopy()
    }
  )

  it('puts the failure in place of the verify bar when the captures read fails', async () => {
    failRead('captures', 'list')
    renderOverview()
    await failures(5, 'captures')

    const card = screen.getByText('Evidence integrity').parentElement?.parentElement as HTMLElement
    expect(within(card).getByTestId('read-failed')).toBeTruthy()
    expect(within(card).queryByTestId('verify-legend-verified')).toBeNull()
  })

  it('keeps each Selector and claims no 0 Captures when only the match counts fail', async () => {
    failRead('selectors', 'matchCounts')
    renderOverview()
    await failures(1, 'selector match counts')

    const row = screen.getByTestId('overview-selector-row')
    expect(row.textContent).toContain('acme')
    expect(row.textContent).not.toContain('0 Captures')
  })

  it('claims nothing new since the last visit from a read that failed', async () => {
    localStorage.setItem('birdbrain:lastVisit:case1', '2026-08-01T12:00:00.000Z')
    failRead('notes', 'list')
    renderOverview()
    await failures(2, 'notes')

    // The card would leave the notes tile out, as if none were new. The tiles that were read keep
    // their own change.
    expect(screen.queryByTestId('overview-since-last-visit')).toBeNull()
    expect(screen.getByTestId('overview-metric-captures').parentElement?.textContent).toContain(
      '+2'
    )
  })

  it('calls no mentioned capture missing on the map while the captures are being read', async () => {
    let answer = () => {}
    ;(window.birdbrain.captures as unknown as Record<string, unknown>).list = vi.fn(
      () => new Promise((resolve) => (answer = () => resolve(CAPTURES)))
    )
    renderOverview()

    expect(await screen.findByTitle('(reading capture…)')).toBeTruthy()
    expect(screen.queryByTitle('(missing capture)')).toBeNull()

    answer()
    expect(await screen.findByTitle('Alpha')).toBeTruthy()
  })

  it('shows the failure, not an endless skeleton, when the Case read fails', async () => {
    const get = vi.fn(async () => CASE).mockRejectedValueOnce(new Error('database is locked'))
    ;(window.birdbrain.cases as unknown as Record<string, unknown>).get = get
    renderOverview()

    await failures(1, 'the case')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByTestId('case-overview')).toBeTruthy()
  })
})
