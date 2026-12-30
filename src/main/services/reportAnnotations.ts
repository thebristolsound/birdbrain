import { burnAnnotations, uprightPng, type DrawnLayer } from '@main/services/burnAnnotations'
import { assertDrawable, kindOf } from '@main/services/renderAnnotationsSvg'
import type { AuthorAnnotations } from '@main/services/annotations'
import { ANNOTATION_GROUPS, groupOf, type AnnotationGroup } from '@shared/annotationGroups'
import {
  contentOf,
  COPIED_AUTHOR,
  RECEIVED_AUTHOR,
  settleCopies,
  type SettledShape
} from '@shared/annotationCopies'
import { pinColorFor } from '@shared/memberHues'
import type {
  AnnotationShape,
  AnnotationSummary,
  UndrawnAgreement,
  UndrawnAnnotation
} from '@shared/types'
import type { PackageFile } from '../../packages/evidence-package-contents/index'

// What an export draws on one Capture's screenshot, and what its documents say about it (#2549,
// #2550); and the Redactions a Working Copy draws on an uploaded image (#1195).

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

const UNREADABLE_LAYER = 'This version of Birdbrain cannot read the stored annotations.'

// The drawing engine's own message names its internals, and this one is printed in the report.
const DRAWING_FAILED = 'Birdbrain could not draw on the screenshot file.'

const IMAGE_LEFT_OUT =
  'The image is left out, because a Redaction on it could not be drawn and the image would show ' +
  'what the Redaction hides.'

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** Whether the Operator was told of everything this export would leave out of one Capture. */
export const covers = (
  agreed: UndrawnAgreement | undefined,
  { redaction }: UndrawnAnnotation
): boolean => agreed !== undefined && (agreed.redaction || !redaction)

interface PrintedLayer extends AuthorAnnotations {
  /** As in SettledShape, with the groups switched off taken out. */
  settled: SettledShape[]
}

// The pins the author holds a note for, and the ones drawn in their color whose record is not held
// live, which are listed without a note by the number in the image.
function legendOf(
  { hue, pins, settled, received: imported }: PrintedLayer,
  authorOf: (by: Pick<SettledShape, 'author'>, received: boolean) => string,
  index: number
): LegendPin[] {
  const color = pinColorFor(hue)
  const noted = pins.map(({ number, body, received }) => ({
    number,
    color,
    author: authorOf({ author: index }, received),
    note: body.trim()
  }))
  const drawn = settled.flatMap((by) => (by.shape.kind === 'pin' ? [{ ...by, pin: by.shape }] : []))
  const drawnIds = new Set(drawn.map(({ pin }) => pin.pinId))
  const held = new Set(pins.map(({ id }) => id))
  // An import by a release before #2540 could give a record an id the layer does not name (#2578),
  // so in an imported layer a pin with no record is the one of that number. In any other it is a
  // copy, and the record of that number is of another pin.
  const unmatched = new Set(
    imported ? pins.filter(({ id }) => !drawnIds.has(id)).map(({ number }) => number) : []
  )
  const bare = drawn
    .filter(({ pin }) => !held.has(pin.pinId) && !unmatched.has(pin.number))
    .map((by) => ({ number: by.pin.number, color, author: authorOf(by, false), note: '' }))
  return [...noted, ...bare].sort((a, b) => a.number - b.number)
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
  const printsKind = (kind: AnnotationShape['kind']) => !without.has(groupOf(kind))
  const nameOf = ({ name, own }: AuthorAnnotations) => name ?? (own ? operatorName : UNKNOWN_AUTHOR)
  const unverified = new Set<string>()
  // Every annotation this version can draw, of every group: a group switched off still shows which
  // layer is a copy.
  const drawable = authors.map((layer) => {
    const shapes: AnnotationShape[] = []
    // A layer this version cannot read could hold anything, so it counts as one unknown shape.
    for (const shape of layer.shapes ?? [null]) {
      const kind = kindOf(shape)
      const one = [shape]
      try {
        assertDrawable(one)
        shapes.push(one[0])
      } catch (err) {
        // One of a kind this version does not know could be a Redaction, so the image could show
        // what it hides.
        const hides = (kind === null || kind === 'redact') && !without.has('redactions')
        // An unverified author's are left out whether they can be drawn or not.
        if (hides || (layer.verified && (kind === null || printsKind(kind)))) {
          cannotDraw(layer.shapes ? messageOf(err) : UNREADABLE_LAYER, hides)
        }
      }
      if (!layer.verified && (kind === null || printsKind(kind))) unverified.add(nameOf(layer))
    }
    if (!layer.verified) {
      if (layer.pins.length > 0 && printsKind('pin')) unverified.add(nameOf(layer))
      if (printsKind('redact') && shapes.some((shape) => shape.kind === 'redact')) {
        cannotDraw(`The signature of a Redaction by ${nameOf(layer)} does not verify.`, true)
      }
    }
    return shapes
  })
  const settled = settleCopies(
    authors.map((layer, index) => ({
      ...layer,
      shapes: drawable[index],
      printed: layer.verified
    }))
  )
  const printed = authors.map((layer, index): PrintedLayer => ({
    ...layer,
    settled: settled[index].filter(({ shape }) => printsKind(shape.kind)),
    pins: layer.verified && printsKind('pin') ? layer.pins : []
  }))

  // Who the report names: never this Operator for what came with the Case.
  const labelOf =
    (index: number) =>
    (by: Pick<SettledShape, 'author'>, received: boolean): string => {
      const maker = authors[by.author ?? index]
      if (received || (maker.own && maker.received)) return RECEIVED_AUTHOR
      return by.author === null ? COPIED_AUTHOR : nameOf(maker)
    }
  const drawnBy = new Map<string, DrawnByAuthor>()
  printed.forEach((layer, index) => {
    for (const by of layer.settled) {
      const author = labelOf(index)(by, false)
      const self = by.author !== null && authors[by.author].own && !authors[by.author].received
      // Two members can have one name, and stay two.
      const key =
        by.author === null || author === RECEIVED_AUTHOR ? author : `${by.author} ${author}`
      const entry = drawnBy.get(key) ?? { author, self, counts: {} }
      entry.counts[by.shape.kind] = (entry.counts[by.shape.kind] ?? 0) + 1
      drawnBy.set(key, entry)
    }
    plan.legend.push(...legendOf(layer, labelOf(index), index))
  })
  plan.drawn = [...drawnBy.values()]
  // This installation's layer, the first, is drawn over the others, as on screen.
  plan.layers = [...printed.slice(1), ...printed.slice(0, 1)]
    .filter((layer) => layer.settled.length > 0)
    .map(({ settled, hue }) => ({ shapes: settled.map(({ shape }) => shape), authorHue: hue }))
  if (unverified.size > 0) {
    plan.leftOut.push(
      `The signatures of the annotations by ${[...unverified].join(', ')} did not verify, so they are left out.`
    )
  }
  return plan
}

/**
 * Whether a Capture has a Redaction to print, or an annotation that cannot be drawn and could be
 * one. False when Redactions are switched off.
 */
export function mayHoldRedaction(
  authors: readonly AuthorAnnotations[],
  without: ReadonlySet<AnnotationGroup>
): boolean {
  const { drawn, undrawn } = planAnnotations(authors, '', without)
  return undrawn?.redaction === true || drawn.some(({ counts }) => counts.redact)
}

/**
 * Draws a Capture's annotations into its screenshot and describes them for its report.
 *
 * When some cannot be drawn and the Operator has not agreed to go without them, or agreed before a
 * Redaction was among them, nothing is drawn and the answer says why. When they have, the
 * Redactions that can be drawn still are, and `image` is null when one cannot be. It is `stored`
 * when there is nothing to draw, for the screenshot as it is, which is then not read (#2304).
 */
export async function annotateScreenshot(
  screenshot: Pick<PackageFile, 'bytes'>,
  authors: readonly AuthorAnnotations[],
  operatorName: string,
  { without, agreed }: AnnotationChoice
): Promise<
  | { undrawn: UndrawnAnnotation }
  | { image: Buffer | 'stored' | null; annotations: ExhibitAnnotations }
> {
  const plan = planAnnotations(authors, operatorName, without)
  const { layers, legend, leftOut } = plan
  let { undrawn } = plan
  // Read outside the `try` blocks: a screenshot that changed on disk stops the export, and is not
  // one that could not be drawn on.
  const bytes = layers.length > 0 ? screenshot.bytes() : null
  const draw = async (on: DrawnLayer[]): Promise<Buffer | 'stored'> =>
    bytes && on.some(({ shapes }) => shapes.length > 0) ? burnAnnotations(bytes, ...on) : 'stored'
  if (!undrawn) {
    try {
      const image = await draw(layers)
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
  let image: Buffer | 'stored' | null = null
  if (!undrawn.redaction) {
    try {
      image = await draw(redactionsOnly)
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
    : IMAGE_LEFT_OUT
  return {
    image,
    annotations: { drawn, legend: [], leftOut: [`${why} ${undrawn.reason}`, ...leftOut] }
  }
}

// Nothing but a Redaction is drawn on an uploaded image: no export shows its other annotations.
const REDACTIONS_ONLY: ReadonlySet<AnnotationGroup> = new Set(
  ANNOTATION_GROUPS.filter((group) => group !== 'redactions')
)

const IMAGE_DRAWING_FAILED = 'Birdbrain could not draw on the image file.'
const DRAWN_ON_ANOTHER_SIZE =
  'A Redaction was drawn on an image of another size, so its place is not known.'

/** Whether an uploaded image has a Redaction, or an annotation that could be one. */
export const imageMayHoldRedaction = (authors: readonly AuthorAnnotations[]): boolean =>
  mayHoldRedaction(authors, REDACTIONS_ONLY)

/** Why the Redactions of an uploaded image cannot be drawn, as far as its annotations tell. */
export const undrawnOnImage = (authors: readonly AuthorAnnotations[]): UndrawnAnnotation | null =>
  planAnnotations(authors, '', REDACTIONS_ONLY).undrawn

/** What stands in a Working Copy for an uploaded image with a Redaction. */
export interface RedactedImage {
  /** Null when the image is left out, or its stored file is gone. */
  copy: Buffer | null
  /** How many Redactions the copy has. */
  redactions: number
  /** Why the image is left out, as a sentence, or null when it is not. */
  leftOut: string | null
}

/**
 * Draws the Redactions of an uploaded image into a PNG copy of it. Asked of an image for which
 * `imageMayHoldRedaction` is true, whose stored file is `stored`, or null when there is none.
 *
 * When one cannot be drawn and the Operator has not agreed to go without the image, the answer says
 * why. When they have, the image is left out: a copy with the others drawn would show what this one
 * hides. A box drawn on an image of another size counts as one, since a program that turns a photo
 * the other way than this one would put it elsewhere.
 */
export async function redactImage(
  stored: Pick<PackageFile, 'bytes'> | null,
  authors: readonly AuthorAnnotations[],
  agreed: UndrawnAgreement | undefined
): Promise<{ undrawn: UndrawnAnnotation } | RedactedImage> {
  if (!stored) return { copy: null, redactions: 0, leftOut: null }
  const { drawn, layers, undrawn } = planAnnotations(authors, '', REDACTIONS_ONLY)
  let reason = undrawn?.reason
  if (reason === undefined) {
    // Outside the `try`, as in annotateScreenshot: a file that changed on disk stops the export.
    const bytes = stored.bytes()
    try {
      const { png, width, height } = await uprightPng(bytes)
      const placed = authors.every(
        ({ shapes, drawnOn }) =>
          !shapes?.some((shape) => kindOf(shape) === 'redact') ||
          (drawnOn?.width === width && drawnOn.height === height)
      )
      if (placed) {
        const redactions = drawn.reduce((sum, { counts }) => sum + (counts.redact ?? 0), 0)
        return { copy: await burnAnnotations(png, ...layers), redactions, leftOut: null }
      }
      reason = DRAWN_ON_ANOTHER_SIZE
    } catch {
      reason = IMAGE_DRAWING_FAILED
    }
  }
  const why = { reason, redaction: true }
  if (!covers(agreed, why)) return { undrawn: why }
  return { copy: null, redactions: 0, leftOut: `${IMAGE_LEFT_OUT} ${reason}` }
}

/** The Redactions stored. A copy is one with what it copies, as the image draws it. */
const countRedactions = (authors: readonly AuthorAnnotations[]): number =>
  new Set(
    authors
      .flatMap(({ shapes }) => shapes ?? [])
      .filter((shape): shape is object => kindOf(shape) === 'redact')
      .map(contentOf)
  ).size

/**
 * What the export dialog says about the annotations on the Captures it would export (#2550) and
 * the Redactions on its uploaded images (#1195), but for the saved pages left out, whose count
 * depends on the files the Case holds.
 */
export function summarizeAnnotations(
  captures: Iterable<AuthorAnnotations[]>,
  images: readonly AuthorAnnotations[][]
): Omit<AnnotationSummary, 'pagesLeftOutCount'> {
  const summary: Omit<AnnotationSummary, 'pagesLeftOutCount'> = {
    captureCount: 0,
    groups: { boxes: 0, highlights: 0, labels: 0, strokes: 0, pins: 0, redactions: 0 },
    redactedCaptureCount: 0,
    imageRedactions: images.reduce((sum, authors) => sum + countRedactions(authors), 0),
    redactedImageCount: images.filter((authors) => countRedactions(authors) > 0).length,
    originalImagesLeftOutCount: images.filter(imageMayHoldRedaction).length,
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
    const redactions = countRedactions(authors)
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
