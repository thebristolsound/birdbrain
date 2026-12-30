import { describe, it, expect, vi, beforeAll } from 'vitest'
import { getPublicKeyPem } from '@main/services/signingKey'
import { buildSignedChain } from '../../helpers/egressPackage'
import { LAUNCHED_CAPTURE_BODY, SCHEMA_2_CAPTURE_BODY } from '../../helpers/launchedBrowser'

// A schema-7 verifier meeting a `timestamping` entry (#586, ADR-0023 X25). This file pins the
// read ceiling back to 7, the ceiling of the newest tagged release when the type was added, and
// hands it a signed chain whose second entry is one: the answer must be "verifier too old",
// never a broken chain and never a pass. This build knows the type by name, so what decides
// here is the stamp of 8. A release that has never heard of the type gives the same verdict
// from the name alone, which the unknown type below stands for. Its own file because the mock
// is module-wide; the re-import mirrors manifestSchema8TooOld.test.ts.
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

const TIMESTAMPING_BODY = {
  type: 'timestamping',
  caseId: SCHEMA_2_CAPTURE_BODY.caseId,
  enabled: false,
  timestamp: '2026-12-01T12:00:00.000Z',
  operatorId: 'op-1',
  operatorName: 'Casey Operator',
  toolVersion: '0.4.0',
  schemaVersion: 8
}

describe('a schema-7 verifier against a timestamping entry', () => {
  it('runs with the read ceiling pinned to 7', () => {
    expect(MANIFEST_SCHEMA_VERSION).toBe(7)
  })

  it('verifies the chain up to it, a schema-7 entry included', () => {
    const result = verify(buildSignedChain([SCHEMA_2_CAPTURE_BODY, LAUNCHED_CAPTURE_BODY]))
    expect(result.valid).toBe(true)
  })

  it.each(['timestamping', 'a-type-it-never-heard-of'])(
    'reports a chain holding a %s entry as verifier too old',
    (type) => {
      const result = verify(
        buildSignedChain([SCHEMA_2_CAPTURE_BODY, { ...TIMESTAMPING_BODY, type }])
      )
      expect(result.valid).toBe(false)
      expect(result.brokenAt).toBeUndefined()
      expect(result.unsupported).toEqual({
        index: 1,
        entryType: type,
        schemaVersionSeen: 8,
        supportedSchemaVersion: 7
      })
      expect(result.reason).toContain('verifier too old')
    }
  )

  it('still reports such an entry that fails its signature as tampering', () => {
    const lines = buildSignedChain([SCHEMA_2_CAPTURE_BODY, TIMESTAMPING_BODY])
    const edited = JSON.parse(lines[1]) as Record<string, unknown>
    edited.signature = 'not-a-signature'
    const result = verify([lines[0], JSON.stringify(edited)])
    expect(result.unsupported).toBeUndefined()
    expect(result.brokenAt).toBe(1)
    expect(result.reason).toBe('Invalid signature')
  })
})
