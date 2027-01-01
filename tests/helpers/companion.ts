import { createHash, createSign, generateKeyPairSync } from 'crypto'
import { signEntryHash } from '@main/services/signingKey'
import { canonicalStringify } from '@shared/verify'
import { ENGINE_HASHES, ENGINE_INVENTORY, ENGINE_SCROLL_TO_LOAD } from './captureEnginePackage'
import { PERSONA_FIELDS, SCHEMA_2_CAPTURE_BODY } from './launchedBrowser'

// The schema-8 values a `companion` Capture's `capture` entry would record
// (docs/specs/2026-10-17-capture-engine-companion-design.md, D8, D9, D12 and
// D17). Shared by the companion known-answer tests, the schema-7 too-old test,
// the report test and the built-binary test so all of them are handed the same
// values. Written by hand: nothing in the app writes these yet.

export const SCREENSHOT_FAILED = { present: false, reason: 'failed' }
export const SCREENSHOT_TURNED_OFF = { present: false, reason: 'turned-off' }

// D9: a Capture without the scrolling menu item, which never lifts the lock.
export const SCROLL_NOT_REQUESTED = { requested: false, ran: false, scrollLockLifted: false }

// A Capture with the scrolling menu item: the first slice's record, with the
// lock never lifted (D9).
export const COMPANION_SCROLL_TO_LOAD = { ...ENGINE_SCROLL_TO_LOAD, scrollLockLifted: false }

// D12's inventory: the Transaction Record absent because the recording did not
// cover the page, and every other part present.
export const COMPANION_INVENTORY = {
  ...ENGINE_INVENTORY,
  transactionRecord: { present: false, reason: 'page-not-recorded' }
}

// Every field D12 lists for a `companion` Capture with every file but the
// Transaction Record, over the first slice's, for the package fixtures.
export function companionFields(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    method: 'companion',
    inventory: COMPANION_INVENTORY,
    scrollToLoad: COMPANION_SCROLL_TO_LOAD,
    boundTlsAbsent: 'not-recorded',
    pdfHash: ENGINE_HASHES.pdf,
    ...PERSONA_FIELDS,
    ...overrides
  }
}

// The same with the screenshot recorded absent, so the entry anchors none.
export function companionFieldsWithout(screenshot: object): Record<string, unknown> {
  return companionFields({
    inventory: { ...COMPANION_INVENTORY, screenshot },
    screenshotHash: undefined
  })
}

// The four forms a verifier must pass.
export const COMPANION_FORMS: Array<[string, Record<string, unknown>]> = [
  ['the screenshot present', companionFields()],
  ['the screenshot absent because it failed', companionFieldsWithout(SCREENSHOT_FAILED)],
  [
    'the screenshot absent because the setting is off',
    companionFieldsWithout(SCREENSHOT_TURNED_OFF)
  ],
  ['Scroll-to-load not requested', companionFields({ scrollToLoad: SCROLL_NOT_REQUESTED })]
]

// One `companion` entry carrying every schema-8 value at once: the method, the
// screenshot absent for the setting, and Scroll-to-load not requested, over the
// schema-2 body manifestSchema3.test.ts freezes, without its screenshot hash.
// Its digest is frozen in manifestSchema8Companion.test.ts.
export const COMPANION_CAPTURE_BODY = {
  type: 'capture',
  captureId: SCHEMA_2_CAPTURE_BODY.captureId,
  caseId: SCHEMA_2_CAPTURE_BODY.caseId,
  url: SCHEMA_2_CAPTURE_BODY.url,
  timestamp: SCHEMA_2_CAPTURE_BODY.timestamp,
  contentHash: SCHEMA_2_CAPTURE_BODY.contentHash,
  textHash: SCHEMA_2_CAPTURE_BODY.textHash,
  sizeBytes: SCHEMA_2_CAPTURE_BODY.sizeBytes,
  operatorId: SCHEMA_2_CAPTURE_BODY.operatorId,
  operatorName: SCHEMA_2_CAPTURE_BODY.operatorName,
  toolVersion: SCHEMA_2_CAPTURE_BODY.toolVersion,
  index: 0,
  prevHash: '',
  method: 'companion',
  inventory: { ...COMPANION_INVENTORY, screenshot: SCREENSHOT_TURNED_OFF },
  scrollToLoad: SCROLL_NOT_REQUESTED,
  boundTlsAbsent: 'not-recorded',
  pdfHash: 'e'.repeat(64),
  ...PERSONA_FIELDS,
  schemaVersion: 8
}

// The chain of a re-exported Shared Case (#1199, shape 1): another member's
// schema-2 entry and `memberBody`, both signed by that member,
// then this installation's import carrying the member's key. Verify it under
// this installation's key, which must already be initialised.
export function reExportedChain(memberBody: Record<string, unknown>): string[] {
  const member = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  })
  const signByMember = (hash: string): string =>
    createSign('sha256').update(hash).sign(member.privateKey, 'base64')
  const importBody = {
    type: 'import',
    caseId: 'case-reexported',
    sourceCaseId: SCHEMA_2_CAPTURE_BODY.caseId,
    sourceInstallationId: 'inst-member',
    sourcePublicKeyPem: member.publicKey,
    packageHash: 'a'.repeat(64),
    idMapSha256: 'b'.repeat(64),
    verificationResult: {
      overallValid: true,
      chainValid: true,
      artifactCount: 1,
      artifactFailureCount: 0,
      captureCount: 2,
      captureHashFailureCount: 0
    },
    timestamp: '2026-12-09T13:00:00.000Z',
    operatorId: 'op-2',
    operatorName: 'Robin Reviewer',
    toolVersion: '0.4.0',
    schemaVersion: 2
  }
  const steps: Array<[Record<string, unknown>, (hash: string) => string]> = [
    [SCHEMA_2_CAPTURE_BODY, signByMember],
    [memberBody, signByMember],
    [importBody, signEntryHash]
  ]
  let prevHash = ''
  return steps.map(([body, sign], index) => {
    const full = { ...body, index, prevHash }
    const entryHash = createHash('sha256').update(canonicalStringify(full)).digest('hex')
    prevHash = entryHash
    return JSON.stringify({ ...full, entryHash, signature: sign(entryHash) })
  })
}

// The same with the frozen companion entry.
export const reExportedCompanionChain = (): string[] => reExportedChain(COMPANION_CAPTURE_BODY)
