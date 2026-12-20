import { Group } from 'react-konva'
import Konva from 'konva'
import { useLayoutEffect, useRef, type ReactNode } from 'react'
import type { AnnotationShape } from '@shared/types'
import { motionReduced, run, SPRING } from '@renderer/components/captures/annotation/canvasMotion'
import { paintedBox } from '@renderer/components/captures/annotation/shapeGeometry'
import {
  HIGHLIGHT_OPACITY,
  WET_HIGHLIGHT_OPACITY
} from '@renderer/components/captures/annotation/shapes/RectShape'

// The lift a shape takes while it is dragged: a soft shadow under it.
const LIFT_OPACITY = 0.28
const LIFT_MS = 200
// The entrance a shape makes when the drag that draws it ends.
const SETTLE_FROM = 0.97
const SETTLE_MS = 220
const HEAD_POP = [0.4, 1.18, 1]
const HEAD_POP_MS = 300
const DRY_MS = 450

/**
 * Plays the entrance of a shape just drawn, and returns what stops it: a box
 * settles to its size, an arrow's head pops, a highlight dries.
 */
function enter(group: Konva.Group, shape: AnnotationShape): (() => void) | undefined {
  if (shape.kind === 'draw') {
    const line = group.findOne<Konva.Shape>('.freehand')
    if (!line) return
    let width = shape.strokeWidth + 2
    line.strokeWidth(width)
    return run({
      from: width,
      to: shape.strokeWidth,
      duration: SETTLE_MS / 1000,
      onUpdate: (value) => {
        // Leave a width the Operator picked during the animation alone.
        if (line.strokeWidth() !== width) return
        width = value
        line.strokeWidth(value)
      }
    })
  }
  if (shape.kind === 'highlight') {
    const rect = group.findOne('Rect')
    if (!rect) return
    return run({
      from: WET_HIGHLIGHT_OPACITY,
      to: HIGHLIGHT_OPACITY,
      duration: DRY_MS / 1000,
      onUpdate: (v) => rect.opacity(v)
    })
  }
  if (shape.kind === 'arrow') {
    const arrow = group.findOne('Arrow') as Konva.Arrow | undefined
    if (!arrow) return
    const length = arrow.pointerLength()
    const width = arrow.pointerWidth()
    const size = (k: number) => {
      arrow.pointerLength(length * k)
      arrow.pointerWidth(width * k)
    }
    size(HEAD_POP[0])
    return run({
      from: HEAD_POP[0],
      to: HEAD_POP,
      duration: HEAD_POP_MS / 1000,
      onUpdate: size,
      onComplete: () => size(1)
    })
  }
  if (shape.kind !== 'rect' && shape.kind !== 'redact' && shape.kind !== 'label') return
  // Scaled about its middle, then put back where it was.
  const box = paintedBox(shape)
  const cx = box.x + box.w / 2
  const cy = box.y + box.h / 2
  group.position({ x: cx, y: cy })
  group.offset({ x: cx, y: cy })
  const place = (k: number) => group.scale({ x: k, y: k })
  const reset = () => {
    group.position({ x: 0, y: 0 })
    group.offset({ x: 0, y: 0 })
    place(1)
  }
  place(SETTLE_FROM)
  const stop = run({
    from: SETTLE_FROM,
    to: 1,
    duration: SETTLE_MS / 1000,
    ease: SPRING,
    onUpdate: place,
    onComplete: reset
  })
  return () => {
    stop()
    reset()
  }
}

interface Props {
  shape: AnnotationShape
  // Being dragged: the shape rises on a shadow.
  lifted: boolean
  // Still being drawn: the shape enters when the drag that draws it ends.
  drawing?: boolean
  onHover?: (id: string | null) => void
  children: ReactNode
}

/**
 * One annotation on the stage. The group carries the annotation's id, which is
 * how a press on any of its parts finds the annotation it belongs to.
 */
export function ShapeSlot({ shape, lifted, drawing = false, onHover, children }: Props) {
  const ref = useRef<Konva.Group>(null)
  const liftedBefore = useRef(false)
  const drawingBefore = useRef(drawing)

  useLayoutEffect(() => {
    const group = ref.current
    const ended = drawingBefore.current && !drawing
    drawingBefore.current = drawing
    if (!group || !ended || motionReduced()) return
    return enter(group, shape)
    // Only the end of the drawing starts it, not a later edit of the shape.
  }, [drawing])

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
