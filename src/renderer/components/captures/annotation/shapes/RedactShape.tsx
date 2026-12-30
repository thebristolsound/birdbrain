import { Group, Image as KonvaImage, Rect, Tag, Text } from 'react-konva'
import { createElement, forwardRef, useEffect, useState } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import Konva from 'konva'
import useImage from 'use-image'
import type { AnnotationShape } from '@shared/types'
import { coveredPixels } from '@shared/annotationOrder'
import { motionReduced } from '@renderer/components/captures/annotation/canvasMotion'
import { RedactionIcon } from '@renderer/components/captures/annotation/RedactionIcon'
import {
  REDACTION_TEXT,
  type RedactionScope
} from '@renderer/components/captures/annotation/redactionScope'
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
  // As the report prints it: solid black over the whole pixels it covers, with no outline or tag.
  printed?: boolean
  // Off where the canvas draws the tag itself, apart from a dimmed Redaction.
  tagged?: boolean
  // Which export hides what it covers, for the tag.
  scope?: RedactionScope
  listening?: boolean
}

// Not approved yet: the report prints no Redaction of an author whose signatures do not verify, and
// leaves out the image instead (undrawnText).
const TAG_TEXT_NOT_IN_REPORT = 'Not in report'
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
const PRINT_MS = 220

const TAG_ICON_URL = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
  renderToStaticMarkup(
    createElement(RedactionIcon, { size: TAG_ICON * 2, color: TAG_TEXT_COLOR, strokeWidth: 2.5 })
  )
)}`

// Measured on each draw, so the tag fits the text once the app's font has loaded.
function measureTagText(text: string): number {
  return new Konva.Text({
    text,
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
  // Started again, it starts from the beginning, not from where the last run ended.
  const [wasRunning, setWasRunning] = useState(running)
  if (running !== wasRunning) {
    setWasRunning(running)
    setElapsed(null)
  }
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
    printed = false,
    tagged = true,
    scope = 'report',
    listening = true
  },
  ref
) {
  const density = Math.max(1, Math.ceil(Konva.pixelRatio))
  const [hatch] = useImage(hatchTileUrl(density))
  const reduceMotion = motionReduced()
  const elapsed = useElapsed(appear && !isDraft && !reduceMotion, TAG_DELAY_MS + TAG_MS)
  const wipe = elapsed === null ? 1 : easeOut(clamp01(elapsed / WIPE_MS))
  const rise = elapsed === null ? 1 : easeOut(clamp01((elapsed - TAG_DELAY_MS) / TAG_MS))
  const printing = useElapsed(printed && !reduceMotion, PRINT_MS)
  // How far the hatching has faded to the report's black.
  const ink = !printed ? 0 : printing === null ? 1 : easeOut(clamp01(printing / PRINT_MS))
  const clipped = wipe < 1 && !printed

  // A box stored with a negative size is drawn from its far corner.
  const left = Math.min(shape.x, shape.x + shape.w)
  const top = Math.min(shape.y, shape.y + shape.h)
  const outline = OUTLINE_WIDTH / scale
  const patternScale = 1 / (scale * density)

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
      strokeEnabled={!printed}
      strokeWidth={OUTLINE_WIDTH}
      strokeScaleEnabled={false}
      dash={isDraft ? [4, 3] : undefined}
      listening={listening}
    />
  )

  return (
    <>
      {/* The clip is set only while the hatching wipes in, and never over the printed black. */}
      <Group
        clipX={clipped ? left - outline : undefined}
        clipY={clipped ? top - outline : undefined}
        clipWidth={clipped ? (Math.abs(shape.w) + outline * 2) * wipe : undefined}
        clipHeight={clipped ? Math.abs(shape.h) + outline * 2 : undefined}
      >
        {body}
        {printed && <PrintedBox shape={shape} opacity={ink} />}
      </Group>
      {tagged && !isDraft && ink < 1 && (
        <RedactionTag
          shape={shape}
          scale={scale}
          scope={scope}
          rise={rise}
          opacity={rise * (1 - ink)}
        />
      )}
    </>
  )
})

// What the export does with a Redaction, beneath its bottom left corner at one size on screen.
export function RedactionTag({
  shape,
  scale,
  scope = 'report',
  inReport = true,
  rise = 1,
  opacity
}: {
  shape: Extract<AnnotationShape, { kind: 'redact' }>
  scale: number
  scope?: RedactionScope
  // False for another member's on a Capture that the report leaves out.
  inReport?: boolean
  // How far it has risen into place, 0 to 1.
  rise?: number
  opacity: number
}) {
  const [icon] = useImage(TAG_ICON_URL)
  const text = inReport ? REDACTION_TEXT[scope].tag : TAG_TEXT_NOT_IN_REPORT
  const width = TAG_PAD_X * 2 + TAG_ICON + TAG_ICON_GAP + measureTagText(text)
  const bottom = Math.max(shape.y, shape.y + shape.h)
  return (
    <Group
      x={Math.min(shape.x, shape.x + shape.w)}
      y={bottom + (TAG_GAP + TAG_RISE * (1 - rise)) / scale}
      scaleX={1 / scale}
      scaleY={1 / scale}
      opacity={opacity}
      listening={false}
    >
      <Tag width={width} height={TAG_HEIGHT} fill={INK} cornerRadius={3} />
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
        text={text}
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
  )
}

// The black the report prints, over the same whole pixels (renderAnnotationsSvg).
function PrintedBox({
  shape,
  opacity
}: {
  shape: Extract<AnnotationShape, { kind: 'redact' }>
  opacity: number
}) {
  const [x, width] = coveredPixels(shape.x, shape.w)
  const [y, height] = coveredPixels(shape.y, shape.h)
  return (
    <Rect
      x={x}
      y={y}
      width={width}
      height={height}
      fill="#000000"
      opacity={opacity}
      listening={false}
    />
  )
}
