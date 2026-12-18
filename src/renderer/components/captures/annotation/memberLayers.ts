import type { AnnotationShape, AnnotationsBundle, MemberAnnotations } from '@shared/types'
import type { RosterHue } from '@shared/memberHues'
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
