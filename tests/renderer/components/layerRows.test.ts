import { describe, it, expect } from 'vitest'
import type {
  AnnotationPin,
  AnnotationShape,
  MemberAnnotations,
  SharingMember,
  SharingMembers
} from '@shared/types'
import {
  dayMonth,
  LAYERS_FOOTER,
  LAYERS_HEADER,
  layerRows,
  NO_ANNOTATIONS_HERE,
  OWN_LAYER,
  UNREADABLE_LINE
} from '@renderer/components/captures/annotation/memberLayers'

// #2547: the Layers tab lists this Operator first, then every member with access, each with the
// number of annotations they have on the Capture.

const rect = (id: string): AnnotationShape => ({
  kind: 'rect',
  id,
  x: 0,
  y: 0,
  w: 10,
  h: 10,
  stroke: '#ef4444',
  strokeWidth: 3
})
const pinShape = (id: string, number: number): AnnotationShape => ({
  kind: 'pin',
  id,
  pinId: `p-${id}`,
  x: 0,
  y: 0,
  number
})
const pin = (id: string, number: number): AnnotationPin => ({
  id,
  captureId: 'cap',
  number,
  body: '',
  createdAt: 't',
  updatedAt: 't'
})

const rosterMember = (
  installationId: string,
  code: string,
  name: string,
  addedAtIndex: number,
  revokedAtIndex: number | null = null
): SharingMember => ({
  caseId: 'case-1',
  installationId,
  publicKeyPem: 'pem',
  memberCode: code,
  operatorName: name,
  nodeId: `node-${installationId}`,
  role: addedAtIndex === 0 ? 'owner' : 'member',
  addedAtIndex,
  revokedAtIndex,
  fingerprint: null
})

// The Owner (RV, this installation) added JL, then MB, then TV, who has since left.
const ROSTER: SharingMembers = {
  caseId: 'case-1',
  installationId: 'inst-rv',
  isOwner: true,
  members: [
    rosterMember('inst-tv', 'TV', 'T. Vos', 3, 7),
    rosterMember('inst-mb', 'MB', 'M. Berg', 2),
    rosterMember('inst-rv', 'RV', 'R. Vance', 0),
    rosterMember('inst-jl', 'JL', 'J. Lind', 1)
  ],
  invites: [],
  pendingJoins: []
}

const author = (
  id: string,
  shapes: AnnotationShape[],
  pins: AnnotationPin[] = [],
  overrides: Partial<MemberAnnotations> = {}
): MemberAnnotations => ({
  authorInstallationId: id,
  authorName: ROSTER.members.find((m) => m.installationId === id)?.operatorName ?? null,
  authorHue: 1,
  leftAt: null,
  hasLayer: true,
  verified: true,
  layer: {
    captureId: 'cap',
    schemaVersion: 1,
    shapes,
    imageWidth: 100,
    imageHeight: 100,
    updatedAt: 't',
    updatedBy: null
  },
  pins,
  deletedPins: [],
  ...overrides
})

const OWN = {
  shapes: [rect('a'), rect('b'), pinShape('p1', 1)],
  pins: 1
}

describe('layerRows', () => {
  it('lists this Operator, then every member with access in the order they were added', () => {
    const rows = layerRows({
      roster: ROSTER,
      others: [author('inst-jl', [rect('j1'), pinShape('j2', 1)], [pin('jp', 1)])],
      own: OWN,
      hidden: []
    })
    expect(rows.map((r) => [r.kind, r.name, r.code, r.line, r.switchable])).toEqual([
      ['self', 'R. Vance', 'RV', '2 annotations · 1 pin', true],
      ['member', 'J. Lind', 'JL', '1 annotation · 1 pin', true],
      ['none', 'M. Berg', 'MB', NO_ANNOTATIONS_HERE, false]
    ])
    expect(rows[0].hue).toBe('accent')
  })

  it('says a switched-off member is hidden, and their switch reads off', () => {
    const rows = layerRows({
      roster: ROSTER,
      others: [author('inst-jl', [rect('j1'), rect('j2'), rect('j3')], [pin('a', 1), pin('b', 2)])],
      own: OWN,
      hidden: ['inst-jl']
    })
    expect(rows[1]).toMatchObject({
      line: '3 annotations · 2 pins · hidden',
      switchable: true,
      hidden: true
    })
  })

  it('says when a member who has annotations here left, and leaves out one with none', () => {
    const left = (leftAt: string | null) =>
      layerRows({
        roster: ROSTER,
        others: [
          author(
            'inst-tv',
            [rect('t1'), rect('t2'), rect('t3'), pinShape('t4', 1), pinShape('t5', 2)],
            [pin('t', 1), pin('u', 2)],
            { leftAt }
          )
        ],
        own: OWN,
        hidden: []
      }).at(-1)
    expect(left('2026-12-13T08:11:19.000Z')).toMatchObject({
      kind: 'left',
      name: 'T. Vos',
      line: '3 annotations · left 13 Dec',
      // The approved picture's grey avatar, where a member with access has their hue.
      hue: 'faint',
      switchable: true
    })
    // No chain here holds the entry, so no date is made up.
    expect(left(null)?.line).toBe('3 annotations · left')
    const pinsAlone = [author('inst-tv', [pinShape('t1', 1)], [pin('t', 1)])]
    expect(
      layerRows({ roster: ROSTER, others: pinsAlone, own: OWN, hidden: [] }).at(-1)?.line
    ).toBe('1 pin · left')
    expect(
      layerRows({ roster: ROSTER, others: [], own: OWN, hidden: [] }).map((r) => r.name)
    ).toEqual(['R. Vance', 'J. Lind', 'M. Berg'])
  })

  it('marks an author whose rows did not verify, on the roster or not, and keeps the switch', () => {
    const rows = layerRows({
      roster: ROSTER,
      others: [
        author('inst-jl', [rect('j')], [], { verified: false }),
        author('inst-zz', [rect('z')], [pin('zp', 1)], { verified: false, authorName: null })
      ],
      own: OWN,
      hidden: ['inst-jl']
    })
    expect(rows.map((r) => [r.kind, r.name, r.line, r.switchable, r.hidden])).toEqual([
      ['self', 'R. Vance', '2 annotations · 1 pin', true, false],
      ['member', 'J. Lind', '1 annotation · 0 pins · not verified · hidden', true, true],
      ['none', 'M. Berg', NO_ANNOTATIONS_HERE, false, false],
      ['member', 'Unknown member', '1 annotation · 1 pin · not verified', true, false]
    ])
    expect(rows[3].code).toBe('?')
  })

  it('lists this Operator’s own from an archive as a row of their own', () => {
    const rows = layerRows({
      roster: ROSTER,
      others: [
        author('inst-rv', [rect('r')], [], {
          verified: false,
          restored: true,
          authorName: 'Not recorded (imported)'
        })
      ],
      own: OWN,
      hidden: ['inst-rv']
    })
    expect(rows.filter((r) => r.hidden).map((r) => [r.key, r.name, r.switchable])).toEqual([
      ['inst-rv', 'Not recorded (imported)', true]
    ])
    expect(rows[0]).toMatchObject({ key: OWN_LAYER, hidden: false })
  })

  it('says when this version cannot read a member’s annotations', () => {
    const rows = layerRows({
      roster: ROSTER,
      // Their pins are drawn from the layer, so none of theirs shows either.
      others: [author('inst-jl', [], [pin('jp', 1)], { layer: null })],
      own: OWN,
      hidden: []
    })
    expect(rows[1]).toMatchObject({ kind: 'unreadable', line: UNREADABLE_LINE, switchable: false })
  })

  it('counts only what the screenshot can show', () => {
    const later = { kind: 'cloud', id: 'c' } as unknown as AnnotationShape
    const rows = layerRows({
      roster: ROSTER,
      others: [author('inst-jl', [rect('j1'), later])],
      own: OWN,
      hidden: []
    })
    expect(rows[1].line).toBe('1 annotation · 0 pins')
  })

  it("can switch this Operator's own off, and back on with none here", () => {
    const own = (shapes: AnnotationShape[]) =>
      layerRows({ roster: ROSTER, others: [], own: { shapes, pins: 0 }, hidden: [OWN_LAYER] })[0]
    expect(own([rect('a')])).toMatchObject({
      key: OWN_LAYER,
      line: '1 annotation · 0 pins · hidden',
      switchable: true,
      hidden: true
    })
    expect(own([])).toMatchObject({ line: `${NO_ANNOTATIONS_HERE} · hidden`, switchable: true })
  })

  it('says this Operator has no annotations here when they have none', () => {
    const rows = layerRows({ roster: ROSTER, others: [], own: { shapes: [], pins: 0 }, hidden: [] })
    expect(rows[0]).toMatchObject({ line: NO_ANNOTATIONS_HERE, switchable: false })
  })

  it('quotes the approved wording', () => {
    expect(LAYERS_HEADER).toBe('Yours at full strength. Others dimmed, with a name.')
    expect(LAYERS_FOOTER).toBe('Hiding changes only your view, not the report.')
    expect(NO_ANNOTATIONS_HERE).toBe('No annotations here')
    expect(dayMonth('2026-12-13T23:59:00.000Z')).toBe('13 Dec')
    expect(dayMonth('not a date')).toBeNull()
  })
})
