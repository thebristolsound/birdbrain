// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { useZoomPan } from '@renderer/components/captures/annotation/useZoomPan'

describe('useZoomPan — fitToWidth', () => {
  it('initializes at fit-width for a tall image', () => {
    const { result } = renderHook(() =>
      useZoomPan({ imageWidth: 1000, imageHeight: 8000, containerWidth: 500, containerHeight: 800 })
    )
    expect(result.current.userScale).toBe(1)
    expect(result.current.fitScale).toBeCloseTo(0.5, 5)
    expect(result.current.scale).toBeCloseTo(0.5, 5)
    expect(result.current.panX).toBe(0)
    expect(result.current.panY).toBe(0)
  })

  it('caps fitScale at 1 for an image smaller than the container', () => {
    const { result } = renderHook(() =>
      useZoomPan({ imageWidth: 200, imageHeight: 200, containerWidth: 800, containerHeight: 800 })
    )
    expect(result.current.fitScale).toBe(1)
    expect(result.current.scale).toBe(1)
    expect(result.current.panX).toBe(300)
    expect(result.current.panY).toBe(300)
  })
})

describe('useZoomPan — zoomAt', () => {
  it('keeps the image pixel under the cursor stationary', () => {
    const { result } = renderHook(() =>
      useZoomPan({ imageWidth: 1000, imageHeight: 8000, containerWidth: 500, containerHeight: 800 })
    )
    // fitScale = 0.5; scale = 0.5; pan = (0, 0)
    // Image pixel under cursor (250, 400) is at imagePx = (500, 800).
    const cursorX = 250
    const cursorY = 400
    const imagePxX = (cursorX - result.current.panX) / result.current.scale
    const imagePxY = (cursorY - result.current.panY) / result.current.scale

    act(() => result.current.zoomAt(2, cursorX, cursorY))

    // After zoom, the image pixel under the cursor must still be (imagePxX, imagePxY).
    const imagePxXAfter = (cursorX - result.current.panX) / result.current.scale
    const imagePxYAfter = (cursorY - result.current.panY) / result.current.scale
    expect(imagePxXAfter).toBeCloseTo(imagePxX, 5)
    expect(imagePxYAfter).toBeCloseTo(imagePxY, 5)
    expect(result.current.userScale).toBe(2)
  })

  it('clamps userScale to [MIN_USER_SCALE, MAX_ABS_SCALE / fitScale]', () => {
    const { result } = renderHook(() =>
      useZoomPan({ imageWidth: 1000, imageHeight: 8000, containerWidth: 500, containerHeight: 800 })
    )
    // fitScale = 0.5; max userScale = 8 / 0.5 = 16
    act(() => result.current.zoomAt(1000, 250, 400))
    expect(result.current.userScale).toBe(16)
    expect(result.current.scale).toBe(8)

    act(() => result.current.zoomAt(0.0001, 250, 400))
    expect(result.current.userScale).toBe(0.5)
  })
})

describe('useZoomPan — setPan', () => {
  it('clamps so at least MIN_VISIBLE_PX of the image stays in view', () => {
    const { result } = renderHook(() =>
      useZoomPan({ imageWidth: 1000, imageHeight: 8000, containerWidth: 500, containerHeight: 800 })
    )
    // fitScale = 0.5; scale = 0.5; image rendered: 500 x 4000
    // Pan dragging far up (negative dy) should leave at least 64px visible at top.
    act(() => result.current.setPan(0, -100000))
    // Image bottom edge at panY + imageHeight*scale must be >= 64
    const renderedHeight = 8000 * result.current.scale
    expect(result.current.panY + renderedHeight).toBeGreaterThanOrEqual(64)

    act(() => result.current.setPan(100000, 0))
    const renderedWidth = 1000 * result.current.scale
    // panX must be at most containerWidth - 64 = 436
    expect(result.current.panX).toBeLessThanOrEqual(500 - 64)
    // and panX + renderedWidth must be >= 64
    expect(result.current.panX + renderedWidth).toBeGreaterThanOrEqual(64)
  })
})

describe('useZoomPan — reset and resize', () => {
  it('reset returns to userScale 1 and centers pan', () => {
    const { result } = renderHook(() =>
      useZoomPan({ imageWidth: 1000, imageHeight: 8000, containerWidth: 500, containerHeight: 800 })
    )
    act(() => result.current.zoomAt(3, 250, 400))
    act(() => result.current.setPan(50, -200))
    act(() => result.current.reset())
    expect(result.current.userScale).toBe(1)
    expect(result.current.panX).toBe(0)
    expect(result.current.panY).toBe(0)
  })

  it('preserves userScale when container width changes', () => {
    const { result, rerender } = renderHook(
      (props: {
        imageWidth: number
        imageHeight: number
        containerWidth: number
        containerHeight: number
      }) => useZoomPan(props),
      {
        initialProps: {
          imageWidth: 1000,
          imageHeight: 8000,
          containerWidth: 500,
          containerHeight: 800
        }
      }
    )
    act(() => result.current.zoomAt(2, 250, 400))
    expect(result.current.userScale).toBe(2)
    expect(result.current.scale).toBeCloseTo(1, 5) // 2 * 0.5

    rerender({ imageWidth: 1000, imageHeight: 8000, containerWidth: 1000, containerHeight: 800 })
    // fitScale becomes 1; userScale is preserved at 2; absolute scale becomes 2.
    expect(result.current.fitScale).toBe(1)
    expect(result.current.userScale).toBe(2)
    expect(result.current.scale).toBe(2)
  })
})

// #2530: the header's buttons and the keys zoom from the screenshot's top-left corner, in
// 280 ms, or at once when motion is reduced (a duration of 0).
describe('useZoomPan — zooming from the corner', () => {
  // Frames run when the test says, at the time it says.
  let now: number
  let frames: Map<number, FrameRequestCallback>
  let nextId: number
  const runFrame = (at: number) => {
    now = at
    const due = [...frames.values()]
    frames.clear()
    act(() => due.forEach((cb) => cb(at)))
  }

  beforeEach(() => {
    now = 0
    frames = new Map()
    nextId = 1
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      frames.set(nextId, cb)
      return nextId++
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  // fitScale = 0.5, and the image starts at the view's top-left corner.
  const tall = () =>
    renderHook(() =>
      useZoomPan({ imageWidth: 1000, imageHeight: 8000, containerWidth: 500, containerHeight: 800 })
    )

  it('keeps the top-left corner where it is, at once when the duration is 0', () => {
    const { result } = tall()
    act(() => result.current.setPan(-100, -200))
    expect([result.current.panX, result.current.panY]).toEqual([-100, -200])

    act(() => result.current.zoomStep(2, 0))
    expect(result.current.userScale).toBe(2)
    // The corner is out of sight, so the view's own corner holds: image pixel (200, 400) stays
    // there.
    expect((0 - result.current.panX) / result.current.scale).toBeCloseTo(200, 5)
    expect((0 - result.current.panY) / result.current.scale).toBeCloseTo(400, 5)
  })

  it('eases to the target over the duration, the corner held on every frame', () => {
    const { result } = renderHook(() =>
      useZoomPan({ imageWidth: 200, imageHeight: 200, containerWidth: 800, containerHeight: 800 })
    )
    // fitScale = 1, centered: the corner sits at (300, 300).
    act(() => result.current.zoomStep(2, 280))
    expect(result.current.userScale).toBe(1)

    runFrame(140)
    expect(result.current.userScale).toBeGreaterThan(1.5)
    expect(result.current.userScale).toBeLessThan(2)
    expect([result.current.panX, result.current.panY]).toEqual([300, 300])

    runFrame(280)
    expect(result.current.userScale).toBe(2)
    expect([result.current.panX, result.current.panY]).toEqual([300, 300])
    expect(frames.size).toBe(0)
  })

  it('steps on from where a running zoom is headed, not from where it has got to', () => {
    const { result } = tall()
    act(() => result.current.zoomStep(2, 280))
    runFrame(50)
    act(() => result.current.zoomStep(2, 280))
    runFrame(400)
    expect(result.current.userScale).toBe(4)
  })

  it('goes to actual size and back to fit', () => {
    const { result } = tall()
    act(() => result.current.actualSize(0))
    expect(result.current.scale).toBe(1)
    act(() => result.current.fit(0))
    expect(result.current.userScale).toBe(1)
    expect([result.current.panX, result.current.panY]).toEqual([0, 0])
  })

  // #2541: a pin chosen in the Pins tab comes into view at the zoom the Operator chose.
  it('leaves the view where it is when the point already shows, clear of the edges', () => {
    const { result } = tall()
    act(() => result.current.setPan(0, -1000))
    // Image y 2112 is 56 screen pixels from the top, where a pin's marker still shows.
    act(() => result.current.reveal(500, 2112, 0))
    // Image y 3440 is 80 screen pixels from the bottom, clear of the annotation toolbar.
    act(() => result.current.reveal(500, 3440, 0))
    expect([result.current.panX, result.current.panY]).toEqual([0, -1000])
  })

  it('centres a point that is out of view or under an edge, at the same zoom', () => {
    const { result } = tall()
    act(() => result.current.setPan(0, -1000))
    act(() => result.current.reveal(500, 2110, 0))
    expect(result.current.userScale).toBe(1)
    expect([result.current.panX, result.current.panY]).toEqual([0, 400 - 1055])

    act(() => result.current.zoomStep(2, 0))
    act(() => result.current.reveal(500, 6000, 0))
    expect(result.current.userScale).toBe(2)
    expect(result.current.panY).toBe(400 - 6000)
    expect(result.current.panX).toBe(250 - 500)
  })

  it('centres a point under the annotation toolbar at the bottom of the view', () => {
    const { result } = tall()
    act(() => result.current.setPan(0, -1000))
    // 78 screen pixels from the bottom: behind the toolbar.
    act(() => result.current.reveal(500, 3444, 0))
    expect([result.current.panX, result.current.panY]).toEqual([0, 400 - 1722])
  })

  it('eases to the point over the duration, from where a running zoom is headed', () => {
    const { result } = tall()
    act(() => result.current.zoomStep(2, 280))
    runFrame(50)
    act(() => result.current.reveal(500, 6000, 280))
    runFrame(400)
    expect(result.current.userScale).toBe(2)
    expect([result.current.panX, result.current.panY]).toEqual([250 - 500, 400 - 6000])
    expect(frames.size).toBe(0)
  })

  it('stops a running zoom when the Operator pans or resets', () => {
    const { result } = tall()
    act(() => result.current.zoomStep(2, 280))
    act(() => result.current.setPan(0, -10))
    expect(frames.size).toBe(0)

    act(() => result.current.fit(280))
    act(() => result.current.reset())
    expect(frames.size).toBe(0)
    expect(result.current.userScale).toBe(1)
  })
})
