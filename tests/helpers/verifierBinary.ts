import { existsSync } from 'fs'
import { resolve } from 'path'

const binaryName = process.platform === 'win32' ? 'birdbrain-verify.exe' : 'birdbrain-verify'

/** Where `pnpm build:verifier` puts the program. */
export const VERIFIER_BINARY_PATH = resolve(__dirname, '..', '..', 'dist', 'verifier', binaryName)

// Same purpose as helpers/openssl.ts: with BIRDBRAIN_REQUIRE_VERIFIER_BINARY=1 a missing program
// is a failure and not a silent skip. Only the `test-shard` job in ci.yml sets it, because only
// that job builds the program first. CI=true is not the signal, as it is in helpers/jq.ts:
// test-reliability.yml runs these tests in CI without a built program.
export const verifierBinaryIsPresent = (env: NodeJS.ProcessEnv, path: string): boolean => {
  const present = existsSync(path)
  if (env.BIRDBRAIN_REQUIRE_VERIFIER_BINARY === '1' && !present) {
    throw new Error(
      `BIRDBRAIN_REQUIRE_VERIFIER_BINARY=1 but there is no built verifier at ${path}. ` +
        'The tests of the built program cannot run. Run `pnpm build:verifier` first.'
    )
  }
  return present
}

/** True when the tests of the built program should run. */
export const HAS_VERIFIER_BINARY = verifierBinaryIsPresent(process.env, VERIFIER_BINARY_PATH)
