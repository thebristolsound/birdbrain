// Shared by the tests that hold the parser overrides in pnpm-workspace.yaml in place.

/** Markup from parse5's own tests, which parse5 7 threw a TypeError on. */
export const SVG_SELECT_IN_TABLE = '<table><td><svg><select><desc><table></table><td>x'

/**
 * At most how many elements `run` looks through with the array methods `includes`, `indexOf`
 * and `lastIndexOf`; a search written another way is not counted. domutils 3 and version 7 of
 * the parse5 tree adapter searched a whole list again for each element in it, so the count
 * grew with the square of the list.
 * A count, unlike a time bound, gives the same answer on a loaded runner.
 */
export function elementsSearched(run: () => unknown): number {
  const proto = Array.prototype
  const { includes, indexOf, lastIndexOf } = proto
  let searched = 0
  const counting = <T extends (...args: never[]) => unknown>(original: T): T =>
    function (this: unknown[], ...args: never[]) {
      searched += this.length
      return original.apply(this, args)
    } as unknown as T
  proto.includes = counting(includes)
  proto.indexOf = counting(indexOf)
  proto.lastIndexOf = counting(lastIndexOf)
  try {
    run()
  } finally {
    Object.assign(proto, { includes, indexOf, lastIndexOf })
  }
  return searched
}

/**
 * How many elements `run` copies with `Array.prototype.concat`, the added ones not counted. A list
 * built by a `concat` for each item is copied whole each time, so the count grows with the square
 * of the list. Kept apart from `elementsSearched`, whose callers hold it to fixed bounds.
 */
export function elementsCopiedByConcat(run: () => unknown): number {
  const proto = Array.prototype
  const { concat } = proto
  let copied = 0
  proto.concat = function (this: unknown[], ...items: unknown[]) {
    copied += this.length
    return concat.apply(this, items)
  } as typeof concat
  try {
    run()
  } finally {
    proto.concat = concat
  }
  return copied
}

/** Ordinary markup that parses to more nodes than one page may hold (`MAX_PAGE_NODES`). */
export const pagePastNodeLimit = (): string => '<br>x'.repeat(500_001)
