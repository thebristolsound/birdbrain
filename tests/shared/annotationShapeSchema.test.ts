import { describe, expect, expectTypeOf, it } from 'vitest'
import type { z } from 'zod'
import { AnnotationShapeSchema } from '@shared/schemas'
import type { AnnotationShape } from '@shared/types'
import { STORED_SHAPES_JSON } from '../helpers/storedAnnotationShapes'

describe('AnnotationShapeSchema', () => {
  it('rejects incomplete or unsafe strokes and labels', () => {
    const draw = {
      kind: 'draw',
      id: 'd',
      points: [1, 2, 3, 4, 5, 6],
      stroke: '#a855f7',
      strokeWidth: 3
    }
    const label = { kind: 'label', id: 't', x: 2, y: 3, color: '#f97316', size: 'M', text: 'x' }
    // Each case below changes one field of a shape the schema accepts.
    expect(AnnotationShapeSchema.safeParse(draw).success).toBe(true)
    expect(AnnotationShapeSchema.safeParse(label).success).toBe(true)
    expect(AnnotationShapeSchema.safeParse({ ...label, text: 'tab\tand\r\nline' }).success).toBe(
      true
    )
    for (const patch of [
      { points: undefined },
      { points: [1, 2, 3, 4, 5, NaN] },
      { points: [1, 2, 3, 4] },
      { points: [1, 2, 3, 4, 5, 6, 7] },
      { points: Array(8194).fill(0) },
      { stroke: 'url(#x)' },
      { strokeWidth: 0 },
      { strokeWidth: 11 },
      { strokeWidth: 1.5 }
    ]) {
      expect(AnnotationShapeSchema.safeParse({ ...draw, ...patch }).success).toBe(false)
    }
    for (const patch of [
      { size: 'XL' },
      { wrapWidth: 59 },
      { text: ' ' },
      { text: undefined },
      { text: 7 },
      { color: 'url(#x)' },
      ...['\u0000', '\u000c', '\u001b', '\ufffe', '\uffff', '\ud800'].map((c) => ({
        text: `page${c}break`
      }))
    ]) {
      expect(AnnotationShapeSchema.safeParse({ ...label, ...patch }).success).toBe(false)
    }
  })
  // `pnpm typecheck` fails here when a kind or a field is in one of the two and not the other.
  it('describes the shapes the AnnotationShape type does', () => {
    expectTypeOf<z.infer<typeof AnnotationShapeSchema>>().toEqualTypeOf<AnnotationShape>()
  })

  it.each(Object.entries(STORED_SHAPES_JSON))('accepts a stored %s', (_kind, stored) => {
    expect(AnnotationShapeSchema.safeParse(JSON.parse(stored)).success).toBe(true)
  })

  it.each(Object.entries(STORED_SHAPES_JSON))(
    'refuses a %s without any one of its fields',
    (_kind, stored) => {
      const shape = JSON.parse(stored) as Record<string, unknown>
      for (const field of Object.keys(shape)) {
        const without = { ...shape, [field]: undefined }
        expect(AnnotationShapeSchema.safeParse(without).success, field).toBe(false)
      }
    }
  )

  it('accepts the sizes, positions and fill an earlier build could have stored', () => {
    const rect = JSON.parse(STORED_SHAPES_JSON.rect) as object
    for (const values of [{ w: 0, h: 0 }, { w: -4, h: -2.5 }, { x: -1 }, { fill: '#000' }]) {
      expect(AnnotationShapeSchema.safeParse({ ...rect, ...values }).success).toBe(true)
    }
    const pin = JSON.parse(STORED_SHAPES_JSON.pin) as object
    expect(AnnotationShapeSchema.safeParse({ ...pin, number: 0 }).success).toBe(true)
  })
})
