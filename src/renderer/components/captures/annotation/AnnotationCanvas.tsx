import { Stage, Layer, Image as KonvaImage, Text } from 'react-konva'
import useImage from 'use-image'
import { useCallback, useEffect, useRef, useState } from 'react'
import type Konva from 'konva'
import type { AnnotationShape } from '@shared/types'
import type { RosterHue } from '@shared/memberHues'
import type {
  AnnotationTool,
  Deletion
} from '@renderer/components/captures/annotation/useAnnotationEditor'
import { RectShape } from '@renderer/components/captures/annotation/shapes/RectShape'
import { ArrowShape } from '@renderer/components/captures/annotation/shapes/ArrowShape'
import { RedactShape } from '@renderer/components/captures/annotation/shapes/RedactShape'
import { PinShape } from '@renderer/components/captures/annotation/shapes/PinShape'
import { ShapeSlot } from '@renderer/components/captures/annotation/ShapeSlot'
import { SelectionOverlay } from '@renderer/components/captures/annotation/SelectionOverlay'
import { DeleteGhosts } from '@renderer/components/captures/annotation/DeleteGhosts'
import {
  boxFromPoints,
  touchesBox,
  translateShape,
  type Box,
  type Point
} from '@renderer/components/captures/annotation/shapeGeometry'

interface Props {
  imageUrl: string
  imageWidth: number
  imageHeight: number
  shapes: AnnotationShape[]
  draft: AnnotationShape | null
  selectedIds?: string[]
  // Replaces the selection.
  onSelect?: (ids: string[]) => void
  // Moves the selection by this many image pixels, as one step.
  onMove?: (dx: number, dy: number) => void
  // The last delete of a selection, whose shapes shrink away.
  deletion?: Deletion | null
  editable?: boolean
  tool?: AnnotationTool
  color?: string
  strokeWidth?: number
  onDraftBegin?: (shape: AnnotationShape) => void
  onDraftExtend?: (patch: Partial<Omit<AnnotationShape, 'kind' | 'id'>>) => void
  onDraftCommit?: () => void
  onPinDrop?: (x: number, y: number) => void
  onPinClick?: (pinId: string) => void
  // The member hue of the layer's author, whose color every pin takes.
  pinHue?: RosterHue
  containerWidth: number
  containerHeight: number
  scale: number
  panX: number
  panY: number
  onZoomAt?: (deltaUserScale: number, cursorX: number, cursorY: number) => void
  onPan?: (dx: number, dy: number) => void
  onResetView?: () => void
}

function uid(): string {
  return crypto.randomUUID()
}

/** The bit a move's `buttons` sets while `button` is held; middle and right swap places. */
function heldBit(button: number): number {
  if (button === 1) return 4
  if (button === 2) return 2
  return 1 << button
}

// Screen pixels a press travels before it moves the selection or draws a box,
// so a click that slips a little still only selects.
const DRAG_SLOP = 3

const NO_IDS: string[] = []

// A press on a selected annotation, which moves the selection once it travels.
interface MoveGesture {
  button: number
  // Image pixels, and the screen point for the slop.
  start: Point
  screen: Point
  pressedId: string
  // A press on one of several selected annotations narrows the selection to
  // it when the press ends without a move.
  narrowTo: string[] | null
  moving: boolean
}

// A press on empty space with Select, which draws a box that selects.
interface BoxGesture {
  button: number
  start: Point
  screen: Point
  // Shift adds what the box touches to the selection.
  adding: string[] | null
  drawing: boolean
}

export function AnnotationCanvas(props: Props) {
  const {
    imageUrl,
    imageWidth,
    imageHeight,
    shapes,
    draft,
    selectedIds = NO_IDS,
    onSelect,
    onMove,
    deletion = null,
    editable = false,
    tool = 'select',
    color = '#ef4444',
    strokeWidth = 3,
    onDraftBegin,
    onDraftExtend,
    onDraftCommit,
    onPinDrop,
    onPinClick,
    pinHue,
    containerWidth,
    containerHeight,
    scale,
    panX,
    panY,
    onZoomAt,
    onPan,
    onResetView
  } = props
  const [image, imageStatus] = useImage(imageUrl)

  const handleWheel = useCallback(
    (e: Konva.KonvaEventObject<WheelEvent>) => {
      e.evt.preventDefault()
      const stage = e.target.getStage()
      if (!stage) return
      const pos = stage.getPointerPosition()
      if (!pos) return
      if (e.evt.ctrlKey || e.evt.metaKey) {
        const delta = Math.pow(1.1, -e.evt.deltaY / 100)
        onZoomAt?.(delta, pos.x, pos.y)
      } else if (e.evt.shiftKey) {
        onPan?.(-e.evt.deltaY, 0)
      } else {
        onPan?.(-e.evt.deltaX, -e.evt.deltaY)
      }
    },
    [onZoomAt, onPan]
  )

  const stageRef = useRef<Konva.Stage>(null)
  // Each gesture keeps the button that started it, and only that button's release ends it.
  const panStateRef = useRef<{ x: number; y: number; button: number } | null>(null)
  const drawButtonRef = useRef<number | null>(null)
  // Where the current draft was pressed, in image pixels. A box draft cannot
  // give it back: its x and y are the top left corner, which moves with the drag.
  const pressPointRef = useRef<{ x: number; y: number } | null>(null)
  const moveRef = useRef<MoveGesture | null>(null)
  const boxRef = useRef<BoxGesture | null>(null)
  // How far the selection has been dragged, in image pixels, until the release stores it.
  const [offset, setOffsetState] = useState<Point | null>(null)
  const [marquee, setMarqueeState] = useState<Box | null>(null)
  // Mirror the two, for a release that comes before React draws the last move.
  const offsetRef = useRef<Point | null>(null)
  const marqueeRef = useRef<Box | null>(null)
  const setOffset = (next: Point | null) => {
    offsetRef.current = next
    setOffsetState(next)
  }
  const setMarquee = (next: Box | null) => {
    marqueeRef.current = next
    setMarqueeState(next)
  }
  const [hoverId, setHoverId] = useState<string | null>(null)

  // Leaving annotating ends a move or a box half done, so no later release stores it.
  const [wasEditable, setWasEditable] = useState(editable)
  if (wasEditable !== editable) {
    setWasEditable(editable)
    if (!editable) {
      setOffsetState(null)
      setMarqueeState(null)
      setHoverId(null)
    }
  }
  useEffect(() => {
    if (editable) return
    moveRef.current = null
    boxRef.current = null
    offsetRef.current = null
    marqueeRef.current = null
  }, [editable])

  const pointer = (stage: Konva.Stage, evt?: MouseEvent): Point | null => {
    // The stage records the pointer only over its own element.
    if (evt) stage.setPointersPositions(evt)
    return stage.getRelativePointerPosition()
  }

  /** Presses on an annotation: Shift adds or removes it, and a plain press starts a move. */
  const pressShape = (id: string, e: Konva.KonvaEventObject<MouseEvent>, at: Point) => {
    if (e.evt.shiftKey) {
      onSelect?.(
        selectedIds.includes(id) ? selectedIds.filter((s) => s !== id) : [...selectedIds, id]
      )
      return
    }
    const already = selectedIds.includes(id)
    if (!already) onSelect?.([id])
    moveRef.current = {
      button: e.evt.button,
      start: at,
      screen: { x: e.evt.clientX, y: e.evt.clientY },
      pressedId: id,
      narrowTo: already && selectedIds.length > 1 ? [id] : null,
      moving: false
    }
  }

  const finishMove = () => {
    const gesture = moveRef.current
    moveRef.current = null
    if (!gesture) return
    if (gesture.moving) {
      const moved = offsetRef.current
      setOffset(null)
      if (moved && (moved.x !== 0 || moved.y !== 0)) onMove?.(moved.x, moved.y)
      return
    }
    if (gesture.narrowTo) onSelect?.(gesture.narrowTo)
    const pressed = shapes.find((s) => s.id === gesture.pressedId)
    if (pressed?.kind === 'pin') onPinClick?.(pressed.pinId)
  }

  const finishBox = () => {
    const gesture = boxRef.current
    const marquee = marqueeRef.current
    boxRef.current = null
    setMarquee(null)
    if (!gesture?.drawing || !marquee) return
    const view = { scale, imageWidth, imageHeight }
    const touched = shapes.filter((s) => touchesBox(s, marquee, view)).map((s) => s.id)
    const kept = gesture.adding ?? []
    onSelect?.([...kept, ...touched.filter((id) => !kept.includes(id))])
  }

  const handleMouseDown = useCallback(
    (e: Konva.KonvaEventObject<MouseEvent>) => {
      const stage = e.target.getStage()
      if (!stage) return
      const isMiddle = e.evt.button === 1
      const isHand = tool === 'hand'
      if (isMiddle || (isHand && e.evt.button === 0)) {
        e.evt.preventDefault()
        panStateRef.current = { x: e.evt.clientX, y: e.evt.clientY, button: e.evt.button }
        return
      }
      if (!editable) {
        if (e.target === stage) onSelect?.([])
        return
      }
      // One gesture at a time: a second button pressed during a move or a box does nothing.
      if (moveRef.current || boxRef.current) return
      const pos = stage.getRelativePointerPosition()
      if (!pos) return
      const left = e.evt.button === 0
      if (e.target !== stage) {
        const slot = e.target.findAncestor('.annotation', true)
        if (slot && left) pressShape(slot.id(), e, pos)
        return
      }
      if (tool === 'select') {
        if (!left) return
        boxRef.current = {
          button: e.evt.button,
          start: pos,
          screen: { x: e.evt.clientX, y: e.evt.clientY },
          adding: e.evt.shiftKey ? selectedIds : null,
          drawing: false
        }
        if (!e.evt.shiftKey) onSelect?.([])
        return
      }
      onSelect?.([])
      const x = pos.x
      const y = pos.y
      if (tool === 'pin') {
        onPinDrop?.(x, y)
        return
      }
      const beginDraft = (shape: AnnotationShape) => {
        pressPointRef.current = { x, y }
        drawButtonRef.current = e.evt.button
        onDraftBegin?.(shape)
      }
      if (tool === 'rect') {
        beginDraft({
          kind: 'rect',
          id: uid(),
          x,
          y,
          w: 0,
          h: 0,
          stroke: color,
          strokeWidth
        })
      } else if (tool === 'highlight') {
        beginDraft({ kind: 'highlight', id: uid(), x, y, w: 0, h: 0, color })
      } else if (tool === 'redact') {
        beginDraft({ kind: 'redact', id: uid(), x, y, w: 0, h: 0, mode: 'solid' })
      } else if (tool === 'arrow') {
        beginDraft({
          kind: 'arrow',
          id: uid(),
          x1: x,
          y1: y,
          x2: x,
          y2: y,
          stroke: color,
          strokeWidth
        })
      }
    },
    [editable, tool, color, strokeWidth, selectedIds, onSelect, onDraftBegin, onPinDrop]
  )

  const handleMouseMove = useCallback(
    (evt: MouseEvent) => {
      // A gesture whose button is up was released where the window could not hear
      // it, as when focus left mid-drag, so it ends before this move counts.
      const isUp = (button: number) => (evt.buttons & heldBit(button)) === 0
      if (panStateRef.current && isUp(panStateRef.current.button)) panStateRef.current = null
      if (panStateRef.current) {
        const dx = evt.clientX - panStateRef.current.x
        const dy = evt.clientY - panStateRef.current.y
        panStateRef.current = { ...panStateRef.current, x: evt.clientX, y: evt.clientY }
        onPan?.(dx, dy)
        return
      }
      const gesture = moveRef.current ?? boxRef.current
      if (gesture) {
        if (isUp(gesture.button)) {
          if (moveRef.current) finishMove()
          else finishBox()
          return
        }
        const stage = stageRef.current
        const pos = stage && pointer(stage, evt)
        if (!pos) return
        const travelled = Math.hypot(evt.clientX - gesture.screen.x, evt.clientY - gesture.screen.y)
        const move = moveRef.current
        if (move) {
          if (!move.moving && travelled < DRAG_SLOP) return
          move.moving = true
          setOffset({ x: pos.x - move.start.x, y: pos.y - move.start.y })
          return
        }
        const box = boxRef.current
        if (!box || (!box.drawing && travelled < DRAG_SLOP)) return
        box.drawing = true
        setMarquee(boxFromPoints(box.start, pos))
        return
      }
      if (!editable || !draft || drawButtonRef.current === null) return
      if (isUp(drawButtonRef.current)) {
        drawButtonRef.current = null
        onDraftCommit?.()
        return
      }
      const stage = stageRef.current
      const pos = stage && pointer(stage, evt)
      if (!pos) return
      const x = pos.x
      const y = pos.y
      if (draft.kind === 'arrow') {
        onDraftExtend?.({ x2: x, y2: y })
      } else if (draft.kind === 'rect' || draft.kind === 'highlight' || draft.kind === 'redact') {
        const start = pressPointRef.current
        if (!start) return
        onDraftExtend?.({
          x: Math.min(start.x, x),
          y: Math.min(start.y, y),
          w: Math.abs(x - start.x),
          h: Math.abs(y - start.y)
        })
      }
    },
    [
      editable,
      draft,
      shapes,
      scale,
      imageWidth,
      imageHeight,
      onSelect,
      onMove,
      onPinClick,
      onDraftExtend,
      onDraftCommit,
      onPan
    ]
  )

  const handleMouseUp = useCallback(
    (evt: MouseEvent) => {
      if (panStateRef.current?.button === evt.button) {
        panStateRef.current = null
        return
      }
      if (moveRef.current?.button === evt.button) {
        finishMove()
        return
      }
      if (boxRef.current?.button === evt.button) {
        finishBox()
        return
      }
      if (!editable || !draft || drawButtonRef.current !== evt.button) return
      drawButtonRef.current = null
      onDraftCommit?.()
    },
    [
      editable,
      draft,
      shapes,
      scale,
      imageWidth,
      imageHeight,
      onSelect,
      onMove,
      onPinClick,
      onDraftCommit
    ]
  )

  // On the window, not the stage: the stage hears a move or a release only over
  // its own element, so a drag released past the viewer's edge would never end.
  useEffect(() => {
    window.addEventListener('mousemove', handleMouseMove)
    window.addEventListener('mouseup', handleMouseUp)
    return () => {
      window.removeEventListener('mousemove', handleMouseMove)
      window.removeEventListener('mouseup', handleMouseUp)
    }
  }, [handleMouseMove, handleMouseUp])

  const handleDblClick = useCallback(
    (e: Konva.KonvaEventObject<MouseEvent>) => {
      const stage = e.target.getStage()
      if (!stage) return
      if (e.target !== stage) return
      onResetView?.()
    },
    [onResetView]
  )

  // While a drag moves the selection, it is drawn where it would land.
  const selected = new Set(selectedIds)
  const placed = offset
    ? shapes.map((s) => (selected.has(s.id) ? translateShape(s, offset.x, offset.y) : s))
    : shapes
  const allShapes = draft ? [...placed, draft] : placed
  const redacts = allShapes.filter((s) => s.kind === 'redact')
  const markup = allShapes.filter(
    (s) => s.kind === 'rect' || s.kind === 'highlight' || s.kind === 'arrow'
  )
  const pins = allShapes.filter((s) => s.kind === 'pin')
  const view = { scale, imageWidth, imageHeight }
  const onHover = editable ? setHoverId : undefined

  const drawShape = (s: AnnotationShape, listening: boolean) => {
    if (s.kind === 'redact') return <RedactShape shape={s} listening={listening} />
    if (s.kind === 'arrow') return <ArrowShape shape={s} listening={listening} />
    if (s.kind === 'pin') {
      return (
        <PinShape
          shape={s}
          hue={pinHue}
          scale={scale}
          imageWidth={imageWidth}
          imageHeight={imageHeight}
          listening={listening}
        />
      )
    }
    return <RectShape shape={s} listening={listening} />
  }
  const slot = (s: AnnotationShape, listening: boolean) => (
    <ShapeSlot
      key={s.id}
      shape={s}
      lifted={offset !== null && selected.has(s.id)}
      onHover={onHover}
    >
      {drawShape(s, listening)}
    </ShapeSlot>
  )

  return (
    <Stage
      ref={stageRef}
      width={containerWidth}
      height={containerHeight}
      scaleX={scale}
      scaleY={scale}
      x={panX}
      y={panY}
      onMouseDown={handleMouseDown}
      onWheel={handleWheel}
      onDblClick={handleDblClick}
    >
      <Layer listening={false}>
        {image && <KonvaImage image={image} x={0} y={0} width={imageWidth} height={imageHeight} />}
        {imageStatus === 'failed' && (
          <Text
            text="Failed to load image"
            x={0}
            y={imageHeight / 2 - 10}
            width={imageWidth}
            align="center"
            fontSize={20}
            fill="#ef4444"
          />
        )}
      </Layer>
      <Layer>
        {redacts.map((s) => slot(s, editable))}
        {markup.map((s) => slot(s, editable))}
        {/* A pin listens while reading too, to keep its pointer. */}
        {pins.map((s) => slot(s, true))}
        <DeleteGhosts deletion={deletion} draw={(s) => drawShape(s, false)} />
      </Layer>
      {editable && (
        <Layer listening={false}>
          <SelectionOverlay
            selected={placed.filter((s) => selected.has(s.id))}
            hovered={offset ? null : (placed.find((s) => s.id === hoverId) ?? null)}
            marquee={marquee}
            view={view}
          />
        </Layer>
      )}
    </Stage>
  )
}
