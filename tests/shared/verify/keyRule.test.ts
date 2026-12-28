import { describe, it, expect } from 'vitest'
import { createHash, createSign, generateKeyPairSync } from 'crypto'
import { canonicalStringify, verifyManifestChainText } from '@shared/verify'
import { MANIFEST_SCHEMA_VERSION } from '@shared/constants'

// Known answers for the key rule the chain walk applies, pinned before the
// rule is extracted into one function (slice 1 of
// docs/plans/2026-10-02-manifest-chain-reader.md). The walk applies the rule
// twice today: `keyFor` on a chain this build reads in full, and phase C's
// `anchored` boundaries on a chain that ends at an entry from a newer schema.
// Each case here passes on the unextracted walk and must pass unchanged after.
//
// The #1199 cases pin the two genuine chain shapes the walk used to report as
// broken, now read as too old, and beside them the forgeries that must not
// reach that verdict.

type Keys = { publicKey: string; privateKey: string }

function keypair(): Keys {
  return generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  })
}

const SOURCE = keypair()
const MIDDLE = keypair()
const LOCAL = keypair()
const STRANGER = keypair()

const NEWER_SCHEMA = MANIFEST_SCHEMA_VERSION + 1

const OPERATOR = { operatorId: 'inst-a', operatorName: 'Alice', toolVersion: '1.0.0' }

const capture = (n: number): Record<string, unknown> => ({
  type: 'capture',
  captureId: `cap-${n}`,
  caseId: 'case-src',
  url: 'https://example.com',
  timestamp: '2026-07-03T00:00:00.000Z',
  contentHash: 'f'.repeat(64),
  sizeBytes: 10,
  ...OPERATOR
})

const importOf = (carried: Record<string, unknown>): Record<string, unknown> => ({
  type: 'import',
  caseId: 'case-dst',
  sourceCaseId: 'case-src',
  sourceInstallationId: 'inst-a',
  ...carried,
  packageHash: 'a'.repeat(64),
  idMapSha256: 'b'.repeat(64),
  verificationResult: {
    overallValid: true,
    chainValid: true,
    artifactCount: 1,
    artifactFailureCount: 0,
    captureCount: 1,
    captureHashFailureCount: 0
  },
  timestamp: '2026-07-03T01:00:00.000Z',
  ...OPERATOR
})

const carrying = (keys: Keys): Record<string, unknown> =>
  importOf({ sourcePublicKeyPem: keys.publicKey })

// An entry type this build has never heard of, so the walk stops at it.
const newerWriter: Record<string, unknown> = {
  type: 'annotation-burn',
  caseId: 'case-dst',
  timestamp: '2026-07-03T02:00:00.000Z',
  ...OPERATOR,
  schemaVersion: NEWER_SCHEMA
}

/** A chain whose entry i has body `steps[i].body`, signed by `steps[i].signer`. */
function chain(steps: Array<{ body: Record<string, unknown>; signer: Keys }>): string {
  let prevHash = ''
  const lines = steps.map(({ body, signer }, index) => {
    const full = { schemaVersion: 2, ...body, index, prevHash }
    const entryHash = createHash('sha256').update(canonicalStringify(full)).digest('hex')
    const signature = createSign('sha256').update(entryHash).sign(signer.privateKey, 'base64')
    prevHash = entryHash
    return JSON.stringify({ ...full, entryHash, signature })
  })
  return lines.join('\n') + '\n'
}

function verdict(jsonl: string): { valid: boolean; brokenAt?: number; reason?: string } {
  const { valid, brokenAt, reason, unsupported } = verifyManifestChainText(jsonl, {
    publicKeyPem: LOCAL.publicKey
  })
  return {
    valid,
    ...(brokenAt !== undefined ? { brokenAt } : {}),
    ...(reason !== undefined && unsupported === undefined ? { reason } : {}),
    ...(unsupported !== undefined ? { reason: `too old at ${unsupported.index}` } : {})
  }
}

const PASS = { valid: true }
const tooOldAt = (index: number) => ({ valid: false, reason: `too old at ${index}` })
const accused = (brokenAt: number) => ({ valid: false, brokenAt, reason: 'Invalid signature' })

describe('key rule on a chain this build reads in full', () => {
  it('verifies a native chain under the local key alone', () => {
    const jsonl = chain([
      { body: capture(0), signer: LOCAL },
      { body: capture(1), signer: LOCAL }
    ])
    expect(verdict(jsonl)).toEqual(PASS)
  })

  it('verifies an import entry under the next key along, not the key it carries', () => {
    // capture(A), import(A) signed by B, import(B) signed by the local key.
    const good = chain([
      { body: capture(0), signer: SOURCE },
      { body: carrying(SOURCE), signer: MIDDLE },
      { body: carrying(MIDDLE), signer: LOCAL }
    ])
    expect(verdict(good)).toEqual(PASS)

    const selfSigned = chain([
      { body: capture(0), signer: SOURCE },
      { body: carrying(SOURCE), signer: SOURCE },
      { body: carrying(MIDDLE), signer: LOCAL }
    ])
    expect(verdict(selfSigned)).toEqual(accused(1))
  })

  it('splits a two-hop chain into two runs closed by an import and a last run under the local key', () => {
    const steps = [
      { body: capture(0), signer: SOURCE },
      { body: carrying(SOURCE), signer: MIDDLE },
      { body: capture(2), signer: MIDDLE },
      { body: carrying(MIDDLE), signer: LOCAL },
      { body: capture(4), signer: LOCAL }
    ]
    expect(verdict(chain(steps))).toEqual(PASS)

    // Each entry, the import entries included, signed by the key of the run
    // before or after its own is accused at that entry: the runs end exactly
    // at the import boundaries.
    const wrongKeys: Array<[number, Keys]> = [
      [0, MIDDLE],
      [1, SOURCE],
      [1, LOCAL],
      [2, SOURCE],
      [2, LOCAL],
      [3, MIDDLE],
      [4, MIDDLE]
    ]
    for (const [at, signer] of wrongKeys) {
      const moved = steps.map((step, i) => (i === at ? { ...step, signer } : step))
      expect(verdict(chain(moved)), `entry ${at}`).toEqual(accused(at))
    }
  })

  it('accuses an entry signed by a key no boundary carries', () => {
    const jsonl = chain([
      { body: capture(0), signer: STRANGER },
      { body: carrying(SOURCE), signer: LOCAL }
    ])
    expect(verdict(jsonl)).toEqual(accused(0))
  })
})

describe('key rule on a chain that ends at an entry from a newer schema (phase C)', () => {
  it('resolves every run before an unreadable import from the boundaries this build read', () => {
    const steps = [
      { body: capture(0), signer: SOURCE },
      { body: carrying(SOURCE), signer: MIDDLE },
      { body: capture(2), signer: MIDDLE },
      { body: { ...carrying(MIDDLE), schemaVersion: NEWER_SCHEMA }, signer: LOCAL }
    ]
    expect(verdict(chain(steps))).toEqual({ valid: false, reason: 'too old at 3' })

    const wrongKeys: Array<[number, Keys]> = [
      [0, MIDDLE],
      [1, SOURCE],
      [1, LOCAL],
      [2, LOCAL],
      [2, SOURCE]
    ]
    for (const [at, signer] of wrongKeys) {
      const moved = steps.map((step, i) => (i === at ? { ...step, signer } : step))
      expect(verdict(chain(moved)), `entry ${at}`).toEqual(accused(at))
    }
  })

  it('resolves an imported run under a readable import before an unreadable entry', () => {
    const steps = [
      { body: capture(0), signer: SOURCE },
      { body: carrying(SOURCE), signer: LOCAL },
      { body: newerWriter, signer: LOCAL }
    ]
    expect(verdict(chain(steps))).toEqual({ valid: false, reason: 'too old at 2' })

    const moved = steps.map((step, i) => (i === 0 ? { ...step, signer: LOCAL } : step))
    expect(verdict(chain(moved))).toEqual(accused(0))
  })

  it('takes a key only from an unreadable entry of type import', () => {
    // A newer entry type may carry a field of the same name for a purpose of
    // its own; it closes no run.
    const keyed = { ...newerWriter, sourcePublicKeyPem: SOURCE.publicKey }
    const sourceSigned = chain([
      { body: capture(0), signer: SOURCE },
      { body: keyed, signer: LOCAL }
    ])
    expect(verdict(sourceSigned)).toEqual(accused(0))

    const localSigned = chain([
      { body: capture(0), signer: LOCAL },
      { body: keyed, signer: LOCAL }
    ])
    expect(verdict(localSigned)).toEqual({ valid: false, reason: 'too old at 1' })
  })

  it('takes no key for the unreadable entry from the entry itself', () => {
    const jsonl = chain([
      { body: capture(0), signer: SOURCE },
      { body: { ...carrying(SOURCE), schemaVersion: NEWER_SCHEMA }, signer: SOURCE }
    ])
    expect(verdict(jsonl)).toEqual(accused(1))
  })
})

const NEWER_IMPORT = { schemaVersion: NEWER_SCHEMA }

type Step = { body: Record<string, unknown>; signer: Keys }

const sourceCapture: Step = { body: capture(0), signer: SOURCE }
const sourceNewer: Step = { body: newerWriter, signer: SOURCE }
const localImport: Step = { body: carrying(SOURCE), signer: LOCAL }

// The chain with line `at` changed after signing.
function edited(steps: Step[], at: number, change: (entry: Record<string, unknown>) => void) {
  const lines = chain(steps).trim().split('\n')
  const entry = JSON.parse(lines[at]) as Record<string, unknown>
  change(entry)
  lines[at] = JSON.stringify(entry)
  return lines.join('\n') + '\n'
}

describe('#1199, shape 1: a newer writer inside an imported segment', () => {
  it('is too old at that entry, not accused under the local key', () => {
    expect(verdict(chain([sourceCapture, sourceNewer, localImport]))).toEqual(tooOldAt(1))
  })

  it('is too old at the first of several unreadable entries', () => {
    const steps = [sourceCapture, sourceNewer, sourceCapture, sourceNewer, localImport]
    expect(verdict(chain(steps))).toEqual(tooOldAt(1))
  })

  it('is too old when the import that carries the key is from a newer schema too', () => {
    const newerImport = { body: { ...carrying(SOURCE), ...NEWER_IMPORT }, signer: LOCAL }
    expect(verdict(chain([sourceCapture, sourceNewer, newerImport]))).toEqual(tooOldAt(1))
  })

  it('is too old across two import hops, and with lines after the last import', () => {
    const steps = [
      sourceCapture,
      sourceNewer,
      { body: carrying(SOURCE), signer: MIDDLE },
      { body: capture(3), signer: MIDDLE },
      { body: carrying(MIDDLE), signer: LOCAL }
    ]
    expect(verdict(chain(steps))).toEqual(tooOldAt(1))
    expect(verdict(chain([...steps, { body: capture(5), signer: LOCAL }]))).toEqual(tooOldAt(1))
    expect(verdict(chain(steps) + 'not json at all\n')).toEqual(tooOldAt(1))
  })

  it('is too old when the unreadable entry is itself an import, one hop in', () => {
    const steps = [
      sourceCapture,
      { body: { ...carrying(SOURCE), ...NEWER_IMPORT }, signer: MIDDLE },
      { body: carrying(MIDDLE), signer: LOCAL }
    ]
    expect(verdict(chain(steps))).toEqual(tooOldAt(1))
    // Its key is verified now, so the entry before it is held to it.
    const wrongSource = [{ ...sourceCapture, signer: STRANGER }, ...steps.slice(1)]
    expect(verdict(chain(wrongSource))).toEqual(accused(0))
  })

  it('still accuses an entry before the unreadable one that its key did not sign', () => {
    const steps = [{ ...sourceCapture, signer: STRANGER }, sourceNewer, localImport]
    expect(verdict(chain(steps))).toEqual(accused(0))
  })
})

describe('#1199: what must not reach the too-old verdict', () => {
  it('a later import signed by a stranger', () => {
    const steps = [sourceCapture, sourceNewer, { ...localImport, signer: STRANGER }]
    expect(verdict(chain(steps))).toEqual(accused(1))
  })

  it('a later import a stranger signed, whose key a second planted import carries', () => {
    const steps = [
      sourceCapture,
      sourceNewer,
      { body: carrying(SOURCE), signer: STRANGER },
      { body: carrying(STRANGER), signer: STRANGER }
    ]
    expect(verdict(chain(steps))).toEqual(accused(1))
  })

  it('an import between that the import after it does not vouch for', () => {
    const steps = [
      sourceCapture,
      sourceNewer,
      { body: carrying(SOURCE), signer: STRANGER },
      { body: carrying(MIDDLE), signer: LOCAL }
    ]
    expect(verdict(chain(steps))).toEqual(accused(1))
  })

  it('an unreadable entry signed by a key other than the one its import carries', () => {
    const steps = [sourceCapture, { ...sourceNewer, signer: STRANGER }, localImport]
    expect(verdict(chain(steps))).toEqual(accused(1))
  })

  it('an unreadable entry with no import after it', () => {
    expect(verdict(chain([sourceCapture, sourceNewer]))).toEqual(accused(1))
    const unclosed = [sourceCapture, sourceNewer, { body: capture(2), signer: LOCAL }]
    expect(verdict(chain(unclosed))).toEqual(accused(1))
  })

  it('an edited unreadable entry', () => {
    const jsonl = edited([sourceCapture, sourceNewer, localImport], 1, (entry) => {
      entry.operatorName = 'Mallory'
    })
    expect(verdict(jsonl)).toEqual({
      valid: false,
      brokenAt: 1,
      reason: 'Entry hash mismatch'
    })
  })

  it('a line between the unreadable entry and its import that fails a keyless check', () => {
    const steps = [sourceCapture, sourceNewer, sourceCapture, localImport]
    expect(verdict(chain(steps))).toEqual(tooOldAt(1))
    const changes: Array<[string, (entry: Record<string, unknown>) => void]> = [
      ['its hash', (entry) => (entry.url = 'https://evil.example/')],
      ['its link', (entry) => (entry.prevHash = '0'.repeat(64))],
      ['its position', (entry) => (entry.index = 7)]
    ]
    for (const [label, change] of changes) {
      expect(verdict(edited(steps, 2, change)), label).toEqual(accused(1))
    }
    const lines = chain(steps).trim().split('\n')
    for (const line of ['not json at all', 'null', '[]']) {
      const jsonl = [...lines.slice(0, 2), line, ...lines.slice(3)].join('\n') + '\n'
      expect(verdict(jsonl), line).toEqual(accused(1))
    }
  })
})

describe('#1199, shape 2: an import that carries no key this build can use', () => {
  const ed25519 = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  })
  const unusable: Array<[string, Record<string, unknown>]> = [
    ['under a renamed field', importOf({ sourcePublicKey: SOURCE.publicKey })],
    ['in an unknown encoding', importOf({ sourcePublicKeyPem: 'a key from a later schema' })],
    ['as an object', importOf({ sourcePublicKeyPem: { pem: SOURCE.publicKey } })],
    ['of a type this build does not check', importOf({ sourcePublicKeyPem: ed25519.publicKey })]
  ]
  const newerImport = (body: Record<string, unknown>): Step => ({
    body: { ...body, ...NEWER_IMPORT },
    signer: LOCAL
  })

  it.each(unusable)('is too old at the import, its key %s', (_label, body) => {
    expect(verdict(chain([sourceCapture, newerImport(body)]))).toEqual(tooOldAt(1))
    // Which key signed the segment is not known, so neither answer accuses.
    const localOnly = [{ ...sourceCapture, signer: LOCAL }, newerImport(body)]
    expect(verdict(chain(localOnly))).toEqual(tooOldAt(1))
  })

  it.each(unusable)('is too old at an unreadable entry before it, its key %s', (_label, body) => {
    expect(verdict(chain([sourceCapture, sourceNewer, newerImport(body)]))).toEqual(tooOldAt(1))
    // Two hops: the import between is not verified, so its key decides nothing.
    const twoHops = [
      sourceCapture,
      sourceNewer,
      { body: carrying(SOURCE), signer: MIDDLE },
      newerImport(body)
    ]
    expect(verdict(chain(twoHops))).toEqual(tooOldAt(1))
  })

  it.each(unusable)('uses no key of an import before it either, its key %s', (_label, body) => {
    const steps = [
      sourceCapture,
      { body: carrying(SOURCE), signer: MIDDLE },
      { body: capture(2), signer: MIDDLE },
      newerImport(body)
    ]
    expect(verdict(chain(steps))).toEqual(tooOldAt(3))
  })

  it('still enforces the keyless checks and a signature being there', () => {
    const steps = [sourceCapture, sourceCapture, sourceNewer, newerImport(unusable[0][1])]
    expect(verdict(chain(steps))).toEqual(tooOldAt(2))
    const hash = (entry: Record<string, unknown>): void => {
      entry.contentHash = 'e'.repeat(64)
    }
    expect(verdict(edited(steps, 0, hash))).toMatchObject({ brokenAt: 0 })
    expect(verdict(edited(steps, 1, (e) => (e.prevHash = '0'.repeat(64))))).toMatchObject({
      brokenAt: 1
    })
    const unsigned = (entry: Record<string, unknown>): void => {
      delete entry.signature
    }
    expect(verdict(edited(steps, 0, unsigned))).toMatchObject({ valid: false, brokenAt: 0 })
    expect(verdict(edited(steps, 2, unsigned))).toEqual(accused(2))
  })

  it('accuses an entry before an import whose key this build can load', () => {
    const steps = [{ ...sourceCapture, signer: STRANGER }, newerImport(carrying(SOURCE))]
    expect(verdict(chain(steps))).toEqual(accused(0))
  })

  it('buys nothing when the import is not signed by the local key', () => {
    const planted = { ...newerImport(unusable[0][1]), signer: STRANGER }
    expect(verdict(chain([sourceCapture, planted]))).toEqual(accused(1))
    expect(verdict(chain([sourceCapture, sourceNewer, planted]))).toEqual(accused(1))
  })
})
