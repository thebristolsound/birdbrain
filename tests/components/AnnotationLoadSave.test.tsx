// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import type { AnnotationShape, AnnotationsBundle, Capture } from '@shared/types'
import type { SaveAnnotationsParams } from '@shared/ipc'

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ caseId: 'case1' })
}))

// Konva draws to a canvas jsdom does not have. The stub has one control per gesture, and like the
// real canvas it takes none while the editor says it is not editable; the viewer, its toolbar,
// the editor and its history are the real ones.
vi.mock('@renderer/components/captures/annotation/AnnotationCanvas', () => ({
  AnnotationCanvas: (props: {
    shapes: AnnotationShape[]
    editable?: boolean
    onPinDrop: (x: number, y: number) => void
    onDraftBegin: (shape: AnnotationShape) => void
    onDraftCommit: () => void
  }) => (
    <div>
      <button disabled={!props.editable} onClick={() => props.onPinDrop(400, 100)}>
        drop pin
      </button>
      <button
        disabled={!props.editable}
        onClick={() => {
          props.onDraftBegin({ kind: 'redact', id: 'box', x: 1, y: 2, w: 30, h: 40, mode: 'solid' })
          props.onDraftCommit()
        }}
      >
        draw box
      </button>
      {props.shapes.map((s) => (
        <span key={s.id} data-testid="canvas-shape">
          {s.id}
        </span>
      ))}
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

// A Redaction already stored on the Capture before the viewer opens.
const STORED: AnnotationShape = {
  kind: 'redact',
  id: 'saved',
  x: 10,
  y: 20,
  w: 30,
  h: 40,
  mode: 'solid'
}
const BOX: AnnotationShape = { kind: 'redact', id: 'box', x: 1, y: 2, w: 30, h: 40, mode: 'solid' }

// The database the bridge would reach.
let shapes: AnnotationShape[]
let saves: number
let save: ReturnType<typeof vi.fn>
const getAnnotations = vi.fn()

function bundle(): AnnotationsBundle {
  return {
    annotations:
      saves === 0
        ? null
        : {
            captureId: 'cap1',
            schemaVersion: 1,
            shapes: structuredClone(shapes),
            imageWidth: 1000,
            imageHeight: 1000,
            updatedAt: `save-${saves}`,
            updatedBy: null
          },
    pins: []
  }
}

function storeLayer(params: SaveAnnotationsParams) {
  shapes = structuredClone(params.shapes)
  saves += 1
  return bundle().annotations
}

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
  shapes = [STORED]
  saves = 1
  getAnnotations.mockReset().mockImplementation(async () => bundle())
  save = vi.fn(async (params: SaveAnnotationsParams) => storeLayer(params))
  fakeBridge({
    captures: { list: vi.fn(async () => [capture]), getContent: vi.fn(async () => 'AAAA') },
    annotations: {
      get: getAnnotations,
      save,
      upsertPin: vi.fn(async () => {
        throw new Error('no pin is stored in these tests')
      }),
      deletePin: vi.fn(async () => {})
    }
  })
  useAppStore.getState().setSelectedCaptureId(capture.id)
  useAppStore.getState().setActiveViewerTab('screenshot')
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  useAppStore.getState().setSelectedCaptureId(null)
})

const button = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement
const drawn = () => screen.queryAllByTestId('canvas-shape').map((el) => el.textContent)

// Opens the viewer on the Capture and starts annotating.
async function openViewer() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const view = render(<CaptureViewer />, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    )
  })
  await screen.findByText('draw box')
  fireEvent.click(button('Annotate'))
  return { ...view, client }
}

describe('known answers on the unchanged source', () => {
  it('saves a box drawn after the stored layer loads beside that layer, as drawn', async () => {
    await openViewer()
    await waitFor(() => expect(drawn()).toEqual(['saved']))
    fireEvent.click(screen.getByText('draw box'))
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1), { timeout: 3000 })
    expect(save.mock.calls[0][0]).toEqual({
      captureId: 'cap1',
      shapes: [STORED, BOX],
      imageWidth: 1000,
      imageHeight: 1000
    })
    expect(shapes).toEqual([STORED, BOX])
  })
})
