import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { Editor } from '@tiptap/react'
import type { ReactNode } from 'react'

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }))

import { NoteEditor } from '@renderer/components/notes/NoteEditor'
import { useNoteEditor } from '@renderer/components/notes/useNoteEditor'
import { fakeBridge } from '../renderer/fakeBridge'

const PLACEHOLDER = 'Write here'
const BOLD_DOC = JSON.stringify({
  type: 'doc',
  content: [
    {
      type: 'paragraph',
      content: [
        { type: 'text', text: 'Bold', marks: [{ type: 'bold' }] },
        { type: 'text', text: ' plain' }
      ]
    }
  ]
})

const LONG_LABEL = 'Meridian Trust quarterly settlement ledger'

const text = (value: string) => ({ type: 'text', text: value })
const mention = (label: string, targetType = 'capture', targetId = 'x1') => ({
  type: 'mention',
  attrs: { targetType, targetId, label }
})
const noteDoc = (...paragraphs: object[][]) =>
  JSON.stringify({
    type: 'doc',
    content: paragraphs.map((content) => ({ type: 'paragraph', content }))
  })
const MENTION_DOC = noteDoc([text('Seen on '), mention(LONG_LABEL), text(' twice.')])

let editor: Editor | null = null
let createSelector: ReturnType<typeof vi.fn>
let applyToNote: ReturnType<typeof vi.fn>
let listTags: ReturnType<typeof vi.fn>

// A host like the real ones: the editor is null on its first render and arrives
// after mount, and nothing re-renders the host while the user types.
function Host({ bodyDoc }: { bodyDoc?: string }) {
  editor = useNoteEditor({ caseId: 'case-1', bodyDoc })
  return (
    <NoteEditor
      editor={editor}
      placeholder={PLACEHOLDER}
      selectionActions={{ caseId: 'case-1', resolveNoteId: async () => 'note-1' }}
    />
  )
}

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

async function mount(bodyDoc?: string) {
  render(<Host bodyDoc={bodyDoc} />, { wrapper })
  await waitFor(() => expect(screen.queryByRole('toolbar')).not.toBeNull())
  return editor!
}

const pressed = (name: string) => screen.getByRole('button', { name }).getAttribute('aria-pressed')
const disabled = (name: string) => screen.getByRole('button', { name }).hasAttribute('disabled')

/** Mount a note and wait for its chips, which React draws after the editor mounts. */
async function mountWithChip(bodyDoc: string) {
  const editor = await mount(bodyDoc)
  await waitFor(() => expect(chip().textContent).not.toBe(''))
  return editor.view.dom
}

const chip = () => document.querySelector<HTMLElement>('[data-mention-chip]')!

/** The text node holding `value`, so a case can place an endpoint inside it. */
function textNode(root: Node, value: string): Text {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) {
    if (walker.currentNode.textContent?.includes(value)) return walker.currentNode as Text
  }
  throw new Error(`No text node holds ${JSON.stringify(value)}`)
}

/** Select with a real DOM range, then release the mouse over the note. */
function select(start: [Node, number], end: [Node, number]) {
  window.getSelection()!.setBaseAndExtent(...start, ...end)
  fireEvent.mouseUp(editor!.view.dom)
}

const bar = () => screen.queryByTestId('note-selection-bar')
const choose = (mode: 'selector' | 'tag') =>
  fireEvent.click(screen.getByTestId(`note-selection-${mode}`))
const shownValue = () => screen.getByTestId('note-selection-value').textContent
const confirm = () => fireEvent.click(screen.getByTestId('note-selection-confirm-submit'))

beforeEach(() => {
  editor = null
  createSelector = vi.fn(async () => ({ id: 'sel-1' }))
  applyToNote = vi.fn(async ({ name }: { name: string }) => ({
    tag: { id: 'tag-1', name },
    captureId: null
  }))
  listTags = vi.fn(async () => [])
  fakeBridge({
    captures: { list: vi.fn(async () => []) },
    notes: { list: vi.fn(async () => []) },
    selectors: {
      list: vi.fn(async () => []),
      matchCounts: vi.fn(async () => ({})),
      create: createSelector
    },
    tags: { list: listTags, usageCountsForCase: vi.fn(async () => ({})), applyToNote }
  })
})

afterEach(() => {
  window.getSelection()?.removeAllRanges()
  cleanup()
  editor?.destroy()
})

describe('NoteEditor with an editor that arrives after mount', () => {
  // The note box is a text field, so its edge takes the input's control colour.
  it('draws the note box with the input border', async () => {
    const { container } = render(<Host />, { wrapper })
    await waitFor(() => expect(screen.queryByRole('toolbar')).not.toBeNull())
    const classes = (container.firstElementChild as HTMLElement).className.split(/\s+/)
    expect(classes).toContain('border-input')
    expect(classes).not.toContain('border-border')
  })

  it('does not show the placeholder over a note that opens with content', async () => {
    await mount(BOLD_DOC)
    expect(screen.queryByText(PLACEHOLDER)).toBeNull()
  })

  it('hides and restores the placeholder as the note is written and cleared', async () => {
    const editor = await mount()
    expect(screen.queryByText(PLACEHOLDER)).not.toBeNull()
    act(() => {
      editor.commands.insertContent('Observed')
    })
    expect(screen.queryByText(PLACEHOLDER)).toBeNull()
    act(() => {
      editor.commands.clearContent(true)
    })
    expect(screen.queryByText(PLACEHOLDER)).not.toBeNull()
  })

  it('keeps the toolbar following the cursor and history', async () => {
    const editor = await mount(BOLD_DOC)
    act(() => {
      editor.commands.setTextSelection(2)
    })
    expect(pressed('Bold')).toBe('true')
    act(() => {
      editor.commands.setTextSelection(8)
    })
    expect(pressed('Bold')).toBe('false')
    expect(disabled('Undo')).toBe(true)
    act(() => {
      editor.commands.insertContent('more')
    })
    expect(disabled('Undo')).toBe(false)
  })
})

describe('making a Selector or Tag from a selection that includes a Mention', () => {
  it('creates the Selector from the stored label, not the shortened chip text', async () => {
    const dom = await mountWithChip(MENTION_DOC)
    expect(chip().textContent).toContain('…')

    select([textNode(dom, 'Seen on '), 0], [textNode(dom, ' twice.'), 7])
    choose('selector')
    expect(shownValue()).toBe(`Seen on ${LONG_LABEL} twice`)
    confirm()

    await waitFor(() => expect(createSelector).toHaveBeenCalledTimes(1))
    expect(createSelector.mock.calls[0][0]).toMatchObject({
      pattern: `Seen on ${LONG_LABEL} twice`,
      label: `Seen on ${LONG_LABEL} twice`
    })
  })

  it('reads a selection of only a Mention as exactly its label', async () => {
    const dom = await mountWithChip(MENTION_DOC)
    const paragraph = dom.querySelector('p')!
    const index = [...paragraph.childNodes].findIndex((node) => node.contains(chip()))

    select([paragraph, index], [paragraph, index + 1])
    choose('selector')
    expect(shownValue()).toBe(LONG_LABEL)
  })

  it('reads a Mention stored without a label as its target type', async () => {
    const dom = await mountWithChip(noteDoc([text('Seen on '), mention(''), text(' twice')]))

    select([textNode(dom, 'Seen on '), 0], [textNode(dom, ' twice'), 6])
    choose('selector')
    expect(shownValue()).toBe('Seen on capture twice')
  })

  it('keeps the stored label when the chip shows a renamed target', async () => {
    listTags.mockResolvedValue([{ id: 't1', name: 'Renamed', color: null }])
    const dom = await mountWithChip(
      noteDoc([text('Seen on '), mention(LONG_LABEL, 'tag', 't1'), text(' twice')])
    )
    await waitFor(() => expect(chip().textContent).toBe('#Renamed'))

    select([textNode(dom, 'Seen on '), 0], [textNode(dom, ' twice'), 6])
    choose('selector')
    expect(shownValue()).toBe(`Seen on ${LONG_LABEL} twice`)
  })

  it('includes a Mention once, in full, when the selection starts or ends inside its chip', async () => {
    const dom = await mountWithChip(MENTION_DOC)
    const inside = textNode(chip(), 'Meridian')

    select([textNode(dom, 'Seen on '), 5], [inside, 4])
    choose('selector')
    expect(shownValue()).toBe(`on ${LONG_LABEL}`)
    fireEvent.click(screen.getByTestId('note-selection-cancel'))

    select([inside, 4], [textNode(dom, ' twice.'), 4])
    choose('selector')
    expect(shownValue()).toBe(`${LONG_LABEL} twi`)
  })

  it('names the Tag from characters past the point where the chip cuts the label', async () => {
    // Punctuation runs collapse in the tag name, so its 22 characters reach
    // past the 29 the chip shows. An ordinary long label would not get there.
    const dom = await mountWithChip(
      noteDoc([text('x '), mention('A -- B -- C -- D -- E -- F -- G -- H -- I -- J -- K -- L')])
    )
    const paragraph = dom.querySelector('p')!
    const index = [...paragraph.childNodes].findIndex((node) => node.contains(chip()))

    select([paragraph, index], [paragraph, index + 1])
    choose('tag')
    expect(shownValue()).toBe('a-b-c-d-e-f-g-h-i-j-k')
    confirm()

    await waitFor(() => expect(applyToNote).toHaveBeenCalledTimes(1))
    expect(applyToNote.mock.calls[0][0]).toMatchObject({ name: 'a-b-c-d-e-f-g-h-i-j-k' })
  })

  it('raises no bar when the full label takes the passage over the length limit', async () => {
    const dom = await mountWithChip(noteDoc([text('Seen on '), mention('long '.repeat(40))]))

    select([textNode(dom, 'Seen on '), 0], [textNode(chip(), 'long'), 4])
    expect(bar()).toBeNull()
  })
})

describe('making a Selector from a selection with no Mention', () => {
  it('separates words with one space across a hard break and a paragraph break', async () => {
    const editor = await mount(
      noteDoc([text('alpha'), { type: 'hardBreak' }, text('beta')], [text('gamma delta')])
    )
    const dom = editor.view.dom

    select([textNode(dom, 'alpha'), 2], [textNode(dom, 'gamma delta'), 8])
    choose('selector')
    expect(shownValue()).toBe('pha beta gamma de')
  })

  it("reads only the note's text when the selection runs past the editor's edge", async () => {
    const outside = document.body.appendChild(document.createElement('p'))
    outside.textContent = 'Case overview'
    try {
      const editor = await mount(noteDoc([text('funds moved overnight')]))
      const dom = editor.view.dom
      // Test containers are appended after `outside`, so the drag starts above the note.
      select([outside.firstChild!, 5], [textNode(dom, 'funds'), 11])
      choose('selector')
      expect(shownValue()).toBe('funds moved')
      fireEvent.click(screen.getByTestId('note-selection-cancel'))

      document.body.appendChild(outside)
      select([textNode(dom, 'funds'), 6], [outside.firstChild!, 4])
      choose('selector')
      expect(shownValue()).toBe('moved overnight')
      fireEvent.click(screen.getByTestId('note-selection-cancel'))

      select([outside.firstChild!, 0], [outside.firstChild!, 13])
      expect(bar()).toBeNull()
    } finally {
      outside.remove()
    }
  })
})
