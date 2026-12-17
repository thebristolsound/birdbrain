import { describe, expect, expectTypeOf, it } from 'vitest'
import type { z } from 'zod'
import { AnnotationShapeSchema } from '@shared/schemas'
import type { AnnotationShape } from '@shared/types'
import { STORED_SHAPES_JSON } from '../helpers/storedAnnotationShapes'

describe('AnnotationShapeSchema', () => {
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
