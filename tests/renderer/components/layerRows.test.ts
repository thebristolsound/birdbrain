import { describe, it, expect } from 'vitest'
import type { CaseManifestSnapshot } from '@shared/manifestSnapshot'
import type { ManifestEntry } from '@shared/schemas'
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
  NOT_VERIFIED_LINE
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
  left: false,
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

const REVOKE: ManifestEntry = {
  operatorId: 'inst-rv',
  operatorName: 'R. Vance',
  toolVersion: '1.0.1',
  prevHash: 'p',
  entryHash: 'e',
  schemaVersion: 4,
  caseId: 'case-1',
  type: 'member-revoke',
  memberInstallationId: 'inst-tv',
  timestamp: '2026-12-13T08:11:19.000Z',
  index: 7
}

const snapshot = (entries: ManifestEntry[]): CaseManifestSnapshot => ({
  caseId: 'case-1',
  entries: entries.map((entry) => ({ index: entry.index, parsed: true, entry })),
  chain: { valid: true },
  signers: [],
  head: null,
  citationRule: { prefixed: true, localMemberCode: 'RV' }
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
      ['self', 'R. Vance', 'RV', '2 annotations · 1 pin', false],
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

  it('says when a member who left made their annotations, and leaves out one with none', () => {
    const others = [author('inst-tv', [rect('t1'), rect('t2'), pinShape('t3', 1)], [pin('t', 1)])]
    const rows = layerRows({
      roster: ROSTER,
      snapshot: snapshot([REVOKE]),
      others,
      own: OWN,
      hidden: []
    })
    expect(rows.at(-1)).toMatchObject({
      kind: 'left',
      name: 'T. Vos',
      line: '3 annotations · left 13 Dec',
      switchable: true
    })
    // A chain without the revoke entry, as a member's is, gives no date.
    expect(layerRows({ roster: ROSTER, others, own: OWN, hidden: [] }).at(-1)?.line).toBe(
      '3 annotations · left'
    )
    expect(
      layerRows({ roster: ROSTER, others: [], own: OWN, hidden: [] }).map((r) => r.name)
    ).toEqual(['R. Vance', 'J. Lind', 'M. Berg'])
  })

  it('gives a member whose rows did not verify a row that says so, with no switch', () => {
    const rows = layerRows({
      roster: ROSTER,
      others: [
        author('inst-jl', [], [], { verified: false, layer: null }),
        author('inst-zz', [], [], { verified: false, layer: null, authorName: null })
      ],
      own: OWN,
      hidden: ['inst-jl']
    })
    expect(rows.map((r) => [r.kind, r.name, r.line, r.switchable, r.hidden])).toEqual([
      ['self', 'R. Vance', '2 annotations · 1 pin', false, false],
      ['withheld', 'J. Lind', NOT_VERIFIED_LINE, false, false],
      ['none', 'M. Berg', NO_ANNOTATIONS_HERE, false, false],
      ['withheld', 'Unknown member', NOT_VERIFIED_LINE, false, false]
    ])
    expect(rows[3].code).toBe('?')
  })

  it('says this Operator has no annotations here when they have none', () => {
    const rows = layerRows({ roster: ROSTER, others: [], own: { shapes: [], pins: 0 }, hidden: [] })
    expect(rows[0].line).toBe(NO_ANNOTATIONS_HERE)
  })

  it('quotes the approved wording', () => {
    expect(LAYERS_HEADER).toBe('Yours at full strength. Others dimmed, with a name.')
    expect(LAYERS_FOOTER).toBe('Hiding changes only your view, not the report.')
    expect(NO_ANNOTATIONS_HERE).toBe('No annotations here')
    expect(dayMonth('2026-12-13T23:59:00.000Z')).toBe('13 Dec')
    expect(dayMonth('not a date')).toBeNull()
  })
})
