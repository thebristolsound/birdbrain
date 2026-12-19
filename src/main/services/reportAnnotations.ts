import { burnAnnotations, type DrawnLayer } from '@main/services/burnAnnotations'
import { assertDrawable, kindOf } from '@main/services/renderAnnotationsSvg'
import type { AuthorAnnotations } from '@main/services/annotations'
import { ANNOTATION_GROUPS, groupOf, type AnnotationGroup } from '@shared/annotationGroups'
import { returnCopiedPins } from '@shared/copiedPins'
import { pinColorFor } from '@shared/memberHues'
import type {
  AnnotationShape,
  AnnotationSummary,
  UndrawnAgreement,
  UndrawnAnnotation
} from '@shared/types'

// What an export draws on one Capture's screenshot, and what its documents say about it (#2549,
// #2550).

/** How many of each kind one author has in the image. */
export interface DrawnByAuthor {
  author: string
  /** The Operator this report names, so the report need not say who drew when nobody else did. */
  self: boolean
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
  /** What this Capture's annotations are missing, or its image, and why: a sentence for each. */
  leftOut: string[]
}

/** What the Operator chose for one Capture. */
export interface AnnotationChoice {
  /** The groups switched off. */
  without: ReadonlySet<AnnotationGroup>
  /** What the Operator agreed to for this Capture, when they were asked. */
  agreed?: UndrawnAgreement
}

interface AnnotationPlan extends ExhibitAnnotations {
  /** Beneath to top, every Redaction last (burnAnnotations). */
  layers: DrawnLayer[]
  undrawn: UndrawnAnnotation | null
}

// An author neither the roster nor the settings name, as the viewer calls them.
const UNKNOWN_AUTHOR = 'Unknown member'

// Not approved yet: the author of annotations that came with a Case Archive, which does not say who
// made them.
const RECEIVED_AUTHOR = 'Not recorded (imported)'

const UNREADABLE_LAYER = 'This version of Birdbrain cannot read the stored annotations.'

// The drawing engine's own message names its internals, and this one is printed in the report.
const DRAWING_FAILED = 'Birdbrain could not draw on the screenshot file.'

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** Whether the Operator was told of everything this export would leave out of one Capture. */
export const covers = (
  agreed: UndrawnAgreement | undefined,
  { redaction }: UndrawnAnnotation
): boolean => agreed !== undefined && (agreed.redaction || !redaction)

// The pins the author's layer draws and the pins they hold a note for. A drawn pin whose row is
// not held is listed without a note, by the number in the image. An import can give a pin's row an
// id the layer does not name (#2578). No two pins of one author on a Capture share a number, so a
// row nothing draws is then the one with the drawn pin's number.
function legendOf(
  { hue, pins }: AuthorAnnotations,
  shapes: readonly AnnotationShape[],
  nameOf: (received: boolean) => string,
  received: boolean
): LegendPin[] {
  const color = pinColorFor(hue)
  const drawn = shapes.filter((shape) => shape.kind === 'pin')
  const drawnIds = new Set(drawn.map(({ pinId }) => pinId))
  const held = new Set(pins.map(({ id }) => id))
  const undrawnNumbers = new Set(
    pins.filter(({ id }) => !drawnIds.has(id)).map(({ number }) => number)
  )
  const noted = pins.map(({ number, body, received }) => ({
    number,
    color,
    author: nameOf(received),
    note: body.trim()
  }))
  const bare = drawn
    .filter(({ pinId, number }) => !held.has(pinId) && !undrawnNumbers.has(number))
    .map(({ number }) => ({ number, color, author: nameOf(received), note: '' }))
  return [...noted, ...bare].sort((a, b) => a.number - b.number)
}

function countsOf(shapes: readonly AnnotationShape[]): DrawnByAuthor['counts'] {
  const counts: DrawnByAuthor['counts'] = {}
  for (const { kind } of shapes) counts[kind] = (counts[kind] ?? 0) + 1
  return counts
}

/**
 * What an export would draw on one Capture, without drawing it.
 *
 * An author whose signatures do not verify is left out and named, since the report would print
 * their work under a member's name. A Redaction of theirs cannot simply be left out, because the
 * image would show what it hides, so it counts as one that cannot be drawn.
 */
export function planAnnotations(
  authors: readonly AuthorAnnotations[],
  operatorName: string,
  without: ReadonlySet<AnnotationGroup>
): AnnotationPlan {
  const plan: AnnotationPlan = { drawn: [], legend: [], leftOut: [], layers: [], undrawn: null }
  if (ANNOTATION_GROUPS.every((group) => without.has(group))) return plan
  // A Redaction outranks any other reason, since it decides whether the image prints.
  const cannotDraw = (reason: string, redaction: boolean) => {
    if (!plan.undrawn || (redaction && !plan.undrawn.redaction)) {
      plan.undrawn = { reason, redaction }
    }
  }
  // Whether the image could show what a Redaction hides. An annotation of a kind this version
  // does not know could be one.
  const hides = (shape: unknown): boolean => {
    const kind = kindOf(shape)
    return (kind === null || kind === 'redact') && !without.has('redactions')
  }
  const unverified = new Set<string>()
  const printed: Array<{
    layer: AuthorAnnotations
    shapes: AnnotationShape[]
    nameOf: (received: boolean) => string
  }> = []
  for (const layer of authors) {
    const author = layer.name ?? (layer.own ? operatorName : UNKNOWN_AUTHOR)
    const pins = without.has('pins') ? [] : layer.pins
    // A layer this version cannot read could hold anything, so it counts as one unknown shape.
    const asked = (layer.shapes ?? [null]).filter((shape) => {
      const kind = kindOf(shape)
      return kind === null || !without.has(groupOf(kind))
    })
    const shapes: AnnotationShape[] = []
    for (const shape of asked) {
      try {
        const one = [shape]
        assertDrawable(one)
        shapes.push(one[0])
      } catch (err) {
        // An unverified author's are left out whether they can be drawn or not.
        if (layer.verified || hides(shape)) {
          const reason = layer.shapes ? messageOf(err) : UNREADABLE_LAYER
          cannotDraw(reason, hides(shape))
        }
      }
    }
    if (!layer.verified) {
      if (asked.length + pins.length > 0) unverified.add(author)
      if (shapes.some(hides)) {
        cannotDraw(`The signature of a Redaction by ${author} does not verify.`, true)
      }
      continue
    }
    const nameOf = (received: boolean) => (received ? RECEIVED_AUTHOR : author)
    printed.push({ layer: { ...layer, pins }, shapes, nameOf })
  }
  const own = printed.filter(({ layer }) => layer.own)
  const others = printed.filter(({ layer }) => !layer.own)
  for (const mine of own) {
    const returned = returnCopiedPins(
      mine.shapes,
      others.map(({ layer, shapes }) => ({ shapes, pins: layer.pins }))
    )
    mine.shapes = returned.own
    for (const [index, shapes] of returned.members.entries()) others[index].shapes = shapes
  }
  for (const { layer, shapes, nameOf } of printed) {
    if (shapes.length > 0) {
      const self = layer.own && !layer.received
      plan.drawn.push({ author: nameOf(layer.received), self, counts: countsOf(shapes) })
    }
    plan.legend.push(...legendOf(layer, shapes, nameOf, layer.received))
  }
  // This installation's are drawn over the others', as on screen.
  plan.layers = [...others, ...own]
    .filter(({ shapes }) => shapes.length > 0)
    .map(({ layer, shapes }) => ({ shapes, authorHue: layer.hue }))
  if (unverified.size > 0) {
    plan.leftOut.push(
      `The signatures of the annotations by ${[...unverified].join(', ')} did not verify, so they are left out.`
    )
  }
  return plan
}

/**
 * Draws a Capture's annotations into its screenshot and describes them for its report.
 *
 * When some cannot be drawn and the Operator has not agreed to go without them, or agreed before a
 * Redaction was among them, nothing is drawn and the answer says why. When they have, the
 * Redactions that can be drawn still are, and `image` is null when one cannot be.
 */
export async function annotateScreenshot(
  screenshot: Buffer,
  authors: readonly AuthorAnnotations[],
  operatorName: string,
  { without, agreed }: AnnotationChoice
): Promise<
  { undrawn: UndrawnAnnotation } | { image: Buffer | null; annotations: ExhibitAnnotations }
> {
  const plan = planAnnotations(authors, operatorName, without)
  const { layers, legend, leftOut } = plan
  let { undrawn } = plan
  if (!undrawn) {
    try {
      const image = await burnAnnotations(screenshot, ...layers)
      return { image, annotations: { drawn: plan.drawn, legend, leftOut } }
    } catch {
      undrawn = { reason: DRAWING_FAILED, redaction: false }
    }
  }
  // What prints without them: the Redactions alone, or no image when one cannot be drawn.
  const redactionsOnly = layers.map((layer) => ({
    ...layer,
    shapes: layer.shapes.filter((shape) => shape.kind === 'redact')
  }))
  let image: Buffer | null = null
  if (!undrawn.redaction) {
    try {
      image = await burnAnnotations(screenshot, ...redactionsOnly)
    } catch {
      undrawn = { reason: DRAWING_FAILED, redaction: true }
    }
  }
  if (!covers(agreed, undrawn)) return { undrawn }
  const drawn = plan.drawn.flatMap(({ counts: { redact }, ...by }) =>
    image && redact ? [{ ...by, counts: { redact } }] : []
  )
  const why = image
    ? 'The annotations on this Capture could not be drawn, so they are left out.'
    : 'The image is left out, because a Redaction on it could not be drawn and the image would show what the Redaction hides.'
  return {
    image,
    annotations: { drawn, legend: [], leftOut: [`${why} ${undrawn.reason}`, ...leftOut] }
  }
}

/** What the export dialog says about the annotations on the Captures it would export (#2550). */
export function summarizeAnnotations(captures: Iterable<AuthorAnnotations[]>): AnnotationSummary {
  const summary: AnnotationSummary = {
    captureCount: 0,
    groups: { boxes: 0, highlights: 0, labels: 0, strokes: 0, pins: 0, redactions: 0 },
    redactedCaptureCount: 0,
    unverifiedAuthors: []
  }
  const unverified = new Set<string>()
  for (const authors of captures) {
    const { drawn, legend } = planAnnotations(authors, '', new Set())
    for (const { counts } of drawn) {
      for (const [kind, n] of Object.entries(counts)) {
        // The legend counts the pins, one with no mark on the image included.
        if (kind === 'pin' || kind === 'redact') continue
        summary.groups[groupOf(kind as AnnotationShape['kind'])] += n
      }
    }
    summary.groups.pins += legend.length
    const redactions = authors
      .flatMap(({ shapes }) => shapes ?? [])
      .filter((shape) => kindOf(shape) === 'redact').length
    summary.groups.redactions += redactions
    if (redactions > 0) summary.redactedCaptureCount++
    if (authors.some(({ shapes, pins }) => shapes?.length !== 0 || pins.length > 0)) {
      summary.captureCount++
    }
    for (const { verified, name, shapes, pins } of authors) {
      if (!verified && (shapes?.length !== 0 || pins.length > 0)) {
        unverified.add(name ?? UNKNOWN_AUTHOR)
      }
    }
  }
  summary.unverifiedAuthors = [...unverified].sort()
  return summary
}
