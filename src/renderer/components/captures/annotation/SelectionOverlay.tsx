import { Circle, Group, Rect } from 'react-konva'
import type Konva from 'konva'
import { useLayoutEffect, useRef, type ReactNode } from 'react'
import type { AnnotationShape } from '@shared/types'
import { ACCENT, motionReduced, run } from '@renderer/components/captures/annotation/canvasMotion'
import {
  paintedBox,
  pinHead,
  type Box,
  type PinView
} from '@renderer/components/captures/annotation/shapeGeometry'

// Sizes in screen pixels. The stage is scaled by the zoom, so each is divided by it.
const OUTLINE_GAP = 4
const OUTLINE_WIDTH = 1.5
const HOVER_OPACITY = 0.35
const APPEAR_MS = 160

function arrowHalfWidth(shape: Extract<AnnotationShape, { kind: 'arrow' }>): number {
  // ArrowShape's head, which is wider than the line.
  return Math.max(Math.max(8, shape.strokeWidth * 4), shape.strokeWidth) / 2
}

/** A line 1.5 px wide, 4 px outside the annotation, at screen size at any zoom. */
function Outline({ shape, view }: { shape: AnnotationShape; view: PinView }) {
  const gap = OUTLINE_GAP / view.scale
  const line = { stroke: ACCENT, strokeWidth: OUTLINE_WIDTH / view.scale, listening: false }
  if (shape.kind === 'pin') {
    const head = pinHead(shape, view)
    return <Circle x={head.x} y={head.y} radius={head.r + gap} {...line} />
  }
  if (shape.kind === 'arrow') {
    const dx = shape.x2 - shape.x1
    const dy = shape.y2 - shape.y1
    const half = arrowHalfWidth(shape) + gap
    return (
      <Group x={shape.x1} y={shape.y1} rotation={(Math.atan2(dy, dx) * 180) / Math.PI}>
        <Rect
          x={-half}
          y={-half}
          width={Math.hypot(dx, dy) + 2 * half}
          height={2 * half}
          cornerRadius={half}
          {...line}
        />
      </Group>
    )
  }
  const box = paintedBox(shape)
  return (
    <Rect
      x={box.x - gap}
      y={box.y - gap}
      width={box.w + 2 * gap}
      height={box.h + 2 * gap}
      {...line}
    />
  )
}

/** Fades its contents in once, when it mounts. */
function Appear({ children }: { children: ReactNode }) {
  const ref = useRef<Konva.Group>(null)
  useLayoutEffect(() => {
    const group = ref.current
    if (!group || motionReduced()) return
    group.opacity(0)
    return run({
      from: 0,
      to: 1,
      duration: APPEAR_MS / 1000,
      onUpdate: (v) => group.opacity(v)
    })
  }, [])
  return (
    <Group ref={ref} listening={false}>
      {children}
    </Group>
  )
}

interface Props {
  selected: AnnotationShape[]
  hovered: AnnotationShape | null
  // The box a drag from empty space is drawing, in image pixels.
  marquee: Box | null
  view: PinView
}

/** What the editor draws over the annotations: outlines and the selection box. */
export function SelectionOverlay({ selected, hovered, marquee, view }: Props) {
  const px = 1 / view.scale
  return (
    <>
      {hovered && !selected.some((s) => s.id === hovered.id) && (
        <Group opacity={HOVER_OPACITY} listening={false}>
          <Outline shape={hovered} view={view} />
        </Group>
      )}
      {selected.map((shape) => (
        <Appear key={shape.id}>
          <Outline shape={shape} view={view} />
        </Appear>
      ))}
      {marquee && (
        <Rect
          name="selection-box"
          x={marquee.x}
          y={marquee.y}
          width={marquee.w}
          height={marquee.h}
          stroke={ACCENT}
          strokeWidth={px}
          fill="rgba(79, 82, 224, 0.1)"
          cornerRadius={2 * px}
          listening={false}
        />
      )}
    </>
  )
}
