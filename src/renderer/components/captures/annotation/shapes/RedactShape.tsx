import { Rect } from 'react-konva'
import { forwardRef } from 'react'
import type Konva from 'konva'
import type { AnnotationShape } from '@shared/types'

interface Props {
  shape: Extract<AnnotationShape, { kind: 'redact' }>
  listening?: boolean
}

export const RedactShape = forwardRef<Konva.Rect, Props>(function RedactShape(
  { shape, listening = true },
  ref
) {
  return (
    <Rect
      ref={ref}
      x={shape.x}
      y={shape.y}
      width={shape.w}
      height={shape.h}
      fill="#000"
      listening={listening}
    />
  )
})
