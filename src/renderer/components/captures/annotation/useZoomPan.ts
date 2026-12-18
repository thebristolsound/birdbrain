import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

export const MIN_USER_SCALE = 0.5
export const MAX_ABS_SCALE = 8
export const MIN_VISIBLE_PX = 64
// Screen pixels a revealed point keeps from the view's edges: more above, where a pin's marker
// stands over its point, and below, where the annotation toolbar floats over the view.
const REVEAL_MARGIN = 24
const REVEAL_MARGIN_TOP = 56
const REVEAL_MARGIN_BOTTOM = 80

interface View {
  userScale: number
  panX: number
  panY: number
}

// Ease-out, cubic: fast at the start and settling at the end.
function easeOut(t: number): number {
  return 1 - Math.pow(1 - t, 3)
}

interface Options {
  imageWidth: number
  imageHeight: number
  containerWidth: number
  containerHeight: number
}

export function useZoomPan(opts: Options) {
  const { imageWidth, imageHeight, containerWidth, containerHeight } = opts

  const fitScale = useMemo(() => {
    if (!imageWidth || !containerWidth) return 1
    return Math.min(containerWidth / imageWidth, 1)
  }, [imageWidth, containerWidth])

  const initialPan = useMemo(() => {
    const w = imageWidth * fitScale
    const h = imageHeight * fitScale
    return {
      x: Math.max(0, (containerWidth - w) / 2),
      y: Math.max(0, (containerHeight - h) / 2)
    }
  }, [imageWidth, imageHeight, containerWidth, containerHeight, fitScale])

  const [userScale, setUserScale] = useState(1)
  const [panX, setPanX] = useState(initialPan.x)
  const [panY, setPanY] = useState(initialPan.y)

  const scale = userScale * fitScale

  const frameRef = useRef<number | null>(null)
  // Where a running animation is headed. A second press while it runs steps on from there,
  // not from wherever the animation had reached.
  const targetRef = useRef<View | null>(null)
  const stopAnimation = useCallback(() => {
    if (frameRef.current !== null) cancelAnimationFrame(frameRef.current)
    frameRef.current = null
    targetRef.current = null
  }, [])
  useEffect(() => stopAnimation, [stopAnimation])

  const show = useCallback((view: View) => {
    setUserScale(view.userScale)
    setPanX(view.panX)
    setPanY(view.panY)
  }, [])

  // Scale and pan move together and in step, so the point the zoom is anchored on stays put
  // on every frame, not only on the last.
  const moveTo = useCallback(
    (target: View, durationMs: number) => {
      stopAnimation()
      if (durationMs <= 0) {
        show(target)
        return
      }
      const from: View = { userScale, panX, panY }
      const start = performance.now()
      targetRef.current = target
      const step = (now: number) => {
        const t = Math.min(1, (now - start) / durationMs)
        const k = easeOut(t)
        show({
          userScale: from.userScale + (target.userScale - from.userScale) * k,
          panX: from.panX + (target.panX - from.panX) * k,
          panY: from.panY + (target.panY - from.panY) * k
        })
        if (t < 1) {
          frameRef.current = requestAnimationFrame(step)
        } else {
          frameRef.current = null
          targetRef.current = null
        }
      }
      frameRef.current = requestAnimationFrame(step)
    },
    [stopAnimation, show, userScale, panX, panY]
  )

  const zoomTarget = useCallback(
    (from: View, wantedUserScale: number, anchorX: number, anchorY: number): View => {
      const maxUserScale = MAX_ABS_SCALE / fitScale
      const nextUserScale = Math.max(MIN_USER_SCALE, Math.min(maxUserScale, wantedUserScale))
      const fromScale = from.userScale * fitScale
      const nextScale = nextUserScale * fitScale
      // Solve for pan so the image-space pixel under the anchor is unchanged.
      // image_x = (anchor_x - panX) / scale must equal (anchor_x - nextPanX) / nextScale
      const imagePxX = (anchorX - from.panX) / fromScale
      const imagePxY = (anchorY - from.panY) / fromScale
      return {
        userScale: nextUserScale,
        panX: anchorX - imagePxX * nextScale,
        panY: anchorY - imagePxY * nextScale
      }
    },
    [fitScale]
  )

  const zoomAt = useCallback(
    (deltaUserScale: number, cursorX: number, cursorY: number) => {
      stopAnimation()
      show(zoomTarget({ userScale, panX, panY }, userScale * deltaUserScale, cursorX, cursorY))
    },
    [stopAnimation, show, zoomTarget, userScale, panX, panY]
  )

  // The buttons and keys zoom from the top-left corner of the screenshot where it shows, or
  // from the view's own corner once that corner has been panned out of sight.
  const zoomFromCorner = useCallback(
    (userScaleFor: (from: View) => number, durationMs: number) => {
      const from = targetRef.current ?? { userScale, panX, panY }
      const x = Math.min(Math.max(from.panX, 0), containerWidth)
      const y = Math.min(Math.max(from.panY, 0), containerHeight)
      moveTo(zoomTarget(from, userScaleFor(from), x, y), durationMs)
    },
    [userScale, panX, panY, containerWidth, containerHeight, moveTo, zoomTarget]
  )

  const zoomStep = useCallback(
    (deltaUserScale: number, durationMs: number) =>
      zoomFromCorner((from) => from.userScale * deltaUserScale, durationMs),
    [zoomFromCorner]
  )

  const actualSize = useCallback(
    (durationMs: number) => zoomFromCorner(() => 1 / fitScale, durationMs),
    [zoomFromCorner, fitScale]
  )

  const fit = useCallback(
    (durationMs: number) =>
      moveTo({ userScale: 1, panX: initialPan.x, panY: initialPan.y }, durationMs),
    [moveTo, initialPan.x, initialPan.y]
  )

  const setPan = useCallback(
    (dx: number, dy: number) => {
      stopAnimation()
      const renderedW = imageWidth * scale
      const renderedH = imageHeight * scale
      setPanX((prev) => {
        const next = prev + dx
        const minPanX = MIN_VISIBLE_PX - renderedW
        const maxPanX = containerWidth - MIN_VISIBLE_PX
        return Math.max(minPanX, Math.min(maxPanX, next))
      })
      setPanY((prev) => {
        const next = prev + dy
        const minPanY = MIN_VISIBLE_PX - renderedH
        const maxPanY = containerHeight - MIN_VISIBLE_PX
        return Math.max(minPanY, Math.min(maxPanY, next))
      })
    },
    [imageWidth, imageHeight, containerWidth, containerHeight, scale, stopAnimation]
  )

  // Brings an image point into view, as a pin chosen from the Pins tab is: the view stays where
  // it is when the point already shows with room for its marker, and otherwise centres on it at
  // the same zoom.
  const reveal = useCallback(
    (x: number, y: number, durationMs: number) => {
      const from = targetRef.current ?? { userScale, panX, panY }
      const at = from.userScale * fitScale
      const sx = x * at + from.panX
      const sy = y * at + from.panY
      const inside =
        sx >= REVEAL_MARGIN &&
        sx <= containerWidth - REVEAL_MARGIN &&
        sy >= REVEAL_MARGIN_TOP &&
        sy <= containerHeight - REVEAL_MARGIN_BOTTOM
      if (inside) return
      moveTo(
        {
          userScale: from.userScale,
          panX: containerWidth / 2 - x * at,
          panY: containerHeight / 2 - y * at
        },
        durationMs
      )
    },
    [userScale, panX, panY, fitScale, containerWidth, containerHeight, moveTo]
  )

  const reset = useCallback(() => {
    stopAnimation()
    setUserScale(1)
    setPanX(initialPan.x)
    setPanY(initialPan.y)
  }, [initialPan.x, initialPan.y, stopAnimation])

  return {
    fitScale,
    userScale,
    scale,
    panX,
    panY,
    setUserScale,
    setPanX,
    setPanY,
    setPan,
    zoomAt,
    zoomStep,
    actualSize,
    fit,
    reveal,
    reset
  }
}
