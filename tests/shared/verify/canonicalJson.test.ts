import { execFileSync, spawnSync } from 'child_process'
import { createHash } from 'crypto'
import { readFileSync } from 'fs'
import { join } from 'path'
import { describe, it, expect } from 'vitest'
import { VERIFY_RECIPES } from '@main/services/verifyProcedure'
import { canonicalStringify } from '@shared/verify'
import { ManifestEntrySchema } from '@shared/schemas'
import { HAS_JQ } from '../../helpers/jq'

describe('canonicalStringify', () => {
  it('sorts object keys alphabetically', () => {
    expect(canonicalStringify({ b: 1, a: 2 })).toBe('{"a":2,"b":1}')
  })

  it('produces identical output regardless of insertion order', () => {
    const a = canonicalStringify({ b: 1, a: 2, c: 3 })
    const b = canonicalStringify({ c: 3, a: 2, b: 1 })
    expect(a).toBe(b)
  })

  it('handles nested objects deterministically', () => {
    expect(canonicalStringify({ y: { d: 1, c: 2 }, x: 1 })).toBe('{"x":1,"y":{"c":2,"d":1}}')
  })

  it('handles arrays preserving order', () => {
    expect(canonicalStringify({ items: [3, 1, 2] })).toBe('{"items":[3,1,2]}')
  })

  it('emits valid JSON for primitives', () => {
    expect(canonicalStringify('hi')).toBe('"hi"')
    expect(canonicalStringify(42)).toBe('42')
    expect(canonicalStringify(null)).toBe('null')
    expect(canonicalStringify(true)).toBe('true')
  })

  it('contains no whitespace', () => {
    const out = canonicalStringify({ a: 1, b: { c: 2 } })
    expect(out).not.toMatch(/\s/)
  })
})

// Preserve Unicode "as-is" - no normalization. Forensically the hash must
// reflect exactly the captured bytes, not a transformed version, and RFC 8785
// section 3.1 likewise forbids altering string data. So canonicalStringify does
// NOT Unicode-normalize: visually identical strings in different normalization
// forms intentionally produce different bytes. (These tests guard against a
// well-meaning re-introduction of NFC normalization.)
//
// Forms are written with explicit escapes so the NFD and NFC byte sequences are
// provably distinct in source: U+0301 is the combining acute accent; U+00E9 is
// precomposed "e-acute".
describe('canonicalStringify preserves Unicode as-is (no normalization)', () => {
  it('does not normalize string values', () => {
    const nfd = 'Jose\u0301' // "Jose" + combining acute U+0301 (NFD)
    const nfc = 'Jos\u00e9' // precomposed e-acute U+00E9 (NFC)
    expect(nfd).not.toBe(nfc)
    expect(canonicalStringify({ operatorName: nfd })).not.toBe(
      canonicalStringify({ operatorName: nfc })
    )
  })

  it('does not normalize object keys', () => {
    const nfd = 'cafe\u0301' // "cafe" + combining acute U+0301 (NFD)
    const nfc = 'caf\u00e9' // precomposed e-acute U+00E9 (NFC)
    expect(nfd).not.toBe(nfc)
    expect(canonicalStringify({ [nfd]: 1 })).not.toBe(canonicalStringify({ [nfc]: 1 }))
  })
})

// ASCII-key invariant (load-bearing for the canonicalization contract).
//
// The app, the standalone verifier, and the runbook's jq recipe write the keys
// of an entry in the same bytes and order because every manifest entry key is a
// fixed ASCII schema name: for ASCII keys, JS code-unit sort, Unicode
// code-point sort, and jq's codepoint key sort all agree, and no Unicode
// normalization can change the bytes. String values are free text, which the
// comparison with the recipe below covers. A non-ASCII key would silently break that
// equivalence (and the runbook). This guard fails the moment any manifest entry
// schema introduces one, forcing a deliberate revisit of canonicalJson + the
// runbook recipe.
describe('manifest entry keys stay ASCII (canonicalization invariant)', () => {
  const isAscii = (s: string): boolean => [...s].every((c) => c.charCodeAt(0) <= 0x7f)
  for (const variant of ManifestEntrySchema.options) {
    const typeName = variant.shape.type.value
    it(`'${typeName}' entry uses only ASCII property names`, () => {
      for (const key of Object.keys(variant.shape)) {
        expect(isAscii(key), `non-ASCII manifest key: ${key}`).toBe(true)
      }
    })
  }
})

// Golden vector (#122 PR1 guard): the exact canonical bytes for a
// representative manifest capture-entry body, frozen as a literal. Every
// entryHash in every signed manifest is sha256 over output like this — if this
// test ever fails, the change breaks verification of all previously signed
// manifests and must not ship. PR2's standalone binary re-runs this same
// vector via `--self-check` to prove the bundled core is byte-identical.
describe('canonicalStringify golden vector', () => {
  const GOLDEN_BODY = {
    // Deliberately listed in non-canonical order to exercise the sort.
    type: 'capture',
    url: 'https://example.com/page?q=a&b=c',
    captureId: '0196f7a2-aaaa-bbbb-cccc-000000000001',
    caseId: '0196f7a2-aaaa-bbbb-cccc-000000000002',
    timestamp: '2026-06-01T12:00:00.000Z',
    contentHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
    sizeBytes: 123456,
    operatorId: 'op-1',
    operatorName: 'Casey Operator',
    toolVersion: '0.4.0',
    index: 3,
    prevHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    schemaVersion: 2
  }

  const GOLDEN_CANONICAL =
    '{"captureId":"0196f7a2-aaaa-bbbb-cccc-000000000001",' +
    '"caseId":"0196f7a2-aaaa-bbbb-cccc-000000000002",' +
    '"contentHash":"9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",' +
    '"index":3,' +
    '"operatorId":"op-1",' +
    '"operatorName":"Casey Operator",' +
    '"prevHash":"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",' +
    '"schemaVersion":2,' +
    '"sizeBytes":123456,' +
    '"timestamp":"2026-06-01T12:00:00.000Z",' +
    '"toolVersion":"0.4.0",' +
    '"type":"capture",' +
    '"url":"https://example.com/page?q=a&b=c"}'

  it('produces the frozen canonical bytes for the representative entry body', () => {
    expect(canonicalStringify(GOLDEN_BODY)).toBe(GOLDEN_CANONICAL)
  })

  it('drops undefined properties without disturbing the frozen bytes', () => {
    expect(canonicalStringify({ ...GOLDEN_BODY, screenshotHash: undefined })).toBe(GOLDEN_CANONICAL)
  })
})

// The recipe of step 3 that verify.sh runs and VERIFY.md prints is a second writer of the same
// bytes, so a character it writes in another form fails a package that nobody changed.
describe('the jq recipe against canonicalStringify', () => {
  const viaJq = (line: string): string =>
    execFileSync('/bin/sh', ['-c', VERIFY_RECIPES.canonicalEntryBody], {
      input: line,
      encoding: 'utf-8',
      maxBuffer: 16 * 1024 * 1024
    })

  // JSON.stringify writes U+007F as it is and jq as an escape, whose text a value can also hold.
  const VALUES: Array<[string, unknown]> = [
    ['no string', [0, 5, null, true, [], {}, [[1], { b: [], a: {} }]]],
    ['empty strings', ['', { '': '' }]],
    ['U+007F in each place', ['\u007f', 'a\u007f', '\u007fa', 'a\u007f\u007fb', '\u007f\u007f']],
    ['U+007F in a key', { 'a\u007fb': { '\u007f': 'x' } }],
    [
      'the text of the escape',
      ['\\u007f', '\\\\u007f', '\\\u007f', '\\\\\u007f\\u007f', '"\u007f"']
    ],
    ['every character below U+0100', Array.from({ length: 256 }, (_, i) => String.fromCharCode(i))],
    [
      'other scripts',
      ['\u00e9', '\u{1f600}\u007f\u{1f600}', '\u2028\u2029', '\ufeff\uffff', '\u{10ffff}']
    ]
  ]
  it.skipIf(!HAS_JQ).each(VALUES)('writes the same bytes for %s', (_name, value) => {
    const line = JSON.stringify({ value, entryHash: 'dropped', signature: 'dropped' })
    expect(viaJq(line)).toBe(canonicalStringify({ value }))
  })

  // jq has no form for half of a surrogate pair, so no recipe can reach the bytes that were
  // signed. canonicalJson.ts and step 3 of VERIFY.md state this limit.
  it.skipIf(!HAS_JQ).each([
    ['high', 'a\ud83db', 'a\\ud83db'],
    ['low', 'a\ude00b', 'a\\ude00b']
  ])('cannot write an unpaired %s surrogate', (_name, value, escaped) => {
    const canonical = canonicalStringify({ value })
    expect(canonical).toBe(`{"value":"${escaped}"}`)
    const { stdout } = spawnSync('/bin/sh', ['-c', VERIFY_RECIPES.canonicalEntryBody], {
      input: canonical,
      encoding: 'utf-8'
    })
    // Nothing where jq refuses the entry.
    expect(['', '{"value":"a\ufffdb"}']).toContain(stdout)
  })

  // jq reads text 4 KiB at a time. The padding puts each byte of a character on that edge in turn.
  it.skipIf(!HAS_JQ)('writes the same bytes for a string longer than one read', () => {
    for (const padding of [0, 1, 2, 3]) {
      const value = 'x'.repeat(padding) + '\u{1f600}'.repeat(4_000) + '\u007f'
      expect(viaJq(JSON.stringify({ value })) === canonicalStringify({ value }), `${padding}`).toBe(
        true
      )
    }
  })

  // Entries that earlier versions signed: the recipe gives each the hash it was signed under.
  it.skipIf(!HAS_JQ).each([
    ['pre-scope-package', ['manifest.jsonl']],
    ['schema-8-package', ['manifest.jsonl', 'export-entry.json']]
  ])('hashes every entry of the frozen %s to its Entry Hash', (name, files) => {
    const lines = files.flatMap((file) =>
      readFileSync(join(__dirname, 'fixtures', name, file), 'utf-8')
        .split('\n')
        .filter((line) => line.trim())
    )
    expect(lines.length).toBeGreaterThan(3)
    for (const line of lines) {
      const { entryHash } = JSON.parse(line) as { entryHash: string }
      expect(entryHash).toMatch(/^[0-9a-f]{64}$/)
      expect(createHash('sha256').update(viaJq(line)).digest('hex')).toBe(entryHash)
    }
  })
})

// Export-entry golden vectors (#398). Two frozen literals: the pre-scope shape
// every legacy export entry hashes to, and the selection-scoped shape. The
// third assertion is the load-bearing one — a case-scoped entry built with the
// new fields left undefined canonicalizes to the PRE-SCOPE bytes, which is the
// writer-side half of backward verification: case exports keep producing
// entries byte-identical to entries already in the world.
describe('canonicalStringify export-entry golden vectors', () => {
  const GOLDEN_EXPORT_BODY = {
    // Deliberately listed in non-canonical order to exercise the sort.
    type: 'export',
    caseId: '0196f7a2-aaaa-bbbb-cccc-000000000002',
    timestamp: '2026-08-24T12:00:00.000Z',
    operatorId: 'op-1',
    operatorName: 'Casey Operator',
    toolVersion: '0.4.0',
    packageHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
    verificationResult: {
      overallValid: true,
      captureCount: 2,
      verifiedCount: 2,
      tamperedCount: 0,
      missingCount: 0
    },
    index: 7,
    prevHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    schemaVersion: 2
  }

  const GOLDEN_EXPORT_CANONICAL =
    '{"caseId":"0196f7a2-aaaa-bbbb-cccc-000000000002",' +
    '"index":7,' +
    '"operatorId":"op-1",' +
    '"operatorName":"Casey Operator",' +
    '"packageHash":"9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",' +
    '"prevHash":"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",' +
    '"schemaVersion":2,' +
    '"timestamp":"2026-08-24T12:00:00.000Z",' +
    '"toolVersion":"0.4.0",' +
    '"type":"export",' +
    '"verificationResult":{"captureCount":2,"missingCount":0,"overallValid":true,' +
    '"tamperedCount":0,"verifiedCount":2}}'

  const GOLDEN_SCOPED_EXPORT_CANONICAL =
    '{"captureIds":["0196f7a2-aaaa-bbbb-cccc-000000000010",' +
    '"0196f7a2-aaaa-bbbb-cccc-000000000011"],' +
    '"caseId":"0196f7a2-aaaa-bbbb-cccc-000000000002",' +
    '"index":7,' +
    '"operatorId":"op-1",' +
    '"operatorName":"Casey Operator",' +
    '"packageHash":"9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",' +
    '"prevHash":"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",' +
    '"schemaVersion":2,' +
    '"scope":"selection",' +
    '"timestamp":"2026-08-24T12:00:00.000Z",' +
    '"toolVersion":"0.4.0",' +
    '"type":"export",' +
    '"verificationResult":{"captureCount":2,"missingCount":0,"overallValid":true,' +
    '"tamperedCount":0,"verifiedCount":2}}'

  it('produces the frozen pre-scope canonical bytes for an export entry body', () => {
    expect(canonicalStringify(GOLDEN_EXPORT_BODY)).toBe(GOLDEN_EXPORT_CANONICAL)
  })

  it('produces the frozen canonical bytes for a selection-scoped export entry body', () => {
    expect(
      canonicalStringify({
        ...GOLDEN_EXPORT_BODY,
        scope: 'selection',
        captureIds: ['0196f7a2-aaaa-bbbb-cccc-000000000010', '0196f7a2-aaaa-bbbb-cccc-000000000011']
      })
    ).toBe(GOLDEN_SCOPED_EXPORT_CANONICAL)
  })

  it('drops undefined scope/captureIds without disturbing the pre-scope bytes', () => {
    expect(
      canonicalStringify({ ...GOLDEN_EXPORT_BODY, scope: undefined, captureIds: undefined })
    ).toBe(GOLDEN_EXPORT_CANONICAL)
  })
})
