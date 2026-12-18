import { Rect } from 'react-konva'
import { forwardRef } from 'react'
import type Konva from 'konva'
import type { AnnotationShape } from '@shared/types'

interface Props {
  shape: Extract<AnnotationShape, { kind: 'rect' | 'highlight' }>
  listening?: boolean
}

export const RectShape = forwardRef<Konva.Rect, Props>(function RectShape(
  { shape, listening = true },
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
        opacity={0.4}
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
