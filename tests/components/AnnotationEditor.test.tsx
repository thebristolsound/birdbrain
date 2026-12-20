// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { useState, type ReactNode } from 'react'
import type { AnnotationPin, AnnotationShape, AnnotationsBundle } from '@shared/types'

// Konva draws to a canvas jsdom does not have. The stub stands in for the
// stage with one control per gesture the editor listens for.
vi.mock('@renderer/components/captures/annotation/AnnotationCanvas', () => ({
  AnnotationCanvas: (props: {
    shapes: AnnotationShape[]
    selectedIds?: string[]
    onSelect?: (ids: string[]) => void
    onPinDrop?: (x: number, y: number) => void
    onPinClick?: (pinId: string) => void
    onMove?: (dx: number, dy: number) => void
    editable?: boolean
    preview?: boolean
  }) => (
    <div>
      <span data-testid="canvas-mode">
        {props.preview ? 'preview' : props.editable ? 'editable' : 'still'}
      </span>
      <button onClick={() => props.onPinDrop?.(400, 100)}>drop near top</button>
      <button onClick={() => props.onPinDrop?.(400, 900)}>drop near bottom</button>
      <button onClick={() => props.onSelect?.([])}>empty stage</button>
      {props.shapes.map((s) =>
        s.kind === 'pin' ? (
          <button
            key={s.id}
            onClick={() => {
              props.onSelect?.([s.id])
              props.onPinClick?.(s.pinId)
            }}
          >
            {`canvas pin ${s.number}`}
          </button>
        ) : (
          <button key={s.id} onClick={() => props.onSelect?.([s.id])}>
            {`canvas ${s.kind} ${s.id}`}
          </button>
        )
      )}
      {props.shapes.map((s) =>
        s.kind === 'pin' ? (
          <button
            key={`drag-${s.id}`}
            onClick={() => {
              props.onSelect?.([s.id])
              props.onMove?.(20, 0)
            }}
          >
            {`drag pin ${s.number}`}
          </button>
        ) : null
      )}
      <span data-testid="selected-shape">{(props.selectedIds ?? []).join(' ')}</span>
    </div>
  )
}))

import { annotationsQueryOptions, useAnnotationsMutations } from '@renderer/lib/api/annotations'
import { AnnotationEditor } from '@renderer/components/captures/annotation/AnnotationEditor'
import { useAnnotationEditor } from '@renderer/components/captures/annotation/useAnnotationEditor'
import { useZoomPan } from '@renderer/components/captures/annotation/useZoomPan'
import { useLayerAutosave } from '@renderer/components/captures/annotation/useLayerAutosave'
import { useAppStore } from '@renderer/stores/appStore'
import { usePinFocusStore } from '@renderer/components/captures/annotation/pinFocusStore'
import { choosePin } from '@renderer/components/captures/annotation/openPin'
import { noteDocToText } from '@shared/noteDoc'
import { fakeBridge } from '../renderer/fakeBridge'
import { stubMatchMedia } from './matchMediaStub'

const NOW = Date.parse('2026-09-20T12:00:00.000Z')

function pin(id: string, number: number, body: string): AnnotationPin {
  return {
    id,
    captureId: 'cap1',
    number,
    body,
    createdAt: new Date(NOW - 2 * 3_600_000).toISOString(),
    updatedAt: new Date(NOW - 2 * 3_600_000).toISOString()
  }
}

function pinShape(pinId: string, number: number, y = 200): AnnotationShape {
  return { kind: 'pin', id: `shape-${pinId}`, pinId, number, x: 300, y }
}

let pins: AnnotationPin[]
let shapes: AnnotationShape[]
let upsertPin: ReturnType<typeof vi.fn>
let deletePin: ReturnType<typeof vi.fn>
let restorePin: ReturnType<typeof vi.fn>
let getAnnotations: ReturnType<typeof vi.fn>
let listNotes: ReturnType<typeof vi.fn>
let save: ReturnType<typeof vi.fn>

function bundle(): AnnotationsBundle {
  return {
    annotations: {
      captureId: 'cap1',
      schemaVersion: 1,
      shapes,
      imageWidth: 1000,
      imageHeight: 1000,
      updatedAt: '2026-09-20T10:00:00.000Z',
      updatedBy: null
    },
    pins,
    deletedPins: []
  }
}

// What the viewer would show for the editor's mode, its tool and its one menu.
let menuOpen: boolean
const zoomBy = vi.fn()
const fit = vi.fn()
const oneToOne = vi.fn()
const toggleOverlay = vi.fn()
const nudgeHidden = vi.fn()
const reveal = vi.fn()

function Harness({
  overlayVisible = true,
  startAnnotating = true
}: {
  overlayVisible?: boolean
  startAnnotating?: boolean
}) {
  const [annotating, setAnnotating] = useState(startAnnotating)
  const [previewing, setPreviewing] = useState(false)
  const { deletePin, restorePin } = useAnnotationsMutations('cap1')
  const editor = useAnnotationEditor({
    initialShapes: [],
    onPinRemoved: deletePin.mutate,
    onPinRestored: restorePin.mutate
  })
  const zoomPan = useZoomPan({
    imageWidth: 1000,
    imageHeight: 1000,
    containerWidth: 1000,
    containerHeight: 800
  })
  // The viewer saves the editor's layer; the editor itself saves nothing.
  const { data } = useQuery(annotationsQueryOptions('cap1'))
  useLayerAutosave({
    captureId: 'cap1',
    editor,
    imageWidth: 1000,
    imageHeight: 1000,
    loaded: data !== undefined
  })
  return (
    <>
      <AnnotationEditor
        captureId="cap1"
        caseId="case1"
        imageUrl="data:image/png;base64,"
        imageWidth={1000}
        imageHeight={1000}
        containerWidth={1000}
        containerHeight={800}
        editor={editor}
        zoomPan={zoomPan}
        overlayVisible={overlayVisible}
        toggleOverlay={toggleOverlay}
        nudgeHidden={nudgeHidden}
        annotating={annotating}
        previewing={previewing}
        onStartAnnotating={() => setAnnotating(true)}
        onStopAnnotating={() => setAnnotating(false)}
        closeMenu={() => {
          const was = menuOpen
          menuOpen = false
          return was
        }}
        zoomBy={zoomBy}
        fit={fit}
        oneToOne={oneToOne}
        reveal={reveal}
      />
      <span data-testid="mode">{annotating ? 'annotating' : 'reading'}</span>
      <button onClick={() => setAnnotating(false)}>viewer done</button>
      <button onClick={() => setPreviewing(!previewing)}>viewer preview</button>
      <span data-testid="pin-xs">
        {editor.shapes
          .filter((s) => s.kind === 'pin')
          .map((s) => s.x)
          .join(',')}
      </span>
      <span data-testid="tool">{editor.tool}</span>
      <button
        onClick={() =>
          editor.beginDraft({
            kind: 'label',
            id: 'typed',
            x: 5,
            y: 5,
            text: '',
            color: '#ef4444',
            size: 'M'
          })
        }
      >
        open a label
      </button>
      <span data-testid="draft">{editor.draft?.id ?? 'none'}</span>
    </>
  )
}

function renderEditor(overlayVisible = true, startAnnotating = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
  return render(<Harness overlayVisible={overlayVisible} startAnnotating={startAnnotating} />, {
    wrapper: Wrapper
  })
}

beforeEach(() => {
  // The layer's fade is off under reduced motion, so hidden annotations leave at once.
  stubMatchMedia(true)
  menuOpen = false
  zoomBy.mockReset()
  reveal.mockReset()
  toggleOverlay.mockReset()
  usePinFocusStore.setState({ selected: null, request: null })
  fit.mockReset()
  oneToOne.mockReset()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  pins = [pin('p1', 1, 'Support email uses a lookalike domain'), pin('p2', 2, '')]
  shapes = [pinShape('p2', 2, 900), pinShape('p1', 1)]
  upsertPin = vi.fn(async ({ id, body }: { id: string; body: string }) => {
    const created = pin(id, pins.length + 1, body)
    pins = [...pins.filter((p) => p.id !== id), created]
    return created
  })
  deletePin = vi.fn(async () => undefined)
  restorePin = vi.fn(async (id: string) => pins.find((p) => p.id === id))
  getAnnotations = vi.fn(async () => bundle())
  listNotes = vi.fn(async () => [])
  save = vi.fn(async () => bundle().annotations)
  fakeBridge({
    annotations: {
      get: getAnnotations,
      save,
      upsertPin,
      deletePin,
      restorePin
    },
    cases: { get: vi.fn(async () => ({ id: 'case1', name: 'Ferry Line' })) },
    captures: { list: vi.fn(async () => []) },
    notes: { list: listNotes },
    selectors: { list: vi.fn(async () => []), matchCounts: vi.fn(async () => ({})) },
    tags: { list: vi.fn(async () => []), usageCounts: vi.fn(async () => ({})) }
  })
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  document.querySelectorAll('[data-test-overlay]').forEach((el) => el.remove())
  useAppStore.setState({ openDialogCount: 0, commandPaletteOpen: false })
})

// A pin's Note as the Case lists it, which a Mention can point to.
const pinNote = (id: string, number: number) => ({
  id,
  caseId: 'case1',
  title: '',
  body: '',
  createdAt: '2026-12-18T00:00:00.000Z',
  updatedAt: '2026-12-18T00:00:00.000Z',
  pin: { number, captureId: 'cap1', captureTitle: 'Harbor', captureDeleted: false }
})
// The Mention list reads the notes already held, so a test that opens it waits for them.
async function notesLoaded() {
  await noteField()
  await waitFor(() => expect(listNotes).toHaveBeenCalled())
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

// The pin's note is the Notes editor. Text goes in as the editor takes a keystroke: a transaction.
async function noteField(): Promise<HTMLElement> {
  return screen.findByTestId('pin-note-input')
}
async function typeNote(text: string) {
  const field = await noteField()
  const editor = (
    field as HTMLElement & { editor: { commands: { insertContent(t: string): void } } }
  ).editor
  await act(async () => {
    editor.commands.insertContent(text)
  })
}

const press = (key: string, init: Partial<KeyboardEventInit> = {}) =>
  fireEvent.keyDown(window, { key, ...init })
const mode = () => screen.getByTestId('mode').textContent
const tool = () => screen.getByTestId('tool').textContent
const selected = () => screen.getByTestId('selected-shape').textContent

// An overlay that owns the keyboard, as a menu or popover marks itself.
function openOverlay() {
  const el = document.createElement('div')
  el.setAttribute('data-selection-escape-guard', '')
  el.setAttribute('data-test-overlay', '')
  document.body.appendChild(el)
  return el
}

describe('AnnotationEditor reading and annotating', () => {
  it('opens for reading: the annotations show and no editing key does anything', async () => {
    shapes = [
      ...shapes,
      { kind: 'rect', id: 'r1', x: 10, y: 10, w: 50, h: 40, stroke: '#ef4444', strokeWidth: 3 }
    ]
    renderEditor(true, false)
    expect(await screen.findByText('canvas pin 1')).toBeDefined()
    expect(screen.getByText('canvas rect r1')).toBeDefined()

    fireEvent.click(screen.getByText('canvas rect r1'))
    fireEvent.click(screen.getByText('canvas pin 1'))
    expect(selected()).toBe('')
    expect(screen.queryByTestId('pin-popover')).toBeNull()

    for (const key of [
      'v',
      'r',
      'a',
      'h',
      'x',
      'p',
      'Delete',
      'Backspace',
      ' ',
      '+',
      '-',
      '0',
      '1'
    ]) {
      press(key)
      expect(tool()).toBe('select')
    }
    press('z', { ctrlKey: true })
    expect(screen.getByText('canvas rect r1')).toBeDefined()
    expect(zoomBy).not.toHaveBeenCalled()
    expect(fit).not.toHaveBeenCalled()
    expect(oneToOne).not.toHaveBeenCalled()
    expect(mode()).toBe('reading')
    // Escape is the Capture list's while reading.
    expect(press('Escape')).toBe(true)
  })

  it('reads a stored layer without a label or stroke it could not draw', async () => {
    shapes = [
      ...shapes,
      { kind: 'label', id: 'no-text', x: 1, y: 1, color: '#ef4444', size: 'M' } as AnnotationShape,
      { kind: 'draw', id: 'no-points', stroke: '#a855f7', strokeWidth: 3 } as AnnotationShape,
      { kind: 'draw', id: 'd1', points: [1, 1, 5, 5, 9, 1], stroke: '#a855f7', strokeWidth: 3 }
    ]
    renderEditor()
    expect(await screen.findByText('canvas draw d1')).toBeDefined()
    expect(screen.getByText('canvas pin 1')).toBeDefined()
    expect(screen.queryByText('canvas label no-text')).toBeNull()
    expect(screen.queryByText('canvas draw no-points')).toBeNull()
  })

  it('starts annotating with E, after which the tool keys pick tools', async () => {
    renderEditor(true, false)
    await screen.findByText('canvas pin 1')

    press('e', { ctrlKey: true })
    expect(mode()).toBe('reading')
    expect(press('e')).toBe(false)
    expect(mode()).toBe('annotating')

    const picks: Array<[string, string]> = [
      ['r', 'rect'],
      ['a', 'arrow'],
      ['h', 'highlight'],
      ['x', 'redact'],
      ['p', 'pin'],
      ['V', 'select']
    ]
    for (const [key, name] of picks) {
      press(key)
      expect(tool()).toBe(name)
    }
    press('r', { ctrlKey: true })
    expect(tool()).toBe('select')

    press(' ')
    expect(tool()).toBe('hand')
    fireEvent.keyUp(window, { key: ' ' })
    expect(tool()).toBe('select')
  })

  it('zooms from the keys only while annotating', async () => {
    renderEditor()
    await screen.findByText('canvas pin 1')
    press('+')
    press('=')
    press('-')
    press('0')
    press('1')
    expect(zoomBy.mock.calls).toEqual([[1.25], [1.25], [0.8]])
    expect(fit).toHaveBeenCalledTimes(1)
    expect(oneToOne).toHaveBeenCalledTimes(1)
  })

  it('ignores every single key while a text field has focus', async () => {
    renderEditor(true, false)
    await screen.findByText('canvas pin 1')
    const field = document.createElement('input')
    field.setAttribute('data-test-overlay', '')
    document.body.appendChild(field)

    fireEvent.keyDown(field, { key: 'e' })
    expect(mode()).toBe('reading')
    press('e')
    for (const key of ['r', 'Escape', 'Delete']) fireEvent.keyDown(field, { key })
    expect(tool()).toBe('select')
    expect(mode()).toBe('annotating')
  })

  it('steps back on Escape: the menu, then the pin note, then the selection, then out', async () => {
    renderEditor()
    fireEvent.click(await screen.findByText('canvas pin 1'))
    menuOpen = true
    expect(screen.getByTestId('pin-popover')).toBeDefined()

    expect(press('Escape')).toBe(false)
    expect(menuOpen).toBe(false)
    expect(screen.getByTestId('pin-popover')).toBeDefined()

    press('Escape')
    expect(screen.queryByTestId('pin-popover')).toBeNull()
    expect(selected()).toBe('shape-p1')
    expect(mode()).toBe('annotating')

    press('Escape')
    expect(selected()).toBe('')
    expect(mode()).toBe('annotating')

    press('Escape')
    expect(mode()).toBe('reading')
  })

  it('lets go of a pin chosen in the Pins tab on Escape', async () => {
    renderEditor()
    await screen.findByText('canvas pin 1')
    act(() => usePinFocusStore.getState().choose('cap1', 'p1'))
    expect(selected()).toBe('shape-p1')

    press('Escape')
    expect(selected()).toBe('')
    expect(mode()).toBe('annotating')
  })

  it('leaves a menu, popover or dialog its own keys, Escape included', async () => {
    renderEditor()
    await screen.findByText('canvas pin 1')
    const overlay = openOverlay()
    expect(press('Escape')).toBe(true)
    press('r')
    expect(mode()).toBe('annotating')
    expect(tool()).toBe('select')
    overlay.remove()

    useAppStore.setState({ openDialogCount: 1 })
    press('Escape')
    press('r')
    expect(mode()).toBe('annotating')
    expect(tool()).toBe('select')

    useAppStore.setState({ openDialogCount: 0, commandPaletteOpen: true })
    press('Escape')
    expect(mode()).toBe('annotating')

    useAppStore.setState({ commandPaletteOpen: false })
    press('Escape')
    expect(mode()).toBe('reading')
  })

  it('ignores a key another handler has already taken', async () => {
    renderEditor()
    await screen.findByText('canvas pin 1')
    for (const key of ['r', 'Escape']) {
      const taken = new KeyboardEvent('keydown', { key, cancelable: true })
      taken.preventDefault()
      // Through fireEvent, which draws what the key changed before the checks below read it.
      fireEvent(window, taken)
    }
    expect(tool()).toBe('select')
    expect(mode()).toBe('annotating')
  })

  it('leaves Escape in the pin note to the note, so one press closes one layer', async () => {
    renderEditor()
    fireEvent.click(await screen.findByText('canvas pin 1'))
    menuOpen = true
    const edit = within(screen.getByTestId('pin-popover')).getByTitle('Edit note')
    edit.focus()

    fireEvent.keyDown(edit, { key: 'Escape' })
    expect(screen.queryByTestId('pin-popover')).toBeNull()
    expect(menuOpen).toBe(true)
    expect(mode()).toBe('annotating')
  })

  it('keeps the drawing tools down while annotations are hidden', async () => {
    renderEditor(false)
    await waitFor(() => expect(getAnnotations).toHaveBeenCalled())
    for (const key of ['r', 'a', 'h', 'x', 'p']) {
      press(key)
      expect(tool()).toBe('select')
    }
    press(' ')
    expect(tool()).toBe('hand')
    fireEvent.keyUp(window, { key: ' ' })
    press('v')
    expect(tool()).toBe('select')
  })

  it('closes the pin note when the viewer leaves annotating', async () => {
    renderEditor()
    fireEvent.click(await screen.findByText('canvas pin 2'))
    expect(screen.getByTestId('pin-popover')).toBeDefined()

    fireEvent.click(screen.getByText('viewer done'))
    expect(screen.queryByTestId('pin-popover')).toBeNull()
    // Reading still shows the pins.
    expect(screen.getByText('canvas pin 2')).toBeDefined()
    // Closed, not only hidden: annotating again opens no note.
    press('e')
    expect(mode()).toBe('annotating')
    expect(screen.queryByTestId('pin-popover')).toBeNull()
  })
})

// #2541: the Pins tab in the details panel replaces the legend that floated over the screenshot.
describe('AnnotationEditor and the Pins tab', () => {
  it('no longer floats a legend over the screenshot', async () => {
    renderEditor()
    await screen.findByText('canvas pin 1')
    expect(screen.queryByTestId('pin-legend')).toBeNull()
  })

  it.each([
    ['annotating', true],
    ['reading', false]
  ])('selects a pin chosen in the tab and brings it into view, while %s', async (_, annotating) => {
    renderEditor(true, annotating)
    await screen.findByText('canvas pin 2')
    act(() => usePinFocusStore.getState().choose('cap1', 'p2'))
    expect(selected()).toBe('shape-p2')
    expect(reveal).toHaveBeenCalledWith(300, 900)
    expect(usePinFocusStore.getState().request).toBeNull()
  })

  it('selects a pin chosen before the stored layer loaded, once it has', async () => {
    act(() => usePinFocusStore.getState().choose('cap1', 'p1'))
    renderEditor()
    await waitFor(() => expect(selected()).toBe('shape-p1'))
    expect(reveal).toHaveBeenCalledWith(300, 200)
  })

  it("leaves a choice for another Capture's pin alone", async () => {
    renderEditor()
    await screen.findByText('canvas pin 1')
    act(() => usePinFocusStore.getState().choose('cap2', 'p1'))
    expect(selected()).toBe('')
    expect(usePinFocusStore.getState().request?.captureId).toBe('cap2')
  })

  it('selects nothing while the annotations are hidden', async () => {
    renderEditor(false)
    await waitFor(() => expect(getAnnotations).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 0))
    act(() => usePinFocusStore.getState().choose('cap1', 'p1'))
    expect(selected()).toBe('')
    expect(reveal).not.toHaveBeenCalled()
    expect(toggleOverlay).not.toHaveBeenCalled()
  })

  // #2548: a search result opens its Capture with the pin selected, so annotations hidden on that
  // Capture are shown again first. The Pins tab's rows, beside the eye button, still select nothing.
  it('shows hidden annotations again for a pin opened from Notes or the pin note search', async () => {
    renderEditor(false)
    await waitFor(() => expect(getAnnotations).toHaveBeenCalled())
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    act(() => void choosePin({ captureId: 'cap1' }, 'p1'))
    expect(toggleOverlay).toHaveBeenCalledOnce()
    expect(selected()).toBe('shape-p1')
    expect(reveal).toHaveBeenLastCalledWith(300, 200)
  })

  it('tells the tab which pins are selected on the screenshot', async () => {
    renderEditor()
    fireEvent.click(await screen.findByText('canvas pin 2'))
    expect(usePinFocusStore.getState().selected).toEqual({ captureId: 'cap1', pinIds: ['p2'] })
    fireEvent.click(screen.getByText('empty stage'))
    expect(usePinFocusStore.getState().selected).toEqual({ captureId: 'cap1', pinIds: [] })
  })

  it.each([
    ['annotating', true],
    ['reading', false]
  ])('steps from pin to pin with ] and [, going round, while %s', async (_, annotating) => {
    renderEditor(true, annotating)
    await screen.findByText('canvas pin 1')
    press(']')
    expect(selected()).toBe('shape-p1')
    expect(reveal).toHaveBeenLastCalledWith(300, 200)
    press(']')
    expect(selected()).toBe('shape-p2')
    press(']')
    expect(selected()).toBe('shape-p1')
    press('[')
    expect(selected()).toBe('shape-p2')
    expect(reveal).toHaveBeenLastCalledWith(300, 900)
  })

  it('starts [ from the last pin, and lets a click on empty space go of it while reading', async () => {
    renderEditor(true, false)
    await screen.findByText('canvas pin 1')
    press('[')
    expect(selected()).toBe('shape-p2')
    fireEvent.click(screen.getByText('empty stage'))
    expect(selected()).toBe('')
  })

  it('closes a note open on another pin when ] moves on', async () => {
    renderEditor()
    fireEvent.click(await screen.findByText('canvas pin 1'))
    expect(screen.getByTestId('pin-popover')).toBeDefined()
    press(']')
    expect(selected()).toBe('shape-p2')
    expect(screen.queryByTestId('pin-popover')).toBeNull()
  })

  it('moves to the filter with /, and leaves / alone with no filter to move to', async () => {
    renderEditor(true, false)
    await screen.findByText('canvas pin 1')
    expect(press('/')).toBe(true)

    const field = document.createElement('input')
    field.setAttribute('data-pins-filter', '')
    document.body.appendChild(field)
    try {
      expect(press('/')).toBe(false)
      expect(document.activeElement).toBe(field)
    } finally {
      field.remove()
    }
  })

  it('takes [, ] and / typed with AltGr, and leaves them alone with Ctrl or Alt', async () => {
    renderEditor(true, false)
    await screen.findByText('canvas pin 1')
    // AltGr reports Ctrl and Alt both, as on a German keyboard.
    press(']', { ctrlKey: true, altKey: true, modifierAltGraph: true } as KeyboardEventInit)
    expect(selected()).toBe('shape-p1')
    press(']', { ctrlKey: true })
    press(']', { altKey: true })
    expect(selected()).toBe('shape-p1')
  })

  it('leaves ] and [ to a field being typed in', async () => {
    renderEditor()
    await screen.findByText('canvas pin 1')
    const field = document.createElement('input')
    document.body.appendChild(field)
    try {
      fireEvent.keyDown(field, { key: ']' })
      expect(selected()).toBe('')
    } finally {
      field.remove()
    }
  })
})

describe('AnnotationEditor pin popover', () => {
  // #2540: a pin's note is a Note in the Case, written in the Notes editor.
  it('opens a dropped pin on its note with the caret in it, and says where it saves', async () => {
    renderEditor()
    await screen.findByText('canvas pin 1')
    fireEvent.click(screen.getByText('drop near top'))

    const field = await noteField()
    await waitFor(() => expect(field.contains(document.activeElement)).toBe(true))
    const popover = screen.getByTestId('pin-popover')
    expect(popover.textContent).toContain('Add a note. @ to mention.')
    await waitFor(() =>
      expect(screen.getByTestId('pin-note-footer').textContent).toBe(
        'Saves as a Note in Ferry Line'
      )
    )
  })

  it('saves on Enter, and starts a new line on Shift+Enter', async () => {
    renderEditor()
    await screen.findByText('canvas pin 1')
    fireEvent.click(screen.getByText('drop near top'))
    await typeNote('First line')
    const field = await noteField()

    await act(async () => {
      fireEvent.keyDown(field, { key: 'Enter', shiftKey: true })
    })
    await typeNote('Second line')
    expect(upsertPin).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('pin-popover')).toBeDefined()

    fireEvent.keyDown(field, { key: 'Enter' })
    await waitFor(() => expect(upsertPin).toHaveBeenCalledTimes(2))
    const [sent] = upsertPin.mock.calls[1] as [{ bodyDoc: string }]
    expect(noteDocToText(JSON.parse(sent.bodyDoc))).toBe('First line\nSecond line')
    expect(screen.queryByTestId('pin-popover')).toBeNull()
  })

  // Ruling of 2026-12-18: a pin's note saves through its own write, and one that fails tells the
  // Operator and loses no text.
  it('keeps a note whose write failed open with its text, says so, and saves it on the next try', async () => {
    renderEditor()
    fireEvent.click(await screen.findByText('canvas pin 1'))
    fireEvent.click(screen.getByTitle('Edit note'))
    await typeNote(' Corrected')
    expect(screen.queryByRole('alert')).toBeNull()

    upsertPin.mockRejectedValueOnce(new Error('database is locked'))
    fireEvent.keyDown(await noteField(), { key: 'Enter' })
    expect((await screen.findByRole('alert')).textContent).toBe('Not saved')
    const text = 'Support email uses a lookalike domain Corrected'
    expect((await noteField()).textContent).toBe(text)

    // Closed by a pan or a click elsewhere, the text is there when the pin is opened again.
    fireEvent.click(screen.getByText('empty stage'))
    expect(screen.queryByTestId('pin-popover')).toBeNull()
    fireEvent.click(screen.getByText('canvas pin 1'))
    expect((await noteField()).textContent).toBe(text)
    expect(screen.getByRole('alert').textContent).toBe('Not saved')

    fireEvent.keyDown(await noteField(), { key: 'Enter' })
    await waitFor(() => expect(screen.queryByTestId('pin-popover')).toBeNull())
    const [sent] = upsertPin.mock.calls[1] as [{ id: string; bodyDoc: string }]
    expect(sent.id).toBe('p1')
    expect(noteDocToText(JSON.parse(sent.bodyDoc))).toBe(text)
  })

  it('keeps the note of a pin just dropped when its first write fails', async () => {
    renderEditor()
    await screen.findByText('canvas pin 1')
    fireEvent.click(screen.getByText('drop near top'))
    await typeNote('First words')
    upsertPin.mockRejectedValueOnce(new Error('disk full'))
    fireEvent.keyDown(await noteField(), { key: 'Enter' })

    expect((await screen.findByRole('alert')).textContent).toBe('Not saved')
    expect((await noteField()).textContent).toBe('First words')
    expect(deletePin).not.toHaveBeenCalled()
  })

  it('takes no typing in a note while it is being written', async () => {
    renderEditor()
    fireEvent.click(await screen.findByText('canvas pin 1'))
    fireEvent.click(screen.getByTitle('Edit note'))
    const field = await noteField()
    let store = () => {}
    upsertPin.mockImplementationOnce(
      () => new Promise((resolve) => (store = () => resolve(pin('p1', 1, 'Stored'))))
    )
    fireEvent.keyDown(field, { key: 'Enter' })
    await waitFor(() => expect(field.getAttribute('contenteditable')).toBe('false'))
    expect(screen.getByTestId('pin-popover')).toBeDefined()
    store()
    await waitFor(() => expect(screen.queryByTestId('pin-popover')).toBeNull())
  })

  // Review of #2575: the note of a pin that saved late took the caret from a label being typed,
  // which finished it early.
  it('opens no note over a label opened while the pin was being stored', async () => {
    renderEditor()
    await screen.findByText('canvas pin 1')
    let store = () => {}
    upsertPin.mockImplementationOnce(
      ({ id }: { id: string }) => new Promise((resolve) => (store = () => resolve(pin(id, 3, ''))))
    )
    fireEvent.click(screen.getByText('drop near top'))
    await waitFor(() => expect(upsertPin).toHaveBeenCalled())
    fireEvent.click(screen.getByText('open a label'))
    await act(async () => store())

    expect(await screen.findByText('canvas pin 3')).toBeDefined()
    expect(screen.queryByTestId('pin-popover')).toBeNull()
    expect(screen.getByTestId('draft').textContent).toBe('typed')
  })

  it('leaves a note being written on another pin open when a slow pin is stored', async () => {
    renderEditor()
    await screen.findByText('canvas pin 1')
    let store = () => {}
    upsertPin.mockImplementationOnce(
      ({ id }: { id: string }) => new Promise((resolve) => (store = () => resolve(pin(id, 3, ''))))
    )
    fireEvent.click(screen.getByText('drop near top'))
    await waitFor(() => expect(upsertPin).toHaveBeenCalled())
    fireEvent.click(screen.getByText('canvas pin 2'))
    fireEvent.click(screen.getByTitle('Edit note'))
    await typeNote('Half typed')
    await act(async () => store())

    expect(await screen.findByText('canvas pin 3')).toBeDefined()
    expect((await noteField()).textContent).toBe('Half typed')
  })

  // What the Operator can see and reach: a note held back behind a drop is neither.
  const shownNote = () => screen.queryByRole('dialog')

  it('puts the note open away when a pin is dropped, so no typing in it is lost later', async () => {
    renderEditor()
    fireEvent.click(await screen.findByText('canvas pin 2'))
    fireEvent.click(screen.getByTitle('Edit note'))
    const field = await noteField()
    let store = () => {}
    upsertPin.mockImplementationOnce(
      ({ id }: { id: string }) => new Promise((resolve) => (store = () => resolve(pin(id, 3, ''))))
    )
    fireEvent.click(screen.getByText('drop near top'))
    await waitFor(() => expect(shownNote()).toBeNull())
    expect(field.getAttribute('contenteditable')).toBe('false')
    await act(async () => store())
    expect(await screen.findByRole('button', { name: 'Add pin' })).toBeDefined()
    expect(screen.getAllByTestId('pin-popover')).toHaveLength(1)
  })

  it('brings the note open back as typed when the pin dropped over it cannot be stored', async () => {
    renderEditor()
    fireEvent.click(await screen.findByText('canvas pin 2'))
    fireEvent.click(screen.getByTitle('Edit note'))
    await typeNote('Half typed')
    let fail = () => {}
    upsertPin.mockImplementationOnce(
      () => new Promise((_, reject) => (fail = () => reject(new Error('disk full'))))
    )
    fireEvent.click(screen.getByText('drop near top'))
    await waitFor(() => expect(shownNote()).toBeNull())
    await act(async () => fail())

    await waitFor(() => expect(shownNote()).not.toBeNull())
    const field = await noteField()
    expect(field.textContent).toBe('Half typed')
    expect(field.getAttribute('contenteditable')).toBe('true')
    await waitFor(() => expect(field.contains(document.activeElement)).toBe(true))
    expect(screen.queryByText('canvas pin 3')).toBeNull()

    // It saves as it would have.
    fireEvent.keyDown(field, { key: 'Enter' })
    await waitFor(() => expect(upsertPin).toHaveBeenCalledTimes(2))
    expect(upsertPin.mock.calls[1][0].id).toBe('p2')
  })

  it('leaves the note opened during a drop that fails, and not the one before it', async () => {
    renderEditor()
    fireEvent.click(await screen.findByText('canvas pin 2'))
    fireEvent.click(screen.getByTitle('Edit note'))
    await typeNote('Half typed')
    let fail = () => {}
    upsertPin.mockImplementationOnce(
      () => new Promise((_, reject) => (fail = () => reject(new Error('disk full'))))
    )
    fireEvent.click(screen.getByText('drop near top'))
    await waitFor(() => expect(shownNote()).toBeNull())
    fireEvent.click(screen.getByText('canvas pin 1'))
    await act(async () => fail())
    expect(shownNote()?.textContent).toContain('lookalike domain')
  })

  it('opens the note of the last of two pins dropped in a row', async () => {
    renderEditor()
    await screen.findByText('canvas pin 1')
    const stores: Array<() => void> = []
    upsertPin.mockImplementation(({ id }: { id: string }) => {
      const number = 3 + stores.length
      return new Promise((resolve) => stores.push(() => resolve(pin(id, number, ''))))
    })
    fireEvent.click(screen.getByText('drop near top'))
    fireEvent.click(screen.getByText('drop near top'))
    await waitFor(() => expect(stores).toHaveLength(2))
    await act(async () => stores[0]())
    expect(await screen.findByText('canvas pin 3')).toBeDefined()
    expect(screen.queryByTestId('pin-popover')).toBeNull()
    await act(async () => stores[1]())
    expect((await screen.findByTestId('pin-popover')).textContent).toContain('Add pin')
  })

  it('takes no typing in a note still being written after another pin was saved', async () => {
    renderEditor()
    const stores: Record<string, () => void> = {}
    upsertPin.mockImplementation(
      ({ id }: { id: string }) =>
        new Promise((resolve) => (stores[id] = () => resolve(pin(id, 1, 'Stored'))))
    )
    for (const number of [1, 2]) {
      fireEvent.click(await screen.findByText(`canvas pin ${number}`))
      fireEvent.click(screen.getByTitle('Edit note'))
      await typeNote(' more')
      fireEvent.keyDown(await noteField(), { key: 'Enter' })
      await waitFor(() => expect(stores[`p${number}`]).toBeDefined())
    }
    await act(async () => stores.p2())
    fireEvent.click(screen.getByText('canvas pin 1'))
    fireEvent.click(screen.getByTitle('Edit note'))
    // Typing here would be lost when the first write is answered and closes the note.
    await waitFor(async () =>
      expect((await noteField()).getAttribute('contenteditable')).toBe('false')
    )
    await act(async () => stores.p1())
    await waitFor(() => expect(screen.queryByTestId('pin-popover')).toBeNull())
  })

  it('offers no Mentions on a pin whose text has no Note to hold them', async () => {
    pins = [{ ...pin('p1', 1, 'Plain'), noteState: 'taken' }, pin('p2', 2, '')]
    listNotes.mockResolvedValue([pinNote('p2', 2)])
    renderEditor()
    fireEvent.click(await screen.findByText('canvas pin 1'))
    fireEvent.click(screen.getByTitle('Edit note'))
    await notesLoaded()
    await typeNote(' @')
    expect(screen.queryByTestId('mention-popup')).toBeNull()
    expect(screen.queryByTestId('pin-note-footer')).toBeNull()
    expect((await noteField()).closest('[aria-label="Add a note."]')).not.toBeNull()
    // With no list open, Enter saves.
    fireEvent.keyDown(await noteField(), { key: 'Enter' })
    await waitFor(() => expect(upsertPin).toHaveBeenCalledTimes(1))
  })

  it('leaves Enter to the Mention list while one is open', async () => {
    listNotes.mockResolvedValue([pinNote('p2', 2)])
    renderEditor()
    await screen.findByText('canvas pin 1')
    fireEvent.click(screen.getByText('drop near top'))
    await notesLoaded()
    await typeNote('See @')
    await screen.findByTestId('mention-popup')

    fireEvent.keyDown(await noteField(), { key: 'Enter' })
    await waitFor(() => expect(screen.queryByTestId('mention-popup')).toBeNull())
    expect((await noteField()).textContent).toContain('Pin 2 · Harbor')
    expect(upsertPin).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('pin-popover')).toBeDefined()

    // The list is closed, so the next Enter saves.
    fireEvent.keyDown(await noteField(), { key: 'Enter' })
    await waitFor(() => expect(upsertPin).toHaveBeenCalledTimes(2))
  })

  // A `#` or `@` word that matches nothing draws no list, so no key belongs to one. The Notes
  // editor offers to create what a longer word names; here Enter would take that row, not save.
  it.each(['Invoice #7', 'Ask @q', 'Invoice #4471', 'Ask @harbormaster'])(
    'saves %s on Enter',
    async (text) => {
      listNotes.mockResolvedValue([pinNote('p2', 2)])
      renderEditor()
      await screen.findByText('canvas pin 1')
      fireEvent.click(screen.getByText('drop near top'))
      await notesLoaded()
      await typeNote(text)
      expect(screen.queryByTestId('mention-popup')).toBeNull()

      fireEvent.keyDown(await noteField(), { key: 'Enter' })
      await waitFor(() => expect(upsertPin).toHaveBeenCalledTimes(2))
      const [sent] = upsertPin.mock.calls[1] as [{ bodyDoc: string }]
      expect(noteDocToText(JSON.parse(sent.bodyDoc))).toBe(text)
      await waitFor(() => expect(screen.queryByTestId('pin-popover')).toBeNull())
    }
  )

  it('takes Escape in one press after a # word that matches nothing, and two with a list open', async () => {
    listNotes.mockResolvedValue([pinNote('p2', 2)])
    renderEditor()
    fireEvent.click(await screen.findByText('canvas pin 1'))
    fireEvent.click(screen.getByTitle('Edit note'))
    await notesLoaded()
    await typeNote(' #7')
    fireEvent.keyDown(await noteField(), { key: 'Escape' })
    expect(screen.queryByTestId('pin-popover')).toBeNull()

    fireEvent.click(screen.getByText('canvas pin 1'))
    fireEvent.click(screen.getByTitle('Edit note'))
    await notesLoaded()
    await typeNote(' @')
    await screen.findByTestId('mention-popup')
    fireEvent.keyDown(await noteField(), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('mention-popup')).toBeNull())
    expect(screen.getByTestId('pin-popover')).toBeDefined()
    fireEvent.keyDown(await noteField(), { key: 'Escape' })
    expect(screen.queryByTestId('pin-popover')).toBeNull()
  })

  it('offers the notes of other pins to a Mention, and not the one being written', async () => {
    listNotes.mockResolvedValue([pinNote('p1', 1), pinNote('p2', 2)])
    renderEditor()
    fireEvent.click(await screen.findByText('canvas pin 1'))
    fireEvent.click(screen.getByTitle('Edit note'))
    await notesLoaded()
    await typeNote(' @')
    const list = await screen.findByTestId('mention-popup')
    await waitFor(() => expect(list.textContent).toContain('Pin 2 · Harbor'))
    expect(list.textContent).not.toContain('Pin 1 · Harbor')
  })

  it('shows No note for a pin whose note is empty', async () => {
    renderEditor()
    fireEvent.click(await screen.findByText('canvas pin 2'))
    expect(screen.getByTitle('Edit note').textContent).toBe('No note')
  })

  it("shows another member's pin read-only, with no way to edit or delete it", async () => {
    pins = [{ ...pin('p1', 1, 'Their note'), readOnly: true }, pin('p2', 2, '')]
    renderEditor()
    fireEvent.click(await screen.findByText('canvas pin 1'))

    const popover = screen.getByTestId('pin-popover')
    expect(within(popover).getByTestId('pin-note-read-only').textContent).toBe('Their note')
    expect(within(popover).queryByTitle('Edit note')).toBeNull()
    expect(within(popover).queryByRole('button', { name: 'Delete pin' })).toBeNull()
    expect(within(popover).getByRole('img', { name: 'Read-only' })).not.toBeNull()
  })

  it('opens a saved pin on its note, meta line and delete control', async () => {
    renderEditor()
    fireEvent.click(await screen.findByText('canvas pin 1'))

    const popover = screen.getByTestId('pin-popover')
    expect(popover.textContent).toContain('Support email uses a lookalike domain')
    expect(popover.textContent).toContain('Pin 1 · 2 hours ago')
    expect(within(popover).queryByRole('textbox')).toBeNull()
    // Pin 1 sits in the top half, so the popover hangs below it.
    expect(popover.style.transform).toMatch(/^translate\(-50%, \d/)
  })

  it('flips above a pin in the lower part of the image', async () => {
    renderEditor()
    fireEvent.click(await screen.findByText('canvas pin 2'))
    expect(screen.getByTestId('pin-popover').style.transform).toContain('calc(-100% -')
  })

  it('deletes a saved pin from its popover', async () => {
    renderEditor()
    fireEvent.click(await screen.findByText('canvas pin 1'))
    fireEvent.click(screen.getByRole('button', { name: 'Delete pin' }))

    await waitFor(() => expect(deletePin).toHaveBeenCalledWith('p1', 'cap1'))
    expect(deletePin).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('pin-popover')).toBeNull()
    expect(screen.queryByText('canvas pin 1')).toBeNull()
    expect(screen.getByText('canvas pin 2')).toBeDefined()
  })

  it('still lets a saved note be corrected', async () => {
    renderEditor()
    fireEvent.click(await screen.findByText('canvas pin 1'))
    fireEvent.click(screen.getByTitle('Edit note'))

    await typeNote(' Corrected')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(upsertPin).toHaveBeenCalledTimes(1))
    const [sent] = upsertPin.mock.calls[0] as [{ bodyDoc: string }]
    expect(sent).toMatchObject({ captureId: 'cap1', id: 'p1', body: '' })
    expect(noteDocToText(JSON.parse(sent.bodyDoc))).toBe(
      'Support email uses a lookalike domain Corrected'
    )
    expect(screen.queryByTestId('pin-popover')).toBeNull()
  })

  it('backs out of an edit without touching the pin', async () => {
    renderEditor()
    fireEvent.click(await screen.findByText('canvas pin 1'))
    fireEvent.click(screen.getByTitle('Edit note'))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(screen.getByTitle('Edit note').textContent).toBe('Support email uses a lookalike domain')
    expect(deletePin).not.toHaveBeenCalled()
    expect(upsertPin).not.toHaveBeenCalled()
  })

  it('closes a saved pin on Escape and on a click on the empty stage', async () => {
    renderEditor()
    fireEvent.click(await screen.findByText('canvas pin 1'))
    fireEvent.keyDown(screen.getByTestId('pin-popover'), { key: 'Escape' })
    expect(screen.queryByTestId('pin-popover')).toBeNull()

    fireEvent.click(screen.getByText('canvas pin 1'))
    fireEvent.click(screen.getByText('empty stage'))
    expect(screen.queryByTestId('pin-popover')).toBeNull()
    expect(deletePin).not.toHaveBeenCalled()
  })

  it('asks for a new pin note with Add pin, and saves what was typed', async () => {
    renderEditor()
    await screen.findByText('canvas pin 1')
    fireEvent.click(screen.getByText('drop near top'))

    await typeNote('Form posts off-domain')
    fireEvent.click(screen.getByRole('button', { name: 'Add pin' }))

    const newId = upsertPin.mock.calls[0][0].id as string
    await waitFor(() => expect(upsertPin).toHaveBeenCalledTimes(2))
    const [sent] = upsertPin.mock.calls[1] as [{ bodyDoc: string }]
    expect(sent).toMatchObject({ captureId: 'cap1', id: newId, body: '' })
    expect(noteDocToText(JSON.parse(sent.bodyDoc))).toBe('Form posts off-domain')
    expect(screen.queryByTestId('pin-popover')).toBeNull()
  })

  it('discards a new pin when its note is cancelled', async () => {
    renderEditor()
    await screen.findByText('canvas pin 1')
    fireEvent.click(screen.getByText('drop near bottom'))

    await noteField()
    const newId = upsertPin.mock.calls[0][0].id as string
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    await waitFor(() => expect(deletePin).toHaveBeenCalledWith(newId, 'cap1'))
    expect(deletePin).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('pin-popover')).toBeNull()
    expect(screen.queryByText('canvas pin 3')).toBeNull()
    expect(screen.getByText('canvas pin 1')).toBeDefined()
    expect(screen.getByText('canvas pin 2')).toBeDefined()
  })

  it('discards a new pin on Escape as well', async () => {
    renderEditor()
    await screen.findByText('canvas pin 1')
    fireEvent.click(screen.getByText('drop near top'))

    fireEvent.keyDown(await noteField(), { key: 'Escape' })

    const newId = upsertPin.mock.calls[0][0].id as string
    await waitFor(() => expect(deletePin).toHaveBeenCalledWith(newId, 'cap1'))
    expect(deletePin).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('canvas pin 3')).toBeNull()
    expect(screen.getByText('canvas pin 1')).toBeDefined()
    expect(screen.getByText('canvas pin 2')).toBeDefined()
  })

  // #2538: the record of a removed pin is kept, so each removal is an undo step that brings the
  // same pin back and restores its record.
  it('brings a cancelled new pin back on undo, and takes it away on the next', async () => {
    renderEditor()
    await screen.findByText('canvas pin 1')
    fireEvent.click(screen.getByText('drop near bottom'))

    await noteField()
    const newId = upsertPin.mock.calls[0][0].id as string
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(deletePin).toHaveBeenCalledWith(newId, 'cap1'))
    expect(screen.queryByText('canvas pin 3')).toBeNull()

    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    expect(screen.getByText('canvas pin 3')).toBeDefined()
    await waitFor(() => expect(restorePin).toHaveBeenCalledWith(newId, 'cap1'))

    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    expect(screen.queryByText('canvas pin 3')).toBeNull()
    await waitFor(() => expect(deletePin).toHaveBeenCalledTimes(2))
    expect(screen.getByText('canvas pin 1')).toBeDefined()
    expect(screen.getByText('canvas pin 2')).toBeDefined()
  })

  it('brings a saved pin deleted from its popover back on undo, and redo deletes it again', async () => {
    renderEditor()
    fireEvent.click(await screen.findByText('canvas pin 1'))
    fireEvent.click(screen.getByRole('button', { name: 'Delete pin' }))
    await waitFor(() => expect(deletePin).toHaveBeenCalledWith('p1', 'cap1'))
    expect(screen.queryByText('canvas pin 1')).toBeNull()

    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    expect(screen.getByText('canvas pin 1')).toBeDefined()
    await waitFor(() => expect(restorePin).toHaveBeenCalledWith('p1', 'cap1'))

    fireEvent.keyDown(window, { key: 'z', ctrlKey: true, shiftKey: true })
    expect(screen.queryByText('canvas pin 1')).toBeNull()
    await waitFor(() => expect(deletePin).toHaveBeenCalledTimes(2))
    expect(screen.getByText('canvas pin 2')).toBeDefined()
  })

  it('brings a saved pin deleted with the Delete key after a move back on undo', async () => {
    renderEditor()
    fireEvent.click(await screen.findByText('canvas pin 1'))
    fireEvent.click(screen.getByText('drag pin 1'))
    fireEvent.keyDown(window, { key: 'Delete' })
    await waitFor(() => expect(deletePin).toHaveBeenCalledWith('p1', 'cap1'))
    expect(screen.queryByTestId('pin-popover')).toBeNull()
    expect(screen.queryByText('canvas pin 1')).toBeNull()

    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    expect(screen.getByText('canvas pin 1')).toBeDefined()
    await waitFor(() => expect(restorePin).toHaveBeenCalledWith('p1', 'cap1'))
    expect(screen.getByText('canvas pin 2')).toBeDefined()
  })

  it('still restores a deleted rectangle or arrow on undo', async () => {
    shapes = [
      ...shapes,
      { kind: 'rect', id: 'r1', x: 10, y: 10, w: 50, h: 40, stroke: '#ef4444', strokeWidth: 3 },
      { kind: 'arrow', id: 'a1', x1: 0, y1: 0, x2: 90, y2: 90, stroke: '#ef4444', strokeWidth: 3 }
    ]
    renderEditor()
    for (const label of ['canvas rect r1', 'canvas arrow a1']) {
      fireEvent.click(await screen.findByText(label))
      fireEvent.keyDown(window, { key: 'Delete' })
      expect(screen.queryByText(label)).toBeNull()

      fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
      expect(screen.getByText(label)).toBeDefined()
    }
    expect(deletePin).not.toHaveBeenCalled()
  })

  it('saves the canvas again when a new pin is cancelled after the autosave', async () => {
    renderEditor()
    await screen.findByText('canvas pin 1')
    fireEvent.click(screen.getByText('drop near bottom'))
    await noteField()
    const newId = upsertPin.mock.calls[0][0].id as string

    await waitFor(() => expect(save).toHaveBeenCalledTimes(1), { timeout: 3000 })
    // Let the save settle so the editor is clean before the note is cancelled.
    await new Promise((resolve) => setTimeout(resolve, 50))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    await waitFor(() => expect(save).toHaveBeenCalledTimes(2), { timeout: 3000 })
    const saved = save.mock.calls[1][0].shapes as AnnotationShape[]
    expect(saved.map((s) => (s.kind === 'pin' ? s.pinId : s.id)).sort()).toEqual(['p1', 'p2'])
    expect(saved.some((s) => s.kind === 'pin' && s.pinId === newId)).toBe(false)
  })
})

describe('AnnotationEditor and a pin under a Redaction', () => {
  // Over pin 1, at (300, 200); pin 2 is at (300, 900).
  const REDACTION: AnnotationShape = {
    kind: 'redact',
    id: 'red',
    x: 290,
    y: 190,
    w: 20,
    h: 20,
    mode: 'solid'
  }

  it('says in the pin note that the report hides the pin and keeps its note', async () => {
    shapes = [...shapes, REDACTION]
    renderEditor()
    fireEvent.click(await screen.findByText('canvas pin 1'))
    expect(screen.getByTestId('pin-warning').textContent).toBe(
      'Under a Redaction. The report hides the pin and keeps its note.'
    )
    fireEvent.click(screen.getByText('canvas pin 2'))
    expect(screen.getByTestId('pin-popover')).toBeDefined()
    expect(screen.queryByTestId('pin-warning')).toBeNull()
  })

  it('drops the warning once the pin is moved out from under the Redaction', async () => {
    shapes = [...shapes, REDACTION]
    renderEditor()
    fireEvent.click(await screen.findByText('drag pin 1'))
    fireEvent.click(screen.getByText('canvas pin 1'))
    expect(screen.getByTestId('pin-popover')).toBeDefined()
    expect(screen.queryByTestId('pin-warning')).toBeNull()
  })
})

describe('AnnotationEditor in Preview report', () => {
  it('closes the pin note, and hands the canvas the preview with nothing editable', async () => {
    renderEditor()
    fireEvent.click(await screen.findByText('canvas pin 1'))
    expect(screen.getByTestId('pin-popover')).toBeDefined()
    fireEvent.click(screen.getByText('viewer preview'))
    expect(screen.queryByTestId('pin-popover')).toBeNull()
    expect(screen.getByTestId('canvas-mode').textContent).toBe('preview')
    // Back out of the preview, the note stays closed and editing comes back.
    fireEvent.click(screen.getByText('viewer preview'))
    expect(screen.queryByTestId('pin-popover')).toBeNull()
    expect(screen.getByTestId('canvas-mode').textContent).toBe('editable')
  })

  // The pin legend became the Pins tab (#2541): a row and the bracket keys show the pin there.
  it('outlines, selects and deletes nothing from a row of the Pins tab or a bracket key', async () => {
    const marked = () => usePinFocusStore.getState().selected?.pinIds
    renderEditor()
    await screen.findByText('canvas pin 1')
    // A pin shown while editing is not where the preview steps from: `[` starts at the last pin.
    act(() => usePinFocusStore.getState().choose('cap1', 'p1'))
    // The viewer clears the selection as the preview starts; this harness leaves it to Escape.
    press('Escape')
    expect(selected()).toBe('')
    fireEvent.click(screen.getByText('viewer preview'))
    expect(marked()).toEqual([])
    press('[')
    expect(reveal).toHaveBeenLastCalledWith(300, 900)
    act(() => usePinFocusStore.getState().choose('cap1', 'p2'))
    expect(reveal).toHaveBeenLastCalledWith(300, 900)
    // The Pins tab marks the pin shown, as the legend opened its row.
    expect(marked()).toEqual(['p2'])
    // The bracket keys step from the pin last shown, not from a selection.
    press('[')
    expect(reveal).toHaveBeenLastCalledWith(300, 200)
    expect(marked()).toEqual(['p1'])
    press(']')
    expect(reveal).toHaveBeenLastCalledWith(300, 900)
    // The canvas is handed no selection to outline.
    expect(selected()).toBe('')
    press('Delete')
    press('Backspace')
    expect(screen.getByTestId('pin-xs').textContent).toBe('300,300')
    // Nor does the row leave a selection behind, for a Delete after the preview to take.
    fireEvent.click(screen.getByText('viewer preview'))
    expect(selected()).toBe('')
    expect(marked()).toEqual([])
    press('Delete')
    expect(screen.getByTestId('pin-xs').textContent).toBe('300,300')
  })

  it('selects nothing, opens no note, picks no drawing tool and undoes nothing', async () => {
    renderEditor()
    fireEvent.click(await screen.findByText('drag pin 1'))
    expect(screen.getByTestId('pin-xs').textContent).toBe('300,320')
    fireEvent.click(screen.getByText('viewer preview'))

    fireEvent.click(screen.getByText('canvas pin 1'))
    expect(selected()).toBe('')
    expect(screen.queryByTestId('pin-popover')).toBeNull()
    for (const key of ['r', 'a', 'h', 'x', 'p']) {
      press(key)
      expect(tool()).toBe('select')
    }
    press('z', { ctrlKey: true })
    expect(screen.getByTestId('pin-xs').textContent).toBe('300,320')
    fireEvent.click(screen.getByText('viewer preview'))
    press('z', { ctrlKey: true })
    expect(screen.getByTestId('pin-xs').textContent).toBe('300,300')
  })
})
