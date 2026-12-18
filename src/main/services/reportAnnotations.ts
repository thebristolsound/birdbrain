import { burnAnnotations, type DrawnLayer } from '@main/services/burnAnnotations'
import { assertDrawable, kindOf } from '@main/services/renderAnnotationsSvg'
import type { AuthorAnnotations } from '@main/services/annotations'
import { pinColorFor } from '@shared/memberHues'
import type { AnnotationShape } from '@shared/types'

// What an export draws on one Capture's screenshot, and what its report says about it (#2549).

/** How many of each kind one author has in the image. */
export interface DrawnByAuthor {
  author: string
  counts: Partial<Record<AnnotationShape['kind'], number>>
}

/** One pin as the report's legend lists it. */
export interface LegendPin {
  number: number
  /** The pin's color in the image. */
  color: string
  author: string
  note: string
}

export interface ExhibitAnnotations {
  /** The authors whose annotations are in the image, or none when it is as captured. */
  drawn: DrawnByAuthor[]
  legend: LegendPin[]
  /** Authors whose annotations are left out, because their signatures did not verify. */
  unverified: string[]
}

// An author neither the roster nor the settings name, as the viewer calls them.
const UNKNOWN_AUTHOR = 'Unknown member'

// Whether an image without this annotation could show what a Redaction hides. One of a kind this
// version does not know could be a Redaction too.
const mayHide = (shape: unknown): boolean => {
  const kind = kindOf(shape)
  return kind === null || kind === 'redact'
}

// The pins the author's layer draws and the pins they hold a note for. A drawn pin whose row is
// not held is listed without a note, by the number in the image. A release before #2546 could save
// a copy of a member's pin in this installation's layer; `listed` holds the ids of the pins the
// other authors hold, and that copy is one of them.
function legendOf(
  { hue, pins }: AuthorAnnotations,
  author: string,
  shapes: readonly AnnotationShape[],
  listed: ReadonlySet<string>
): LegendPin[] {
  const color = pinColorFor(hue)
  const held = new Set(pins.map((pin) => pin.id))
  const noted = pins.map(({ number, body }) => ({ number, color, author, note: body.trim() }))
  const bare = shapes.flatMap((shape) =>
    shape.kind === 'pin' && !held.has(shape.pinId) && !listed.has(shape.pinId)
      ? [{ number: shape.number, color, author, note: '' }]
      : []
  )
  return [...noted, ...bare].sort((a, b) => a.number - b.number)
}

function countsOf(shapes: readonly AnnotationShape[]): DrawnByAuthor['counts'] {
  const counts: DrawnByAuthor['counts'] = {}
  for (const { kind } of shapes) counts[kind] = (counts[kind] ?? 0) + 1
  return counts
}

/**
 * Draws every author's annotations into a Capture's screenshot and describes them for its report.
 *
 * An author whose signatures do not verify is left out and named, since the report would print
 * their work under a member's name. A Redaction of theirs stops this instead, because the image
 * would show what it hides. So does any annotation that cannot be drawn.
 */
export async function annotateScreenshot(
  screenshot: Buffer,
  authors: readonly AuthorAnnotations[],
  operatorName: string
): Promise<{ image: Buffer; annotations: ExhibitAnnotations }> {
  const annotations: ExhibitAnnotations = { drawn: [], legend: [], unverified: [] }
  const [others, own]: DrawnLayer[][] = [[], []]
  const listed = new Set(
    authors.filter(({ own }) => !own).flatMap(({ pins }) => pins.map(({ id }) => id))
  )
  for (const layer of authors) {
    const author = layer.name ?? (layer.own ? operatorName : UNKNOWN_AUTHOR)
    const { shapes } = layer
    if (shapes === null) {
      throw new Error('This version of Birdbrain cannot read the stored annotations.')
    }
    if (!layer.verified) {
      const hiding = shapes.filter(mayHide)
      assertDrawable(hiding)
      if (hiding.length > 0) {
        throw new Error(`The signature of a Redaction by ${author} does not verify.`)
      }
      if (shapes.length + layer.pins.length > 0) annotations.unverified.push(author)
      continue
    }
    assertDrawable(shapes)
    if (shapes.length > 0) {
      const drawn = { shapes, authorHue: layer.hue }
      // This installation's are drawn over the others', as on screen.
      if (layer.own) own.push(drawn)
      else others.push(drawn)
      annotations.drawn.push({ author, counts: countsOf(shapes) })
    }
    annotations.legend.push(...legendOf(layer, author, shapes, listed))
  }
  return { image: await burnAnnotations(screenshot, ...others, ...own), annotations }
}
