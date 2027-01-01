import { createHash } from 'crypto'
import { basename, join } from 'path'
import type { BrowserImportProfile, BrowserImportSite, ImportBrowser } from '@shared/types'
import {
  listChromiumSites,
  readChromiumCookies
} from '@main/services/persona/browserImport/chromiumCookies'
import type { SecretReader } from '@main/services/persona/browserImport/chromiumKey'
import { listChromiumProfiles } from '@main/services/persona/browserImport/chromiumProfiles'
import type {
  BrowserCookies,
  PickedSites,
  ProfileSearchDeps
} from '@main/services/persona/browserImport/cookieStore'
import { BrowserImportError } from '@main/services/persona/browserImport/cookieStore'
import {
  listFirefoxSites,
  readFirefoxCookies
} from '@main/services/persona/browserImport/firefoxCookies'
import { listFirefoxProfiles } from '@main/services/persona/browserImport/firefoxProfiles'

export { BrowserImportError } from '@main/services/persona/browserImport/cookieStore'
export type { BrowserCookies, PickedSites } from '@main/services/persona/browserImport/cookieStore'

// The browser profiles on this computer a Persona's cookies can come from, and the cookies of the
// sites picked from one (#541, ADR-0052).

export interface BrowserImportDeps extends ProfileSearchDeps {
  readSecret?: SecretReader
}

interface InstalledProfile {
  browser: ImportBrowser
  label: string
  name: string
  profileDir: string
  listSites: () => BrowserImportSite[]
  readCookies: (sites: PickedSites, nowSeconds: number) => BrowserCookies | Promise<BrowserCookies>
}

function installedProfiles(deps: BrowserImportDeps): InstalledProfile[] {
  const { platform, readSecret } = deps
  return [
    ...listFirefoxProfiles(deps).map((profile) => ({
      browser: 'firefox' as const,
      label: 'Firefox',
      name: profile.name,
      profileDir: profile.profileDir,
      listSites: () => listFirefoxSites(profile),
      readCookies: (sites: PickedSites, nowSeconds: number) =>
        readFirefoxCookies(profile, sites, nowSeconds)
    })),
    ...listChromiumProfiles(deps).map((profile) => ({
      browser: profile.browser,
      label: profile.label,
      name: profile.name,
      profileDir: join(profile.userDataDir, profile.folder),
      listSites: () => listChromiumSites(profile),
      readCookies: (sites: PickedSites, nowSeconds: number) =>
        readChromiumCookies(profile, sites, nowSeconds, { platform, readSecret })
    }))
  ]
}

// Names a profile to the renderer without its path. The profiles are found again for each call, so
// an id the renderer makes up finds nothing.
const idOf = ({ profileDir }: InstalledProfile): string =>
  createHash('sha256').update(profileDir).digest('hex').slice(0, 32)

function findProfile(id: string, deps: BrowserImportDeps): InstalledProfile {
  const profile = installedProfiles(deps).find((entry) => idOf(entry) === id)
  if (!profile) throw new BrowserImportError('SOURCE_PROFILE_UNKNOWN')
  return profile
}

// A browser lets two of its profiles have one name. The folder then tells them apart, because the
// wrong one would bring somebody else's accounts into the Persona.
export function listBrowserProfiles(deps: BrowserImportDeps = {}): BrowserImportProfile[] {
  const profiles = installedProfiles(deps)
  return profiles.map((profile) => {
    const { browser, label, name, profileDir } = profile
    const shared = profiles.filter((other) => other.browser === browser && other.name === name)
    return {
      id: idOf(profile),
      browser,
      label,
      name: shared.length > 1 ? `${name} (${basename(profileDir)})` : name
    }
  })
}

export function listBrowserSites(
  profileId: string,
  deps: BrowserImportDeps = {}
): BrowserImportSite[] {
  return findProfile(profileId, deps).listSites()
}

// Can raise a system prompt for the browser's key, for a browser that encrypts its cookies.
export async function readBrowserCookies(
  profileId: string,
  sites: PickedSites,
  nowSeconds: number,
  deps: BrowserImportDeps = {}
): Promise<BrowserCookies> {
  return findProfile(profileId, deps).readCookies(sites, nowSeconds)
}
