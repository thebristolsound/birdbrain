// @vitest-environment jsdom
//
// Known-answer test for full-page stitching geometry: the final slice is
// scroll-clamped by the browser, so it must be placed at the *actual* scrollY
// and blitted 1:1 (never rescaled), and geometry must follow the returned
// bitmap size rather than devicePixelRatio (fractional-DPR Windows displays).
// The size-limit tests below pin when a screenshot is reported as cut short, the
// height it reached, and that the image itself is stitched from the slices kept.
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'
import { installCustomHighlights } from './customHighlights'

type SendResponse = (response?: unknown) => void
type Listener = (message: unknown, sender: unknown, sendResponse: SendResponse) => unknown

const listeners: Listener[] = []
const VIEWPORT_W = 1000
const VIEWPORT_H = 700
const DPR = 1.25
const PAGE_H = 2000
const BYTES_PER_SLICE = VIEWPORT_W * VIEWPORT_H * 4 * DPR * DPR
const BITMAP_W = Math.round(VIEWPORT_W * DPR)
const BITMAP_H = Math.round(VIEWPORT_H * DPR)

const scrollRequests: number[] = []
const scrollBehaviors: Array<ScrollBehavior | undefined> = []
const drawCalls: number[][] = []
let canvasDims: { w: number; h: number } | null = null
let scrollY = 0
const HEADER_H = 60
let header: HTMLElement | null = null
let pageHeight = PAGE_H
// How far short of the place asked for a scroll past the top ends, as CSS scroll snapping can.
let scrollShortBy = 0
// Whether the page's CSS sets `scroll-behavior: smooth`.
let smoothPage = false
// Called before each frame with its number from 0; answering false fails the frame.
let onFrame: (frame: number) => boolean = () => true
let frames = 0
let frameError = 'Frame failed'
const NOT_ALLOWED = "Error: Either the '<all_urls>' or 'activeTab' permission is required."

function dispatchAsync(message: unknown): Promise<unknown> {
  return new Promise((resolve) => {
    for (const listener of listeners) listener(message, {}, resolve)
  })
}

// How long the pauses that dispatchWithoutPauses skipped add up to, in milliseconds.
let skippedMs = 0

/** The same without the pauses, for a capture that asks for a frame many times. */
async function dispatchWithoutPauses(message: unknown): Promise<unknown> {
  vi.useFakeTimers({ toFake: ['setTimeout'] })
  skippedMs = 0
  try {
    let settled = false
    const response = dispatchAsync(message).finally(() => (settled = true))
    while (!settled) {
      await vi.advanceTimersByTimeAsync(50)
      skippedMs += 50
    }
    return await response
  } finally {
    vi.useRealTimers()
  }
}

beforeAll(async () => {
  installCustomHighlights()
  vi.stubGlobal('chrome', {
    runtime: {
      onMessage: { addListener: (fn: Listener) => listeners.push(fn) },
      sendMessage: vi.fn(async (message: { type: string }) => {
        if (message.type !== 'REQUEST_VIEWPORT_CAPTURE') return {}
        return onFrame(frames++)
          ? { dataUrl: `data:image/png;base64,${scrollY}` }
          : { error: frameError }
      })
    }
  })
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      constructor(w: number, h: number) {
        canvasDims = { w, h }
      }
      getContext(): { drawImage: (...args: unknown[]) => void } {
        return { drawImage: (...args) => drawCalls.push(args.slice(1) as number[]) }
      }
      convertToBlob(): Promise<Blob> {
        return Promise.resolve(new Blob(['png'], { type: 'image/png' }))
      }
    }
  )
  vi.stubGlobal('fetch', async () => ({ blob: async () => new Blob(['x']) }))
  vi.stubGlobal('createImageBitmap', async () => ({
    width: BITMAP_W,
    height: BITMAP_H,
    close: () => {}
  }))
  Object.defineProperty(window, 'innerWidth', { configurable: true, get: () => VIEWPORT_W })
  Object.defineProperty(window, 'innerHeight', { configurable: true, get: () => VIEWPORT_H })
  Object.defineProperty(window, 'devicePixelRatio', { configurable: true, get: () => DPR })
  Object.defineProperty(window, 'scrollY', { configurable: true, get: () => scrollY })
  Object.defineProperty(document.documentElement, 'scrollHeight', {
    configurable: true,
    // As in Chromium, a fixed element the capture puts in the flow makes the page taller.
    get: () => pageHeight + (header?.style.position === 'relative' ? HEADER_H : 0)
  })
  // Browser semantics: scroll requests past the end clamp to the last viewport
  const scroll = (y: number, behavior: ScrollBehavior | undefined): void => {
    scrollBehaviors.push(behavior)
    const end = document.documentElement.scrollHeight - VIEWPORT_H
    const target = Math.max(0, Math.min(y - scrollShortBy, end))
    // jsdom does not animate. On a smooth page, a scroll that does not ask to be instant is
    // still under way when the capture reads the position.
    scrollY = smoothPage && behavior !== 'instant' ? (scrollY + target) / 2 : target
  }
  type ScrollArgs = [ScrollToOptions] | [number, number]
  const parse = (args: ScrollArgs): ScrollToOptions =>
    args.length === 1 ? args[0] : { left: args[0], top: args[1] }
  window.scrollTo = ((...args: ScrollArgs) => {
    const { top = 0, behavior } = parse(args)
    scrollRequests.push(top)
    scroll(top, behavior)
  }) as typeof window.scrollTo
  window.scrollBy = ((...args: ScrollArgs) => {
    const { top = 0, behavior } = parse(args)
    scroll(scrollY + top, behavior)
  }) as typeof window.scrollBy
  await import('../../extension/src/content')
})

beforeEach(() => {
  scrollRequests.length = 0
  scrollBehaviors.length = 0
  drawCalls.length = 0
  canvasDims = null
  scrollY = 0
  pageHeight = PAGE_H
  scrollShortBy = 0
  smoothPage = false
  header?.remove()
  header = null
  onFrame = () => true
  frames = 0
  frameError = 'Frame failed'
})

describe('full-page stitching geometry', () => {
  it('places the clamped final slice at its real offset and never rescales', async () => {
    const response = (await dispatchAsync({ type: 'CAPTURE_FULL_PAGE' })) as {
      screenshot?: string
      error?: string
    }
    expect(response.error).toBeUndefined()
    expect(response.screenshot).toMatch(/^data:image\/png/)

    // 3 slices requested at 0/700/1400; the last is clamped to 1300
    expect(scrollRequests.slice(0, 3)).toEqual([0, 700, 1400])
    expect(canvasDims).toEqual({ w: BITMAP_W, h: Math.round(PAGE_H * DPR) })

    expect(drawCalls.length).toBe(3)
    for (const [sx, sy, sw, sh, , , dw, dh] of drawCalls) {
      expect([sx, sy]).toEqual([0, 0])
      expect(dw).toBe(sw)
      expect(dh).toBe(sh)
      expect(sw).toBe(BITMAP_W)
    }
    const destYs = drawCalls.map((c) => c[5])
    expect(destYs).toEqual([0, BITMAP_H, Math.round(1300 * DPR)])
    // Last slice is a full-height blit that ends exactly at the canvas bottom
    const last = drawCalls[2]
    expect(last[3]).toBe(BITMAP_H)
    expect(last[5] + last[7]).toBe(Math.round(PAGE_H * DPR))
  })
})

const FULL_PAGE = { type: 'CAPTURE_FULL_PAGE' }
// A scroll timeout of 1 ms ends the scroll-to-load phase after its first step.
const SCROLLING = { type: 'CAPTURE_FULL_PAGE_SCROLLING', scrollTimeoutMs: 1 }
// convertToBlob above always answers the bytes 'png'.
const SCREENSHOT = `data:image/png;base64,${btoa('png')}`

describe.each([
  { route: 'full-page', request: FULL_PAGE },
  { route: 'scrolling', request: SCROLLING }
])('the size limit on the $route route (#2508)', ({ request }) => {
  const captureWithRoomFor = (slices: number): Promise<unknown> =>
    dispatchAsync({ ...request, maxBytes: BYTES_PER_SLICE * slices })

  it('reports a page above the limit as cut short at the last slice kept', async () => {
    expect(await captureWithRoomFor(2)).toEqual({
      screenshot: SCREENSHOT,
      cut: { reachedHeight: 1400, pageHeight: PAGE_H }
    })
    // The two slices taken are kept and stitched where a complete page has them.
    expect(canvasDims).toEqual({ w: BITMAP_W, h: Math.round(1400 * DPR) })
    expect(drawCalls.map((c) => [c[5], c[7]])).toEqual([
      [0, BITMAP_H],
      [BITMAP_H, BITMAP_H]
    ])
  })

  it('reports no cut for a page whose last slice just fits', async () => {
    expect(await captureWithRoomFor(3)).toEqual({ screenshot: SCREENSHOT })
    expect(canvasDims).toEqual({ w: BITMAP_W, h: Math.round(PAGE_H * DPR) })
  })

  it('measures the height from the last slice kept when frames failed before it', async () => {
    pageHeight = 7000
    // Frames 1 to 3 fail and cost no budget, so the second slice kept is the fifth frame asked
    // for. Its scroll lands at 600, 100 short of the place its number gives.
    scrollShortBy = 100
    onFrame = (frame) => frame === 0 || frame > 3
    expect(await captureWithRoomFor(2)).toEqual({
      screenshot: SCREENSHOT,
      cut: { reachedHeight: 1300, pageHeight: 7000 }
    })
    expect(canvasDims?.h).toBe(Math.round(1300 * DPR))
  })

  it('reports no cut when the page got shorter and the last slice kept reached its end', async () => {
    // At the second frame the page is 1200 tall, so that slice is clamped to 500.
    onFrame = (frame) => {
      if (frame === 0) pageHeight = 1200
      return true
    }
    expect(await captureWithRoomFor(2)).toEqual({ screenshot: SCREENSHOT })
  })

  it('reports the height the page had when the screenshot stopped, when it grew', async () => {
    onFrame = (frame) => {
      if (frame === 0) pageHeight = 3000
      return true
    }
    expect(await captureWithRoomFor(2)).toEqual({
      screenshot: SCREENSHOT,
      cut: { reachedHeight: 1400, pageHeight: 3000 }
    })
  })

  it('reports that height when the page got shorter but goes on below the last slice', async () => {
    onFrame = (frame) => {
      if (frame === 0) pageHeight = 1800
      return true
    }
    expect(await captureWithRoomFor(2)).toEqual({
      screenshot: SCREENSHOT,
      cut: { reachedHeight: 1400, pageHeight: 1800 }
    })
  })

  describe('with a fixed header, which the capture puts in the flow after the first slice', () => {
    beforeEach(() => {
      header = document.createElement('header')
      header.style.position = 'fixed'
      document.body.append(header)
    })

    it('leaves the height the header adds out of the page height', async () => {
      expect(await captureWithRoomFor(2)).toEqual({
        screenshot: SCREENSHOT,
        cut: { reachedHeight: 1400, pageHeight: PAGE_H }
      })
      expect(header?.style.position).toBe('fixed')
    })

    it('reports no cut when only the height the header adds lies below the last slice', async () => {
      onFrame = (frame) => {
        if (frame === 0) pageHeight = 1400
        return true
      }
      expect(await captureWithRoomFor(2)).toEqual({ screenshot: SCREENSHOT })
    })
  })
})

// The worker started this script after an extension reload (#2890), and an earlier copy, cut off in
// the middle of a scrolling capture, goes on scrolling the page.
describe('a page that an earlier copy of the script still scrolls', () => {
  const world = globalThis as { birdbrainStartedLate?: boolean }
  const places = (): number[] => drawCalls.map((c) => c[5])
  const WHOLE_PAGE = [0, Math.round(700 * DPR), Math.round(1300 * DPR)]
  const captureWithRoomFor = (slices: number): Promise<unknown> =>
    dispatchAsync({ ...FULL_PAGE, maxBytes: BYTES_PER_SLICE * slices })
  const scrollAway = (): void => {
    scrollY = Math.min(scrollY + VIEWPORT_H, PAGE_H - VIEWPORT_H)
  }

  beforeEach(() => {
    world.birdbrainStartedLate = true
    return () => {
      delete world.birdbrainStartedLate
    }
  })

  it('is stored whole when the page moves while a frame is taken', async () => {
    onFrame = (frame) => {
      if (frame < 2) scrollAway()
      return true
    }

    expect(await dispatchAsync(FULL_PAGE)).toEqual({ screenshot: SCREENSHOT })
    expect(places()).toEqual(WHOLE_PAGE)
    // Both frames of a moved page were taken again.
    expect(frames).toBe(5)
  })

  it('is stored whole when the page moves before a frame is taken', async () => {
    const scroller = setTimeout(scrollAway, 75)

    expect(await dispatchAsync(FULL_PAGE)).toEqual({ screenshot: SCREENSHOT })
    expect(places()).toEqual(WHOLE_PAGE)
    expect(frames).toBe(3)
    clearTimeout(scroller)
  })

  it('counts only the slices kept towards the size limit', async () => {
    onFrame = (frame) => {
      if (frame === 0) scrollAway()
      return true
    }

    expect(await captureWithRoomFor(3)).toEqual({ screenshot: SCREENSHOT })
    expect(places()).toEqual(WHOLE_PAGE)
  })

  it('leaves the height a header adds out when the second slice is taken again', async () => {
    header = document.createElement('header')
    header.style.position = 'fixed'
    document.body.append(header)
    onFrame = (frame) => {
      if (frame === 1) scrollAway()
      return true
    }

    expect(await captureWithRoomFor(2)).toEqual({
      screenshot: SCREENSHOT,
      cut: { reachedHeight: 1400, pageHeight: PAGE_H }
    })
  })

  it('is stored whole on a page that scrolls smoothly', async () => {
    smoothPage = true

    expect(await dispatchAsync(FULL_PAGE)).toEqual({ screenshot: SCREENSHOT })
    expect(places()).toEqual(WHOLE_PAGE)
  })

  it('is stored whole when the page holds still after 20 moved slices', async () => {
    onFrame = (frame) => {
      if (frame < 20) scrollY += 1
      return true
    }

    expect(await dispatchAsync(FULL_PAGE)).toEqual({ screenshot: SCREENSHOT })
    expect(places()).toEqual(WHOLE_PAGE)
    expect(frames).toBe(23)
  })

  it('takes no slice again in a page where Chrome started the script', async () => {
    delete world.birdbrainStartedLate
    onFrame = () => {
      scrollY += 1
      return true
    }

    expect(await dispatchAsync(FULL_PAGE)).toEqual({ screenshot: SCREENSHOT })
    expect(frames).toBe(3)
  })

  it('gives up with an error when the page never holds still', async () => {
    onFrame = () => {
      scrollY += 1
      return true
    }

    expect(await dispatchAsync(FULL_PAGE)).toEqual({
      error: 'Error: The page kept moving during the capture'
    })
    expect(frames).toBe(21)
    expect(canvasDims).toBeNull()
  })
})

// The limit the page script applies when the background's message names none.
it('keeps a page below the default limit complete', async () => {
  expect(await dispatchAsync(FULL_PAGE)).toEqual({ screenshot: SCREENSHOT })
})

// The background falls back to the visible area only when the page script answers with an
// error, so a screenshot stitched from no frame must not come back as one.
describe.each([
  { route: 'full-page', request: FULL_PAGE },
  { route: 'scrolling', request: SCROLLING }
])('every frame refused on the $route route (#2510)', ({ request }) => {
  it('answers with an error and builds no image', async () => {
    onFrame = () => false

    expect(await dispatchWithoutPauses(request)).toEqual({
      error: 'Error: No frame of the full-page screenshot could be taken'
    })
    expect(frames).toBe(10)
    expect(canvasDims).toBeNull()
    expect(drawCalls).toEqual([])
  })

  // As for a Tag or a Quote from the selection bar, which gives the extension no such permission.
  it('asks only once when the extension may not photograph the tab', async () => {
    onFrame = () => false
    frameError = NOT_ALLOWED

    expect(await dispatchWithoutPauses(request)).toEqual({
      error: 'Error: No frame of the full-page screenshot could be taken'
    })
    expect(frames).toBe(1)
  })
})

// Chrome refuses a frame above two a second for the whole extension. A refused frame left a blank
// band in a screenshot that the card called complete.
describe.each([
  { route: 'full-page', request: FULL_PAGE },
  { route: 'scrolling', request: SCROLLING }
])('some frames refused on the $route route (#2896)', ({ request }) => {
  const WHOLE_PAGE = [0, Math.round(700 * DPR), Math.round(1300 * DPR)]
  const places = (): number[] => drawCalls.map((c) => c[5])

  it('takes a refused frame again, and stores the page whole', async () => {
    onFrame = (frame) => ![1, 2, 4].includes(frame)

    expect(await dispatchWithoutPauses(request)).toEqual({ screenshot: SCREENSHOT })
    expect(places()).toEqual(WHOLE_PAGE)
    expect(frames).toBe(6)
  })

  it('takes a frame again when the request itself fails', async () => {
    onFrame = (frame) => {
      if (frame === 1) throw new Error('The message port closed before a response was received.')
      return true
    }

    expect(await dispatchWithoutPauses(request)).toEqual({ screenshot: SCREENSHOT })
    expect(places()).toEqual(WHOLE_PAGE)
  })

  it('waits out three seconds of refusals', async () => {
    let refusedSince: number | undefined
    onFrame = (frame) => {
      if (frame === 0) return true
      refusedSince ??= skippedMs
      return skippedMs - refusedSince > 3000
    }

    expect(await dispatchWithoutPauses(request)).toEqual({ screenshot: SCREENSHOT })
    expect(places()).toEqual(WHOLE_PAGE)
  })

  it('counts the tries for each slice on its own', async () => {
    onFrame = (frame) => frame % 10 === 9

    expect(await dispatchWithoutPauses(request)).toEqual({ screenshot: SCREENSHOT })
    expect(places()).toEqual(WHOLE_PAGE)
    expect(frames).toBe(30)
  })

  it('puts the slice in its place when the page scrolled during the pause', async () => {
    onFrame = (frame) => {
      if (frame === 1) scrollY = 50
      return frame !== 1
    }

    expect(await dispatchWithoutPauses(request)).toEqual({ screenshot: SCREENSHOT })
    expect(places()).toEqual(WHOLE_PAGE)
  })

  it('ends the screenshot at a frame that is refused every time, and says so', async () => {
    // Only the second slice is refused, so going on would find the third.
    onFrame = (frame) => frame < 1 || frame > 10

    expect(await dispatchWithoutPauses(request)).toEqual({
      screenshot: SCREENSHOT,
      cut: { reachedHeight: 700, pageHeight: PAGE_H, frameFailed: true }
    })
    expect(frames).toBe(11)
    expect(canvasDims).toEqual({ w: BITMAP_W, h: BITMAP_H })
    expect(places()).toEqual([0])
  })

  it('reports no cut when the page by then ends at the last slice kept', async () => {
    onFrame = (frame) => {
      if (frame === 10) pageHeight = 700
      return frame === 0
    }

    expect(await dispatchWithoutPauses(request)).toEqual({ screenshot: SCREENSHOT })
  })
})

// A page whose CSS asks for smooth scrolling animates every scroll that does not say otherwise, so
// the offset was read, and the frame taken, on the way to the place asked for.
describe.each([
  // Three frames and the return to the start. The scrolling route adds three scrolls: one step
  // down to load the page, one to the top before the first frame, and a second return to the
  // start. A frame Chrome does not allow is asked for once, so a failed capture has one frame, and
  // the scrolling route's outer `catch` returns to the start once more. The step down is taken once:
  // its time limit is long enough to start it on a busy machine and shorter than its pause of 500 ms.
  { route: 'full-page', request: FULL_PAGE, scrolls: 4, scrollsOnFailure: 2 },
  {
    route: 'scrolling',
    request: { ...SCROLLING, scrollTimeoutMs: 200 },
    scrolls: 7,
    scrollsOnFailure: 6
  }
])('a smooth-scrolling page on the $route route', ({ request, scrolls, scrollsOnFailure }) => {
  beforeEach(() => {
    smoothPage = true
    scrollY = 300
  })

  it('is stitched where a plain page is, and left where the operator had it', async () => {
    expect(await dispatchAsync(request)).toEqual({ screenshot: SCREENSHOT })
    expect(canvasDims).toEqual({ w: BITMAP_W, h: Math.round(PAGE_H * DPR) })
    expect(drawCalls.map((c) => c[5])).toEqual([0, BITMAP_H, Math.round(1300 * DPR)])
    expect(scrollY).toBe(300)
    expect(scrollBehaviors).toEqual(Array(scrolls).fill('instant'))
  })

  it('is left where the operator had it when no frame could be taken', async () => {
    onFrame = () => false
    frameError = NOT_ALLOWED
    expect(await dispatchAsync(request)).toHaveProperty('error')
    expect(scrollY).toBe(300)
    expect(scrollBehaviors).toEqual(Array(scrollsOnFailure).fill('instant'))
  })
})
