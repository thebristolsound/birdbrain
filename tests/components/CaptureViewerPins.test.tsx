// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Profiler, type ReactNode } from 'react'
import type { AnnotationPin, AnnotationShape, Capture } from '@shared/types'
import type { SaveAnnotationsParams, UpsertAnnotationPinParams } from '@shared/ipc'
import { noteDocToText } from '@shared/noteDoc'

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
  useParams: () => ({ caseId: 'case1' })
}))

// Konva draws to a canvas jsdom does not have. The stub has one control per
// gesture; the viewer, its toolbar, the editor and its history are the real ones.
vi.mock('@renderer/components/captures/annotation/AnnotationCanvas', () => ({
  AnnotationCanvas: (props: {
    shapes: AnnotationShape[]
    onSelect: (ids: string[]) => void
    onPinDrop: (x: number, y: number) => void
    onPinClick: (pinId: string) => void
    onMove: (dx: number, dy: number) => void
    onDraftBegin: (shape: AnnotationShape) => void
    onDraftCommit: () => void
  }) => (
    <div>
      <button onClick={() => props.onPinDrop(400, 100)}>drop pin</button>
      <button
        onClick={() => {
          props.onDraftBegin({ kind: 'redact', id: 'box', x: 1, y: 2, w: 30, h: 40, mode: 'solid' })
          props.onDraftCommit()
        }}
      >
        draw box
      </button>
      <button
        onClick={() => {
          props.onDraftBegin({ kind: 'redact', id: 'box2', x: 5, y: 6, w: 7, h: 8, mode: 'solid' })
          props.onDraftCommit()
        }}
      >
        draw another box
      </button>
      {props.shapes.map((s) =>
        s.kind === 'pin' ? (
          <div key={s.id}>
            <button
              data-testid="canvas-pin"
              data-pin-id={s.pinId}
              onClick={() => {
                props.onSelect([s.id])
                props.onPinClick(s.pinId)
              }}
            >
              {`pin ${s.number} at ${s.x}`}
            </button>
            <button
              onClick={() => {
                props.onSelect([s.id])
                props.onMove(20, 0)
              }}
            >
              {`drag pin ${s.number}`}
            </button>
          </div>
        ) : (
          <button key={s.id} data-testid="canvas-box" onClick={() => props.onSelect([s.id])}>
            {s.id}
          </button>
        )
      )}
    </div>
  )
}))

import { CaptureViewer } from '@renderer/components/captures/CaptureViewer'
import { useAppStore } from '@renderer/stores/appStore'
import { fakeBridge } from '../renderer/fakeBridge'
import { stubMatchMedia } from './matchMediaStub'
import { stubResizeObserver } from './resizeObserverStub'

const capture: Capture = {
  id: 'cap1',
  caseId: 'case1',
  url: 'https://example.com/evidence',
  title: 'Example evidence page',
  hash: 'h',
  timestamp: '2026-08-01T12:00:00.000Z',
  createdAt: '2026-08-01T12:00:01.000Z',
  format: 'mhtml',
  method: 'extension'
}

// The database the bridge would reach: the saved layer and the pin records.
let shapes: AnnotationShape[]
let pins: AnnotationPin[]
let saves: number
// The save count the last read of the layer returned.
let readAt: number
let deletePin: ReturnType<typeof vi.fn>
let restorePin: ReturnType<typeof vi.fn>
// The records of deleted pins, kept as the store keeps them (#2538), so a number is never reused.
let retired: AnnotationPin[]
let upsertPin: ReturnType<typeof vi.fn>
let save: ReturnType<typeof vi.fn>
// Runs each time React has drawn a change in the viewer, before its passive effects.
let onDrawn: () => void

function record(id: string, number: number, body: string): AnnotationPin {
  const at = '2026-08-01T12:00:00.000Z'
  return { id, captureId: 'cap1', number, body, createdAt: at, updatedAt: at }
}

// A note written in the pin's editor arrives as a document; main stores its text (#2540).
function storePin({ id, body: plain, bodyDoc }: UpsertAnnotationPinParams): AnnotationPin {
  const body = bodyDoc ? noteDocToText(JSON.parse(bodyDoc)) : plain
  const held = pins.find((p) => p.id === id)
  const next = held
    ? { ...held, body }
    : record(id!, Math.max(0, ...[...pins, ...retired].map((p) => p.number)) + 1, body)
  pins = [...pins.filter((p) => p.id !== id), next]
  return next
}

function bundle() {
  return {
    annotations:
      saves === 0
        ? null
        : {
            captureId: 'cap1',
            schemaVersion: 1,
            // A copy, as the bridge returns: a reloaded shape is never the same object.
            shapes: structuredClone(shapes),
            imageWidth: 1000,
            imageHeight: 1000,
            updatedAt: `save-${saves}`,
            updatedBy: null
          },
    pins: [...pins]
  }
}

function storeLayer(params: SaveAnnotationsParams) {
  shapes = structuredClone(params.shapes)
  saves += 1
  return bundle().annotations
}

// One pin already on the Capture, with its record, before the viewer opens.
function seedPin() {
  pins = [record('held', 1, 'Held note')]
  shapes = [{ kind: 'pin', id: 'shape-held', pinId: 'held', number: 1, x: 50, y: 50 }]
  saves = 1
}

// Holds the next save until the returned function is called, which stores the layer.
function holdNextSave() {
  let finish = () => {}
  save.mockImplementationOnce(
    (params: SaveAnnotationsParams) =>
      new Promise((resolve) => {
        finish = () => resolve(storeLayer(params))
      })
  )
  return () => finish()
}

// Stores the next save's layer at once, as the database does, and holds its answer until the
// returned function is called.
function holdNextAnswer() {
  let answer = () => {}
  save.mockImplementationOnce((params: SaveAnnotationsParams) => {
    const stored = storeLayer(params)
    return new Promise((resolve) => {
      answer = () => resolve(stored)
    })
  })
  return () => answer()
}

// Holds the next save until the returned function is called, which refuses it and stores nothing.
function holdNextFailure() {
  let fail = () => {}
  save.mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        fail = () => reject(new Error('database is locked'))
      })
  )
  return () => fail()
}

// Holds every read from here on. Each has already read what was stored when it
// was asked for, and answers with that when the returned function is called.
function holdReads() {
  const answers: Array<() => void> = []
  getAnnotations.mockImplementation(() => {
    const read = bundle()
    return new Promise((resolve) => {
      answers.push(() => resolve(read))
    })
  })
  return {
    waiting: () => answers.length,
    answerAll: () => answers.splice(0).forEach((answer) => answer())
  }
}

async function readBundle() {
  readAt = saves
  return bundle()
}

const getAnnotations = vi.fn(readBundle)
// The Case's Captures, in list order.
let captureList: Capture[]

beforeEach(() => {
  stubMatchMedia(false)
  stubResizeObserver()
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1000)
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(800)
  vi.stubGlobal(
    'Image',
    class {
      onload: (() => void) | null = null
      naturalWidth = 1000
      naturalHeight = 1000
      set src(_: string) {
        queueMicrotask(() => this.onload?.())
      }
    }
  )
  shapes = []
  pins = []
  retired = []
  saves = 0
  readAt = -1
  onDrawn = () => {}
  captureList = [capture]
  getAnnotations.mockReset().mockImplementation(readBundle)
  upsertPin = vi.fn(async (params: UpsertAnnotationPinParams) => storePin(params))
  deletePin = vi.fn(async (id: string) => {
    retired = [...retired, ...pins.filter((p) => p.id === id)]
    pins = pins.filter((p) => p.id !== id)
  })
  restorePin = vi.fn(async (id: string) => {
    const held = retired.find((p) => p.id === id) ?? pins.find((p) => p.id === id)
    if (!held) throw new Error(`Pin ${id} is not held, so it cannot be restored`)
    retired = retired.filter((p) => p.id !== id)
    pins = [...pins.filter((p) => p.id !== id), held]
    return held
  })
  save = vi.fn(async (params: SaveAnnotationsParams) => storeLayer(params))
  fakeBridge({
    captures: { list: vi.fn(async () => captureList), getContent: vi.fn(async () => 'AAAA') },
    cases: { get: vi.fn(async () => ({ id: 'case1', name: 'Ferry Line' })) },
    notes: { list: vi.fn(async () => []) },
    selectors: { list: vi.fn(async () => []), matchCounts: vi.fn(async () => ({})) },
    tags: { list: vi.fn(async () => []), usageCounts: vi.fn(async () => ({})) },
    annotations: {
      get: getAnnotations,
      save,
      upsertPin,
      deletePin,
      restorePin
    }
  })
  useAppStore.getState().setSelectedCaptureId(capture.id)
  useAppStore.getState().setActiveViewerTab('screenshot')
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  useAppStore.getState().setSelectedCaptureId(null)
})

const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement

// Opens the viewer, starts annotating, which is what shows Undo, Redo and the
// delete button, and picks the Pin tool.
async function openViewer({ staleTime = 0 } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime } } })
  const view = render(<CaptureViewer />, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <Profiler id="viewer" onRender={() => onDrawn()}>
          {children}
        </Profiler>
      </QueryClientProvider>
    )
  })
  await screen.findByText('drop pin')
  fireEvent.click(button('Annotate'))
  fireEvent.click(button('Pin'))
  if (pins.length > 0) await screen.findByText(/^pin 1 at/)
  return view
}

const boxes = () => screen.queryAllByTestId('canvas-box').map((el) => el.textContent)
const markers = () => screen.queryAllByTestId('canvas-pin').map((el) => el.textContent)
const markerPinIds = () => screen.queryAllByTestId('canvas-pin').map((el) => el.dataset.pinId)

// Every marker on the canvas has a record, and every record a marker.
async function expectPaired() {
  await waitFor(() => expect(pins.map((p) => p.id).sort()).toEqual(markerPinIds().sort()))
}

// The pin's note is the Notes editor; text goes in as a transaction, as a keystroke does.
type EditorElement = HTMLElement & {
  editor: { commands: { insertContent(text: string): void }; getText(): string }
}
const noteEditor = async () =>
  ((await screen.findByTestId('pin-note-input')) as EditorElement).editor
async function typeNote(text: string) {
  const editor = await noteEditor()
  await act(async () => {
    editor.commands.insertContent(text)
  })
}

async function dropPin(note?: string) {
  const before = markers().length
  fireEvent.click(screen.getByText('drop pin'))
  await waitFor(() => expect(markers()).toHaveLength(before + 1))
  if (note === undefined) return
  await typeNote(note)
  fireEvent.click(button('Add pin'))
  await waitFor(() => expect(pins.at(-1)?.body).toBe(note))
}

// Lets a queued mutation reach the bridge and its reply reach the canvas, so an
// assertion that nothing happened can fail.
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)))

const ROUTES = [
  {
    route: 'the keyboard',
    undo: () => fireEvent.keyDown(window, { key: 'z', ctrlKey: true }),
    redo: () => fireEvent.keyDown(window, { key: 'z', ctrlKey: true, shiftKey: true })
  },
  {
    route: 'the toolbar',
    undo: () => fireEvent.click(button('Undo')),
    redo: () => fireEvent.click(button('Redo'))
  }
]

describe.each(ROUTES)('undoing a dropped pin with $route', ({ undo, redo }) => {
  it('removes the marker and its record, and redo brings both back', async () => {
    await openViewer()
    await dropPin('Form posts off-domain')

    undo()
    expect(markers()).toEqual([])
    await waitFor(() => expect(pins).toEqual([]))
    expect(deletePin).toHaveBeenCalledTimes(1)

    expect(button('Redo').disabled).toBe(false)
    redo()
    expect(markers()).toEqual(['pin 1 at 400'])
    await waitFor(() => expect(pins.map((p) => p.body)).toEqual(['Form posts off-domain']))
    expect(restorePin).toHaveBeenCalledTimes(1)
  })

  it('closes the note box with the pin, before and after the note is added', async () => {
    await openViewer()
    await dropPin()
    expect(screen.getByTestId('pin-popover')).toBeDefined()
    undo()
    expect(screen.queryByTestId('pin-popover')).toBeNull()
    await waitFor(() => expect(pins).toEqual([]))

    // The undone pin's number is retired, so the next pin takes 2.
    await dropPin('Second try')
    fireEvent.click(screen.getByText(/^pin 2 at/))
    expect(screen.getByTestId('pin-popover').textContent).toContain('Second try')
    undo()
    expect(screen.queryByTestId('pin-popover')).toBeNull()
    expect(button('Delete selected shape').disabled).toBe(true)
    await waitFor(() => expect(pins).toEqual([]))
  })

  it('brings the pin back on redo, then a later shape', async () => {
    await openViewer()
    await dropPin('Note')
    fireEvent.click(screen.getByText('draw box'))

    undo()
    expect(markers()).toHaveLength(1)
    expect(pins).toHaveLength(1)
    undo()
    expect(markers()).toEqual([])
    await waitFor(() => expect(pins).toEqual([]))

    redo()
    expect(markers()).toEqual(['pin 1 at 400'])
    expect(screen.queryByTestId('canvas-box')).toBeNull()
    await waitFor(() => expect(pins.map((p) => p.body)).toEqual(['Note']))
    redo()
    expect(screen.getByTestId('canvas-box')).toBeDefined()
    expect(button('Redo').disabled).toBe(true)
  })

  it('puts a moved pin back first, and removes it on the next press', async () => {
    await openViewer()
    await dropPin('Note')
    fireEvent.click(screen.getByText('drag pin 1'))
    expect(markers()).toEqual(['pin 1 at 420'])

    undo()
    expect(markers()).toEqual(['pin 1 at 400'])
    redo()
    expect(markers()).toEqual(['pin 1 at 420'])
    undo()
    expect(markers()).toEqual(['pin 1 at 400'])
    await settle()
    expect(deletePin).not.toHaveBeenCalled()
    expect(pins).toHaveLength(1)

    undo()
    expect(markers()).toEqual([])
    await waitFor(() => expect(pins).toEqual([]))
    redo()
    expect(markers()).toEqual(['pin 1 at 400'])
    await waitFor(() => expect(pins).toHaveLength(1))
  })

  it('offers no redo of an undone shape once a pin is dropped after it', async () => {
    await openViewer()
    fireEvent.click(screen.getByText('draw box'))
    undo()
    expect(button('Redo').disabled).toBe(false)
    await dropPin('Note')

    expect(button('Redo').disabled).toBe(true)
    redo()
    expect(markers()).toEqual(['pin 1 at 400'])
    await settle()
    expect(pins.map((p) => p.body)).toEqual(['Note'])
  })

  it('takes one of two pins and keeps the other', async () => {
    await openViewer()
    await dropPin('First')
    await dropPin('Second')

    undo()
    expect(markers()).toEqual(['pin 1 at 400'])
    await waitFor(() => expect(pins.map((p) => p.body)).toEqual(['First']))
    redo()
    expect(markers()).toHaveLength(2)
    await waitFor(() => expect(pins.map((p) => p.body)).toEqual(['First', 'Second']))
  })

  it('does the same after the autosave, and saves the canvas without the pin', async () => {
    seedPin()
    await openViewer()
    await dropPin('Note')
    // The saved layer is read back into the editor before the undo.
    await waitFor(() => expect(readAt).toBe(2), { timeout: 3000 })
    await act(async () => {})

    undo()
    expect(markers()).toEqual(['pin 1 at 50'])
    await waitFor(() => expect(pins.map((p) => p.id)).toEqual(['held']))
    expect(button('Redo').disabled).toBe(false)

    await waitFor(() => expect(saves).toBe(3), { timeout: 3000 })
    expect(shapes.map((s) => s.id)).toEqual(['shape-held'])
  })

  it('holds when the pin is undone while the autosave is being written', async () => {
    await openViewer()
    await dropPin('Note')
    const finish = holdNextSave()
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1), { timeout: 3000 })

    undo()
    await waitFor(() => expect(pins).toEqual([]))
    finish()
    await waitFor(() => expect(saves).toBe(2), { timeout: 3000 })
    expect(shapes).toEqual([])
    expect(markers()).toEqual([])
  })

  it('is saved when the Operator leaves the Capture before the autosave', async () => {
    const view = await openViewer()
    await dropPin('Note')
    undo()
    view.unmount()

    await waitFor(() => expect(saves).toBe(1))
    expect(shapes).toEqual([])
    expect(pins).toEqual([])
  })

  it('keeps marker and record together when the pin is still being stored', async () => {
    await openViewer()
    await dropPin('First')

    let finish = () => {}
    upsertPin.mockImplementationOnce(
      (params: UpsertAnnotationPinParams) =>
        new Promise((resolve) => {
          finish = () => resolve(storePin(params))
        })
    )
    fireEvent.click(screen.getByText('drop pin'))
    await waitFor(() => expect(upsertPin).toHaveBeenCalledTimes(3))
    undo()
    expect(markers()).toEqual([])
    await waitFor(() => expect(pins).toEqual([]))

    finish()
    await waitFor(() => expect(markers()).toHaveLength(1))
    await expectPaired()
    undo()
    expect(markers()).toEqual([])
    await expectPaired()
  })
})

describe('a pin dropped before the saved canvas has loaded', () => {
  it('leaves the loaded pins and their records alone when it is undone', async () => {
    seedPin()
    let load = () => {}
    getAnnotations.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          load = () => resolve(bundle())
        })
    )
    let finish = () => {}
    upsertPin.mockImplementationOnce(
      (params: UpsertAnnotationPinParams) =>
        new Promise((resolve) => {
          finish = () => resolve(storePin(params))
        })
    )
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <CaptureViewer />
      </QueryClientProvider>
    )
    await screen.findByText('drop pin')
    // The history keys work only while annotating.
    fireEvent.click(button('Annotate'))
    fireEvent.click(screen.getByText('drop pin'))
    await waitFor(() => expect(upsertPin).toHaveBeenCalledTimes(1))
    load()
    await screen.findByText('pin 1 at 50')
    finish()
    await screen.findByText('pin 2 at 400')

    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    expect(markers()).toEqual(['pin 1 at 50'])
    await waitFor(() => expect(pins.map((p) => p.id)).toEqual(['held']))
    expect(deletePin).toHaveBeenCalledTimes(1)
  })
})

describe('the autosave', () => {
  it('writes one change once, and then leaves the canvas alone', async () => {
    await openViewer()
    fireEvent.click(screen.getByText('draw box'))
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1), { timeout: 3000 })

    // Longer than the 800 ms an unsaved canvas waits for its next save.
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 1200)))
    expect(save).toHaveBeenCalledTimes(1)
  })

  it('keeps a change made just before the Operator moves to the next Capture', async () => {
    captureList = [capture, { ...capture, id: 'cap2', title: 'Second page' }]
    await openViewer()
    fireEvent.click(screen.getByText('draw box'))
    act(() => useAppStore.getState().selectCapture('cap2'))

    // Saved on the way out, well inside the 800 ms the autosave would have waited.
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1), { timeout: 300 })
    expect(save.mock.calls[0][0]).toMatchObject({ captureId: 'cap1', shapes: [{ id: 'box' }] })
    // The next Capture opens with the editor still up.
    expect(await screen.findByRole('button', { name: /^Done/ })).toBeDefined()
  })

  it('keeps that change when the Operator comes back and draws before it is answered', async () => {
    captureList = [capture, { ...capture, id: 'cap2', title: 'Second page' }]
    shapes = [{ kind: 'redact', id: 'saved', x: 1, y: 1, w: 1, h: 1, mode: 'solid' }]
    saves = 1
    await openViewer()
    await screen.findByText('saved')
    const answer = holdNextAnswer()
    fireEvent.click(screen.getByText('draw box'))
    act(() => useAppStore.getState().selectCapture('cap2'))
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1), { timeout: 300 })

    act(() => useAppStore.getState().selectCapture('cap1'))
    fireEvent.click(await screen.findByText('draw another box'))
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2), { timeout: 3000 })
    const ids = (call: number) =>
      (save.mock.calls[call][0] as SaveAnnotationsParams).shapes.map((s) => s.id)
    expect(ids(1)).toEqual(['saved', 'box', 'box2'])

    answer()
    await settle()
    expect(shapes.map((s) => s.id)).toEqual(['saved', 'box', 'box2'])
  })
})

describe('a save that fails after the Operator has moved to the next Capture', () => {
  // The app's own: a Capture returned to within it is drawn from the cache, with no read.
  const staleTime = 30_000
  const LAYERS = [
    { layer: 'a stored layer', stored: ['saved'] },
    { layer: 'no stored layer', stored: [] }
  ]

  // Draws a Redaction on the first Capture and leaves, which sends the save that will fail.
  async function drawAndLeave(stored: string[]) {
    captureList = [capture, { ...capture, id: 'cap2', title: 'Second page' }]
    shapes = stored.map((id) => ({ kind: 'redact', id, x: 1, y: 1, w: 1, h: 1, mode: 'solid' }))
    saves = stored.length
    await openViewer({ staleTime })
    await waitFor(() => expect(boxes()).toEqual(stored))
    const fail = holdNextFailure()
    fireEvent.click(screen.getByText('draw box'))
    act(() => useAppStore.getState().selectCapture('cap2'))
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1), { timeout: 300 })
    return fail
  }

  const comeBack = async () => {
    act(() => useAppStore.getState().selectCapture('cap1'))
    await screen.findByText('draw box')
  }

  it.each(LAYERS)('shows what is stored to an editor reopened before it, $layer', async (c) => {
    const fail = await drawAndLeave(c.stored)
    await comeBack()
    // Still being saved, so still on the canvas.
    await waitFor(() => expect(boxes()).toEqual([...c.stored, 'box']))
    fail()
    await waitFor(() => expect(boxes()).toEqual(c.stored))
    expect(shapes.map((s) => s.id)).toEqual(c.stored)
  })

  it.each(LAYERS)('shows what is stored to an editor reopened after it, $layer', async (c) => {
    const fail = await drawAndLeave(c.stored)
    fail()
    await settle()
    await comeBack()
    await waitFor(() => expect(boxes()).toEqual(c.stored))
    await settle()
    expect(boxes()).toEqual(c.stored)
    expect(shapes.map((s) => s.id)).toEqual(c.stored)
  })

  it.each(['before', 'after'])(
    'does so when the layer cannot be read again either, reopened %s it',
    async (order) => {
      const fail = await drawAndLeave(['saved'])
      getAnnotations.mockRejectedValue(new Error('database is locked'))
      if (order === 'before') await comeBack()
      fail()
      await settle()
      if (order === 'after') await comeBack()
      await settle()
      expect(boxes()).toEqual(['saved'])
    }
  )

  // The autosave sends once, and leaving sends once more while the first is unanswered.
  it.each(LAYERS.flatMap((c) => ['before', 'after'].map((order) => ({ ...c, order }))))(
    'shows what is stored when every one of several saves fails, reopened $order, $layer',
    async ({ stored, order }) => {
      const fails: Array<() => void> = []
      save.mockImplementation(
        () =>
          new Promise((_, reject) => {
            fails.push(() => reject(new Error('database is locked')))
          })
      )
      captureList = [capture, { ...capture, id: 'cap2', title: 'Second page' }]
      shapes = stored.map((id) => ({ kind: 'redact', id, x: 1, y: 1, w: 1, h: 1, mode: 'solid' }))
      saves = stored.length
      await openViewer({ staleTime })
      await waitFor(() => expect(boxes()).toEqual(stored))
      fireEvent.click(screen.getByText('draw box'))
      await waitFor(() => expect(fails.length).toBeGreaterThanOrEqual(1), { timeout: 4000 })
      const sentByAutosave = fails.length
      act(() => useAppStore.getState().selectCapture('cap2'))
      await waitFor(() => expect(fails.length).toBeGreaterThan(sentByAutosave))
      getAnnotations.mockRejectedValue(new Error('database is locked'))

      if (order === 'before') {
        await comeBack()
        await waitFor(() => expect(boxes()).toEqual([...stored, 'box']))
      }
      const sent = fails.length
      for (const fail of fails) {
        fail()
        await settle()
      }
      if (order === 'after') await comeBack()
      await settle()
      expect(boxes()).toEqual(stored)
      expect(shapes.map((s) => s.id)).toEqual(stored)
      // The canvas is clean, so it sends nothing that would hide a wrong layer here.
      await act(() => new Promise<void>((resolve) => setTimeout(resolve, 1000)))
      expect(save).toHaveBeenCalledTimes(sent)
    }
  )

  it('keeps a newer pending layer when the older save is answered, then falls back to it', async () => {
    captureList = [capture, { ...capture, id: 'cap2', title: 'Second page' }]
    shapes = [{ kind: 'redact', id: 'saved', x: 1, y: 1, w: 1, h: 1, mode: 'solid' }]
    saves = 1
    await openViewer({ staleTime })
    await waitFor(() => expect(boxes()).toEqual(['saved']))
    const leave = () => act(() => useAppStore.getState().selectCapture('cap2'))
    const finishOlder = holdNextSave()
    fireEvent.click(screen.getByText('draw box'))
    leave()
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1), { timeout: 300 })
    await comeBack()
    await waitFor(() => expect(boxes()).toEqual(['saved', 'box']))
    const failNewer = holdNextFailure()
    fireEvent.click(screen.getByText('draw another box'))
    leave()
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2), { timeout: 300 })

    finishOlder()
    await settle()
    await comeBack()
    await settle()
    expect(boxes()).toEqual(['saved', 'box', 'box2'])

    getAnnotations.mockRejectedValue(new Error('database is locked'))
    failNewer()
    await settle()
    expect(boxes()).toEqual(['saved', 'box'])
    expect(shapes.map((s) => s.id)).toEqual(['saved', 'box'])
  })

  it('sends its shape again with one drawn on the reopened canvas before it', async () => {
    const fail = await drawAndLeave(['saved'])
    await comeBack()
    fireEvent.click(screen.getByText('draw another box'))
    fail()
    await waitFor(() => expect(shapes.map((s) => s.id)).toEqual(['saved', 'box', 'box2']), {
      timeout: 3000
    })
    expect(boxes()).toEqual(['saved', 'box', 'box2'])
  })
})

// The canvas is loaded from the query cache, which lags behind the store: the
// layer read after one save can still be there when the next save finishes.
describe('a change made around an autosave', () => {
  const undo = () => fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
  const noteText = async () => (await noteEditor()).getText()

  // Drops a pin, undoes it while the save that holds it is being written, and
  // lets that save finish.
  async function undoDuringSave() {
    await openViewer()
    await dropPin('Note')
    const finish = holdNextSave()
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1), { timeout: 3000 })
    undo()
    await waitFor(() => expect(pins).toEqual([]))
    return finish
  }

  it('keeps an undone pin off the canvas while the read after the next save is slow', async () => {
    const finish = await undoDuringSave()
    finish()
    await waitFor(() => expect(readAt).toBe(1))
    await settle()
    const reads = holdReads()

    await waitFor(() => expect(saves).toBe(2), { timeout: 3000 })
    await settle()
    expect(reads.waiting()).toBe(1)
    expect(markers()).toEqual([])
    reads.answerAll()
    await settle()
    expect(markers()).toEqual([])
  })

  it('ignores a read of the older layer that answers after the next save', async () => {
    const finish = await undoDuringSave()
    const reads = holdReads()
    finish()
    await waitFor(() => expect(reads.waiting()).toBe(1))

    await waitFor(() => expect(saves).toBe(2), { timeout: 3000 })
    await settle()
    reads.answerAll()
    await settle()
    expect(markers()).toEqual([])
  })

  it('saves a box drawn before the read answers without the undone pin', async () => {
    const finish = await undoDuringSave()
    finish()
    await waitFor(() => expect(readAt).toBe(1))
    await settle()
    holdReads()
    await waitFor(() => expect(saves).toBe(2), { timeout: 3000 })
    await settle()

    fireEvent.click(screen.getByText('draw box'))
    await waitFor(() => expect(saves).toBe(3), { timeout: 3000 })
    expect(shapes.map((s) => s.id)).toEqual(['box'])
    expect(pins).toEqual([])
  })

  it('keeps the half-typed note of a pin dropped meanwhile', async () => {
    await openViewer()
    fireEvent.click(screen.getByText('draw box'))
    const finish = holdNextSave()
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1), { timeout: 3000 })
    await dropPin()
    await typeNote('Half typed')
    finish()
    await waitFor(() => expect(readAt).toBe(1))
    await settle()
    const reads = holdReads()

    await waitFor(() => expect(saves).toBe(2), { timeout: 3000 })
    await settle()
    expect(await noteText()).toBe('Half typed')
    reads.answerAll()
    await settle()
    expect(await noteText()).toBe('Half typed')
    expect(markers()).toEqual(['pin 1 at 400'])
  })

  it('holds when the undo lands just after the save has marked the canvas clean', async () => {
    await openViewer()
    await dropPin('Note')
    const finish = holdNextSave()
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1), { timeout: 3000 })
    await settle()

    onDrawn = () => {
      onDrawn = () => {}
      queueMicrotask(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true }))
      })
    }
    finish()
    await waitFor(() => expect(pins).toEqual([]))
    await settle()
    expect(markers()).toEqual([])
    await waitFor(() => expect(saves).toBe(2), { timeout: 3000 })
    expect(shapes).toEqual([])
  })

  it('shows the last saved layer at once when the Operator comes back to the tab', async () => {
    await openViewer()
    await dropPin('Note')
    await waitFor(() => expect(readAt).toBe(1), { timeout: 3000 })
    await settle()
    undo()
    act(() => useAppStore.getState().setActiveViewerTab('text'))
    await waitFor(() => expect(saves).toBe(2))
    await settle()
    expect(screen.queryByText('drop pin')).toBeNull()

    const reads = holdReads()
    act(() => useAppStore.getState().setActiveViewerTab('screenshot'))
    await screen.findByText('drop pin')
    expect(reads.waiting()).toBe(1)
    expect(markers()).toEqual([])
    expect(pins).toEqual([])
  })

  it('keeps a pin whose record is stored in the same moment as the save', async () => {
    await openViewer()
    fireEvent.click(screen.getByText('draw box'))
    const finish = holdNextSave()
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1), { timeout: 3000 })
    let store = () => {}
    upsertPin.mockImplementationOnce(
      (params: UpsertAnnotationPinParams) =>
        new Promise((resolve) => {
          store = () => resolve(storePin(params))
        })
    )
    fireEvent.click(screen.getByText('drop pin'))
    await waitFor(() => expect(upsertPin).toHaveBeenCalledTimes(1))

    // Both replies are handled before React draws either change.
    await act(async () => {
      store()
      for (let i = 0; i < 20; i++) await Promise.resolve()
      finish()
      for (let i = 0; i < 20; i++) await Promise.resolve()
    })
    await settle()
    expect(markers()).toEqual(['pin 1 at 400'])
    await waitFor(() => expect(shapes.map((s) => s.kind)).toEqual(['redact', 'pin']), {
      timeout: 3000
    })
  })
})

const REMOVALS = [
  { control: 'the Delete key', remove: () => fireEvent.keyDown(window, { key: 'Delete' }) },
  {
    control: "the toolbar's delete button",
    remove: () => fireEvent.click(button('Delete selected shape'))
  }
]

describe.each(REMOVALS)('deleting the selected shape with $control', ({ remove }) => {
  it('removes a pin with its record and its note box, and undo brings both back', async () => {
    seedPin()
    await openViewer()
    fireEvent.click(screen.getByText('pin 1 at 50'))
    expect(screen.getByTestId('pin-popover')).toBeDefined()

    remove()
    expect(markers()).toEqual([])
    expect(screen.queryByTestId('pin-popover')).toBeNull()
    await waitFor(() => expect(pins).toEqual([]))
    expect(deletePin).toHaveBeenCalledWith('held', 'cap1')
    expect(deletePin).toHaveBeenCalledTimes(1)
    expect(button('Delete selected shape').disabled).toBe(true)
    expect(screen.getByTestId('annotation-delete-toast').textContent).toContain(
      'Pin 1 deleted. Its number is retired.'
    )

    fireEvent.click(button('Undo'))
    expect(markers()).toEqual(['pin 1 at 50'])
    await waitFor(() =>
      expect(pins.map((p) => [p.id, p.number, p.body])).toEqual([['held', 1, 'Held note']])
    )
    expect(restorePin).toHaveBeenCalledWith('held', 'cap1')
  })

  it('restores a drawn shape on undo and deletes no record', async () => {
    await openViewer()
    fireEvent.click(screen.getByText('draw box'))
    fireEvent.click(screen.getByTestId('canvas-box'))
    remove()
    expect(screen.queryByTestId('canvas-box')).toBeNull()

    fireEvent.click(button('Undo'))
    expect(screen.getByTestId('canvas-box')).toBeDefined()
    await settle()
    expect(deletePin).not.toHaveBeenCalled()
  })

  it('keeps the marker off the canvas when the record cannot be deleted', async () => {
    seedPin()
    deletePin.mockRejectedValueOnce(new Error('database is locked'))
    await openViewer()
    fireEvent.click(screen.getByText('pin 1 at 50'))
    remove()
    await waitFor(() => expect(deletePin).toHaveBeenCalledTimes(1))
    await act(async () => {})
    expect(markers()).toEqual([])
    expect(pins.map((p) => p.id)).toEqual(['held'])
    // Undo puts the marker back over the record that was never deleted.
    fireEvent.click(button('Undo'))
    expect(markers()).toEqual(['pin 1 at 50'])
    await waitFor(() => expect(restorePin).toHaveBeenCalledWith('held', 'cap1'))
    expect(pins.map((p) => p.id)).toEqual(['held'])
  })
})

// #2565: hidden annotations cannot be seen, so no key may change them, a pin's note included.
describe('editing keys while the annotations are hidden', () => {
  const pressUndo = () => fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
  const pressRedo = () => fireEvent.keyDown(window, { key: 'z', ctrlKey: true, shiftKey: true })

  it('removes no pin and no note on Undo or Redo, and shows them again on Shift+A', async () => {
    await openViewer()
    await dropPin('A note to keep')
    fireEvent.click(button('Hide annotations'))
    // The layer fades out over 250 ms.
    await waitFor(() => expect(markers()).toEqual([]))

    pressUndo()
    pressRedo()
    pressUndo()
    await settle()
    expect(deletePin).not.toHaveBeenCalled()
    expect(pins.map((p) => p.body)).toEqual(['A note to keep'])
    expect(button('Undo').disabled).toBe(true)

    fireEvent.keyDown(window, { key: 'A', shiftKey: true })
    await waitFor(() => expect(markers()).toEqual(['pin 1 at 400']))
    expect(deletePin).not.toHaveBeenCalled()
    // Shown again, Undo works as it did.
    pressUndo()
    await waitFor(() => expect(markers()).toEqual([]))
    expect(deletePin).toHaveBeenCalledTimes(1)
  })

  it('deletes no selected pin or shape on Delete, nor from the header', async () => {
    await openViewer()
    await dropPin('A note to keep')
    fireEvent.click(screen.getByText('draw box'))
    fireEvent.click(screen.getByText('box'))
    fireEvent.click(button('Hide annotations'))

    fireEvent.keyDown(window, { key: 'Delete' })
    fireEvent.keyDown(window, { key: 'Backspace' })
    expect(button('Delete selected shape').disabled).toBe(true)
    fireEvent.click(button('Delete selected shape'))
    await settle()

    fireEvent.click(button('Show annotations'))
    await waitFor(() => expect(boxes()).toEqual(['box']))
    expect(markers()).toEqual(['pin 1 at 400'])
    expect(deletePin).not.toHaveBeenCalled()
    expect(pins.map((p) => p.body)).toEqual(['A note to keep'])
  })

  it('undoes no shape while hidden', async () => {
    await openViewer()
    fireEvent.click(screen.getByText('draw box'))
    fireEvent.click(button('Hide annotations'))
    pressUndo()
    await settle()
    fireEvent.click(button('Show annotations'))
    await waitFor(() => expect(boxes()).toEqual(['box']))
  })
})
