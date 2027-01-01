import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createHash, createSign, generateKeyPairSync } from 'crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import {
  appendManifestEntry,
  initManifest,
  readEntries,
  verifyManifestChain,
  MIN_READER_SCHEMA_VERSION
} from '@main/services/manifest'
import { getPublicKeyPem, signEntryHash } from '@main/services/signingKey'
import { canonicalStringify, verifyManifestChainText } from '@shared/verify'
import { verifyEvidencePackage } from '@shared/verify/evidencePackage'
import { packageHash } from '@shared/verify/packageHash'
import { ManifestEntrySchema, MANIFEST_ENTRY_TYPES } from '@shared/schemas'
import { MANIFEST_FILENAME, MANIFEST_SCHEMA_VERSION } from '@shared/constants'
import { buildSyntheticToken } from '../../helpers/timestampFixtures'
import { importedChainWithUnknownKey, importedNewerChain } from '../../helpers/futureManifestEntry'

// Known-answer tests for manifest schema 3 (ADR-0023, rulings X17/X18/X24/X25).
//
// Six answers are frozen here, and each one is a claim a recipient relies on:
//   1. schema-2 entries canonicalize and hash to the SAME bytes after the bump,
//      so every package already in the world still verifies (the digests below
//      were computed before this change and must never be regenerated);
//   2. the three new entry types parse and a chain containing each verifies;
//   3. an entry this build cannot read reports "verifier too old" and NEVER a
//      tamper verdict — the false accusation X25 exists to prevent;
//   4. `deletion` and `timestamp` bind any Exhibit, not only a Capture;
//   5. that verdict is not for sale: an entry claiming a newer schema is still
//      reported as tampering unless it links, hashes and verifies as a genuine
//      newer writer's entry does;
//   6. an Exhibit and a Derived File the chain anchors are bound to the bytes a
//      package encloses, and an altered one FAILs named by its Exhibit Number
//      (#1156) — never passed over in silence.
//
// If a frozen digest fails, the canonical body of that entry type changed and
// every chain already written with it is now unverifiable — that is the finding,
// not the test.

const CASE_ID = '0196f7a2-aaaa-bbbb-cccc-000000000002'
const CAPTURE_ID = '0196f7a2-aaaa-bbbb-cccc-000000000001'
const OPERATOR = {
  operatorId: 'op-1',
  operatorName: 'Casey Operator',
  toolVersion: '0.4.0'
}

// A schema-2 capture body exactly as appendManifestEntry wrote it before this
// change: index 0, no prevHash, signature and entryHash excluded from the body.
const CAPTURE_BODY = {
  type: 'capture',
  captureId: CAPTURE_ID,
  caseId: CASE_ID,
  url: 'https://example.com/page',
  timestamp: '2026-06-01T12:00:00.000Z',
  contentHash: 'a'.repeat(64),
  screenshotHash: 'b'.repeat(64),
  textHash: 'c'.repeat(64),
  sizeBytes: 123456,
  ...OPERATOR,
  index: 0,
  prevHash: '',
  schemaVersion: 2
}

// The same body once R7 transaction provenance (#797) is on it: the status the
// origin sent and the URL the bytes were actually served from. Every other
// field is identical to CAPTURE_BODY above, so the pair pins exactly what the
// two new fields cost — nothing when absent, a different hash when present.
const CAPTURE_BODY_R7 = {
  ...CAPTURE_BODY,
  httpStatus: 404,
  finalUrl: 'https://example.com/redirected'
}

// The same body once X46 puts the Capture's Exhibit Number on it (#1270). The
// field is schema 3, so the entry is stamped 3; every other field is
// CAPTURE_BODY's, so the pair pins what the number costs.
const CAPTURE_BODY_X46 = {
  ...CAPTURE_BODY,
  exhibitNumber: 1,
  schemaVersion: 3
}

const EXHIBIT_ID = '0196f7a2-aaaa-bbbb-cccc-000000000010'
const EXHIBIT_CONTENT_HASH = 'd'.repeat(64)

const EXHIBIT_BODY = {
  type: 'exhibit',
  exhibitId: EXHIBIT_ID,
  caseId: CASE_ID,
  kind: 'document',
  origin: 'manual-upload',
  name: 'witness-statement.pdf',
  exhibitNumber: 7,
  path: `documents/${EXHIBIT_ID}.pdf`,
  contentHash: EXHIBIT_CONTENT_HASH,
  sizeBytes: 2048,
  timestamp: '2026-06-01T12:05:00.000Z',
  ...OPERATOR,
  index: 0,
  prevHash: '',
  schemaVersion: 3
}

const DERIVATION_BODY = {
  type: 'derivation',
  caseId: CASE_ID,
  parentExhibitId: EXHIBIT_ID,
  parentContentHash: EXHIBIT_CONTENT_HASH,
  derivation: 'pdf-metadata',
  derivationToolVersion: '0.4.0',
  outputHash: 'e'.repeat(64),
  outputPath: `documents/${EXHIBIT_ID}_pdf-metadata.json`,
  timestamp: '2026-06-01T12:06:00.000Z',
  ...OPERATOR,
  index: 0,
  prevHash: '',
  schemaVersion: 3
}

// A thumbnail's `derivation` entry as #1319 writes it, recording what
// determined its bytes beside the app version. The values are what this build
// reports for a 1280x260 screenshot: scaled to 160x33, then 87 rows replicated
// to fill the 120-row box.
const DERIVATION_BODY_1319 = {
  ...DERIVATION_BODY,
  parentExhibitId: CAPTURE_ID,
  parentContentHash: 'a'.repeat(64),
  derivation: 'thumbnail',
  outputPath: `${CASE_ID}/${CAPTURE_ID}_thumb.jpg`,
  derivationParameters: {
    scaledWidth: 160,
    scaledHeight: 33,
    outputWidth: 160,
    outputHeight: 120,
    paddedRows: 87,
    padMethod: 'copy',
    jpegQuality: 75,
    sharpVersion: '0.35.4',
    libvipsVersion: '8.18.6'
  }
}

const RENUMBER_BODY = {
  type: 'renumber',
  caseId: CASE_ID,
  assignments: [
    { exhibitId: '0196f7a2-aaaa-bbbb-cccc-000000000001', exhibitNumber: 1, manifestIndex: 0 },
    // No manifestIndex: a pre-v11 Capture with no Manifest Entry, numbered
    // after every anchored one (X41). The number is a citation aid there and
    // never an anchoring claim.
    { exhibitId: '0196f7a2-aaaa-bbbb-cccc-000000000009', exhibitNumber: 2 }
  ],
  timestamp: '2026-06-01T12:07:00.000Z',
  ...OPERATOR,
  index: 0,
  prevHash: '',
  schemaVersion: 3
}

// Frozen answers: sha256 over the canonical JSON of each body above. Schema 3
// touches neither the canonical-JSON recipe nor the capture entry's fields, so
// the schema-2 digest is the one the pre-bump tree produced for the same body —
// the backward-verification claim, pinned again on real frozen package bytes by
// preScopeFixture.test.ts. Never regenerate these: a digest that has to move
// means the canonical body of that entry type changed, and every chain already
// written with it stops verifying.
const FROZEN_ENTRY_HASHES = {
  capture: 'c993dd9744c9f98bc096939e5d37c7f5b0490b47098dd961a01def5cc2a68ebf',
  exhibit: 'a3088330cefd3f04fe332992d9597cacebf6760c68f528a10b944465fc085431',
  derivation: 'ce3e175420475fcc8e8b4086d51df1f9e5282716affade0d2ec1268ac04b5221',
  renumber: 'eb23edc7c967c8f6e3114df29f49bc0d989c5cfcc2aa1734f6f1c72ade0b0485',
  // Frozen at R7 (#797), the first build that could write this body. It is a
  // new answer, not a moved one: the `capture` digest above is for the same
  // fields WITHOUT the two new ones and is unchanged, which is the claim that
  // every chain written before R7 still verifies.
  captureR7: 'f2e8b2c8d315fa63a0609e7bb321c3146cf786812a1c6478e9c158623c18aa32',
  // Frozen at X46 (#1270), the first build that could write this body. A new
  // answer, not a moved one: `capture` above is unchanged, which is the claim
  // that every capture entry written before X46 still verifies.
  captureX46: '22a772cd5d9b7666406f35a39dace96f9080ad8ddd54a0d13078de0e6625d17c',
  // Frozen at #1319, the first build that could write this body, and
  // reproduced outside this codebase by `jq -cS` and by Python's sorted-key
  // JSON. A new answer, not a moved one: `derivation` above is unchanged, which
  // is the claim that every derivation entry written before #1319 still
  // verifies.
  derivation1319: '179df309dfe28f61faa41b61f95d07b80524735bfaab310610f5528801030d28'
}

function entryHashOf(body: Record<string, unknown>): string {
  return createHash('sha256').update(canonicalStringify(body)).digest('hex')
}

// Builds a signed JSONL chain from bodies, filling index/prevHash the way
// appendManifestEntry does. Each body keeps its own schemaVersion so a chain can
// mix v2 and v3 entries, which is the normal state of a Case that predates the
// Exhibit model.
function buildChain(bodies: Record<string, unknown>[]): string {
  let prevHash = ''
  return (
    bodies
      .map((body, index) => {
        const full = { ...body, index, prevHash }
        const entryHash = entryHashOf(full)
        prevHash = entryHash
        return JSON.stringify({ ...full, entryHash, signature: signEntryHash(entryHash) })
      })
      .join('\n') + '\n'
  )
}

// Writes the chain and the export entry sealing it the way generateReport
// does: the entry is appended past the shipped head and ships as
// export-entry.json, not in manifest.jsonl. An evidence.json stating schema 2
// with no entry beside it reads as a stripped package (#853). Returns the
// shipped head.
function sealPackage(
  pkgDir: string,
  bodies: Record<string, unknown>[]
): { index: number; entryHash: string } {
  const exportBody = {
    type: 'export',
    caseId: CASE_ID,
    timestamp: '2026-06-01T12:30:00.000Z',
    ...OPERATOR,
    packageHash: packageHash([]),
    verificationResult: {
      overallValid: true,
      captureCount: 1,
      verifiedCount: 1,
      tamperedCount: 0,
      missingCount: 0
    },
    schemaVersion: 2
  }
  const lines = buildChain([...bodies, exportBody])
    .trim()
    .split('\n')
  const exportLine = lines.pop()!
  writeFileSync(join(pkgDir, 'manifest.jsonl'), lines.join('\n') + '\n', 'utf-8')
  writeFileSync(join(pkgDir, 'export-entry.json'), exportLine, 'utf-8')
  return JSON.parse(lines[lines.length - 1]) as { index: number; entryHash: string }
}

function verify(jsonl: string) {
  return verifyManifestChainText(jsonl, { publicKeyPem: getPublicKeyPem() })
}

describe('manifest schema 3 — frozen entry hashes', () => {
  it('leaves the canonical body and hash of a schema-2 capture entry unchanged', () => {
    // Backward verification: the bump must not touch the bytes a v2 chain was
    // hashed over, or every package already delivered fails.
    expect(entryHashOf(CAPTURE_BODY)).toBe(FROZEN_ENTRY_HASHES.capture)
    const parsed = ManifestEntrySchema.safeParse({ ...CAPTURE_BODY, entryHash: 'f'.repeat(64) })
    expect(parsed.success).toBe(true)
  })

  it('pins the canonical hash of a capture entry carrying R7 provenance (#797)', () => {
    // The pre-R7 answer is untouched (asserted above), and this is the answer
    // for the same capture once the status and final URL are on it. The two
    // differ, which is what makes the provenance attested rather than
    // decorative: strip either field and the recomputed hash no longer matches
    // what the entry carries.
    expect(entryHashOf(CAPTURE_BODY_R7)).toBe(FROZEN_ENTRY_HASHES.captureR7)
    expect(entryHashOf(CAPTURE_BODY_R7)).not.toBe(FROZEN_ENTRY_HASHES.capture)
  })

  it('verifies a chain mixing pre-R7 and R7 capture entries (#797)', () => {
    // The normal state of a case that predates R7: old entries carry no
    // provenance fields, new ones do, and one verifier reads both.
    const result = verify(buildChain([CAPTURE_BODY, CAPTURE_BODY_R7]))
    expect(result.valid).toBe(true)
    expect(result.unsupported).toBeUndefined()
  })

  it('pins the canonical hash of a capture entry carrying its Exhibit Number (X46)', () => {
    expect(entryHashOf(CAPTURE_BODY_X46)).toBe(FROZEN_ENTRY_HASHES.captureX46)
    expect(entryHashOf(CAPTURE_BODY_X46)).not.toBe(FROZEN_ENTRY_HASHES.capture)
  })

  it('verifies a chain mixing capture entries written before and after X46', () => {
    // A Case begun before X46 keeps its unnumbered capture entries and gains
    // numbered ones; schema 3 was amended in place, so one verifier reads both.
    const result = verify(buildChain([CAPTURE_BODY, CAPTURE_BODY_X46]))
    expect(result.valid).toBe(true)
    expect(result.unsupported).toBeUndefined()
  })

  it('pins the canonical hash of each new entry type', () => {
    expect(entryHashOf(EXHIBIT_BODY)).toBe(FROZEN_ENTRY_HASHES.exhibit)
    expect(entryHashOf(DERIVATION_BODY)).toBe(FROZEN_ENTRY_HASHES.derivation)
    expect(entryHashOf(RENUMBER_BODY)).toBe(FROZEN_ENTRY_HASHES.renumber)
  })

  it('pins the canonical hash of a derivation entry carrying its parameters (#1319)', () => {
    expect(entryHashOf(DERIVATION_BODY_1319)).toBe(FROZEN_ENTRY_HASHES.derivation1319)
  })

  it('verifies a chain mixing derivation entries written before and after #1319', () => {
    // Schema 3 was amended in place, so one verifier reads both forms.
    const result = verify(buildChain([CAPTURE_BODY, DERIVATION_BODY, DERIVATION_BODY_1319]))
    expect(result.valid).toBe(true)
    expect(result.unsupported).toBeUndefined()
  })
})

describe('manifest schema 3 — the schema', () => {
  it('reads up to schema version 9', () => {
    // Bumped from 3 by the Shared Case entry types (#1509), to 5 by the Egress
    // fields (#1694), to 6 by the capture engine's fields (#1904), to 7 by the
    // launched browser and Persona fields (#1830) and to 8 by the browser
    // connection; the schema-3 answers below are unchanged by each.
    expect(MANIFEST_SCHEMA_VERSION).toBe(9)
  })

  it('knows exactly the fourteen entry types', () => {
    // Frozen list: adding a type without deciding how a stale verifier meets it
    // fails here, which is the whole point of the too-old screen below.
    expect([...MANIFEST_ENTRY_TYPES].sort()).toEqual([
      'archive-export',
      'capture',
      'deletion',
      'derivation',
      'exclude',
      'exhibit',
      'export',
      'import',
      'member-add',
      'member-revoke',
      'merge',
      'renumber',
      'timestamp',
      'timestamping'
    ])
  })

  it('parses each new entry type', () => {
    for (const body of [EXHIBIT_BODY, DERIVATION_BODY, RENUMBER_BODY]) {
      const parsed = ManifestEntrySchema.safeParse({ ...body, entryHash: 'f'.repeat(64) })
      expect(parsed.success).toBe(true)
    }
  })

  it('parses a capture entry carrying R7 provenance, and refuses a non-status (#797)', () => {
    expect(
      ManifestEntrySchema.safeParse({ ...CAPTURE_BODY_R7, entryHash: 'f'.repeat(64) }).success
    ).toBe(true)
    // 0 is the value a missing status field coerces to on the wire and 700 is
    // not a status code. Neither is a claim the chain will carry: the writer
    // omits them, and an entry that states one is malformed rather than read
    // as "the origin answered 0".
    for (const httpStatus of [0, 700, 200.5]) {
      expect(
        ManifestEntrySchema.safeParse({
          ...CAPTURE_BODY_R7,
          httpStatus,
          entryHash: 'f'.repeat(64)
        }).success
      ).toBe(false)
    }
    // Same rule for the other half of R7: '' is not a URL, so it is not the
    // entry's statement that a redirect happened. Before R7 the strict schema
    // refused it as an unknown key; widening the shape must not start reading
    // it as a valid redirect claim.
    expect(
      ManifestEntrySchema.safeParse({
        ...CAPTURE_BODY_R7,
        finalUrl: '',
        entryHash: 'f'.repeat(64)
      }).success
    ).toBe(false)
  })

  it('parses a capture entry carrying an Exhibit Number only when stamped 3 (X46)', () => {
    const parses = (body: Record<string, unknown>): boolean =>
      ManifestEntrySchema.safeParse({ ...body, entryHash: 'f'.repeat(64) }).success
    expect(parses(CAPTURE_BODY_X46)).toBe(true)
    // Stamped 2, a schema-2 verifier would read the field as a malformed shape
    // and report a broken chain, so this build refuses the combination too.
    expect(parses({ ...CAPTURE_BODY_X46, schemaVersion: 2 })).toBe(false)
    for (const exhibitNumber of [0, -1, 1.5, '1']) {
      expect(parses({ ...CAPTURE_BODY_X46, exhibitNumber })).toBe(false)
    }
  })

  it('parses derivation parameters only as a flat map of ASCII names (#1319)', () => {
    const parses = (derivationParameters: unknown): boolean =>
      ManifestEntrySchema.safeParse({
        ...DERIVATION_BODY_1319,
        derivationParameters,
        entryHash: 'f'.repeat(64)
      }).success
    expect(parses(DERIVATION_BODY_1319.derivationParameters)).toBe(true)
    // A parameter this build has not heard of is from a newer writer, not a
    // malformed shape (X25), so the keys are open.
    expect(parses({ resizeKernel: 'lanczos3' })).toBe(true)
    // canonicalStringify's hash assumes ASCII keys and integer numbers.
    for (const bad of [
      { 'pad-method': 'copy' },
      { pädded: 1 },
      { jpegQuality: 75.5 },
      { flipped: true },
      { geometry: { width: 160 } },
      ['copy'],
      'copy'
    ]) {
      expect(parses(bad)).toBe(false)
    }
  })

  it('rejects a v3 entry type that claims a schema version below 3', () => {
    const parsed = ManifestEntrySchema.safeParse({
      ...EXHIBIT_BODY,
      schemaVersion: 2,
      entryHash: 'f'.repeat(64)
    })
    expect(parsed.success).toBe(false)
  })

  it('accepts an exhibit kind and origin this build has never heard of', () => {
    // The verifier's vocabulary must not decide whether a chain verifies: a
    // future kind is a newer writer, not a forgery (X25's ground, X24's shape).
    const parsed = ManifestEntrySchema.safeParse({
      ...EXHIBIT_BODY,
      kind: 'audio',
      origin: 'sftp-collection',
      entryHash: 'f'.repeat(64)
    })
    expect(parsed.success).toBe(true)
  })
})

describe('manifest schema 3 — writing stays readable by a schema-2 verifier', () => {
  let caseDir: string

  beforeEach(() => {
    caseDir = mkdtempSync(join(tmpdir(), 'birdbrain-schema3-write-'))
    initManifest(caseDir)
  })

  afterEach(() => {
    rmSync(caseDir, { recursive: true, force: true })
  })

  it('stamps every entry type at the minimum reader version', () => {
    // X25's sequencing. The v1/v2 types must never demand a v3 reader: a
    // verifier already in a recipient's hands understands their shape
    // perfectly, and stamping the read ceiling on them would make every capture
    // written after a version bump unreadable to it.
    //
    // The v3 types (#1147, #1148) are the exception the constant exists to
    // express. None of `exhibit`, `derivation` or `renumber` has a v1 or v2
    // form, so no reader below 3 can make sense of one and stamping lower
    // would invite it to try. They stamp 3 only because `803v` shipped the
    // reader that reports a too-new entry as "verifier too old" instead of as
    // a broken chain.
    const v3Types = new Set(['exhibit', 'derivation', 'renumber'])
    // The Shared Case types are schema 4: `merge` from the sync session
    // (#1512), the roster entries from the Owner's writers (#1810).
    const v4Types = new Set(['merge', 'member-add', 'member-revoke', 'exclude'])
    // The switch record is schema 8, and no build writes it yet (#586).
    const v8Types = new Set(['timestamping'])
    const minimum = (type: string): number => {
      if (v8Types.has(type)) return 8
      if (v4Types.has(type)) return 4
      return v3Types.has(type) ? 3 : 2
    }
    for (const [type, version] of Object.entries(MIN_READER_SCHEMA_VERSION)) {
      expect(version, type).toBe(minimum(type))
      expect(version).toBeLessThanOrEqual(MANIFEST_SCHEMA_VERSION)
    }
  })

  it('clamps a per-entry reader override between the type minimum and the read ceiling', () => {
    const base = {
      type: 'timestamp' as const,
      caseId: CASE_ID,
      captureContentHash: 'a'.repeat(64),
      timestamp: '2026-06-01T12:00:00.000Z',
      operatorId: 'op',
      operatorName: 'Op',
      toolVersion: '0.1.0'
    }
    appendManifestEntry(caseDir, base, { minReaderSchemaVersion: 1 })
    appendManifestEntry(caseDir, base, { minReaderSchemaVersion: 3 })
    appendManifestEntry(caseDir, base, { minReaderSchemaVersion: 99 })
    const versions = readEntries(readFileSync(join(caseDir, MANIFEST_FILENAME), 'utf-8'))
      .slice(-3)
      .map((line) => line.schemaVersion)
    // 1 cannot lower a v2 type; 99 cannot pass what this build can read.
    expect(versions).toEqual([2, 3, MANIFEST_SCHEMA_VERSION])
    expect(verifyManifestChain(caseDir).valid).toBe(true)
  })

  it('appends a capture entry at schemaVersion 2, not the read ceiling', () => {
    appendManifestEntry(caseDir, {
      type: 'capture',
      captureId: 'cap-0',
      caseId: CASE_ID,
      url: 'https://example.com/0',
      timestamp: '2026-06-01T12:00:00.000Z',
      contentHash: 'a'.repeat(64),
      sizeBytes: 10,
      ...OPERATOR
    })
    const [line] = readFileSync(join(caseDir, MANIFEST_FILENAME), 'utf-8').trim().split('\n')
    expect((JSON.parse(line) as { schemaVersion: number }).schemaVersion).toBe(2)
  })

  it('appends a derivation entry carrying its parameters at schemaVersion 3 (#1319)', () => {
    const { derivationParameters } = DERIVATION_BODY_1319
    appendManifestEntry(caseDir, {
      type: 'derivation',
      caseId: CASE_ID,
      parentExhibitId: CAPTURE_ID,
      parentContentHash: 'a'.repeat(64),
      derivation: 'thumbnail',
      derivationToolVersion: '0.4.0',
      derivationParameters,
      outputHash: 'e'.repeat(64),
      outputPath: `${CASE_ID}/${CAPTURE_ID}_thumb.jpg`,
      timestamp: '2026-06-01T12:06:00.000Z',
      ...OPERATOR
    })
    const [line] = readFileSync(join(caseDir, MANIFEST_FILENAME), 'utf-8').trim().split('\n')
    expect(JSON.parse(line)).toMatchObject({ derivationParameters, schemaVersion: 3 })
    expect(verifyManifestChain(caseDir).valid).toBe(true)
  })

  it('appends a capture entry carrying an Exhibit Number at schemaVersion 3 (X46)', () => {
    appendManifestEntry(caseDir, {
      type: 'capture',
      captureId: 'cap-1',
      caseId: CASE_ID,
      url: 'https://example.com/1',
      timestamp: '2026-06-01T12:00:00.000Z',
      contentHash: 'a'.repeat(64),
      exhibitNumber: 1,
      sizeBytes: 10,
      ...OPERATOR
    })
    const [line] = readFileSync(join(caseDir, MANIFEST_FILENAME), 'utf-8').trim().split('\n')
    expect(JSON.parse(line)).toMatchObject({ exhibitNumber: 1, schemaVersion: 3 })
    expect(verifyManifestChain(caseDir).valid).toBe(true)
  })
})

describe('manifest schema 3 — chains', () => {
  it('verifies a chain holding a capture, an exhibit, a derivation and a renumber', () => {
    const chain = verify(buildChain([CAPTURE_BODY, EXHIBIT_BODY, DERIVATION_BODY, RENUMBER_BODY]))
    expect(chain.valid).toBe(true)
    expect(chain.unsupported).toBeUndefined()
    // The Capture is still the only thing bound as a capture: an exhibit entry
    // anchors its own bytes and does not masquerade as one.
    expect(chain.captureHashesByIndex.get(0)).toBe('a'.repeat(64))
    expect(chain.captureHashesByIndex.has(1)).toBe(false)
  })

  it('verifies a deletion and a timestamp that target a non-capture Exhibit', () => {
    // ADR-0023 consequences (X26, X29): both entry types bind any Exhibit id and
    // any anchored Content Hash, and the fields keep their capture-era names so
    // legacy canonical bodies are untouched.
    const chain = verify(
      buildChain([
        EXHIBIT_BODY,
        {
          type: 'timestamp',
          caseId: CASE_ID,
          captureContentHash: EXHIBIT_CONTENT_HASH,
          timestamp: '2026-06-01T12:08:00.000Z',
          ...OPERATOR,
          schemaVersion: 3
        },
        {
          type: 'deletion',
          captureId: EXHIBIT_ID,
          caseId: CASE_ID,
          timestamp: '2026-06-01T12:09:00.000Z',
          contentHash: EXHIBIT_CONTENT_HASH,
          reason: 'withdrawn by the discloser',
          ...OPERATOR,
          schemaVersion: 3
        }
      ])
    )
    expect(chain.valid).toBe(true)
    expect(chain.unsupported).toBeUndefined()
  })

  it('still reports real tampering as tampering', () => {
    // The too-old screen must not become a way to launder a broken chain: an
    // edited body is still an entry hash mismatch.
    const lines = buildChain([CAPTURE_BODY, EXHIBIT_BODY]).trim().split('\n')
    lines[1] = lines[1].replace('witness-statement.pdf', 'other-statement.pdf')
    const chain = verify(lines.join('\n') + '\n')
    expect(chain.valid).toBe(false)
    expect(chain.unsupported).toBeUndefined()
    expect(chain.brokenAt).toBe(1)
    expect(chain.reason).toBe('Entry hash mismatch')
  })
})

describe('manifest schema 3 — the verifier-too-old outcome', () => {
  let caseDir: string

  beforeEach(() => {
    caseDir = mkdtempSync(join(tmpdir(), 'birdbrain-schema3-toonew-'))
  })

  afterEach(() => {
    rmSync(caseDir, { recursive: true, force: true })
  })

  // A chain whose second entry is written by a Birdbrain newer than this build:
  // an entry type this verifier has never heard of.
  const futureTypeChain = (): string =>
    buildChain([
      CAPTURE_BODY,
      {
        type: 'annotation-burn',
        caseId: CASE_ID,
        somethingNew: 'from a later schema',
        timestamp: '2026-06-01T12:10:00.000Z',
        ...OPERATOR,
        schemaVersion: MANIFEST_SCHEMA_VERSION + 1
      }
    ])

  it('reports an unknown entry type as verifier-too-old, not as a broken chain', () => {
    const chain = verify(
      buildChain([
        CAPTURE_BODY,
        {
          type: 'annotation-burn',
          caseId: CASE_ID,
          timestamp: '2026-06-01T12:10:00.000Z',
          ...OPERATOR,
          schemaVersion: 3
        }
      ])
    )
    expect(chain.valid).toBe(false)
    expect(chain.brokenAt).toBeUndefined()
    expect(chain.unsupported).toEqual({
      index: 1,
      entryType: 'annotation-burn',
      schemaVersionSeen: 3,
      supportedSchemaVersion: MANIFEST_SCHEMA_VERSION
    })
    expect(chain.reason).toContain('verifier too old')
    expect(chain.reason).toContain("'annotation-burn'")
    expect(chain.reason).not.toContain('Invalid entry shape')
  })

  it('reports a newer schemaVersion on a known type as verifier-too-old', () => {
    const chain = verify(
      buildChain([CAPTURE_BODY, { ...CAPTURE_BODY, schemaVersion: MANIFEST_SCHEMA_VERSION + 1 }])
    )
    expect(chain.valid).toBe(false)
    expect(chain.brokenAt).toBeUndefined()
    expect(chain.unsupported?.schemaVersionSeen).toBe(MANIFEST_SCHEMA_VERSION + 1)
    expect(chain.unsupported?.supportedSchemaVersion).toBe(MANIFEST_SCHEMA_VERSION)
    // Names the version seen AND the version supported, so a recipient holding a
    // stale verifier can tell what they need.
    expect(chain.reason).toContain(`schema version ${MANIFEST_SCHEMA_VERSION + 1}`)
    expect(chain.reason).toContain(`supports up to schema version ${MANIFEST_SCHEMA_VERSION}`)
    expect(chain.reason).toContain('verifier too old')
  })

  it('reports a typeless entry from a newer schema without inventing a type', () => {
    const chain = verify(
      buildChain([CAPTURE_BODY, { caseId: CASE_ID, ...OPERATOR, schemaVersion: 10 }])
    )
    expect(chain.unsupported).toEqual({
      index: 1,
      schemaVersionSeen: 10,
      supportedSchemaVersion: MANIFEST_SCHEMA_VERSION
    })
    expect(chain.reason).toContain('states schema version 10')
    expect(chain.reason).toContain('verifier too old')
  })

  it('reports an unknown type that states no schema version at all', () => {
    // A newer writer that renamed or dropped the field is still a newer writer.
    // The message says so rather than naming a version nobody stated.
    const chain = verify(
      buildChain([CAPTURE_BODY, { type: 'exhibit-bundle', caseId: CASE_ID, ...OPERATOR }])
    )
    expect(chain.unsupported).toEqual({
      index: 1,
      entryType: 'exhibit-bundle',
      supportedSchemaVersion: MANIFEST_SCHEMA_VERSION
    })
    expect(chain.reason).toContain('states no schema version')
    expect(chain.reason).toContain('verifier too old')
  })

  it('still calls a non-object line a malformed shape, not a newer schema', () => {
    // The screen reads `type` and `schemaVersion` off an object. A scalar or an
    // array carries neither and is simply malformed — reporting it as "verifier
    // too old" would excuse a corrupt manifest.
    const chain = verify(buildChain([CAPTURE_BODY]) + 'null\n')
    expect(chain.unsupported).toBeUndefined()
    expect(chain.brokenAt).toBe(1)
    expect(chain.reason).toBe('Invalid entry shape')
  })

  it('reports the same outcome through the main-process wrapper', () => {
    initManifest(caseDir)
    writeFileSync(join(caseDir, MANIFEST_FILENAME), futureTypeChain(), 'utf-8')
    const chain = verifyManifestChain(caseDir)
    expect(chain.valid).toBe(false)
    expect(chain.brokenAt).toBeUndefined()
    expect(chain.unsupported?.entryType).toBe('annotation-burn')
    expect(chain.reason).toContain('verifier too old')
  })

  it('reports the same outcome through the package verifier, with no failed check', () => {
    writeFileSync(join(caseDir, 'manifest.jsonl'), futureTypeChain(), 'utf-8')
    writeFileSync(join(caseDir, 'signing-public-key.pem'), getPublicKeyPem(), 'utf-8')
    const result = verifyEvidencePackage(caseDir)
    expect(result.pass).toBe(false)
    expect(result.unsupported?.reason).toContain('verifier too old')
    expect(result.notVerifiable).toBeUndefined()
    // Verification stops at the chain: every later check would be derived from
    // the entries below the unreadable one and would read as tampering.
    expect(result.checks.every((check) => check.status !== 'fail')).toBe(true)
  })

  it.each([
    ['carries its key', importedNewerChain],
    ['carries no key this build can use', importedChainWithUnknownKey]
  ])(
    'reports it for a newer entry inside imported history whose import %s (#1199)',
    (_label, importedChain) => {
      writeFileSync(join(caseDir, 'manifest.jsonl'), importedChain(CASE_ID).join('\n') + '\n')
      writeFileSync(join(caseDir, 'signing-public-key.pem'), getPublicKeyPem(), 'utf-8')
      const result = verifyEvidencePackage(caseDir)
      expect(result.pass).toBe(false)
      expect(result.unsupported?.reason).toContain('verifier too old (at index 1;')
      expect(result.checks.filter((check) => check.status === 'fail')).toEqual([])
    }
  )

  it('still fails a package whose chain this build CAN read', () => {
    // The control for the check above: without a future entry the same minimal
    // directory fails on its missing index, so the outcome above is the screen
    // doing its job and not an early return that swallows everything.
    writeFileSync(join(caseDir, 'manifest.jsonl'), buildChain([CAPTURE_BODY]), 'utf-8')
    writeFileSync(join(caseDir, 'signing-public-key.pem'), getPublicKeyPem(), 'utf-8')
    const result = verifyEvidencePackage(caseDir)
    expect(result.pass).toBe(false)
    expect(result.unsupported).toBeUndefined()
    expect(result.checks.some((check) => check.status === 'fail')).toBe(true)
  })
})

describe('manifest schema 3 — the too-old verdict is not for sale', () => {
  // The outcome above carries an exculpation ("not a tamper verdict"), so the
  // price of reaching it has to be the case's signing key. Every case here is a
  // manifest edit that claims a newer schema, and every one is still reported as
  // the tamper verdict this build would have given before the outcome existed.

  it('reports a tampered entry that also claims a newer schema as tampering', () => {
    // Edit an entry and bump its schemaVersion out of range in the same line:
    // the entry's own hash is checked before the too-old verdict is reported, so
    // the bump buys nothing.
    const lines = buildChain([CAPTURE_BODY, EXHIBIT_BODY]).trim().split('\n')
    lines[1] = lines[1]
      .replace('witness-statement.pdf', 'other-statement.pdf')
      .replace('"schemaVersion":3', '"schemaVersion":99')
    const chain = verify(lines.join('\n') + '\n')
    expect(chain.valid).toBe(false)
    expect(chain.unsupported).toBeUndefined()
    expect(chain.brokenAt).toBe(1)
    expect(chain.reason).toBe('Entry hash mismatch')
  })

  it('reports a planted future entry with a recomputed hash but no signature', () => {
    // Recomputing an entry hash needs no key, so the hash check alone would let
    // anyone append a line and silence the verifier. The signature is what makes
    // the verdict unreachable without the key.
    const chain = buildChain([CAPTURE_BODY])
    const lines = chain.trim().split('\n')
    const head = JSON.parse(lines[lines.length - 1]) as { index: number; entryHash: string }
    const body = {
      type: 'exhibit-bundle',
      caseId: CASE_ID,
      ...OPERATOR,
      schemaVersion: MANIFEST_SCHEMA_VERSION + 1,
      index: head.index + 1,
      prevHash: head.entryHash
    }
    const planted = JSON.stringify({ ...body, entryHash: entryHashOf(body) })
    const result = verify(chain + planted + '\n')
    expect(result.unsupported).toBeUndefined()
    expect(result.brokenAt).toBe(1)
    expect(result.reason).toBe('Invalid signature')
  })

  it('refuses a deeply nested unreadable entry with a verdict, not a stack overflow', () => {
    // An unreadable entry is the one body canonicalStringify is handed without a
    // strict-schema parse in front of it, and it recurses per nesting level.
    // Nesting deep enough to exhaust the stack costs no signing key, so without
    // the depth guard this line throws out of verifyManifestChainText and every
    // caller gets an exception where a ChainVerifyResult is the contract — the
    // standalone verifier prints a generic error instead of a tamper report.
    // 20000 is chosen to sit well past the depth that actually overflows
    // (measured at roughly 10000 on Node 20), so the guard and not the stack is
    // what stops it. The line is assembled as text because JSON.stringify
    // recurses too.
    const chain = buildChain([CAPTURE_BODY])
    const head = JSON.parse(chain.trim().split('\n')[0]) as { index: number; entryHash: string }
    const nested = '['.repeat(20000) + '0' + ']'.repeat(20000)
    const planted =
      `{"type":"exhibit-bundle","caseId":${JSON.stringify(CASE_ID)},` +
      `"index":${head.index + 1},"prevHash":${JSON.stringify(head.entryHash)},` +
      `"schemaVersion":${MANIFEST_SCHEMA_VERSION + 1},"nested":${nested},` +
      `"entryHash":"${'f'.repeat(64)}","signature":"unchecked"}`
    const result = verify(chain + planted + '\n')
    expect(result.unsupported).toBeUndefined()
    expect(result.brokenAt).toBe(1)
    expect(result.reason).toBe('Entry too deeply nested')
  })

  it('reports a future entry that does not continue the chain as tampering', () => {
    const lines = buildChain([
      CAPTURE_BODY,
      { ...EXHIBIT_BODY, schemaVersion: MANIFEST_SCHEMA_VERSION + 1 }
    ])
      .trim()
      .split('\n')
    const head = JSON.parse(lines[0]) as { entryHash: string }
    lines[1] = lines[1].replace(`"prevHash":"${head.entryHash}"`, `"prevHash":"${'0'.repeat(64)}"`)
    const chain = verify(lines.join('\n') + '\n')
    expect(chain.unsupported).toBeUndefined()
    expect(chain.brokenAt).toBe(1)
    expect(chain.reason).toBe('Chain link broken')
  })

  it('reports a forged manifest self-keyed by a planted import line as tampering', () => {
    // The invariant: nothing an unverified line says may influence a verdict.
    // A two-line manifest — an unreadable entry signed with a key the forger
    // generated, then an import line embedding that key's pem — must not buy
    // the too-old exculpation: the case key signed neither line, so the planted
    // import vouches for nothing, and the forger's signature fails.
    const forger = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    })
    const body = {
      type: 'exhibit-bundle',
      caseId: CASE_ID,
      ...OPERATOR,
      schemaVersion: 99,
      index: 0,
      prevHash: ''
    }
    const entryHash = entryHashOf(body)
    const forgedLine = JSON.stringify({
      ...body,
      entryHash,
      signature: createSign('sha256').update(entryHash).sign(forger.privateKey, 'base64')
    })
    const importLine = JSON.stringify({
      type: 'import',
      schemaVersion: 99,
      sourcePublicKeyPem: forger.publicKey
    })
    const chain = verify([forgedLine, importLine].join('\n') + '\n')
    expect(chain.unsupported).toBeUndefined()
    expect(chain.brokenAt).toBe(0)
    expect(chain.reason).toBe('Invalid signature')
  })

  it('reports an appended unreadable import line as broken there, accusing no genuine entry', () => {
    // The inverse harm: an unsigned unreadable import line appended to a
    // genuine chain must not re-key the entries preceding it — that would
    // report 'Invalid signature' on an untouched, correctly signed entry, the
    // false accusation X25 forbids. The genuine entries verify, and the verdict
    // lands on the appended line, which sits nowhere the chain vouches for.
    const appended = JSON.stringify({
      type: 'import',
      schemaVersion: 99,
      sourcePublicKeyPem: 'not the case key'
    })
    const chain = verify(buildChain([CAPTURE_BODY, EXHIBIT_BODY]) + appended + '\n')
    expect(chain.unsupported).toBeUndefined()
    expect(chain.brokenAt).toBe(2)
    expect(chain.reason).toBe('Index mismatch')
  })

  it('does not re-key the preceding entries from a line after the unreadable one', () => {
    // A genuine chain ending in a genuine unreadable entry, with a forged
    // import line appended after it. The case key signed the unreadable entry,
    // so no line after it is read and the forged pem influences nothing: the
    // verdict stays too-old, decided at the genuine unreadable entry.
    const chain = buildChain([
      CAPTURE_BODY,
      { ...EXHIBIT_BODY, schemaVersion: MANIFEST_SCHEMA_VERSION + 1 }
    ])
    const appended = JSON.stringify({
      type: 'import',
      schemaVersion: 99,
      sourcePublicKeyPem: 'a pem the forger chose'
    })
    const result = verify(chain + appended + '\n')
    expect(result.brokenAt).toBeUndefined()
    expect(result.unsupported?.index).toBe(1)
    expect(result.reason).toContain('verifier too old')
  })

  it('reports a tamper before the unreadable entry, phase by phase', () => {
    // Every keyless check preceding the unreadable entry still fires: the
    // too-old verdict is decided only after the whole prefix holds. One case
    // per phase-A check, plus the phase-C signature check on a prefix entry.
    const unreadable = { ...EXHIBIT_BODY, schemaVersion: MANIFEST_SCHEMA_VERSION + 1 }

    // Index mismatch: the first entry claims a position it does not occupy.
    const misplacedBody = { ...CAPTURE_BODY, index: 5, prevHash: '' }
    const misplacedHash = entryHashOf(misplacedBody)
    const misplaced = JSON.stringify({
      ...misplacedBody,
      entryHash: misplacedHash,
      signature: signEntryHash(misplacedHash)
    })
    const unreadableAfter = (prevHash: string, index: number): string => {
      const body = { ...unreadable, index, prevHash }
      const entryHash = entryHashOf(body)
      return JSON.stringify({ ...body, entryHash, signature: signEntryHash(entryHash) })
    }
    const indexCase = verify([misplaced, unreadableAfter(misplacedHash, 1)].join('\n') + '\n')
    expect(indexCase.unsupported).toBeUndefined()
    expect(indexCase.brokenAt).toBe(0)
    expect(indexCase.reason).toBe('Index mismatch')

    // Chain link broken: the second entry does not link to the first.
    const first = buildChain([CAPTURE_BODY]).trim()
    const mislinkedBody = { ...EXHIBIT_BODY, index: 1, prevHash: '0'.repeat(64) }
    const mislinkedHash = entryHashOf(mislinkedBody)
    const mislinked = JSON.stringify({
      ...mislinkedBody,
      entryHash: mislinkedHash,
      signature: signEntryHash(mislinkedHash)
    })
    const linkCase = verify([first, mislinked, unreadableAfter(mislinkedHash, 2)].join('\n') + '\n')
    expect(linkCase.unsupported).toBeUndefined()
    expect(linkCase.brokenAt).toBe(1)
    expect(linkCase.reason).toBe('Chain link broken')

    // Entry hash mismatch: a readable entry edited after signing.
    const editedLines = buildChain([CAPTURE_BODY, EXHIBIT_BODY, unreadable]).trim().split('\n')
    editedLines[0] = editedLines[0].replace('example.com/page', 'evil.example/page')
    const hashCase = verify(editedLines.join('\n') + '\n')
    expect(hashCase.unsupported).toBeUndefined()
    expect(hashCase.brokenAt).toBe(0)
    expect(hashCase.reason).toBe('Entry hash mismatch')

    // Schema version downgrade: a v1 entry after a signed v2 entry.
    const downgradeCase = verify(
      buildChain([CAPTURE_BODY, { ...CAPTURE_BODY, schemaVersion: 1 }, unreadable])
    )
    expect(downgradeCase.unsupported).toBeUndefined()
    expect(downgradeCase.brokenAt).toBe(1)
    expect(downgradeCase.reason).toBe('Schema version downgrade')

    // Phase C: a preceding entry signed by no key the chain anchors.
    const stranger = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    })
    const strangerBody = { ...CAPTURE_BODY, index: 0, prevHash: '' }
    const strangerHash = entryHashOf(strangerBody)
    const strangerLine = JSON.stringify({
      ...strangerBody,
      entryHash: strangerHash,
      signature: createSign('sha256').update(strangerHash).sign(stranger.privateKey, 'base64')
    })
    const sigCase = verify([strangerLine, unreadableAfter(strangerHash, 1)].join('\n') + '\n')
    expect(sigCase.unsupported).toBeUndefined()
    expect(sigCase.brokenAt).toBe(0)
    expect(sigCase.reason).toBe('Invalid signature')
  })

  it('does not report the lines below an unreadable entry', () => {
    // The other side of the same rule: once this build has met an entry it
    // cannot read, the verdict is decided AT that entry. A malformed line
    // further down is not a finding this build is in a position to make, and it
    // must not turn "verifier too old" into a tamper verdict either.
    const chain = buildChain([
      CAPTURE_BODY,
      { ...EXHIBIT_BODY, schemaVersion: MANIFEST_SCHEMA_VERSION + 1 }
    ])
    const result = verify(chain + 'not json at all\n{"type":"capture"}\n')
    expect(result.brokenAt).toBeUndefined()
    expect(result.unsupported?.index).toBe(1)
    expect(result.reason).toContain('verifier too old')
  })

  it('keeps an imported segment verifying under an import entry from a newer schema', () => {
    // The other half of the same change: entries are verified BEFORE the
    // too-old verdict, so the key that covers an imported segment has to be
    // resolved even when the import boundary itself is unreadable. The source
    // key is taken off the boundary only AFTER the boundary verifies under the
    // case's own key — verified data, not an unverified line's word — and with
    // it the source entries verify instead of reporting 'Invalid signature',
    // the false accusation X25 exists to prevent.
    const source = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    })
    const sourceBody = { ...CAPTURE_BODY, index: 0, prevHash: '' }
    const sourceHash = entryHashOf(sourceBody)
    const sourceLine = JSON.stringify({
      ...sourceBody,
      entryHash: sourceHash,
      signature: createSign('sha256').update(sourceHash).sign(source.privateKey, 'base64')
    })
    const importBody = {
      type: 'import',
      caseId: CASE_ID,
      sourceCaseId: 'case-src',
      sourceInstallationId: 'inst-a',
      sourcePublicKeyPem: source.publicKey,
      packageHash: 'a'.repeat(64),
      idMapSha256: 'b'.repeat(64),
      somethingNew: 'from a later schema',
      timestamp: '2026-06-01T12:20:00.000Z',
      ...OPERATOR,
      index: 1,
      prevHash: sourceHash,
      schemaVersion: MANIFEST_SCHEMA_VERSION + 1
    }
    const importHash = entryHashOf(importBody)
    const importLine = JSON.stringify({
      ...importBody,
      entryHash: importHash,
      signature: signEntryHash(importHash)
    })
    const chain = verify([sourceLine, importLine].join('\n') + '\n')
    expect(chain.brokenAt).toBeUndefined()
    expect(chain.reason).toContain('verifier too old')
    expect(chain.unsupported?.index).toBe(1)
    expect(chain.unsupported?.schemaVersionSeen).toBe(MANIFEST_SCHEMA_VERSION + 1)
  })
})

describe('manifest schema 3 — Exhibit and Derived File binding (#1156)', () => {
  let pkgDir: string

  beforeEach(() => {
    pkgDir = mkdtempSync(join(tmpdir(), 'birdbrain-schema3-pkg-'))
  })

  afterEach(() => {
    rmSync(pkgDir, { recursive: true, force: true })
  })

  const MHTML = Buffer.from('<html><body>packaged</body></html>')
  const MHTML_HASH = createHash('sha256').update(MHTML).digest('hex')
  const DOCUMENT = Buffer.from('%PDF-1.7 witness statement')
  const DOCUMENT_HASH = createHash('sha256').update(DOCUMENT).digest('hex')
  const SIDECAR = Buffer.from('{"pages":3}')
  const SIDECAR_HASH = createHash('sha256').update(SIDECAR).digest('hex')

  const CAPTURE_ENTRY = {
    type: 'capture',
    captureId: CAPTURE_ID,
    caseId: CASE_ID,
    url: 'https://example.com/page',
    timestamp: '2026-06-01T12:00:00.000Z',
    contentHash: MHTML_HASH,
    sizeBytes: MHTML.length,
    ...OPERATOR,
    schemaVersion: 2
  }

  const EXHIBIT_ENTRY = {
    ...EXHIBIT_BODY,
    path: `${CASE_ID}/documents/${EXHIBIT_ID}.pdf`,
    contentHash: DOCUMENT_HASH
  }

  const DERIVATION_ENTRY = {
    ...DERIVATION_BODY,
    parentContentHash: DOCUMENT_HASH,
    outputHash: SIDECAR_HASH,
    outputPath: `${CASE_ID}/documents/${EXHIBIT_ID}_pdf-metadata.json`
  }

  /**
   * A mixed-kind package written by hand: a capture, a committed document under
   * its kind directory keyed by Exhibit id, and the document's Derived File
   * beside it. Written by hand rather than through the exporter because this
   * file's subject is what the VERIFIER does with schema-3 entries, and a
   * fixture the exporter produced could only ever agree with itself.
   */
  function writePackage(
    bodies: Record<string, unknown>[] = [CAPTURE_ENTRY, EXHIBIT_ENTRY, DERIVATION_ENTRY]
  ): void {
    const head = sealPackage(pkgDir, bodies)
    writeFileSync(join(pkgDir, 'signing-public-key.pem'), getPublicKeyPem(), 'utf-8')
    mkdirSync(join(pkgDir, 'pages'), { recursive: true })
    writeFileSync(join(pkgDir, 'pages', `${CAPTURE_ID}.mhtml`), MHTML)
    mkdirSync(join(pkgDir, 'documents'), { recursive: true })
    writeFileSync(join(pkgDir, 'documents', `${EXHIBIT_ID}.pdf`), DOCUMENT)
    writeFileSync(join(pkgDir, 'documents', `${EXHIBIT_ID}_pdf-metadata.json`), SIDECAR)
    writeFileSync(
      join(pkgDir, 'evidence.json'),
      JSON.stringify({
        schemaVersion: 2,
        verificationMaterials: {
          manifestPath: 'manifest.jsonl',
          manifestHeadIndex: head.index,
          manifestHeadHash: head.entryHash,
          signingPublicKeyPath: 'signing-public-key.pem'
        },
        captures: [
          {
            id: CAPTURE_ID,
            mhtmlPath: `pages/${CAPTURE_ID}.mhtml`,
            mhtmlSha256: MHTML_HASH,
            timestampTokenPaths: []
          }
        ],
        exhibits: [
          {
            id: CAPTURE_ID,
            kind: 'capture',
            origin: 'extension',
            exhibitNumber: 1,
            name: 'Page',
            contentHash: MHTML_HASH,
            path: `pages/${CAPTURE_ID}.mhtml`,
            derivedFiles: []
          },
          {
            id: EXHIBIT_ID,
            kind: 'document',
            origin: 'manual-upload',
            exhibitNumber: 7,
            name: 'witness-statement.pdf',
            contentHash: DOCUMENT_HASH,
            path: `documents/${EXHIBIT_ID}.pdf`,
            derivedFiles: [
              {
                derivation: 'pdf-metadata',
                contentHash: SIDECAR_HASH,
                path: `documents/${EXHIBIT_ID}_pdf-metadata.json`
              }
            ]
          }
        ],
        artifacts: []
      }),
      'utf-8'
    )
  }

  function checkFor(result: ReturnType<typeof verifyEvidencePackage>, name: string) {
    return result.checks.find((check) => check.name === name)
  }

  it('binds an Exhibit and its Derived File to the chain and passes', () => {
    // The answer #1156 replaced: this build used to print one SKIP per
    // `exhibit` and `derivation` entry, naming the ticket that would bind them.
    // It binds them now, and a package whose Exhibit bytes are the ones the
    // chain anchors PASSes with those rows stated as passes rather than as work
    // not done.
    writePackage()
    const result = verifyEvidencePackage(pkgDir)

    const exhibit = checkFor(result, `exhibit ${EXHIBIT_ID}`)
    expect(exhibit?.status).toBe('pass')
    expect(exhibit?.reason).toContain('Exhibit 7')
    expect(exhibit?.reason).toContain(`documents/${EXHIBIT_ID}.pdf`)

    const derivation = checkFor(result, `derivation pdf-metadata of ${EXHIBIT_ID}`)
    expect(derivation?.status).toBe('pass')
    expect(derivation?.reason).toContain('Exhibit 7, derivation `pdf-metadata`')

    expect(result.checks.filter((check) => check.status === 'fail')).toEqual([])
    expect(result.pass).toBe(true)
    // No row anywhere still defers the work to this ticket.
    expect(result.checks.some((check) => (check.reason ?? '').includes('803e'))).toBe(false)
  })

  it('fails an altered Exhibit by its Exhibit Number', () => {
    writePackage()
    const path = join(pkgDir, 'documents', `${EXHIBIT_ID}.pdf`)
    writeFileSync(path, Buffer.concat([DOCUMENT, Buffer.from('!')]))

    const result = verifyEvidencePackage(pkgDir)
    const exhibit = checkFor(result, `exhibit ${EXHIBIT_ID}`)
    expect(exhibit?.status).toBe('fail')
    expect(exhibit?.reason).toContain('Exhibit 7')
    expect(exhibit?.reason).toContain('does not match the contentHash in its signed entry')
    expect(result.pass).toBe(false)
  })

  it('fails an altered Derived File as its parent Exhibit and derivation (AC 2)', () => {
    writePackage()
    const path = join(pkgDir, 'documents', `${EXHIBIT_ID}_pdf-metadata.json`)
    writeFileSync(path, Buffer.from('{"pages":4}'))

    const result = verifyEvidencePackage(pkgDir)
    const derivation = checkFor(result, `derivation pdf-metadata of ${EXHIBIT_ID}`)
    expect(derivation?.status).toBe('fail')
    // A Derived File has no Exhibit Number of its own (X31), so it is named by
    // the Exhibit it came from and the derivation that produced it.
    expect(derivation?.reason).toContain('Exhibit 7, derivation `pdf-metadata`')
    expect(result.pass).toBe(false)
  })

  it('fails an Exhibit the chain anchors and the package does not enclose', () => {
    writePackage()
    rmSync(join(pkgDir, 'documents', `${EXHIBIT_ID}.pdf`))

    const result = verifyEvidencePackage(pkgDir)
    const exhibit = checkFor(result, `exhibit ${EXHIBIT_ID}`)
    expect(exhibit?.status).toBe('fail')
    expect(exhibit?.reason).toContain('is missing from the package')
    expect(result.pass).toBe(false)
  })

  it('skips a Derived File whose parent the chain records as deleted (X29)', () => {
    // A `derivation` entry outlives its parent: the chain is append-only, so
    // deleting an Exhibit leaves the entry in place. The package is not
    // expected to enclose a file derived from an Exhibit it no longer holds,
    // and binding bytes to that entry would state something about an Exhibit
    // this package does not contain.
    const deletion = {
      type: 'deletion',
      captureId: EXHIBIT_ID,
      caseId: CASE_ID,
      timestamp: '2026-06-01T12:10:00.000Z',
      contentHash: DOCUMENT_HASH,
      ...OPERATOR,
      schemaVersion: 3
    }
    const head = sealPackage(pkgDir, [CAPTURE_ENTRY, EXHIBIT_ENTRY, DERIVATION_ENTRY, deletion])
    writeFileSync(join(pkgDir, 'signing-public-key.pem'), getPublicKeyPem(), 'utf-8')
    mkdirSync(join(pkgDir, 'pages'), { recursive: true })
    writeFileSync(join(pkgDir, 'pages', `${CAPTURE_ID}.mhtml`), MHTML)
    writeFileSync(
      join(pkgDir, 'evidence.json'),
      JSON.stringify({
        schemaVersion: 2,
        verificationMaterials: {
          manifestPath: 'manifest.jsonl',
          manifestHeadIndex: head.index,
          manifestHeadHash: head.entryHash,
          signingPublicKeyPath: 'signing-public-key.pem'
        },
        captures: [
          {
            id: CAPTURE_ID,
            mhtmlPath: `pages/${CAPTURE_ID}.mhtml`,
            mhtmlSha256: MHTML_HASH,
            timestampTokenPaths: []
          }
        ],
        exhibits: [
          {
            id: CAPTURE_ID,
            kind: 'capture',
            origin: 'extension',
            exhibitNumber: 1,
            name: 'Page',
            contentHash: MHTML_HASH,
            path: `pages/${CAPTURE_ID}.mhtml`,
            derivedFiles: []
          }
        ],
        artifacts: []
      }),
      'utf-8'
    )

    const result = verifyEvidencePackage(pkgDir)
    const derivation = checkFor(result, `derivation pdf-metadata of ${EXHIBIT_ID}`)
    expect(derivation?.status).toBe('skip')
    expect(derivation?.reason).toContain('no active parent exhibit')
    // The deleted Exhibit itself gets no row: the chain accounts for it.
    expect(checkFor(result, `exhibit ${EXHIBIT_ID}`)).toBeUndefined()
    expect(result.checks.filter((check) => check.status === 'fail')).toEqual([])
    expect(result.pass).toBe(true)
  })

  it('fails a committed Exhibit whose enclosed token attests another digest', () => {
    // The check that makes token binding mean something: the bytes match the
    // signed entry, so a byte comparison alone passes, and the token attests a
    // digest that is not this Exhibit's. Built by hand because reaching it
    // through the app would mean editing a `timestamp` entry, which breaks the
    // chain before this check runs.
    const token = buildSyntheticToken({
      contentHash: 'f'.repeat(64),
      genTime: new Date('2026-06-01T12:30:00.000Z'),
      tsaDnsName: 'tsa.example.com'
    })
    const timestamp = {
      type: 'timestamp',
      caseId: CASE_ID,
      captureContentHash: DOCUMENT_HASH,
      timestamp: '2026-06-01T12:30:00.000Z',
      tsaToken: token.toString('base64'),
      ...OPERATOR,
      schemaVersion: 3
    }
    writePackage([CAPTURE_ENTRY, EXHIBIT_ENTRY, DERIVATION_ENTRY, timestamp])
    mkdirSync(join(pkgDir, 'timestamps'), { recursive: true })
    writeFileSync(join(pkgDir, 'timestamps', `${EXHIBIT_ID}.tst`), token)

    const result = verifyEvidencePackage(pkgDir)
    const check = checkFor(result, `exhibit ${EXHIBIT_ID} timestamp`)
    expect(check?.status).toBe('fail')
    expect(check?.reason).toContain('timestamp imprint does not bind this exhibit')
    expect(result.pass).toBe(false)
  })

  it('fails a Derived File the chain anchors and the package does not enclose', () => {
    writePackage()
    rmSync(join(pkgDir, 'documents', `${EXHIBIT_ID}_pdf-metadata.json`))

    const result = verifyEvidencePackage(pkgDir)
    const derivation = checkFor(result, `derivation pdf-metadata of ${EXHIBIT_ID}`)
    expect(derivation?.status).toBe('fail')
    expect(derivation?.reason).toContain('is missing from the package')
    expect(result.pass).toBe(false)
  })

  it('reports a chain Exhibit the index omits as an evidence.json disagreement', () => {
    writePackage()
    const path = join(pkgDir, 'evidence.json')
    const evidence = JSON.parse(readFileSync(path, 'utf-8')) as {
      exhibits: Array<{ id: string }>
    }
    evidence.exhibits = evidence.exhibits.filter((row) => row.id !== EXHIBIT_ID)
    writeFileSync(path, JSON.stringify(evidence))

    const result = verifyEvidencePackage(pkgDir)
    const check = result.checks.find((c) => c.name === 'evidence.json exhibits')
    expect(check?.status).toBe('fail')
    expect(check?.reason).toContain(`omits verified exhibit ${EXHIBIT_ID}`)
    expect(result.pass).toBe(false)
  })
})
