import { describe, it, expect } from 'vitest'
import { renderAnnotationsSvg } from '@main/services/renderAnnotationsSvg'
import type { AnnotationShape } from '@shared/types'

// The toolbar's colors before the annotation overhaul (#2534). Amber and white are no longer
// offered, and black changed value; a shape stored in any of them prints in that color.
const RETIRED: AnnotationShape[] = [
  { kind: 'rect', id: 'a', x: 1, y: 2, w: 30, h: 20, stroke: '#f59e0b', strokeWidth: 4 },
  { kind: 'arrow', id: 'b', x1: 5, y1: 6, x2: 40, y2: 30, stroke: '#000000', strokeWidth: 2 },
  { kind: 'highlight', id: 'c', x: 0, y: 50, w: 60, h: 12, color: '#ffffff' }
]

describe('renderAnnotationsSvg with colors the toolbar no longer offers', () => {
  it('prints each shape in the color it was stored in', () => {
    const svg = renderAnnotationsSvg(RETIRED, 100, 100, '#4346d1')
    expect(svg).toContain(
      '<rect x="1" y="2" width="30" height="20" stroke="#f59e0b" stroke-width="4" fill="none" />'
    )
    expect(svg).toContain('stroke="#000000"')
    expect(svg).toContain('fill="#ffffff" fill-opacity="0.4"')
    expect(svg).not.toContain('#18181b')
  })
})
