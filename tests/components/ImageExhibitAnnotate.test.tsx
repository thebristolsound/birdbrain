// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, act, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { toast } from 'sonner'
import type {
  AnnotationsBundle,
  AnnotationShape,
  CaptureAnnotations,
  Case,
  InventoryExhibitRow
} from '@shared/types'
import type { SaveAnnotationsParams } from '@shared/ipc'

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
    onDraftBegin?: (shape: AnnotationShape) => void
    onDraftCommit?: () => void
    scale: number
    panX: number
    panY: number
  }) => (
    <>
      <div
        data-testid={props.imageUrl ? 'editor-canvas' : 'layer-canvas'}
        data-view={`${props.scale} ${props.panX} ${props.panY}`}
      >
        {props.shapes.map((s) => s.id).join(',')}
      </div>
      {/* One drag, which the real canvas takes only while the editor says it is editable. */}
      {props.imageUrl && (
        <button
          disabled={!props.editable}
          onClick={() => {
            props.onDraftBegin!({ ...SAVED, id: 'box' } as AnnotationShape)
            props.onDraftCommit!()
          }}
        >
          draw box
        </button>
      )}
    </>
  )
}))

import { DataExplorer } from '@renderer/components/dashboard/cases/DataExplorer'
import { OWN_LAYER } from '@renderer/components/captures/annotation/memberLayers'
import {
  resetLayersStore,
  useLayersStore
} from '@renderer/components/captures/annotation/layersStore'
import { choosePin } from '@renderer/components/captures/annotation/openPin'
import { usePinFocusStore } from '@renderer/components/captures/annotation/pinFocusStore'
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
const getAnnotations = vi.fn()
const save = vi.fn()

// The layers the bridge would store, by Exhibit.
let layers: Map<string, CaptureAnnotations>

const storedLayer = (id: string, shapes: AnnotationShape[]): CaptureAnnotations => ({
  captureId: id,
  schemaVersion: 1,
  shapes,
  imageWidth: 400,
  imageHeight: 600,
  updatedAt: `save-${shapes.length}`,
  updatedBy: null
})

const bundleOf = (id: string): AnnotationsBundle => ({
  annotations: layers.get(id) ?? null,
  pins: [],
  // A pin deleted earlier: its number stays retired (#2538).
  deletedPins: id === 'img-a' ? [1] : []
})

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
  layers = new Map([['img-a', storedLayer('img-a', [SAVED])]])
  getAnnotations.mockReset().mockImplementation(async (id: string) => bundleOf(id))
  save.mockReset().mockImplementation(async ({ captureId, shapes }: SaveAnnotationsParams) => {
    layers.set(captureId, storedLayer(captureId, shapes))
    return layers.get(captureId)
  })
  fakeBridge({
    exhibits: {
      inventory: vi.fn(async () => ({ caseId: 'case1', rows: [CAPTURE_A, IMAGE, OTHER] })),
      readImage: vi.fn(async () => ({
        status: 'read' as const,
        dataUrl: 'data:image/jpeg;base64,AAAA'
      }))
    },
    cases: {
      get: vi.fn(async () => ({ id: 'case1', sharedAt: '2026-12-01T00:00:00Z' }) as Case)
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
      save,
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
  localStorage.clear()
  resetLayersStore()
})

function renderExplorer() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const view = render(
    <QueryClientProvider client={client}>
      <DataExplorer />
    </QueryClientProvider>
  )
  return { ...view, client }
}

// The screen opens on the Summary, which shows no table.
async function openFiles() {
  const node = await screen.findByTestId('data-tree-node-data-sources')
  fireEvent.click(within(node).getAllByRole('treeitem').at(-1)!)
}

// Selects the row and lets its picture load at 400 by 600, as the Image tab shows it.
async function showImage(id: string, name: string) {
  await openFiles()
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

  // From a pin note in Notes, or a pin note search result (#2540).
  it('opens the editor of an image it is asked for, whatever the table shows, and once', async () => {
    useAppStore.getState().openImageExhibit('img-b')
    const { unmount } = renderExplorer()
    expect(await screen.findByTestId('image-pins')).toBeTruthy()
    await waitFor(() => expect(getAnnotations).toHaveBeenCalledWith('img-b'))
    expect(useAppStore.getState().imageRequest).toBeNull()
    unmount()
    renderExplorer()
    await openFiles()
    expect(await screen.findByTestId('artifact-row-img-b')).toBeTruthy()
    expect(screen.queryByTestId('image-pins')).toBeNull()
  })

  // An image shows one person's annotations: this Operator's once they have drawn on it (#2540).
  it("opens the image with its annotations when the pin asked for is a member's, not shown there", async () => {
    choosePin({ captureId: 'img-a', onImage: true }, 'their-pin')
    renderExplorer()
    expect(await screen.findByTestId('image-pins')).toBeTruthy()
    await waitFor(() => expect(screen.getByTestId('editor-canvas').textContent).toBe('saved'))
    await waitFor(() => expect(usePinFocusStore.getState().request).toBeNull())
  })

  it('drops a request for an image this Case does not hold', async () => {
    useAppStore.getState().openImageExhibit('gone')
    renderExplorer()
    await openFiles()
    expect(await screen.findByTestId('artifact-row-img-b')).toBeTruthy()
    await waitFor(() => expect(useAppStore.getState().imageRequest).toBeNull())
    expect(screen.queryByTestId('image-pins')).toBeNull()
  })

  it('starts the editor with Annotate and with E, with every tool and no word of the report', async () => {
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
    expect(await pinsTab.findByPlaceholderText('Search pins on this image')).toBeTruthy()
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
      'Text label',
      'Free-draw',
      'Pin',
      'Redaction',
      'Hide annotations'
    ])
    expect(bar.textContent).not.toMatch(/report/i)
    // The report does not print the picture, so there is no report to preview.
    expect(screen.queryByRole('switch', { name: 'Preview report' })).toBeNull()
    expect(screen.getByTestId('annotating-header').textContent).not.toMatch(/report/i)

    // The report prints no uploaded image, so the tool says what a Working Copy does (#1195).
    press('x')
    expect(button('Redaction').getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByTestId('annotation-hint').textContent).toBe(
      'Drag over what a Working Copy should hide. The Case, a Case Archive and an Evidence Package keep the original.'
    )
    expect(bar.textContent).toContain('Redaction: hidden in a Working Copy only')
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

  // Nothing here can draw a box into a BMP for the export (#1195).
  it('says of a BMP that a Working Copy leaves the image out', async () => {
    window.birdbrain.exhibits.readImage = vi.fn(async () => ({
      status: 'read' as const,
      dataUrl: 'data:image/bmp;base64,AAAA'
    }))
    renderExplorer()
    await showImage('img-a', 'pier.jpg')
    await waitFor(() => expect(annotate().disabled).toBe(false))
    press('e')
    const bar = await screen.findByTestId('annotation-bar')
    await waitFor(() => expect(screen.getByTestId('editor-canvas').textContent).toBe('saved'))
    press('x')
    expect(screen.getByTestId('annotation-hint').textContent).toBe(
      'A Working Copy cannot hold a redacted BMP, so it leaves the image out. The Case, a Case Archive and an Evidence Package keep it.'
    )
    expect(bar.textContent).toContain('Redaction: leaves the image out of a Working Copy')
  })

  // The switches are kept for the whole Case, and Layers is on a Capture only (#2547): an image
  // that obeyed them would hide its annotations with nothing there to show them again.
  it("shows and edits this Operator's annotations when Layers has them switched off", async () => {
    useLayersStore.getState().setHidden('case1', OWN_LAYER, true)
    renderExplorer()
    await showImage('img-a', 'pier.jpg')
    await waitFor(() => expect(annotate().disabled).toBe(false))
    expect((await screen.findByTestId('layer-canvas')).textContent).toBe('saved')

    fireEvent.click(annotate())
    await waitFor(() => expect(screen.getByTestId('editor-canvas').textContent).toBe('saved'))
    press('r')
    expect(screen.getByRole('button', { name: 'Rectangle' }).getAttribute('aria-pressed')).toBe(
      'true'
    )
    expect(screen.queryByRole('tab', { name: /Layers/ })).toBeNull()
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

const button = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement
const drawn = () => screen.getByTestId('editor-canvas').textContent
const status = () => screen.getByTestId('annotation-save-status').textContent
const message = async () => (await screen.findByRole('alert')).querySelector('p')?.textContent
const stored = () => layers.get('img-a')!.shapes.map((shape) => shape.id)

// Longer than the 800 ms an unsaved canvas waits for its save.
const outwait = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 1000)))

async function openEditor() {
  renderExplorer()
  await showImage('img-a', 'pier.jpg')
  await waitFor(() => expect(annotate().disabled).toBe(false))
  press('e')
  await screen.findByText('draw box')
}

// #2562 and #2535 hold on an image as on a Capture: an edit made before the stored annotations
// load would be saved in place of them, and the header says whether a change is stored.
describe('loading and saving on an image Exhibit', () => {
  it('dims the tools and takes no edit until the stored annotations load', async () => {
    const answers: Array<() => void> = []
    getAnnotations.mockImplementation(
      (id: string) => new Promise((resolve) => answers.push(() => resolve(bundleOf(id))))
    )
    await openEditor()
    expect(button('Rectangle').disabled).toBe(true)
    // The Pins column is there already, so the picture does not move when the pins load.
    expect(screen.getByTestId('image-pins').textContent).toBe('')
    press('r')
    fireEvent.click(screen.getByText('draw box'))
    await outwait()
    expect(save).not.toHaveBeenCalled()
    expect(screen.queryByRole('alert')).toBeNull()

    await act(async () => answers.splice(0).forEach((answer) => answer()))
    await waitFor(() => expect(drawn()).toBe('saved'))
    expect(button('Rectangle').disabled).toBe(false)
    fireEvent.click(screen.getByText('draw box'))
    await waitFor(() => expect(stored()).toEqual(['saved', 'box']), { timeout: 3000 })
  })

  it('says when the stored annotations cannot be read, and reads them again on Retry now', async () => {
    getAnnotations.mockRejectedValue(new Error('database is locked'))
    await openEditor()
    expect(await message()).toBe(
      'Annotations not loaded. The stored ones are unchanged. Retry to see and edit them.'
    )
    fireEvent.click(screen.getByText('draw box'))
    await outwait()
    expect(save).not.toHaveBeenCalled()

    getAnnotations.mockImplementation(async (id: string) => bundleOf(id))
    fireEvent.click(button('Retry now'))
    await waitFor(() => expect(drawn()).toBe('saved'))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(button('Rectangle').disabled).toBe(false)
  })

  it('says so while reading too, where the picture would look as if it had none', async () => {
    getAnnotations.mockRejectedValue(new Error('database is locked'))
    renderExplorer()
    await showImage('img-a', 'pier.jpg')
    expect(await message()).toBe('Annotations not loaded. The saved annotations are not changed.')
    getAnnotations.mockImplementation(async (id: string) => bundleOf(id))
    fireEvent.click(button('Retry'))
    expect((await screen.findByTestId('layer-canvas')).textContent).toBe('saved')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('keeps the editor open when a sync puts a row above the image', async () => {
    const inventory = vi.fn(async () => ({ caseId: 'case1', rows: [IMAGE] }))
    window.birdbrain.exhibits.inventory = inventory as never
    const { client } = renderExplorer()
    await showImage('img-a', 'pier.jpg')
    await waitFor(() => expect(annotate().disabled).toBe(false))
    press('e')
    await screen.findByText('draw box')

    const first = { ...OTHER, exhibitNumber: 1, citation: '1' }
    inventory.mockResolvedValue({ caseId: 'case1', rows: [first, IMAGE] })
    const before = inventory.mock.calls.length
    // React Query tells the screen of the new rows on a timer, so wait one out as well.
    await act(async () => {
      await client.invalidateQueries()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(inventory.mock.calls.length).toBeGreaterThan(before)
    expect(screen.getByTestId('annotating-header').textContent).toContain('pier.jpg')
  })

  it('shows Saving… and then Saved, and stores the layer under the image', async () => {
    await openEditor()
    await waitFor(() => expect(drawn()).toBe('saved'))
    expect(status()).toBe('')
    fireEvent.click(screen.getByText('draw box'))
    expect(status()).toBe('Saving…')
    await waitFor(() => expect(status()).toBe('Saved'), { timeout: 3000 })
    expect(save).toHaveBeenCalledTimes(1)
    expect(save.mock.calls[0][0]).toMatchObject({
      captureId: 'img-a',
      imageWidth: 400,
      imageHeight: 600
    })
    expect(stored()).toEqual(['saved', 'box'])
  })

  it('holds Done, Back and Esc on a failed save, keeps the shapes, and lets go once Retry stores them', async () => {
    save.mockRejectedValueOnce(
      Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' })
    )
    await openEditor()
    await waitFor(() => expect(drawn()).toBe('saved'))
    fireEvent.click(screen.getByText('draw box'))
    expect(await message()).toBe('Not saved. The disk is full. Free some space, then retry.')
    expect(stored()).toEqual(['saved'])
    expect(drawn()).toBe('saved,box')
    expect(button(/^Done/).disabled).toBe(true)
    expect(button('Back').disabled).toBe(true)
    fireEvent.click(button('Back'))
    press('Escape')
    expect(screen.getByTestId('annotating-header')).toBeTruthy()

    fireEvent.click(button('Retry now'))
    await waitFor(() => expect(status()).toBe('Saved'))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(stored()).toEqual(['saved', 'box'])
    expect(button('Back').disabled).toBe(false)
    fireEvent.click(button(/^Done/))
    expect(screen.queryByTestId('annotating-header')).toBeNull()
  })
})
