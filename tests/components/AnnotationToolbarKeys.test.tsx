// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, within, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import type { AnnotationShape, Capture } from '@shared/types'

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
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
    onSelect: (ids: string[]) => void
    onDraftBegin: (shape: AnnotationShape) => void
    onDraftCommit: () => void
    onLabelFinish: (text: string) => void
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
      } else if (tool === 'label') {
        const placed = props.shapes.find((s) => s.kind === 'label')
        props.onDraftBegin(
          placed ?? { kind: 'label', id: 'drawn', x: 1, y: 2, text: '', color, size: 'M' }
        )
      }
    }
    return (
      <div>
        <span data-testid="canvas-shapes">{props.shapes.map((s) => s.id).join(',')}</span>
        <span data-testid="canvas-editable">{String(props.editable)}</span>
        {props.shapes.map((s) => (
          <button key={s.id} onClick={() => props.onSelect([s.id])}>{`select ${s.id}`}</button>
        ))}
        <button onClick={begin}>begin draft</button>
        <button onClick={() => props.editable && props.draft && props.onDraftCommit()}>
          commit draft
        </button>
        <button onClick={() => props.onLabelFinish('Gate 4')}>finish label</button>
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
import { TOOL_HINTS } from '@renderer/components/captures/CaptureViewerToolbar'
import { AppToaster } from '@renderer/components/ui'
import { toast } from 'sonner'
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
  toast.dismiss()
  useAppStore.getState().setSelectedCaptureId(null)
  useAppStore.setState({ annotating: false, activeViewerTab: 'screenshot', viewerTabs: {} })
})

async function openViewer() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <>
      <CaptureViewer />
      <AppToaster />
    </>,
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      )
    }
  )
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

describe('where the tools sit (#2531)', () => {
  const rail = () => screen.queryByTestId('annotation-rail')
  const bar = () => screen.queryByTestId('annotation-bar')
  const hintBottom = () => screen.getByTestId('annotation-hint').parentElement!.style.bottom
  // The tooltip that sits beside a control, as the Operator reads it on hover.
  const tooltipOf = (control: HTMLElement) =>
    within(control.parentElement!).getByTestId('annotation-tooltip').textContent

  it('starts as a bar whose last button docks the tools to the side, and back', async () => {
    await startAnnotating()
    expect(rail()).toBeNull()
    const toBar = within(bar()!).getAllByRole('button').at(-1)!
    expect(toBar.getAttribute('aria-label')).toBe('Dock tools to the side')
    expect(tooltipOf(toBar)).toBe('Dock tools to the side')
    expect(hintBottom()).toBe('74px')

    fireEvent.click(toBar)
    await waitFor(() => expect(bar()).toBeNull())
    const back = within(rail()!).getAllByRole('button').at(-1)!
    expect(back.getAttribute('aria-label')).toBe('Show tools as a bar')
    expect(tooltipOf(back)).toBe('Show tools as a bar')
    expect(hintBottom()).toBe('22px')

    fireEvent.click(back)
    await waitFor(() => expect(rail()).toBeNull())
    expect(bar()).not.toBeNull()
    expect(hintBottom()).toBe('74px')
  })

  it('lays the rail beside the image, outside the box the image is drawn in', async () => {
    await startAnnotating()
    await dock()
    const canvasBox = screen.getByTestId('canvas-shapes').closest('.rounded-md')!
    expect(canvasBox.contains(rail())).toBe(false)
    expect(rail()!.compareDocumentPosition(canvasBox) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    )
  })

  it('holds the same tools, swatch and eye in the same order in both places', async () => {
    await startAnnotating()
    const names = (el: HTMLElement) =>
      within(el)
        .getAllByRole('button')
        .map((b) => b.getAttribute('aria-label'))
        .slice(0, -1)
    const inBar = names(bar()!)
    await dock()
    expect(names(rail()!)).toEqual(inBar)
  })

  it('keeps every key and hint working on the rail', async () => {
    await startAnnotating()
    await dock()
    fireEvent.keyDown(window, { key: 'a' })
    expect(button('Arrow').getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByTestId('annotation-hint').textContent).toBe(TOOL_HINTS.arrow)
    fireEvent.keyDown(window, { key: 'r' })
    fireEvent.click(screen.getByText('begin draft'))
    fireEvent.click(screen.getByText('commit draft'))
    expect(shapesOnCanvas()).toBe('amber,white,drawn')
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    expect(shapesOnCanvas()).toBe('amber,white')
    fireEvent.click(button('Color and stroke'))
    expect(screen.getByTestId('annotation-style-panel')).not.toBeNull()
  })

  it('lifts toasts clear of the bar, and drops them with the rail', async () => {
    const toastBottom = () =>
      (document.querySelector('[data-sonner-toaster]') as HTMLElement).style.getPropertyValue(
        '--offset-bottom'
      )
    await openViewer()
    act(() => {
      toast('Something happened')
    })
    await waitFor(() => expect(toastBottom()).toBe('22px'))
    fireEvent.click(button('Annotate'))
    await waitFor(() => expect(toastBottom()).toBe('74px'))
    await dock()
    await waitFor(() => expect(toastBottom()).toBe('22px'))
  })

  it('remembers the choice after leaving, and after the viewer is opened again', async () => {
    await startAnnotating()
    await dock()
    expect(localStorage.getItem('birdbrain.annotation.toolbarPosition')).toBe('rail')
    fireEvent.click(screen.getByRole('button', { name: /^Done/ }))
    await waitFor(() => expect(rail()).toBeNull())
    fireEvent.click(button('Annotate'))
    expect(rail()).not.toBeNull()

    // A restart, or another Case: a new viewer reads what this installation keeps.
    cleanup()
    useAppStore.setState({ annotating: false })
    await startAnnotatingWithRail()
  })

  async function startAnnotatingWithRail() {
    await openViewer()
    fireEvent.click(button('Annotate'))
    await screen.findByTestId('annotation-rail')
    expect(bar()).toBeNull()
  }

  async function dock() {
    fireEvent.click(button('Dock tools to the side'))
    await waitFor(() => expect(bar()).toBeNull())
  }
})

describe('each tool keeps its own color (#2534)', () => {
  const panel = () => screen.getByTestId('annotation-style-panel')
  const openPanel = () => fireEvent.click(button('Color and stroke'))
  const swatches = () =>
    within(panel())
      .queryAllByRole('button')
      .map((b) => b.getAttribute('aria-label'))
  const chosen = () =>
    within(panel())
      .queryAllByRole('button')
      .filter((b) => b.getAttribute('aria-current') === 'true')
      .map((b) => b.getAttribute('aria-label'))

  it('uses D for freehand strokes, starting in violet with a separate color', async () => {
    await startAnnotating()
    fireEvent.keyDown(window, { key: 'd' })
    expect(button('Free-draw').getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByTestId('annotation-hint').textContent).toBe('Drag to draw')
    openPanel()
    expect(chosen()).toEqual(['Violet'])
    fireEvent.click(button('Orange'))
    fireEvent.click(button('Text label'))
    expect(chosen()).toEqual(['Red'])
    fireEvent.click(button('Free-draw'))
    expect(chosen()).toEqual(['Orange'])
    expect(within(panel()).getByRole('slider').getAttribute('max')).toBe('10')
  })

  it('uses T for labels and offers size instead of stroke width', async () => {
    await startAnnotating()
    fireEvent.keyDown(window, { key: 't' })
    expect(button('Text label').getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByTestId('annotation-hint').textContent).toBe(
      'Click to place. Enter to finish.'
    )
    openPanel()
    expect(chosen()).toEqual(['Red'])
    expect(within(panel()).queryByRole('slider')).toBeNull()
    expect(button('M').getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(button('L'))
    expect(button('L').getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(button('Green'))
    fireEvent.click(button('Rectangle'))
    expect(chosen()).toEqual(['Red'])
    fireEvent.click(button('Text label'))
    expect(chosen()).toEqual(['Green'])
  })

  it('tells how to finish a new label, an edited one, and how to edit a selected one', async () => {
    const hint = () => screen.queryByTestId('annotation-hint')?.textContent
    await startAnnotating()
    fireEvent.keyDown(window, { key: 't' })
    openPanel()
    expect(panel().textContent).toContain('Label text adapts to stay readable.')
    fireEvent.click(button('begin draft'))
    expect(hint()).toBe('Enter to finish. Shift+Enter for a new line.')
    fireEvent.click(button('finish label'))
    fireEvent.click(button('begin draft'))
    expect(hint()).toBe('Enter to finish · Esc cancels')
    fireEvent.click(button('finish label'))
    fireEvent.keyDown(window, { key: 'v' })
    fireEvent.click(button('select drawn'))
    expect(hint()).toBe('Double-click to edit the text')
    fireEvent.click(button('Arrow'))
    if (!screen.queryByTestId('annotation-style-panel')) openPanel()
    expect(panel().textContent).not.toContain('Label text adapts')
  })

  it('offers the seven colors in order, with the tool’s own color chosen', async () => {
    await startAnnotating()
    fireEvent.click(button('Arrow'))
    openPanel()
    expect(swatches()).toEqual(['Red', 'Orange', 'Yellow', 'Green', 'Blue', 'Violet', 'Black'])
    expect(chosen()).toEqual(['Orange'])
    expect(within(panel()).getByRole('slider').getAttribute('max')).toBe('10')
    expect(within(panel()).getByRole('slider').getAttribute('min')).toBe('1')
  })

  it('changes the color of the tool in hand only, and each tool draws in its own', async () => {
    await startAnnotating()
    fireEvent.click(button('Rectangle'))
    openPanel()
    fireEvent.click(within(panel()).getByRole('button', { name: 'Blue' }))
    fireEvent.click(button('Highlight'))
    expect(chosen()).toEqual(['Yellow'])
    draw('Highlight')
    draw('Rectangle')
    await autosave()
    expect(lastSaved().slice(2)).toEqual([
      { kind: 'highlight', id: 'drawn', x: 1, y: 2, w: 30, h: 40, color: '#facc15' },
      { kind: 'rect', id: 'drawn', x: 1, y: 2, w: 30, h: 40, stroke: '#3b82f6', strokeWidth: 3 }
    ])
  })

  it('offers no color while a pin or a Redaction is in hand', async () => {
    await startAnnotating()
    for (const tool of ['Pin', 'Redaction']) {
      fireEvent.click(button(tool))
      openPanel()
      expect(swatches()).toEqual([])
      expect(within(panel()).getByRole('slider')).not.toBeNull()
      fireEvent.click(button('Color and stroke'))
    }
  })

  it('recolors a selected annotation as one undo step, and keeps the tools as they were', async () => {
    await startAnnotating()
    fireEvent.click(screen.getByText('select amber'))
    openPanel()
    // Amber is no longer offered, so no swatch is chosen, and the swatch still shows it.
    expect(chosen()).toEqual([])
    fireEvent.click(within(panel()).getByRole('button', { name: 'Green' }))
    expect(chosen()).toEqual(['Green'])
    await autosave()
    expect(lastSaved()[0]).toEqual({ ...amberRect, stroke: '#22c55e' })

    fireEvent.click(button('Undo'))
    expect(chosen()).toEqual([])
    // With nothing selected the swatch speaks for the tool again, whose color never changed.
    fireEvent.click(button('Color and stroke'))
    fireEvent.keyDown(window, { key: 'Escape' })
    fireEvent.click(button('Rectangle'))
    openPanel()
    expect(chosen()).toEqual(['Red'])
  })
})

describe('hiding and showing the annotations (#2543)', () => {
  const shiftA = () => fireEvent.keyDown(window, { key: 'A', shiftKey: true })
  const eye = () => screen.getByRole('button', { name: /^(Hide|Show) annotations$/ })
  const nudges = () => Number(eye().getAttribute('data-nudges'))
  const tooltipOf = (control: HTMLElement) =>
    within(control.parentElement!).getByTestId('annotation-tooltip').textContent

  it('hides and shows with Shift+A and the eye button while reading', async () => {
    await openViewer()
    expect(eye().getAttribute('aria-label')).toBe('Hide annotations')
    expect(tooltipOf(eye())).toBe('Hide annotationsShift A')
    shiftA()
    expect(shapesOnCanvas()).toBe('')
    expect(eye().getAttribute('aria-label')).toBe('Show annotations')
    expect(tooltipOf(eye())).toBe('Show annotationsShift A')
    shiftA()
    expect(shapesOnCanvas()).toBe('amber,white')
    fireEvent.click(eye())
    expect(shapesOnCanvas()).toBe('')
    fireEvent.click(eye())
    expect(shapesOnCanvas()).toBe('amber,white')
  })

  it('offers the eye only on the Screenshot tab, and keeps the choice across tabs', async () => {
    const readingEye = () => screen.queryByTestId('reading-eye-button')
    await openViewer()
    fireEvent.click(eye())
    act(() => useAppStore.getState().setActiveViewerTab('text'))
    expect(readingEye()).toBeNull()
    act(() => useAppStore.getState().setActiveViewerTab('screenshot'))
    await waitFor(() => expect(readingEye()?.getAttribute('aria-label')).toBe('Show annotations'))
  })

  it('gives the eye to a Capture with a trail link once hidden, and from 28rem while shown', async () => {
    // A trail back to a Capture the Case holds puts a Back link in the header.
    useAppStore.setState({ captureTrail: [capture.id] })
    await openViewer()
    const room = () => eye().parentElement!.parentElement!.className
    expect(room()).toContain('hidden')
    expect(room()).toContain('@md/viewer:flex')
    shiftA()
    expect(room()).not.toContain('hidden')
    useAppStore.setState({ captureTrail: [] })
    shiftA()
    expect(room()).not.toContain('hidden')
  })

  it('drops a shape half drawn when Shift+A hides the annotations', async () => {
    await startAnnotating()
    fireEvent.click(button('Rectangle'))
    fireEvent.click(screen.getByText('begin draft'))
    shiftA()
    shiftA()
    fireEvent.click(screen.getByText('commit draft'))
    expect(shapesOnCanvas()).toBe('amber,white')
    await quiet()
    expect(save).not.toHaveBeenCalled()
  })

  it('lets go of the selection on hiding, so the style panel restyles nothing unseen', async () => {
    await startAnnotating()
    fireEvent.click(screen.getByText('select amber'))
    shiftA()
    fireEvent.click(button('Color and stroke'))
    const panel = screen.getByTestId('annotation-style-panel')
    fireEvent.click(within(panel).getByRole('button', { name: 'Blue' }))
    fireEvent.change(within(panel).getByRole('slider'), { target: { value: '9' } })
    await quiet()
    expect(save).not.toHaveBeenCalled()
  })

  it('still picks a tool with Shift and its letter, other than Shift+A', async () => {
    await startAnnotating()
    fireEvent.keyDown(window, { key: 'R', shiftKey: true })
    expect(button('Rectangle').getAttribute('aria-pressed')).toBe('true')
    expect(shapesOnCanvas()).toBe('amber,white')
  })

  it('hides and shows with Shift+A while annotating, which A alone does not', async () => {
    await startAnnotating()
    shiftA()
    expect(shapesOnCanvas()).toBe('')
    expect(button('Select').getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByTestId('annotation-hint').textContent).toBe('Annotations hidden')
    shiftA()
    expect(shapesOnCanvas()).toBe('amber,white')
    expect(button('Select').getAttribute('aria-pressed')).toBe('true')
    fireEvent.keyDown(window, { key: 'a' })
    expect(button('Arrow').getAttribute('aria-pressed')).toBe('true')
    expect(shapesOnCanvas()).toBe('amber,white')
  })

  it('keeps Hand and Select, and a dimmed tool or its key only nudges the eye', async () => {
    await startAnnotating()
    fireEvent.click(button('Hide annotations'))
    expect(nudges()).toBe(0)
    fireEvent.click(button('Rectangle'))
    expect(nudges()).toBe(1)
    fireEvent.keyDown(window, { key: 'x' })
    expect(nudges()).toBe(2)
    expect(button('Select').getAttribute('aria-pressed')).toBe('true')
    expect(screen.queryByText('begin draft')).not.toBeNull()
    fireEvent.click(screen.getByText('begin draft'))
    expect(screen.getByTestId('canvas-editable').textContent).toBe('false')

    fireEvent.click(button('Hand'))
    expect(button('Hand').getAttribute('aria-pressed')).toBe('true')
    fireEvent.keyDown(window, { key: 'v' })
    expect(button('Select').getAttribute('aria-pressed')).toBe('true')
    expect(nudges()).toBe(2)
    for (const key of ['t', 'd']) fireEvent.keyDown(window, { key })
    fireEvent.click(button('Text label'))
    fireEvent.click(button('Free-draw'))
    expect(nudges()).toBe(6)
    expect(button('Select').getAttribute('aria-pressed')).toBe('true')
  })

  it('starts annotating with the annotations still hidden after hiding them to read', async () => {
    await openViewer()
    shiftA()
    fireEvent.click(button('Annotate'))
    await screen.findByTestId('annotation-bar')
    expect(shapesOnCanvas()).toBe('')
    expect(button('Rectangle').getAttribute('aria-disabled')).toBe('true')
    expect(screen.getByTestId('annotation-hint').textContent).toBe('Annotations hidden')
  })

  it('does not take Shift+A from a text field', async () => {
    await openViewer()
    const field = document.createElement('input')
    document.body.append(field)
    fireEvent.keyDown(field, { key: 'A', shiftKey: true })
    expect(shapesOnCanvas()).toBe('amber,white')
    field.remove()
  })
})
