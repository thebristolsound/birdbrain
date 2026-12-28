import { spawnSync } from 'child_process'
import { PACKAGE_ROOT_FILES } from '../../src/packages/evidence-package-layout/index'

export interface VerifyRun {
  status: number
  /** Standard output, with standard error after it when the script did not exit 0. */
  output: string
  /** Standard error whatever the status, for what a shell says of a command it cannot run. */
  stderr: string
}

export interface VerifyRunOptions {
  /** Replaces the whole environment, so a test can withhold a tool from PATH. */
  env?: NodeJS.ProcessEnv
  args?: string[]
}

/**
 * Runs the verify.sh an unpacked Evidence Package ships, from the package
 * directory, under `/bin/sh`. Callers gate on HAS_OPENSSL and HAS_JQ.
 */
export function runVerifyScript(dir: string, { env, args = [] }: VerifyRunOptions = {}): VerifyRun {
  const run = spawnSync('/bin/sh', [PACKAGE_ROOT_FILES.verifyScript, ...args], {
    cwd: dir,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: env ?? process.env
  })
  const status = run.status ?? 1
  return {
    status,
    output: status === 0 ? run.stdout : `${run.stdout ?? ''}${run.stderr ?? ''}`,
    stderr: run.stderr ?? ''
  }
}
