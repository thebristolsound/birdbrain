import type Database from 'better-sqlite3'
import type { BrowserImportSite } from '@shared/types'
import type {
  BrowserCookies,
  HostCount,
  PickedSites
} from '@main/services/persona/browserImport/cookieStore'
import {
  countOfPicked,
  pickedHosts,
  sitesOf,
  withCookieStore
} from '@main/services/persona/browserImport/cookieStore'
import type { FirefoxProfile } from '@main/services/persona/browserImport/firefoxProfiles'
import { firefoxProfileInUse } from '@main/services/persona/browserImport/firefoxProfiles'
import type { CookieSameSite, ImportedCookie } from '@main/services/persona/cookieFiles/types'
import { isExpired } from '@main/services/persona/cookieFiles/types'

// Reads the cookies of the sites the Operator picked from a Firefox profile (#2947, ADR-0052).
// Firefox keeps the values unencrypted, and keeps a cookie with no expiry date out of this file,
// so a sign-in that ends when Firefox closes is not here.

// From this `user_version` on, an unset SameSite has a value of its own.
const SAME_SITE_UNSET_VERSION = 15

// From this `user_version` on, `expiry` is in milliseconds.
const EXPIRY_MS_VERSION = 16

// `originAttributes` is empty for a cookie of an ordinary tab. It names the container, or the site
// a partitioned cookie was set under, for the others. A private window's cookies are never here.
const ORDINARY = "originAttributes = ''"

interface CookieRow {
  host: string
  name: string
  value: string
  path: string
  expires: number
  secure: number
  httpOnly: number
  sameSite: number | null
}

const SAME_SITE: Readonly<Record<number, CookieSameSite>> = {
  0: 'no_restriction',
  1: 'lax',
  2: 'strict'
}

// Before version 15 a cookie with no SameSite was stored as None, or as Lax beside a
// `rawSameSite` of None. Both could widen where the cookie is sent or claim what the site never
// said, so neither is read as a value. Firefox's own step to version 15 leaves some of the first
// kind stored as None, and those cannot be told from a real None.
function sameSiteColumn(db: Database.Database, version: number): string {
  if (version >= SAME_SITE_UNSET_VERSION) return 'sameSite'
  const columns = (db.pragma('table_info(moz_cookies)') as { name: string }[]).map(
    ({ name }) => name
  )
  if (!columns.includes('sameSite')) return 'NULL'
  const unset = columns.includes('rawSameSite') ? 'sameSite = 0 OR rawSameSite = 0' : 'sameSite = 0'
  return `CASE WHEN ${unset} THEN NULL ELSE sameSite END`
}

const hostsWhere = (db: Database.Database, condition: string): HostCount[] =>
  db
    .prepare(`SELECT host, COUNT(*) AS cookies FROM moz_cookies WHERE ${condition} GROUP BY host`)
    .all() as HostCount[]

// The hosts that have a cookie a Persona can take. A site with isolated cookies alone is not in
// the list, because picking it would import nothing.
const importableHosts = (db: Database.Database): HostCount[] => hostsWhere(db, ORDINARY)

const source = ({ cookieFile, profileDir }: FirefoxProfile) => ({
  cookieFile,
  inUse: () => firefoxProfileInUse(profileDir)
})

export function listFirefoxSites(profile: FirefoxProfile): BrowserImportSite[] {
  return withCookieStore(source(profile), (db) => sitesOf(importableHosts(db)))
}

function toImportedCookie(row: CookieRow, line: number): ImportedCookie {
  return {
    line,
    name: row.name,
    value: row.value,
    domain: row.host,
    hostOnly: !row.host.startsWith('.'),
    path: row.path,
    secure: row.secure === 1,
    httpOnly: row.httpOnly === 1,
    expirationDate: row.expires,
    sameSite: (row.sameSite === null ? undefined : SAME_SITE[row.sameSite]) ?? 'unspecified'
  }
}

export function readFirefoxCookies(
  profile: FirefoxProfile,
  sites: PickedSites,
  nowSeconds: number
): BrowserCookies {
  return withCookieStore(source(profile), (db) => {
    const picked = JSON.stringify(pickedHosts(importableHosts(db), sites))
    const version = db.pragma('user_version', { simple: true }) as number
    const expires = version >= EXPIRY_MS_VERSION ? 'expiry / 1000' : 'expiry'
    const rows = db
      .prepare(
        `SELECT host, name, value, path, ${expires} AS expires, isSecure AS secure,
                isHttpOnly AS httpOnly, ${sameSiteColumn(db, version)} AS sameSite
         FROM moz_cookies WHERE ${ORDINARY} AND host IN (SELECT value FROM json_each(?))
         ORDER BY host, path, name`
      )
      .all(picked) as CookieRow[]
    // Over every host of the site: one that has isolated cookies alone is not in `picked`.
    const isolated = countOfPicked(hostsWhere(db, `NOT ${ORDINARY}`), sites)
    const result: BrowserCookies = { cookies: [], rejected: [], isolated, undecryptable: 0 }
    rows.forEach((row, index) => {
      const cookie = toImportedCookie(row, index + 1)
      if (isExpired(cookie, nowSeconds)) {
        result.rejected.push({ line: cookie.line, reason: 'expired' })
      } else {
        result.cookies.push(cookie)
      }
    })
    return result
  })
}
