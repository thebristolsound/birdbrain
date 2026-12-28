import { describe, it, expect } from 'vitest'
import {
  OVERSCAN_ROWS,
  rowSegments,
  visibleRange,
  type RowSegment
} from '@renderer/components/captures/useRowWindow'

// 10 rows of 80 pixels fit the viewport exactly.
const at = (scrollTop: number, count = 2000) =>
  visibleRange({ scrollTop, viewportHeight: 800, pitch: 80, count })

describe('visibleRange', () => {
  it.each([
    ['at the top', 0, { start: 0, end: 10 + OVERSCAN_ROWS }],
    ['in the middle', 80_000, { start: 1000 - OVERSCAN_ROWS, end: 1010 + OVERSCAN_ROWS }],
    // The rows cut by both edges are visible too.
    ['between two rows', 80_040, { start: 1000 - OVERSCAN_ROWS, end: 1011 + OVERSCAN_ROWS }],
    ['at the end', 2000 * 80 - 800, { start: 1990 - OVERSCAN_ROWS, end: 2000 }]
  ])('gives the visible rows and the overscan %s', (_place, scrollTop, range) => {
    expect(at(scrollTop)).toEqual(range)
  })

  it('gives the last rows, and never none, when the position is past the end', () => {
    expect(at(150_000, 150)).toEqual({ start: 140 - OVERSCAN_ROWS, end: 150 })
  })

  it('gives every row of a list shorter than the view', () => {
    expect(at(0, 4)).toEqual({ start: 0, end: 4 })
    expect(at(5000, 4)).toEqual({ start: 0, end: 4 })
    expect(at(0, 0)).toEqual({ start: 0, end: 0 })
  })
})

const text = (segments: RowSegment[]) =>
  segments.map((s) => (s.kind === 'row' ? `${s.index}` : `(${s.from}+${s.rows})`)).join(' ')

describe('rowSegments', () => {
  const range = { start: 5, end: 8 }

  it.each([
    ['at the top', { start: 0, end: 3 }, [], '0 1 2 (3+17)'],
    ['in the middle', range, [], '(0+5) 5 6 7 (8+12)'],
    ['at the end', { start: 17, end: 20 }, [], '(0+17) 17 18 19'],
    ['a pin before', range, [1, 2], '(0+1) 1 2 (3+2) 5 6 7 (8+12)'],
    ['a pin inside', range, [6], '(0+5) 5 6 7 (8+12)'],
    ['pins next to the range', range, [4, 8], '(0+4) 4 5 6 7 8 (9+11)'],
    ['a pin after, out of order', range, [19, 12], '(0+5) 5 6 7 (8+4) 12 (13+6) 19'],
    ['pins outside the list', range, [-1, 20], '(0+5) 5 6 7 (8+12)']
  ])('lists the rows and the runs left out: %s', (_case, drawn, pinned, expected) => {
    const segments = rowSegments(20, drawn, pinned)
    expect(text(segments)).toBe(expected)

    // Laid out as the list does it, rows and gaps together stand as tall as the whole list.
    const [pitch, gap] = [80, 3]
    const heights = segments.map((s) => (s.kind === 'row' ? pitch - gap : s.rows * pitch - gap))
    const total = heights.reduce((sum, height) => sum + height + gap, 0) - gap
    expect(total).toBe(20 * pitch - gap)
  })

  it('leaves nothing out when the range is the whole list', () => {
    expect(text(rowSegments(3, { start: 0, end: 3 }, []))).toBe('0 1 2')
    expect(rowSegments(0, { start: 0, end: 0 }, [])).toEqual([])
  })
})
