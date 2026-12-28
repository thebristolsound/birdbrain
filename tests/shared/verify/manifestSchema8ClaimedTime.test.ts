import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createHash } from 'crypto'
import { execFileSync } from 'child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { appendManifestEntry, initManifest, verifyManifestChain } from '@main/services/manifest'
import type { ManifestEntryInput } from '@main/services/manifest'
import { getPublicKeyPem } from '@main/services/signingKey'
import { VERIFY_RECIPES } from '@main/services/verifyProcedure'
import { VERIFY_SCRIPT } from '@main/services/verifyScript'
import { canonicalStringify, verifyManifestChainText } from '@shared/verify'
import { verifyEvidencePackage } from '@shared/verify/evidencePackage'
import { ManifestEntrySchema } from '@shared/schemas'
import { MANIFEST_FILENAME } from '@shared/constants'
import { PACKAGE_ROOT_FILES } from '../../../src/packages/evidence-package-layout/index'
import { HAS_JQ } from '../../helpers/jq'
import { HAS_OPENSSL } from '../../helpers/openssl'
import { checkConformance } from '../../helpers/verifyConformance'
import { buildSignedChain } from '../../helpers/egressPackage'
import { writeEnginePackage } from '../../helpers/captureEnginePackage'
import {
  LAUNCHED_CAPTURE_BODY,
  SCHEMA_2_CAPTURE_BODY,
  launchedFields
} from '../../helpers/launchedBrowser'

// Known-answer tests for the claimed capture time on a `capture` entry
// (`claimedTimestamp`, #2704), which joins manifest schema 8. A verifier
// release learns the field before any build writes it (#931), so nothing in the
// app writes it yet and every entry here is written by hand. The answers
// frozen here:
//   1. a capture entry without the field keeps the digest
//      manifestSchema7.test.ts froze, and one carrying it hashes to a frozen
//      digest, the same through canonicalStringify and the Verify Runbook's
//      `jq -cS` recipe;
//   2. the schema accepts any non-empty string at 8, a value that is no time
//      included, and refuses the field under every stamp below 8;
//   3. the writer stamps 8 exactly when an entry carries the field;
//   4. the app verifier, the package verifier and verify.sh verify such an
//      entry.
// A schema-7 verifier meeting the field is in
// manifestSchema8ClaimedTimeTooOld.test.ts.
//
// If a frozen digest fails, the canonical body of an entry changed and every
// chain already written with it is now unverifiable: that is the finding, not
// the test.

const CLAIMED = '2026-06-01T11:59:58.000Z'

// The field is a claim, so each of these is one the schema has to carry.
const CLAIMS = [CLAIMED, '1999-01-01T00:00:00Z', 'banana']

const FROZEN_ENTRY_HASHES = {
  // Frozen by manifestSchema7.test.ts, unchanged.
  captureLaunched: '3cc1e37a10fa946a5723512a9fca4b6c09ef396ef11b13d28910c4105916eb8a',
  // Frozen here, and reproduced outside this codebase by `jq -cS` and by
  // Python's sorted-key JSON.
  captureClaimedTime: '3d5b352e33f9856a1706651555dd1c98f146f79531fd8a372eddd8f9c1efb94a'
}

const CLAIMED_TIME_MESSAGE = 'the claimed capture time on a capture entry requires schemaVersion 8'

const CLAIMED_CAPTURE_BODY = {
  ...SCHEMA_2_CAPTURE_BODY,
  claimedTimestamp: CLAIMED,
  schemaVersion: 8
}

function entryHashOf(body: Record<string, unknown>): string {
  return createHash('sha256').update(canonicalStringify(body)).digest('hex')
}

function parse(body: Record<string, unknown>) {
  return ManifestEntrySchema.safeParse({ ...body, entryHash: 'f'.repeat(64) })
}

function messages(body: Record<string, unknown>): string[] {
  return parse(body).error?.issues.map((issue) => issue.message) ?? []
}

function verify(lines: string[]) {
  return verifyManifestChainText(lines.join('\n') + '\n', { publicKeyPem: getPublicKeyPem() })
}

describe('claimed capture time - frozen entry hashes', () => {
  it('leaves the canonical hash of an entry without it unchanged', () => {
    expect(entryHashOf(LAUNCHED_CAPTURE_BODY)).toBe(FROZEN_ENTRY_HASHES.captureLaunched)
    expect(parse(LAUNCHED_CAPTURE_BODY).success).toBe(true)
  })

  it('pins the canonical hash of an entry carrying it', () => {
    expect(entryHashOf(CLAIMED_CAPTURE_BODY)).toBe(FROZEN_ENTRY_HASHES.captureClaimedTime)
    expect(parse(CLAIMED_CAPTURE_BODY).success).toBe(true)
  })

  it.skipIf(!HAS_JQ)('canonicalizes the same through the Verify Runbook jq -cS recipe', () => {
    const line = JSON.stringify({
      ...CLAIMED_CAPTURE_BODY,
      entryHash: 'f'.repeat(64),
      signature: 'sig'
    })
    const viaJq = execFileSync('/bin/sh', ['-c', VERIFY_RECIPES.canonicalEntryBody], {
      input: line,
      encoding: 'utf-8'
    })
    expect(viaJq).toBe(canonicalStringify(CLAIMED_CAPTURE_BODY))
  })
})

describe('claimed capture time - the schema', () => {
  it.each(CLAIMS)('admits %s at 8', (claimedTimestamp) => {
    expect(parse({ ...CLAIMED_CAPTURE_BODY, claimedTimestamp }).error?.issues).toBeUndefined()
  })

  it('refuses an empty string and a value that is no string', () => {
    for (const claimedTimestamp of ['', null, true, 1780315198000, {}]) {
      const result = parse({ ...CLAIMED_CAPTURE_BODY, claimedTimestamp })
      expect(result.success, JSON.stringify(claimedTimestamp)).toBe(false)
      expect(result.error?.issues.map((issue) => issue.path)).toContainEqual(['claimedTimestamp'])
    }
  })

  it('refuses the field under every stamp below 8, with a named error', () => {
    for (const claimedTimestamp of CLAIMS) {
      for (const schemaVersion of [2, 3, 4, 5, 6, 7]) {
        const body = { ...SCHEMA_2_CAPTURE_BODY, claimedTimestamp, schemaVersion }
        expect(messages(body), `${claimedTimestamp} at ${schemaVersion}`).toEqual([
          CLAIMED_TIME_MESSAGE
        ])
      }
    }
  })

  it('reports a signed chain holding the field under a stamp of 7 as broken there', () => {
    const understamped = { ...CLAIMED_CAPTURE_BODY, schemaVersion: 7 }
    const result = verify(buildSignedChain([SCHEMA_2_CAPTURE_BODY, understamped]))
    expect(result.valid).toBe(false)
    expect(result.unsupported).toBeUndefined()
    expect(result.brokenAt).toBe(1)
  })

  it('reports a chain whose claimed time was edited after signing as broken there', () => {
    const lines = buildSignedChain([SCHEMA_2_CAPTURE_BODY, CLAIMED_CAPTURE_BODY])
    expect(verify(lines).valid).toBe(true)
    const edited = verify([lines[0], lines[1].replace(CLAIMED, '2026-06-01T10:00:00.000Z')])
    expect(edited.valid).toBe(false)
    expect(edited.unsupported).toBeUndefined()
    expect(edited.brokenAt).toBe(1)
  })
})

describe('claimed capture time - the app verifier', () => {
  let caseDir: string

  beforeEach(() => {
    caseDir = mkdtempSync(join(tmpdir(), 'birdbrain-claimed-time-'))
    initManifest(caseDir)
  })

  afterEach(() => {
    rmSync(caseDir, { recursive: true, force: true })
  })

  const capture = (fields: Record<string, unknown> = {}) =>
    ({
      type: 'capture',
      captureId: 'cap',
      caseId: SCHEMA_2_CAPTURE_BODY.caseId,
      url: 'https://example.com/page',
      timestamp: '2026-12-01T12:00:00.000Z',
      contentHash: 'a'.repeat(64),
      screenshotHash: 'b'.repeat(64),
      sizeBytes: 10,
      operatorId: 'op-1',
      operatorName: 'Casey Operator',
      toolVersion: '0.4.0',
      ...fields
    }) as ManifestEntryInput

  it('stamps 8 on an entry carrying the field and what it stamps today without it', () => {
    const entries: Array<[ManifestEntryInput, number]> = [
      [capture(), 2],
      [capture({ method: 'extension', exhibitNumber: 3 }), 3],
      [capture(launchedFields()), 7],
      ...CLAIMS.map((claimedTimestamp): [ManifestEntryInput, number] => [
        capture({ claimedTimestamp }),
        8
      ]),
      // Over every lower field stamp.
      [capture({ ...launchedFields(), exhibitNumber: 2, claimedTimestamp: CLAIMED }), 8]
    ]
    for (const [entry] of entries) appendManifestEntry(caseDir, entry)

    const written = readFileSync(join(caseDir, MANIFEST_FILENAME), 'utf-8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { schemaVersion: number; claimedTimestamp?: string })
    expect(written.map((entry) => entry.schemaVersion)).toEqual(entries.map(([, stamp]) => stamp))
    expect(written.map((entry) => entry.claimedTimestamp)).toEqual([
      undefined,
      undefined,
      undefined,
      ...CLAIMS,
      CLAIMED
    ])

    const result = verifyManifestChain(caseDir)
    expect(result.reason).toBeUndefined()
    expect(result.valid).toBe(true)
  })
})

describe('claimed capture time - the package verifier and verify.sh', () => {
  let pkgDir: string

  beforeEach(() => {
    pkgDir = mkdtempSync(join(tmpdir(), 'birdbrain-claimed-time-pkg-'))
  })

  afterEach(() => {
    rmSync(pkgDir, { recursive: true, force: true })
  })

  const chainRow = (result: ReturnType<typeof verifyEvidencePackage>) =>
    result.checks.find((check) => check.name === 'manifest chain')

  it.each(CLAIMS)('passes a package holding an entry that claims %s', (claimedTimestamp) => {
    writeEnginePackage(pkgDir, launchedFields({ claimedTimestamp }), 8)
    const result = verifyEvidencePackage(pkgDir)
    expect(result.checks.filter((check) => check.status === 'fail')).toEqual([])
    expect(result.pass).toBe(true)
    expect(chainRow(result)?.status).toBe('pass')
  })

  it('fails the chain of a package whose entry claims an empty time', () => {
    writeEnginePackage(pkgDir, launchedFields({ claimedTimestamp: '' }), 8)
    const result = verifyEvidencePackage(pkgDir)
    expect(result.pass).toBe(false)
    expect(chainRow(result)?.status).toBe('fail')
  })

  // 60 s: a verify.sh run can cross the 15 s default when agent sessions share the cores.
  it.skipIf(!HAS_JQ || !HAS_OPENSSL)(
    'passes verify.sh and Package Verification alike on an entry carrying the field',
    () => {
      writeEnginePackage(pkgDir, launchedFields({ claimedTimestamp: 'banana' }), 8, {
        indexArtifacts: true
      })
      writeFileSync(join(pkgDir, PACKAGE_ROOT_FILES.verifyScript), VERIFY_SCRIPT, 'utf-8')
      const result = checkConformance(pkgDir)
      expect({ binary: result.binary, script: result.script }, result.scriptOutput).toEqual({
        binary: 'pass',
        script: 'pass'
      })
    },
    60_000
  )
})
