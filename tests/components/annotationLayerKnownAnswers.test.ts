import { expect, it } from 'vitest'
import { labelLineKey, renderAnnotationsSvg } from '@main/services/renderAnnotationsSvg'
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

it('prints a Redaction over a label and a stroke stored after it', () => {
  const layer: AnnotationShape[] = [
    { kind: 'redact', id: 'r', x: 0, y: 0, w: 50, h: 30, mode: 'solid' },
    { kind: 'label', id: 'l', x: 2, y: 3, text: 'Hi', color: '#18181b', size: 'S' },
    { kind: 'draw', id: 'd', points: [1, 1, 9, 9, 20, 4], stroke: '#a855f7', strokeWidth: 2 }
  ]
  const svg = renderAnnotationsSvg(
    layer,
    50,
    40,
    '#4346d1',
    new Map([[labelLineKey(11, 'Hi'), 11]])
  )
  expect(svg.split('</defs>')[1]).toBe(
    '<rect x="2" y="3" width="28" height="22.85" rx="4" fill="#18181b" />' +
      '<g font-family="Inter Variable, Arial, sans-serif" font-size="11" font-weight="600" fill="#ffffff">' +
      '<text x="10" y="18.385" xml:space="preserve">Hi</text></g>' +
      '<path d="M1 1 Q9 9 14.5 6.5 L20 4" stroke="#a855f7" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round" />' +
      '<rect x="0" y="0" width="50" height="30" fill="#000000" stroke="none" />' +
      '</svg>'
  )
})
