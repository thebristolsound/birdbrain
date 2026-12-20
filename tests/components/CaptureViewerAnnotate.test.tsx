// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, act, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { toast } from 'sonner'
import type { AnnotationShape, Capture } from '@shared/types'

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
  useParams: () => ({ caseId: 'case1' })
}))

// Konva draws to a canvas jsdom does not have. The stub shows what the editor hands it and
// has one control per gesture; the viewer, its header, the bar and the editor are the real ones.
vi.mock('@renderer/components/captures/annotation/AnnotationCanvas', () => ({
  AnnotationCanvas: (props: {
    shapes: AnnotationShape[]
    draft: AnnotationShape | null
    editable: boolean
    preview?: boolean
    onSelect: (ids: string[]) => void
    onDraftBegin: (shape: AnnotationShape) => void
    onDraftCommit: () => void
  }) => (
    <div>
      <span data-testid="canvas-shapes">{props.shapes.map((s) => s.id).join(',')}</span>
      <span data-testid="canvas-draft">{props.draft?.id ?? ''}</span>
      <span data-testid="canvas-editable">{String(props.editable)}</span>
      <span data-testid="canvas-preview">{String(Boolean(props.preview))}</span>
      {props.shapes.map((s) => (
        <button key={s.id} onClick={() => props.onSelect([s.id])}>{`select ${s.id}`}</button>
      ))}
      <button
        onClick={() =>
          props.onDraftBegin({
            kind: 'rect',
            id: 'drawn',
            x: 1,
            y: 2,
            w: 30,
            h: 40,
            stroke: '#ef4444',
            strokeWidth: 3
          })
        }
      >
        begin draft
      </button>
      {/* As the stage's mouseup: a release commits only a draft it was given, while editable. */}
      <button onClick={() => props.editable && props.draft && props.onDraftCommit()}>
        commit draft
      </button>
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

const saved: AnnotationShape = {
  kind: 'rect',
  id: 'saved',
  x: 10,
  y: 10,
  w: 50,
  h: 40,
  stroke: '#ef4444',
  strokeWidth: 3
}

let getContent: ReturnType<typeof vi.fn>

beforeEach(() => {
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
  getContent = vi.fn(async () => 'AAAA')
  fakeBridge({
    captures: { list: vi.fn(async () => [capture]), getContent },
    annotations: {
      get: vi.fn(async () => ({
        annotations: {
          captureId: 'cap1',
          schemaVersion: 1,
          shapes: [saved],
          imageWidth: 1000,
          imageHeight: 1000,
          updatedAt: 'save-1',
          updatedBy: null
        },
        pins: []
      })),
      save: vi.fn(async () => null),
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
  toast.dismiss()
  useAppStore.getState().setSelectedCaptureId(null)
  useAppStore.setState({ annotating: false, activeViewerTab: 'screenshot', viewerTabs: {} })
})

async function openViewer() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const view = render(<CaptureViewer />, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    )
  })
  await waitFor(() => expect(screen.getByTestId('canvas-shapes').textContent).toBe('saved'), {
    timeout: 5000
  })
  return view
}

const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement
const bar = () => screen.queryByTestId('annotation-bar')
const hint = () => screen.queryByTestId('annotation-hint')?.textContent ?? null
const press = (key: string, init: Partial<KeyboardEventInit> = {}) =>
  fireEvent.keyDown(window, { key, ...init })
// The tooltip that sits beside a control, as the Operator reads it on hover.
const tooltipOf = (control: HTMLElement) =>
  within(control.parentElement!).getByTestId('annotation-tooltip').textContent

async function startAnnotating() {
  await openViewer()
  fireEvent.click(button('Annotate'))
  await screen.findByTestId('annotation-bar')
}

describe('reading a Capture', () => {
  it('shows the annotations with no tools, and the tabs and Annotate in the header', async () => {
    await openViewer()
    expect(bar()).toBeNull()
    expect(hint()).toBeNull()
    expect(screen.getByTestId('canvas-editable').textContent).toBe('false')
    expect(screen.getByRole('tablist')).toBeDefined()
    expect(screen.queryByTestId('annotating-header')).toBeNull()
    expect(button('Annotate').disabled).toBe(false)
    expect(tooltipOf(button('Annotate'))).toBe('AnnotateE')
  })

  it('offers no Annotate on the other tabs', async () => {
    await openViewer()
    act(() => useAppStore.getState().setActiveViewerTab('text'))
    await waitFor(() => expect(button('Annotate').disabled).toBe(true))
  })
})

describe('starting and leaving', () => {
  it('starts with Annotate, swaps the header and raises the bar; Done leaves', async () => {
    await startAnnotating()
    expect(useAppStore.getState().annotating).toBe(true)
    const header = screen.getByTestId('annotating-header')
    expect(header.textContent).toContain('Example evidence page')
    expect(header.textContent).toContain('Annotating')
    expect(screen.queryByRole('tablist')).toBeNull()
    expect(screen.getByTestId('canvas-editable').textContent).toBe('true')

    fireEvent.click(within(header).getByRole('button', { name: /^Done/ }))
    expect(useAppStore.getState().annotating).toBe(false)
    await waitFor(() => expect(bar()).toBeNull())
    expect(screen.queryByTestId('annotating-header')).toBeNull()
    expect(screen.getByRole('tablist')).toBeDefined()
  })

  it('starts with E and leaves with Esc', async () => {
    await openViewer()
    press('e')
    expect(await screen.findByTestId('annotation-bar')).toBeDefined()
    press('Escape')
    await waitFor(() => expect(bar()).toBeNull())
    expect(useAppStore.getState().annotating).toBe(false)
  })

  it('closes the color panel on the first Esc, and leaves on the next', async () => {
    await startAnnotating()
    fireEvent.click(button('Color and stroke'))
    expect(screen.getByTestId('annotation-style-panel')).toBeDefined()

    press('Escape')
    expect(screen.queryByTestId('annotation-style-panel')).toBeNull()
    expect(useAppStore.getState().annotating).toBe(true)
    press('Escape')
    expect(useAppStore.getState().annotating).toBe(false)
  })

  it('closes the color panel on Esc from its stroke slider', async () => {
    await startAnnotating()
    fireEvent.click(button('Color and stroke'))
    const slider = within(screen.getByTestId('annotation-style-panel')).getByRole('slider')
    slider.focus()
    fireEvent.keyDown(slider, { key: 'Escape' })
    expect(screen.queryByTestId('annotation-style-panel')).toBeNull()
    expect(useAppStore.getState().annotating).toBe(true)
  })

  it('drops a shape half drawn when Esc leaves, so no later release saves it', async () => {
    await startAnnotating()
    fireEvent.click(button('Rectangle'))
    fireEvent.click(screen.getByText('begin draft'))
    expect(screen.getByTestId('canvas-draft').textContent).toBe('drawn')

    press('Escape')
    expect(useAppStore.getState().annotating).toBe(false)
    expect(screen.getByTestId('canvas-draft').textContent).toBe('')
    press('e')
    await screen.findByTestId('annotation-bar')
    expect(screen.getByTestId('canvas-draft').textContent).toBe('')
    fireEvent.click(screen.getByText('commit draft'))
    expect(screen.getByTestId('canvas-shapes').textContent).toBe('saved')
    // Longer than the 800 ms an unsaved canvas waits for its save.
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 1000)))
    expect(window.birdbrain.annotations.save).not.toHaveBeenCalled()
  })

  it('draws no draft while reading, however annotating ends', async () => {
    await startAnnotating()
    fireEvent.click(screen.getByText('begin draft'))
    act(() => useAppStore.getState().setAnnotating(false))
    expect(screen.getByTestId('canvas-draft').textContent).toBe('')
  })

  it('leaves nothing selected for the next time annotating starts', async () => {
    await startAnnotating()
    fireEvent.click(screen.getByText('select saved'))
    expect(button('Delete selected shape').disabled).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: /^Done/ }))
    press('e')
    await screen.findByTestId('annotation-bar')
    expect(button('Delete selected shape').disabled).toBe(true)
  })

  it('starts again on Select when Space held the Hand as the Operator left', async () => {
    await startAnnotating()
    press('x')
    press(' ')
    expect(button('Hand').getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: /^Done/ }))
    press('e')
    await screen.findByTestId('annotation-bar')
    fireEvent.keyUp(window, { key: ' ' })
    expect(button('Select').getAttribute('aria-pressed')).toBe('true')
  })

  it('keeps the Hand when Space is let go after the annotations were hidden', async () => {
    await startAnnotating()
    press('x')
    press(' ')
    fireEvent.click(button('Hide annotations'))
    fireEvent.keyUp(window, { key: ' ' })
    expect(button('Hand').getAttribute('aria-pressed')).toBe('true')
  })

  it('ends when the Capture turns out to have no screenshot', async () => {
    getContent.mockResolvedValue(null)
    useAppStore.setState({ annotating: true })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <CaptureViewer />
      </QueryClientProvider>
    )
    expect(await screen.findByText('No screenshot available')).toBeDefined()
    await waitFor(() => expect(useAppStore.getState().annotating).toBe(false))
    expect(button('Annotate').disabled).toBe(true)
  })
})

describe('the bar', () => {
  const TOOLS: Array<[label: string, tooltip: string, hint: string]> = [
    ['Hand', 'HandSpace', 'Drag to pan'],
    ['Select', 'SelectV', 'Click to select. Drag to move.'],
    ['Rectangle', 'RectangleR', 'Drag to draw. Shift for a square.'],
    ['Arrow', 'ArrowA', 'Drag from tail to point. Shift snaps to 45°.'],
    ['Highlight', 'HighlightH', 'Drag across text'],
    ['Text label', 'Text labelT', 'Click to place. Enter to finish.'],
    ['Free-draw', 'Free-drawD', 'Drag to draw'],
    ['Pin', 'PinP', 'Click to drop a pin'],
    [
      'Redaction',
      'Redaction: hidden in the report onlyX',
      'Drag over what the report should hide. The Capture keeps the original.'
    ]
  ]

  it('holds the tools in the design order, then the swatch, the eye and the dock', async () => {
    await startAnnotating()
    const names = within(bar()!)
      .getAllByRole('button')
      .map((b) => b.getAttribute('aria-label'))
    expect(names).toEqual([
      ...TOOLS.map(([label]) => label),
      'Color and stroke',
      'Hide annotations',
      'Dock tools to the side'
    ])
    expect(button('Color and stroke').textContent).toBe('3 px')
  })

  it.each(TOOLS)('names %s and its key, and its gesture once picked', async (label, tip, text) => {
    await startAnnotating()
    const tool = button(label)
    expect(tooltipOf(tool)).toBe(tip)
    fireEvent.click(tool)
    expect(tool.getAttribute('aria-pressed')).toBe('true')
    expect(hint()).toBe(text)
  })

  it('starts on Select, and Hand pressed twice goes back to it', async () => {
    await startAnnotating()
    expect(button('Select').getAttribute('aria-pressed')).toBe('true')
    expect(hint()).toBe('Click to select. Drag to move.')
    fireEvent.click(button('Hand'))
    fireEvent.click(button('Hand'))
    expect(button('Select').getAttribute('aria-pressed')).toBe('true')
  })

  it('hides the hint while a shape is drawn and while a toast shows', async () => {
    await startAnnotating()
    fireEvent.click(button('Rectangle'))
    fireEvent.click(screen.getByText('begin draft'))
    expect(hint()).toBeNull()
    fireEvent.click(screen.getByText('commit draft'))
    expect(hint()).toBe('Drag to draw. Shift for a square.')

    act(() => {
      toast('Something happened')
    })
    await waitFor(() => expect(hint()).toBeNull())
    act(() => {
      toast.dismiss()
    })
    await waitFor(() => expect(hint()).toBe('Drag to draw. Shift for a square.'))
  })

  it('disables the drawing tools while the annotations are hidden', async () => {
    await startAnnotating()
    fireEvent.click(button('Rectangle'))
    fireEvent.click(button('Hide annotations'))

    expect(screen.getByTestId('canvas-shapes').textContent).toBe('')
    expect(button('Select').getAttribute('aria-pressed')).toBe('true')
    for (const label of ['Rectangle', 'Arrow', 'Highlight', 'Pin', 'Redaction']) {
      expect(button(label).getAttribute('aria-disabled')).toBe('true')
      expect(tooltipOf(button(label))).toBe('Show annotations to draw')
    }
    expect(button('Hand').getAttribute('aria-disabled')).toBeNull()
    expect(button('Select').getAttribute('aria-disabled')).toBeNull()
    expect(hint()).toBe('Annotations hidden')
    fireEvent.click(button('Hand'))
    // A drawing tool's key does nothing either.
    press('r')
    expect(button('Hand').getAttribute('aria-pressed')).toBe('true')

    fireEvent.click(button('Show annotations'))
    expect(button('Rectangle').getAttribute('aria-disabled')).toBeNull()
    expect(hint()).toBe('Drag to pan')
    expect(screen.getByTestId('canvas-shapes').textContent).toBe('saved')
  })

  it('keeps the annotations hidden for reading, whose own eye shows them again', async () => {
    await startAnnotating()
    fireEvent.click(button('Hide annotations'))
    expect(screen.getByTestId('canvas-shapes').textContent).toBe('')
    fireEvent.click(screen.getByRole('button', { name: /^Done/ }))
    await waitFor(() => expect(bar()).toBeNull())
    expect(screen.getByTestId('canvas-shapes').textContent).toBe('')
    fireEvent.click(button('Show annotations'))
    expect(screen.getByTestId('canvas-shapes').textContent).toBe('saved')
  })

  it('sets the color and the stroke from the swatch panel', async () => {
    await startAnnotating()
    fireEvent.click(button('Color and stroke'))
    const panel = screen.getByTestId('annotation-style-panel')
    fireEvent.click(within(panel).getByRole('button', { name: 'Blue' }))
    expect(within(panel).getByRole('button', { name: 'Blue' }).getAttribute('aria-current')).toBe(
      'true'
    )
    fireEvent.change(within(panel).getByRole('slider'), { target: { value: '7' } })
    expect(button('Color and stroke').textContent).toBe('7 px')
  })
})

describe('the header while annotating', () => {
  const percent = () => button('Fit').textContent

  it('zooms in, out and back to fit', async () => {
    await startAnnotating()
    // The screenshot is as wide as the view, so fitting it is 100%.
    expect(percent()).toBe('100%')
    fireEvent.click(button('Zoom in'))
    expect(percent()).toBe('125%')
    fireEvent.click(button('Zoom out'))
    fireEvent.click(button('Zoom out'))
    expect(percent()).toBe('80%')
    fireEvent.click(button('Fit'))
    expect(percent()).toBe('100%')
  })

  it('zooms from the keys', async () => {
    await startAnnotating()
    press('+')
    expect(percent()).toBe('125%')
    press('1')
    expect(percent()).toBe('100%')
    press('=')
    expect(percent()).toBe('125%')
    press('0')
    expect(percent()).toBe('100%')
    press('-')
    expect(percent()).toBe('80%')
  })

  it('undoes, redoes and deletes from its buttons', async () => {
    await startAnnotating()
    expect(button('Undo').disabled).toBe(true)
    fireEvent.click(button('Rectangle'))
    fireEvent.click(screen.getByText('begin draft'))
    fireEvent.click(screen.getByText('commit draft'))
    expect(screen.getByTestId('canvas-shapes').textContent).toBe('saved,drawn')
    expect(button('Delete selected shape').disabled).toBe(true)

    fireEvent.click(button('Undo'))
    expect(screen.getByTestId('canvas-shapes').textContent).toBe('saved')
    fireEvent.click(button('Redo'))
    expect(screen.getByTestId('canvas-shapes').textContent).toBe('saved,drawn')
  })

  it('goes back to the list from its Back button, which ends annotating', async () => {
    await startAnnotating()
    fireEvent.click(within(screen.getByTestId('annotating-header')).getByLabelText('Back'))
    expect(useAppStore.getState().selectedCaptureId).toBeNull()
    expect(useAppStore.getState().annotating).toBe(false)
  })
})

describe('Preview report', () => {
  const previewSwitch = () => screen.getByRole('switch', { name: 'Preview report' })

  it('sits in the header, off, with its tooltip', async () => {
    await startAnnotating()
    expect(previewSwitch().getAttribute('aria-checked')).toBe('false')
    expect(tooltipOf(previewSwitch())).toBe('As report.html will show it')
    expect(screen.getByTestId('canvas-preview').textContent).toBe('false')
  })

  it('turns drawing off, and drops the shape half drawn', async () => {
    await startAnnotating()
    fireEvent.click(button('Rectangle'))
    fireEvent.click(screen.getByText('begin draft'))
    expect(screen.getByTestId('canvas-draft').textContent).toBe('drawn')
    fireEvent.click(previewSwitch())

    expect(previewSwitch().getAttribute('aria-checked')).toBe('true')
    expect(screen.getByTestId('canvas-preview').textContent).toBe('true')
    expect(screen.getByTestId('canvas-editable').textContent).toBe('false')
    expect(screen.getByTestId('canvas-draft').textContent).toBe('')
    expect(screen.getByTestId('canvas-shapes').textContent).toBe('saved')
    expect(button('Select').getAttribute('aria-pressed')).toBe('true')
    for (const label of ['Rectangle', 'Arrow', 'Highlight', 'Pin', 'Redaction']) {
      expect(button(label).disabled).toBe(true)
    }
    expect(tooltipOf(button('Rectangle'))).toBe('Rectangle')
    expect(button('Hide annotations').disabled).toBe(true)
    expect(hint()).toBeNull()
    press('r')
    expect(button('Select').getAttribute('aria-pressed')).toBe('true')

    fireEvent.click(previewSwitch())
    expect(screen.getByTestId('canvas-preview').textContent).toBe('false')
    expect(button('Rectangle').disabled).toBe(false)
    expect(hint()).toBe('Click to select. Drag to move.')
  })

  it('leaves the stored annotations as they were, and undoes nothing', async () => {
    await startAnnotating()
    fireEvent.click(button('Rectangle'))
    fireEvent.click(screen.getByText('begin draft'))
    fireEvent.click(screen.getByText('commit draft'))
    fireEvent.click(previewSwitch())
    expect(screen.getByTestId('canvas-shapes').textContent).toBe('saved,drawn')
    expect(button('Undo').disabled).toBe(true)
    fireEvent.click(previewSwitch())
    expect(screen.getByTestId('canvas-shapes').textContent).toBe('saved,drawn')
    expect(button('Undo').disabled).toBe(false)
  })

  it('ends the offer of the delete toast, whose Undo would change what is stored', async () => {
    await startAnnotating()
    fireEvent.click(screen.getByText('select saved'))
    fireEvent.click(button('Delete selected shape'))
    expect(screen.getByTestId('annotation-delete-toast')).toBeTruthy()
    fireEvent.click(previewSwitch())
    expect(screen.queryByTestId('annotation-delete-toast')).toBeNull()
    fireEvent.click(previewSwitch())
    expect(screen.queryByTestId('annotation-delete-toast')).toBeNull()
    expect(screen.getByTestId('canvas-shapes').textContent).toBe('')
  })

  it('shows the annotations that were hidden', async () => {
    await startAnnotating()
    fireEvent.click(button('Hide annotations'))
    expect(screen.getByTestId('canvas-shapes').textContent).toBe('')
    fireEvent.click(previewSwitch())
    expect(screen.getByTestId('canvas-shapes').textContent).toBe('saved')
  })

  it('ends with annotating, so annotating again starts outside it', async () => {
    await startAnnotating()
    fireEvent.click(previewSwitch())
    fireEvent.click(screen.getByRole('button', { name: /^Done/ }))
    expect(screen.getByTestId('canvas-preview').textContent).toBe('false')
    fireEvent.click(button('Annotate'))
    await screen.findByTestId('annotation-bar')
    expect(previewSwitch().getAttribute('aria-checked')).toBe('false')
    expect(screen.getByTestId('canvas-editable').textContent).toBe('true')
  })
})

describe('the Page view', () => {
  it('says annotations are drawn on the Screenshot view, and opens it', async () => {
    useAppStore.getState().setActiveViewerTab('page')
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <CaptureViewer />
      </QueryClientProvider>
    )
    const note = await screen.findByTestId('page-view-annotations-note')
    expect(note.textContent).toContain('Annotations are drawn on the Screenshot view.')
    fireEvent.click(within(note).getByRole('button', { name: 'Open Screenshot' }))
    expect(useAppStore.getState().activeViewerTab).toBe('screenshot')
  })
})
