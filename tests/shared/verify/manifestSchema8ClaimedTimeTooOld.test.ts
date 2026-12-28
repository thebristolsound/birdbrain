import { describe, it, expect, vi, beforeAll } from 'vitest'
import { getPublicKeyPem } from '@main/services/signingKey'
import { buildSignedChain } from '../../helpers/egressPackage'
import { LAUNCHED_CAPTURE_BODY, SCHEMA_2_CAPTURE_BODY } from '../../helpers/launchedBrowser'

// A schema-7 verifier meeting a capture entry that carries `claimedTimestamp`
// (#2704, ADR-0023 X25). This file pins the read ceiling back to 7, the ceiling
// of the newest tagged release when the field was added, and hands it a chain
// whose second entry carries the field stamped 8, the stamp
// manifestSchema8ClaimedTime.test.ts proves the writer gives it: the answer must
// be "verifier too old", never a broken chain and never a pass. Its own file
// because the mock is module-wide; the re-import mirrors
// manifestSchema8TooOld.test.ts.
vi.mock('@shared/constants', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shared/constants')>()
  return { ...actual, MANIFEST_SCHEMA_VERSION: 7 }
})

let verifyManifestChainText: typeof import('@shared/verify').verifyManifestChainText
let MANIFEST_SCHEMA_VERSION: number

beforeAll(async () => {
  vi.resetModules()
  ;({ verifyManifestChainText } = await import('@shared/verify'))
  ;({ MANIFEST_SCHEMA_VERSION } = await import('@shared/constants'))
})

function verify(lines: string[]) {
  return verifyManifestChainText(lines.join('\n') + '\n', { publicKeyPem: getPublicKeyPem() })
}

const CLAIMED_CAPTURE_BODY = {
  ...SCHEMA_2_CAPTURE_BODY,
  claimedTimestamp: '2026-06-01T11:59:58.000Z',
  schemaVersion: 8
}

describe('a schema-7 verifier against an entry carrying the claimed capture time', () => {
  it('runs with the read ceiling pinned to 7', () => {
    expect(MANIFEST_SCHEMA_VERSION).toBe(7)
  })

  it('verifies the chain up to the entry without it, a schema-7 entry included', () => {
    const result = verify(buildSignedChain([SCHEMA_2_CAPTURE_BODY, LAUNCHED_CAPTURE_BODY]))
    expect(result.valid).toBe(true)
  })

  it('reports an entry carrying it as verifier too old', () => {
    const result = verify(buildSignedChain([SCHEMA_2_CAPTURE_BODY, CLAIMED_CAPTURE_BODY]))
    expect(result.valid).toBe(false)
    expect(result.brokenAt).toBeUndefined()
    expect(result.unsupported).toEqual({
      index: 1,
      entryType: 'capture',
      schemaVersionSeen: 8,
      supportedSchemaVersion: 7
    })
    expect(result.reason).toContain('verifier too old')
    expect(result.reason).toContain('supports up to schema version 7')
  })

  it('still reports such an entry that fails its signature as tampering', () => {
    const lines = buildSignedChain([SCHEMA_2_CAPTURE_BODY, CLAIMED_CAPTURE_BODY])
    const edited = JSON.parse(lines[1]) as Record<string, unknown>
    edited.signature = 'not-a-signature'
    const result = verify([lines[0], JSON.stringify(edited)])
    expect(result.unsupported).toBeUndefined()
    expect(result.brokenAt).toBe(1)
    expect(result.reason).toBe('Invalid signature')
  })
})
