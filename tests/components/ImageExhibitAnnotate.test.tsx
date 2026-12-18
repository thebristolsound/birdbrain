// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, act, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { toast } from 'sonner'
import type { AnnotationShape, InventoryExhibitRow } from '@shared/types'

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ caseId: 'case1' }),
  useNavigate: () => vi.fn()
}))

// Konva draws to a canvas jsdom does not have. The stub shows what each canvas is handed: the
// reading layer over the picture, and the editor's, which draws the picture itself.
vi.mock('@renderer/components/captures/annotation/AnnotationCanvas', () => ({
  AnnotationCanvas: (props: {
    imageUrl?: string
    shapes: AnnotationShape[]
    editable?: boolean
    scale: number
    panX: number
    panY: number
  }) => (
    <div
      data-testid={props.imageUrl ? 'editor-canvas' : 'layer-canvas'}
      data-view={`${props.scale} ${props.panX} ${props.panY}`}
    >
      {props.shapes.map((s) => s.id).join(',')}
    </div>
  )
}))

import { DataExplorer } from '@renderer/components/dashboard/cases/DataExplorer'
import { useAppStore } from '@renderer/stores/appStore'
import { fakeBridge } from '../renderer/fakeBridge'
import { CAPTURE_A, CAPTURES } from '../renderer/dataFixtures'
import { stubMatchMedia } from './matchMediaStub'
import { stubResizeObserver } from './resizeObserverStub'

// An image Exhibit takes a Capture's annotations on the Data screen (#2552).

const IMAGE: InventoryExhibitRow = {
  ...CAPTURE_A,
  id: 'img-a',
  kind: 'image',
  origin: 'manual-upload',
  exhibitNumber: 3,
  citation: '3',
  name: 'pier.jpg',
  contentHash: 'ab'.repeat(32),
  path: 'case1/images/img-a.jpg'
}

const OTHER: InventoryExhibitRow = { ...IMAGE, id: 'img-b', name: 'dock.jpg' }

const SAVED: AnnotationShape = {
  kind: 'rect',
  id: 'saved',
  x: 10,
  y: 10,
  w: 50,
  h: 40,
  stroke: '#ef4444',
  strokeWidth: 3
}

let decode: () => Promise<unknown>

beforeEach(() => {
  // Reduced motion: what leaves the screen leaves at once.
  stubMatchMedia(true)
  stubResizeObserver()
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1000)
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(800)
  // The editor reads the picture's size from an Image of its own: 400 by 600 as shown.
  vi.stubGlobal(
    'Image',
    class {
      onload: (() => void) | null = null
      naturalWidth = 400
      naturalHeight = 600
      set src(_: string) {
        queueMicrotask(() => this.onload?.())
      }
    }
  )
  decode = vi.fn(async () => ({ image: { close: () => {} } }))
  vi.stubGlobal(
    'ImageDecoder',
    class {
      decode = () => decode()
      close = () => {}
    }
  )
  Object.assign(Uint8Array, { fromBase64: () => new Uint8Array() })
  const getAnnotations = vi.fn(async (id: string) => ({
    annotations:
      id === 'img-a'
        ? {
            captureId: id,
            schemaVersion: 1,
            shapes: [SAVED],
            imageWidth: 400,
            imageHeight: 600,
            updatedAt: 'save-1',
            updatedBy: null
          }
        : null,
    pins: [],
    // A pin deleted earlier: its number stays retired (#2538).
    deletedPins: id === 'img-a' ? [1] : []
  }))
  fakeBridge({
    exhibits: {
      inventory: vi.fn(async () => ({ caseId: 'case1', rows: [CAPTURE_A, IMAGE, OTHER] })),
      readImage: vi.fn(async () => ({
        status: 'read' as const,
        dataUrl: 'data:image/jpeg;base64,AAAA'
      }))
    },
    captures: { list: vi.fn(async () => CAPTURES), getContent: vi.fn(async () => null) },
    selectors: {
      list: vi.fn(async () => []),
      matchCounts: vi.fn(async () => ({})),
      matchingCaptures: vi.fn(async () => [])
    },
    manifest: {
      snapshot: vi.fn(async () => ({
        caseId: 'case1',
        entries: [],
        chain: { valid: true },
        signers: [],
        head: null,
        citationRule: { prefixed: false, localMemberCode: null }
      }))
    },
    extractedData: { categories: vi.fn(async () => []) },
    annotations: {
      get: getAnnotations,
      save: vi.fn(async () => null),
      upsertPin: vi.fn(),
      deletePin: vi.fn(),
      restorePin: vi.fn()
    }
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  toast.dismiss()
})

function renderExplorer() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <DataExplorer />
    </QueryClientProvider>
  )
}

// Selects the row and lets its picture load at 400 by 600, as the Image tab shows it.
async function showImage(id: string, name: string) {
  fireEvent.click(await screen.findByTestId(`artifact-row-${id}`))
  await loadPicture(name)
}

async function loadPicture(name: string) {
  const img = (await screen.findByAltText(name)) as HTMLImageElement
  Object.defineProperty(img, 'naturalWidth', { value: 400 })
  Object.defineProperty(img, 'naturalHeight', { value: 600 })
  await act(async () => {
    fireEvent.load(img)
  })
}

const annotate = () => screen.getByTestId('annotate-button') as HTMLButtonElement
const press = (key: string, init: Partial<KeyboardEventInit> = {}) =>
  fireEvent.keyDown(window, { key, ...init })

describe('an image Exhibit on the Data screen (#2552)', () => {
  it('shows its stored layer over the picture, moving with it, and hides it with the eye and Shift+A', async () => {
    renderExplorer()
    await showImage('img-a', 'pier.jpg')
    await waitFor(() => expect(annotate().disabled).toBe(false))
    const layer = await screen.findByTestId('layer-canvas')
    expect(layer.textContent).toBe('saved')
    // Where the Image tab draws the picture: it fits the 1000 by 800 viewer at 100%, in the
    // middle both ways.
    expect(layer.dataset.view).toBe('1 300 100')

    fireEvent.click(screen.getByRole('button', { name: 'Hide annotations' }))
    expect(screen.queryByTestId('layer-canvas')).toBeNull()
    press('A', { shiftKey: true })
    expect((await screen.findByTestId('layer-canvas')).textContent).toBe('saved')
    press('A', { shiftKey: true })
    expect(screen.queryByTestId('layer-canvas')).toBeNull()

    // Another image opens with its own shown.
    await showImage('img-b', 'dock.jpg')
    expect(screen.getByRole('button', { name: 'Hide annotations' })).toBeTruthy()
  })

  it('starts the editor with Annotate and with E, without the Redaction tool or its key', async () => {
    renderExplorer()
    await showImage('img-a', 'pier.jpg')
    await waitFor(() => expect(annotate().disabled).toBe(false))

    press('e')
    const bar = await screen.findByTestId('annotation-bar')
    expect(screen.getByTestId('annotating-header').textContent).toContain('pier.jpg')
    // The editor takes the table's and the strip's place.
    expect(screen.queryByTestId('artifact-tabs')).toBeNull()
    expect((await screen.findByTestId('editor-canvas')).textContent).toBe('saved')
    // The Capture's Pins tab, beside the editor, for this image.
    const pinsTab = within(await screen.findByTestId('image-pins'))
    expect(pinsTab.getByPlaceholderText('Search pins on this image')).toBeTruthy()
    expect(pinsTab.getByTestId('pins-tab-deleted').textContent).toBe(
      'Pin 1 deleted. Numbers are never reused.'
    )
    const tools = [...bar.querySelectorAll('button[aria-pressed]')].map((b) =>
      b.getAttribute('aria-label')
    )
    expect(tools).toEqual([
      'Hand',
      'Select',
      'Rectangle',
      'Arrow',
      'Highlight',
      'Pin',
      'Hide annotations'
    ])
    expect(bar.textContent).not.toMatch(/report/i)
    // The report does not print the picture, so there is no report to preview.
    expect(screen.queryByRole('switch', { name: 'Preview report' })).toBeNull()
    expect(screen.getByTestId('annotating-header').textContent).not.toMatch(/report/i)

    press('r')
    press('x')
    expect(screen.getByRole('button', { name: 'Rectangle' }).getAttribute('aria-pressed')).toBe(
      'true'
    )
    expect(screen.queryByTestId('annotation-eye-nudge')).toBeNull()

    // At Fit in the middle: a 400 by 600 picture is narrower than the viewer, so at 100%.
    await waitFor(() => expect(screen.getByTestId('editor-canvas').dataset.view).toMatch(/^1 300 /))

    fireEvent.click(screen.getByRole('button', { name: /Done/ }))
    expect(screen.queryByTestId('annotation-bar')).toBeNull()
    expect(await screen.findByTestId('artifact-tabs')).toBeTruthy()

    await loadPicture('pier.jpg')
    await waitFor(() => expect(annotate().disabled).toBe(false))
    fireEvent.click(annotate())
    expect(await screen.findByTestId('annotation-bar')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.queryByTestId('annotation-bar')).toBeNull()
  })

  it('leaves E and Shift+A to an open dialog, as a Capture does', async () => {
    renderExplorer()
    await showImage('img-a', 'pier.jpg')
    await waitFor(() => expect(annotate().disabled).toBe(false))
    expect((await screen.findByTestId('layer-canvas')).textContent).toBe('saved')
    act(() => useAppStore.setState({ openDialogCount: 1 }))
    try {
      press('e')
      press('A', { shiftKey: true })
      expect(screen.queryByTestId('annotation-bar')).toBeNull()
      expect(screen.getByTestId('layer-canvas').textContent).toBe('saved')
    } finally {
      act(() => useAppStore.setState({ openDialogCount: 0 }))
    }
    press('e')
    expect(await screen.findByTestId('annotation-bar')).toBeTruthy()
  })

  it('keeps Annotate and E back until the picture decodes in full', async () => {
    decode = vi.fn(async () => {
      throw new Error('cut short')
    })
    renderExplorer()
    await showImage('img-a', 'pier.jpg')
    expect(await screen.findByTestId('image-tab-incomplete')).toBeTruthy()
    expect(annotate().disabled).toBe(true)
    press('e')
    expect(screen.queryByTestId('annotating-header')).toBeNull()
  })

  it('leaves the editor when the stored file no longer reads as an image', async () => {
    renderExplorer()
    await showImage('img-a', 'pier.jpg')
    await waitFor(() => expect(annotate().disabled).toBe(false))
    window.birdbrain.exhibits.readImage = vi.fn(async () => ({
      status: 'refused' as const,
      refusal: { reason: 'missing' as const, path: 'case1/images/img-a.jpg' }
    }))
    press('e')
    expect(await screen.findByTestId('artifact-tabs')).toBeTruthy()
    expect(screen.queryByTestId('annotation-bar')).toBeNull()
  })
})
