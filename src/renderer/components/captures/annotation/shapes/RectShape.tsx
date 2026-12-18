import { Rect } from 'react-konva'
import { forwardRef } from 'react'
import type Konva from 'konva'
import type { AnnotationShape } from '@shared/types'

interface Props {
  shape: Extract<AnnotationShape, { kind: 'rect' | 'highlight' }>
  listening?: boolean
  // Still being drawn: a highlight shows wet, darker than it dries.
  drawing?: boolean
}

export const HIGHLIGHT_OPACITY = 0.4
export const WET_HIGHLIGHT_OPACITY = 0.8

export const RectShape = forwardRef<Konva.Rect, Props>(function RectShape(
  { shape, listening = true, drawing = false },
  ref
) {
  if (shape.kind === 'highlight') {
    return (
      <Rect
        ref={ref}
        x={shape.x}
        y={shape.y}
        width={shape.w}
        height={shape.h}
        fill={shape.color}
        opacity={drawing ? WET_HIGHLIGHT_OPACITY : HIGHLIGHT_OPACITY}
        listening={listening}
      />
    )
  }
  return (
    <Rect
      ref={ref}
      x={shape.x}
      y={shape.y}
      width={shape.w}
      height={shape.h}
      stroke={shape.stroke}
      strokeWidth={shape.strokeWidth}
      fill={shape.fill}
      listening={listening}
    />
  )
})
