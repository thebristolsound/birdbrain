import type { AnnotationShape } from '@shared/types'

// A release before #2546 opened a member's annotations to an Operator who had none, and saved all of
// them as that Operator's beside what they added. The copies keep their ids, so two layers on a
// Capture can hold one annotation. Here it is drawn once, and named as the author's who made it
// where the stored records show who that is.

// Not approved yet: who the report names when the stored records do not say who made an annotation.
/** It came with a Case Archive that another installation may have written. */
export const RECEIVED_AUTHOR = 'Not recorded (imported)'
/** It is in more than one author's annotations. */
export const COPIED_AUTHOR = 'Not recorded (copied)'

/** One author's annotations on a Capture, as far as the rule reads them. */
export interface HeldLayer {
  shapes: readonly AnnotationShape[]
  /** The author's live pins, and the ids of the ones they deleted. */
  pins: ReadonlyArray<{ id: string; number: number }>
  deletedPinIds: readonly string[]
  own: boolean
  /** Whether the report prints the author's annotations. */
  printed: boolean
}

export interface SettledShape {
  shape: AnnotationShape
  /** The layer whose author made it, or null when the records do not say. */
  author: number | null
}

const keyOf = (shape: AnnotationShape): string =>
  shape.kind === 'pin' ? `pin ${shape.pinId}` : `shape ${shape.id}`

/** An annotation as stored, whatever order its fields are in. */
export const contentOf = (shape: object): string =>
  JSON.stringify(Object.entries(shape).sort(([a], [b]) => (a < b ? -1 : 1)))

/**
 * The annotations of every printed layer, each once, in the layer whose author's color it takes.
 *
 * - A pin belongs to whoever holds its record, deleted or not. This installation writes a record for
 *   each pin it draws, so one in its layer with no record is a copy.
 * - Any other annotation in two layers belongs to one of them when every other layer also draws that
 *   author's pins, which only a copy of their layer does. Otherwise nothing shows who copied whom.
 * - What an Operator adds is stored after what was copied, so an annotation stored before a copy is
 *   not shown to be theirs either: its author can have deleted it since.
 *
 * A copy that was changed is drawn as well, with no author: it hides or marks something else.
 */
export function settleCopies(layers: readonly HeldLayer[]): SettledShape[][] {
  const holders = new Map<string, Set<number>>()
  const pinHolder = new Map<string, number>()
  layers.forEach(({ shapes, pins, deletedPinIds }, index) => {
    for (const id of [...pins.map((pin) => pin.id), ...deletedPinIds]) pinHolder.set(id, index)
    for (const shape of shapes) {
      const key = keyOf(shape)
      holders.set(key, (holders.get(key) ?? new Set()).add(index))
    }
  })

  // The layer that holds a pin's record. An import by a release before #2540 could give the record an
  // id the layer does not name (#2578). No two pins of one author on a Capture share a number, so a record that no drawn
  // pin names is then the one with the drawn pin's number.
  const holderOf = (pinId: string, number: number, index: number): number | undefined =>
    pinHolder.get(pinId) ??
    (layers[index].pins.some((pin) => pin.number === number && !holders.has(`pin ${pin.id}`))
      ? index
      : undefined)

  const copiesFrom = layers.map(
    ({ shapes }, index) =>
      new Set(
        shapes.flatMap((shape) => {
          const holder =
            shape.kind === 'pin' ? holderOf(shape.pinId, shape.number, index) : undefined
          return holder === undefined || holder === index ? [] : [holder]
        })
      )
  )

  const authorOf = (shape: AnnotationShape, index: number): number | null => {
    const among = [...holders.get(keyOf(shape))!]
    if (shape.kind === 'pin') {
      const holder = holderOf(shape.pinId, shape.number, index)
      if (holder !== undefined) return holder
      return among.length === 1 && !layers[index].own ? index : null
    }
    if (among.length === 1) return index
    const makers = among.filter((maker) =>
      among.every((other) => other === maker || copiesFrom[other].has(maker))
    )
    return makers.length === 1 ? makers[0] : null
  }

  const placed = layers.flatMap(({ shapes, printed }, index) => {
    const authors = shapes.map((shape) => authorOf(shape, index))
    const lastCopy = authors.map((author) => author !== index).lastIndexOf(true)
    return shapes.map((shape, at) => ({
      shape,
      index,
      at,
      printed,
      author: shape.kind !== 'pin' && at < lastCopy && authors[at] === index ? null : authors[at]
    }))
  })

  // An author's own come first, so a copy of one finds it drawn. A pin is one however it was moved.
  const drawnIn = new Map<string, number>()
  const settled = [
    ...placed.filter(({ author, index }) => author === index),
    ...placed.filter(({ author, index }) => author !== index)
  ].flatMap((one) => {
    if (!one.printed) return []
    const { shape, index, author } = one
    const key = shape.kind === 'pin' ? keyOf(shape) : contentOf(shape)
    // Two in one layer are two, whatever ids they have.
    if ((drawnIn.get(key) ?? index) !== index) return []
    drawnIn.set(key, index)
    const isChangedCopy = shape.kind !== 'pin' && author !== null && author !== index
    const named = author !== null && layers[author].printed && !isChangedCopy
    // Only a pin takes its author's color.
    const layer = shape.kind === 'pin' && author !== null ? author : index
    return [{ ...one, layer, author: named ? author : null }]
  })
  return layers.map((_, layer) =>
    settled
      .filter((one) => one.layer === layer)
      .sort((a, b) => Number(a.index !== layer) - Number(b.index !== layer) || a.at - b.at)
      .map(({ shape, author }) => ({ shape, author }))
  )
}
