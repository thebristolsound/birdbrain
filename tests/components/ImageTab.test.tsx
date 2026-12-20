// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach, type Mock } from 'vitest'
import { render, screen, fireEvent, cleanup, act, waitFor } from '@testing-library/react'
import { ImageTab, MAX_SHOWN_PIXELS, refusalSentence } from '@renderer/components/data/ImageTab'

// The Image tab's picture (#2551) in a viewer 900 by 400. jsdom decodes nothing and lays out
// nothing, so the sizes and the decoder's answer are given here; e2e/image-exhibit.spec.ts reads
// real files.

const room = { width: 900, height: 400 }
let resized: () => void
let decode: Mock<(options: unknown) => Promise<{ image: { close: () => void } }>>
const closed = vi.fn()

class ResizeObserverStub {
  constructor(callback: () => void) {
    resized = callback
  }
  observe() {}
  disconnect() {}
}

class ImageDecoderStub {
  static made: { type: string; data: Uint8Array }[] = []
  constructor(init: { type: string; data: Uint8Array }) {
    ImageDecoderStub.made.push(init)
  }
  decode = (options: unknown) => decode(options)
  close = closed
}

const DATA_URL = `data:image/png;base64,${btoa('picture')}`

beforeEach(() => {
  Object.assign(room, { width: 900, height: 400 })
  ImageDecoderStub.made = []
  closed.mockClear()
  decode = vi.fn(async () => ({ image: { close: closed } }))
  vi.stubGlobal('ResizeObserver', ResizeObserverStub)
  vi.stubGlobal('ImageDecoder', ImageDecoderStub)
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => room.width)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => room.height)
  HTMLElement.prototype.setPointerCapture = vi.fn()
  Object.assign(Uint8Array, {
    fromBase64: (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0))
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function show(width: number, height: number) {
  render(<ImageTab name="dock.png" result={{ status: 'read', dataUrl: DATA_URL }} />)
  const img = screen.getByAltText('dock.png') as HTMLImageElement
  Object.defineProperty(img, 'naturalWidth', { value: width })
  Object.defineProperty(img, 'naturalHeight', { value: height })
  await act(async () => {
    fireEvent.load(img)
  })
  return img
}

// Where the picture is drawn in the viewer, to a thousandth of a pixel.
function placed() {
  const { style } = screen.getByAltText('dock.png')
  const [x, y] = style.transform.match(/-?[\d.]+(?=px)/g)!.map(Number)
  const round = (n: number) => Math.round(n * 1000) / 1000
  return {
    x: round(x),
    y: round(y),
    width: round(parseFloat(style.width)),
    height: round(parseFloat(style.height))
  }
}

const percent = () => screen.getByTestId('image-tab-scale').textContent
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const surface = () => screen.getByTestId('image-tab-surface')

describe('ImageTab', () => {
  it('fits a wide, a tall and a small image to both sides, in the middle', async () => {
    const fits: [number, number, ReturnType<typeof placed>][] = [
      [1800, 400, { x: 0, y: 100, width: 900, height: 200 }],
      [700, 2800, { x: 400, y: 0, width: 100, height: 400 }],
      // Never enlarged.
      [300, 200, { x: 300, y: 100, width: 300, height: 200 }]
    ]
    for (const [width, height, expected] of fits) {
      await show(width, height)
      expect(placed()).toEqual(expected)
      cleanup()
    }
  })

  it('keeps the image hidden until its size is known', async () => {
    render(<ImageTab name="dock.png" result={{ status: 'read', dataUrl: DATA_URL }} />)
    expect(screen.getByAltText('dock.png').style.display).toBe('none')
    expect(screen.queryByRole('button', { name: 'Zoom in' })).toBeNull()
  })

  it('zooms about the middle from the buttons, and back with Fit', async () => {
    await show(700, 2800)
    expect(percent()).toBe('14%')
    press('Zoom in')
    expect(percent()).toBe('18%')
    expect(placed()).toEqual({ x: 387.5, y: -50, width: 125, height: 500 })
    press('Fit')
    expect(placed()).toEqual({ x: 400, y: 0, width: 100, height: 400 })
    press('Zoom out')
    expect(percent()).toBe('11%')
    press('1:1')
    expect(percent()).toBe('100%')
    expect(placed()).toMatchObject({ width: 700, height: 2800 })
  })

  it('zooms with Ctrl and the wheel about the pointer', async () => {
    await show(700, 2800)
    const pixelAt = (x: number, y: number) => {
      const at = placed()
      return [(x - at.x) / at.width, (y - at.y) / at.height]
    }
    const before = pixelAt(430, 100)
    fireEvent.wheel(surface(), { deltaY: -500, ctrlKey: true, clientX: 430, clientY: 100 })
    const after = pixelAt(430, 100)
    expect(placed().width).toBeCloseTo(100 * 1.1 ** 5, 2)
    expect(after[0]).toBeCloseTo(before[0], 4)
    expect(after[1]).toBeCloseTo(before[1], 4)
  })

  it('pans with the wheel, sideways with Shift, and by dragging', async () => {
    await show(1800, 400)
    fireEvent.wheel(surface(), { deltaX: 10, deltaY: 20 })
    expect(placed()).toMatchObject({ x: -10, y: 80 })
    fireEvent.wheel(surface(), { deltaY: 30, shiftKey: true })
    expect(placed()).toMatchObject({ x: -40, y: 80 })

    const drag = (type: 'pointerDown' | 'pointerMove' | 'pointerUp', x: number, y: number) =>
      fireEvent[type](surface(), { button: 0, clientX: x, clientY: y })
    drag('pointerMove', 500, 500)
    expect(placed()).toMatchObject({ x: -40, y: 80 })
    drag('pointerDown', 100, 100)
    drag('pointerMove', 150, 90)
    expect(placed()).toMatchObject({ x: 10, y: 70 })
    drag('pointerUp', 150, 90)
    drag('pointerMove', 300, 300)
    expect(placed()).toMatchObject({ x: 10, y: 70 })
    fireEvent.doubleClick(surface())
    expect(placed()).toMatchObject({ x: 0, y: 100 })
  })

  it('does not pan from the right button', async () => {
    await show(1800, 400)
    fireEvent.pointerDown(surface(), { button: 2, clientX: 0, clientY: 0 })
    fireEvent.pointerMove(surface(), { clientX: 50, clientY: 50 })
    expect(placed()).toMatchObject({ x: 0, y: 100 })
  })

  // The Screenshot view's limit: 64 pixels of the picture always stay in the viewer.
  it('keeps part of a narrow image in the whole width of the viewer', async () => {
    await show(700, 2800)
    fireEvent.wheel(surface(), { deltaX: -5000, deltaY: -5000 })
    expect(placed()).toMatchObject({ x: 900 - 64, y: 400 - 64 })
    fireEvent.wheel(surface(), { deltaX: 5000, deltaY: 5000 })
    expect(placed()).toMatchObject({ x: 64 - 100, y: 64 - 400 })
  })

  it('takes the Screenshot view’s zoom keys, but not from a text box or with Ctrl', async () => {
    await show(1800, 400)
    const key = (name: string, init = {}) => fireEvent.keyDown(window, { key: name, ...init })
    for (const name of ['+', '=']) key(name)
    expect(percent()).toBe('78%')
    key('-')
    expect(percent()).toBe('63%')
    key('1')
    expect(percent()).toBe('100%')
    key('0')
    expect(percent()).toBe('50%')
    key('+', { ctrlKey: true })
    const input = document.body.appendChild(document.createElement('input'))
    fireEvent.keyDown(input, { key: '+' })
    input.remove()
    key('x')
    expect(percent()).toBe('50%')
  })

  it('fits again when the viewer changes size, and leaves a zoomed image alone', async () => {
    await show(700, 2800)
    const resize = (width: number, height: number) =>
      act(() => {
        Object.assign(room, { width, height })
        resized()
      })
    resize(500, 200)
    expect(placed()).toEqual({ x: 225, y: 0, width: 50, height: 200 })
    press('Zoom in')
    const { y } = placed()
    resize(700, 200)
    expect(placed()).toMatchObject({ y, width: 62.5 })
  })

  it('shows an image of the pixel limit, and takes a larger one away', async () => {
    await show(MAX_SHOWN_PIXELS / 1000, 1000)
    expect(screen.queryByTestId('image-tab-notice')).toBeNull()
    cleanup()
    const img = await show(MAX_SHOWN_PIXELS / 1000 + 1, 1000)
    expect(screen.getByRole('alert').textContent).toBe(
      "The image is 100,001 by 1,000 pixels, over the 100,000,000-pixel limit this tab shows. The file's details are in Properties."
    )
    expect(img.isConnected).toBe(false)
    // Only the first was decoded.
    expect(ImageDecoderStub.made).toHaveLength(1)
  })

  it('says when the file does not decode at all', async () => {
    render(<ImageTab name="dock.png" result={{ status: 'read', dataUrl: DATA_URL }} />)
    fireEvent.error(screen.getByAltText('dock.png'))
    expect(screen.getByRole('alert').textContent).toBe(
      "The stored file could not be decoded as an image. It may be damaged or cut short. The file's details are in Properties."
    )
    expect(screen.queryByAltText('dock.png')).toBeNull()
  })

  it('warns over an image the decoder could not read to its end, and not over a whole one', async () => {
    await show(300, 200)
    await waitFor(() => expect(closed).toHaveBeenCalledTimes(2))
    expect(screen.queryByRole('alert')).toBeNull()
    const [{ type, data }] = ImageDecoderStub.made
    expect([type, String.fromCharCode(...data)]).toEqual(['image/png', 'picture'])
    expect(decode).toHaveBeenCalledWith({ completeFramesOnly: true })
    cleanup()

    decode = vi.fn(async () => Promise.reject(new Error('EncodingError')))
    await show(300, 200)
    expect((await screen.findByRole('alert')).textContent).toContain(
      'The stored file could not be decoded in full.'
    )
    expect(screen.getByAltText('dock.png')).toBeTruthy()
  })

  it('has a sentence for each refusal', () => {
    render(
      <ImageTab
        name="scan.tif"
        result={{
          status: 'refused',
          refusal: { reason: 'unsupported-format', format: 'TIFF' }
        }}
      />
    )
    expect(screen.getByRole('alert').textContent).toBe(
      "Birdbrain cannot display TIFF images. The file's details are in Properties."
    )
    expect(refusalSentence({ reason: 'not-found' })).toBe('This file is no longer in the Case.')
    expect(refusalSentence({ reason: 'missing', path: 'case1/images/a.png' })).toBe(
      "The stored file is not on disk at case1/images/a.png. The file's details are in Properties."
    )
    expect(refusalSentence({ reason: 'missing', path: null })).toBe(
      "No stored file is recorded for this row. The file's details are in Properties."
    )
    expect(refusalSentence({ reason: 'not-an-image' })).toBe(
      "The stored file does not start as any image format Birdbrain knows. The file's details are in Properties."
    )
    expect(refusalSentence({ reason: 'too-large', size: 104857601, limit: 104857600 })).toBe(
      "The stored file is 104,857,601 bytes, over the 104,857,600-byte limit this tab reads. The file's details are in Properties."
    )
  })
})
