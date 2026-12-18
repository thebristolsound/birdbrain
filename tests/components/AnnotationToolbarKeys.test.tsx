// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import type { AnnotationShape, Capture } from '@shared/types'

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ caseId: 'case1' })
}))

// Konva draws to a canvas jsdom does not have. The stub draws with the tool, color and stroke the
// editor hands it, as the real canvas does on a press; the viewer, its bar and the editor are real.
vi.mock('@renderer/components/captures/annotation/AnnotationCanvas', () => ({
  AnnotationCanvas: (props: {
    shapes: AnnotationShape[]
    draft: AnnotationShape | null
    editable: boolean
    tool: string
    color: string
    strokeWidth: number
    onSelect: (id: string | null) => void
    onDraftBegin: (shape: AnnotationShape) => void
    onDraftCommit: () => void
  }) => {
    const { tool, color, strokeWidth } = props
    const begin = () => {
      if (!props.editable) return
      if (tool === 'rect') {
        props.onDraftBegin({
          kind: 'rect',
          id: 'drawn',
          x: 1,
          y: 2,
          w: 30,
          h: 40,
          stroke: color,
          strokeWidth
        })
      } else if (tool === 'arrow') {
        props.onDraftBegin({
          kind: 'arrow',
          id: 'drawn',
          x1: 1,
          y1: 2,
          x2: 30,
          y2: 40,
          stroke: color,
          strokeWidth
        })
      } else if (tool === 'highlight') {
        props.onDraftBegin({ kind: 'highlight', id: 'drawn', x: 1, y: 2, w: 30, h: 40, color })
      }
    }
    return (
      <div>
        <span data-testid="canvas-shapes">{props.shapes.map((s) => s.id).join(',')}</span>
        <span data-testid="canvas-editable">{String(props.editable)}</span>
        {props.shapes.map((s) => (
          <button key={s.id} onClick={() => props.onSelect(s.id)}>{`select ${s.id}`}</button>
        ))}
        <button onClick={begin}>begin draft</button>
        <button onClick={() => props.editable && props.draft && props.onDraftCommit()}>
          commit draft
        </button>
      </div>
    )
  }
}))
vi.mock('@renderer/components/captures/MhtmlViewer', () => ({
  MhtmlViewer: () => <div data-testid="mhtml-viewer-stub" />
}))
vi.mock('@renderer/components/captures/CaptureDownloadMenu', () => ({
  CaptureDownloadMenu: () => null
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

// Drawn in colors the toolbar offered before the overhaul and no longer does.
const amberRect: AnnotationShape = {
  kind: 'rect',
  id: 'amber',
  x: 10,
  y: 10,
  w: 50,
  h: 40,
  stroke: '#f59e0b',
  strokeWidth: 4
}
const whiteHighlight: AnnotationShape = {
  kind: 'highlight',
  id: 'white',
  x: 20,
  y: 80,
  w: 60,
  h: 14,
  color: '#ffffff'
}

let save: ReturnType<typeof vi.fn>
let storedShapes: AnnotationShape[]

beforeEach(() => {
  localStorage.clear()
  // Reduced motion: every animation is off, so what leaves the screen leaves at once.
  stubMatchMedia(true)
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
  storedShapes = [amberRect, whiteHighlight]
  save = vi.fn(async () => null)
  fakeBridge({
    captures: { list: vi.fn(async () => [capture]), getContent: vi.fn(async () => 'AAAA') },
    annotations: {
      get: vi.fn(async () => ({
        annotations: {
          captureId: 'cap1',
          schemaVersion: 1,
          shapes: storedShapes,
          imageWidth: 1000,
          imageHeight: 1000,
          updatedAt: 'save-1',
          updatedBy: null
        },
        pins: []
      })),
      save,
      upsertPin: vi.fn(),
      deletePin: vi.fn()
    }
  })
  useAppStore.getState().setSelectedCaptureId(capture.id)
  useAppStore.getState().setActiveViewerTab('screenshot')
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
  useAppStore.getState().setSelectedCaptureId(null)
  useAppStore.setState({ annotating: false, activeViewerTab: 'screenshot', viewerTabs: {} })
})

async function openViewer() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<CaptureViewer />, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    )
  })
  await waitFor(() => expect(shapesOnCanvas()).toBe('amber,white'), { timeout: 5000 })
}

const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement
const shapesOnCanvas = () => screen.getByTestId('canvas-shapes').textContent

async function startAnnotating() {
  await openViewer()
  fireEvent.click(button('Annotate'))
  await screen.findByTestId('annotation-bar')
}

function draw(tool: string) {
  fireEvent.click(button(tool))
  fireEvent.click(screen.getByText('begin draft'))
  fireEvent.click(screen.getByText('commit draft'))
}

// The shapes of the last layer sent to be stored.
function lastSaved(): AnnotationShape[] {
  const call = save.mock.calls.at(-1) as [{ shapes: AnnotationShape[] }] | undefined
  if (!call) throw new Error('nothing was saved')
  return call[0].shapes
}

const autosave = () => waitFor(() => expect(save).toHaveBeenCalled(), { timeout: 3000 })
const quiet = () => new Promise((resolve) => setTimeout(resolve, 1200))

describe('what is stored, whatever the toolbar does', () => {
  it('stores a rectangle drawn on a fresh installation in red at 3 px', async () => {
    await startAnnotating()
    draw('Rectangle')
    await autosave()
    expect(lastSaved()).toEqual([
      amberRect,
      whiteHighlight,
      { kind: 'rect', id: 'drawn', x: 1, y: 2, w: 30, h: 40, stroke: '#ef4444', strokeWidth: 3 }
    ])
  })

  it('stores again in their own colors the shapes drawn in colors no longer offered', async () => {
    await startAnnotating()
    draw('Rectangle')
    await autosave()
    const [amber, white] = lastSaved()
    expect(amber).toEqual(amberRect)
    expect(white).toEqual(whiteHighlight)
  })

  it('stores nothing when the annotations are hidden and shown again', async () => {
    await startAnnotating()
    fireEvent.click(button('Hide annotations'))
    expect(shapesOnCanvas()).toBe('')
    await quiet()
    fireEvent.click(button('Show annotations'))
    expect(shapesOnCanvas()).toBe('amber,white')
    await quiet()
    expect(save).not.toHaveBeenCalled()
  })
})
