import { useLayoutEffect, useMemo, useState } from 'react'
import type { CaptureView } from '@renderer/components/captures/useCaptureView'

/** A list of up to this many rows is drawn whole, with every animation. */
export const WINDOW_FROM_ROWS = 100
/** Rows drawn above and below the visible ones, so a scroll does not uncover an empty part. */
export const OVERSCAN_ROWS = 10

// One row and the gap after it, until the drawn rows are measured. jsdom has no layout and keeps
// these.
const UNMEASURED_PITCH: Record<CaptureView, number> = { detailed: 80, list: 31 }

/** Row indexes from `start` up to, and not including, `end`. */
export interface RowRange {
  start: number
  end: number
}

/** The rows to draw at a scroll position. A pitch is the height of one row plus the gap. */
export function visibleRange({
  scrollTop,
  viewportHeight,
  pitch,
  count
}: {
  scrollTop: number
  viewportHeight: number
  pitch: number
  count: number
}): RowRange {
  // A filter that shortens the list leaves the scroll position past its end for a moment.
  const top = Math.max(0, Math.min(scrollTop, count * pitch - viewportHeight))
  return {
    start: Math.max(0, Math.floor(top / pitch) - OVERSCAN_ROWS),
    end: Math.min(count, Math.ceil((top + viewportHeight) / pitch) + OVERSCAN_ROWS)
  }
}

/** One row to draw, or a run of `rows` rows left out that starts at index `from`. */
export type RowSegment =
  { kind: 'row'; index: number } | { kind: 'gap'; from: number; rows: number }

/** The whole list in order: the rows of the range, the pinned rows, and the runs between them. */
export function rowSegments(
  count: number,
  range: RowRange,
  pinned: readonly number[]
): RowSegment[] {
  const drawn = new Set(pinned.filter((index) => index >= 0 && index < count))
  for (let index = range.start; index < range.end; index++) drawn.add(index)
  const segments: RowSegment[] = []
  let next = 0
  for (const index of [...drawn].sort((a, b) => a - b)) {
    if (index > next) segments.push({ kind: 'gap', from: next, rows: index - next })
    segments.push({ kind: 'row', index })
    next = index + 1
  }
  if (next < count) segments.push({ kind: 'gap', from: next, rows: count - next })
  return segments
}

/** What a list draws: rows by index, and in place of each run left out one box of its height. */
export type DrawnSegment =
  { kind: 'row'; index: number } | { kind: 'gap'; key: string; height: number }

interface Port {
  scrollTop: number
  viewportHeight: number
}

interface Measured {
  view: CaptureView
  pitch: number
  gap: number
}

const readPort = (container: HTMLElement): Port => ({
  scrollTop: container.scrollTop,
  // Zero in jsdom, and before the first layout.
  viewportHeight: container.clientHeight || window.innerHeight
})

const samePort = (a: Port, b: Port, pitch: number) =>
  Math.floor(a.scrollTop / pitch) === Math.floor(b.scrollTop / pitch) &&
  Math.ceil((a.scrollTop + a.viewportHeight) / pitch) ===
    Math.ceil((b.scrollTop + b.viewportHeight) / pitch)

// A gap at an end keeps its element while the list scrolls. One between rows is tied to the row
// before it, so it never changes places with a row, which would make React move the row's element.
function gapKey({ from, rows }: { from: number; rows: number }, ids: string[]): string {
  if (from === 0) return 'gap-top'
  if (from + rows === ids.length) return 'gap-bottom'
  return `gap-after-${ids[from - 1]}`
}

/**
 * Draws only the rows of a long list that are near its visible part (#812).
 *
 * All rows of a view have one height, so a row's place is its index times the pitch. Each drawn
 * row must carry its id in `data-row-id`. `focusedId` is the row to keep drawn with its two
 * neighbours, so Tab walks on from it, and `menuId` the row to keep drawn for its open menu.
 */
export function useRowWindow({
  ids,
  view,
  focusedId,
  menuId
}: {
  ids: string[]
  view: CaptureView
  focusedId: string | null
  menuId: string | null
}) {
  const count = ids.length
  const windowed = count > WINDOW_FROM_ROWS
  const [container, setContainer] = useState<HTMLElement | null>(null)
  const [port, setPort] = useState<Port>(() => ({
    scrollTop: 0,
    viewportHeight: window.innerHeight
  }))
  const [measured, setMeasured] = useState<Measured | null>(null)

  const isMeasured = measured?.view === view
  const pitch = isMeasured ? measured.pitch : UNMEASURED_PITCH[view]
  const gap = isMeasured ? measured.gap : 0

  const { start, end } = windowed
    ? visibleRange({ ...port, pitch, count })
    : { start: 0, end: count }

  // Follows the scroll position and the height. A change of the pitch or of the list's length
  // reads both again before the next paint, because either can move the rows under the view.
  useLayoutEffect(() => {
    if (!container || !windowed) return
    const update = () => {
      const next = readPort(container)
      setPort((current) => (samePort(current, next, pitch) ? current : next))
    }
    update()
    container.addEventListener('scroll', update, { passive: true })
    const observer = new ResizeObserver(update)
    observer.observe(container)
    return () => {
      container.removeEventListener('scroll', update)
      observer.disconnect()
    }
  }, [container, windowed, pitch, count])

  // Measured once for each view. The first and the last row of the range give the height of one
  // with a fraction of a pixel, and a pitch that stays keeps the scroll height still.
  const firstId = ids[start]
  const lastId = ids[end - 1]
  useLayoutEffect(() => {
    if (!container || !windowed || isMeasured || end - start < 2) return
    const offsetTop = (id: string) =>
      container.querySelector<HTMLElement>(`:scope > [data-row-id="${CSS.escape(id)}"]`)?.offsetTop
    const first = offsetTop(firstId)
    const last = offsetTop(lastId)
    if (first === undefined || last === undefined || last <= first) return
    setMeasured({
      view,
      // Layout values, and not the box on screen, whose transform an entrance animates.
      pitch: (last - first) / (end - start - 1),
      gap: parseFloat(getComputedStyle(container).rowGap) || 0
    })
  }, [container, windowed, isMeasured, view, start, end, firstId, lastId])

  const segments = useMemo((): DrawnSegment[] => {
    // Ids and not indexes, because a new Capture or a sort moves the indexes.
    const focused = windowed && focusedId ? ids.indexOf(focusedId) : -1
    const pinned = focused === -1 ? [] : [focused - 1, focused, focused + 1]
    if (windowed && menuId) pinned.push(ids.indexOf(menuId))
    return rowSegments(ids.length, { start, end }, pinned).map((segment) =>
      segment.kind === 'row'
        ? segment
        : {
            kind: 'gap',
            key: gapKey(segment, ids),
            // The list's own gap adds the rest.
            height: segment.rows * pitch - gap
          }
    )
  }, [ids, windowed, start, end, focusedId, menuId, pitch, gap])

  return { containerRef: setContainer, windowed, segments }
}
