import { createDecipheriv, createHash, pbkdf2Sync } from 'crypto'
import { existsSync, readFileSync, statSync } from 'fs'
import Database from 'better-sqlite3'
import { parse } from 'tldts'
import { profileInUse } from '@main/services/launchedBrowser/profiles'
import type { KeyProblem, SecretReader } from '@main/services/persona/browserImport/chromiumKey'
import { readBrowserSecret } from '@main/services/persona/browserImport/chromiumKey'
import type { ChromiumProfile } from '@main/services/persona/browserImport/chromiumProfiles'
import type { CookieSameSite, ImportedCookie } from '@main/services/persona/cookieFiles/types'

// Reads the cookies of the sites the Operator picked from a profile of an installed Chromium
// browser (#2949, ADR-0052). It reads the cookie file and no other file that holds the browser's
// data. The file is read into memory, so no copy of it is ever on disk, and a cookie of a site
// that was not picked leaves neither the query nor its encryption.

export type BrowserImportCode =
  | 'SOURCE_BROWSER_RUNNING'
  | 'COOKIE_STORE_UNREADABLE'
  | 'NO_SITE_PICKED'
  | 'SITE_UNKNOWN'
  | 'KEY_REFUSED'
  | 'KEYRING_LOCKED'
  | 'KEY_MISSING'
  | 'KEYRING_UNAVAILABLE'

const MESSAGES: Readonly<Record<BrowserImportCode, string>> = {
  SOURCE_BROWSER_RUNNING: 'The browser is open. Close it and import again. Nothing changed.',
  COOKIE_STORE_UNREADABLE:
    'Birdbrain could not read the cookies of this profile. Open the browser, close it, and ' +
    'import again. Nothing changed.',
  NO_SITE_PICKED: 'No site was picked. Nothing changed.',
  SITE_UNKNOWN: 'This profile no longer has cookies for a picked site. Nothing changed.',
  KEY_REFUSED:
    "macOS did not give Birdbrain the browser's key. Import again and choose Allow. Nothing changed.",
  KEYRING_LOCKED: 'The keyring is locked. Unlock it and import again. Nothing changed.',
  KEY_MISSING: "The browser's key is not on this computer. Nothing changed.",
  KEYRING_UNAVAILABLE: 'Birdbrain cannot read the key store of this computer. Nothing changed.'
}

const KEY_CODES: Readonly<Record<KeyProblem, BrowserImportCode>> = {
  refused: 'KEY_REFUSED',
  locked: 'KEYRING_LOCKED',
  missing: 'KEY_MISSING',
  unavailable: 'KEYRING_UNAVAILABLE'
}

// Carries no site, no cookie, no path and no text of another error, because a message can reach
// the log and a problem report.
export class BrowserImportError extends Error {
  constructor(readonly code: BrowserImportCode) {
    super(MESSAGES[code])
    this.name = 'BrowserImportError'
  }
}

export interface BrowserSite {
  site: string
  cookies: number
}

export interface BrowserCookies {
  cookies: ImportedCookie[]
  expired: number
  // Kept apart by the site they were set under, which a Persona's session cannot do.
  partitioned: number
  undecryptable: number
  // Set when the key was needed and not found, and cookies that do not need it were read.
  keyProblem: KeyProblem | null
}

export interface ChromiumReadDeps {
  platform?: NodeJS.Platform
  readSecret?: SecretReader
  inUse?: (userDataDir: string) => boolean
  nowSeconds?: number
}

interface CookieRow {
  host: string
  name: string
  value: string
  encrypted: Buffer
  path: string
  expires: number | null
  secure: number
  httpOnly: number
  sameSite: number
}

// Seconds from 1601-01-01, where Chromium's clock starts, to the Unix epoch.
const CHROMIUM_EPOCH_S = 11_644_473_600

// From this version of the cookie table, each value is encrypted behind a hash of its host.
const HOST_HASH_VERSION = 24
const HOST_HASH_BYTES = 32

const SAME_SITE: Readonly<Record<number, CookieSameSite>> = {
  0: 'no_restriction',
  1: 'lax',
  2: 'strict'
}

// The registrable domain, so that `accounts.example.com` and `.example.com` are one site. An
// address, or a host with no such domain, is its own.
function siteOf(hostKey: string): string {
  const host = hostKey.replace(/^\./, '')
  return parse(host).domain ?? host
}

// Far above what a browser keeps, which is a few thousand cookies of at most 4 KB each. A larger
// file is not read into memory.
const MAX_COOKIE_STORE_BYTES = 256 * 1024 * 1024

// A journal or a write-ahead log with content belongs to a change that did not finish, so the
// file alone is not what the browser would read.
const hasUnfinishedChange = (file: string): boolean =>
  ['-journal', '-wal'].some((end) => existsSync(file + end) && statSync(file + end).size > 0)

// Runs `read` over the profile's cookie table. The lock is checked before the file is read and
// after, because the browser can start or close in between.
function withStore<T>(
  { cookieFile, userDataDir }: ChromiumProfile,
  inUse: (userDataDir: string) => boolean,
  read: (db: Database.Database) => T
): T {
  let db: Database.Database | undefined
  try {
    if (inUse(userDataDir)) throw new BrowserImportError('SOURCE_BROWSER_RUNNING')
    if (statSync(cookieFile).size > MAX_COOKIE_STORE_BYTES) {
      throw new BrowserImportError('COOKIE_STORE_UNREADABLE')
    }
    const file = readFileSync(cookieFile)
    if (inUse(userDataDir)) throw new BrowserImportError('SOURCE_BROWSER_RUNNING')
    if (hasUnfinishedChange(cookieFile)) throw new BrowserImportError('COOKIE_STORE_UNREADABLE')
    // Bytes 18 and 19 say whether the file uses a write-ahead log, which a database in memory
    // cannot. The log is absent or empty here, so the file holds everything.
    if (file[18] === 2 && file[19] === 2) file.fill(1, 18, 20)
    db = new Database(file, { readonly: true })
    return read(db)
  } catch (err) {
    if (err instanceof BrowserImportError) throw err
    throw new BrowserImportError('COOKIE_STORE_UNREADABLE')
  } finally {
    db?.close()
  }
}

// The hosts of each site, with the cookies each host has.
function hostsBySite(db: Database.Database): Map<string, { hosts: string[]; cookies: number }> {
  const rows = db
    .prepare('SELECT host_key AS host, COUNT(*) AS cookies FROM cookies GROUP BY host_key')
    .all() as { host: string; cookies: number }[]
  const sites = new Map<string, { hosts: string[]; cookies: number }>()
  for (const { host, cookies } of rows) {
    const entry = sites.get(siteOf(host)) ?? { hosts: [], cookies: 0 }
    entry.hosts.push(host)
    entry.cookies += cookies
    sites.set(siteOf(host), entry)
  }
  return sites
}

// Needs no key, so it raises no system prompt.
export function listChromiumSites(
  profile: ChromiumProfile,
  { inUse = profileInUse }: Pick<ChromiumReadDeps, 'inUse'> = {}
): BrowserSite[] {
  return withStore(profile, inUse, (db) =>
    [...hostsBySite(db)]
      .map(([site, { cookies }]) => ({ site, cookies }))
      .sort((a, b) => (a.site < b.site ? -1 : 1))
  )
}

interface PickedRows {
  rows: CookieRow[]
  partitioned: number
  hashed: boolean
}

function readPickedRows(db: Database.Database, sites: readonly string[]): PickedRows {
  const known = hostsBySite(db)
  const hosts = sites.flatMap((site) => {
    const entry = known.get(site)
    if (!entry) throw new BrowserImportError('SITE_UNKNOWN')
    return entry.hosts
  })
  const columns = db.pragma('table_info(cookies)') as { name: string }[]
  // Cookie tables from before partitioned cookies have no such column.
  const partition = columns.some(({ name }) => name === 'top_frame_site_key')
    ? "top_frame_site_key <> ''"
    : '0'
  const picked = JSON.stringify(hosts)
  const wanted = 'host_key IN (SELECT value FROM json_each(?))'
  // Chromium counts microseconds, which pass the integers a number holds exactly.
  const rows = db
    .prepare(
      `SELECT host_key AS host, name, value, CAST(encrypted_value AS BLOB) AS encrypted, path,
              CASE expires_utc WHEN 0 THEN NULL
                ELSE expires_utc / 1000000 - ${CHROMIUM_EPOCH_S} END AS expires,
              is_secure AS secure, is_httponly AS httpOnly, samesite AS sameSite
       FROM cookies WHERE ${wanted} AND NOT (${partition})
       ORDER BY host_key, path, name`
    )
    .all(picked) as CookieRow[]
  const { partitioned } = db
    .prepare(`SELECT COUNT(*) AS partitioned FROM cookies WHERE ${wanted} AND ${partition}`)
    .get(picked) as { partitioned: number }
  const version = db.prepare("SELECT value FROM meta WHERE key = 'version'").pluck().get()
  if (version === undefined) throw new BrowserImportError('COOKIE_STORE_UNREADABLE')
  return { rows, partitioned, hashed: Number(version) >= HOST_HASH_VERSION }
}

// The keys to try for each prefix an encrypted value can start with.
type Keyring = Readonly<Record<string, readonly Buffer[]>>

const deriveKey = (secret: string | Buffer, iterations: number): Buffer =>
  pbkdf2Sync(secret, 'saltysalt', iterations, 16, 'sha1')

// On macOS `v10` is the keychain's key. On Linux `v10` is a key that is fixed in Chromium's source
// and `v11` the keyring's. Some Linux versions encrypted with an empty secret, and Chromium still
// falls back to it (crbug.com/1195256).
function keysFor(platform: NodeJS.Platform, secret: Buffer | null): Keyring {
  if (platform === 'darwin') return { v10: secret ? [deriveKey(secret, 1003)] : [] }
  const empty = deriveKey('', 1)
  return {
    v10: [deriveKey('peanuts', 1), empty],
    v11: [...(secret ? [deriveKey(secret, 1)] : []), empty]
  }
}

const prefixOf = (encrypted: Buffer): string => encrypted.subarray(0, 3).toString('latin1')

const INITIAL_VECTOR = Buffer.alloc(16, ' ')

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

// The value, or null when `key` is not the key or the value is not text.
function decryptWith(key: Buffer, row: CookieRow, hashed: boolean): string | null {
  try {
    const decipher = createDecipheriv('aes-128-cbc', key, INITIAL_VECTOR)
    const plain = Buffer.concat([decipher.update(row.encrypted.subarray(3)), decipher.final()])
    if (!hashed) return utf8.decode(plain)
    const hash = createHash('sha256').update(row.host).digest()
    if (!plain.subarray(0, HOST_HASH_BYTES).equals(hash)) return null
    return utf8.decode(plain.subarray(HOST_HASH_BYTES))
  } catch {
    return null
  }
}

function valueOf(row: CookieRow, keys: Keyring, hashed: boolean): string | null {
  // A browser with no encryption, or an old one, keeps the value as it is.
  if (row.encrypted.length === 0) return row.value
  for (const key of keys[prefixOf(row.encrypted)] ?? []) {
    const value = decryptWith(key, row, hashed)
    if (value !== null) return value
  }
  return null
}

function toImportedCookie(row: CookieRow, value: string, line: number): ImportedCookie {
  return {
    line,
    name: row.name,
    value,
    domain: row.host,
    hostOnly: !row.host.startsWith('.'),
    path: row.path,
    secure: row.secure === 1,
    httpOnly: row.httpOnly === 1,
    ...(row.expires === null ? {} : { expirationDate: row.expires }),
    sameSite: SAME_SITE[row.sameSite] ?? 'unspecified'
  }
}

/**
 * Reads the cookies of `sites`, each a name that `listChromiumSites` gave for this profile. It
 * asks the system for the browser's key once, and only when a picked cookie needs it. It throws
 * `BrowserImportError` and returns nothing when the import cannot go on.
 */
export async function readChromiumCookies(
  profile: ChromiumProfile,
  sites: readonly string[],
  deps: ChromiumReadDeps = {}
): Promise<BrowserCookies> {
  const {
    platform = process.platform,
    readSecret = readBrowserSecret,
    inUse = profileInUse,
    nowSeconds = Date.now() / 1000
  } = deps
  if (sites.length === 0) throw new BrowserImportError('NO_SITE_PICKED')
  const { rows, partitioned, hashed } = withStore(profile, inUse, (db) =>
    readPickedRows(db, [...new Set(sites)])
  )

  // An expired cookie is not worth a prompt, so it goes before the key is asked for.
  const live = rows.filter(({ expires }) => expires === null || expires > nowSeconds)
  const systemPrefix = platform === 'darwin' ? 'v10' : 'v11'
  const needsSecret = live.some(({ encrypted }) => prefixOf(encrypted) === systemPrefix)
  const answer = needsSecret ? await readSecret(profile.browser) : null
  const keyProblem = answer && 'problem' in answer ? answer.problem : null
  // A refusal is an answer. Importing the rest would go on after the Operator said no.
  if (keyProblem === 'refused' || keyProblem === 'locked') {
    throw new BrowserImportError(KEY_CODES[keyProblem])
  }

  const secret = answer && 'secret' in answer ? answer.secret : null
  const keys = keysFor(platform, secret)
  const result: BrowserCookies = {
    cookies: [],
    expired: rows.length - live.length,
    partitioned,
    undecryptable: 0,
    keyProblem
  }
  try {
    live.forEach((row, index) => {
      const value = valueOf(row, keys, hashed)
      if (value === null) result.undecryptable += 1
      else result.cookies.push(toImportedCookie(row, value, index + 1))
    })
  } finally {
    secret?.fill(0)
    Object.values(keys).forEach((list) => list.forEach((key) => key.fill(0)))
  }
  if (keyProblem && result.undecryptable === live.length) {
    throw new BrowserImportError(KEY_CODES[keyProblem])
  }
  return result
}
