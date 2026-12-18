import { expect, it } from 'vitest'
import { renderAnnotationsSvg } from '../../src/main/services/renderAnnotationsSvg'
import { resizeShape, translateShape } from '@renderer/components/captures/annotation/shapeGeometry'
import type { AnnotationShape } from '@shared/types'

it('prints the resized legacy box and moved line under a Redaction stored before them', () => {
  const layer: AnnotationShape[] = [
    { kind: 'redact', id: 'r', x: 1, y: 2, w: 40, h: 20, mode: 'solid' },
    resizeShape(
      { kind: 'rect', id: 'b', x: 10, y: 8, w: 22, h: 16, stroke: '#ef4444', strokeWidth: 3 },
      'w',
      -6,
      4,
      false
    ),
    translateShape(
      { kind: 'arrow', id: 'a', x1: 2, y1: 5, x2: 17, y2: 8, stroke: '#f97316', strokeWidth: 2 },
      1,
      -3
    )
  ]
  expect(renderAnnotationsSvg(layer, 50, 40, '#4346d1').split('</defs>')[1]).toBe(
    '<rect x="4" y="8" width="28" height="16" stroke="#ef4444" stroke-width="3" fill="none" />' +
      '<line x1="3" y1="2" x2="18" y2="5" stroke="#f97316" stroke-width="2" marker-end="url(#arrow)" />' +
      '<rect x="1" y="2" width="40" height="20" fill="#000000" stroke="none" />' +
      '</svg>'
  )
})
