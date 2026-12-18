import { expect, it } from 'vitest'
import { resizeShape, translateShape } from '@renderer/components/captures/annotation/shapeGeometry'
import { RESIZED_BOX, MOVED_LINE } from '../helpers/annotationLayerKnownAnswers'

// The editor's half of the known answer: tests/main/services/annotationLayerKnownAnswers.test.ts
// prints these two shapes.
it('resizes a legacy box from its left side and moves a line to the pinned shapes', () => {
  expect(
    resizeShape(
      { kind: 'rect', id: 'b', x: 10, y: 8, w: 22, h: 16, stroke: '#ef4444', strokeWidth: 3 },
      'w',
      -6,
      4,
      false
    )
  ).toEqual(RESIZED_BOX)
  expect(
    translateShape(
      { kind: 'arrow', id: 'a', x1: 2, y1: 5, x2: 17, y2: 8, stroke: '#f97316', strokeWidth: 2 },
      1,
      -3
    )
  ).toEqual(MOVED_LINE)
})
