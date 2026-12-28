import { describe, it, expect, vi, beforeAll } from 'vitest'
import { getPublicKeyPem } from '@main/services/signingKey'
import { buildSignedChain } from '../../helpers/egressPackage'
import {
  LAUNCHED_CAPTURE_BODY,
  PASSIVE_CAPTURE_BODY,
  SCHEMA_2_CAPTURE_BODY
} from '../../helpers/launchedBrowser'
import {
  COMPANION_CAPTURE_BODY,
  COMPANION_FORMS,
  SCREENSHOT_FAILED,
  SCREENSHOT_TURNED_OFF,
  SCROLL_NOT_REQUESTED,
  reExportedCompanionChain
} from '../../helpers/companion'

// A schema-7 verifier meeting an entry that carries a companion value
// (ADR-0023 X25; docs/specs/2026-10-17-capture-engine-companion-design.md,
// D17). This file pins the read ceiling back to 7, the release before this
// one, as manifestSchema8TooOld.test.ts does, and hands it a chain whose second
// entry carries the value stamped 8, the stamp manifestSchema8Companion.test.ts
// proves the writer gives it: the answer must be "verifier too old", never a
// broken chain and never a pass. Its own file because the mock is module-wide.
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

const withoutScreenshot = (screenshot: object): Record<string, unknown> => ({
  ...LAUNCHED_CAPTURE_BODY,
  inventory: { ...LAUNCHED_CAPTURE_BODY.inventory, screenshot },
  screenshotHash: undefined,
  schemaVersion: 8
})

const entries: Array<[string, Record<string, unknown>]> = [
  ['the frozen companion entry', COMPANION_CAPTURE_BODY],
  [
    'an entry whose only new value is its method',
    { ...SCHEMA_2_CAPTURE_BODY, method: 'companion', schemaVersion: 8 }
  ],
  [
    'an entry whose only new value is a screenshot absent as failed',
    withoutScreenshot(SCREENSHOT_FAILED)
  ],
  [
    'an entry whose only new value is a screenshot absent as turned-off',
    withoutScreenshot(SCREENSHOT_TURNED_OFF)
  ],
  [
    'an entry whose only new value is Scroll-to-load not requested',
    { ...LAUNCHED_CAPTURE_BODY, scrollToLoad: SCROLL_NOT_REQUESTED, schemaVersion: 8 }
  ],
  ...COMPANION_FORMS.map(([label, fields]): [string, Record<string, unknown>] => [
    `a companion entry with ${label}`,
    { ...SCHEMA_2_CAPTURE_BODY, ...fields, schemaVersion: 8 }
  ])
]

describe('a schema-7 verifier against entries carrying the companion values', () => {
  it('runs with the read ceiling pinned to 7', () => {
    expect(MANIFEST_SCHEMA_VERSION).toBe(7)
  })

  it('verifies the chain up to the entry without them, a schema-7 entry included', () => {
    const chain = buildSignedChain([
      SCHEMA_2_CAPTURE_BODY,
      LAUNCHED_CAPTURE_BODY,
      PASSIVE_CAPTURE_BODY
    ])
    expect(verify(chain).valid).toBe(true)
  })

  it.each(entries)('reports %s as verifier too old, not as a broken chain', (_label, body) => {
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

  it('still reports such an entry that fails its signature as tampering', () => {
    const lines = buildSignedChain([SCHEMA_2_CAPTURE_BODY, COMPANION_CAPTURE_BODY])
    const edited = JSON.parse(lines[1]) as Record<string, unknown>
    edited.signature = 'not-a-signature'
    const result = verify([lines[0], JSON.stringify(edited)])
    expect(result.unsupported).toBeUndefined()
    expect(result.brokenAt).toBe(1)
    expect(result.reason).toBe('Invalid signature')
  })

  // #1199, shape 1. The released schema-7 builds, up to v1.0.1-beta.27, read this
  // chain as tampering, so Case Archive version 17 keeps them from importing an
  // archive that holds it. This walk reads it as too old at any ceiling.
  it('reports a companion entry another member signed, before an import, as too old', () => {
    const result = verify(reExportedCompanionChain())
    expect(result.valid).toBe(false)
    expect(result.brokenAt).toBeUndefined()
    expect(result.unsupported).toMatchObject({ index: 1, schemaVersionSeen: 8 })
  })
})
