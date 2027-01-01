/**
 * Compiles native/keyring-secret/main.c, the program that reads a Chromium browser's cookie key
 * from a Linux keyring (#2949), to out/native/. The Linux packages carry it in their resources
 * (`build.linux.extraResources` in package.json), and a development run reads it from out/native/. No
 * development script builds it: run `pnpm build:keyring-helper` once, or an import that needs a key
 * says that the key store cannot be read.
 *
 * It needs a C compiler and no development package, because the program opens libsecret when it
 * runs. Only x64 Linux has the program for now: on any other system this does nothing, and an
 * import there reads the cookies that need no keyring.
 */

import { execFileSync } from 'child_process'
import { mkdirSync } from 'fs'
import { dirname, join, resolve } from 'path'
import { fileURLToPath } from 'url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SOURCE = join(ROOT, 'native/keyring-secret/main.c')
const FLAGS = [
  '-std=c11',
  '-O2',
  '-s',
  '-Wall',
  '-Wextra',
  '-Werror',
  '-fPIE',
  '-pie',
  '-fstack-protector-strong',
  '-Wl,-z,relro,-z,now'
]

/**
 * Returns the path of the program, or null where there is none to build. A compiler that is
 * absent or fails throws, so that no Linux package is made without the program.
 *
 * @param {{ platform?: string, arch?: string, outDir?: string }} [options]
 * @returns {string | null}
 */
export function buildKeyringHelper({
  platform = process.platform,
  arch = process.arch,
  outDir = join(ROOT, 'out/native')
} = {}) {
  if (platform !== 'linux' || arch !== 'x64') return null
  mkdirSync(outDir, { recursive: true })
  const output = join(outDir, 'birdbrain-keyring-secret')
  execFileSync('cc', [...FLAGS, '-o', output, SOURCE, '-ldl'], { stdio: 'inherit' })
  return output
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const output = buildKeyringHelper()
  console.log(
    output
      ? `build-keyring-helper: wrote ${output}`
      : `build-keyring-helper: nothing to build on ${process.platform} ${process.arch}`
  )
}
