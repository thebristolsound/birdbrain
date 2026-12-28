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
import { BROWSER_CONNECTIONS, CAPTURE_METHODS, type CaptureMethod } from '@shared/types'
import { PACKAGE_ROOT_FILES } from '../../../src/packages/evidence-package-layout/index'
import { HAS_JQ } from '../../helpers/jq'
import { HAS_OPENSSL } from '../../helpers/openssl'
import { checkConformance } from '../../helpers/verifyConformance'
import { buildSignedChain } from '../../helpers/egressPackage'
import { engineFields, writeEnginePackage } from '../../helpers/captureEnginePackage'
import {
  LAUNCHED_CAPTURE_BODY,
  PASSIVE_CAPTURE_BODY,
  SCHEMA_2_CAPTURE_BODY,
  SCHEMA_6_ENGINE_BODY,
  launchedFields
} from '../../helpers/launchedBrowser'
import { SCROLL_NOT_REQUESTED } from '../../helpers/companion'

// Known-answer tests for manifest schema 8: the browser connection on a
// `capture` entry, `pipe` or `port` (ADR-0034, amended 2026-12-01). A verifier
// release learns the field before any build writes it, so nothing in the app
// writes it yet and every entry here is written by hand. The answers frozen
// here:
//   1. the schema-7 bodies hash to the digests manifestSchema7.test.ts froze,
//      and an entry carrying the field hashes to one frozen digest, the same
//      through canonicalStringify and the Verify Runbook's `jq -cS` recipe;
//   2. the schema accepts each value at 8, refuses it under every stamp below
//      8, and refuses a value outside the list;
//   3. the writer stamps 8 exactly when an entry carries the field;
//   4. the app verifier, the package verifier and verify.sh verify such an
//      entry;
//   5. a Scroll-to-load record that was not requested but lifted a scroll lock
//      is refused under every Capture Method (#2470).
// A schema-7 verifier meeting the field is in manifestSchema8TooOld.test.ts.
//
// If a frozen digest fails, the canonical body of an entry changed and every
// chain already written with it is now unverifiable: that is the finding, not
// the test.

const FROZEN_ENTRY_HASHES = {
  // Frozen by manifestSchema7.test.ts, unchanged.
  captureLaunched: '3cc1e37a10fa946a5723512a9fca4b6c09ef396ef11b13d28910c4105916eb8a',
  capturePassive: 'c34af9370259363616e0b17f7f57897ba8f6f8d7563a5154b437d1aefe82511a',
  // Frozen here, and reproduced outside this codebase by `jq -cS` and by
  // Python's sorted-key JSON.
  capturePortMode: '6eca68109687123c72bd528a2b3626eb160cc4d3bcffae49db3b8c4cf0221524'
}

const CONNECTION_MESSAGE = 'the browser connection on a capture entry requires schemaVersion 8'

// The frozen launched entry taken in port mode, stamped 8.
const PORT_MODE_CAPTURE_BODY = {
  ...LAUNCHED_CAPTURE_BODY,
  browserConnection: 'port',
  schemaVersion: 8
}

const LIFTED_NOT_REQUESTED = { ...SCROLL_NOT_REQUESTED, scrollLockLifted: true }
const LIFTED_NOT_RUN = { requested: true, ran: false, scrollLockLifted: true }
const NOT_REQUESTED_LOCK_MESSAGE = '`scrollLockLifted` requires `requested` to be true'

// `companion` has its own rule on the lock, in manifestSchema8Companion.test.ts.
const OTHER_METHODS = CAPTURE_METHODS.filter(
  (method): method is Exclude<CaptureMethod, 'companion'> => method !== 'companion'
)

// What each method's entry needs beside the record, so nothing else is refused.
const METHOD_BODIES: Record<(typeof OTHER_METHODS)[number], Record<string, unknown>> = {
  extension: { ...SCHEMA_6_ENGINE_BODY, method: 'extension' },
  background: { ...SCHEMA_6_ENGINE_BODY, method: 'background' },
  duplicate: {
    ...SCHEMA_6_ENGINE_BODY,
    method: 'duplicate',
    duplicateOfCaptureId: 'src',
    duplicatedAt: '2026-12-01T12:30:00.000Z'
  },
  launched: LAUNCHED_CAPTURE_BODY,
  'launched-passive': PASSIVE_CAPTURE_BODY
}

// A schema-8 entry taken by `method` with this Scroll-to-load record.
const scrolledBody = (method: (typeof OTHER_METHODS)[number], scrollToLoad: object) => ({
  ...METHOD_BODIES[method],
  scrollToLoad,
  schemaVersion: 8
})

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

describe('manifest schema 8 - frozen entry hashes', () => {
  it('reads up to schema version 8', () => {
    expect(MANIFEST_SCHEMA_VERSION).toBe(8)
  })

  it('leaves the canonical hashes of the schema-7 launched entries unchanged', () => {
    expect(entryHashOf(LAUNCHED_CAPTURE_BODY)).toBe(FROZEN_ENTRY_HASHES.captureLaunched)
    expect(entryHashOf(PASSIVE_CAPTURE_BODY)).toBe(FROZEN_ENTRY_HASHES.capturePassive)
    expect(parse(LAUNCHED_CAPTURE_BODY).success).toBe(true)
    expect(parse(PASSIVE_CAPTURE_BODY).success).toBe(true)
  })

  it('pins the canonical hash of a launched entry taken in port mode', () => {
    expect(entryHashOf(PORT_MODE_CAPTURE_BODY)).toBe(FROZEN_ENTRY_HASHES.capturePortMode)
    expect(parse(PORT_MODE_CAPTURE_BODY).success).toBe(true)
  })

  it.skipIf(!HAS_JQ)('canonicalizes the same through the Verify Runbook jq -cS recipe', () => {
    const line = JSON.stringify({
      ...PORT_MODE_CAPTURE_BODY,
      entryHash: 'f'.repeat(64),
      signature: 'sig'
    })
    const viaJq = execFileSync('/bin/sh', ['-c', VERIFY_RECIPES.canonicalEntryBody], {
      input: line,
      encoding: 'utf-8'
    })
    expect(viaJq).toBe(canonicalStringify(PORT_MODE_CAPTURE_BODY))
  })
})

describe('manifest schema 8 - the schema', () => {
  it('admits exactly pipe and port', () => {
    expect(BROWSER_CONNECTIONS).toEqual(['pipe', 'port'])
    for (const browserConnection of BROWSER_CONNECTIONS) {
      const body = { ...LAUNCHED_CAPTURE_BODY, browserConnection, schemaVersion: 8 }
      expect(parse(body).success, browserConnection).toBe(true)
    }
  })

  it('refuses a value outside the list at 8', () => {
    for (const browserConnection of ['Port', 'PIPE', 'websocket', 'tcp', '', null, true, 9222]) {
      const result = parse({ ...PORT_MODE_CAPTURE_BODY, browserConnection })
      expect(result.success, String(browserConnection)).toBe(false)
      expect(result.error?.issues.map((issue) => issue.path)).toContainEqual(['browserConnection'])
    }
  })

  it('refuses the field under every stamp below 8, with a named error', () => {
    for (const browserConnection of BROWSER_CONNECTIONS) {
      for (const schemaVersion of [2, 3, 4, 5, 6, 7]) {
        const body = { ...SCHEMA_2_CAPTURE_BODY, browserConnection, schemaVersion }
        expect(messages(body), `${browserConnection} at ${schemaVersion}`).toEqual([
          CONNECTION_MESSAGE
        ])
      }
      const body = { ...SCHEMA_2_CAPTURE_BODY, browserConnection, schemaVersion: 8 }
      expect(parse(body).success, browserConnection).toBe(true)
    }
    expect(messages({ ...PORT_MODE_CAPTURE_BODY, schemaVersion: 7 })).toEqual([CONNECTION_MESSAGE])
  })

  it('reports a signed chain holding an unknown connection at 8 as broken there', () => {
    const unknown = { ...PORT_MODE_CAPTURE_BODY, browserConnection: 'websocket' }
    const result = verify(buildSignedChain([SCHEMA_2_CAPTURE_BODY, unknown]))
    expect(result.valid).toBe(false)
    expect(result.unsupported).toBeUndefined()
    expect(result.brokenAt).toBe(1)
    expect(result.reason).toBe('Invalid entry shape')
  })

  it('reports a signed chain holding the field under a stamp of 7 as broken there', () => {
    const understamped = { ...PORT_MODE_CAPTURE_BODY, schemaVersion: 7 }
    const result = verify(buildSignedChain([SCHEMA_2_CAPTURE_BODY, understamped]))
    expect(result.valid).toBe(false)
    expect(result.unsupported).toBeUndefined()
    expect(result.brokenAt).toBe(1)
  })
})

describe('manifest schema 8 - a scroll lock lifted by a phase nobody asked for (#2470)', () => {
  it.each(OTHER_METHODS)(
    'refuses the record on a %s entry, and nothing else about it',
    (method) => {
      const result = parse(scrolledBody(method, LIFTED_NOT_REQUESTED))
      expect(result.error?.issues.map(({ message, path }) => ({ message, path }))).toEqual([
        { message: NOT_REQUESTED_LOCK_MESSAGE, path: ['scrollToLoad', 'scrollLockLifted'] }
      ])
      expect(messages(scrolledBody(method, SCROLL_NOT_REQUESTED))).toEqual([])
    }
  )

  it.each(OTHER_METHODS)(
    'accepts a lock lifted by a requested phase that did not run, %s',
    (method) => {
      expect(messages(scrolledBody(method, LIFTED_NOT_RUN))).toEqual([])
    }
  )

  it('refuses the record on an entry that names no method', () => {
    const body = { ...SCHEMA_2_CAPTURE_BODY, scrollToLoad: LIFTED_NOT_REQUESTED, schemaVersion: 8 }
    expect(messages(body)).toEqual([NOT_REQUESTED_LOCK_MESSAGE])
  })

  it('reports a signed chain holding the record as broken there', () => {
    const chain = (scrollToLoad: object) =>
      verify(buildSignedChain([SCHEMA_2_CAPTURE_BODY, scrolledBody('background', scrollToLoad)]))
    const result = chain(LIFTED_NOT_REQUESTED)
    expect(result.valid).toBe(false)
    expect(result.unsupported).toBeUndefined()
    expect(result.brokenAt).toBe(1)
    expect(result.reason).toBe('Invalid entry shape')
    expect(chain(LIFTED_NOT_RUN).valid).toBe(true)
  })
})

describe('manifest schema 8 - the app verifier', () => {
  let caseDir: string

  beforeEach(() => {
    caseDir = mkdtempSync(join(tmpdir(), 'birdbrain-schema8-'))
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
      timestamp: '2026-12-01T12:00:00.000Z',
      contentHash: 'a'.repeat(64),
      screenshotHash: 'b'.repeat(64),
      sizeBytes: 10,
      ...OPERATOR,
      ...fields
    }) as ManifestEntryInput

  const stamps = (): number[] =>
    readFileSync(join(caseDir, MANIFEST_FILENAME), 'utf-8')
      .trim()
      .split('\n')
      .map((line) => (JSON.parse(line) as { schemaVersion: number }).schemaVersion)

  it('stamps 8 on an entry carrying the field, and verifies each', () => {
    const carrying = [
      capture({ browserConnection: 'pipe' }),
      capture({ browserConnection: 'port' }),
      capture(launchedFields({ browserConnection: 'pipe' })),
      capture(launchedFields({ browserConnection: 'port' })),
      // Over every lower field stamp.
      capture({
        ...launchedFields({ browserConnection: 'port' }),
        exhibitNumber: 2,
        egressKind: 'tor'
      })
    ]
    for (const entry of carrying) appendManifestEntry(caseDir, entry)
    expect(stamps()).toEqual(carrying.map(() => 8))
    const result = verifyManifestChain(caseDir)
    expect(result.reason).toBeUndefined()
    expect(result.valid).toBe(true)
  })

  it('stamps what it stamps today on an entry without the field', () => {
    const today: Array<[ManifestEntryInput, number]> = [
      [capture(), 2],
      [capture({ method: 'extension', exhibitNumber: 3 }), 3],
      [capture({ egressKind: 'proxy' }), 5],
      [capture({ boundTlsAbsent: 'not-https' }), 6],
      [capture(launchedFields()), 7]
    ]
    for (const [entry] of today) appendManifestEntry(caseDir, entry)
    expect(stamps()).toEqual(today.map(([, stamp]) => stamp))
    const result = verifyManifestChain(caseDir)
    expect(result.reason).toBeUndefined()
    expect(result.valid).toBe(true)
  })
})

describe('manifest schema 8 - the package verifier and verify.sh', () => {
  let pkgDir: string

  beforeEach(() => {
    pkgDir = mkdtempSync(join(tmpdir(), 'birdbrain-schema8-pkg-'))
  })

  afterEach(() => {
    rmSync(pkgDir, { recursive: true, force: true })
  })

  const chainRow = (result: ReturnType<typeof verifyEvidencePackage>) =>
    result.checks.find((check) => check.name === 'manifest chain')

  for (const browserConnection of BROWSER_CONNECTIONS) {
    it(`passes a package holding a launched entry taken over the ${browserConnection}`, () => {
      writeEnginePackage(pkgDir, launchedFields({ browserConnection }), 8)
      const result = verifyEvidencePackage(pkgDir)
      expect(result.checks.filter((check) => check.status === 'fail')).toEqual([])
      expect(result.pass).toBe(true)
      expect(chainRow(result)?.status).toBe('pass')
    })
  }

  it('fails the chain of a package whose entry names an unknown connection at 8', () => {
    writeEnginePackage(pkgDir, launchedFields({ browserConnection: 'websocket' }), 8)
    const result = verifyEvidencePackage(pkgDir)
    expect(result.pass).toBe(false)
    expect(chainRow(result)?.status).toBe('fail')
  })

  it('fails the chain of a package whose entry lifted a scroll lock nobody asked for', () => {
    writeEnginePackage(pkgDir, engineFields({ scrollToLoad: LIFTED_NOT_REQUESTED }), 8)
    const result = verifyEvidencePackage(pkgDir)
    expect(result.pass).toBe(false)
    expect(chainRow(result)?.status).toBe('fail')
  })

  // 60 s: a verify.sh run can cross the 15 s default when agent sessions share the cores.
  it.skipIf(!HAS_JQ || !HAS_OPENSSL)(
    'passes verify.sh and Package Verification alike on a port-mode entry',
    () => {
      writeEnginePackage(pkgDir, launchedFields({ browserConnection: 'port' }), 8, {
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
