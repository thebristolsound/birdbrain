import type {
  AnnotationsBundle,
  AnnotationShape,
  MemberAnnotations,
  SharingMembers,
  UndrawnAnnotation
} from '@shared/types'
import { RECEIVED_AUTHOR, settleCopies } from '@shared/annotationCopies'
import { hueFor, type MemberHue, type RosterHue } from '@shared/memberHues'
import { AnnotationShapeSchema } from '@shared/schemas'
import {
  paintedBox,
  pinHead,
  type PinView,
  type Point
} from '@renderer/components/captures/annotation/shapeGeometry'

// Other members' annotations on a Capture (#2546): drawn dimmed with a name, never selected,
// moved, resized, deleted or saved by this installation.

// Their strength on screen, and on hover.
export const MEMBER_OPACITY = 0.45

// One member's annotations as the canvas draws them.
export interface MemberLayerView {
  authorInstallationId: string
  name: string
  hue: RosterHue
  shapes: AnnotationShape[]
  // When their layer was last written, for the hover tag; null when they have pins alone.
  updatedAt: string | null
  // Whether every row of theirs here verifies under the roster's key for them.
  verified: boolean
  // Whether the report prints them (planAnnotations in the main process).
  printed: boolean
}

// The name of an author the roster does not hold, as in a Case restored from an archive, which
// starts a roster of its own.
export const UNKNOWN_MEMBER = 'Unknown member'
// Not approved yet: what follows the name of an author whose rows did not all verify.
export const NOT_VERIFIED = 'not verified'

export function memberName(member: Pick<MemberAnnotations, 'authorName'>): string {
  return member.authorName ?? UNKNOWN_MEMBER
}

// A text followed by the mark of an author whose rows did not all verify.
export const marked = (text: string, verified: boolean): string =>
  verified ? text : `${text} · ${NOT_VERIFIED}`

// The annotations this version can draw. Another is left out, since a malformed one would stop the
// canvas; the report refuses it.
const drawable = (shapes: readonly AnnotationShape[] = []): AnnotationShape[] =>
  shapes.filter((shape) => AnnotationShapeSchema.safeParse(shape).success)

// Every other member's annotations as drawn, in the order the read returns them.
export function memberLayerViews(
  others: readonly MemberAnnotations[] | undefined
): MemberLayerView[] {
  return (others ?? []).map((member) => ({
    authorInstallationId: member.authorInstallationId,
    name: memberName(member),
    hue: member.authorHue,
    shapes: drawable(member.layer?.shapes),
    updatedAt: member.layer?.updatedAt ?? null,
    verified: member.verified,
    printed: member.verified || member.restored === true
  }))
}

const KIND_NAMES: Record<AnnotationShape['kind'], string> = {
  rect: 'Rectangle',
  arrow: 'Arrow',
  highlight: 'Highlight',
  redact: 'Redaction',
  pin: 'Pin',
  label: 'Text label',
  draw: 'Free-draw'
}

// The approved wording (#2546). Not approved yet: the two sentences about what came in a Case
// Archive, which has no author to name.
export const hoverTagText = (name: string, kind: AnnotationShape['kind'], when: string): string =>
  when ? `${name} · ${KIND_NAMES[kind]} · ${when}` : `${name} · ${KIND_NAMES[kind]}`
export const memberRedactionText = (name: string): string =>
  name === RECEIVED_AUTHOR
    ? 'Redaction from a Case Archive. Read-only.'
    : `${name}'s Redaction. Read-only.`
// The second sentence points at Layers, so it shows only where the Layers tab is.
export const readOnlyText = (name: string, layers: boolean): string => {
  const why =
    name === RECEIVED_AUTHOR
      ? 'This came in a Case Archive and cannot be changed here.'
      : `Only ${name} can change this.`
  return layers ? `${why} You can hide it in Layers.` : why
}

// Where a shape's name tag stands: its top left corner, in image pixels, or a pin's head's.
export function tagAnchor(shape: AnnotationShape, view: PinView): Point {
  if (shape.kind === 'pin') {
    const head = pinHead(shape, view)
    return { x: head.x - head.r, y: head.y - head.r }
  }
  if (shape.kind === 'arrow')
    return { x: Math.min(shape.x1, shape.x2), y: Math.min(shape.y1, shape.y2) }
  const { x, y } = paintedBox(shape)
  return { x, y }
}

// This installation's annotations and the members' as the report prints them (#2549), which Preview
// report shows and the Redaction warning reads. The report leaves out an author whose rows do not
// all verify, and draws once what is in two layers (planAnnotations in the main process).
export function printedLayers(
  own: readonly AnnotationShape[],
  bundle: Pick<AnnotationsBundle, 'others' | 'pins' | 'deletedPinIds'> | null | undefined
): { own: AnnotationShape[]; members: MemberLayerView[] } {
  const others = bundle?.others ?? []
  const views = memberLayerViews(others)
  // The editor lists a restored pin that this installation's layer draws as its own. The report
  // leaves it with the layer it came in (getAnnotationsByAuthor).
  const apart = others.some(({ restored }) => restored)
  const pins = bundle?.pins ?? []
  const restoredPins = apart ? pins.filter(({ readOnly }) => readOnly) : []
  const [ownPrinted, ...members] = settleCopies([
    {
      shapes: own,
      pins: pins.filter((pin) => !restoredPins.includes(pin)),
      deletedPinIds: bundle?.deletedPinIds ?? [],
      own: true,
      printed: true
    },
    ...views.map(({ shapes, printed }, index) => ({
      shapes,
      pins: others[index].restored ? [...restoredPins, ...others[index].pins] : others[index].pins,
      deletedPinIds: others[index].deletedPinIds ?? [],
      own: others[index].restored === true,
      printed
    }))
  ]).map((settled) => settled.map(({ shape }) => shape))
  return {
    own: ownPrinted,
    members: views.map((view, index) => ({ ...view, shapes: members[index] }))
  }
}

// Not approved yet: what Preview report says of a Capture whose annotations the report cannot draw,
// as the export itself would find (planAnnotations).
export const undrawnText = ({ reason, redaction }: UndrawnAnnotation): string =>
  redaction
    ? `The report leaves this image out. ${reason}`
    : `The export asks before it prints this image without its annotations. ${reason}`

// --- Layers (#2547) -------------------------------------------------------------------------

// The approved wording.
export const LAYERS_HEADER = 'Yours at full strength. Others dimmed, with a name.'
export const LAYERS_FOOTER = 'Hiding changes only your view, not the report.'
export const NO_ANNOTATIONS_HERE = 'No annotations here'
// Not approved yet: the row of an author whose layer this version cannot read.
export const UNREADABLE_LINE = 'Not shown. This version of Birdbrain cannot read them.'

// This installation's entry among the members switched off in a Case, which no installation id is.
export const OWN_LAYER = 'own'

export type LayerRowKind = 'self' | 'member' | 'none' | 'left' | 'unreadable'

export interface LayerRow {
  // The installation id, or OWN_LAYER.
  key: string
  kind: LayerRowKind
  name: string
  // The roster's Member Code, which the avatar shows; '?' for an author the roster does not hold.
  code: string
  // 'faint', a grey, for a member who has left, as the Members list draws them.
  hue: MemberHue
  line: string
  // Only a row with annotations to hide has a switch, or one that is already off.
  switchable: boolean
  hidden: boolean
}

interface LayerRowsInput {
  roster: SharingMembers
  others: readonly MemberAnnotations[]
  // This installation's annotations on the Capture.
  own: { shapes: readonly AnnotationShape[]; pins: number }
  hidden: readonly string[]
}

function counted(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`
}

// The annotations and pins a layer holds; a pin is counted once, as a pin.
function tally(shapes: readonly AnnotationShape[], pins: number) {
  return { marks: shapes.filter((shape) => shape.kind !== 'pin').length, pins }
}

function countsLine({ marks, pins }: { marks: number; pins: number }): string {
  return `${counted(marks, 'annotation')} · ${counted(pins, 'pin')}`
}

// UTC, as every date the renderer prints: '13 Dec'.
export function dayMonth(iso: string): string | null {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return null
  return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })
}

/**
 * The rows of the Layers tab: this Operator first, then every member with access in the order
 * the Owner added them, then each member who has left and has annotations here, then any author
 * the roster does not hold.
 */
export function layerRows({ roster, others, own, hidden }: LayerRowsInput): LayerRow[] {
  const self = roster.installationId
  const ordered = [...roster.members].sort((a, b) => a.addedAtIndex - b.addedAtIndex)
  const off = (key: string) => hidden.includes(key)
  const withHidden = (line: string, key: string) => (off(key) ? `${line} · hidden` : line)

  const me = ordered.find((member) => member.installationId === self)
  const mine = tally(own.shapes, own.pins)
  const ownRow: LayerRow = {
    key: OWN_LAYER,
    kind: 'self',
    name: me?.operatorName ?? 'You',
    code: me?.memberCode ?? '?',
    hue: 'accent',
    line: withHidden(
      mine.marks + mine.pins === 0 ? NO_ANNOTATIONS_HERE : countsLine(mine),
      OWN_LAYER
    ),
    switchable: mine.marks + mine.pins > 0 || off(OWN_LAYER),
    hidden: off(OWN_LAYER)
  }

  const rowOf = (key: string, name: string, code: string, left: boolean): LayerRow[] => {
    const author = others.find((member) => member.authorInstallationId === key)
    const base = {
      key,
      name,
      code,
      hue: left ? ('faint' as const) : (author?.authorHue ?? hueFor(roster.members, self, key)),
      hidden: false,
      switchable: false
    }
    const unreadable = author !== undefined && author.hasLayer && author.layer === null
    const counts = tally(drawable(author?.layer?.shapes), author?.pins.length ?? 0)
    const total = counts.marks + counts.pins
    // Their pins are drawn from the same layer, so none of theirs shows.
    if (unreadable) return [{ ...base, kind: 'unreadable', line: UNREADABLE_LINE }]
    if (!author || total === 0) {
      return left ? [] : [{ ...base, kind: 'none', line: NO_ANNOTATIONS_HERE }]
    }
    const when = author.leftAt && dayMonth(author.leftAt)
    const line = left
      ? `${counts.marks > 0 ? counted(counts.marks, 'annotation') : counted(counts.pins, 'pin')} · left${when ? ` ${when}` : ''}`
      : countsLine(counts)
    return [
      {
        ...base,
        kind: left ? 'left' : 'member',
        line: withHidden(marked(line, author.verified), key),
        switchable: true,
        hidden: off(key)
      }
    ]
  }

  const members = ordered.filter((member) => member.installationId !== self)
  const rowsOf = (left: boolean) =>
    members
      .filter((member) => (member.revokedAtIndex !== null) === left)
      .flatMap((m) => rowOf(m.installationId, m.operatorName, m.memberCode, left))
  // This installation's own from an archive are a row beside its OWN_LAYER.
  const offRoster = others.filter(
    (author) =>
      author.restored || !ordered.some((m) => m.installationId === author.authorInstallationId)
  )
  return [
    ownRow,
    ...rowsOf(false),
    ...rowsOf(true),
    ...offRoster.flatMap((a) => rowOf(a.authorInstallationId, memberName(a), '?', false))
  ]
}
