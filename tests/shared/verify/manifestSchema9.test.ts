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
import { MANIFEST_FILENAME, MANIFEST_SCHEMA_VERSION } from '@shared/constants'
import { PACKAGE_ROOT_FILES } from '../../../src/packages/evidence-package-layout/index'
import { HAS_JQ } from '../../helpers/jq'
import { HAS_OPENSSL } from '../../helpers/openssl'
import { checkConformance } from '../../helpers/verifyConformance'
import { buildSignedChain } from '../../helpers/egressPackage'
import { engineFields, writeEnginePackage } from '../../helpers/captureEnginePackage'
import { LAUNCHED_CAPTURE_BODY, SCHEMA_2_CAPTURE_BODY } from '../../helpers/launchedBrowser'
import { COMPANION_CAPTURE_BODY } from '../../helpers/companion'
import { HIGHLIGHTS_CAPTURE_BODY, withHighlights } from '../../helpers/highlights'

// Known-answer tests for manifest schema 9: `inventory.screenshot.highlights`, which says that the
// picture shows the Case's Selector highlights (#2952). A verifier release learns it before any
// build writes it, so every entry here is written by hand. A schema-8 verifier meeting the value is
// in manifestSchema9TooOld.test.ts.
//
// If a frozen digest fails, the canonical body of an entry changed and every chain already written
// with it is now unverifiable: that is the finding, not the test.

const FROZEN_ENTRY_HASHES = {
  // Frozen by manifestSchema3, manifestSchema7 and manifestSchema8Companion, unchanged.
  capture: 'c993dd9744c9f98bc096939e5d37c7f5b0490b47098dd961a01def5cc2a68ebf',
  captureLaunched: '3cc1e37a10fa946a5723512a9fca4b6c09ef396ef11b13d28910c4105916eb8a',
  captureCompanion: 'fc171b3848558e2f6aad4cb2e57b57a59a52a0d77ea5bacb52a6d22091a060d4',
  // Frozen here, and reproduced outside this codebase by `jq -cS` and by Python's sorted-key JSON.
  captureHighlights: 'b568ca5ab4c7a8a6090f886142f65851ef5438b383ad37579c66fe44665d6c52'
}

const MESSAGE = 'a screenshot with highlights on a capture entry requires schemaVersion 9'

const entryHashOf = (body: Record<string, unknown>): string =>
  createHash('sha256').update(canonicalStringify(body)).digest('hex')

const parse = (body: Record<string, unknown>) =>
  ManifestEntrySchema.safeParse({ ...body, entryHash: 'f'.repeat(64) })

const verify = (lines: string[]) =>
  verifyManifestChainText(lines.join('\n') + '\n', { publicKeyPem: getPublicKeyPem() })

describe('manifest schema 9 - frozen entry hashes', () => {
  it('reads up to schema version 9', () => {
    expect(MANIFEST_SCHEMA_VERSION).toBe(9)
  })

  it('leaves the canonical hash of the frozen entries before it unchanged', () => {
    const before: Array<[Record<string, unknown>, string]> = [
      [SCHEMA_2_CAPTURE_BODY, FROZEN_ENTRY_HASHES.capture],
      [LAUNCHED_CAPTURE_BODY, FROZEN_ENTRY_HASHES.captureLaunched],
      [COMPANION_CAPTURE_BODY, FROZEN_ENTRY_HASHES.captureCompanion]
    ]
    for (const [body, digest] of before) {
      expect(entryHashOf(body)).toBe(digest)
      expect(parse(body).success).toBe(true)
    }
  })

  it('pins the canonical hash of an entry whose screenshot shows highlights', () => {
    expect(entryHashOf(HIGHLIGHTS_CAPTURE_BODY)).toBe(FROZEN_ENTRY_HASHES.captureHighlights)
    expect(parse(HIGHLIGHTS_CAPTURE_BODY).error?.issues).toBeUndefined()
  })

  it.skipIf(!HAS_JQ)('canonicalizes the same through the Verify Runbook jq recipe', () => {
    const line = JSON.stringify({
      ...HIGHLIGHTS_CAPTURE_BODY,
      entryHash: 'f'.repeat(64),
      signature: 'sig'
    })
    const viaJq = execFileSync('/bin/sh', ['-c', VERIFY_RECIPES.canonicalEntryBody], {
      input: line,
      encoding: 'utf-8'
    })
    expect(viaJq).toBe(canonicalStringify(HIGHLIGHTS_CAPTURE_BODY))
  })
})

describe('manifest schema 9 - the schema', () => {
  it('refuses the value under every lower stamp, with a message that names the version', () => {
    // From 7, which the launched method needs; the schemas below it refuse that too.
    for (const schemaVersion of [7, 8]) {
      const { error } = parse({ ...HIGHLIGHTS_CAPTURE_BODY, schemaVersion })
      expect(error?.issues.map(({ message, path }) => ({ message, path }))).toEqual([
        { message: MESSAGE, path: ['schemaVersion'] }
      ])
    }
    for (const schemaVersion of [2, 3, 4, 5, 6]) {
      const { error } = parse({ ...HIGHLIGHTS_CAPTURE_BODY, schemaVersion })
      expect(error?.issues.map(({ message }) => message)).toContain(MESSAGE)
    }
  })

  it.each([false, null, 'true', 1, 'yes'])('refuses %j as the value', (highlights) => {
    const { error } = parse(withHighlights(LAUNCHED_CAPTURE_BODY, highlights))
    expect(error?.issues.map(({ path }) => path)).toContainEqual([
      'inventory',
      'screenshot',
      'highlights'
    ])
  })

  it('refuses it on a screenshot recorded absent', () => {
    const inventory = {
      ...LAUNCHED_CAPTURE_BODY.inventory,
      screenshot: { present: false, reason: 'failed', highlights: true }
    }
    const { success } = parse({
      ...LAUNCHED_CAPTURE_BODY,
      inventory,
      screenshotHash: undefined,
      schemaVersion: 9
    })
    expect(success).toBe(false)
  })
})

describe('manifest schema 9 - the app verifier', () => {
  let caseDir: string

  beforeEach(() => {
    caseDir = mkdtempSync(join(tmpdir(), 'birdbrain-schema9-'))
    initManifest(caseDir)
  })

  afterEach(() => {
    rmSync(caseDir, { recursive: true, force: true })
  })

  it('verifies such an entry in a signed chain, and breaks the chain at an understamped one', () => {
    const chain = verify(buildSignedChain([SCHEMA_2_CAPTURE_BODY, HIGHLIGHTS_CAPTURE_BODY]))
    expect(chain.reason).toBeUndefined()
    expect(chain.valid).toBe(true)

    const understamped = { ...HIGHLIGHTS_CAPTURE_BODY, schemaVersion: 8 }
    const broken = verify(buildSignedChain([SCHEMA_2_CAPTURE_BODY, understamped]))
    expect(broken).toMatchObject({ valid: false, brokenAt: 1 })
    expect(broken.unsupported).toBeUndefined()
  })

  it('stamps 9 on an entry that carries it, and what it stamped before on one that does not', () => {
    // What a writer passes: the body without what the append adds.
    const added = { index: undefined, prevHash: undefined, schemaVersion: undefined }
    for (const body of [LAUNCHED_CAPTURE_BODY, HIGHLIGHTS_CAPTURE_BODY]) {
      appendManifestEntry(caseDir, { ...body, ...added } as unknown as ManifestEntryInput)
    }
    const stamps = readFileSync(join(caseDir, MANIFEST_FILENAME), 'utf-8')
      .trim()
      .split('\n')
      .map((line) => (JSON.parse(line) as { schemaVersion: number }).schemaVersion)
    expect(stamps).toEqual([7, 9])
    expect(verifyManifestChain(caseDir)).toMatchObject({ valid: true })
  })
})

describe('manifest schema 9 - the package verifier and verify.sh', () => {
  let pkgDir: string

  beforeEach(() => {
    pkgDir = mkdtempSync(join(tmpdir(), 'birdbrain-schema9-pkg-'))
  })

  afterEach(() => {
    rmSync(pkgDir, { recursive: true, force: true })
  })

  it('passes a package holding such an entry', () => {
    writeEnginePackage(pkgDir, withHighlights(engineFields()), 9)
    const result = verifyEvidencePackage(pkgDir)
    expect(result.checks.filter((check) => check.status === 'fail')).toEqual([])
    expect(result.pass).toBe(true)
  })

  // 60 s: a verify.sh run can cross the 15 s default when agent sessions share the cores.
  it.skipIf(!HAS_JQ || !HAS_OPENSSL)(
    'passes verify.sh and Package Verification alike',
    () => {
      writeEnginePackage(pkgDir, withHighlights(engineFields()), 9, { indexArtifacts: true })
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
