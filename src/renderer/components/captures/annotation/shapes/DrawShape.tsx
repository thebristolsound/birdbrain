import { Shape } from 'react-konva'
import { traceStroke, type Stroke } from '@shared/freehand'

export function DrawShape({ shape, listening }: { shape: Stroke; listening: boolean }) {
  return (
    <Shape
      name="freehand"
      stroke={shape.stroke}
      strokeWidth={shape.strokeWidth}
      lineCap="round"
      lineJoin="round"
      hitStrokeWidth={Math.max(8, shape.strokeWidth)}
      listening={listening}
      sceneFunc={(ctx, node) => {
        ctx.beginPath()
        traceStroke(shape.points, ctx)
        ctx.strokeShape(node)
      }}
    />
  )
}
