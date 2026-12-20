import { describe, expect, it } from 'vitest'
import { appendPoint, strokePath, traceStroke } from '@shared/freehand'
import { AnnotationShapeSchema } from '@shared/schemas'

describe('freehand', () => {
  it('follows the samples with the same commands on a canvas as in the report', () => {
    const commands: number[][] = []
    const record = (...args: number[]) => {
      commands.push(args)
    }
    const points = [10, 20, 20, 0, 30, 31, 50, 40]
    traceStroke(points, { moveTo: record, quadraticCurveTo: record, lineTo: record })
    expect(commands).toEqual([
      [10, 20],
      [20, 0, 25, 15.5],
      [30, 31, 40, 35.5],
      [50, 40]
    ])
    expect(strokePath(points)).toBe('M10 20 Q20 0 25 15.5 Q30 31 40 35.5 L50 40')
  })
  it('keeps 4096 samples then thins older points without cutting off the end', () => {
    let points: number[] = []
    for (let i = 0; i < 4096; i++) points = appendPoint(points, i, -i)
    expect(points).toHaveLength(8192)
    expect(strokePath(points).match(/Q/g)).toHaveLength(4094)
    expect(
      AnnotationShapeSchema.safeParse({
        id: 'd',
        kind: 'draw',
        stroke: '#ef4444',
        strokeWidth: 10,
        points
      }).success
    ).toBe(true)
    expect(appendPoint(points, 4095, -4095)).toBe(points)
    const more = appendPoint(points, 4096, -4096)
    expect(more).toHaveLength(4098)
    expect(more.slice(0, 4)).toEqual([0, -0, 2, -2])
    expect(more.slice(-4)).toEqual([4094, -4094, 4096, -4096])
  })
})
