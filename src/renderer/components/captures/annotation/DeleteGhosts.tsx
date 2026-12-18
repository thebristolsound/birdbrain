import { Group } from 'react-konva'
import type Konva from 'konva'
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { AnnotationShape } from '@shared/types'
import type { Deletion } from '@renderer/components/captures/annotation/useAnnotationEditor'
import { paintedBox } from '@renderer/components/captures/annotation/shapeGeometry'
import { motionReduced, run } from '@renderer/components/captures/annotation/canvasMotion'

const SHRINK_TO = 0.94
const SHRINK_MS = 170

function centerOf(shape: AnnotationShape) {
  if (shape.kind === 'arrow') return { x: (shape.x1 + shape.x2) / 2, y: (shape.y1 + shape.y2) / 2 }
  if (shape.kind === 'pin') return { x: shape.x, y: shape.y }
  const box = paintedBox(shape)
  return { x: box.x + box.w / 2, y: box.y + box.h / 2 }
}

/** A deleted shape, drawn once more as it shrinks and fades. */
function Ghost({
  shape,
  onDone,
  children
}: {
  shape: AnnotationShape
  onDone: () => void
  children: ReactNode
}) {
  const ref = useRef<Konva.Group>(null)
  const { x, y } = centerOf(shape)
  useLayoutEffect(() => {
    const group = ref.current
    if (!group) return
    return run({
      from: 0,
      to: 1,
      duration: SHRINK_MS / 1000,
      onUpdate: (t) => {
        const scale = 1 - (1 - SHRINK_TO) * t
        group.scale({ x: scale, y: scale })
        group.opacity(1 - t)
      },
      onComplete: onDone
    })
  }, [])
  return (
    <Group ref={ref} x={x} y={y} offsetX={x} offsetY={y} listening={false}>
      {children}
    </Group>
  )
}

interface Props {
  deletion: Deletion | null
  draw: (shape: AnnotationShape) => ReactNode
}

/** Plays out the last delete of a selection: each shape shrinks to 94% and fades. */
export function DeleteGhosts({ deletion, draw }: Props) {
  // The delete the stage opened with is not played: it happened before.
  const [seen, setSeen] = useState(deletion)
  const [ghosts, setGhosts] = useState<AnnotationShape[]>([])
  if (deletion !== seen) {
    setSeen(deletion)
    if (deletion && !motionReduced()) setGhosts(deletion.gone)
  }
  const drop = (id: string) => setGhosts((all) => all.filter((g) => g.id !== id))
  return (
    <>
      {ghosts.map((shape) => (
        <Ghost key={shape.id} shape={shape} onDone={() => drop(shape.id)}>
          {draw(shape)}
        </Ghost>
      ))}
    </>
  )
}
