import { describe, it, expect } from 'vitest'
import type {
  AnnotationsBundle,
  AnnotationShape,
  CaptureAnnotations,
  MemberAnnotations
} from '@shared/types'
import {
  hoverTagText,
  memberLayerViews,
  memberRedactionText,
  readOnlyText,
  printedLayers,
  tagAnchor
} from '@renderer/components/captures/annotation/memberLayers'
import { RECEIVED_AUTHOR } from '@shared/annotationCopies'
import { stepThrough } from '@renderer/components/captures/annotation/pinsTabModel'

const RECT: AnnotationShape = {
  kind: 'rect',
  id: 'r',
  x: 10,
  y: 20,
  w: 30,
  h: 40,
  stroke: '#ef4444',
  strokeWidth: 4
}

const layer = (shapes: AnnotationShape[]): CaptureAnnotations => ({
  captureId: 'cap',
  schemaVersion: 1,
  shapes,
  imageWidth: 100,
  imageHeight: 100,
  updatedAt: 't',
  updatedBy: null
})

const member = (
  id: string,
  shapes: AnnotationShape[] | null,
  overrides: Partial<MemberAnnotations> = {}
): MemberAnnotations => ({
  authorInstallationId: id,
  authorName: `${id} Member`,
  authorHue: 2,
  leftAt: null,
  hasLayer: shapes !== null,
  verified: true,
  layer: shapes ? layer(shapes) : null,
  pins: [],
  deletedPins: [],
  ...overrides
})

describe('printedLayers', () => {
  const PIN = { kind: 'pin', id: 'p', pinId: 'a-pin', number: 1, x: 5, y: 5 } as const
  const COPY = { ...PIN, id: 'copy', x: 9 }
  const OTHER = { ...RECT, id: 'other' }
  const note = { id: 'a-pin', captureId: 'cap', number: 1, body: '', createdAt: '', updatedAt: '' }
  const printed = (
    own: AnnotationShape[],
    others: MemberAnnotations[],
    rest: Partial<AnnotationsBundle> = {}
  ) => {
    const held = printedLayers(own, { pins: [], others, ...rest })
    return [held.own, ...held.members.map((m) => m.shapes)]
  }

  it('is every annotation the report prints: none of an author whose rows do not verify', () => {
    const others = [member('A', [OTHER]), member('B', [OTHER], { verified: false })]
    expect(printed([RECT], [...others, member('C', null)])).toEqual([[RECT], [OTHER], [], []])
    expect(printedLayers([RECT], undefined)).toEqual({ own: [RECT], members: [] })
  })

  it('is this installation’s own from an archive too, which no signature here verifies', () => {
    const restored = member('A', [OTHER], { verified: false, restored: true })
    expect(printed([RECT], [restored])).toEqual([[RECT], [OTHER]])
  })

  it('leaves a restored pin with the layer it came in, where the own layer draws a copy', () => {
    const restored = member('A', [OTHER], { verified: false, restored: true })
    const pins = [{ ...note, readOnly: true }]
    expect(printed([RECT, COPY], [restored], { pins })).toEqual([[RECT], [OTHER, COPY]])
  })

  // As the report draws it (reportEveryMember.test.ts).
  it('shows a copy of a member’s annotation once, as theirs', () => {
    expect(printed([OTHER, COPY, RECT], [member('A', [OTHER, PIN], { pins: [note] })])).toEqual([
      [RECT],
      [OTHER, PIN]
    ])
  })

  it('shows a copied pin as its holder’s whether or not their layer draws it', () => {
    expect(printed([COPY], [member('A', [], { pins: [note] })])).toEqual([[], [COPY]])
    expect(printed([COPY], [member('A', [], { deletedPinIds: ['a-pin'] })])).toEqual([[], [COPY]])
    const unverified = member('A', [PIN, OTHER], { pins: [note], verified: false })
    expect(printed([COPY], [unverified])).toEqual([[], [COPY]])
    expect(printed([], [member('A', [COPY])], { deletedPinIds: ['a-pin'] })).toEqual([[COPY], []])
  })
})

describe('memberLayerViews', () => {
  it('draws every member, with a stand-in for a name the roster does not hold', () => {
    const views = memberLayerViews([
      member('A', [RECT], { authorName: null, verified: false }),
      member('B', null)
    ])
    expect(views).toEqual([
      {
        authorInstallationId: 'A',
        name: 'Unknown member',
        hue: 2,
        shapes: [RECT],
        updatedAt: 't',
        verified: false,
        printed: false
      },
      {
        authorInstallationId: 'B',
        name: 'B Member',
        hue: 2,
        shapes: [],
        updatedAt: null,
        verified: true,
        printed: true
      }
    ])
    expect(memberLayerViews(undefined)).toEqual([])
  })

  it('leaves out a shape this version cannot draw, and keeps the rest', () => {
    const later = { kind: 'cloud', id: 'c' } as unknown as AnnotationShape
    const malformed = { ...RECT, w: 'wide' } as unknown as AnnotationShape
    expect(memberLayerViews([member('A', [later, RECT, malformed])])[0].shapes).toEqual([RECT])
  })
})

const VIEW = { scale: 1, imageWidth: 1000, imageHeight: 1000 }

describe('the wording of another member’s annotations', () => {
  it('names each kind as the toolbar does', () => {
    const kinds = ['rect', 'arrow', 'highlight', 'redact', 'pin', 'label', 'draw'] as const
    expect(kinds.map((kind) => hoverTagText('J. Lind', kind, ''))).toEqual([
      'J. Lind · Rectangle',
      'J. Lind · Arrow',
      'J. Lind · Highlight',
      'J. Lind · Redaction',
      'J. Lind · Pin',
      'J. Lind · Text label',
      'J. Lind · Free-draw'
    ])
  })

  it('quotes the approved strings', () => {
    expect(hoverTagText('J. Lind', 'label', 'yesterday')).toBe('J. Lind · Text label · yesterday')
    expect(memberRedactionText('J. Lind')).toBe("J. Lind's Redaction. Read-only.")
    expect(readOnlyText('J. Lind', true)).toBe(
      'Only J. Lind can change this. You can hide it in Layers.'
    )
    expect(readOnlyText('J. Lind', false)).toBe('Only J. Lind can change this.')
    // What came in a Case Archive has no author to name.
    expect(memberRedactionText(RECEIVED_AUTHOR)).toBe('Redaction from a Case Archive. Read-only.')
    expect(readOnlyText(RECEIVED_AUTHOR, true)).toBe(
      'This came in a Case Archive and cannot be changed here. You can hide it in Layers.'
    )
  })

  it("puts a tag at the top left of what it names, and of a pin's head", () => {
    expect(tagAnchor(RECT, VIEW)).toEqual({ x: 8, y: 18 })
    expect(
      tagAnchor(
        {
          kind: 'arrow',
          id: 'a',
          x1: 50,
          y1: 5,
          x2: 10,
          y2: 60,
          stroke: '#000',
          strokeWidth: 2
        },
        VIEW
      )
    ).toEqual({ x: 10, y: 5 })
    const pin = { kind: 'pin', id: 'p', pinId: 'p', number: 1, x: 500, y: 500 } as const
    const at = tagAnchor(pin, VIEW)
    const zoomed = tagAnchor(pin, { ...VIEW, scale: 2 })
    expect(at.x).toBeLessThan(500)
    expect(at.y).toBeLessThan(500)
    // The marker keeps its size on screen, so in image pixels it is half as far at twice the zoom.
    expect(500 - zoomed.y).toBeCloseTo((500 - at.y) / 2)
  })
})

describe('stepThrough', () => {
  const steps = ['own:1', 'own:2', 'B:1']
  const key = (s: string) => s
  it('goes round in the order given', () => {
    expect(stepThrough(steps, 'own:2', 1, key)).toBe('B:1')
    expect(stepThrough(steps, 'B:1', 1, key)).toBe('own:1')
    expect(stepThrough(steps, 'own:1', -1, key)).toBe('B:1')
    expect(stepThrough(steps, null, 1, key)).toBe('own:1')
    expect(stepThrough(steps, null, -1, key)).toBe('B:1')
    expect(stepThrough(steps, 'gone', 1, key)).toBe('own:1')
    expect(stepThrough(['own:1'], 'own:1', 1, key)).toBe('own:1')
    expect(stepThrough([], null, 1, key)).toBeNull()
  })
})
