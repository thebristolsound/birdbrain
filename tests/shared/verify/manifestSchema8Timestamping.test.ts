import { describe, it, expect } from 'vitest'
import { createHash } from 'crypto'
import { execFileSync } from 'child_process'
import type { ManifestEntryInput } from '@main/services/manifest'
import { getPublicKeyPem } from '@main/services/signingKey'
import { VERIFY_RECIPES } from '@main/services/verifyProcedure'
import { canonicalStringify, verifyManifestChainText } from '@shared/verify'
import { ManifestEntrySchema } from '@shared/schemas'
import { HAS_JQ } from '../../helpers/jq'
import { buildSignedChain } from '../../helpers/egressPackage'
import { SCHEMA_2_CAPTURE_BODY } from '../../helpers/launchedBrowser'

// Known-answer tests for the `timestamping` entry (#586), which joins manifest schema 8: the
// signed record that a Case's chain went on with trusted timestamping switched on or off. A
// verifier release learns the type before any build writes it, so nothing in the app writes it
// yet (`ManifestEntryInput` in manifest.ts has no such member) and every entry here is written
// by hand. The answers frozen here:
//   1. an entry of each state hashes to a frozen digest, the same through canonicalStringify
//      and the Verify Runbook's `jq -cS` recipe;
//   2. the schema admits the entry at 8 and refuses it below, with a missing field, with a
//      state that is not a boolean and with a field it does not have;
//   3. a signed chain holding both states verifies.
// A schema-7 verifier meeting the type is in manifestSchema8TimestampingTooOld.test.ts. What an
// off record says of the entries after it is in chainAnchors.test.ts.
//
// If a frozen digest fails, the canonical body of the entry changed: that is the finding, not
// the test.

const OFF_BODY = {
  type: 'timestamping',
  caseId: SCHEMA_2_CAPTURE_BODY.caseId,
  enabled: false,
  timestamp: '2026-12-01T12:00:00.000Z',
  operatorId: 'op-1',
  operatorName: 'Casey Operator',
  toolVersion: '0.4.0',
  index: 0,
  prevHash: '',
  schemaVersion: 8
}
const ON_BODY = { ...OFF_BODY, enabled: true }

// Reproduced outside this codebase by `jq -cS` and by Python's sorted-key JSON.
const FROZEN_ENTRY_HASHES = {
  off: 'd0be6059941244a84f7b28db17197cfe9b54a1da22e02df735605f2e8afc5077',
  on: '20bf126c48176e8cdb89ab6caa995b64441e6f2994fe7d1ec0541d305ab2d8ab'
}

function entryHashOf(body: Record<string, unknown>): string {
  return createHash('sha256').update(canonicalStringify(body)).digest('hex')
}

function parse(body: Record<string, unknown>) {
  return ManifestEntrySchema.safeParse({ ...body, entryHash: 'f'.repeat(64) })
}

function verify(lines: string[]) {
  return verifyManifestChainText(lines.join('\n') + '\n', { publicKeyPem: getPublicKeyPem() })
}

describe('timestamping entry - frozen entry hashes', () => {
  it('pins the canonical hash of each state', () => {
    expect(entryHashOf(OFF_BODY)).toBe(FROZEN_ENTRY_HASHES.off)
    expect(entryHashOf(ON_BODY)).toBe(FROZEN_ENTRY_HASHES.on)
  })

  it.skipIf(!HAS_JQ)('canonicalizes the same through the Verify Runbook jq -cS recipe', () => {
    const line = JSON.stringify({ ...OFF_BODY, entryHash: 'f'.repeat(64), signature: 'sig' })
    const viaJq = execFileSync('/bin/sh', ['-c', VERIFY_RECIPES.canonicalEntryBody], {
      input: line,
      encoding: 'utf-8'
    })
    expect(viaJq).toBe(canonicalStringify(OFF_BODY))
  })
})

describe('timestamping entry - the schema', () => {
  it('admits both states at 8', () => {
    expect(parse(OFF_BODY).error?.issues).toBeUndefined()
    expect(parse(ON_BODY).error?.issues).toBeUndefined()
  })

  it('refuses the type under every stamp below 8', () => {
    for (const schemaVersion of [1, 2, 3, 4, 5, 6, 7]) {
      const result = parse({ ...OFF_BODY, schemaVersion })
      expect(
        result.error?.issues.map(({ path }) => path),
        `${schemaVersion}`
      ).toEqual([['schemaVersion']])
    }
  })

  it('refuses a state that is no boolean, and a missing one', () => {
    for (const enabled of [undefined, null, 'false', 0]) {
      const issues = parse({ ...OFF_BODY, enabled }).error?.issues
      expect(
        issues?.map(({ path }) => path),
        JSON.stringify(enabled)
      ).toEqual([['enabled']])
    }
  })

  it('refuses a field it does not have, and a missing one it does', () => {
    expect(parse({ ...OFF_BODY, reason: 'offline' }).success).toBe(false)
    for (const field of ['caseId', 'timestamp', 'operatorId', 'operatorName', 'toolVersion']) {
      expect(parse({ ...OFF_BODY, [field]: undefined }).success, field).toBe(false)
    }
  })
})

describe('timestamping entry - the writer', () => {
  it('has no input the app could write one from', () => {
    // Typecheck refuses the `true` once `ManifestEntryInput` gains the type.
    const unwritten: 'timestamping' extends ManifestEntryInput['type'] ? false : true = true
    expect(unwritten).toBe(true)
  })
})

describe('timestamping entry - chain verification', () => {
  it('verifies a signed chain holding both states', () => {
    const result = verify(buildSignedChain([SCHEMA_2_CAPTURE_BODY, OFF_BODY, ON_BODY]))
    expect(result.reason).toBeUndefined()
    expect(result.valid).toBe(true)
  })

  it('reports a state edited after signing as broken there', () => {
    const lines = buildSignedChain([SCHEMA_2_CAPTURE_BODY, OFF_BODY])
    const edited = verify([lines[0], lines[1].replace('"enabled":false', '"enabled":true')])
    expect(edited.valid).toBe(false)
    expect(edited.unsupported).toBeUndefined()
    expect(edited.brokenAt).toBe(1)
    expect(edited.reason).toBe('Entry hash mismatch')
  })

  it('reports a signed entry stamped 7 as broken there', () => {
    const result = verify(
      buildSignedChain([SCHEMA_2_CAPTURE_BODY, { ...OFF_BODY, schemaVersion: 7 }])
    )
    expect(result.unsupported).toBeUndefined()
    expect(result.brokenAt).toBe(1)
  })
})
