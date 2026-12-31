import { Stage, Layer, Group, Image as KonvaImage, Text } from 'react-konva'
import { Lock } from 'lucide-react'
import useImage from 'use-image'
import { useCallback, useEffect, useRef, useState } from 'react'
import type Konva from 'konva'
import { LabelField } from '@renderer/components/captures/annotation/LabelField'
import { DrawShape } from '@renderer/components/captures/annotation/shapes/DrawShape'
import { TextShape } from '@renderer/components/captures/annotation/shapes/TextShape'
import type { AnnotationShape, LabelSize } from '@shared/types'
import { inDrawingOrder } from '@shared/annotationOrder'
import { pinColorFor, type RosterHue } from '@shared/memberHues'
import { formatRelativeTime } from '@renderer/lib/formatRelativeTime'
import type {
  AnnotationTool,
  DraftPatch,
  Deletion
} from '@renderer/components/captures/annotation/useAnnotationEditor'
import { RectShape } from '@renderer/components/captures/annotation/shapes/RectShape'
import { ArrowShape } from '@renderer/components/captures/annotation/shapes/ArrowShape'
import {
  RedactionTag,
  RedactShape
} from '@renderer/components/captures/annotation/shapes/RedactShape'
import { PinShape } from '@renderer/components/captures/annotation/shapes/PinShape'
import { PinWarningBadge } from '@renderer/components/captures/annotation/shapes/PinWarningBadge'
import { pinsUnderRedaction } from '@renderer/components/captures/annotation/pinWarning'
import {
  REDACTION_TEXT,
  type RedactionScope
} from '@renderer/components/captures/annotation/redactionScope'
import { isPin } from '@renderer/components/captures/annotation/pinGeometry'
import { ShapeSlot } from '@renderer/components/captures/annotation/ShapeSlot'
import {
  HANDLE_CURSORS,
  SelectionOverlay
} from '@renderer/components/captures/annotation/SelectionOverlay'
import { DeleteGhosts } from '@renderer/components/captures/annotation/DeleteGhosts'
import {
  MEMBER_OPACITY,
  hoverTagText,
  marked,
  memberRedactionText,
  tagAnchor,
  type MemberLayerView
} from '@renderer/components/captures/annotation/memberLayers'
import {
  boxFromPoints,
  drawnHandle,
  handleAt,
  readout,
  resizeShape,
  snap45,
  squareCorner,
  touchesBox,
  translateShape,
  type Box,
  type Handle,
  type Point
} from '@renderer/components/captures/annotation/shapeGeometry'

interface Props {
  // Absent, the canvas draws the annotations alone, over a picture shown by other means (#2552).
  imageUrl?: string
  imageWidth: number
  imageHeight: number
  shapes: AnnotationShape[]
  // The annotations' layer, faded as it is hidden and shown; the image keeps full strength.
  shapesOpacity?: number
  draft: AnnotationShape | null
  selectedIds?: string[]
  // Replaces the selection.
  onSelect?: (ids: string[]) => void
  // Moves the selection by this many image pixels, as one step.
  onMove?: (dx: number, dy: number) => void
  // The last delete of a selection, whose shapes shrink away.
  deletion?: Deletion | null
  // Stores a shape resized from its handles, as one step.
  onShapeChange?: (next: AnnotationShape) => void
  editable?: boolean
  // The report's look: every mark in the order the report prints it, Redactions solid black.
  preview?: boolean
  // Which export hides what a Redaction covers, for the words on the canvas.
  redactionScope?: RedactionScope
  tool?: AnnotationTool
  color?: string
  strokeWidth?: number
  labelSize?: LabelSize
  onLabelFinish?: (text: string) => void
  onDraftCancel?: () => void
  onDraftBegin?: (shape: AnnotationShape) => void
  onDraftExtend?: (patch: DraftPatch) => void
  // Stores the draft, and returns what was stored: nothing when it was too small to keep.
  onDraftCommit?: () => AnnotationShape | null | void
  onPinDrop?: (x: number, y: number) => void
  onPinClick?: (pinId: string) => void
  // The member hue of the layer's author, whose color every pin takes.
  pinHue?: RosterHue
  // The pin just dropped, which plays its drop.
  droppedPinId?: string | null
  // Other members' annotations (#2546), beneath this installation's: dimmed, each with its
  // author's name, and outside every gesture that selects or changes an annotation. In the preview
  // they are the members the report prints, drawn as it draws them.
  members?: MemberLayerView[]
  // How far each member's annotations have faded in or out, 0 to 1, by installation id.
  memberFade?: Record<string, number>
  // How far this installation's have, which Layers can switch off too (#2547). Below 1 they hear
  // no press, so none is taken while they go.
  ownFade?: number
  // A press on another member's annotation, which this installation cannot change.
  onMemberPress?: (member: MemberLayerView, shape: AnnotationShape) => void
  // Every Redaction of another member that the report prints, one switched off in Layers included:
  // the warning on a pin reads them with this installation's.
  memberRedactions?: readonly AnnotationShape[]
  // Another member's pin chosen in the Pins tab, by shape id, ringed as a selection is.
  focusedMemberPin?: { authorInstallationId: string; shapeId: string } | null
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
const NO_MEMBERS: MemberLayerView[] = []
const NO_SHAPES: readonly AnnotationShape[] = []

// The name tag over another member's annotation: 10 px, 600, light text on near-black, with a
// dot in the member's color (#2546).
const TAG_GAP = 4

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

// A press on a handle of the one selected annotation, which resizes it.
interface ResizeGesture {
  button: number
  handle: Handle
  // Image pixels, and the screen point for the slop.
  start: Point
  screen: Point
  shape: AnnotationShape
  resizing: boolean
}

// What a drag step reads from a pointer or key event: where the pointer is, and Shift.
interface PointerState {
  clientX: number
  clientY: number
  shiftKey: boolean
}

// Screen pixels from the dragged handle to the readout's top left, and the room the readout
// takes before it moves to the other side of the corner, inside the viewer.
const READOUT_GAP = 10
const READOUT_ROOM_X = 120
const READOUT_ROOM_Y = 28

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
    shapesOpacity = 1,
    draft,
    selectedIds = NO_IDS,
    onSelect,
    onMove,
    deletion = null,
    onShapeChange,
    editable = false,
    preview = false,
    redactionScope = 'report',
    tool = 'select',
    color = '#ef4444',
    strokeWidth = 3,
    labelSize = 'M',
    onLabelFinish,
    onDraftCancel,
    onDraftBegin,
    onDraftExtend,
    onDraftCommit,
    onPinDrop,
    onPinClick,
    pinHue,
    droppedPinId = null,
    members = NO_MEMBERS,
    memberFade,
    ownFade = 1,
    onMemberPress,
    memberRedactions = NO_SHAPES,
    focusedMemberPin = null,
    containerWidth,
    containerHeight,
    scale,
    panX,
    panY,
    onZoomAt,
    onPan,
    onResetView
  } = props
  const [image, imageStatus] = useImage(imageUrl ?? '')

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
  // The Redaction released last, whose hatching wipes in.
  const [appearingId, setAppearingId] = useState<string | null>(null)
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
  // Another member's annotation under the pointer, which comes up to full strength.
  const [memberHover, setMemberHover] = useState<string | null>(null)
  const resizeRef = useRef<ResizeGesture | null>(null)
  // The resized shape until the release stores it, mirrored as the offset is.
  const [resized, setResizedState] = useState<AnnotationShape | null>(null)
  const resizedRef = useRef<AnnotationShape | null>(null)
  const setResized = (next: AnnotationShape | null) => {
    resizedRef.current = next
    setResizedState(next)
  }
  // Where the pointer is, in image pixels, while a shape is drawn or resized, for the readout.
  const [readoutHandle, setReadoutHandle] = useState<Handle | null>(null)
  // The last pointer position a drag step read, so Shift alone can redo the step.
  const lastPointerRef = useRef<{ clientX: number; clientY: number } | null>(null)

  // Leaving annotating ends a move or a box half done, so no later release stores it.
  const [wasEditable, setWasEditable] = useState(editable)
  if (wasEditable !== editable) {
    setWasEditable(editable)
    if (!editable) {
      setOffsetState(null)
      setMarqueeState(null)
      setHoverId(null)
      setResizedState(null)
      setReadoutHandle(null)
    }
  }
  useEffect(() => {
    if (editable) return
    moveRef.current = null
    boxRef.current = null
    resizeRef.current = null
    // A drag cut short by Esc or Shift+A hears no release; the next label must not take it.
    drawButtonRef.current = null
    offsetRef.current = null
    marqueeRef.current = null
    resizedRef.current = null
    const stage = stageRef.current
    if (stage) stage.container().style.cursor = ''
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

  const finishResize = () => {
    const gesture = resizeRef.current
    const next = resizedRef.current
    resizeRef.current = null
    setResized(null)
    setReadoutHandle(null)
    const stage = stageRef.current
    if (stage) stage.container().style.cursor = ''
    if (!gesture?.resizing || !next) return
    // Stored only while the shape is still the one pressed and still selected: an undo, a
    // delete or Esc during the drag leaves it alone.
    const current = shapes.find((s) => s.id === gesture.shape.id)
    const same = (a: AnnotationShape | undefined, b: AnnotationShape) =>
      JSON.stringify(a) === JSON.stringify(b)
    if (!same(current, gesture.shape) || !selectedIds.includes(gesture.shape.id)) return
    if (!same(next, gesture.shape)) onShapeChange?.(next)
  }

  /** One step of a resize, from a move or a Shift press or release. */
  const resizeTo = (evt: PointerState) => {
    const resize = resizeRef.current
    const stage = stageRef.current
    if (!resize || !stage) return
    const travelled = Math.hypot(evt.clientX - resize.screen.x, evt.clientY - resize.screen.y)
    if (!resize.resizing && travelled < DRAG_SLOP) return
    resize.resizing = true
    const pos = pointer(stage, evt as MouseEvent)
    if (!pos) return
    const { start, shape, handle } = resize
    setResized(resizeShape(shape, handle, pos.x - start.x, pos.y - start.y, evt.shiftKey))
    setReadoutHandle(handle)
  }

  /** One step of drawing, from a move or a Shift press or release. */
  const extendTo = (evt: PointerState) => {
    const stage = stageRef.current
    const start = pressPointRef.current
    if (!draft || !stage || !start) return
    const pos = pointer(stage, evt as MouseEvent)
    if (!pos) return
    // Shift keeps a rectangle square and an arrow on 45 degree steps.
    if (draft.kind === 'draw') {
      onDraftExtend?.({ point: pos })
    } else if (draft.kind === 'arrow') {
      const end = evt.shiftKey ? snap45(start, pos) : pos
      onDraftExtend?.({ x2: end.x, y2: end.y })
      setReadoutHandle('end')
    } else if (draft.kind === 'rect' || draft.kind === 'highlight' || draft.kind === 'redact') {
      const corner = evt.shiftKey && draft.kind === 'rect' ? squareCorner(start, pos) : pos
      onDraftExtend?.(boxFromPoints(start, corner))
      setReadoutHandle(drawnHandle(start, corner))
    }
  }

  // Stores the draft; a shape that is kept becomes the selection, and shows its handles.
  const commitDrawn = () => {
    drawButtonRef.current = null
    setReadoutHandle(null)
    const stored = onDraftCommit?.()
    // Every way a drag ends commits through here, so a kept Redaction always wipes in.
    if (draft?.kind === 'redact' && stored !== null) setAppearingId(draft.id)
    if (stored && stored.kind !== 'pin') onSelect?.([stored.id])
  }

  const screenAt = (p: Point): Point => ({ x: p.x * scale + panX, y: p.y * scale + panY })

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

  // Each of another member's annotations by the id of the group that draws it.
  const memberGroupId = (member: MemberLayerView, shape: AnnotationShape) =>
    `member-${member.authorInstallationId}-${shape.id}`
  const memberShapeById = new Map(
    members.flatMap((member) =>
      member.shapes.map((shape) => [memberGroupId(member, shape), { member, shape }] as const)
    )
  )

  // While reading, another member's annotation listens for its name tag alone, so a press there is
  // a press on the screenshot. Their pin holds a press, as this installation's does.
  const isEmpty = (target: Konva.Node, stage: Konva.Stage) => {
    if (target === stage) return true
    const theirs = !editable && target.findAncestor('.member-annotation', true)
    return theirs ? memberShapeById.get(theirs.id())?.shape.kind !== 'pin' : false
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
        if (isEmpty(e.target, stage)) onSelect?.([])
        return
      }
      // A click away finishes the field on blur without starting a second label.
      if (draft?.kind === 'label') return
      // One gesture at a time: a second button pressed during a move or a box does nothing.
      if (moveRef.current || boxRef.current || resizeRef.current) return
      const pos = stage.getRelativePointerPosition()
      if (!pos) return
      // A Shift press before the first move redoes the step from here, not from an older gesture.
      lastPointerRef.current = { clientX: e.evt.clientX, clientY: e.evt.clientY }
      const left = e.evt.button === 0
      // Otherwise the press blurs the field that just took focus.
      if (left && tool === 'label') e.evt.preventDefault()
      const handle = (e.target as Konva.Node).getAttr('handle') as Handle | undefined
      const sized = selectedIds.length === 1 && shapes.find((s) => s.id === selectedIds[0])
      if (handle && sized) {
        if (!left) return
        resizeRef.current = {
          button: e.evt.button,
          handle,
          start: pos,
          screen: { x: e.evt.clientX, y: e.evt.clientY },
          shape: sized,
          resizing: false
        }
        stage.container().style.cursor = HANDLE_CURSORS[handle]
        return
      }
      if (e.target !== stage) {
        // Another member's annotation is never pressed as one of this installation's: the press
        // is reported, and selects, moves and draws nothing.
        const theirs = e.target.findAncestor('.member-annotation', true)
        if (theirs) {
          const found = memberShapeById.get(theirs.id())
          if (found && left) onMemberPress?.(found.member, found.shape)
          return
        }
        const slot = e.target.findAncestor('.annotation', true)
        if (slot && left) {
          const hit = shapes.find((s) => s.id === slot.id())
          if (tool === 'label' && hit?.kind === 'label') {
            onSelect?.([])
            onDraftBegin?.(hit)
          } else pressShape(slot.id(), e, pos)
        }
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
      const x = pos.x
      const y = pos.y
      if (tool === 'pin') {
        // Not a click on empty space, which closes the open note: the editor lets go of the
        // selection itself, and keeps that note until the pin is stored.
        onPinDrop?.(x, y)
        return
      }
      onSelect?.([])
      if (tool === 'label') {
        drawButtonRef.current = null
        if (left)
          onDraftBegin?.({ kind: 'label', id: uid(), x, y, size: labelSize, color, text: '' })
        return
      }
      const beginDraft = (shape: AnnotationShape) => {
        pressPointRef.current = { x, y }
        drawButtonRef.current = e.evt.button
        onDraftBegin?.(shape)
      }
      if (tool === 'draw') {
        beginDraft({ kind: 'draw', id: uid(), points: [x, y], stroke: color, strokeWidth })
      } else if (tool === 'rect') {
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
    [
      editable,
      tool,
      color,
      strokeWidth,
      labelSize,
      draft,
      selectedIds,
      shapes,
      onSelect,
      onDraftBegin,
      onPinDrop,
      members,
      onMemberPress
    ]
  )

  // The last press, for a double-click on empty space: whether it travelled, whether it was the
  // first click of one, and whether it follows such a click.
  const viewClickRef = useRef<{
    screen: Point
    dragged: boolean
    first: boolean
    afterFirst: boolean
  } | null>(null)

  const handleMouseMove = useCallback(
    (evt: MouseEvent) => {
      const press = viewClickRef.current
      if (
        press &&
        Math.hypot(evt.clientX - press.screen.x, evt.clientY - press.screen.y) >= DRAG_SLOP
      )
        press.dragged = true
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
      const resize = resizeRef.current
      if (resize) {
        if (isUp(resize.button)) {
          finishResize()
          return
        }
        lastPointerRef.current = { clientX: evt.clientX, clientY: evt.clientY }
        resizeTo(evt)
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
        commitDrawn()
        return
      }
      lastPointerRef.current = { clientX: evt.clientX, clientY: evt.clientY }
      extendTo(evt)
    },
    [
      editable,
      draft,
      shapes,
      scale,
      imageWidth,
      imageHeight,
      panX,
      panY,
      onSelect,
      onMove,
      onPinClick,
      onShapeChange,
      onDraftExtend,
      onDraftCommit,
      onPan,
      selectedIds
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
      // The release stores what the last step drew: a Shift change has already redone it.
      if (resizeRef.current?.button === evt.button) {
        finishResize()
        return
      }
      // A label ends in its field, never on a release.
      if (!editable || !draft || draft.kind === 'label' || drawButtonRef.current !== evt.button)
        return
      commitDrawn()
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
      onShapeChange,
      onDraftExtend,
      onDraftCommit,
      selectedIds
    ]
  )

  // Shift pressed or let go with the pointer still redoes the step, so what is drawn and what
  // the release stores follow Shift.
  const handleShift = useCallback(
    (evt: KeyboardEvent) => {
      const last = lastPointerRef.current
      if (evt.key !== 'Shift' || !last) return
      const at = { ...last, shiftKey: evt.shiftKey }
      if (resizeRef.current) resizeTo(at)
      else if (editable && draft && drawButtonRef.current !== null) extendTo(at)
    },
    [editable, draft, shapes, scale, panX, panY, onDraftExtend]
  )
  useEffect(() => {
    window.addEventListener('keydown', handleShift)
    window.addEventListener('keyup', handleShift)
    return () => {
      window.removeEventListener('keydown', handleShift)
      window.removeEventListener('keyup', handleShift)
    }
  }, [handleShift])

  // Touch and pen run the same gestures through their pointer events (#2571 review). A touch
  // drag sends no mouse events at all, and Konva cancels the touch that presses a shape, so a
  // tap on one sends none either. One pointer at a time, as one mouse button is.
  const touchRef = useRef<{ id: number; button: number } | null>(null)

  // On the window, not the stage: the stage hears a move or a release only over
  // its own element, so a drag released past the viewer's edge would never end. The mouse
  // leaves a gesture a finger holds alone: a move with no button held would read as its release.
  useEffect(() => {
    const move = (evt: MouseEvent) => {
      if (!touchRef.current) handleMouseMove(evt)
    }
    const release = (evt: MouseEvent) => {
      if (!touchRef.current) handleMouseUp(evt)
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', release)
    return () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', release)
    }
  }, [handleMouseMove, handleMouseUp])
  const handlePointerDown = (e: Konva.KonvaEventObject<PointerEvent>) => {
    if (e.evt.pointerType === 'mouse') return
    // Cancelled, so no mouse events follow the touch and press the stage a second time.
    e.evt.preventDefault()
    const held = touchRef.current
    if (held) {
      // A second finger does nothing while the first holds a gesture.
      if (!e.evt.isPrimary) return
      // A first finger again means the last one's release went unheard: its gesture ends here,
      // as a mouse gesture does on the first move after a release the window missed.
      touchRef.current = null
      handleMouseUp({ button: held.button } as MouseEvent)
    }
    touchRef.current = { id: e.evt.pointerId, button: e.evt.button }
    // The cancelled press moves no focus, so an open label is finished here, as a click away does.
    if (draft?.kind === 'label') (document.activeElement as HTMLElement | null)?.blur()
    handleMouseDown(e)
  }
  useEffect(() => {
    const owned = (evt: PointerEvent) =>
      evt.pointerType !== 'mouse' && touchRef.current?.id === evt.pointerId
    const move = (evt: PointerEvent) => {
      if (owned(evt)) handleMouseMove(evt)
    }
    // A cancelled touch, as when the system takes it over, ends the gesture as a release does.
    const release = (evt: PointerEvent) => {
      const touch = touchRef.current
      if (!touch || !owned(evt)) return
      touchRef.current = null
      handleMouseUp(evt.type === 'pointercancel' ? ({ button: touch.button } as MouseEvent) : evt)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', release)
    window.addEventListener('pointercancel', release)
    return () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', release)
      window.removeEventListener('pointercancel', release)
    }
  }, [handleMouseMove, handleMouseUp])

  const reopenLabel = (target: Konva.Node) => {
    const id = target.findAncestor('.annotation', true)?.id()
    const hit = shapes.find((s) => s.id === id)
    if (hit?.kind !== 'label') return
    onSelect?.([])
    onDraftBegin?.(hit)
  }

  // A cancelled touch sends no double-click, so two taps on a label are heard here.
  const handlePointerDblClick = (e: Konva.KonvaEventObject<PointerEvent>) => {
    if (e.evt.pointerType !== 'mouse' && editable && tool === 'select') reopenLabel(e.target)
  }

  const handleDblClick = useCallback(
    (e: Konva.KonvaEventObject<MouseEvent>) => {
      const stage = e.target.getStage()
      if (!stage) return
      // Konva counts any two clicks on one shape within 400 ms, even with a key press and a
      // tool change between them. The platform's own count says it was one double-click.
      if (!isEmpty(e.target, stage) && editable && tool === 'select' && e.evt.detail >= 2) {
        reopenLabel(e.target)
      }
    },
    [editable, tool, shapes, onSelect, onDraftBegin, members]
  )

  // A double-click on empty space resets the view. Konva's own pairs any two releases there within
  // 400 ms, wherever they land, so the clicks are read one by one: the platform counts the second,
  // both land on empty space, and neither press may travel, as a drag or a pan does.
  const handleViewPress = (evt: MouseEvent) => {
    const afterFirst = evt.detail >= 2 && viewClickRef.current?.first === true
    const screen = { x: evt.clientX, y: evt.clientY }
    viewClickRef.current = { screen, dragged: false, first: false, afterFirst }
  }
  const handleViewClick = (e: Konva.KonvaEventObject<MouseEvent>) => {
    const press = viewClickRef.current
    const stage = e.target.getStage()
    if (!press || press.dragged || !stage || !isEmpty(e.target, stage)) return
    press.first = e.evt.detail < 2
    // Two quick presses with a drawing tool draw. Moving the view under them would put the next
    // shape, such as a Redaction, off what it is aimed at (#2584).
    if (editable && tool !== 'select' && tool !== 'hand') return
    if (press.afterFirst && e.evt.detail >= 2) onResetView?.()
  }

  // While a drag moves the selection or resizes it, it is drawn where it would land.
  const selected = new Set(selectedIds)
  const placed = shapes.map((s) => {
    if (resized?.id === s.id) return resized
    if (offset && selected.has(s.id)) return translateShape(s, offset.x, offset.y)
    return s
  })
  const allShapes = draft ? [...placed.filter((s) => s.id !== draft.id), draft] : placed
  const redacts = allShapes.filter((s) => s.kind === 'redact')
  const markup = allShapes.filter(
    (s) =>
      s.kind === 'rect' ||
      s.kind === 'highlight' ||
      s.kind === 'arrow' ||
      s.kind === 'label' ||
      s.kind === 'draw'
  )
  const pins = allShapes.filter((s) => s.kind === 'pin')
  const view = { scale, imageWidth, imageHeight }
  const onHover = editable ? setHoverId : undefined
  const memberKey = (member: MemberLayerView, shape: AnnotationShape) =>
    `${member.authorInstallationId}:${shape.id}`
  const ownMark = (shape: AnnotationShape) => ({ kind: shape.kind, shape, member: undefined })
  // Both put the Redactions last, so a Redaction covers every other mark. The editor keeps the
  // pins over the markup; the preview draws as the report prints, every member's in one image with
  // this installation's over them, in inDrawingOrder.
  const drawn: Array<{ shape: AnnotationShape; member?: MemberLayerView }> = preview
    ? inDrawingOrder([
        ...members.flatMap((member) =>
          member.shapes.map((shape) => ({ kind: shape.kind, shape, member }))
        ),
        ...allShapes.map(ownMark)
      ])
    : [...markup, ...pins, ...redacts].map(ownMark)
  const shownMembers = preview ? NO_MEMBERS : members
  const fadeOf = (author: string) => memberFade?.[author] ?? 1
  // The preview shows what the report prints, and the report prints no warning.
  const warnedPinsOf = (shapes: readonly AnnotationShape[]) => {
    if (preview) return []
    const under = pinsUnderRedaction(shapes, [...redacts, ...memberRedactions])
    return shapes.filter(isPin).filter((s) => under.has(s.id))
  }
  const focusedMember = shownMembers.find(
    (m) => m.authorInstallationId === focusedMemberPin?.authorInstallationId
  )
  const focusedShape =
    selectedIds.length === 0
      ? focusedMember?.shapes.find((s) => s.id === focusedMemberPin?.shapeId)
      : undefined

  const drawShape = (
    s: AnnotationShape,
    listening: boolean,
    // Another member's, whose Redactions are tagged apart from them.
    member?: MemberLayerView
  ) => {
    if (s.kind === 'draw') return <DrawShape shape={s} listening={listening} />
    if (s.kind === 'label')
      return s === draft ? null : <TextShape shape={s} listening={listening} />
    if (s.kind === 'redact') {
      return (
        <RedactShape
          shape={s}
          listening={listening}
          scale={scale}
          isDraft={s === draft}
          appear={s.id === appearingId}
          printed={preview}
          tagged={member === undefined}
          scope={redactionScope}
        />
      )
    }
    if (s.kind === 'arrow') return <ArrowShape shape={s} listening={listening} />
    if (s.kind === 'pin') {
      return (
        <PinShape
          shape={s}
          hue={member ? member.hue : pinHue}
          // The report draws a pin in image pixels, so the preview sizes and turns it at 100%.
          scale={preview ? 1 : scale}
          imageWidth={imageWidth}
          imageHeight={imageHeight}
          listening={listening}
          dropped={s.id === droppedPinId}
        />
      )
    }
    return <RectShape shape={s} listening={listening} drawing={s === draft} />
  }
  const slot = (s: AnnotationShape, listening: boolean) => (
    <ShapeSlot
      key={s.id}
      shape={s}
      lifted={offset !== null && selected.has(s.id)}
      drawing={s === draft}
      onHover={onHover}
    >
      {drawShape(s, listening)}
    </ShapeSlot>
  )

  const stageElement = (
    <Stage
      ref={stageRef}
      width={containerWidth}
      height={containerHeight}
      scaleX={scale}
      scaleY={scale}
      x={panX}
      y={panY}
      // While annotating, a touch on the screenshot draws or moves; the browser does not scroll.
      style={editable ? { touchAction: 'none' } : undefined}
      onMouseDown={(e) => {
        handleViewPress(e.evt)
        handleMouseDown(e)
      }}
      onClick={handleViewClick}
      onPointerDown={handlePointerDown}
      onWheel={handleWheel}
      onDblClick={handleDblClick}
      onPointerDblClick={handlePointerDblClick}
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
      {/* Other members' stand in a layer of their own, beneath this installation's, which Layers
          fades apart from them. */}
      {shownMembers.length > 0 && (
        <Layer opacity={shapesOpacity}>
          {/* Beneath this installation's, in the editor's order. A pin listens in every tool, so a
            press opens its note; the rest listen with Select, or while reading, for their tag,
            and let a drawing tool draw over them. */}
          {shownMembers.map((member) => {
            const fade = fadeOf(member.authorInstallationId)
            if (fade <= 0) return null
            const markupFirst = [
              ...member.shapes.filter((s) => s.kind !== 'pin' && s.kind !== 'redact'),
              ...member.shapes.filter((s) => s.kind === 'pin'),
              ...member.shapes.filter((s) => s.kind === 'redact')
            ]
            return markupFirst.map((s) => {
              const key = memberKey(member, s)
              const listening = s.kind === 'pin' || !editable || tool === 'select'
              return (
                <Group
                  key={key}
                  id={memberGroupId(member, s)}
                  name="member-annotation"
                  opacity={(memberHover === key ? 1 : MEMBER_OPACITY) * fade}
                  listening={listening}
                  onMouseEnter={() => setMemberHover(key)}
                  onMouseLeave={() => setMemberHover((held) => (held === key ? null : held))}
                >
                  {drawShape(s, listening, member)}
                </Group>
              )
            })
          })}
          {/* At full strength, since the dimmed tag is hard to read and it is the only word that the
            report omits a Redaction whose author's signature does not verify. */}
          {shownMembers.map((member) => {
            const fade = fadeOf(member.authorInstallationId)
            if (fade <= 0) return null
            return member.shapes
              .filter((s) => s.kind === 'redact')
              .map((s) => (
                <Group
                  key={`tag-${memberKey(member, s)}`}
                  name="member-redaction-tag"
                  listening={false}
                >
                  <RedactionTag shape={s} scale={scale} inReport={member.printed} opacity={fade} />
                </Group>
              ))
          })}
          {/* Their pin is never an annotation a press can select. One whose author does not verify is
            not in the report, so a Redaction hides nothing of it there. */}
          {shownMembers
            .filter((member) => member.printed)
            .flatMap((member) => warnedPinsOf(member.shapes).map((s) => ({ member, s })))
            .map(({ member, s }) => (
              <Group
                key={`warning-${memberKey(member, s)}`}
                listening={false}
                opacity={MEMBER_OPACITY * fadeOf(member.authorInstallationId)}
              >
                <PinWarningBadge
                  shape={s}
                  scale={scale}
                  imageWidth={imageWidth}
                  imageHeight={imageHeight}
                  text={REDACTION_TEXT[redactionScope].pinWarning}
                />
              </Group>
            ))}
        </Layer>
      )}
      <Layer opacity={shapesOpacity * ownFade} listening={ownFade === 1}>
        {/* A pin listens while reading too, to keep its pointer, though not in the preview. */}
        {drawn.map(({ shape, member }) =>
          member ? (
            <Group
              key={memberKey(member, shape)}
              name="printed-member-annotation"
              listening={false}
            >
              {drawShape(shape, false, member)}
            </Group>
          ) : (
            slot(shape, shape.kind === 'pin' ? !preview : editable)
          )
        )}
        {/* Each in a slot of its pin's, so a press on it takes the pin as a press on the pin does. */}
        {warnedPinsOf(allShapes).map((s) => (
          <ShapeSlot
            key={`warning-${s.id}`}
            shape={s}
            lifted={offset !== null && selected.has(s.id)}
            onHover={onHover}
          >
            <PinWarningBadge
              shape={s}
              scale={scale}
              imageWidth={imageWidth}
              imageHeight={imageHeight}
              text={REDACTION_TEXT[redactionScope].pinWarning}
            />
          </ShapeSlot>
        ))}
        <DeleteGhosts deletion={deletion} draw={(s) => drawShape(s, false)} />
      </Layer>
      {/* While reading, a selection comes only from the Pins tab and its keys, and rings its pin. */}
      {(editable || selectedIds.length > 0 || focusedShape) && (
        <Layer listening={editable}>
          <SelectionOverlay
            selected={focusedShape ? [focusedShape] : placed.filter((s) => selected.has(s.id))}
            hovered={!editable || offset ? null : (placed.find((s) => s.id === hoverId) ?? null)}
            marquee={marquee}
            // Only one annotation resizes at a time, and not while it is being moved.
            handles={editable && offset === null && selectedIds.length === 1}
            view={view}
          />
        </Layer>
      )}
    </Stage>
  )
  // What is drawn or resized, sized in image pixels whatever the zoom.
  const measured = resized ?? (editable ? draft : null)
  const sizeText = measured && readoutHandle ? readout(measured) : null
  const corner = measured && readoutHandle ? screenAt(handleAt(measured, readoutHandle)) : null
  const flipX = corner !== null && corner.x + READOUT_GAP + READOUT_ROOM_X > containerWidth
  const flipY = corner !== null && corner.y + READOUT_GAP + READOUT_ROOM_Y > containerHeight
  // Over each of another member's annotations, its author's name; on hover, what it is and when.
  const tags = shownMembers.flatMap((member) =>
    member.shapes.flatMap((s) => {
      const fade = fadeOf(member.authorInstallationId) * shapesOpacity
      const key = memberKey(member, s)
      const hovered = memberHover === key
      if (fade <= 0) return []
      const when = member.updatedAt ? formatRelativeTime(member.updatedAt) : ''
      const at = screenAt(tagAnchor(s, view))
      const text = !hovered
        ? member.name
        : s.kind === 'redact'
          ? memberRedactionText(member.name)
          : hoverTagText(member.name, s.kind, when)
      return [
        <div
          key={key}
          data-testid="member-annotation-tag"
          data-member={member.authorInstallationId}
          className="pointer-events-none absolute z-10 flex max-w-[260px] items-center gap-1 rounded-full bg-[rgba(9,9,11,.82)] px-1.5 py-px text-[10px] leading-[14px] font-semibold whitespace-nowrap text-[#fafafa]"
          style={{
            left: at.x,
            top: at.y - TAG_GAP,
            transform: 'translateY(-100%)',
            opacity: fade
          }}
        >
          {hovered && s.kind === 'redact' ? (
            <Lock aria-hidden className="h-2.5 w-2.5 shrink-0" strokeWidth={2.4} />
          ) : (
            <span
              aria-hidden
              className="h-1.5 w-1.5 shrink-0 rounded-full"
              style={{ backgroundColor: pinColorFor(member.hue) }}
            />
          )}
          <span className="truncate">{marked(text, member.verified)}</span>
        </div>
      ]
    })
  )
  return (
    <>
      {stageElement}
      {tags}
      {editable && draft?.kind === 'label' && onLabelFinish && onDraftCancel && (
        <LabelField
          key={draft.id}
          label={draft}
          scale={scale}
          at={screenAt(draft)}
          onFinish={onLabelFinish}
          onCancel={onDraftCancel}
        />
      )}
      {sizeText && corner && (
        <div
          data-testid="annotation-size-readout"
          className="pointer-events-none absolute z-20 rounded-[3px] bg-[#09090b] px-1.5 py-0.5 font-mono text-[11px] whitespace-nowrap text-[#fafafa]"
          style={{
            // Held inside the viewer when the handle is off screen.
            left: flipX
              ? Math.min(corner.x - READOUT_GAP, containerWidth)
              : Math.max(corner.x + READOUT_GAP, 0),
            top: flipY
              ? Math.min(corner.y - READOUT_GAP, containerHeight)
              : Math.max(corner.y + READOUT_GAP, 0),
            transform: `translate(${flipX ? '-100%' : '0'}, ${flipY ? '-100%' : '0'})`
          }}
        >
          {sizeText}
        </div>
      )}
    </>
  )
}
