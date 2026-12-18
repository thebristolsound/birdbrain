import type { AnnotationShape } from '@shared/types'

export type Stroke = Extract<AnnotationShape, { kind: 'draw' }>
// Flat x,y pairs keep a signed layer compact. At the cap keep every other sample
// and continue drawing, so even a very long drag still reaches its last point.
export const MAX_STROKE_POINTS = 4096

export function appendPoint(points: number[], x: number, y: number): number[] {
  if (points.at(-2) === x && points.at(-1) === y) return points
  const next =
    points.length >= MAX_STROKE_POINTS * 2 ? points.filter((_, i) => i % 4 < 2) : points.slice()
  next.push(x, y)
  return next
}

interface Pen {
  moveTo(x: number, y: number): void
  quadraticCurveTo(cx: number, cy: number, x: number, y: number): void
  lineTo(x: number, y: number): void
}

// Both the live canvas and the report follow this same path. The original
// samples are also the control points, so scaling never scales the pen.
export function traceStroke(points: readonly number[], pen: Pen) {
  pen.moveTo(points[0], points[1])
  for (let i = 2; i < points.length - 2; i += 2) {
    const x = points[i]
    const y = points[i + 1]
    pen.quadraticCurveTo(x, y, (x + points[i + 2]) / 2, (y + points[i + 3]) / 2)
  }
  pen.lineTo(points[points.length - 2], points[points.length - 1])
}

export function strokePath(points: readonly number[]) {
  let path = ''
  traceStroke(points, {
    moveTo(x, y) {
      path = `M${x} ${y}`
    },
    quadraticCurveTo(cx, cy, x, y) {
      path += ` Q${cx} ${cy} ${x} ${y}`
    },
    lineTo(x, y) {
      path += ` L${x} ${y}`
    }
  })
  return path
}
