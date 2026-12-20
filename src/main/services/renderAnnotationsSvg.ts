import { coveredPixels, inDrawingOrder } from '@shared/annotationOrder'
import {
  PIN_BORDER_COLOR,
  PIN_FILL_PATH,
  PIN_NUMBER_COLOR,
  PIN_NUMBER_SIZE,
  PIN_OUTLINE_PATH,
  pinNumberCenter,
  pinTilt
} from '@shared/pinMarker'
import { strokePath } from '@shared/freehand'
import { labelLayout, LABEL_PAD_X, LABEL_PAD_Y, type Label } from '@shared/annotationLabel'
import { AnnotationShapeSchema } from '@shared/schemas'
import type { AnnotationShape } from '@shared/types'

const KNOWN_KINDS: ReadonlySet<unknown> = new Set(
  AnnotationShapeSchema.options.map((option) => option.shape.kind.value)
)

/** The kind of a stored annotation, well formed or not, or null when this version knows none. */
export function kindOf(shape: unknown): AnnotationShape['kind'] | null {
  const kind = (shape as { kind?: unknown } | null)?.kind
  return KNOWN_KINDS.has(kind) ? (kind as AnnotationShape['kind']) : null
}

function cannotDraw(kind: unknown): Error {
  const named = typeof kind === 'string' ? `of kind "${kind}"` : 'with no kind'
  return new Error(`This version of Birdbrain cannot draw an annotation ${named}.`)
}

/**
 * Throws on the first shape AnnotationShapeSchema does not describe. A shape left out of the
 * report image could be a Redaction, so a shape that cannot be drawn is never skipped.
 */
export function assertDrawable(
  shapes: readonly unknown[]
): asserts shapes is readonly AnnotationShape[] {
  for (const shape of shapes) {
    const { error } = AnnotationShapeSchema.safeParse(shape)
    if (!error) continue
    const kind = kindOf(shape)
    if (kind === null) throw cannotDraw((shape as { kind?: unknown } | null)?.kind)
    throw new Error(
      `This version of Birdbrain cannot read the "${error.issues[0].path.join('.')}" ` +
        `of an annotation of kind "${kind}".`
    )
  }
}

function escape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;')
}

type Pin = Extract<AnnotationShape, { kind: 'pin' }>

// What a pin's marker depends on beyond the pin: the image it sits on, for the
// tilt at an edge, and its author's color.
interface PinContext {
  width: number
  height: number
  pinColor: string | ((pin: Pin) => string)
}

// The marker in image pixels, and the number upright on it. The text's
// baseline sits 4 px below the center, which centers an 11 px digit.
function pinToSvg(s: Pin, ctx: PinContext): string {
  const tilt = pinTilt(s.x, s.y, ctx.width, ctx.height, 1)
  const center = pinNumberCenter(tilt)
  const color = typeof ctx.pinColor === 'string' ? ctx.pinColor : ctx.pinColor(s)
  const rotate = tilt === 0 ? '' : ` rotate(${tilt})`
  const textX = Math.round((s.x + center.x) * 100) / 100
  const textY = Math.round((s.y + center.y + 4) * 100) / 100
  return [
    `<g transform="translate(${s.x} ${s.y})${rotate}">`,
    `<path d="${PIN_OUTLINE_PATH}" fill="${PIN_BORDER_COLOR}" />`,
    `<path d="${PIN_FILL_PATH}" fill="${escape(color)}" />`,
    `</g>`,
    `<text x="${textX}" y="${textY}" text-anchor="middle" font-family="Arial, sans-serif" font-size="${PIN_NUMBER_SIZE}" font-weight="bold" fill="${PIN_NUMBER_COLOR}">${s.number}</text>`
  ].join('')
}

// The font the editor draws label text in. The rasteriser may not have Inter, so the report
// measures each line as it draws it (measureLabelLines) before it draws the layer.
export const LABEL_FONT_ATTRIBUTES = 'font-family="Inter Variable, Arial, sans-serif"'

/** Escapes one line of label text for an SVG text element. */
export function labelTextXml(line: string): string {
  return escape(line).replaceAll('>', '&gt;')
}

/** The key of one line of label text at one size, in the widths measureLabelLines returns. */
export function labelLineKey(fontSize: number, line: string): string {
  return `${fontSize}\n${line}`
}

/** Each label line's inked width in pixels from where its text starts, as the report draws it. */
export type DrawnLabelWidths = ReadonlyMap<string, number>

function labelToSvg(s: Label, drawn: DrawnLabelWidths): string {
  const { w, h, lines, widths, fontSize, lineHeight, ink } = labelLayout(s)
  const x = s.x + LABEL_PAD_X
  const text = lines.map((line, i) => {
    const baseline =
      Math.round((s.y + LABEL_PAD_Y + (i + 0.5) * lineHeight + fontSize * 0.36) * 1000) / 1000
    let fit = ''
    if (line.trim()) {
      const width = drawn.get(labelLineKey(fontSize, line))
      if (width === undefined) {
        throw new Error('The report cannot draw a label line whose width it did not measure.')
      }
      // A font wider than Inter is narrowed to the width the box was laid out for, so no text
      // is drawn outside the label's fill.
      if (width > widths[i]) {
        const scale = Math.floor((widths[i] / width) * 1000) / 1000
        fit = ` transform="matrix(${scale} 0 0 1 ${Math.round(x * (1 - scale) * 1000) / 1000} 0)"`
      }
    }
    return `<text x="${x}" y="${baseline}"${fit} xml:space="preserve">${labelTextXml(line)}</text>`
  })
  return (
    `<rect x="${s.x}" y="${s.y}" width="${w}" height="${h}" rx="4" fill="${escape(s.color)}" />` +
    `<g ${LABEL_FONT_ATTRIBUTES} font-size="${fontSize}" font-weight="600" fill="${ink}">${text.join('')}</g>`
  )
}

function within([start, length]: [number, number], limit: number): [number, number] {
  const from = Math.max(start, 0)
  return [from, Math.max(Math.min(start + length, limit) - from, 0)]
}

function shapeToSvg(s: AnnotationShape, ctx: PinContext, drawn: DrawnLabelWidths): string {
  if (s.kind === 'draw') {
    return `<path d="${strokePath(s.points)}" stroke="${escape(s.stroke)}" stroke-width="${s.strokeWidth}" fill="none" stroke-linecap="round" stroke-linejoin="round" />`
  }
  if (s.kind === 'label') return labelToSvg(s, drawn)
  if (s.kind === 'rect') {
    return `<rect x="${s.x}" y="${s.y}" width="${s.w}" height="${s.h}" stroke="${escape(s.stroke)}" stroke-width="${s.strokeWidth}" fill="${s.fill ? escape(s.fill) : 'none'}" />`
  }
  if (s.kind === 'highlight') {
    return `<rect x="${s.x}" y="${s.y}" width="${s.w}" height="${s.h}" fill="${escape(s.color)}" fill-opacity="0.4" stroke="none" />`
  }
  if (s.kind === 'redact') {
    // Cut to the image: the engine draws nothing at all for a box many times its size.
    const [x, w] = within(coveredPixels(s.x, s.w), ctx.width)
    const [y, h] = within(coveredPixels(s.y, s.h), ctx.height)
    return `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="#000000" stroke="none" />`
  }
  if (s.kind === 'arrow') {
    return `<line x1="${s.x1}" y1="${s.y1}" x2="${s.x2}" y2="${s.y2}" stroke="${escape(s.stroke)}" stroke-width="${s.strokeWidth}" marker-end="url(#arrow)" />`
  }
  if (s.kind === 'pin') return pinToSvg(s, ctx)
  // A kind added to the type fails the typecheck here until it is drawn above.
  const undrawn: never = s
  throw cannotDraw((undrawn as AnnotationShape).kind)
}

// `pinColor` is the color of the pins' author (pinColorFor in @shared/memberHues), or gives it
// for each pin when several authors' shapes are drawn together. `drawn` holds every label line's measured width; a label line missing from it throws.
export function renderAnnotationsSvg(
  shapes: readonly AnnotationShape[],
  width: number,
  height: number,
  pinColor: PinContext['pinColor'],
  drawn: DrawnLabelWidths = new Map()
): string {
  assertDrawable(shapes)
  const ctx: PinContext = { width, height, pinColor }
  const body = inDrawingOrder(shapes)
    .map((shape) => shapeToSvg(shape, ctx, drawn))
    .join('')
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">`,
    `<path d="M 0 0 L 10 5 L 0 10 z" fill="context-stroke" /></marker></defs>`,
    body,
    `</svg>`
  ].join('')
}
