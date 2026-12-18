// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, within, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { toast } from 'sonner'
import type { AnnotationShape, AnnotationsBundle, Capture } from '@shared/types'
import type { SaveAnnotationsParams } from '@shared/ipc'

const navigate = vi.hoisted(() => vi.fn())
vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ caseId: 'case1' }),
  useNavigate: () => navigate
}))

// Konva draws to a canvas jsdom does not have. The stub has one control per gesture, and like the
// real canvas it takes none while the editor says it is not editable; the viewer, its toolbar,
// the editor and its history are the real ones.
vi.mock('@renderer/components/captures/annotation/AnnotationCanvas', () => ({
  AnnotationCanvas: (props: {
    shapes: AnnotationShape[]
    editable?: boolean
    onPinDrop: (x: number, y: number) => void
    draft?: AnnotationShape | null
    selectedIds?: string[]
    onDraftBegin: (shape: AnnotationShape) => void
    onDraftCommit: () => void
    members?: MemberLayerView[]
    onLabelFinish?: (text: string) => void
    onSelect?: (ids: string[]) => void
    onMemberPress?: (member: MemberLayerView, shape: AnnotationShape) => void
  }) => (
    <div>
      {props.members?.flatMap((m) =>
        m.shapes.map((s) => (
          <button
            key={s.id}
            data-testid="canvas-member-shape"
            onClick={() => props.onMemberPress?.(m, s)}
          >
            {s.id}
          </button>
        ))
      )}
      <button
        disabled={!props.editable}
        onClick={() =>
          props.onDraftBegin({
            kind: 'label',
            id: 'label',
            x: 5,
            y: 6,
            text: '',
            color: '#ef4444',
            size: 'M'
          })
        }
      >
        open label
      </button>
      <button onClick={() => props.onLabelFinish?.('Gate 4')}>finish label</button>
      <button onClick={() => props.onSelect?.(['saved'])}>select saved</button>
      {props.draft && <span data-testid="canvas-draft">{props.draft.id}</span>}
      <span data-testid="canvas-selected">{props.selectedIds?.join(' ')}</span>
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
import { RETRY_MS } from '@renderer/components/captures/annotation/useLayerAutosave'
import { queryClient as appQueryClient } from '@renderer/lib/queryClient'
import { notify } from '@renderer/lib/notify'
import { queryKeys } from '@renderer/lib/api/keys'
import { refetchAnnotationsAfterSync } from '@renderer/lib/api/annotations'
import { useAppStore } from '@renderer/stores/appStore'
import { fakeBridge } from '../renderer/fakeBridge'
import { stubMatchMedia } from './matchMediaStub'
import { stubResizeObserver } from './resizeObserverStub'
import type { MemberLayerView } from '@renderer/components/captures/annotation/memberLayers'
import {
  resetLayersStore,
  useLayersStore
} from '@renderer/components/captures/annotation/layersStore'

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
let upsertPin: ReturnType<typeof vi.fn>
// The Case's Captures, in list order.
let captureList: Capture[]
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
    pins: [],
    deletedPins: []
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
  captureList = [capture]
  navigate.mockReset()
  getAnnotations.mockReset().mockImplementation(async () => bundle())
  save = vi.fn(async (params: SaveAnnotationsParams) => storeLayer(params))
  upsertPin = vi.fn(async () => {
    throw new Error('no pin is stored in this test')
  })
  fakeBridge({
    captures: { list: vi.fn(async () => captureList), getContent: vi.fn(async () => 'AAAA') },
    annotations: {
      get: getAnnotations,
      save,
      upsertPin,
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
  appQueryClient.clear()
})

const button = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement
const drawn = () => screen.queryAllByTestId('canvas-shape').map((el) => el.textContent)

// Opens the viewer on the Capture and starts annotating. `app` uses the app's own client, whose
// failed mutations toast.
async function openViewer({ app = false } = {}) {
  const client = app
    ? appQueryClient
    : new QueryClient({ defaultOptions: { queries: { retry: false } } })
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
    expect(button('Text label').disabled).toBe(true)
    expect(button('Free-draw').disabled).toBe(true)
    expect(screen.getByText<HTMLButtonElement>('open label').disabled).toBe(true)
    for (const key of ['t', 'd']) fireEvent.keyDown(window, { key })
    expect(button('Text label').getAttribute('aria-pressed')).toBe('false')
    expect(button('Free-draw').getAttribute('aria-pressed')).toBe('false')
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

  // The preview would draw an empty layer under a tooltip that names the report.
  it('keeps the Preview report off until the stored annotations load', async () => {
    const answerReads = holdReads()
    await openViewer()
    const preview = () =>
      screen.getByRole('switch', { name: 'Preview report' }) as HTMLButtonElement
    expect(preview().disabled).toBe(true)
    fireEvent.click(preview())
    expect(preview().getAttribute('aria-checked')).toBe('false')

    answerReads()
    await waitFor(() => expect(drawn()).toEqual(['saved']))
    expect(preview().disabled).toBe(false)
    fireEvent.click(preview())
    expect(preview().getAttribute('aria-checked')).toBe('true')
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

// A refusal as the bridge rebuilds it: main's message and code.
const refusal = (code: string, message = 'refused') => Object.assign(new Error(message), { code })
const status = () => screen.getByTestId('annotation-save-status').textContent
const done = () => button(/^Done/)

// Draws a box on the loaded Capture, which starts the 800 ms wait for its save.
async function drawBox() {
  await waitFor(() => expect(drawn()).toEqual(['saved']))
  fireEvent.click(screen.getByText('draw box'))
}

const READ_ONLY = "Not saved. Birdbrain's data folder is read-only. Retrying every 30 seconds."
const DISK_FULL = 'Not saved. The disk is full. Free some space, then retry.'

// #2535: see whether annotations are saved, and retry a failed save.
describe('the save state in the header', () => {
  it('shows nothing before a change, Saving… while it is saved, then Saved', async () => {
    let finish = () => {}
    save.mockImplementationOnce(
      (params: SaveAnnotationsParams) =>
        new Promise((resolve) => {
          finish = () => resolve(storeLayer(params))
        })
    )
    await openViewer()
    expect(status()).toBe('')
    await drawBox()
    expect(status()).toBe('Saving…')
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1), { timeout: 3000 })
    expect(status()).toBe('Saving…')
    act(() => finish())
    await waitFor(() => expect(status()).toBe('Saved'))
    expect(shapes).toEqual([STORED, BOX])
  })
})

describe('a pin whose record is slow to save', () => {
  it('leaves a label opened meanwhile open, and both are kept', async () => {
    let answer = () => {}
    upsertPin.mockImplementation(
      ({ id }: { id: string }) =>
        new Promise((resolve) => {
          answer = () => resolve({ id, captureId: 'cap1', number: 1, body: '' })
        })
    )
    await openViewer()
    await waitFor(() => expect(drawn()).toEqual(['saved']))
    fireEvent.click(screen.getByText('drop pin'))
    await waitFor(() => expect(upsertPin).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByText('open label'))
    await act(async () => answer())
    await waitFor(() => expect(drawn()).toHaveLength(2))
    expect(screen.getByTestId('canvas-draft').textContent).toBe('label')
    fireEvent.click(screen.getByText('finish label'))
    expect(drawn()).toEqual(['saved', expect.any(String), 'label'])
    await waitFor(() => expect(shapes.map((s) => s.kind)).toEqual(['redact', 'pin', 'label']), {
      timeout: 3000
    })
  })
})

describe('a save that fails', () => {
  it.each([
    { code: 'SQLITE_READONLY', text: READ_ONLY, actions: ['Retry now', 'Copy details'] },
    { code: 'SQLITE_READONLY_DIRECTORY', text: READ_ONLY, actions: ['Retry now', 'Copy details'] },
    { code: 'SQLITE_FULL', text: DISK_FULL, actions: ['Retry now'] }
  ])(
    'on $code says Not saved with Retry, gives the reason, and keeps every annotation',
    async ({ code, text, actions }) => {
      save.mockRejectedValue(refusal(code))
      await openViewer()
      await drawBox()
      expect(await message()).toBe(text)
      const banner = screen.getByRole('alert')
      expect([...banner.querySelectorAll('button')].map((b) => b.textContent)).toEqual(actions)
      // After the 200 ms fade of Saving….
      await waitFor(() => expect(status()).toBe('Not savedRetry'))
      expect(drawn()).toEqual(['saved', 'box'])
      expect(shapes).toEqual([STORED])
    }
  )

  it('keeps a label open while a save fails, and stores it with its text on Retry', async () => {
    save.mockRejectedValue(refusal('SQLITE_FULL'))
    await openViewer()
    await drawBox()
    fireEvent.click(screen.getByText('open label'))
    expect(await message()).toBe(DISK_FULL)
    expect(screen.getByTestId('canvas-draft').textContent).toBe('label')
    fireEvent.click(screen.getByText('finish label'))
    expect(drawn()).toEqual(['saved', 'box', 'label'])
    save.mockImplementation(async (params: SaveAnnotationsParams) => storeLayer(params))
    const sent = save.mock.calls.length
    fireEvent.click(button('Retry now'))
    // Sent by Retry, well inside the 800 ms the finished label would wait for its own save.
    await waitFor(() => expect(save).toHaveBeenCalledTimes(sent + 1), { timeout: 400 })
    expect(shapes.at(-1)).toMatchObject({ kind: 'label', id: 'label', text: 'Gate 4' })
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  })

  it('names no reason it cannot tell, and still retries', async () => {
    save.mockRejectedValue(new Error('database is locked'))
    await openViewer()
    await drawBox()
    expect(await message()).toBe('Not saved. Retrying every 30 seconds.')
  })

  it.each([
    { control: 'Retry now', press: () => fireEvent.click(button('Retry now')) },
    {
      control: 'the header Retry',
      press: async () => fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    }
  ])('tries again at once with $control, then shows Saved', async ({ press }) => {
    save.mockRejectedValueOnce(refusal('SQLITE_FULL'))
    await openViewer()
    await drawBox()
    await screen.findByRole('alert')
    await press()
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    await waitFor(() => expect(status()).toBe('Saved'))
    expect(save).toHaveBeenCalledTimes(2)
    expect(shapes).toEqual([STORED, BOX])
  })

  it('tries again every 30 seconds with no further change, until a save succeeds', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] })
    save.mockRejectedValue(refusal('SQLITE_READONLY'))
    await openViewer()
    await drawBox()
    await screen.findByRole('alert')
    expect(save).toHaveBeenCalledTimes(1)

    await act(async () => vi.advanceTimersByTime(RETRY_MS - 1000))
    expect(save).toHaveBeenCalledTimes(1)
    await act(async () => vi.advanceTimersByTime(1000))
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2))
    await act(async () => vi.advanceTimersByTime(RETRY_MS))
    await waitFor(() => expect(save).toHaveBeenCalledTimes(3))
    expect(await message()).toBe(READ_ONLY)

    save.mockImplementation(async (params: SaveAnnotationsParams) => storeLayer(params))
    await act(async () => vi.advanceTimersByTime(RETRY_MS))
    await waitFor(() => expect(status()).toBe('Saved'))
    expect(shapes).toEqual([STORED, BOX])
    await act(async () => vi.advanceTimersByTime(RETRY_MS * 3))
    expect(save).toHaveBeenCalledTimes(4)
  })

  it('dims Done and keeps Esc from leaving until a save succeeds', async () => {
    save.mockRejectedValueOnce(refusal('SQLITE_FULL'))
    await openViewer()
    await drawBox()
    await screen.findByRole('alert')
    expect(done().disabled).toBe(true)
    expect(screen.getByText('Waiting to save')).toBeDefined()
    fireEvent.click(done())
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.getByTestId('annotating-header')).toBeDefined()
    expect(useAppStore.getState().annotating).toBe(true)

    fireEvent.click(button('Retry now'))
    await waitFor(() => expect(done().disabled).toBe(false))
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(useAppStore.getState().annotating).toBe(false))
  })

  it('keeps Done dimmed and the banner up while a retry is unanswered', async () => {
    let answer = () => {}
    save.mockRejectedValueOnce(refusal('SQLITE_FULL')).mockImplementationOnce(
      (params: SaveAnnotationsParams) =>
        new Promise((resolve) => {
          answer = () => resolve(storeLayer(params))
        })
    )
    await openViewer()
    await drawBox()
    await screen.findByRole('alert')
    fireEvent.click(button('Retry now'))
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2))
    expect(done().disabled).toBe(true)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(useAppStore.getState().annotating).toBe(true)
    expect(screen.getByRole('alert')).toBeDefined()

    await act(async () => answer())
    await waitFor(() => expect(done().disabled).toBe(false))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('shows its banner rather than a toast', async () => {
    const toast = vi.spyOn(notify, 'error')
    save.mockRejectedValue(refusal('SQLITE_FULL'))
    await openViewer({ app: true })
    await drawBox()
    await screen.findByRole('alert')
    await outwait()
    expect(toast).not.toHaveBeenCalled()
  })
})

// #2546 and #2547: another member's annotations arrive in the same read, and are no part of the
// layer this installation saves.
describe("beside another member's annotations", () => {
  const THEIRS: AnnotationShape = { ...STORED, id: 'theirs' }
  let theirs: AnnotationShape[]
  const withMember = (): AnnotationsBundle => ({
    ...bundle(),
    others: [
      {
        authorInstallationId: 'B',
        authorName: 'B Member',
        authorHue: 1,
        leftAt: null,
        verified: true,
        hasLayer: true,
        layer: { ...storedLayer(), shapes: theirs, updatedAt: `theirs-${theirs.length}` },
        pins: [],
        deletedPins: []
      }
    ]
  })
  const storedLayer = () => bundle().annotations!
  const theirsDrawn = () =>
    screen.queryAllByTestId('canvas-member-shape').map((el) => el.textContent)
  const switchOff = (id: string, off = true) =>
    act(() => useLayersStore.getState().setHidden('case1', id, off))

  beforeEach(() => {
    // A toast an earlier test left would stand in the hint's place.
    toast.dismiss()
    theirs = [THEIRS]
    getAnnotations.mockImplementation(async () => withMember())
    ;(window.birdbrain as { cases: unknown }).cases = {
      get: vi.fn(async () => ({ id: 'case1', name: 'Case', sharedAt: '2026-12-10T00:00:00.000Z' }))
    }
  })
  afterEach(() => {
    localStorage.clear()
    resetLayersStore()
  })

  it('draws theirs only once the stored layer loads, with the tools locked until then', async () => {
    const answers: Array<() => void> = []
    getAnnotations.mockImplementation(
      () => new Promise((resolve) => answers.push(() => resolve(withMember())))
    )
    await openViewer()
    expect(button('Rectangle').disabled).toBe(true)
    expect(theirsDrawn()).toEqual([])
    answers.splice(0).forEach((answer) => answer())
    await waitFor(() => expect(theirsDrawn()).toEqual(['theirs']))
    expect(drawn()).toEqual(['saved'])
    expect(button('Rectangle').disabled).toBe(false)
  })

  it('counts neither a change of theirs nor a switch in Layers as a change to save', async () => {
    const { client } = await openViewer()
    await waitFor(() => expect(theirsDrawn()).toEqual(['theirs']))
    theirs = [THEIRS, { ...THEIRS, id: 'theirs-2' }]
    await act(() => client.invalidateQueries({ queryKey: queryKeys.annotations('cap1') }))
    await waitFor(() => expect(theirsDrawn()).toEqual(['theirs', 'theirs-2']))
    switchOff('B')
    switchOff('own')
    await outwait()
    expect(status()).toBe('')
    expect(save).not.toHaveBeenCalled()
  })

  it('shows what a sync round brings, and puts no stored layer over a save in flight', async () => {
    const { client } = await openViewer()
    await waitFor(() => expect(theirsDrawn()).toEqual(['theirs']))
    theirs = [THEIRS, { ...THEIRS, id: 'theirs-2' }]
    act(() => refetchAnnotationsAfterSync(client))
    await waitFor(() => expect(theirsDrawn()).toEqual(['theirs', 'theirs-2']))

    let answer = () => {}
    save.mockImplementation(
      (params: SaveAnnotationsParams) =>
        new Promise((resolve) => (answer = () => resolve(storeLayer(params))))
    )
    fireEvent.click(screen.getByText('draw box'))
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1), { timeout: 3000 })
    theirs = [THEIRS]
    const reads = getAnnotations.mock.calls.length
    await act(async () => refetchAnnotationsAfterSync(client))
    expect(getAnnotations).toHaveBeenCalledTimes(reads)
    expect(drawn()).toEqual(['saved', 'box'])
    // The answer reads again, and so shows what that round brought.
    await act(async () => answer())
    await waitFor(() => expect(theirsDrawn()).toEqual(['theirs']))
    expect(drawn()).toEqual(['saved', 'box'])
  })

  it('says only they can change theirs at once, above the Undo of a delete', async () => {
    await openViewer()
    await waitFor(() => expect(theirsDrawn()).toEqual(['theirs']))
    fireEvent.click(screen.getByText('select saved'))
    fireEvent.click(button('Delete selected shape'))
    fireEvent.click(screen.getByText('theirs'))
    const message = screen.getByTestId('annotation-read-only-toast')
    const undo = screen.getByTestId('annotation-delete-toast')
    expect(message.textContent).toContain('Only B Member can change this.')
    const bottom = (el: HTMLElement) => parseFloat(el.parentElement!.style.bottom)
    expect(bottom(message) - bottom(undo)).toBe(46)
    fireEvent.click(within(undo).getByRole('button', { name: /^Undo/ }))
    await waitFor(() => expect(drawn()).toEqual(['saved']))
  })

  it("saves this installation's annotations alone, and keeps theirs on screen", async () => {
    await openViewer()
    await waitFor(() => expect(theirsDrawn()).toEqual(['theirs']))
    fireEvent.click(screen.getByText('draw box'))
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1), { timeout: 3000 })
    expect(save.mock.calls[0][0].shapes).toEqual([STORED, BOX])
    await waitFor(() => expect(status()).toBe('Saved'))
    expect(theirsDrawn()).toEqual(['theirs'])
  })

  it("dims the drawing tools while this Operator's own are off, and points at Layers", async () => {
    await openViewer()
    await waitFor(() => expect(drawn()).toEqual(['saved']))
    fireEvent.click(button('Rectangle'))
    switchOff('own')
    await waitFor(() => expect(drawn()).toEqual([]))
    expect(theirsDrawn()).toEqual(['theirs'])
    expect(button('Select').getAttribute('aria-pressed')).toBe('true')
    expect(button('Rectangle').getAttribute('aria-disabled')).toBe('true')
    expect(screen.getByTestId('annotation-hint').textContent).toBe(
      'Your annotations are off in Layers'
    )
    fireEvent.click(button('Rectangle'))
    expect(button('Rectangle').getAttribute('aria-pressed')).toBe('false')
    expect(useLayersStore.getState().tab).toBe('layers')
    switchOff('own', false)
    await waitFor(() => expect(drawn()).toEqual(['saved']))
    expect(button('Rectangle').getAttribute('aria-disabled')).toBeNull()
  })

  it("lets go of the selection and of what is half drawn when this Operator's own go off", async () => {
    await openViewer()
    await waitFor(() => expect(drawn()).toEqual(['saved']))
    const selected = () => screen.getByTestId('canvas-selected').textContent
    for (const start of ['select saved', 'open label']) {
      fireEvent.click(screen.getByText(start))
      expect([selected(), screen.queryByTestId('canvas-draft')?.textContent ?? '']).toContain(
        start === 'select saved' ? 'saved' : 'label'
      )
      switchOff('own')
      await waitFor(() => expect(drawn()).toEqual([]))
      switchOff('own', false)
      await waitFor(() => expect(drawn()).toEqual(['saved']))
      expect(selected()).toBe('')
      expect(screen.queryByTestId('canvas-draft')).toBeNull()
    }
  })
})

describe('a Capture another member deletes while it is annotated', () => {
  // A sync round takes the Capture out of the Case's list.
  async function deleteFromList(view: Awaited<ReturnType<typeof openViewer>>) {
    captureList = []
    await act(() => view.client.invalidateQueries({ queryKey: queryKeys.captures('case1') }))
  }

  // The Operator draws a box, and the Capture is deleted before its save is sent.
  async function deleteWhileOpen() {
    save.mockRejectedValue(refusal('CAPTURE_DELETED', 'R. Vance'))
    const view = await openViewer()
    await drawBox()
    await deleteFromList(view)
    return view
  }

  it('stays open, names the member, and offers the Notes screen', async () => {
    await deleteWhileOpen()
    expect(await message()).toBe('Not saved. R. Vance deleted this Capture.')
    await waitFor(() => expect(status()).toBe('Not saved'))
    expect(drawn()).toEqual(['saved', 'box'])

    fireEvent.click(button('Open Notes'))
    expect(navigate).toHaveBeenCalledWith({
      to: '/cases/$caseId/notes',
      params: { caseId: 'case1' }
    })
    expect(useAppStore.getState().annotating).toBe(false)
  })

  it('says it was deleted when no other member is named', async () => {
    save.mockRejectedValue(refusal('CAPTURE_DELETED', ''))
    await openViewer()
    await drawBox()
    expect(await message()).toBe('Not saved. This Capture was deleted.')
  })

  it('closes as it does when not annotated, with nothing waiting to be stored', async () => {
    const view = await openViewer()
    await waitFor(() => expect(drawn()).toEqual(['saved']))
    await deleteFromList(view)
    await waitFor(() => expect(useAppStore.getState().annotating).toBe(false))
    expect(screen.queryByTestId('annotating-header')).toBeNull()
    expect(save).not.toHaveBeenCalled()
  })

  it('does not try again, after another change, or when the editor goes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] })
    const view = await deleteWhileOpen()
    await screen.findByRole('alert')
    await act(async () => vi.advanceTimersByTime(RETRY_MS * 2))
    fireEvent.click(screen.getByText('draw box'))
    await act(async () => vi.advanceTimersByTime(RETRY_MS * 2))
    expect(save).toHaveBeenCalledTimes(1)
    view.unmount()
    expect(save).toHaveBeenCalledTimes(1)
  })
})

describe('leaving with a change that is not stored', () => {
  // What the page sees when the window closes, reloads or the app quits: an unload it may refuse,
  // then the page going. Returns the first, to read whether anything refused it.
  const closeWindow = () => {
    const unload = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(unload)
    window.dispatchEvent(new Event('pagehide'))
    return unload
  }

  it('sends it once when the window closes, and holds nothing', async () => {
    await openViewer()
    await drawBox()
    expect(closeWindow().defaultPrevented).toBe(false)
    expect(save).toHaveBeenCalledTimes(1)
    expect(save.mock.calls[0][0]).toMatchObject({ captureId: 'cap1', shapes: [STORED, BOX] })
  })

  it('holds no quit or reload while a save has failed, and sends the change once', async () => {
    save.mockRejectedValue(refusal('SQLITE_FULL'))
    await openViewer()
    await drawBox()
    await screen.findByRole('alert')
    expect(save).toHaveBeenCalledTimes(1)
    expect(closeWindow().defaultPrevented).toBe(false)
    expect(save).toHaveBeenCalledTimes(2)
    expect(save.mock.calls[1][0]).toMatchObject({ captureId: 'cap1', shapes: [STORED, BOX] })
  })

  it('lets the window close with nothing to save', async () => {
    await openViewer()
    await waitFor(() => expect(drawn()).toEqual(['saved']))
    expect(closeWindow().defaultPrevented).toBe(false)
    expect(save).not.toHaveBeenCalled()
  })

  it('toasts when the save sent on moving to another Capture fails', async () => {
    const toast = vi.spyOn(notify, 'error')
    captureList = [capture, { ...capture, id: 'cap2', title: 'Second page' }]
    save.mockRejectedValue(refusal('SQLITE_FULL'))
    await openViewer({ app: true })
    await drawBox()
    act(() => useAppStore.getState().selectCapture('cap2'))
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1), { timeout: 300 })
    expect(save.mock.calls[0][0]).toMatchObject({ captureId: 'cap1', shapes: [STORED, BOX] })
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith("Couldn't save annotations.", expect.anything())
    )
  })
})
