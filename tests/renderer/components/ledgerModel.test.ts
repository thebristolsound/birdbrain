import { describe, it, expect } from 'vitest'
import type { ManifestEntry } from '@shared/schemas'
import type { ManifestSnapshotEntry } from '@shared/manifestSnapshot'
import type { ExhibitCitationRule } from '@shared/exhibitCitation'
import {
  describeSigner,
  entryNames,
  eventName,
  formatSeq,
  rowsNaming,
  summarizeVerdict,
  targetExhibitId,
  toLedgerRows
} from '@renderer/components/data/ledgerModel'

const chain = { index: 0, prevHash: '', schemaVersion: 3, entryHash: 'e'.repeat(64) }
const who = { operatorId: 'op', operatorName: 'Op', toolVersion: '1.0.0' }

// A Case nobody shared: no roster, so every citation is bare.
const UNSHARED: ExhibitCitationRule = { prefixed: false, localMemberCode: null }

function line(entry: ManifestEntry): ManifestSnapshotEntry {
  return { index: entry.index, parsed: true, entry }
}

const CAPTURE: ManifestEntry = {
  ...chain,
  ...who,
  type: 'capture',
  captureId: 'cap-a',
  caseId: 'case1',
  url: 'https://example.com/page',
  timestamp: '2026-09-01T10:00:00.000Z',
  contentHash: 'a'.repeat(64),
  sizeBytes: 10,
  schemaVersion: 2
}
const TIMESTAMP: ManifestEntry = {
  ...chain,
  ...who,
  type: 'timestamp',
  index: 1,
  caseId: 'case1',
  captureContentHash: 'a'.repeat(64),
  timestamp: '2026-09-01T10:05:00.000Z',
  tsaToken: 'dG9rZW4=',
  schemaVersion: 2
}
const EXHIBIT: ManifestEntry = {
  ...chain,
  ...who,
  type: 'exhibit',
  index: 2,
  exhibitId: 'att-1',
  caseId: 'case1',
  kind: 'attachment',
  origin: 'manual-upload',
  name: 'bundle.zip',
  exhibitNumber: 2,
  path: 'case1/attachments/att-1.zip',
  contentHash: 'b'.repeat(64),
  sizeBytes: 4,
  timestamp: '2026-09-02T10:00:00.000Z'
}
const DERIVATION: ManifestEntry = {
  ...chain,
  ...who,
  type: 'derivation',
  index: 3,
  caseId: 'case1',
  parentExhibitId: 'cap-a',
  parentContentHash: 'a'.repeat(64),
  derivation: 'thumbnail',
  derivationToolVersion: '1.0.0',
  outputHash: 'c'.repeat(64),
  outputPath: 'case1/cap-a_thumb.jpg',
  timestamp: '2026-09-02T11:00:00.000Z'
}
const RENUMBER: ManifestEntry = {
  ...chain,
  ...who,
  type: 'renumber',
  index: 4,
  caseId: 'case1',
  assignments: [{ exhibitId: 'cap-a', exhibitNumber: 1, manifestIndex: 0 }],
  timestamp: '2026-09-02T12:00:00.000Z'
}
const DELETION: ManifestEntry = {
  ...chain,
  ...who,
  type: 'deletion',
  index: 6,
  captureId: 'cap-gone',
  caseId: 'case1',
  timestamp: '2026-09-03T10:00:00.000Z',
  contentHash: 'd'.repeat(64),
  reason: 'pipeline-test',
  schemaVersion: 2
}
const EXPORT: ManifestEntry = {
  ...chain,
  ...who,
  type: 'export',
  index: 7,
  caseId: 'case1',
  timestamp: '2026-09-03T11:00:00.000Z',
  packageHash: '1'.repeat(64),
  verificationResult: {
    overallValid: true,
    captureCount: 2,
    verifiedCount: 2,
    tamperedCount: 0,
    missingCount: 0
  },
  scope: 'selection',
  captureIds: ['cap-a', 'cap-b'],
  exportClass: 'working-copy',
  schemaVersion: 2
}
const ARCHIVE_EXPORT: ManifestEntry = {
  ...chain,
  ...who,
  type: 'archive-export',
  index: 8,
  caseId: 'case1',
  timestamp: '2026-09-03T12:00:00.000Z',
  packageHash: '2'.repeat(64),
  schemaVersion: 2
}
const IMPORT: ManifestEntry = {
  ...chain,
  ...who,
  type: 'import',
  index: 9,
  caseId: 'case1',
  sourceCaseId: 'case-src',
  sourceInstallationId: 'inst-src',
  sourcePublicKeyPem: '-----BEGIN PUBLIC KEY-----',
  packageHash: '3'.repeat(64),
  idMapSha256: '4'.repeat(64),
  verificationResult: {
    overallValid: true,
    chainValid: true,
    artifactCount: 1,
    artifactFailureCount: 0,
    captureCount: 1,
    captureHashFailureCount: 0
  },
  timestamp: '2026-09-03T13:00:00.000Z',
  schemaVersion: 2
}
const UNREADABLE: ManifestSnapshotEntry = {
  index: 5,
  parsed: false,
  reason: 'Entry does not match the manifest schema'
}

describe('toLedgerRows', () => {
  it('renders every entry in sequence with a target in the operator’s terms', () => {
    const rows = toLedgerRows(
      [
        line(CAPTURE),
        line(TIMESTAMP),
        line(EXHIBIT),
        line(DERIVATION),
        line(RENUMBER),
        UNREADABLE,
        line(DELETION),
        line(EXPORT),
        line(ARCHIVE_EXPORT),
        line(IMPORT)
      ],
      UNSHARED
    )
    expect(rows.map((r) => [r.index, r.type, r.target])).toEqual([
      [0, 'capture', 'https://example.com/page'],
      [1, 'timestamp', 'Hash aaaaaaaaaaaa'],
      [2, 'exhibit', 'Exhibit 2 · bundle.zip'],
      [3, 'derivation', 'Thumbnail from https://example.com/page (entry 0)'],
      [4, 'renumber', '1 Exhibit'],
      [5, 'unreadable', 'Entry does not match the manifest schema'],
      [6, 'deletion', 'cap-gone · pipeline-test'],
      [7, 'export', 'Package 111111111111 · 2 selected · Working Copy'],
      [8, 'archive-export', 'Archive 222222222222'],
      [9, 'import', 'From Case case-src']
    ])
    // The wording that flips per field: an unstamped timestamp, a case-scoped
    // evidence export.
    expect(toLedgerRows([line({ ...TIMESTAMP, tsaToken: undefined })], UNSHARED)[0].target).toBe(
      'Hash aaaaaaaaaaaa · no timestamp token'
    )
    expect(
      toLedgerRows(
        [line({ ...EXPORT, scope: undefined, captureIds: undefined, exportClass: undefined })],
        UNSHARED
      )[0].target
    ).toBe('Package 111111111111')
    expect(rows[0].schemaVersion).toBe(2)
    expect(rows[2].schemaVersion).toBe(3)
    expect(rows[5].parsed).toBe(false)
  })

  it('says which way a timestamping entry records the switch, and names no Exhibit by it', () => {
    const switched = (enabled: boolean): ManifestEntry => ({
      ...chain,
      ...who,
      type: 'timestamping',
      caseId: 'case1',
      enabled,
      timestamp: '2026-12-01T10:00:00.000Z',
      schemaVersion: 8
    })
    expect(
      toLedgerRows([line(switched(false)), line(switched(true))], UNSHARED).map((r) => [
        r.type,
        r.target
      ])
    ).toEqual([
      ['timestamping', 'Switched off'],
      ['timestamping', 'Switched on']
    ])
    expect(entryNames(switched(false), { id: 'case1', contentHash: 'a'.repeat(64) })).toBe(false)
    expect(targetExhibitId(line(switched(false)), [])).toBeNull()
  })

  it('cites an exhibit entry by its Member Code when the entry carries one (#1510)', () => {
    const shared: ManifestEntry = { ...EXHIBIT, schemaVersion: 4, memberCode: 'NK' }
    const rule = { prefixed: true, localMemberCode: 'NK' }
    expect(toLedgerRows([line(shared)], rule)[0].target).toBe('Exhibit NK-2 · bundle.zip')
  })

  // An entry written before the Case was shared records no Member Code. It is
  // the chain writer's, so it cites with the local member's code, as the
  // inventory and the report cite the same Exhibit, and not as a bare `2` that
  // another member's `2` would share.
  it('cites a pre-sharing exhibit entry through the roster, as every other surface does', () => {
    const target = (rule: ExhibitCitationRule) => toLedgerRows([line(EXHIBIT)], rule)[0].target
    expect(target({ prefixed: true, localMemberCode: 'NK' })).toBe('Exhibit NK-2 · bundle.zip')
    expect(target({ prefixed: false, localMemberCode: 'NK' })).toBe('Exhibit 2 · bundle.zip')
    expect(target(UNSHARED)).toBe('Exhibit 2 · bundle.zip')
  })
})

describe('the words of an entry', () => {
  it('names an Exhibit an entry gives only the id of, when the Case still holds it', () => {
    const nameOf = (id: string) => (id === 'cap-a' ? 'Example page' : undefined)
    const targets = toLedgerRows([line(DERIVATION), line(DELETION)], UNSHARED, nameOf)
    expect(targets.map((row) => row.target)).toEqual([
      'Thumbnail from Example page',
      'cap-gone · pipeline-test'
    ])
  })

  it('tells which of two Captures of one address was deleted, from the entry that added it', () => {
    const second: ManifestEntry = { ...CAPTURE, index: 1, captureId: 'cap-gone' }
    const entries = [line(CAPTURE), line(second), line(DELETION)]
    const nameOf = (id: string) => (id === 'cap-a' ? 'Example page' : undefined)
    const gone = 'https://example.com/page (entry 1) · pipeline-test'
    expect(toLedgerRows(entries, UNSHARED, nameOf)[2].target).toBe(gone)
    // A file's own tab lists some of the entries and names from all of them.
    const thumb = { id: 'thumb-a', contentHash: (DERIVATION as { outputHash: string }).outputHash }
    expect(rowsNaming([line(CAPTURE), line(DERIVATION)], thumb, UNSHARED)[0].target).toBe(
      'Thumbnail from https://example.com/page (entry 0)'
    )
  })

  it('names an event in words, and never guesses one for an entry it cannot read', () => {
    expect(eventName('capture')).toBe('Capture added')
    expect(eventName('merge')).toBe('Synced')
    expect(eventName('hologram')).toBe('Unreadable entry')
    expect(eventName('unreadable')).toBe('Unreadable entry')
  })
})

describe('toLedgerRows — schema 4 (#1509)', () => {
  const shared = { ...chain, ...who, caseId: 'case1', schemaVersion: 4 }
  const MEMBER_ADD: ManifestEntry = {
    ...shared,
    type: 'member-add',
    index: 10,
    memberInstallationId: 'inst-b',
    memberPublicKeyPem: '-----BEGIN PUBLIC KEY-----\nB\n-----END PUBLIC KEY-----\n',
    memberCode: 'RM',
    memberOperatorName: 'Robin Member',
    nodeId: 'node-b',
    role: 'member',
    timestamp: '2026-09-19T12:00:00.000Z'
  }
  const MEMBER_REVOKE: ManifestEntry = {
    ...shared,
    type: 'member-revoke',
    index: 11,
    memberInstallationId: 'inst-b',
    timestamp: '2026-09-19T12:01:00.000Z'
  }
  const MERGE: ManifestEntry = {
    ...shared,
    type: 'merge',
    index: 12,
    heads: [{ installationId: 'inst-b', index: 4, entryHash: 'f'.repeat(64), entriesReceived: 2 }],
    timestamp: '2026-09-19T12:02:00.000Z'
  }
  const EXCLUDE: ManifestEntry = {
    ...shared,
    type: 'exclude',
    index: 13,
    exhibitId: 'att-1',
    authorInstallationId: 'inst-b',
    reason: 'duplicate',
    timestamp: '2026-09-19T12:03:00.000Z'
  }

  it('renders the Shared Case entries in the operator’s terms', () => {
    const rows = toLedgerRows(
      [line(MEMBER_ADD), line(MEMBER_REVOKE), line(MERGE), line(EXCLUDE)],
      UNSHARED
    )
    expect(rows.map((r) => [r.type, r.target])).toEqual([
      ['member-add', 'member RM · Robin Member'],
      ['member-revoke', 'Member inst-b'],
      ['merge', '1 member Manifest'],
      ['exclude', 'att-1 · duplicate']
    ])
    expect(toLedgerRows([line({ ...EXCLUDE, reason: undefined })], UNSHARED)[0].target).toBe(
      'att-1'
    )
    expect(
      toLedgerRows([line({ ...MERGE, heads: [...MERGE.heads, ...MERGE.heads] })], UNSHARED)[0]
        .target
    ).toBe('2 member Manifests')
  })

  // A receipt stamp (#1515): a `timestamp` with `subject: 'entry'` over a
  // `merge` entry's Entry Hash. It is labelled as a receipt, and an Entry Hash
  // names no Exhibit, so a row whose Content Hash happens to equal it is not
  // its target. The content row keeps its label and target.
  it('labels a receipt stamp as one for an entry, with no Exhibit target', () => {
    const RECEIPT: ManifestEntry = { ...TIMESTAMP, index: 8, subject: 'entry', schemaVersion: 4 }
    const rows = [{ id: 'cap-a', contentHash: 'a'.repeat(64), entity: 'capture' }]
    expect(toLedgerRows([line(TIMESTAMP), line(RECEIPT)], UNSHARED).map((r) => r.target)).toEqual([
      'Hash aaaaaaaaaaaa',
      'Entry with hash aaaaaaaaaaaa'
    ])
    expect(toLedgerRows([line({ ...RECEIPT, tsaToken: undefined })], UNSHARED)[0].target).toBe(
      'Entry with hash aaaaaaaaaaaa · no timestamp token'
    )
    expect(targetExhibitId(line(TIMESTAMP), rows)).toBe('cap-a')
    expect(targetExhibitId(line(RECEIPT), rows)).toBeNull()
    expect(entryNames(TIMESTAMP, rows[0])).toBe(true)
    expect(entryNames(RECEIPT, rows[0])).toBe(false)
  })

  it('names an Exhibit by id on an exclude, and nothing on the membership entries', () => {
    const att = { id: 'att-1', contentHash: 'b'.repeat(64) }
    expect(entryNames(EXCLUDE, att)).toBe(true)
    expect(entryNames(EXCLUDE, { id: 'other', contentHash: 'b'.repeat(64) })).toBe(false)
    expect(entryNames(MEMBER_ADD, att)).toBe(false)
    expect(entryNames(MERGE, att)).toBe(false)
    expect(targetExhibitId(line(EXCLUDE), [])).toBe('att-1')
    expect(targetExhibitId(line(MEMBER_REVOKE), [])).toBeNull()
  })
})

describe('entryNames', () => {
  const capA = { id: 'cap-a', contentHash: 'a'.repeat(64) }

  it('matches by id, by hash on a timestamp, and by assignment on a renumber', () => {
    expect(entryNames(CAPTURE, capA)).toBe(true)
    expect(entryNames(TIMESTAMP, capA)).toBe(true)
    expect(entryNames(DERIVATION, capA)).toBe(true)
    expect(entryNames(RENUMBER, capA)).toBe(true)
    expect(entryNames(EXHIBIT, capA)).toBe(false)
    expect(entryNames(EXHIBIT, { id: 'att-1', contentHash: 'b'.repeat(64) })).toBe(true)
    // A Derived File is named by its own output hash on the derivation entry.
    expect(entryNames(DERIVATION, { id: 'thumb-a', contentHash: 'c'.repeat(64) })).toBe(true)
  })

  it('rowsNaming keeps only the naming entries, unreadable lines excluded', () => {
    const rows = rowsNaming(
      [line(CAPTURE), line(TIMESTAMP), line(EXHIBIT), line(DERIVATION), line(RENUMBER), UNREADABLE],
      capA,
      UNSHARED
    )
    expect(rows.map((r) => r.index)).toEqual([0, 1, 3, 4])
  })
})

describe('summarizeVerdict', () => {
  it('says the check passed and over how many entries, and never without a head', () => {
    expect(summarizeVerdict({ valid: true }, { index: 4, entryHash: 'x' })).toMatchObject({
      tone: 'intact',
      text: 'Manifest check passed, 5 entries'
    })
    const one = summarizeVerdict({ valid: true }, { index: 0, entryHash: 'x' })
    expect(one.text).toBe('Manifest check passed, 1 entry')
    // What a passed check does not show.
    expect(one.detail).toContain('does not detect entries removed from the end')
    expect(one.detail).toContain("changes made with this installation's signing key")
    expect(summarizeVerdict({ valid: true }, null)).toEqual({
      tone: 'empty',
      text: 'No entries'
    })
  })

  it('reports a failed check at its entry with the reason', () => {
    expect(
      summarizeVerdict({ valid: false, brokenAt: 2, reason: 'Invalid signature' }, null)
    ).toEqual({ tone: 'broken', text: 'Manifest check failed at entry 2: Invalid signature' })
  })

  it('reports verifier too old as its own outcome, never as broken (X25)', () => {
    const verdict = summarizeVerdict(
      {
        valid: false,
        unsupported: {
          index: 3,
          entryType: 'hologram',
          schemaVersionSeen: 4,
          supportedSchemaVersion: 3
        }
      },
      { index: 3, entryHash: 'x' }
    )
    expect(verdict.tone).toBe('unsupported')
    expect(verdict.text).toBe(
      'Cannot check the Manifest. Entry 3 was written by a newer version of Birdbrain.'
    )
    expect(verdict.detail).toBe(
      'Entry type hologram, schema version 4. This version reads up to 3.'
    )
    expect(verdict.text).not.toMatch(/broken|failed|tamper/i)
  })
})

describe('formatSeq', () => {
  it('pads to four digits and leaves a longer number whole', () => {
    expect(formatSeq(0)).toBe('0000')
    expect(formatSeq(24)).toBe('0024')
    expect(formatSeq(12345)).toBe('12345')
  })
})

describe('describeSigner', () => {
  it('names the range, the fingerprint and whose key it was', () => {
    expect(
      describeSigner({ fromIndex: 0, toIndex: 3, fingerprint: 'f'.repeat(64), source: 'embedded' })
    ).toBe('Entries 0 to 3: signed with a key from an imported Case, ffffffffffff')
    expect(describeSigner({ fromIndex: 4, toIndex: 5, fingerprint: null, source: 'local' })).toBe(
      "Entries 4 to 5: signed with this installation's key, which cannot be read"
    )
  })

  it('names no key for entries nobody signed', () => {
    expect(
      describeSigner({ fromIndex: 0, toIndex: 2, fingerprint: null, source: 'unsigned' })
    ).toBe('Entries 0 to 2: not signed')
  })
})
