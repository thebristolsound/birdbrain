import type { AnnotationShape } from '@shared/types'
import type { AnnotationTool } from '@renderer/components/captures/annotation/useAnnotationEditor'

// The seven colors the swatch panel offers, in its order (#2534). A shape stored in a color that is
// no longer offered keeps it: nothing here rewrites a stored shape.
export const ANNOTATION_COLORS = [
  { name: 'Red', value: '#ef4444' },
  { name: 'Orange', value: '#f97316' },
  { name: 'Yellow', value: '#facc15' },
  { name: 'Green', value: '#22c55e' },
  { name: 'Blue', value: '#3b82f6' },
  { name: 'Violet', value: '#a855f7' },
  { name: 'Black', value: '#18181b' }
] as const

const OFFERED = new Set<string>(ANNOTATION_COLORS.map(({ value }) => value))

// The drawing tools that take a color. A pin takes its author's color and a Redaction none.
export type ColorTool = 'rect' | 'arrow' | 'highlight' | 'label' | 'draw'

export function isColorTool(tool: AnnotationTool): tool is ColorTool {
  return (
    tool === 'rect' ||
    tool === 'arrow' ||
    tool === 'highlight' ||
    tool === 'label' ||
    tool === 'draw'
  )
}

// Each tool's color on a fresh installation.
export const STARTING_COLORS: Record<ColorTool, string> = {
  rect: '#ef4444',
  arrow: '#f97316',
  highlight: '#facc15',
  label: '#ef4444',
  draw: '#a855f7'
}

export type ToolColors = Record<ColorTool, string>

const TOOL_COLORS_KEY = 'birdbrain.annotation.toolColors'
// The one color every tool shared before each tool kept its own. Left in place, so a tool that
// arrives later still starts from it.
const SHARED_COLOR_KEY = 'birdbrain.annotation.color'

function storedToolColors(): Partial<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(TOOL_COLORS_KEY) ?? '{}')
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * Each tool's own color. A tool with none of its own yet starts from the color an earlier version
 * shared across tools, when that is one of the seven, and otherwise from its starting color.
 */
export function readToolColors(): ToolColors {
  const own = storedToolColors()
  const shared = localStorage.getItem(SHARED_COLOR_KEY)
  const fallback = (tool: ColorTool) =>
    shared !== null && OFFERED.has(shared) ? shared : STARTING_COLORS[tool]
  const pick = (tool: ColorTool) => {
    const value = own[tool]
    return typeof value === 'string' && OFFERED.has(value) ? value : fallback(tool)
  }
  return {
    rect: pick('rect'),
    arrow: pick('arrow'),
    highlight: pick('highlight'),
    label: pick('label'),
    draw: pick('draw')
  }
}

export function writeToolColors(colors: ToolColors): void {
  localStorage.setItem(TOOL_COLORS_KEY, JSON.stringify(colors))
}

/** The color a stored shape is drawn in, for the shapes that take one. */
export function shapeColor(shape: AnnotationShape): string | null {
  if ('stroke' in shape) return shape.stroke
  if (shape.kind === 'highlight' || shape.kind === 'label') return shape.color
  return null
}

/** The shape in a new color; a shape that takes none comes back as it was. */
export function withColor(shape: AnnotationShape, color: string): AnnotationShape {
  if ('stroke' in shape) return { ...shape, stroke: color }
  if (shape.kind === 'highlight' || shape.kind === 'label') return { ...shape, color }
  return shape
}

/** The shape with a new stroke width; rectangles, arrows and freehand strokes have one. */
export function withStroke(shape: AnnotationShape, strokeWidth: number): AnnotationShape {
  if ('stroke' in shape) return { ...shape, strokeWidth }
  return shape
}
