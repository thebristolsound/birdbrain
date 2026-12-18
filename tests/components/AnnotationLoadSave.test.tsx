// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react'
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

// Holds every read from here on until the returned function is called, which answers each with
// what is stored then.
function holdReads() {
  const answers: Array<() => void> = []
  getAnnotations.mockImplementation(
    () => new Promise((resolve) => answers.push(() => resolve(bundle())))
  )
  return () => answers.splice(0).forEach((answer) => answer())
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

  it('stores nothing when a save fails, and keeps every shape on screen', async () => {
    save.mockRejectedValue(new Error('database is locked'))
    await openViewer()
    await waitFor(() => expect(drawn()).toEqual(['saved']))
    fireEvent.click(screen.getByText('draw box'))
    await waitFor(() => expect(save).toHaveBeenCalled(), { timeout: 3000 })
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 50)))
    expect(shapes).toEqual([STORED])
    expect(drawn()).toEqual(['saved', 'box'])
  })
})

// Longer than the 800 ms an unsaved canvas waits for its save, so an assertion that nothing was
// saved can fail.
const outwait = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 1000)))

// The banner's sentence, without its buttons.
const message = async () => (await screen.findByRole('alert')).querySelector('p')?.textContent

const LOAD_FAILED =
  'Annotations not loaded. The stored ones are unchanged. Retry to see and edit them.'

// #2562: an edit made before the stored annotations load would be saved in place of them.
describe('before the stored annotations have loaded', () => {
  it('dims the tools, shows no message, takes no edit and saves nothing', async () => {
    const answerReads = holdReads()
    await openViewer()
    expect(button('Rectangle').disabled).toBe(true)
    expect(button('Pin').disabled).toBe(true)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByTestId('annotation-hint')).toBeNull()

    fireEvent.click(screen.getByText('draw box'))
    fireEvent.click(screen.getByText('drop pin'))
    await outwait()
    expect(save).not.toHaveBeenCalled()
    expect(drawn()).toEqual([])

    answerReads()
    await waitFor(() => expect(drawn()).toEqual(['saved']))
    expect(button('Rectangle').disabled).toBe(false)
    fireEvent.click(screen.getByText('draw box'))
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1), { timeout: 3000 })
    expect(shapes).toEqual([STORED, BOX])
  })

  it('stores nothing when the Operator leaves the Screenshot tab first', async () => {
    const answerReads = holdReads()
    await openViewer()
    fireEvent.click(screen.getByText('draw box'))
    act(() => useAppStore.getState().setActiveViewerTab('text'))
    await outwait()
    answerReads()
    await outwait()
    expect(save).not.toHaveBeenCalled()
    expect(shapes).toEqual([STORED])
  })
})

describe('when the stored annotations cannot be loaded', () => {
  beforeEach(() => {
    getAnnotations.mockRejectedValue(new Error('database is locked'))
  })
  const readsSucceed = () => getAnnotations.mockImplementation(async () => bundle())

  it('says so, takes no edit and saves nothing over the stored layer', async () => {
    await openViewer()
    expect(await message()).toBe(LOAD_FAILED)
    expect(button('Rectangle').disabled).toBe(true)

    fireEvent.click(screen.getByText('draw box'))
    await outwait()
    expect(save).not.toHaveBeenCalled()
    expect(shapes).toEqual([STORED])
  })

  it('reads them again on Retry now, then lets the Operator edit', async () => {
    await openViewer()
    await screen.findByRole('alert')
    readsSucceed()
    const before = getAnnotations.mock.calls.length
    fireEvent.click(button('Retry now'))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(getAnnotations).toHaveBeenCalledTimes(before + 1)
    expect(drawn()).toEqual(['saved'])

    fireEvent.click(screen.getByText('draw box'))
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1), { timeout: 3000 })
    expect(shapes).toEqual([STORED, BOX])
  })

  it('keeps the message when the retry fails too', async () => {
    await openViewer()
    await screen.findByRole('alert')
    const before = getAnnotations.mock.calls.length
    fireEvent.click(button('Retry now'))
    await waitFor(() => expect(getAnnotations).toHaveBeenCalledTimes(before + 1))
    await waitFor(() => expect(button('Retry now').disabled).toBe(false))
    expect(await message()).toBe(LOAD_FAILED)
    expect(button('Rectangle').disabled).toBe(true)
  })

  it('copies what failed with Copy details', async () => {
    const writeText = vi.fn(async () => {})
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    await openViewer()
    await screen.findByRole('alert')
    fireEvent.click(button('Copy details'))
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1))
    const copied = String((writeText.mock.calls[0] as unknown[])[0])
    expect(copied).toContain('Annotations not loaded')
    expect(copied).toContain('Capture: cap1')
    expect(copied).toContain('Error: database is locked')
  })
})
