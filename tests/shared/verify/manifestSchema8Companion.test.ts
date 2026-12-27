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
import { CAPTURE_METHODS, SCREENSHOT_ABSENCE_REASONS } from '@shared/types'
import {
  PACKAGE_ROOT_FILES,
  screenshotPath
} from '../../../src/packages/evidence-package-layout/index'
import { HAS_JQ } from '../../helpers/jq'
import { HAS_OPENSSL } from '../../helpers/openssl'
import { checkConformance } from '../../helpers/verifyConformance'
import { buildSignedChain } from '../../helpers/egressPackage'
import {
  ENGINE_CAPTURE_ID,
  ENGINE_HASHES,
  ENGINE_INVENTORY,
  writeEnginePackage
} from '../../helpers/captureEnginePackage'
import {
  LAUNCHED_CAPTURE_BODY,
  PASSIVE_CAPTURE_BODY,
  SCHEMA_2_CAPTURE_BODY,
  SCHEMA_6_ENGINE_BODY
} from '../../helpers/launchedBrowser'
import {
  COMPANION_CAPTURE_BODY,
  COMPANION_FORMS,
  COMPANION_SCROLL_TO_LOAD,
  SCREENSHOT_FAILED,
  SCREENSHOT_TURNED_OFF,
  SCROLL_NOT_REQUESTED,
  companionFields,
  companionFieldsWithout,
  reExportedCompanionChain
} from '../../helpers/companion'

// Known-answer tests for the companion values of manifest schema 8
// (docs/specs/2026-10-17-capture-engine-companion-design.md, D8, D9 and D17,
// with the maintainer's two rulings of 2026-12-09 on #2378): the `companion`
// Capture Method, the screenshot recorded absent as `failed` or `turned-off`,
// and Scroll-to-load recorded as not requested. A verifier release learns them
// before any build writes them, so nothing in the app writes them yet and every
// entry here is written by hand. The answers frozen here:
//   1. every frozen schema-2 to schema-8 body hashes to the digest an earlier
//      test froze, and one entry carrying every companion value hashes to one
//      frozen digest, the same through canonicalStringify and the Verify
//      Runbook's `jq -cS` recipe;
//   2. the schema accepts each value at 8, refuses each under a stamp of 7,
//      and refuses a method or screenshot reason outside its list, a screenshot
//      hash that contradicts the inventory, and a `companion` entry that says
//      the scroll lock was lifted;
//   3. the writer stamps 8 exactly when an entry carries a companion value;
//   4. the app verifier, the package verifier and verify.sh verify such an
//      entry, and the first two refuse a lifted scroll lock.
// A schema-7 verifier meeting the values is in
// manifestSchema8CompanionTooOld.test.ts.
//
// If a frozen digest fails, the canonical body of an entry changed and every
// chain already written with it is now unverifiable: that is the finding, not
// the test.

const FROZEN_ENTRY_HASHES = {
  // Frozen by manifestSchema3, manifestSchema6, manifestSchema7 and
  // manifestSchema8, unchanged.
  capture: 'c993dd9744c9f98bc096939e5d37c7f5b0490b47098dd961a01def5cc2a68ebf',
  captureEngine: '15c08b9de3895cb309ac1306848140d90505f57ac2dc3c0b48d1916082b48e25',
  captureLaunched: '3cc1e37a10fa946a5723512a9fca4b6c09ef396ef11b13d28910c4105916eb8a',
  capturePassive: 'c34af9370259363616e0b17f7f57897ba8f6f8d7563a5154b437d1aefe82511a',
  capturePortMode: '6eca68109687123c72bd528a2b3626eb160cc4d3bcffae49db3b8c4cf0221524',
  // Frozen here, and reproduced outside this codebase by `jq -cS` and by
  // Python's sorted-key JSON.
  captureCompanion: 'fc171b3848558e2f6aad4cb2e57b57a59a52a0d77ea5bacb52a6d22091a060d4'
}

const COMPANION_MESSAGE = 'the companion values on a capture entry require schemaVersion 8'
const SCROLL_LOCK_MESSAGE =
  'method `companion` requires `scrollToLoad.scrollLockLifted` to be false'
const NOT_REQUESTED_LOCK_MESSAGE = '`scrollLockLifted` requires `requested` to be true'

// The launched entry taken in port mode that manifestSchema8.test.ts freezes.
const PORT_MODE_CAPTURE_BODY = {
  ...LAUNCHED_CAPTURE_BODY,
  browserConnection: 'port',
  schemaVersion: 8
}

const LOCK_LIFTED: Array<[string, Record<string, unknown>]> = [
  ['requested', { ...COMPANION_SCROLL_TO_LOAD, scrollLockLifted: true }],
  ['not requested', { ...SCROLL_NOT_REQUESTED, scrollLockLifted: true }]
]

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

// A frozen-shape body carrying `fields`, stamped 8.
const atEight = (fields: Record<string, unknown>): Record<string, unknown> => ({
  ...SCHEMA_2_CAPTURE_BODY,
  ...fields,
  schemaVersion: 8
})

describe('manifest schema 8, companion values - frozen entry hashes', () => {
  it('reads up to schema version 8', () => {
    expect(MANIFEST_SCHEMA_VERSION).toBe(8)
  })

  it('leaves the canonical hash of every frozen entry before them unchanged', () => {
    const before: Array<[Record<string, unknown>, string]> = [
      [SCHEMA_2_CAPTURE_BODY, FROZEN_ENTRY_HASHES.capture],
      [SCHEMA_6_ENGINE_BODY, FROZEN_ENTRY_HASHES.captureEngine],
      [LAUNCHED_CAPTURE_BODY, FROZEN_ENTRY_HASHES.captureLaunched],
      [PASSIVE_CAPTURE_BODY, FROZEN_ENTRY_HASHES.capturePassive],
      [PORT_MODE_CAPTURE_BODY, FROZEN_ENTRY_HASHES.capturePortMode]
    ]
    for (const [body, digest] of before) {
      expect(entryHashOf(body)).toBe(digest)
      expect(parse(body).success).toBe(true)
    }
  })

  it('pins the canonical hash of a companion entry carrying every companion value', () => {
    expect(COMPANION_CAPTURE_BODY).toMatchObject({
      method: 'companion',
      inventory: { screenshot: { present: false, reason: 'turned-off' } },
      scrollToLoad: { requested: false, ran: false, scrollLockLifted: false }
    })
    expect(COMPANION_CAPTURE_BODY).not.toHaveProperty('screenshotHash')
    expect(entryHashOf(COMPANION_CAPTURE_BODY)).toBe(FROZEN_ENTRY_HASHES.captureCompanion)
    expect(parse(COMPANION_CAPTURE_BODY).success).toBe(true)
  })

  it.skipIf(!HAS_JQ)('canonicalizes the same through the Verify Runbook jq -cS recipe', () => {
    const line = JSON.stringify({
      ...COMPANION_CAPTURE_BODY,
      entryHash: 'f'.repeat(64),
      signature: 'sig'
    })
    const viaJq = execFileSync('/bin/sh', ['-c', VERIFY_RECIPES.canonicalEntryBody], {
      input: line,
      encoding: 'utf-8'
    })
    expect(viaJq).toBe(canonicalStringify(COMPANION_CAPTURE_BODY))
  })
})

describe('manifest schema 8, companion values - the schema', () => {
  it('admits companion as the sixth Capture Method, and two screenshot reasons', () => {
    expect(CAPTURE_METHODS).toEqual([
      'extension',
      'background',
      'duplicate',
      'launched',
      'launched-passive',
      'companion'
    ])
    expect(SCREENSHOT_ABSENCE_REASONS).toEqual(['failed', 'turned-off'])
  })

  it.each(COMPANION_FORMS)('accepts a companion entry with %s at 8', (_label, fields) => {
    expect(parse(atEight(fields)).error?.issues).toBeUndefined()
  })

  it('refuses each companion value under a stamp of 7, with a named error', () => {
    const withoutScreenshot = (screenshot: object): Record<string, unknown> => ({
      ...SCHEMA_6_ENGINE_BODY,
      inventory: { ...ENGINE_INVENTORY, screenshot },
      screenshotHash: undefined
    })
    const values: Array<[string, Record<string, unknown>]> = [
      ['method companion', { ...SCHEMA_2_CAPTURE_BODY, method: 'companion' }],
      ['a screenshot absent as failed', withoutScreenshot(SCREENSHOT_FAILED)],
      ['a screenshot absent as turned-off', withoutScreenshot(SCREENSHOT_TURNED_OFF)],
      [
        'Scroll-to-load not requested',
        { ...SCHEMA_6_ENGINE_BODY, scrollToLoad: SCROLL_NOT_REQUESTED }
      ],
      ['every value at once', COMPANION_CAPTURE_BODY]
    ]
    for (const [label, body] of values) {
      expect(messages({ ...body, schemaVersion: 7 }), label).toEqual([COMPANION_MESSAGE])
      expect(parse({ ...body, schemaVersion: 8 }).error?.issues, label).toBeUndefined()
    }
  })

  it('refuses the companion method under every stamp below 8', () => {
    for (const schemaVersion of [2, 3, 4, 5, 6, 7]) {
      const body = { ...SCHEMA_2_CAPTURE_BODY, method: 'companion', schemaVersion }
      expect(messages(body), `${schemaVersion}`).toEqual([COMPANION_MESSAGE])
    }
  })

  it('refuses a screenshot hash beside an absent screenshot, and a present one without it', () => {
    for (const screenshot of [SCREENSHOT_FAILED, SCREENSHOT_TURNED_OFF]) {
      const body = atEight({
        ...companionFieldsWithout(screenshot),
        screenshotHash: ENGINE_HASHES.screenshot
      })
      expect(messages(body), JSON.stringify(screenshot)).toEqual([
        '`screenshotHash` requires `inventory.screenshot.present` to be true'
      ])
    }
    const presentWithoutHash = atEight(companionFields({ screenshotHash: undefined }))
    expect(messages(presentWithoutHash)).toEqual(['`inventory` requires `screenshotHash`'])
  })

  it('refuses a method outside the list at 8', () => {
    for (const method of ['Companion', 'companion-relay', 'persona-window', '']) {
      const result = parse(atEight(companionFields({ method })))
      expect(result.success, method).toBe(false)
      expect(result.error?.issues.map((issue) => issue.path)).toContainEqual(['method'])
    }
  })

  it('refuses a screenshot absence reason outside the list at 8', () => {
    const reasons = ['not-taken', 'not-taken-passive', 'page-not-recorded', 'Turned-off', '']
    for (const reason of reasons) {
      const result = parse(atEight(companionFieldsWithout({ present: false, reason })))
      expect(result.success, reason).toBe(false)
      expect(result.error?.issues.map((issue) => issue.path)).toContainEqual([
        'inventory',
        'screenshot',
        'reason'
      ])
    }
    // An absent part with no reason, or with the present part's keys, is not an absent part.
    for (const screenshot of [
      { present: false },
      { ...ENGINE_INVENTORY.screenshot, present: false, reason: 'failed' }
    ]) {
      expect(parse(atEight(companionFieldsWithout(screenshot))).success).toBe(false)
    }
  })

  it('refuses a Scroll-to-load record that was not requested but ran, or names an end', () => {
    const ran = { ...SCROLL_NOT_REQUESTED, ran: true }
    expect(messages(atEight(companionFields({ scrollToLoad: ran })))).toEqual([
      '`ran` requires `requested` to be true'
    ])
    for (const extra of [{ outcome: 'nothing-to-scroll' }, { endHeight: 900 }]) {
      const scrollToLoad = { ...SCROLL_NOT_REQUESTED, ...extra }
      expect(messages(atEight(companionFields({ scrollToLoad }))), JSON.stringify(extra)).toEqual([
        '`outcome` and `endHeight` require `ran` to be true'
      ])
    }
  })

  it.each(LOCK_LIFTED)(
    'refuses a companion entry whose scroll lock was lifted, Scroll-to-load %s',
    (_label, scrollToLoad) => {
      const result = parse(atEight(companionFields({ scrollToLoad })))
      const path = ['scrollToLoad', 'scrollLockLifted']
      // The record's own rule (#2470) refuses the second case too, beside the method's.
      const expected = scrollToLoad.requested
        ? [SCROLL_LOCK_MESSAGE]
        : [NOT_REQUESTED_LOCK_MESSAGE, SCROLL_LOCK_MESSAGE]
      expect(
        result.error?.issues.map((issue) => ({ message: issue.message, path: issue.path }))
      ).toEqual(expected.map((message) => ({ message, path })))
    }
  )

  it('reports a signed chain holding an unknown method at 8 as broken there', () => {
    const unknown = { ...COMPANION_CAPTURE_BODY, method: 'companion-relay' }
    const result = verify(buildSignedChain([SCHEMA_2_CAPTURE_BODY, unknown]))
    expect(result.valid).toBe(false)
    expect(result.unsupported).toBeUndefined()
    expect(result.brokenAt).toBe(1)
    expect(result.reason).toBe('Invalid entry shape')
  })

  it('reports a signed chain holding a companion value under a stamp of 7 as broken there', () => {
    const understamped = { ...COMPANION_CAPTURE_BODY, schemaVersion: 7 }
    const result = verify(buildSignedChain([SCHEMA_2_CAPTURE_BODY, understamped]))
    expect(result.valid).toBe(false)
    expect(result.unsupported).toBeUndefined()
    expect(result.brokenAt).toBe(1)
  })
})

describe('manifest schema 8, companion values - the app verifier', () => {
  let caseDir: string

  beforeEach(() => {
    caseDir = mkdtempSync(join(tmpdir(), 'birdbrain-schema8-companion-'))
    initManifest(caseDir)
  })

  afterEach(() => {
    rmSync(caseDir, { recursive: true, force: true })
  })

  const OPERATOR = { operatorId: 'op-1', operatorName: 'Casey Operator', toolVersion: '0.4.0' }

  const capture = (fields: Record<string, unknown> = {}) =>
    ({
      type: 'capture',
      captureId: 'cap',
      caseId: SCHEMA_2_CAPTURE_BODY.caseId,
      url: 'https://example.com/page',
      timestamp: '2026-12-09T12:00:00.000Z',
      contentHash: 'a'.repeat(64),
      screenshotHash: 'b'.repeat(64),
      sizeBytes: 10,
      ...OPERATOR,
      ...fields
    }) as ManifestEntryInput

  const lines = (): Array<Record<string, unknown>> =>
    readFileSync(join(caseDir, MANIFEST_FILENAME), 'utf-8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>)

  it('verifies the frozen companion entry in a signed chain', () => {
    const result = verify(buildSignedChain([SCHEMA_2_CAPTURE_BODY, COMPANION_CAPTURE_BODY]))
    expect(result.reason).toBeUndefined()
    expect(result.valid).toBe(true)
  })

  it('verifies a companion entry another member signed, before an import that carries its key', () => {
    const result = verify(reExportedCompanionChain())
    expect(result.reason).toBeUndefined()
    expect(result.valid).toBe(true)
  })

  it('stamps 8 on an entry carrying any one companion value, and verifies each', () => {
    const withoutScreenshot = (screenshot: object) => ({
      inventory: { ...ENGINE_INVENTORY, screenshot },
      screenshotHash: undefined,
      transactionRecordHash: ENGINE_HASHES.transactionRecord,
      pdfHash: ENGINE_HASHES.pdf
    })
    const carrying: ManifestEntryInput[] = [
      capture({ method: 'companion' }),
      capture(withoutScreenshot(SCREENSHOT_FAILED)),
      capture(withoutScreenshot(SCREENSHOT_TURNED_OFF)),
      capture({ scrollToLoad: SCROLL_NOT_REQUESTED }),
      // A Duplicate re-anchors its source's inventory and Scroll-to-load record.
      capture({
        method: 'duplicate',
        duplicateOfCaptureId: 'src',
        duplicatedAt: '2026-12-09T12:30:00.000Z',
        ...withoutScreenshot(SCREENSHOT_TURNED_OFF),
        scrollToLoad: SCROLL_NOT_REQUESTED
      }),
      ...COMPANION_FORMS.map(([, fields]) => capture(fields))
    ]
    for (const entry of carrying) appendManifestEntry(caseDir, entry)
    expect(lines().map(({ schemaVersion }) => schemaVersion)).toEqual(carrying.map(() => 8))
    const result = verifyManifestChain(caseDir)
    expect(result.reason).toBeUndefined()
    expect(result.valid).toBe(true)
  })

  it('writes no screenshot hash on an entry whose screenshot is absent', () => {
    appendManifestEntry(caseDir, capture(companionFieldsWithout(SCREENSHOT_FAILED)))
    const [written] = lines()
    expect(written).not.toHaveProperty('screenshotHash')
    const result = verifyManifestChain(caseDir)
    expect(result.valid).toBe(true)
    expect(result.captureEntriesByIndex.get(0)?.screenshotHash).toBeUndefined()
  })

  it.each(LOCK_LIFTED)(
    'reports a companion entry whose scroll lock was lifted, Scroll-to-load %s, as broken',
    (_label, scrollToLoad) => {
      appendManifestEntry(caseDir, capture())
      appendManifestEntry(caseDir, capture(companionFields({ scrollToLoad })))
      expect(lines()[1].schemaVersion).toBe(8)
      const result = verifyManifestChain(caseDir)
      expect(result.valid).toBe(false)
      expect(result.unsupported).toBeUndefined()
      expect(result.brokenAt).toBe(1)
      expect(result.reason).toBe('Invalid entry shape')
    }
  )
})

describe('manifest schema 8, companion values - the package verifier and verify.sh', () => {
  let pkgDir: string

  beforeEach(() => {
    pkgDir = mkdtempSync(join(tmpdir(), 'birdbrain-schema8-companion-pkg-'))
  })

  afterEach(() => {
    rmSync(pkgDir, { recursive: true, force: true })
  })

  const row = (result: ReturnType<typeof verifyEvidencePackage>, name: string) =>
    result.checks.find((check) => check.name === name)

  it.each(COMPANION_FORMS)('passes a package holding a companion entry with %s', (_l, fields) => {
    writeEnginePackage(pkgDir, fields, 8)
    // An absent screenshot leaves no file to package.
    if (fields.screenshotHash === undefined && 'screenshotHash' in fields) {
      rmSync(join(pkgDir, screenshotPath(ENGINE_HASHES.screenshot)))
    }
    const result = verifyEvidencePackage(pkgDir)
    expect(result.checks.filter((check) => check.status === 'fail')).toEqual([])
    expect(result.pass).toBe(true)
    expect(row(result, 'manifest chain')?.status).toBe('pass')
  })

  it('reports the screenshot of an entry that records it absent as skipped, not failed', () => {
    writeEnginePackage(pkgDir, companionFieldsWithout(SCREENSHOT_TURNED_OFF), 8)
    rmSync(join(pkgDir, screenshotPath(ENGINE_HASHES.screenshot)))
    const result = verifyEvidencePackage(pkgDir)
    expect(row(result, `capture ${ENGINE_CAPTURE_ID} screenshot`)?.status).toBe('skip')
    expect(result.pass).toBe(true)
  })

  it.each(LOCK_LIFTED)(
    'fails the chain of a package whose companion entry lifted the lock, Scroll-to-load %s',
    (_label, scrollToLoad) => {
      writeEnginePackage(pkgDir, companionFields({ scrollToLoad }), 8)
      const result = verifyEvidencePackage(pkgDir)
      expect(result.pass).toBe(false)
      expect(row(result, 'manifest chain')?.status).toBe('fail')
    }
  )

  // 60 s: a verify.sh run can cross the 15 s default when agent sessions share the cores.
  it.skipIf(!HAS_JQ || !HAS_OPENSSL)(
    'passes verify.sh and Package Verification alike on an entry carrying every value',
    () => {
      const fields = {
        ...companionFieldsWithout(SCREENSHOT_TURNED_OFF),
        scrollToLoad: SCROLL_NOT_REQUESTED
      }
      writeEnginePackage(pkgDir, fields, 8, { indexArtifacts: true })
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
