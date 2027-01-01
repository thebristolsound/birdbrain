import { describe, it, expect, vi, beforeAll } from 'vitest'
import { getPublicKeyPem } from '@main/services/signingKey'
import { buildSignedChain } from '../../helpers/egressPackage'
import { LAUNCHED_CAPTURE_BODY, SCHEMA_2_CAPTURE_BODY } from '../../helpers/launchedBrowser'
import { COMPANION_CAPTURE_BODY, reExportedChain } from '../../helpers/companion'
import { HIGHLIGHTS_CAPTURE_BODY } from '../../helpers/highlights'

// A schema-8 verifier meeting a screenshot with highlights (#2952, ADR-0023 X25). This file pins the
// read ceiling back to 8, which v1.0.1-beta.28 has, and hands it an entry stamped 9, the stamp
// manifestSchema9.test.ts proves the writer gives it: the answer must be "verifier too old", never a
// broken chain and never a pass. Its own file because the mock is module-wide.
vi.mock('@shared/constants', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shared/constants')>()
  return { ...actual, MANIFEST_SCHEMA_VERSION: 8 }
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

describe('a schema-8 verifier against a screenshot with highlights', () => {
  it('runs with the read ceiling pinned to 8', () => {
    expect(MANIFEST_SCHEMA_VERSION).toBe(8)
  })

  it('verifies a chain without it, a schema-8 entry included', () => {
    const bodies = [SCHEMA_2_CAPTURE_BODY, LAUNCHED_CAPTURE_BODY, COMPANION_CAPTURE_BODY]
    expect(verify(buildSignedChain(bodies)).valid).toBe(true)
  })

  it('reports it as verifier too old, not as a broken chain', () => {
    const result = verify(buildSignedChain([SCHEMA_2_CAPTURE_BODY, HIGHLIGHTS_CAPTURE_BODY]))
    expect(result.valid).toBe(false)
    expect(result.brokenAt).toBeUndefined()
    expect(result.unsupported).toEqual({
      index: 1,
      entryType: 'capture',
      schemaVersionSeen: 9,
      supportedSchemaVersion: 8
    })
    expect(result.reason).toContain('verifier too old')
    expect(result.reason).toContain('supports up to schema version 8')
  })

  // #2471: a build at 8 already reads this chain so, which is why Case Archive takes no new version.
  it('reports one another member signed, before an import that carries its key, as too old', () => {
    const result = verify(reExportedChain(HIGHLIGHTS_CAPTURE_BODY))
    expect(result.brokenAt).toBeUndefined()
    expect(result.unsupported).toMatchObject({ index: 1, schemaVersionSeen: 9 })
  })

  it('still reports such an entry that fails its signature as tampering', () => {
    const lines = buildSignedChain([SCHEMA_2_CAPTURE_BODY, HIGHLIGHTS_CAPTURE_BODY])
    const edited = { ...(JSON.parse(lines[1]) as object), signature: 'not-a-signature' }
    const result = verify([lines[0], JSON.stringify(edited)])
    expect(result.unsupported).toBeUndefined()
    expect(result).toMatchObject({ brokenAt: 1, reason: 'Invalid signature' })
  })
})
