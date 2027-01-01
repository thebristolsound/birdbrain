import { existsSync, readFileSync, statSync } from 'fs'
import Database from 'better-sqlite3'
import { parse } from 'tldts'
import type { BrowserImportSite } from '@shared/types'
import type { CookieParseResult } from '@main/services/persona/cookieFiles/types'

// What the readers of installed browsers share (#541, ADR-0052). A reader opens the cookie
// database of one profile and no other file that holds the browser's data. The database is read
// into memory, so no copy of it is ever on disk and nothing is left to clean up after a crash.

export type BrowserImportCode =
  | 'SOURCE_BROWSER_RUNNING'
  | 'COOKIE_STORE_UNREADABLE'
  | 'SOURCE_PROFILE_UNKNOWN'
  | 'NO_SITE_PICKED'
  | 'SITE_UNKNOWN'
  | 'KEY_REFUSED'
  | 'KEYRING_LOCKED'
  | 'KEY_MISSING'
  | 'KEYRING_UNAVAILABLE'

const MESSAGES: Readonly<Record<BrowserImportCode, string>> = {
  SOURCE_BROWSER_RUNNING: 'The browser is open. Close it and try again. Nothing changed.',
  COOKIE_STORE_UNREADABLE:
    'Birdbrain could not read the cookies of this browser profile. Open the browser, close it, ' +
    'and try again. Nothing changed.',
  SOURCE_PROFILE_UNKNOWN: 'This browser profile is no longer on this computer. Nothing changed.',
  NO_SITE_PICKED: 'No site was picked. Nothing changed.',
  SITE_UNKNOWN: 'The browser no longer has cookies for a picked site. Nothing changed.',
  KEY_REFUSED:
    "macOS did not give Birdbrain the browser's key. Try again and choose Allow. Nothing changed.",
  KEYRING_LOCKED: 'The keyring is locked. Unlock it and try again. Nothing changed.',
  KEY_MISSING: "The browser's key is not on this computer. Nothing changed.",
  KEYRING_UNAVAILABLE: 'Birdbrain cannot read the key store of this computer. Nothing changed.'
}

// Carries no site, no cookie, no path and no text of another error, because a message can reach
// the log and a problem report.
export class BrowserImportError extends Error {
  constructor(readonly code: BrowserImportCode) {
    super(MESSAGES[code])
    this.name = 'BrowserImportError'
  }
}

// The cookies a reader hands over. `line` of each is its place among the rows that were read.
export interface BrowserCookies extends CookieParseResult {
  // Cookies of the picked sites that the browser keeps apart, by container or by the site they
  // were set under. A Persona's session cannot keep them apart, so they are left out.
  isolated: number
  // Cookies of the picked sites that no key on this computer opens. Firefox encrypts none.
  undecryptable: number
}

// The sites to read: names that the site list gave for the same profile, or every one.
export type PickedSites = readonly string[] | 'every'

// Where to look for profiles. Each part defaults to this computer's own.
export interface ProfileSearchDeps {
  platform?: NodeJS.Platform
  home?: string
  env?: Readonly<Record<string, string | undefined>>
}

export interface CookieStoreSource {
  cookieFile: string
  inUse: () => boolean
}

// Far above what a browser keeps, which is a few thousand cookies of at most 4 KB each. A larger
// file is not read into memory.
const MAX_COOKIE_STORE_BYTES = 256 * 1024 * 1024

// A journal or a write-ahead log with content belongs to a change that did not finish, so the
// file alone is not what the browser would read.
const hasUnfinishedChange = (file: string): boolean =>
  ['-journal', '-wal'].some((end) => existsSync(file + end) && statSync(file + end).size > 0)

// Runs `read` over a copy of a browser's database that is in memory alone.
export function readInMemory<T>(path: string, read: (db: Database.Database) => T): T {
  const file = readFileSync(path)
  // Bytes 18 and 19 say whether the file uses a write-ahead log, which a database in memory
  // cannot.
  if (file[18] === 2 && file[19] === 2) file.fill(1, 18, 20)
  const db = new Database(file, { readonly: true })
  try {
    // A sort that outgrows SQLite's cache would otherwise write rows to a temporary file.
    db.pragma('temp_store = MEMORY')
    return read(db)
  } finally {
    db.close()
  }
}

// Runs `read` over a cookie database. The lock is checked before the file is read and after,
// because the browser can start or close in between.
export function withCookieStore<T>(
  { cookieFile, inUse }: CookieStoreSource,
  read: (db: Database.Database) => T
): T {
  try {
    if (inUse()) throw new BrowserImportError('SOURCE_BROWSER_RUNNING')
    if (statSync(cookieFile).size > MAX_COOKIE_STORE_BYTES) {
      throw new BrowserImportError('COOKIE_STORE_UNREADABLE')
    }
    return readInMemory(cookieFile, (db) => {
      if (inUse()) throw new BrowserImportError('SOURCE_BROWSER_RUNNING')
      if (hasUnfinishedChange(cookieFile)) throw new BrowserImportError('COOKIE_STORE_UNREADABLE')
      return read(db)
    })
  } catch (err) {
    if (err instanceof BrowserImportError) throw err
    throw new BrowserImportError('COOKIE_STORE_UNREADABLE')
  }
}

// The registrable domain on the public suffix list's ICANN section, so that
// `accounts.example.com` and `.example.com` are one site. An address, or a host with no such
// domain, is its own.
function siteOf(hostKey: string): string {
  const host = hostKey.replace(/^\./, '')
  return parse(host).domain ?? host
}

export interface HostCount {
  host: string
  cookies: number
}

export function sitesOf(hosts: readonly HostCount[]): BrowserImportSite[] {
  const counts = new Map<string, number>()
  for (const { host, cookies } of hosts) {
    counts.set(siteOf(host), (counts.get(siteOf(host)) ?? 0) + cookies)
  }
  return [...counts]
    .map(([site, cookies]) => ({ site, cookies }))
    .sort((a, b) => (a.site < b.site ? -1 : 1))
}

// How many of these cookies belong to a picked site, whichever of its hosts set them.
export function countOfPicked(hosts: readonly HostCount[], sites: PickedSites): number {
  return hosts
    .filter(({ host }) => sites === 'every' || sites.includes(siteOf(host)))
    .reduce((total, { cookies }) => total + cookies, 0)
}

// The hosts to put in the query's filter. Throws for a pick that is empty or that the profile
// has no cookie for, so that an import never goes on with less than the Operator picked.
export function pickedHosts(hosts: readonly HostCount[], sites: PickedSites): string[] {
  if (sites.length === 0) throw new BrowserImportError('NO_SITE_PICKED')
  if (sites === 'every') return hosts.map(({ host }) => host)
  const wanted = new Set(sites)
  const picked = hosts.filter(({ host }) => wanted.has(siteOf(host)))
  const found = new Set(picked.map(({ host }) => siteOf(host)))
  if ([...wanted].some((site) => !found.has(site))) throw new BrowserImportError('SITE_UNKNOWN')
  return picked.map(({ host }) => host)
}
