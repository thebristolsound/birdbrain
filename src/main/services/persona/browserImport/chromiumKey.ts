import { execFile } from 'child_process'
import { existsSync } from 'fs'
import { join } from 'path'
import { app } from 'electron'
import type { ChromiumBrowser } from '@main/services/persona/browserImport/chromiumProfiles'
import { CHROMIUM_BROWSERS } from '@main/services/persona/browserImport/chromiumProfiles'

// The secret a Chromium browser derives its cookie key from, read from the system's key store
// (#2949). Reading it can raise a system prompt, so the importer asks only after the Operator
// chose what to import, and only when a picked cookie needs it. No secret, and no text of an
// error from a key store, is logged or passed on.

// Why the key store gave no secret.
// - `refused`: on macOS the prompt was refused or closed, or the keychain failed. The library's
//   `NoStorageAccess` covers a refusal and a keychain it cannot use, and its `PlatformFailure`
//   any status it has no name for, so neither says that nobody was asked.
// - `locked`: on Linux the keyring stayed locked.
// - `missing`: the key store holds no key of this browser.
// - `unavailable`: no keyring answered, or this build has no working reader for the key store.
export type KeyProblem = 'refused' | 'locked' | 'missing' | 'unavailable'

// The caller clears `secret` after use. Copies that Node made on the way go with garbage collection.
export type SecretResult = { secret: Buffer } | { problem: KeyProblem }

export type SecretReader = (browser: ChromiumBrowser) => Promise<SecretResult>

interface KeychainEntry {
  getSecret(): Promise<ArrayLike<number> | null>
}

export interface KeyReaderDeps {
  platform?: NodeJS.Platform
  openKeychainEntry?: (service: string, account: string) => Promise<KeychainEntry>
  helperPath?: string
  helperTimeoutMs?: number
}

const KEYRING_HELPER = 'birdbrain-keyring-secret'

// The exit statuses of native/keyring-secret/main.c.
const HELPER_PROBLEMS: Readonly<Record<number, KeyProblem>> = { 2: 'missing', 3: 'locked' }

// How long the keyring's own unlock prompt may stand open.
const HELPER_TIMEOUT_MS = 5 * 60 * 1000

// Loaded on macOS alone, when an import first needs a key: no other system uses the library.
async function openKeychainEntry(service: string, account: string): Promise<KeychainEntry> {
  const { AsyncEntry } = await import('@napi-rs/keyring')
  return new AsyncEntry(service, account)
}

// `scripts/build-keyring-helper.mjs` writes the program to `out/native`, and electron-builder
// copies it into the package's resources.
function packagedHelperPath(): string {
  const folder = app.isPackaged ? process.resourcesPath : join(process.cwd(), 'out', 'native')
  return join(folder, KEYRING_HELPER)
}

function runHelper(path: string, application: string, timeout: number): Promise<SecretResult> {
  return new Promise((resolve) => {
    const options = { encoding: 'buffer', timeout } as const
    execFile(path, [application], options, (error, stdout) => {
      if (!error) {
        // A success that carries no secret is no success.
        resolve(stdout.length > 0 ? { secret: stdout } : { problem: 'unavailable' })
        return
      }
      stdout.fill(0)
      // Stopped at the time limit: nobody answered the unlock prompt.
      if (error.killed) resolve({ problem: 'locked' })
      else resolve({ problem: HELPER_PROBLEMS[Number(error.code)] ?? 'unavailable' })
    })
  })
}

async function readKeychain(
  { service, account }: { service: string; account: string },
  open: NonNullable<KeyReaderDeps['openKeychainEntry']>
): Promise<SecretResult> {
  let entry: KeychainEntry
  try {
    entry = await open(service, account)
  } catch {
    // The library did not load, so no prompt showed.
    return { problem: 'unavailable' }
  }
  let bytes: ArrayLike<number> | null
  try {
    bytes = await entry.getSecret()
  } catch {
    return { problem: 'refused' }
  }
  return bytes && bytes.length > 0 ? { secret: Buffer.from(bytes) } : { problem: 'missing' }
}

export async function readBrowserSecret(
  browser: ChromiumBrowser,
  deps: KeyReaderDeps = {}
): Promise<SecretResult> {
  const { platform = process.platform } = deps
  const source = CHROMIUM_BROWSERS.find((entry) => entry.browser === browser)
  if (!source) return { problem: 'unavailable' }
  if (platform === 'darwin') {
    return readKeychain(source.keychain, deps.openKeychainEntry ?? openKeychainEntry)
  }
  const helper = deps.helperPath ?? packagedHelperPath()
  if (platform !== 'linux' || !existsSync(helper)) return { problem: 'unavailable' }
  return runHelper(helper, source.keyringApplication, deps.helperTimeoutMs ?? HELPER_TIMEOUT_MS)
}
