import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { verifierBinaryIsPresent } from '../helpers/verifierBinary'

describe('whether the built verifier can be tested', () => {
  let dir: string
  let built: string
  let missing: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'verifier-binary-'))
    built = join(dir, 'birdbrain-verify')
    missing = join(dir, 'not-built')
    writeFileSync(built, '')
  })

  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('fails when the program is required and missing, and says how to build it', () => {
    const required = { BIRDBRAIN_REQUIRE_VERIFIER_BINARY: '1' }
    expect(() => verifierBinaryIsPresent(required, missing)).toThrow('pnpm build:verifier')
  })

  it('reports a missing program as absent when it is not required', () => {
    expect(verifierBinaryIsPresent({}, missing)).toBe(false)
  })

  it('does not take CI alone as the requirement', () => {
    expect(verifierBinaryIsPresent({ CI: 'true' }, missing)).toBe(false)
  })

  it.each([{}, { BIRDBRAIN_REQUIRE_VERIFIER_BINARY: '1' }])(
    'reports a built program as present with %o',
    (env) => {
      expect(verifierBinaryIsPresent(env, built)).toBe(true)
    }
  )
})
