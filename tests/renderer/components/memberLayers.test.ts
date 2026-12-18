import { describe, it, expect } from 'vitest'
import type {
  AnnotationShape,
  AnnotationsBundle,
  CaptureAnnotations,
  MemberAnnotations
} from '@shared/types'
import {
  hoverTagText,
  memberLayerViews,
  memberRedactionText,
  readOnlyText,
  reportLayer,
  tagAnchor
} from '@renderer/components/captures/annotation/memberLayers'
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

const bundle = (own: AnnotationShape[] | null, others: MemberAnnotations[]): AnnotationsBundle => ({
  annotations: own ? layer(own) : null,
  pins: [],
  deletedPins: [],
  others
})

describe('reportLayer: what the report prints until #2549', () => {
  const theirs = { ...RECT, id: 'theirs' }

  it("is this installation's layer when it holds one, even an empty one", () => {
    expect(
      reportLayer(bundle([], [member('B', [theirs])]), { shapes: [], unsaved: false })
    ).toEqual({ shapes: [], authorInstallationId: null })
  })

  it('is this installation’s once it draws a first shape, saved or not', () => {
    const b = bundle(null, [member('B', [theirs])])
    expect(reportLayer(b, { shapes: [RECT], unsaved: true })).toEqual({
      shapes: [RECT],
      authorInstallationId: null
    })
  })

  // No layer is stored for a change that leaves no annotation, so the report prints the member's.
  it('is the member’s again once a change leaves no annotation, stored, being saved or not', () => {
    const others = [member('B', [theirs])]
    const author = (b: AnnotationsBundle, unsaved: boolean) =>
      reportLayer(b, { shapes: [], unsaved }).authorInstallationId
    expect(author(bundle(null, others), true)).toBe('B')
    expect(author(bundle([RECT], others), true)).toBe('B')
    const sent = bundle([], others)
    sent.annotations!.updatedAt = 'pending:1'
    expect(author(sent, false)).toBe('B')
    // An archive brought this Operator's work back, and an empty layer is stored over it.
    expect(author({ ...bundle([], others), keepsEmptyLayer: true }, true)).toBeNull()
    expect(author({ ...sent, keepsEmptyLayer: true }, false)).toBeNull()
  })

  it('is the first member with a layer otherwise, in installation id order', () => {
    const b = bundle(null, [member('A', null), member('B', [theirs]), member('C', [RECT])])
    expect(reportLayer(b, { shapes: [], unsaved: false })).toEqual({
      shapes: [theirs],
      hue: 2,
      authorInstallationId: 'B'
    })
  })

  it('is a member whose rows did not verify all the same, since the report prints them', () => {
    const b = bundle(null, [member('B', [theirs], { verified: false }), member('C', [RECT])])
    expect(reportLayer(b, { shapes: [], unsaved: false })).toEqual({
      shapes: [theirs],
      hue: 2,
      authorInstallationId: 'B'
    })
  })

  // A colleague's archive brings this Operator's layer back under this installation's own id.
  it('weighs a layer still stored under this installation’s id with the rest, until it is saved', () => {
    const restored = (others: MemberAnnotations[]) => ({
      ...bundle([RECT], others),
      annotationsAuthor: 'M'
    })
    const lower = restored([member('A', null), member('B', [theirs])])
    const own = { shapes: [RECT], unsaved: false }
    expect(reportLayer(lower, own).authorInstallationId).toBe('B')
    expect(reportLayer(lower, { ...own, unsaved: true }).authorInstallationId).toBeNull()
    expect(reportLayer(restored([member('Z', [theirs])]), own)).toEqual({
      shapes: [RECT],
      authorInstallationId: null
    })
  })

  it('is nothing while no author has a layer', () => {
    expect(reportLayer(bundle(null, [member('A', null)]), { shapes: [], unsaved: false })).toEqual({
      shapes: [],
      authorInstallationId: null
    })
    expect(reportLayer(undefined, { shapes: [], unsaved: false }).shapes).toEqual([])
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
        verified: false
      },
      {
        authorInstallationId: 'B',
        name: 'B Member',
        hue: 2,
        shapes: [],
        updatedAt: null,
        verified: true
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
