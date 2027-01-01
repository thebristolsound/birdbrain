import { existsSync, readFileSync } from 'fs'
import { homedir } from 'os'
import { isAbsolute, join } from 'path'
import type { ImportBrowser } from '@shared/types'
import type { ProfileSearchDeps } from '@main/services/persona/browserImport/cookieStore'

// The profiles of the Chromium browsers a Persona's cookies can come from (#2949, ADR-0052). None
// on Windows: Chrome and Edge there keep other programs from reading their cookies, and Birdbrain
// does not work around that.

export type ChromiumBrowser = Exclude<ImportBrowser, 'firefox'>

interface ChromiumBrowserSource {
  browser: ChromiumBrowser
  label: string
  // Under `~/Library/Application Support`.
  macFolder: string
  // Under the configuration folder, `~/.config` unless the environment names another.
  linuxFolder: string
  // The item that holds the browser's cookie key in the macOS keychain.
  keychain: { service: string; account: string }
  // The `application` attribute of the browser's key in a Linux keyring.
  keyringApplication: string
}

export const CHROMIUM_BROWSERS: readonly ChromiumBrowserSource[] = [
  {
    browser: 'chrome',
    label: 'Google Chrome',
    macFolder: 'Google/Chrome',
    linuxFolder: 'google-chrome',
    keychain: { service: 'Chrome Safe Storage', account: 'Chrome' },
    keyringApplication: 'chrome'
  },
  {
    browser: 'chromium',
    label: 'Chromium',
    macFolder: 'Chromium',
    linuxFolder: 'chromium',
    keychain: { service: 'Chromium Safe Storage', account: 'Chromium' },
    keyringApplication: 'chromium'
  },
  {
    browser: 'brave',
    label: 'Brave',
    macFolder: 'BraveSoftware/Brave-Browser',
    linuxFolder: 'BraveSoftware/Brave-Browser',
    keychain: { service: 'Brave Safe Storage', account: 'Brave' },
    keyringApplication: 'brave'
  },
  {
    browser: 'edge',
    label: 'Microsoft Edge',
    macFolder: 'Microsoft Edge',
    linuxFolder: 'microsoft-edge',
    keychain: { service: 'Microsoft Edge Safe Storage', account: 'Microsoft Edge' },
    // Edge 159 on Linux reads and writes Chromium's item, and has none under a name of its own.
    keyringApplication: 'chromium'
  }
]

export interface ChromiumProfile {
  browser: ChromiumBrowser
  // The browser's own name.
  label: string
  // The folder that holds every profile of the browser, and the lock it takes while it runs.
  userDataDir: string
  // The profile's folder in `userDataDir`, such as `Default` or `Profile 1`.
  folder: string
  // What the browser calls the profile.
  name: string
  cookieFile: string
}

function userDataDirOf(source: ChromiumBrowserSource, deps: ProfileSearchDeps): string | null {
  const { platform = process.platform, home = homedir(), env = process.env } = deps
  if (platform === 'darwin') return join(home, 'Library/Application Support', source.macFolder)
  if (platform !== 'linux') return null
  // Chrome and Chromium look at a variable of their own first.
  const names =
    source.browser === 'chrome' || source.browser === 'chromium'
      ? ['CHROME_CONFIG_HOME', 'XDG_CONFIG_HOME']
      : ['XDG_CONFIG_HOME']
  const named = names.map((name) => env[name]).find((value) => value && isAbsolute(value))
  return join(named ?? join(home, '.config'), source.linuxFolder)
}

// A browser that moved the file into `Network` can leave the older one behind, so `Network` is first.
function cookieFileIn(profileDir: string): string | undefined {
  return [join(profileDir, 'Network', 'Cookies'), join(profileDir, 'Cookies')].find(existsSync)
}

// The names come from a file another program writes, so each is checked before it joins a path.
const isFolderName = (name: string): boolean =>
  name !== '' && name !== '.' && name !== '..' && !/[\\/\0]/.test(name)

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

// Folder and name of each profile the browser lists. A `Local State` that is absent or cannot be
// read leaves `Default`, the one folder every Chromium browser starts with.
function listedProfiles(userDataDir: string): { folder: string; name: string }[] {
  const fallback = [{ folder: 'Default', name: 'Default' }]
  let state: unknown
  try {
    state = JSON.parse(readFileSync(join(userDataDir, 'Local State'), 'utf8'))
  } catch {
    return fallback
  }
  const profile = isRecord(state) ? state.profile : undefined
  const cache = isRecord(profile) ? profile.info_cache : undefined
  if (!isRecord(cache)) return fallback
  const listed = Object.entries(cache)
    .filter(([folder]) => isFolderName(folder))
    .map(([folder, info]) => {
      const name = isRecord(info) && typeof info.name === 'string' ? info.name.trim() : ''
      return { folder, name: name || folder }
    })
  return listed.length > 0 ? listed : fallback
}

// Every profile that has a cookie file. It starts no browser, reads no cookie and no key, and
// writes nothing. A browser that is not installed gives no row.
export function listChromiumProfiles(deps: ProfileSearchDeps = {}): ChromiumProfile[] {
  return CHROMIUM_BROWSERS.flatMap((source) => {
    const userDataDir = userDataDirOf(source, deps)
    if (userDataDir === null || !existsSync(userDataDir)) return []
    return listedProfiles(userDataDir).flatMap(({ folder, name }) => {
      const cookieFile = cookieFileIn(join(userDataDir, folder))
      const { browser, label } = source
      return cookieFile ? [{ browser, label, userDataDir, folder, name, cookieFile }] : []
    })
  })
}
