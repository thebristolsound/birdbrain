import { describe, expect, it } from 'vitest'
import {
  assertBundleIsClean
  // @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
} from '../scripts/build-verifier.mjs'

// esbuild inlines an installed package, so a forbidden import leaves no `require()` in the bundle
// to look for. What gives it away is the list of files esbuild read, with pnpm's paths (#847).
const ALLOWED = [
  'src/verifier/cli.ts',
  'src/shared/verify/index.ts',
  'src/shared/schemas.ts',
  'src/packages/evidence-package-layout/index.ts',
  'node_modules/.pnpm/zod@4.6.7/node_modules/zod/index.js',
  'node_modules/.pnpm/@peculiar+asn1-tsp@2.11.1/node_modules/@peculiar/asn1-tsp/build/index.js'
]
const CLEAN_CODE = 'const fs = require("fs")'

describe('the import check of the verifier build', () => {
  it('accepts the files the verifier is made of', () => {
    expect(() => assertBundleIsClean(ALLOWED, CLEAN_CODE)).not.toThrow()
  })

  it.each([
    'node_modules/.pnpm/electron@45.8.2/node_modules/electron/index.js',
    'node_modules/.pnpm/better-sqlite3@13.2.0/node_modules/better-sqlite3/lib/index.js',
    'node_modules/.pnpm/keytar@7.9.0/node_modules/keytar/lib/keytar.js',
    'node_modules/.pnpm/hono@5.0.5/node_modules/hono/dist/index.js',
    'node_modules/hono/dist/index.js',
    'src/main/services/manifest.ts',
    '../birdbrain/src/main/services/manifest.ts'
  ])('refuses a bundle that took in %s, and names it', (input) => {
    expect(() => assertBundleIsClean([...ALLOWED, input], CLEAN_CODE)).toThrow(input)
  })

  it('does not take a package whose name only starts like a forbidden one for it', () => {
    const input = 'node_modules/.pnpm/electron-log@5.0.0/node_modules/electron-log/index.js'
    expect(() => assertBundleIsClean([...ALLOWED, input], CLEAN_CODE)).not.toThrow()
  })

  it('refuses an empty list of files, which shows nothing about the bundle', () => {
    expect(() => assertBundleIsClean([], CLEAN_CODE)).toThrow('no input files')
  })

  // An import esbuild leaves external is not in the list of files, only in the text.
  it.each(['electron', 'better-sqlite3', 'keytar', 'hono'])(
    'refuses a bundle that still requires %s',
    (name) => {
      expect(() => assertBundleIsClean(ALLOWED, `require("${name}")`)).toThrow('forbidden imports')
    }
  )
})
