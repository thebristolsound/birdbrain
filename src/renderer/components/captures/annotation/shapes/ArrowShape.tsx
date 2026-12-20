import { Arrow } from 'react-konva'
import { forwardRef } from 'react'
import type Konva from 'konva'
import type { AnnotationShape } from '@shared/types'

interface Props {
  shape: Extract<AnnotationShape, { kind: 'arrow' }>
  listening?: boolean
}

export const ArrowShape = forwardRef<Konva.Arrow, Props>(function ArrowShape(
  { shape, listening = true },
  ref
) {
  return (
    <Arrow
      ref={ref}
      x={0}
      y={0}
      points={[shape.x1, shape.y1, shape.x2, shape.y2]}
      stroke={shape.stroke}
      fill={shape.stroke}
      strokeWidth={shape.strokeWidth}
      pointerLength={Math.max(8, shape.strokeWidth * 4)}
      pointerWidth={Math.max(8, shape.strokeWidth * 4)}
      listening={listening}
    />
  )
})
