// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import type { AnnotationShape, Capture } from '@shared/types'

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
  useParams: () => ({ caseId: 'case1' })
}))

// The stub shows the shapes and the selection the editor hands the stage, and
// selects as a click on the stage would.
vi.mock('@renderer/components/captures/annotation/AnnotationCanvas', () => ({
  AnnotationCanvas: (props: {
    shapes: AnnotationShape[]
    selectedIds?: string[]
    onSelect: (ids: string[]) => void
  }) => (
    <div>
      <span data-testid="canvas-shapes">
        {props.shapes
          .map(
            (s) =>
              `${s.id}@${s.kind === 'draw' ? s.points.slice(0, 2).join(',') : 'x' in s ? `${s.x},${s.y}` : `${s.x1},${s.y1}`}`
          )
          .join(' ')}
      </span>
      <span data-testid="canvas-selected">{(props.selectedIds ?? []).join(',')}</span>
      {props.shapes.map((s) => (
        <button key={s.id} onClick={() => props.onSelect([s.id])}>{`select ${s.id}`}</button>
      ))}
      <button onClick={() => props.onSelect(['r1', 'r2'])}>box both rectangles</button>
    </div>
  )
}))
vi.mock('@renderer/components/captures/MhtmlViewer', () => ({
  MhtmlViewer: () => <div data-testid="mhtml-viewer-stub" />
}))
vi.mock('@renderer/components/captures/CaptureDownloadMenu', () => ({
  CaptureDownloadMenu: () => null
}))

import { CaptureViewer } from '@renderer/components/captures/CaptureViewer'
import { useCaptureSelection } from '@renderer/components/captures/useCaptureSelection'
import { useAppStore } from '@renderer/stores/appStore'
import { fakeBridge } from '../renderer/fakeBridge'
import { stubMatchMedia } from './matchMediaStub'
import { stubResizeObserver } from './resizeObserverStub'

const capture = (id: string, title: string): Capture => ({
  id,
  caseId: 'case1',
  url: `https://example.com/${id}`,
  title,
  hash: 'h',
  timestamp: '2026-08-01T12:00:00.000Z',
  createdAt: '2026-08-01T12:00:01.000Z',
  format: 'mhtml',
  method: 'extension'
})
const captures = [capture('cap1', 'First page'), capture('cap2', 'Second page')]

const rect = (id: string, x: number): AnnotationShape => ({
  kind: 'rect',
  id,
  x,
  y: 10,
  w: 50,
  h: 40,
  stroke: '#ef4444',
  strokeWidth: 3
})
let stored: AnnotationShape[]

beforeEach(() => {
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
  stored = [
    rect('r1', 10),
    rect('r2', 100),
    { kind: 'pin', id: 'p', pinId: 'pin-1', number: 1, x: 500, y: 500 }
  ]
  fakeBridge({
    captures: { list: vi.fn(async () => captures), getContent: vi.fn(async () => 'AAAA') },
    annotations: {
      get: vi.fn(async () => ({
        annotations: {
          captureId: 'cap1',
          schemaVersion: 1,
          shapes: stored,
          imageWidth: 1000,
          imageHeight: 1000,
          updatedAt: 'save-1',
          updatedBy: null
        },
        pins: []
      })),
      save: vi.fn(async () => null),
      upsertPin: vi.fn(),
      deletePin: vi.fn(async () => undefined),
      restorePin: vi.fn(async () => undefined)
    }
  })
  useAppStore.getState().setSelectedCaptureId('cap1')
  useAppStore.getState().setActiveViewerTab('screenshot')
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  useAppStore.getState().setSelectedCaptureId(null)
  useAppStore.getState().clearCaptureSelection()
  useAppStore.setState({ annotating: false, activeViewerTab: 'screenshot', viewerTabs: {} })
})

// The Capture list's own keys, which are mounted beside the viewer in the app.
function ListKeys() {
  useCaptureSelection(captures.map((c) => c.id))
  return null
}

async function openViewer() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <>
      <ListKeys />
      <CaptureViewer />
    </>,
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      )
    }
  )
  await waitFor(() => expect(shapes()).toBe('r1@10,10 r2@100,10 p@500,500'), { timeout: 5000 })
}

async function startAnnotating() {
  await openViewer()
  fireEvent.click(screen.getByRole('button', { name: 'Annotate' }))
  await screen.findByTestId('annotation-bar')
}

const shapes = () => screen.getByTestId('canvas-shapes').textContent
const selected = () => screen.getByTestId('canvas-selected').textContent
const boxBoth = () => fireEvent.click(screen.getByText('box both rectangles'))
const hint = () => screen.queryByTestId('annotation-hint')?.textContent ?? null
const toastText = () => screen.queryByTestId('annotation-delete-toast')?.textContent ?? null
const press = (key: string, init: Partial<KeyboardEventInit> = {}) =>
  fireEvent.keyDown(window, { key, ...init })

describe('Ctrl+A', () => {
  it('selects every annotation while annotating, and no Capture', async () => {
    await startAnnotating()
    press('a', { ctrlKey: true })
    expect(selected()).toBe('r1,r2,p')
    expect(useAppStore.getState().selectedCaptureIds.size).toBe(0)
  })

  it('selects the Captures while reading, as before', async () => {
    await openViewer()
    press('a', { ctrlKey: true })
    expect(selected()).toBe('')
    expect([...useAppStore.getState().selectedCaptureIds]).toEqual(['cap1', 'cap2'])
  })
})

describe('the arrow keys', () => {
  it('move the selection 1 image pixel, or 10 with Shift, and never page', async () => {
    await startAnnotating()
    boxBoth()
    press('ArrowRight')
    press('ArrowDown', { shiftKey: true })
    press('ArrowLeft')
    press('ArrowUp')
    expect(shapes()).toBe('r1@10,19 r2@100,19 p@500,500')
    expect(useAppStore.getState().selectedCaptureId).toBe('cap1')
    // Four presses, four undo steps.
    for (let i = 0; i < 4; i++) press('z', { ctrlKey: true })
    expect(shapes()).toBe('r1@10,10 r2@100,10 p@500,500')
  })

  it('do not page with nothing selected while annotating', async () => {
    await startAnnotating()
    press('ArrowRight')
    expect(useAppStore.getState().selectedCaptureId).toBe('cap1')
  })

  it('page to the next Capture while reading, as before', async () => {
    await openViewer()
    press('ArrowRight')
    expect(useAppStore.getState().selectedCaptureId).toBe('cap2')
  })

  // A note being typed in is a contenteditable element, which the arrow keys must leave alone.
  it('leave the cursor to a contenteditable note, and do not page', async () => {
    await openViewer()
    press('ArrowRight')
    expect(useAppStore.getState().selectedCaptureId).toBe('cap2')
    const note = document.createElement('div')
    note.contentEditable = 'true'
    // jsdom has no isContentEditable, so report it as Chromium does.
    Object.defineProperty(note, 'isContentEditable', { value: true })
    document.body.append(note)
    try {
      note.focus()
      fireEvent.keyDown(note, { key: 'ArrowLeft' })
      expect(useAppStore.getState().selectedCaptureId).toBe('cap2')
    } finally {
      note.remove()
    }
  })
})

describe('several selected', () => {
  it('says how many, and how to move and remove them', async () => {
    await startAnnotating()
    expect(hint()).toBe('Click to select. Drag to move.')
    boxBoth()
    expect(hint()).toBe('2 selected. Drag to move. Delete removes.')
    fireEvent.click(screen.getByText('select r1'))
    expect(hint()).toBe('Click to select. Drag to move.')
  })

  it('are all let go by one Escape', async () => {
    await startAnnotating()
    boxBoth()
    press('Escape')
    expect(selected()).toBe('')
    expect(useAppStore.getState().annotating).toBe(true)
  })
})

describe('deleting the selection', () => {
  it('removes all of it with Delete, and the toast undoes it', async () => {
    await startAnnotating()
    boxBoth()
    press('Delete')
    expect(shapes()).toBe('p@500,500')
    expect(toastText()).toBe('2 annotations deleted' + 'UndoCtrl Z')
    // The hint steps aside for the toast, which sits in its place.
    expect(hint()).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Undo\s*Ctrl Z/ }))
    expect(shapes()).toBe('r1@10,10 r2@100,10 p@500,500')
    await waitFor(() => expect(toastText()).toBeNull())
  })

  it('names one annotation, and Backspace deletes too', async () => {
    await startAnnotating()
    fireEvent.click(screen.getByText('select r2'))
    press('Backspace')
    expect(shapes()).toBe('r1@10,10 p@500,500')
    expect(toastText()).toBe('Annotation deleted' + 'UndoCtrl Z')
  })

  it('deletes all of it from the header button', async () => {
    await startAnnotating()
    boxBoth()
    fireEvent.click(screen.getByRole('button', { name: 'Delete selected shape' }))
    expect(shapes()).toBe('p@500,500')
    expect(toastText()).toBe('2 annotations deleted' + 'UndoCtrl Z')
  })

  // #2538: a deleted pin's record is kept, so the toast's Undo brings the pins back too.
  it('offers Undo when a pin went, and brings back all of it', async () => {
    await startAnnotating()
    press('a', { ctrlKey: true })
    press('Delete')
    expect(shapes()).toBe('')
    expect(toastText()).toBe('3 annotations deleted' + 'UndoCtrl Z')
    fireEvent.click(screen.getByRole('button', { name: /Undo\s*Ctrl Z/ }))
    expect(shapes()).toBe('r1@10,10 r2@100,10 p@500,500')
  })

  it('names the number of a pin deleted alone, and says it is retired', async () => {
    await startAnnotating()
    fireEvent.click(screen.getByText('select p'))
    press('Delete')
    expect(shapes()).toBe('r1@10,10 r2@100,10')
    expect(toastText()).toBe('Pin 1 deleted. Its number is retired.' + 'UndoCtrl Z')
  })

  it('takes the offer away at the next change', async () => {
    await startAnnotating()
    fireEvent.click(screen.getByText('select r2'))
    press('Delete')
    expect(toastText()).not.toBeNull()
    fireEvent.click(screen.getByText('select r1'))
    press('ArrowRight')
    await waitFor(() => expect(toastText()).toBeNull())
    // Ctrl+Z still walks the history, one step at a time.
    press('z', { ctrlKey: true })
    expect(shapes()).toBe('r1@10,10 p@500,500')
  })

  it('takes the offer away after 6 seconds, and when annotating ends', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      await startAnnotating()
      fireEvent.click(screen.getByText('select r2'))
      press('Delete')
      act(() => vi.advanceTimersByTime(5900))
      expect(toastText()).not.toBeNull()
      act(() => vi.advanceTimersByTime(200))
      await waitFor(() => expect(toastText()).toBeNull())

      fireEvent.click(screen.getByText('select r1'))
      press('Delete')
      expect(toastText()).not.toBeNull()
      press('Escape')
      await waitFor(() => expect(toastText()).toBeNull())
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('fixes from review', () => {
  it('leaves the arrow keys to a focused slider', async () => {
    await startAnnotating()
    fireEvent.click(screen.getByText('select r1'))
    const slider = document.createElement('input')
    slider.type = 'range'
    document.body.append(slider)
    try {
      slider.focus()
      expect(fireEvent.keyDown(slider, { key: 'ArrowRight' })).toBe(true)
      expect(shapes()).toBe('r1@10,10 r2@100,10 p@500,500')
    } finally {
      slider.remove()
    }
  })

  it('does not offer the Undo again when annotating starts again', async () => {
    await startAnnotating()
    fireEvent.click(screen.getByText('select r1'))
    press('Delete')
    expect(toastText()).not.toBeNull()
    press('Escape')
    await waitFor(() => expect(toastText()).toBeNull())
    fireEvent.click(screen.getByRole('button', { name: 'Annotate' }))
    await screen.findByTestId('annotation-bar')
    expect(toastText()).toBeNull()
  })
})
