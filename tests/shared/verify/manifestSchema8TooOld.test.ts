import { describe, it, expect, vi, beforeAll } from 'vitest'
import { getPublicKeyPem } from '@main/services/signingKey'
import { buildSignedChain } from '../../helpers/egressPackage'
import {
  LAUNCHED_CAPTURE_BODY,
  PASSIVE_CAPTURE_BODY,
  SCHEMA_2_CAPTURE_BODY
} from '../../helpers/launchedBrowser'

// A schema-7 verifier meeting an entry that carries `browserConnection`
// (ADR-0023 X25, ADR-0034 as amended on 2026-12-01). This file pins the read
// ceiling back to 7, the release before this one, and hands it a chain whose
// second entry carries the field stamped 8, the stamp manifestSchema8.test.ts
// proves the writer gives it: the answer must be "verifier too old", never a
// broken chain and never a pass. Its own file because the mock is
// module-wide; the re-import mirrors manifestSchema7TooOld.test.ts.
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

describe('a schema-7 verifier against entries carrying the browser connection', () => {
  it('runs with the read ceiling pinned to 7', () => {
    expect(MANIFEST_SCHEMA_VERSION).toBe(7)
  })

  it('verifies the chain up to the entry without it, a schema-7 entry included', () => {
    const chain = buildSignedChain([
      SCHEMA_2_CAPTURE_BODY,
      LAUNCHED_CAPTURE_BODY,
      PASSIVE_CAPTURE_BODY
    ])
    expect(verify(chain).valid).toBe(true)
  })

  for (const browserConnection of ['pipe', 'port']) {
    it(`reports an entry taken over the ${browserConnection} as verifier too old`, () => {
      const body = { ...LAUNCHED_CAPTURE_BODY, browserConnection, schemaVersion: 8 }
      const result = verify(buildSignedChain([SCHEMA_2_CAPTURE_BODY, body]))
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
  }

  it('still reports such an entry that fails its signature as tampering', () => {
    const body = { ...LAUNCHED_CAPTURE_BODY, browserConnection: 'port', schemaVersion: 8 }
    const lines = buildSignedChain([SCHEMA_2_CAPTURE_BODY, body])
    const edited = JSON.parse(lines[1]) as Record<string, unknown>
    edited.signature = 'not-a-signature'
    const result = verify([lines[0], JSON.stringify(edited)])
    expect(result.unsupported).toBeUndefined()
    expect(result.brokenAt).toBe(1)
    expect(result.reason).toBe('Invalid signature')
  })
})
