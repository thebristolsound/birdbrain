import { createHash } from 'crypto'
import type { BrowserImportProfile, BrowserImportSite } from '@shared/types'
import type { BrowserCookies, PickedSites } from '@main/services/persona/browserImport/cookieStore'
import { BrowserImportError } from '@main/services/persona/browserImport/cookieStore'
import {
  listFirefoxSites,
  readFirefoxCookies
} from '@main/services/persona/browserImport/firefoxCookies'
import type {
  FirefoxProfile,
  ProfileSearchDeps
} from '@main/services/persona/browserImport/firefoxProfiles'
import { listFirefoxProfiles } from '@main/services/persona/browserImport/firefoxProfiles'

export { BrowserImportError } from '@main/services/persona/browserImport/cookieStore'
export type { BrowserCookies, PickedSites } from '@main/services/persona/browserImport/cookieStore'

// The browser profiles on this computer a Persona's cookies can come from, and the cookies of the
// sites picked from one (#541, ADR-0052).

// Names a profile to the renderer without its path. The profiles are found again for each call, so
// an id the renderer makes up finds nothing.
const idOf = ({ profileDir }: FirefoxProfile): string =>
  createHash('sha256').update(profileDir).digest('hex').slice(0, 32)

function findProfile(id: string, deps: ProfileSearchDeps): FirefoxProfile {
  const profile = listFirefoxProfiles(deps).find((entry) => idOf(entry) === id)
  if (!profile) throw new BrowserImportError('SOURCE_PROFILE_UNKNOWN')
  return profile
}

export function listBrowserProfiles(deps: ProfileSearchDeps = {}): BrowserImportProfile[] {
  return listFirefoxProfiles(deps).map((profile) => ({
    id: idOf(profile),
    browser: 'firefox',
    name: profile.name
  }))
}

export function listBrowserSites(
  profileId: string,
  deps: ProfileSearchDeps = {}
): BrowserImportSite[] {
  return listFirefoxSites(findProfile(profileId, deps))
}

export function readBrowserCookies(
  profileId: string,
  sites: PickedSites,
  nowSeconds: number,
  deps: ProfileSearchDeps = {}
): BrowserCookies {
  return readFirefoxCookies(findProfile(profileId, deps), sites, nowSeconds)
}
