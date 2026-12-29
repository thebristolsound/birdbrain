import { describe, it, expect } from 'vitest'
import { getPublicKeyPem } from '@main/services/signingKey'
import { chainAnchorsFromEntries, verifyManifestChainText } from '@shared/verify'
import type { ChainAnchorReport } from '@shared/verify'
import { ManifestEntrySchema } from '@shared/schemas'
import { buildSignedChain } from '../../helpers/egressPackage'
import { SCHEMA_2_CAPTURE_BODY } from '../../helpers/launchedBrowser'
import { buildSyntheticToken } from '../../helpers/timestampFixtures'

// The coverage rule for anchored chains (#586,
// docs/specs/2026-10-02-chain-head-anchoring-design.md). An anchor is a `timestamp` entry with
// `subject: 'entry'`: its token attests an earlier entry's `entryHash`, which covers every entry
// before that one through `prevHash`. No build writes an anchor over anything but a `merge` yet,
// so the chains here are built and signed by hand, and each report is read back through
// `verifyManifestChainText`.

const TSA = 'tsa.anchor.example'
const FOREIGN = 'b'.repeat(64)

// Token times, in order. Every entry's own `timestamp` is ENTRY_TIME, which no answer may use.
const ENTRY_TIME = '2026-12-01T09:00:00.000Z'
const FIRST = '2026-12-01T10:00:00.000Z'
const SECOND = '2026-12-01T11:00:00.000Z'

const OPERATOR = { operatorId: 'op-1', operatorName: 'Casey Operator', toolVersion: '0.4.0' }
const COMMON = { caseId: SCHEMA_2_CAPTURE_BODY.caseId, timestamp: ENTRY_TIME, ...OPERATOR }

const token = (imprint: string, genTime: string): string =>
  buildSyntheticToken({
    contentHash: imprint,
    genTime: new Date(genTime),
    tsaDnsName: TSA
  }).toString('base64')

// One body, given the hashes of the entries before it, so a stamp can name one.
type Step = (hashes: string[]) => Record<string, unknown>

const capture: Step = () => SCHEMA_2_CAPTURE_BODY
const merge: Step = () => ({
  type: 'merge',
  ...COMMON,
  heads: [{ installationId: 'member-2', index: 0, entryHash: 'c'.repeat(64), entriesReceived: 1 }],
  schemaVersion: 4
})
const switched =
  (enabled: boolean): Step =>
  () => ({ type: 'timestamping', ...COMMON, enabled, schemaVersion: 8 })
const importEntry: Step = () => ({
  type: 'import',
  ...COMMON,
  sourceCaseId: 'case-source',
  sourceInstallationId: 'installation-source',
  sourcePublicKeyPem: getPublicKeyPem(),
  packageHash: 'd'.repeat(64),
  idMapSha256: 'e'.repeat(64),
  verificationResult: {
    overallValid: true,
    chainValid: true,
    artifactCount: 0,
    artifactFailureCount: 0,
    captureCount: 1,
    captureHashFailureCount: 0
  },
  schemaVersion: 2
})
const contentStamp: Step = () => ({
  type: 'timestamp',
  ...COMMON,
  captureContentHash: SCHEMA_2_CAPTURE_BODY.contentHash,
  tsaToken: token(SCHEMA_2_CAPTURE_BODY.contentHash, FIRST),
  schemaVersion: 2
})

function stamp(named: string, fields: Record<string, unknown>): Record<string, unknown> {
  return {
    type: 'timestamp',
    ...COMMON,
    subject: 'entry',
    captureContentHash: named,
    ...fields,
    schemaVersion: 4
  }
}
const anchorOver =
  (target: number, at = FIRST): Step =>
  (hashes) =>
    stamp(hashes[target], { tsaToken: token(hashes[target], at) })

function buildChain(steps: Step[]): string[] {
  const bodies: Record<string, unknown>[] = []
  const hashes: string[] = []
  for (const step of steps) {
    bodies.push(step(hashes))
    const last = JSON.parse(buildSignedChain(bodies).at(-1)!) as { entryHash: string }
    hashes.push(last.entryHash)
  }
  return buildSignedChain(bodies)
}

function verify(lines: string[]) {
  return verifyManifestChainText(lines.join('\n') + '\n', { publicKeyPem: getPublicKeyPem() })
}

function reportOf(...steps: Step[]): ChainAnchorReport & { hashes: string[] } {
  const lines = buildChain(steps)
  const result = verify(lines)
  expect(result.reason).toBeUndefined()
  expect(result.valid).toBe(true)
  const hashes = lines.map((line) => (JSON.parse(line) as { entryHash: string }).entryHash)
  return { ...result.anchoring, hashes }
}

// The earliest covering time of each entry, by index, `null` where nothing covers it.
const times = (report: ChainAnchorReport, length: number): Array<string | null> =>
  Array.from({ length }, (_, index) => report.coverage.get(index)?.stampedAt ?? null)

describe('chain anchors: the anchors that hold', () => {
  it('covers every entry up to the one the anchor names', () => {
    const report = reportOf(capture, capture, anchorOver(1))
    expect(report.anchors).toEqual([
      {
        index: 2,
        anchoredIndex: 1,
        entryHash: report.hashes[1],
        tsaName: TSA,
        stampedAt: FIRST
      }
    ])
    expect(report.unheld).toEqual([])
    expect(report.newestAnchoredIndex).toBe(1)
    expect(report.uncoveredCount).toBe(0)
    expect(times(report, 3)).toEqual([FIRST, FIRST, null])
    expect(report.coverage.get(0)).toEqual({ anchorIndex: 2, tsaName: TSA, stampedAt: FIRST })
  })

  it('counts the entries written after the newest entry an anchor names', () => {
    const report = reportOf(capture, anchorOver(0), capture, capture)
    expect(report.newestAnchoredIndex).toBe(0)
    expect(report.uncoveredCount).toBe(2)
    expect(times(report, 4)).toEqual([FIRST, null, null, null])
  })

  it('counts an entry written between an anchor and the entry it names', () => {
    const report = reportOf(capture, capture, anchorOver(0))
    expect(report.newestAnchoredIndex).toBe(0)
    expect(report.uncoveredCount).toBe(1)
    expect(times(report, 3)).toEqual([FIRST, null, null])
  })

  it('counts every entry of a chain with no anchor, and names no newest entry', () => {
    const report = reportOf(capture, capture)
    expect(report.anchors).toEqual([])
    expect(report.newestAnchoredIndex).toBeUndefined()
    expect(report.uncoveredCount).toBe(2)
    expect(report.coverage.size).toBe(0)
  })

  it('counts a content stamp as uncovered and an entry stamp never', () => {
    const report = reportOf(capture, anchorOver(0), contentStamp, anchorOver(0, SECOND))
    expect(report.anchors.map(({ index }) => index)).toEqual([1, 3])
    expect(report.uncoveredCount).toBe(1)
  })

  it('covers up to a merge by the stamp over it', () => {
    const report = reportOf(capture, merge, anchorOver(1), capture)
    expect(report.anchors.map(({ index, anchoredIndex }) => [index, anchoredIndex])).toEqual([
      [2, 1]
    ])
    expect(report.uncoveredCount).toBe(1)
    expect(times(report, 4)).toEqual([FIRST, FIRST, null, null])
  })

  it('reads a merge stamp and a later anchor together', () => {
    const report = reportOf(merge, anchorOver(0), capture, anchorOver(2, SECOND))
    expect(report.newestAnchoredIndex).toBe(2)
    expect(report.uncoveredCount).toBe(0)
    // The merge stamp is itself covered, through `prevHash`, by the anchor after it.
    expect(times(report, 4)).toEqual([FIRST, SECOND, SECOND, null])
  })

  it('takes the earliest token time, whatever the order of the anchors', () => {
    const report = reportOf(capture, anchorOver(0, SECOND), capture, anchorOver(2, FIRST))
    expect(times(report, 4)).toEqual([FIRST, FIRST, FIRST, null])
    expect(report.coverage.get(0)?.anchorIndex).toBe(3)
  })

  it.each([
    ['earlier', FIRST, SECOND, 1],
    ['later', SECOND, FIRST, 2]
  ])(
    'takes the earliest of two anchors over one entry when the %s time is written first',
    (_order, first, second, anchorIndex) => {
      const report = reportOf(capture, anchorOver(0, first), anchorOver(0, second))
      expect(report.anchors.map(({ stampedAt }) => stampedAt)).toEqual([first, second])
      expect(report.coverage.get(0)).toEqual({ anchorIndex, tsaName: TSA, stampedAt: FIRST })
    }
  )

  it('keeps the newest anchored entry when a later anchor names an older one', () => {
    const report = reportOf(capture, capture, anchorOver(1, SECOND), anchorOver(0, FIRST))
    expect(report.newestAnchoredIndex).toBe(1)
    expect(report.uncoveredCount).toBe(0)
    expect(times(report, 2)).toEqual([FIRST, SECOND])
  })
})

describe('chain anchors: the stamps that do not hold', () => {
  it('lists a stamp naming a hash the chain does not have before it', () => {
    const foreign: Step = () => stamp(FOREIGN, { tsaToken: token(FOREIGN, FIRST) })
    const report = reportOf(capture, foreign)
    expect(report.anchors).toEqual([])
    expect(report.unheld).toEqual([{ index: 1, entryHash: FOREIGN, reason: 'no-earlier-entry' }])
    expect(report.newestAnchoredIndex).toBeUndefined()
    expect(report.uncoveredCount).toBe(1)
    expect(report.coverage.size).toBe(0)
  })

  // A hash cannot name an entry not yet written, so this record is not one a chain can hold.
  it('does not take an entry after the stamp for the one it names', () => {
    const [first, second] = buildChain([capture, anchorOver(0)]).map((line) =>
      ManifestEntrySchema.parse(JSON.parse(line))
    )
    const report = chainAnchorsFromEntries([second, first])
    expect(report.anchors).toEqual([])
    expect(report.unheld).toMatchObject([{ reason: 'no-earlier-entry' }])
  })

  it.each([
    ['attests another hash', { tsaToken: token(FOREIGN, FIRST) }, 'token-mismatch'],
    ['does not parse', { tsaToken: 'AAAA' }, 'token-mismatch'],
    ['is absent', {}, 'no-token']
  ])('lists a stamp whose token %s', (_name, fields, reason) => {
    const report = reportOf(capture, (hashes) => stamp(hashes[0], fields))
    expect(report.anchors).toEqual([])
    expect(report.unheld).toEqual([
      { index: 1, entryHash: report.hashes[0], anchoredIndex: 0, reason }
    ])
    expect(report.uncoveredCount).toBe(1)
    expect(report.coverage.size).toBe(0)
  })

  it('returns nothing for a chain that does not verify', () => {
    const lines = buildChain([capture, anchorOver(0), switched(false)])
    const broken = verify([...lines, 'not json'])
    expect(broken.valid).toBe(false)
    const newer = verify(buildSignedChain([SCHEMA_2_CAPTURE_BODY, { type: 'from-the-future' }]))
    expect(newer.unsupported).toBeDefined()
    for (const result of [broken, newer]) {
      expect(result.anchoring).toEqual({
        anchors: [],
        unheld: [],
        uncoveredCount: 0,
        offSpans: [],
        coverage: new Map()
      })
    }
  })
})

describe('chain anchors: the spans written with timestamping off', () => {
  it('runs a span from the off record to the entry before the on record', () => {
    const report = reportOf(capture, switched(false), capture, capture, switched(true), capture)
    expect(report.offSpans).toEqual([{ recordIndex: 1, lastIndex: 3 }])
    // The record is an entry like any other, so it needs an anchor to cover it.
    expect(report.uncoveredCount).toBe(6)
  })

  it('runs a span nothing closes to the end of the chain', () => {
    const report = reportOf(capture, switched(false), capture)
    expect(report.offSpans).toEqual([{ recordIndex: 1, lastIndex: 2 }])
    expect(reportOf(capture, switched(false)).offSpans).toEqual([{ recordIndex: 1, lastIndex: 1 }])
  })

  it('says through the coverage whether an anchor fixes the off record', () => {
    const report = reportOf(capture, switched(false), capture, switched(true), anchorOver(3))
    expect(report.offSpans).toEqual([{ recordIndex: 1, lastIndex: 2 }])
    expect(report.coverage.get(1)?.stampedAt).toBe(FIRST)
  })

  it('reads the switch as on at first, and a repeated record as no change', () => {
    expect(reportOf(capture, switched(true), capture).offSpans).toEqual([])
    const repeated = reportOf(switched(false), capture, switched(false), capture)
    expect(repeated.offSpans).toEqual([{ recordIndex: 0, lastIndex: 3 }])
  })

  // The record speaks for the installation that wrote it, and the one that imported the Case
  // writes the entries from the import on.
  it('reads the switch as on again from an import', () => {
    const report = reportOf(capture, switched(false), capture, importEntry, capture)
    expect(report.offSpans).toEqual([{ recordIndex: 1, lastIndex: 2 }])
  })
})
