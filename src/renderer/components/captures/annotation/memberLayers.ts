import type {
  AnnotationShape,
  AnnotationsBundle,
  MemberAnnotations,
  SharingMembers
} from '@shared/types'
import type { CaseManifestSnapshot } from '@shared/manifestSnapshot'
import { hueFor, type RosterHue } from '@shared/memberHues'
import { revokedAt } from '@renderer/components/sharing/memberModel'
import { paintedBox, type Point } from '@renderer/components/captures/annotation/shapeGeometry'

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
}

// The name a member is shown by when the roster holds none: only a verified author is drawn, and
// verifying needs the roster, so this is for rows that say why nothing is drawn.
export const UNKNOWN_MEMBER = 'Unknown member'

export function memberName(member: Pick<MemberAnnotations, 'authorName'>): string {
  return member.authorName ?? UNKNOWN_MEMBER
}

// The members whose annotations are drawn: verified ones, in the order the read returns them.
export function memberLayerViews(
  others: readonly MemberAnnotations[] | undefined
): MemberLayerView[] {
  return (others ?? []).flatMap((member) =>
    member.verified
      ? [
          {
            authorInstallationId: member.authorInstallationId,
            name: memberName(member),
            hue: member.authorHue,
            shapes: member.layer?.shapes ?? [],
            updatedAt: member.layer?.updatedAt ?? null
          }
        ]
      : []
  )
}

const KIND_NAMES: Record<string, string> = {
  rect: 'Rectangle',
  arrow: 'Arrow',
  highlight: 'Highlight',
  redact: 'Redaction',
  pin: 'Pin',
  text: 'Text label',
  freehand: 'Free-draw'
}

// The kind as the toolbar names it; a kind this version does not know is an Annotation.
export function kindName(kind: string): string {
  return KIND_NAMES[kind] ?? 'Annotation'
}

// The approved wording (#2546).
export const hoverTagText = (name: string, kind: string, when: string): string =>
  when ? `${name} · ${kindName(kind)} · ${when}` : `${name} · ${kindName(kind)}`
export const memberRedactionText = (name: string): string => `${name}'s Redaction. Read-only.`
// The second sentence points at Layers, so it shows only where the Layers tab is.
export const readOnlyText = (name: string, layers: boolean): string =>
  layers
    ? `Only ${name} can change this. You can hide it in Layers.`
    : `Only ${name} can change this.`

// Where a shape's name tag stands: its top left corner, in image pixels. A pin has none, since
// it carries its author's color and the Pins tab names its author.
export function tagAnchor(shape: AnnotationShape): Point | null {
  if (shape.kind === 'pin') return null
  if (shape.kind === 'arrow')
    return { x: Math.min(shape.x1, shape.x2), y: Math.min(shape.y1, shape.y2) }
  if ('w' in shape && 'h' in shape) {
    const box = paintedBox(shape)
    return { x: Math.min(box.x, box.x + box.w), y: Math.min(box.y, box.y + box.h) }
  }
  const at = shape as { x?: unknown; y?: unknown }
  return typeof at.x === 'number' && typeof at.y === 'number' ? { x: at.x, y: at.y } : null
}

// The layer the report prints, which Preview report shows and the Redaction warning reads: this
// installation's when it holds one, or is about to save one, and otherwise the layer of the
// author with the lowest installation id, as getAnnotations chooses it in the main process. From
// #2549 the report prints every member's.
export interface ReportLayer {
  shapes: AnnotationShape[]
  // The author's member hue, or undefined for this installation's accent.
  hue?: RosterHue
  // The author, or null for this installation.
  authorInstallationId: string | null
}

export function reportLayer(
  bundle: AnnotationsBundle | undefined,
  own: { shapes: AnnotationShape[]; unsaved: boolean }
): ReportLayer {
  const ownHeld = bundle?.annotations != null || own.unsaved || own.shapes.length > 0
  if (ownHeld) return { shapes: own.shapes, authorInstallationId: null }
  // The read orders the authors by installation id. One whose rows did not verify is printed by
  // the report all the same, and is drawn here as nothing: no row that does not verify is shown.
  const first = bundle?.others?.find((member) => member.hasLayer)
  if (!first) return { shapes: own.shapes, authorInstallationId: null }
  return {
    shapes: first.layer?.shapes ?? [],
    hue: first.authorHue,
    authorInstallationId: first.authorInstallationId
  }
}

// --- Layers (#2547) -------------------------------------------------------------------------

// The approved wording.
export const LAYERS_HEADER = 'Yours at full strength. Others dimmed, with a name.'
export const LAYERS_FOOTER = 'Hiding changes only your view, not the report.'
export const NO_ANNOTATIONS_HERE = 'No annotations here'
// Not approved yet: the row of an author whose annotations are withheld because a row of theirs
// did not verify under the key the roster holds for them.
export const NOT_VERIFIED_LINE = 'Not shown. Their annotations here did not verify.'

export type LayerRowKind = 'self' | 'member' | 'none' | 'left' | 'withheld'

export interface LayerRow {
  key: string
  kind: LayerRowKind
  name: string
  // The roster's Member Code, which the avatar shows; '?' for an author the roster does not hold.
  code: string
  hue: RosterHue
  line: string
  // Only a member whose annotations are drawn has a switch.
  switchable: boolean
  hidden: boolean
}

interface LayerRowsInput {
  roster: SharingMembers
  snapshot?: CaseManifestSnapshot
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
 * the roster does not hold. A member whose rows did not verify has a row that says so and no
 * switch, since nothing of theirs is drawn.
 */
export function layerRows({ roster, snapshot, others, own, hidden }: LayerRowsInput): LayerRow[] {
  const self = roster.installationId
  const byAuthor = new Map(others.map((member) => [member.authorInstallationId, member]))
  const ordered = [...roster.members].sort((a, b) => a.addedAtIndex - b.addedAtIndex)
  const rows: LayerRow[] = []

  const me = ordered.find((member) => member.installationId === self)
  const mine = tally(own.shapes, own.pins)
  rows.push({
    key: self,
    kind: 'self',
    name: me?.operatorName ?? 'You',
    code: me?.memberCode ?? '?',
    hue: 'accent',
    line: mine.marks + mine.pins === 0 ? NO_ANNOTATIONS_HERE : countsLine(mine),
    switchable: false,
    hidden: false
  })

  const rowOf = (installationId: string, name: string, code: string, left: string | false) => {
    const author = byAuthor.get(installationId)
    const base = {
      key: installationId,
      name,
      code,
      hue: author?.authorHue ?? hueFor(roster.members, self, installationId),
      hidden: false,
      switchable: false
    }
    if (author && !author.verified)
      return { ...base, kind: 'withheld' as const, line: NOT_VERIFIED_LINE }
    const counts = tally(author?.layer?.shapes ?? [], author?.pins.length ?? 0)
    if (counts.marks + counts.pins === 0) {
      return left === false ? { ...base, kind: 'none' as const, line: NO_ANNOTATIONS_HERE } : null
    }
    const off = hidden.includes(installationId)
    const tail = off ? ' · hidden' : ''
    if (left === false) {
      return {
        ...base,
        kind: 'member' as const,
        line: countsLine(counts) + tail,
        switchable: true,
        hidden: off
      }
    }
    const total = counts.marks + counts.pins
    const when = left ? ` ${left}` : ''
    return {
      ...base,
      kind: 'left' as const,
      line: `${counted(total, 'annotation')} · left${when}${tail}`,
      switchable: true,
      hidden: off
    }
  }

  for (const member of ordered) {
    if (member.installationId === self || member.revokedAtIndex !== null) continue
    const row = rowOf(member.installationId, member.operatorName, member.memberCode, false)
    if (row) rows.push(row)
  }
  for (const member of ordered) {
    if (member.installationId === self || member.revokedAtIndex === null) continue
    const at = revokedAt(snapshot, member)
    const row = rowOf(
      member.installationId,
      member.operatorName,
      member.memberCode,
      (at && dayMonth(at)) ?? ''
    )
    if (row) rows.push(row)
  }
  const onRoster = new Set(ordered.map((member) => member.installationId))
  for (const author of others) {
    if (onRoster.has(author.authorInstallationId) || author.authorInstallationId === self) continue
    rows.push({
      key: author.authorInstallationId,
      kind: 'withheld',
      name: memberName(author),
      code: '?',
      hue: author.authorHue,
      line: NOT_VERIFIED_LINE,
      switchable: false,
      hidden: false
    })
  }
  return rows
}
