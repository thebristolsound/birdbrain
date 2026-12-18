import { Group } from 'react-konva'
import Konva from 'konva'
import { useLayoutEffect, useRef, type ReactNode } from 'react'
import type { AnnotationShape } from '@shared/types'
import { motionReduced, run } from '@renderer/components/captures/annotation/canvasMotion'

// The lift a shape takes while it is dragged: a soft shadow under it.
const LIFT_OPACITY = 0.28
const LIFT_MS = 200

interface Props {
  shape: AnnotationShape
  // Being dragged: the shape rises on a shadow.
  lifted: boolean
  onHover?: (id: string | null) => void
  children: ReactNode
}

/**
 * One annotation on the stage. The group carries the annotation's id, which is
 * how a press on any of its parts finds the annotation it belongs to.
 */
export function ShapeSlot({ shape, lifted, onHover, children }: Props) {
  const ref = useRef<Konva.Group>(null)
  const liftedBefore = useRef(false)

  useLayoutEffect(() => {
    const group = ref.current
    if (!group || lifted === liftedBefore.current) return
    liftedBefore.current = lifted
    // A pin draws its own shadow, which a lift would replace.
    if (shape.kind === 'pin') return
    const parts = group.find((node: Konva.Node) => node instanceof Konva.Shape) as Konva.Shape[]
    const set = (opacity: number) => {
      for (const part of parts) {
        part.shadowColor('#000000')
        part.shadowBlur(12)
        part.shadowOffsetY(4)
        part.shadowOpacity(opacity)
        part.shadowEnabled(opacity > 0)
      }
    }
    const from = parts[0]?.shadowOpacity() ?? 0
    const to = lifted ? LIFT_OPACITY : 0
    if (motionReduced()) {
      set(to)
      return
    }
    return run({ from, to, duration: LIFT_MS / 1000, onUpdate: set })
  }, [lifted, shape.kind])

  return (
    <Group
      ref={ref}
      id={shape.id}
      name="annotation"
      onMouseOver={() => onHover?.(shape.id)}
      onMouseOut={() => onHover?.(null)}
    >
      {children}
    </Group>
  )
}
