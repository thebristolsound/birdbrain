import { Group, Image as KonvaImage, Rect, Tag, Text } from 'react-konva'
import { createElement, forwardRef, useEffect, useState } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import Konva from 'konva'
import useImage from 'use-image'
import { EyeOff } from 'lucide-react'
import type { AnnotationShape } from '@shared/types'
import { useReduceMotion } from '@renderer/hooks/useReduceMotion'
import {
  DRAFT_FILL,
  HATCH_ROTATION,
  INK,
  OUTLINE_WIDTH,
  hatchTileUrl
} from '@renderer/components/captures/annotation/redactionStyle'

interface Props {
  shape: Extract<AnnotationShape, { kind: 'redact' }>
  // The stage's zoom, so the hatching, outline and tag keep their screen size.
  scale?: number
  // Still being dragged out.
  isDraft?: boolean
  // Just released: the hatching wipes in and the tag rises.
  appear?: boolean
  listening?: boolean
  onSelect?: () => void
  draggable?: boolean
  onChange?: (next: AnnotationShape) => void
  selected?: boolean
}

const TAG_TEXT = 'Hidden in report'
const TAG_GAP = 4
const TAG_FONT_SIZE = 10
const TAG_ICON = 10
const TAG_PAD_X = 5
const TAG_PAD_Y = 3
const TAG_ICON_GAP = 4
const TAG_HEIGHT = TAG_FONT_SIZE + TAG_PAD_Y * 2
const TAG_TEXT_COLOR = '#fafafa'
const TAG_FONT = '"Inter Variable", ui-sans-serif, system-ui, sans-serif'

const WIPE_MS = 280
const TAG_DELAY_MS = 180
const TAG_MS = 200
const TAG_RISE = 4

const TAG_ICON_URL = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
  renderToStaticMarkup(
    createElement(EyeOff, { size: TAG_ICON * 2, color: TAG_TEXT_COLOR, strokeWidth: 2.5 })
  )
)}`

// Measured on each draw, so the tag fits the text once the app's font has loaded.
function measureTagText(): number {
  return new Konva.Text({
    text: TAG_TEXT,
    fontSize: TAG_FONT_SIZE,
    fontStyle: '600',
    fontFamily: TAG_FONT
  }).width()
}

const easeOut = (t: number) => 1 - Math.pow(1 - t, 4)
const clamp01 = (t: number) => Math.min(1, Math.max(0, t))

// Milliseconds since `running` turned on, ticking each frame until `until`.
function useElapsed(running: boolean, until: number): number | null {
  const [elapsed, setElapsed] = useState<number | null>(null)
  useEffect(() => {
    if (!running) return
    let frame = 0
    const start = performance.now()
    const tick = (now: number) => {
      const ms = now - start
      setElapsed(Math.min(ms, until))
      if (ms < until) frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [running, until])
  // Before the first frame the animation is at its start, not its end.
  return running ? (elapsed ?? 0) : null
}

export const RedactShape = forwardRef<Konva.Rect, Props>(function RedactShape(
  {
    shape,
    scale = 1,
    isDraft = false,
    appear = false,
    listening = true,
    onSelect,
    draggable = false,
    onChange,
    selected = false
  },
  ref
) {
  const density = Math.max(1, Math.ceil(Konva.pixelRatio))
  const [hatch] = useImage(hatchTileUrl(density))
  const [icon] = useImage(TAG_ICON_URL)
  const reduceMotion = useReduceMotion()
  const elapsed = useElapsed(appear && !isDraft && !reduceMotion, TAG_DELAY_MS + TAG_MS)
  const wipe = elapsed === null ? 1 : easeOut(clamp01(elapsed / WIPE_MS))
  const rise = elapsed === null ? 1 : easeOut(clamp01((elapsed - TAG_DELAY_MS) / TAG_MS))

  // A box stored with a negative size is drawn from its far corner.
  const left = Math.min(shape.x, shape.x + shape.w)
  const top = Math.min(shape.y, shape.y + shape.h)
  const bottom = Math.max(shape.y, shape.y + shape.h)
  const outline = OUTLINE_WIDTH / scale
  const patternScale = 1 / (scale * density)
  const tagWidth = TAG_PAD_X * 2 + TAG_ICON + TAG_ICON_GAP + measureTagText()

  const body = (
    <Rect
      ref={ref}
      x={shape.x}
      y={shape.y}
      width={shape.w}
      height={shape.h}
      fill={isDraft || !hatch ? DRAFT_FILL : undefined}
      fillPatternImage={isDraft ? undefined : hatch}
      fillPatternRepeat="repeat"
      fillPatternRotation={HATCH_ROTATION}
      fillPatternScaleX={patternScale}
      fillPatternScaleY={patternScale}
      stroke={INK}
      strokeWidth={OUTLINE_WIDTH}
      strokeScaleEnabled={false}
      dash={isDraft ? [4, 3] : undefined}
      listening={listening}
      draggable={draggable}
      onClick={onSelect}
      onTap={onSelect}
      onDragEnd={(e) => {
        if (!onChange) return
        onChange({ ...shape, x: e.target.x(), y: e.target.y() })
      }}
    />
  )

  return (
    <>
      {/* The clip is set only while the hatching wipes in. */}
      <Group
        clipX={wipe < 1 ? left - outline : undefined}
        clipY={wipe < 1 ? top - outline : undefined}
        clipWidth={wipe < 1 ? (Math.abs(shape.w) + outline * 2) * wipe : undefined}
        clipHeight={wipe < 1 ? Math.abs(shape.h) + outline * 2 : undefined}
      >
        {body}
      </Group>
      {!isDraft && (
        <Group
          x={left}
          y={bottom + (TAG_GAP + TAG_RISE * (1 - rise)) / scale}
          scaleX={1 / scale}
          scaleY={1 / scale}
          opacity={rise}
          listening={false}
        >
          <Tag width={tagWidth} height={TAG_HEIGHT} fill={INK} cornerRadius={3} />
          {icon && (
            <KonvaImage
              image={icon}
              x={TAG_PAD_X}
              y={(TAG_HEIGHT - TAG_ICON) / 2}
              width={TAG_ICON}
              height={TAG_ICON}
            />
          )}
          <Text
            text={TAG_TEXT}
            x={TAG_PAD_X + TAG_ICON + TAG_ICON_GAP}
            y={TAG_PAD_Y}
            height={TAG_FONT_SIZE}
            fontSize={TAG_FONT_SIZE}
            fontStyle="600"
            fontFamily={TAG_FONT}
            fill={TAG_TEXT_COLOR}
            verticalAlign="middle"
          />
        </Group>
      )}
      {selected && (
        <Rect
          x={shape.x - 2}
          y={shape.y - 2}
          width={shape.w + 4}
          height={shape.h + 4}
          stroke="#3b82f6"
          strokeWidth={1.5}
          dash={[4, 4]}
          listening={false}
        />
      )}
    </>
  )
})
