import { Circle, Group, Rect } from 'react-konva'
import type Konva from 'konva'
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { AnnotationShape } from '@shared/types'
import { ACCENT, motionReduced, run } from '@renderer/components/captures/annotation/canvasMotion'
import {
  BOX_HANDLES,
  handlePoint,
  paintedBox,
  pinHead,
  type Box,
  type BoxShape,
  type Handle,
  type PinView
} from '@renderer/components/captures/annotation/shapeGeometry'

// Sizes in screen pixels. The stage is scaled by the zoom, so each is divided by it.
const OUTLINE_GAP = 4
const OUTLINE_WIDTH = 1.5
const HOVER_OPACITY = 0.35
const APPEAR_MS = 160
const HANDLE_SIZE = 9
const HANDLE_END = 11
const HANDLE_RADIUS = 2
const HANDLE_MS = 200
const HANDLE_STAGGER_MS = 20

// Each handle's cursor: the resize cursor for its edge.
export const HANDLE_CURSORS: Record<Handle, string> = {
  nw: 'nwse-resize',
  se: 'nwse-resize',
  ne: 'nesw-resize',
  sw: 'nesw-resize',
  n: 'ns-resize',
  s: 'ns-resize',
  e: 'ew-resize',
  w: 'ew-resize',
  start: 'move',
  end: 'move'
}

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
  const box = outlineBox(shape, view)
  return <Rect x={box.x} y={box.y} width={box.w} height={box.h} {...line} />
}

/** The outline of a box shape, on which its handles sit. */
function outlineBox(shape: BoxShape, view: PinView): Box {
  const gap = OUTLINE_GAP / view.scale
  const box = paintedBox(shape)
  return { x: box.x - gap, y: box.y - gap, w: box.w + 2 * gap, h: box.h + 2 * gap }
}

/**
 * One handle, white with an accent border, filled with the accent while the pointer is on it.
 * Each comes in a little after the one before.
 */
function HandleMark({
  handle,
  at,
  order,
  view
}: {
  handle: Handle
  at: { x: number; y: number }
  order: number
  view: PinView
}) {
  const ref = useRef<Konva.Shape>(null)
  const [hot, setHot] = useState(false)
  const px = 1 / view.scale
  useLayoutEffect(() => {
    const node = ref.current
    if (!node || motionReduced()) return
    node.opacity(0)
    node.scale({ x: 0.6, y: 0.6 })
    return run({
      from: 0,
      to: 1,
      duration: HANDLE_MS / 1000,
      delay: (order * HANDLE_STAGGER_MS) / 1000,
      onUpdate: (v) => {
        node.opacity(v)
        node.scale({ x: 0.6 + 0.4 * v, y: 0.6 + 0.4 * v })
      }
    })
  }, [order])
  const look = {
    id: `handle-${handle}`,
    name: 'resize-handle',
    handle,
    fill: hot ? ACCENT : '#ffffff',
    stroke: ACCENT,
    strokeWidth: OUTLINE_WIDTH * px,
    // Drawn straight while it fades in, without a buffer canvas for its stroke.
    perfectDrawEnabled: false,
    onMouseEnter: (e: Konva.KonvaEventObject<MouseEvent>) => {
      setHot(true)
      const stage = e.target.getStage()
      if (stage) stage.container().style.cursor = HANDLE_CURSORS[handle]
    },
    onMouseLeave: (e: Konva.KonvaEventObject<MouseEvent>) => {
      setHot(false)
      // A resize keeps its cursor while the pointer runs ahead of the handle.
      const stage = e.target.getStage()
      if (stage && e.evt.buttons === 0) stage.container().style.cursor = ''
    }
  }
  if (handle === 'start' || handle === 'end') {
    return (
      <Circle
        ref={ref as React.Ref<Konva.Circle>}
        x={at.x}
        y={at.y}
        radius={(HANDLE_END / 2) * px}
        {...look}
      />
    )
  }
  const size = HANDLE_SIZE * px
  return (
    <Rect
      ref={ref as React.Ref<Konva.Rect>}
      x={at.x}
      y={at.y}
      width={size}
      height={size}
      offsetX={size / 2}
      offsetY={size / 2}
      cornerRadius={HANDLE_RADIUS * px}
      {...look}
    />
  )
}

/** The handles of the one selected annotation: eight on a box, its two ends on an arrow, none on a pin. */
function Handles({ shape, view }: { shape: AnnotationShape; view: PinView }) {
  if (shape.kind === 'pin') return null
  const marks: { handle: Handle; at: { x: number; y: number } }[] =
    shape.kind === 'arrow'
      ? [
          { handle: 'start', at: { x: shape.x1, y: shape.y1 } },
          { handle: 'end', at: { x: shape.x2, y: shape.y2 } }
        ]
      : BOX_HANDLES.filter(
          (handle) => shape.kind !== 'label' || handle === 'w' || handle === 'e'
        ).map((handle) => ({ handle, at: handlePoint(outlineBox(shape, view), handle) }))
  return (
    <>
      {marks.map(({ handle, at }, order) => (
        <HandleMark key={handle} handle={handle} at={at} order={order} view={view} />
      ))}
    </>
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
  // Whether the one selected annotation shows its handles.
  handles: boolean
  view: PinView
}

/** What the editor draws over the annotations: outlines and the selection box. */
export function SelectionOverlay({ selected, hovered, marquee, handles, view }: Props) {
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
      {handles && selected.length === 1 && (
        <Handles key={selected[0].id} shape={selected[0]} view={view} />
      )}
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
