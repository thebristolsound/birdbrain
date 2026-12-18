import type { CSSProperties } from 'react'
import { PIN_HEIGHT, pinHangsBelow } from '@shared/pinMarker'
import type { AnnotationShape } from '@shared/types'

export type PinAnnotation = Extract<AnnotationShape, { kind: 'pin' }>

// Half the popover's 224px width plus a margin, so it never hangs off an edge.
const POPOVER_HALF_WIDTH = 112
const POPOVER_EDGE = 8
// Past this share of the image height the popover opens above the pin.
const FLIP_ABOVE_AT = 0.55
const POPOVER_GAP = 6

export function isPin(shape: AnnotationShape): shape is PinAnnotation {
  return shape.kind === 'pin'
}

// The pin is drawn inside the zoomed Konva stage and the popover outside it,
// so the popover keeps its size at every zoom and only its anchor moves.
export function pinPopoverStyle(
  shape: PinAnnotation,
  view: { scale: number; panX: number; panY: number },
  imageHeight: number,
  containerWidth: number
): CSSProperties {
  const { scale, panX, panY } = view
  const x = shape.x * scale + panX
  const minX = POPOVER_HALF_WIDTH + POPOVER_EDGE
  const maxX = containerWidth - minX
  const left = maxX > minX ? Math.min(Math.max(x, minX), maxX) : x
  const above = shape.y > imageHeight * FLIP_ABOVE_AT
  // The marker keeps its screen size at every zoom, so the popover clears its
  // full height on the side it hangs, and only the gap on the other.
  const onMarkerSide = above !== pinHangsBelow(shape.y, imageHeight, scale)
  const offset = (onMarkerSide ? PIN_HEIGHT : 0) + POPOVER_GAP
  return {
    left,
    top: shape.y * scale + panY,
    transform: above ? `translate(-50%, calc(-100% - ${offset}px))` : `translate(-50%, ${offset}px)`
  }
}
