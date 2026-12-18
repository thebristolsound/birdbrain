import { Stage, Layer, Image as KonvaImage, Text } from 'react-konva'
import useImage from 'use-image'
import { useCallback, useEffect, useRef, useState } from 'react'
import type Konva from 'konva'
import type { AnnotationShape } from '@shared/types'
import { inDrawingOrder } from '@shared/annotationOrder'
import type { RosterHue } from '@shared/memberHues'
import type { AnnotationTool } from '@renderer/components/captures/annotation/useAnnotationEditor'
import { RectShape } from '@renderer/components/captures/annotation/shapes/RectShape'
import { ArrowShape } from '@renderer/components/captures/annotation/shapes/ArrowShape'
import { RedactShape } from '@renderer/components/captures/annotation/shapes/RedactShape'
import { PinShape } from '@renderer/components/captures/annotation/shapes/PinShape'
import { PinWarningBadge } from '@renderer/components/captures/annotation/shapes/PinWarningBadge'
import { pinsUnderRedaction } from '@renderer/components/captures/annotation/pinWarning'

interface Props {
  imageUrl: string
  imageWidth: number
  imageHeight: number
  shapes: AnnotationShape[]
  draft: AnnotationShape | null
  selectedId?: string | null
  onSelect?: (id: string | null) => void
  onShapeChange?: (next: AnnotationShape) => void
  editable?: boolean
  // The report's look: every mark in the order the report prints it, Redactions solid black.
  preview?: boolean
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

export function AnnotationCanvas(props: Props) {
  const {
    imageUrl,
    imageWidth,
    imageHeight,
    shapes,
    draft,
    selectedId = null,
    onSelect,
    onShapeChange,
    editable = false,
    preview = false,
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
  // The Redaction released last, whose hatching wipes in.
  const [appearingId, setAppearingId] = useState<string | null>(null)
  // Where the current draft was pressed, in image pixels. A box draft cannot
  // give it back: its x and y are the top left corner, which moves with the drag.
  const pressPointRef = useRef<{ x: number; y: number } | null>(null)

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
      if (e.target !== stage) return
      onSelect?.(null)
      if (!editable) return
      const pos = stage.getRelativePointerPosition()
      if (!pos) return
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
    [editable, tool, color, strokeWidth, onSelect, onDraftBegin, onPinDrop]
  )

  // Every way a drag ends commits through here, so a released Redaction always wipes in.
  const commitDraft = useCallback(() => {
    if (draft?.kind === 'redact') setAppearingId(draft.id)
    onDraftCommit?.()
  }, [draft, onDraftCommit])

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
      if (!editable || !draft || drawButtonRef.current === null) return
      if (isUp(drawButtonRef.current)) {
        drawButtonRef.current = null
        commitDraft()
        return
      }
      const stage = stageRef.current
      if (!stage) return
      // The stage records the pointer only over its own element.
      stage.setPointersPositions(evt)
      const pos = stage.getRelativePointerPosition()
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
    [editable, draft, onDraftExtend, commitDraft, onPan]
  )

  const handleMouseUp = useCallback(
    (evt: MouseEvent) => {
      if (panStateRef.current?.button === evt.button) {
        panStateRef.current = null
        return
      }
      if (!editable || !draft || drawButtonRef.current !== evt.button) return
      drawButtonRef.current = null
      commitDraft()
    },
    [editable, draft, commitDraft]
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

  const allShapes = draft ? [...shapes, draft] : shapes
  const redacts = allShapes.filter((s) => s.kind === 'redact')
  const markup = allShapes.filter(
    (s) => s.kind === 'rect' || s.kind === 'highlight' || s.kind === 'arrow'
  )
  const pins = allShapes.filter((s) => s.kind === 'pin')
  // The editor keeps the pins over the markup; the preview draws as the report prints. Both put
  // the Redactions last (inDrawingOrder), so a Redaction covers every other mark.
  const drawn = preview ? inDrawingOrder(allShapes) : [...markup, ...pins, ...redacts]
  // The preview shows what the report prints, and the report prints no warning.
  const warned = preview ? new Set<string>() : pinsUnderRedaction(allShapes)

  const renderShape = (s: AnnotationShape) => {
    const selected = !preview && selectedId === s.id
    const draggable = editable && selected
    const select = () => onSelect?.(s.id)
    if (s.kind === 'arrow') {
      return (
        <ArrowShape
          key={s.id}
          shape={s}
          selected={selected}
          listening={editable}
          draggable={draggable}
          onSelect={select}
          onChange={onShapeChange}
        />
      )
    }
    if (s.kind === 'rect' || s.kind === 'highlight') {
      return (
        <RectShape
          key={s.id}
          shape={s}
          selected={selected}
          listening={editable}
          draggable={draggable}
          onSelect={select}
          onChange={onShapeChange}
        />
      )
    }
    if (s.kind === 'pin') {
      return (
        <PinShape
          key={s.id}
          shape={s}
          hue={pinHue}
          scale={scale}
          imageWidth={imageWidth}
          imageHeight={imageHeight}
          selected={selected}
          listening={!preview}
          draggable={draggable}
          onSelect={() => {
            select()
            onPinClick?.(s.pinId)
          }}
          onChange={onShapeChange}
        />
      )
    }
    return (
      <RedactShape
        key={s.id}
        shape={s}
        scale={scale}
        isDraft={s === draft}
        appear={s.id === appearingId}
        printed={preview}
        selected={selected}
        listening={editable}
        draggable={draggable}
        onSelect={select}
        onChange={onShapeChange}
      />
    )
  }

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
        {drawn.map(renderShape)}
        {pins
          .filter((s) => warned.has(s.id))
          .map((s) => (
            <PinWarningBadge
              key={`warning-${s.id}`}
              shape={s}
              scale={scale}
              imageWidth={imageWidth}
              imageHeight={imageHeight}
              onSelect={() => {
                onSelect?.(s.id)
                onPinClick?.(s.pinId)
              }}
            />
          ))}
      </Layer>
    </Stage>
  )
}
