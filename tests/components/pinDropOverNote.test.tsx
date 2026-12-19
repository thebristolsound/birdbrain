// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import Konva from 'konva'
import type { Editor } from '@tiptap/react'
import type { AnnotationPin, AnnotationsBundle } from '@shared/types'
import { AnnotationEditor } from '@renderer/components/captures/annotation/AnnotationEditor'
import { useAnnotationEditor } from '@renderer/components/captures/annotation/useAnnotationEditor'
import { useZoomPan } from '@renderer/components/captures/annotation/useZoomPan'
import { fakeBridge } from '../renderer/fakeBridge'
import { stubMatchMedia } from './matchMediaStub'

// A pin dropped over a note being typed, with the editor and the real canvas together: which calls
// a press on the canvas makes, and in which order, decides whether the note is still there when the
// pin cannot be stored (#2540). AnnotationEditor.test.tsx stands a stub in for the canvas.

const AT = '2026-12-18T09:00:00.000Z'
const pin = (id: string, number: number, body: string): AnnotationPin => ({
  id,
  captureId: 'cap1',
  number,
  body,
  createdAt: AT,
  updatedAt: AT
})

const upsertPin = vi.fn()
// The annotation under the next press, by shape id; null is empty space.
let under: string | null = null

beforeEach(() => {
  stubMatchMedia(true)
  under = null
  upsertPin.mockReset()
  // jsdom has no canvas, so a context that draws nothing, and the hit test answered by the test.
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement
  ) {
    const context: Record<string | symbol, unknown> = {
      canvas: this,
      getImageData: () => ({ data: [0, 0, 0, 0] }),
      measureText: () => ({ width: 0 })
    }
    return new Proxy(context, {
      get: (held, key) => (key in held ? held[key] : () => undefined)
    }) as unknown as RenderingContext
  } as HTMLCanvasElement['getContext'])
  vi.spyOn(Konva.Stage.prototype, 'getIntersection').mockImplementation(function (
    this: Konva.Stage
  ) {
    const slot = under === null ? undefined : (this.findOne(`#${under}`) as Konva.Group | undefined)
    const hit = slot?.findOne((n: Konva.Node) => n instanceof Konva.Shape && n.listening())
    return (hit as Konva.Shape | undefined) ?? null
  })
  const bundle: AnnotationsBundle = {
    annotations: {
      captureId: 'cap1',
      schemaVersion: 1,
      shapes: [{ kind: 'pin', id: 'shape-1', pinId: 'p1', number: 1, x: 300, y: 500 }],
      imageWidth: 1000,
      imageHeight: 1000,
      updatedAt: AT,
      updatedBy: null
    },
    pins: [pin('p1', 1, '')],
    deletedPins: []
  }
  fakeBridge({
    annotations: {
      get: vi.fn(async () => bundle),
      save: vi.fn(async () => bundle.annotations),
      upsertPin,
      deletePin: vi.fn(),
      restorePin: vi.fn()
    },
    cases: { get: vi.fn(async () => ({ id: 'case1', name: 'Ferry Line' })) },
    captures: { list: vi.fn(async () => []) },
    notes: { list: vi.fn(async () => []) },
    selectors: { list: vi.fn(async () => []), matchCounts: vi.fn(async () => ({})) },
    tags: { list: vi.fn(async () => []), usageCounts: vi.fn(async () => ({})) }
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const size = { imageWidth: 1000, imageHeight: 1000, containerWidth: 1000, containerHeight: 1000 }

function Harness() {
  const editor = useAnnotationEditor({
    initialShapes: [],
    onPinRemoved: vi.fn(),
    onPinRestored: vi.fn()
  })
  return (
    <>
      <AnnotationEditor
        {...size}
        captureId="cap1"
        caseId="case1"
        imageUrl="data:image/png;base64,"
        editor={editor}
        zoomPan={useZoomPan(size)}
        overlayVisible
        toggleOverlay={vi.fn()}
        nudgeHidden={vi.fn()}
        annotating
        onStartAnnotating={vi.fn()}
        onStopAnnotating={vi.fn()}
        closeMenu={() => false}
        zoomBy={vi.fn()}
        fit={vi.fn()}
        oneToOne={vi.fn()}
        reveal={vi.fn()}
      />
      <span data-testid="shapes">{editor.shapes.length}</span>
      <span data-testid="selected">{editor.selectedIds.join(' ')}</span>
    </>
  )
}

function press(x: number, y: number, on: string | null) {
  under = on
  const content = document.querySelector('.konvajs-content')!
  fireEvent.mouseDown(content, { clientX: x, clientY: y, button: 0, buttons: 1 })
  fireEvent.mouseUp(content, { clientX: x, clientY: y, button: 0 })
}

// Opens pin 1's note, types in it, and drops a pin elsewhere; returns the new pin's write.
async function dropOverTypedNote() {
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <Harness />
    </QueryClientProvider>
  )
  await waitFor(() => expect(screen.getByTestId('shapes').textContent).toBe('1'))
  fireEvent.keyDown(window, { key: 'p' })
  press(300, 500, 'shape-1')
  fireEvent.click(await screen.findByTitle('Edit note'))
  const field = (await screen.findByTestId('pin-note-input')) as HTMLElement & { editor: Editor }
  act(() => void field.editor.commands.insertContent('Half typed'))

  let settle = { store: () => {}, fail: () => {} }
  upsertPin.mockImplementationOnce(
    ({ id }: { id: string }) =>
      new Promise((resolve, reject) => {
        settle = {
          store: () => resolve(pin(id, 2, '')),
          fail: () => reject(new Error('disk full'))
        }
      })
  )
  press(600, 300, null)
  await waitFor(() => expect(upsertPin).toHaveBeenCalledTimes(1))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByTestId('selected').textContent).toBe('')
  return settle
}

describe('a pin dropped on the canvas over a note being typed', () => {
  it('brings the note back as typed when the pin cannot be stored', async () => {
    const write = await dropOverTypedNote()
    await act(async () => write.fail())
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeNull())
    expect(screen.getByTestId('pin-note-input').textContent).toBe('Half typed')
    expect(screen.getByTestId('shapes').textContent).toBe('1')
  })

  it("opens the new pin's note in its place when the pin is stored", async () => {
    const write = await dropOverTypedNote()
    await act(async () => write.store())
    expect(await screen.findByRole('button', { name: 'Add pin' })).toBeDefined()
    expect(screen.getByTestId('pin-note-input').textContent).toBe('')
    expect(screen.getByTestId('shapes').textContent).toBe('2')
  })
})
