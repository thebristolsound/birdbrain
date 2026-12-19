// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useState, type ReactNode } from 'react'
import type {
  AnnotationPin,
  AnnotationShape,
  AnnotationsBundle,
  CaptureAnnotations,
  MemberAnnotations
} from '@shared/types'
import type {
  LayerRow,
  MemberLayerView
} from '@renderer/components/captures/annotation/memberLayers'

// What the stub canvas was last given, and the press it reports for another member's annotation.
let canvas: {
  shapes: AnnotationShape[]
  members?: MemberLayerView[]
  memberFade?: Record<string, number>
  ownFade?: number
  pinHue?: unknown
  preview?: boolean
  memberRedactions?: readonly AnnotationShape[]
  focusedMemberPin?: unknown
  onMemberPress?: (member: MemberLayerView, shape: AnnotationShape) => void
  onPinDrop?: (x: number, y: number) => void
  onPinClick?: (pinId: string) => void
}

vi.mock('@renderer/components/captures/annotation/AnnotationCanvas', () => ({
  AnnotationCanvas: (props: typeof canvas) => {
    canvas = props
    return (
      <div>
        <span data-testid="canvas-shapes">{props.shapes.map((s) => s.id).join(' ')}</span>
        <button onClick={() => props.onPinDrop?.(50, 50)}>drop pin</button>
      </div>
    )
  }
}))

import { AnnotationEditor } from '@renderer/components/captures/annotation/AnnotationEditor'
import { PIN_UNDER_REDACTION } from '@renderer/components/captures/annotation/pinWarning'
import { PinsTab } from '@renderer/components/captures/annotation/PinsTab'
import { useAnnotationEditor } from '@renderer/components/captures/annotation/useAnnotationEditor'
import { useLayerAutosave } from '@renderer/components/captures/annotation/useLayerAutosave'
import { useZoomPan } from '@renderer/components/captures/annotation/useZoomPan'
import { usePinFocusStore } from '@renderer/components/captures/annotation/pinFocusStore'
import {
  resetLayersStore,
  useLayersStore
} from '@renderer/components/captures/annotation/layersStore'
import { useAnnotationsMutations } from '@renderer/lib/api/annotations'
import { fakeBridge } from '../renderer/fakeBridge'
import { stubMatchMedia } from './matchMediaStub'

// #2546: the editor edits this installation's annotations alone, and shows every other member's
// beside them, read-only.

const OWN_RECT: AnnotationShape = {
  kind: 'rect',
  id: 'own-rect',
  x: 10,
  y: 10,
  w: 40,
  h: 40,
  stroke: '#ef4444',
  strokeWidth: 3
}
const THEIR_RECT: AnnotationShape = { ...OWN_RECT, id: 'their-rect', x: 500 }
const THEIR_REDACTION: AnnotationShape = {
  kind: 'redact',
  id: 'their-redaction',
  x: 590,
  y: 590,
  w: 40,
  h: 40,
  mode: 'solid'
}
const THEIR_PIN: AnnotationShape = {
  kind: 'pin',
  id: 'their-pin',
  pinId: 'b-pin',
  number: 1,
  x: 600,
  y: 600
}

// Their layer as the canvas is given it.
const THEIR_VIEW: MemberLayerView = {
  authorInstallationId: 'B',
  name: 'B Member',
  hue: 1,
  shapes: [THEIR_RECT, THEIR_REDACTION, THEIR_PIN],
  updatedAt: 'their-v1',
  verified: true,
  printed: true
}

const layer = (shapes: AnnotationShape[], updatedAt: string): CaptureAnnotations => ({
  captureId: 'cap1',
  schemaVersion: 1,
  shapes,
  imageWidth: 1000,
  imageHeight: 1000,
  updatedAt,
  updatedBy: null
})

const theirPin: AnnotationPin = {
  id: 'b-pin',
  captureId: 'cap1',
  number: 1,
  body: 'Their finding',
  createdAt: '2026-12-17T10:00:00.000Z',
  updatedAt: '2026-12-17T10:00:00.000Z'
}

function member(overrides: Partial<MemberAnnotations> = {}): MemberAnnotations {
  return {
    authorInstallationId: 'B',
    authorName: 'B Member',
    authorHue: 1,
    leftAt: null,
    hasLayer: true,
    verified: true,
    layer: { ...layer([THEIR_RECT, THEIR_REDACTION, THEIR_PIN], 'their-v1'), authorHue: 1 },
    pins: [theirPin],
    deletedPins: [],
    ...overrides
  }
}

let held: AnnotationsBundle
let save: ReturnType<typeof vi.fn>
let upsertPin: ReturnType<typeof vi.fn>
let deletePin: ReturnType<typeof vi.fn>
const onReadOnly = vi.fn()
const onOpenInNotes = vi.fn()
const reveal = vi.fn()
let editorApi: ReturnType<typeof useAnnotationEditor>
let setPreview: (on: boolean) => void
let showOwn: (on: boolean) => void
let showOverlay: (on: boolean) => void
let annotate: (on: boolean) => void

function Harness() {
  const [previewing, setPreviewing] = useState(false)
  setPreview = setPreviewing
  const [ownVisible, setOwnVisible] = useState(true)
  showOwn = setOwnVisible
  const [overlayVisible, setOverlayVisible] = useState(true)
  showOverlay = setOverlayVisible
  const [annotating, setAnnotating] = useState(true)
  annotate = setAnnotating
  const { deletePin, restorePin } = useAnnotationsMutations('cap1')
  const editor = useAnnotationEditor({
    initialShapes: [],
    onPinRemoved: deletePin.mutate,
    onPinRestored: restorePin.mutate
  })
  editorApi = editor
  useLayerAutosave({
    captureId: 'cap1',
    editor,
    imageWidth: 1000,
    imageHeight: 1000,
    loaded: true
  })
  const zoomPan = useZoomPan({
    imageWidth: 1000,
    imageHeight: 1000,
    containerWidth: 1000,
    containerHeight: 800
  })
  return (
    <AnnotationEditor
      captureId="cap1"
      caseId="case-1"
      ownVisible={ownVisible}
      imageUrl="data:image/png;base64,"
      imageWidth={1000}
      imageHeight={1000}
      containerWidth={1000}
      containerHeight={800}
      editor={editor}
      zoomPan={zoomPan}
      overlayVisible={overlayVisible}
      toggleOverlay={() => setOverlayVisible((on) => !on)}
      nudgeHidden={() => undefined}
      annotating={annotating}
      previewing={previewing}
      onStartAnnotating={() => undefined}
      onStopAnnotating={() => undefined}
      closeMenu={() => false}
      zoomBy={() => undefined}
      fit={() => undefined}
      oneToOne={() => undefined}
      reveal={reveal}
      onReadOnly={onReadOnly}
      endPreview={() => setPreviewing(false)}
      onOpenInNotes={onOpenInNotes}
    />
  )
}

function renderEditor() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
  return render(<Harness />, { wrapper: Wrapper })
}

beforeEach(() => {
  stubMatchMedia(true)
  usePinFocusStore.setState({ selected: null, request: null })
  onReadOnly.mockReset()
  onOpenInNotes.mockReset()
  reveal.mockReset()
  held = { annotations: null, pins: [], deletedPins: [], others: [member()] }
  save = vi.fn(async ({ shapes }: { shapes: AnnotationShape[] }) => layer(shapes, 'own-v1'))
  upsertPin = vi.fn(async ({ id, body }: { id: string; body: string }) => ({
    ...theirPin,
    id,
    body,
    number: 1
  }))
  deletePin = vi.fn(async () => undefined)
  fakeBridge({
    annotations: {
      get: vi.fn(async () => held),
      save,
      upsertPin,
      deletePin,
      restorePin: vi.fn(async () => theirPin)
    }
  })
})

afterEach(() => {
  cleanup()
  localStorage.clear()
  resetLayersStore()
})

const loaded = () => waitFor(() => expect(canvas.members?.length).toBe(1))

describe("the editor beside another member's annotations", () => {
  it('edits nothing of theirs: they reach the canvas as a member, never as its shapes', async () => {
    renderEditor()
    await loaded()
    expect(canvas.shapes).toEqual([])
    expect(canvas.members).toEqual([THEIR_VIEW])
    act(() => editorApi.selectAll())
    expect(editorApi.selectedIds).toEqual([])
    fireEvent.keyDown(window, { key: 'Delete' })
    expect(deletePin).not.toHaveBeenCalled()
  })

  it("saves this installation's shapes alone", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      renderEditor()
      await loaded()
      act(() => editorApi.setShapes([OWN_RECT]))
      act(() => editorApi.updateShape({ ...OWN_RECT, w: 50 }))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(900)
      })
      await waitFor(() => expect(save).toHaveBeenCalled())
      for (const [params] of save.mock.calls) {
        expect(params.shapes.map((s: AnnotationShape) => s.id)).toEqual(['own-rect'])
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('says only they can change one of theirs, when pressed with Select', async () => {
    renderEditor()
    await loaded()
    act(() => canvas.onMemberPress?.(canvas.members![0], THEIR_RECT))
    expect(onReadOnly).toHaveBeenCalledWith('B Member')
    act(() => editorApi.setTool('rect'))
    act(() => canvas.onMemberPress?.(canvas.members![0], THEIR_RECT))
    expect(onReadOnly).toHaveBeenCalledTimes(1)
  })

  it('opens their pin on its note, read-only, with their name', async () => {
    renderEditor()
    await loaded()
    act(() => canvas.onMemberPress?.(canvas.members![0], THEIR_PIN))
    const popover = await screen.findByTestId('pin-popover')
    expect(screen.getByTestId('pin-note-read-only').textContent).toBe('Their finding')
    expect(popover.textContent).toContain('Note by B Member')
    expect(popover.querySelector('textarea')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Delete pin' })).toBeNull()
    expect(screen.queryByTitle('Edit note')).toBeNull()
    expect(canvas.focusedMemberPin).toEqual({ authorInstallationId: 'B', shapeId: 'their-pin' })
    expect(reveal).toHaveBeenCalledWith(600, 600)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByTestId('pin-popover')).toBeNull()
    expect(upsertPin).not.toHaveBeenCalled()
  })

  // #2540: the note of another member's pin is a Note of theirs, unless its Note has not arrived.
  it.each([
    ['note', 'b-pin'],
    ['pin', 'copy:b-pin'],
    ['taken', 'copy:b-pin'],
    ['deleted', null]
  ] as const)(
    'leads from their pin to its row in Notes when its text is a %s',
    async (state, row) => {
      held = { ...held, others: [member({ pins: [{ ...theirPin, noteState: state }] })] }
      renderEditor()
      await loaded()
      act(() => canvas.onMemberPress?.(canvas.members![0], THEIR_PIN))
      await screen.findByTestId('pin-popover')
      const link = screen.queryByRole('button', { name: 'Open in Notes' })
      if (link) fireEvent.click(link)
      expect(onOpenInNotes.mock.calls).toEqual(row === null ? [] : [[row]])
    }
  )

  it('brings their pin into view from the Pins tab, and steps past it with ] and [', async () => {
    held = {
      annotations: layer(
        [{ ...THEIR_PIN, id: 'own-pin', pinId: 'own-p', x: 100, y: 100 }],
        'own-v1'
      ),
      pins: [{ ...theirPin, id: 'own-p', body: 'Mine' }],
      deletedPins: [],
      others: [member()]
    }
    renderEditor()
    await loaded()
    await waitFor(() => expect(canvas.shapes).toHaveLength(1))
    act(() => usePinFocusStore.getState().choose('cap1', 'b-pin'))
    await waitFor(() => expect(reveal).toHaveBeenCalledWith(600, 600))
    expect(screen.getByTestId('pin-note-read-only').textContent).toBe('Their finding')
    await waitFor(() =>
      expect(usePinFocusStore.getState().selected).toEqual({ captureId: 'cap1', pinIds: ['b-pin'] })
    )
    // Their pin 1 and this installation's pin 1 are two stops.
    fireEvent.keyDown(window, { key: ']' })
    expect(reveal).toHaveBeenLastCalledWith(100, 100)
    expect(editorApi.selectedIds).toEqual(['own-pin'])
    fireEvent.keyDown(window, { key: ']' })
    expect(reveal).toHaveBeenLastCalledWith(600, 600)
    expect(editorApi.selectedIds).toEqual([])
  })

  it('previews every member the report prints beside its own', async () => {
    held = { ...held, annotations: layer([OWN_RECT], 'own-v1') }
    renderEditor()
    await loaded()
    await waitFor(() => expect(canvas.shapes).toEqual([OWN_RECT]))
    act(() => setPreview(true))
    expect(canvas.preview).toBe(true)
    expect(canvas.shapes).toEqual([OWN_RECT])
    expect(canvas.members).toEqual([THEIR_VIEW])
  })

  it('warns by their Redactions, one switched off in Layers included', async () => {
    renderEditor()
    await loaded()
    expect(canvas.memberRedactions).toEqual([THEIR_REDACTION])
    act(() => useLayersStore.getState().setHidden('case-1', 'B', true))
    expect(canvas.memberRedactions).toEqual([THEIR_REDACTION])
  })

  it('says in the note of its own pin that their Redaction covers it', async () => {
    held = {
      ...twoPins(),
      annotations: layer([{ ...THEIR_PIN, id: 'own-pin', pinId: 'own-p' }], 'own-v1')
    }
    renderEditor()
    await loaded()
    await waitFor(() => expect(canvas.shapes).toHaveLength(1))
    act(() => canvas.onPinClick?.('own-p'))
    expect(screen.getByTestId('pin-popover').textContent).toContain(PIN_UNDER_REDACTION)
  })

  // The report leaves such an author out (planAnnotations), so the preview must.
  it('draws an author whose rows did not verify, marked, and leaves them out of the preview', async () => {
    held = { ...held, others: [member({ verified: false })] }
    renderEditor()
    await loaded()
    expect(canvas.members?.[0].verified).toBe(false)
    expect(canvas.memberRedactions).toEqual([])
    act(() => canvas.onMemberPress?.(canvas.members![0], THEIR_PIN))
    const popover = await screen.findByTestId('pin-popover')
    expect(popover.textContent).toMatch(/Note by B Member · .* · not verified/)
    // Their Redaction is not in the report, so it hides no pin there.
    expect(popover.textContent).not.toContain(PIN_UNDER_REDACTION)
    act(() => setPreview(true))
    expect(canvas.members?.flatMap((m) => m.shapes)).toEqual([])
  })

  it('previews this Operator’s own from an archive, and warns of a pin their Redaction covers', async () => {
    held = { ...held, others: [member({ verified: false, restored: true })] }
    renderEditor()
    await loaded()
    expect(canvas.memberRedactions).toEqual([THEIR_REDACTION])
    act(() => canvas.onMemberPress?.(canvas.members![0], THEIR_PIN))
    const popover = await screen.findByTestId('pin-popover')
    expect(popover.textContent).toContain(PIN_UNDER_REDACTION)
    act(() => setPreview(true))
    expect(canvas.members?.flatMap((m) => m.shapes)).toEqual(THEIR_VIEW.shapes)
  })

  // `undrawn` is what the export itself would find (planAnnotations).
  it.each([
    [
      'leaves the image out',
      { reason: 'The signature of a Redaction by B Member does not verify.', redaction: true },
      'The report leaves this image out. The signature of a Redaction by B Member does not verify.'
    ],
    [
      'prints it without its annotations',
      { reason: 'It cannot be read.', redaction: false },
      'The export asks before it prints this image without its annotations. It cannot be read.'
    ]
  ])('says in the preview when the report %s', async (_, undrawn, text) => {
    held = { ...held, undrawn }
    renderEditor()
    await loaded()
    expect(screen.queryByRole('status')).toBeNull()
    act(() => setPreview(true))
    expect(screen.getByRole('status').textContent).toBe(text)
  })

  it('says nothing of the kind when the report can draw everything', async () => {
    held = { ...held, undrawn: null }
    renderEditor()
    await loaded()
    act(() => setPreview(true))
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('previews its own copy of their pin once, as theirs', async () => {
    const copy = { ...THEIR_PIN, id: 'copied' }
    held = { ...held, annotations: layer([OWN_RECT, copy], 'own-v1') }
    renderEditor()
    await loaded()
    await waitFor(() => expect(canvas.shapes).toEqual([OWN_RECT, copy]))
    act(() => setPreview(true))
    expect(canvas.shapes).toEqual([OWN_RECT])
    expect(canvas.members).toEqual([THEIR_VIEW])
  })
})

// This installation's pin beside the member's, each with a note.
const OWN_PIN: AnnotationShape = { ...THEIR_PIN, id: 'own-pin', pinId: 'own-p', x: 100, y: 100 }
const twoPins = (): AnnotationsBundle => ({
  annotations: layer([OWN_RECT, OWN_PIN], 'own-v1'),
  pins: [{ ...theirPin, id: 'own-p', body: 'Mine' }],
  deletedPins: [],
  others: [member()]
})

describe("one member's open pin", () => {
  const openTheirs = async () => {
    renderEditor()
    await loaded()
    act(() => canvas.onMemberPress?.(canvas.members![0], THEIR_PIN))
    await screen.findByTestId('pin-popover')
  }
  const marked = () => usePinFocusStore.getState().selected?.pinIds

  it("gives way to this installation's when that is pressed, with one note open at a time", async () => {
    held = twoPins()
    await openTheirs()
    act(() => canvas.onPinClick?.('own-p'))
    expect(screen.getAllByTestId('pin-popover')).toHaveLength(1)
    expect(screen.getByTestId('pin-popover').textContent).toContain('Mine')
    expect(canvas.focusedMemberPin).toBeNull()
  })

  it('gives way to the note of a pin dropped beside it', async () => {
    await openTheirs()
    fireEvent.click(screen.getByText('drop pin'))
    await waitFor(() => expect(canvas.shapes).toHaveLength(1))
    expect(canvas.focusedMemberPin).toBeNull()
    expect(screen.getAllByTestId('pin-popover')).toHaveLength(1)
    expect(screen.queryByTestId('pin-note-read-only')).toBeNull()
  })

  it('leaves no ring, row or note when the annotations are hidden, nor when they show again', async () => {
    await openTheirs()
    expect(marked()).toEqual(['b-pin'])
    for (const shown of [false, true]) {
      act(() => showOverlay(shown))
      expect(canvas.focusedMemberPin).toBeNull()
      expect(screen.queryByTestId('pin-popover')).toBeNull()
      expect(marked()).toEqual([])
    }
  })

  it('leaves no ring when annotating ends', async () => {
    await openTheirs()
    act(() => annotate(false))
    expect(canvas.focusedMemberPin).toBeNull()
    expect(marked()).toEqual([])
  })
})

describe('a row of the Pins tab', () => {
  const choose = async (pinId: string) => {
    act(() => usePinFocusStore.getState().choose('cap1', pinId))
    await waitFor(() => expect(usePinFocusStore.getState().request).toBeNull())
  }

  it('shows in the preview only a pin the report prints', async () => {
    held = { ...twoPins(), others: [member({ verified: false })] }
    renderEditor()
    await loaded()
    await waitFor(() => expect(canvas.shapes).toHaveLength(2))
    act(() => setPreview(true))
    await choose('b-pin')
    expect(reveal).not.toHaveBeenCalled()
    await choose('own-p')
    expect(reveal).toHaveBeenLastCalledWith(100, 100)
  })

  it('shows in the preview a printed pin of a member switched off in Layers', async () => {
    renderEditor()
    await loaded()
    act(() => useLayersStore.getState().setHidden('case-1', 'B', true))
    act(() => setPreview(true))
    await choose('b-pin')
    expect(reveal).toHaveBeenLastCalledWith(600, 600)
    expect(usePinFocusStore.getState().selected?.pinIds).toEqual(['b-pin'])
  })

  // #2540, #2548: a pin opened from Notes or the pin note search has to be seen, whatever hides it.
  describe('asked for from another screen', () => {
    const openPin = async (pinId: string) => {
      act(() => usePinFocusStore.getState().choose('cap1', pinId, true))
      await waitFor(() => expect(usePinFocusStore.getState().request).toBeNull())
    }

    it("switches a member back on in Layers, with their pin's note open, read-only", async () => {
      renderEditor()
      await loaded()
      act(() => useLayersStore.getState().setHidden('case-1', 'B', true))
      await choose('b-pin')
      expect(reveal).not.toHaveBeenCalled()
      await openPin('b-pin')
      expect(reveal).toHaveBeenLastCalledWith(600, 600)
      expect(useLayersStore.getState().hidden).toEqual({})
      expect(screen.getByTestId('pin-note-read-only').textContent).toBe('Their finding')
      expect(canvas.focusedMemberPin).toEqual({ authorInstallationId: 'B', shapeId: 'their-pin' })
    })

    it("switches this Operator's own annotations back on", async () => {
      held = twoPins()
      renderEditor()
      await loaded()
      await waitFor(() => expect(canvas.shapes).toHaveLength(2))
      act(() => useLayersStore.getState().setHidden('case-1', 'own', true))
      act(() => showOwn(false))
      await choose('own-p')
      expect(reveal).not.toHaveBeenCalled()
      await openPin('own-p')
      expect(reveal).toHaveBeenLastCalledWith(100, 100)
      expect(useLayersStore.getState().hidden).toEqual({})
    })

    it('shows hidden annotations again for a member’s pin', async () => {
      renderEditor()
      await loaded()
      act(() => showOverlay(false))
      await openPin('b-pin')
      expect(canvas.focusedMemberPin).toEqual({ authorInstallationId: 'B', shapeId: 'their-pin' })
    })

    it('stays in the report preview for a member’s pin, which the report prints', async () => {
      held = twoPins()
      renderEditor()
      await loaded()
      await waitFor(() => expect(canvas.shapes).toHaveLength(2))
      act(() => setPreview(true))
      await openPin('b-pin')
      expect(canvas.preview).toBe(true)
      expect(reveal).toHaveBeenLastCalledWith(600, 600)
    })

    it('leaves the report preview for a pin the report does not print', async () => {
      held = { ...twoPins(), others: [member({ verified: false })] }
      renderEditor()
      await loaded()
      await waitFor(() => expect(canvas.shapes).toHaveLength(2))
      act(() => setPreview(true))
      await openPin('b-pin')
      expect(canvas.preview).toBe(false)
      expect(reveal).toHaveBeenLastCalledWith(600, 600)
      expect(canvas.focusedMemberPin).toEqual({ authorInstallationId: 'B', shapeId: 'their-pin' })
    })
  })

  // A release before #2546 saved a copy of the member's shapes in this installation's layer.
  it("opens the member's own pin, not a copy of it in this installation's layer", async () => {
    held = {
      ...held,
      annotations: layer([{ ...THEIR_PIN, id: 'copied', x: 50, y: 50 }], 'own-v1')
    }
    renderEditor()
    await loaded()
    await waitFor(() => expect(canvas.shapes).toHaveLength(1))
    await choose('b-pin')
    expect(reveal).toHaveBeenLastCalledWith(600, 600)
    expect(editorApi.selectedIds).toEqual([])
    expect(screen.getByTestId('pin-note-read-only').textContent).toBe('Their finding')
  })
})

describe('the Pins and Layers tabs beside the editor, while annotating', () => {
  const rows: LayerRow[] = [
    {
      key: 'B',
      kind: 'member',
      name: 'B Member',
      code: 'BM',
      hue: 1,
      line: '',
      switchable: true,
      hidden: false
    }
  ]

  it('keep their own keys: an arrow moves no annotation, and Space picks no tool', async () => {
    held = twoPins()
    renderEditor()
    render(
      <PinsTab
        captureId="cap1"
        pins={[]}
        deletedPins={[]}
        layers={{ rows, onSwitch: () => undefined }}
      />
    )
    await loaded()
    await waitFor(() => expect(canvas.shapes).toHaveLength(2))
    act(() => editorApi.select('own-rect'))
    const pinsTab = screen.getByRole('tab', { name: /Pins/ })
    pinsTab.focus()
    // Handled by the tab, so the viewer pages to no other Capture.
    expect(fireEvent.keyDown(pinsTab, { key: 'ArrowRight' })).toBe(false)
    expect(useLayersStore.getState().tab).toBe('layers')
    expect(canvas.shapes[0]).toEqual(OWN_RECT)
    const toggle = screen.getByRole('switch')
    // Not cancelled, so the browser presses the switch.
    expect(fireEvent.keyDown(toggle, { key: ' ' })).toBe(true)
    expect(editorApi.tool).toBe('select')
    // Any other key is still the editor's.
    fireEvent.keyDown(toggle, { key: 'ArrowRight' })
    expect(canvas.shapes[0]).toEqual({ ...OWN_RECT, x: 11 })
  })
})

// #2547: a member switched off in Layers leaves this Operator's view, and only it.
describe('a member switched off in Layers', () => {
  const hideB = (hidden: boolean) =>
    act(() => useLayersStore.getState().setHidden('case-1', 'B', hidden))

  it('fades out, and nothing of theirs can be pressed, opened or stepped to', async () => {
    held = {
      annotations: layer(
        [{ ...THEIR_PIN, id: 'own-pin', pinId: 'own-p', x: 100, y: 100 }],
        'own-v1'
      ),
      pins: [{ ...theirPin, id: 'own-p', body: 'Mine' }],
      deletedPins: [],
      others: [member()]
    }
    renderEditor()
    await loaded()
    await waitFor(() => expect(canvas.shapes).toHaveLength(1))
    expect(canvas.memberFade).toMatchObject({ B: 1 })
    hideB(true)
    // Motion is reduced here, so the switch takes effect at once.
    expect(canvas.memberFade).toMatchObject({ B: 0 })
    act(() => canvas.onMemberPress?.(canvas.members![0], THEIR_RECT))
    act(() => canvas.onMemberPress?.(canvas.members![0], THEIR_PIN))
    expect(onReadOnly).not.toHaveBeenCalled()
    expect(screen.queryByTestId('pin-popover')).toBeNull()
    act(() => usePinFocusStore.getState().choose('cap1', 'b-pin'))
    await waitFor(() => expect(usePinFocusStore.getState().request).toBeNull())
    expect(reveal).not.toHaveBeenCalled()
    fireEvent.keyDown(window, { key: ']' })
    fireEvent.keyDown(window, { key: ']' })
    expect(reveal.mock.calls).toEqual([
      [100, 100],
      [100, 100]
    ])
    hideB(false)
    expect(canvas.memberFade).toMatchObject({ B: 1 })
  })

  it('closes their open note when switched off', async () => {
    renderEditor()
    await loaded()
    act(() => canvas.onMemberPress?.(canvas.members![0], THEIR_PIN))
    await screen.findByTestId('pin-popover')
    hideB(true)
    expect(screen.queryByTestId('pin-popover')).toBeNull()
    expect(canvas.focusedMemberPin).toBeNull()
    hideB(false)
    expect(screen.queryByTestId('pin-popover')).toBeNull()
  })

  it('still shows in Preview report, since the report prints them', async () => {
    renderEditor()
    await loaded()
    hideB(true)
    act(() => setPreview(true))
    expect(canvas.members).toEqual([THEIR_VIEW])
  })

  it('fades over 250 ms when motion is not reduced', async () => {
    stubMatchMedia(false)
    renderEditor()
    await loaded()
    const started = performance.now()
    hideB(true)
    expect(canvas.memberFade).toMatchObject({ B: 1 })
    await waitFor(() => expect(canvas.memberFade?.B).toBeLessThan(1))
    await waitFor(() => expect(canvas.memberFade).toMatchObject({ B: 0 }))
    expect(performance.now() - started).toBeGreaterThanOrEqual(200)
  })

  it('stays switched off in another Case only when switched off there', async () => {
    act(() => useLayersStore.getState().setHidden('case-2', 'B', true))
    renderEditor()
    await loaded()
    expect(canvas.memberFade).toMatchObject({ B: 1 })
  })

  // The design's first Layers row has a switch too, for the Operator's own annotations.
  it("switches this Operator's own off, and nothing of theirs can be changed or stepped to", async () => {
    const ownPin: AnnotationShape = { ...THEIR_PIN, id: 'own-pin', pinId: 'own-p', x: 100, y: 100 }
    held = {
      annotations: layer([OWN_RECT, ownPin], 'own-v1'),
      pins: [{ ...theirPin, id: 'own-p', body: 'Mine' }],
      deletedPins: [],
      others: [member()]
    }
    renderEditor()
    await loaded()
    await waitFor(() => expect(canvas.shapes).toHaveLength(2))
    act(() => {
      showOwn(false)
      useLayersStore.getState().setHidden('case-1', 'own', true)
    })
    expect(canvas.shapes).toEqual([])
    expect(canvas.memberFade).toMatchObject({ B: 1 })
    fireEvent.keyDown(window, { key: 'a', ctrlKey: true })
    expect(editorApi.selectedIds).toEqual([])
    fireEvent.keyDown(window, { key: 'r' })
    expect(editorApi.tool).toBe('select')
    act(() => usePinFocusStore.getState().choose('cap1', 'own-p'))
    await waitFor(() => expect(usePinFocusStore.getState().request).toBeNull())
    expect(reveal).not.toHaveBeenCalled()
    fireEvent.keyDown(window, { key: ']' })
    expect(reveal).toHaveBeenLastCalledWith(600, 600)
    // The report ignores Layers, and so does the preview of it.
    act(() => setPreview(true))
    expect(canvas.shapes).toEqual([OWN_RECT, ownPin])
    expect(canvas.ownFade).toBe(1)
    expect(save).not.toHaveBeenCalled()
  })
})
