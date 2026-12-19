import { burnAnnotations, type DrawnLayer } from '@main/services/burnAnnotations'
import { assertDrawable, kindOf } from '@main/services/renderAnnotationsSvg'
import type { AuthorAnnotations } from '@main/services/annotations'
import { ANNOTATION_GROUPS, groupOf, type AnnotationGroup } from '@shared/annotationGroups'
import { pinColorFor } from '@shared/memberHues'
import type { AnnotationShape, AnnotationSummary } from '@shared/types'

// What an export draws on one Capture's screenshot, and what its documents say about it (#2549,
// #2550).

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
  /** What this Capture's annotations are missing, or its image, and why: a sentence for each. */
  leftOut: string[]
}

/** Why a Capture's annotations cannot be drawn. */
export interface Undrawn {
  reason: string
  /** A Redaction that should print is among them, so the image would show what it hides. */
  redaction: boolean
}

/** What the Operator chose for one Capture. */
export interface AnnotationChoice {
  /** The groups switched off. */
  without: ReadonlySet<AnnotationGroup>
  /** The Operator agreed to export this Capture without the annotations that cannot be drawn. */
  undrawnAccepted: boolean
}

interface AnnotationPlan extends ExhibitAnnotations {
  /** Beneath to top, every Redaction last (burnAnnotations). */
  layers: DrawnLayer[]
  undrawn: Undrawn | null
}

// An author neither the roster nor the settings name, as the viewer calls them.
const UNKNOWN_AUTHOR = 'Unknown member'

const UNREADABLE_LAYER = 'This version of Birdbrain cannot read the stored annotations.'

// The drawing engine's own message names its internals, and this one is printed in the report.
const DRAWING_FAILED = 'Birdbrain could not draw on the screenshot file.'

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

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
  const own: DrawnLayer[] = []
  const unverified: string[] = []
  const listed = new Set(
    authors
      .filter(({ own, verified }) => !own && verified)
      .flatMap(({ pins }) => pins.map(({ id }) => id))
  )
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
      if (asked.length + pins.length > 0) unverified.push(author)
      if (shapes.some(hides)) {
        cannotDraw(`The signature of a Redaction by ${author} does not verify.`, true)
      }
      continue
    }
    if (shapes.length > 0) {
      // This installation's are drawn over the others', as on screen.
      const target = layer.own ? own : plan.layers
      target.push({ shapes, authorHue: layer.hue })
      plan.drawn.push({ author, counts: countsOf(shapes) })
    }
    plan.legend.push(...legendOf({ ...layer, pins }, author, shapes, listed))
  }
  plan.layers.push(...own)
  if (unverified.length > 0) {
    plan.leftOut.push(
      `The signatures of the annotations by ${unverified.join(', ')} did not verify, so they are left out.`
    )
  }
  return plan
}

/**
 * Draws a Capture's annotations into its screenshot and describes them for its report.
 *
 * When some cannot be drawn and the Operator has not agreed to go without them, nothing is drawn
 * and the answer says why. When they have, the Redactions that can be drawn still are, and
 * `image` is null when one cannot be.
 */
export async function annotateScreenshot(
  screenshot: Buffer,
  authors: readonly AuthorAnnotations[],
  operatorName: string,
  { without, undrawnAccepted }: AnnotationChoice
): Promise<{ undrawn: Undrawn } | { image: Buffer | null; annotations: ExhibitAnnotations }> {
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
  if (!undrawnAccepted) return { undrawn }
  const drawn = plan.drawn.flatMap(({ author, counts: { redact } }) =>
    image && redact ? [{ author, counts: { redact } }] : []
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
    const { drawn, legend, undrawn } = planAnnotations(authors, '', new Set())
    let redactions = 0
    for (const { counts } of drawn) {
      for (const [kind, n] of Object.entries(counts)) {
        // The legend counts the pins, one with no mark on the image included.
        if (kind === 'pin') continue
        summary.groups[groupOf(kind as AnnotationShape['kind'])] += n
        if (kind === 'redact') redactions += n
      }
    }
    summary.groups.pins += legend.length
    if (redactions > 0) summary.redactedCaptureCount++
    if (drawn.length + legend.length > 0 || undrawn) summary.captureCount++
    for (const { verified, name, shapes, pins } of authors) {
      if (!verified && (shapes?.length !== 0 || pins.length > 0)) {
        unverified.add(name ?? UNKNOWN_AUTHOR)
      }
    }
  }
  summary.unverifiedAuthors = [...unverified].sort()
  return summary
}
