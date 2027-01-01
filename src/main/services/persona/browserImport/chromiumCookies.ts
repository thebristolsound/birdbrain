import { createDecipheriv, createHash, pbkdf2Sync } from 'crypto'
import type Database from 'better-sqlite3'
import type { BrowserImportSite } from '@shared/types'
import { profileInUse } from '@main/services/launchedBrowser/profiles'
import type { KeyProblem, SecretReader } from '@main/services/persona/browserImport/chromiumKey'
import { readBrowserSecret } from '@main/services/persona/browserImport/chromiumKey'
import type { ChromiumProfile } from '@main/services/persona/browserImport/chromiumProfiles'
import type {
  BrowserCookies,
  BrowserImportCode,
  HostCount,
  PickedSites
} from '@main/services/persona/browserImport/cookieStore'
import {
  BrowserImportError,
  countOfPicked,
  pickedHosts,
  sitesOf,
  withCookieStore
} from '@main/services/persona/browserImport/cookieStore'
import type { CookieSameSite, ImportedCookie } from '@main/services/persona/cookieFiles/types'

// Reads the cookies of the sites the Operator picked from a profile of an installed Chromium
// browser (#2949, ADR-0052). A cookie of a site that was not picked leaves neither the query nor
// its encryption.

const KEY_CODES: Readonly<Record<KeyProblem, BrowserImportCode>> = {
  refused: 'KEY_REFUSED',
  locked: 'KEYRING_LOCKED',
  missing: 'KEY_MISSING',
  unavailable: 'KEYRING_UNAVAILABLE'
}

export interface ChromiumReadDeps {
  platform?: NodeJS.Platform
  readSecret?: SecretReader
  inUse?: (userDataDir: string) => boolean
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

const source = (
  { cookieFile, userDataDir }: ChromiumProfile,
  inUse: NonNullable<ChromiumReadDeps['inUse']>
) => ({ cookieFile, inUse: () => inUse(userDataDir) })

// What picks out a cookie that is kept apart by the site it was set under. Cookie tables from
// before such cookies have no column for it.
function partitionedCondition(db: Database.Database): string {
  const columns = db.pragma('table_info(cookies)') as { name: string }[]
  return columns.some(({ name }) => name === 'top_frame_site_key')
    ? "top_frame_site_key <> ''"
    : 'FALSE'
}

const hostsWhere = (db: Database.Database, condition: string): HostCount[] =>
  db
    .prepare(
      `SELECT host_key AS host, COUNT(*) AS cookies FROM cookies WHERE ${condition} GROUP BY host_key`
    )
    .all() as HostCount[]

// Needs no key, so it raises no system prompt.
export function listChromiumSites(
  profile: ChromiumProfile,
  { inUse = profileInUse }: Pick<ChromiumReadDeps, 'inUse'> = {}
): BrowserImportSite[] {
  return withCookieStore(source(profile, inUse), (db) =>
    sitesOf(hostsWhere(db, `NOT (${partitionedCondition(db)})`))
  )
}

interface PickedRows {
  rows: CookieRow[]
  isolated: number
  hashed: boolean
}

function readPickedRows(db: Database.Database, sites: PickedSites): PickedRows {
  const partitioned = partitionedCondition(db)
  const picked = pickedHosts(hostsWhere(db, `NOT (${partitioned})`), sites)
  // Chromium counts microseconds, which pass the integers a number holds exactly.
  const rows = db
    .prepare(
      `SELECT host_key AS host, name, value, CAST(encrypted_value AS BLOB) AS encrypted, path,
              CASE expires_utc WHEN 0 THEN NULL
                ELSE expires_utc / 1000000 - ${CHROMIUM_EPOCH_S} END AS expires,
              is_secure AS secure, is_httponly AS httpOnly, samesite AS sameSite
       FROM cookies
       WHERE NOT (${partitioned}) AND host_key IN (SELECT value FROM json_each(?))
       ORDER BY host_key, path, name`
    )
    .all(JSON.stringify(picked)) as CookieRow[]
  const version = db.prepare("SELECT value FROM meta WHERE key = 'version'").pluck().get()
  if (version === undefined) throw new BrowserImportError('COOKIE_STORE_UNREADABLE')
  return {
    rows,
    isolated: countOfPicked(hostsWhere(db, partitioned), sites),
    hashed: Number(version) >= HOST_HASH_VERSION
  }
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
 * Reads the cookies of `sites`. It asks the system for the browser's key once, and only when a
 * picked cookie needs it. It throws `BrowserImportError` and returns nothing when the import
 * cannot go on.
 */
export async function readChromiumCookies(
  profile: ChromiumProfile,
  sites: PickedSites,
  nowSeconds: number,
  deps: ChromiumReadDeps = {}
): Promise<BrowserCookies> {
  const { platform = process.platform, readSecret = readBrowserSecret, inUse = profileInUse } = deps
  const { rows, isolated, hashed } = withCookieStore(source(profile, inUse), (db) =>
    readPickedRows(db, sites)
  )
  const result: BrowserCookies = { cookies: [], rejected: [], isolated, undecryptable: 0 }

  // An expired cookie is not worth a prompt, so it goes before the key is asked for.
  const live: { row: CookieRow; line: number }[] = []
  rows.forEach((row, index) => {
    const line = index + 1
    if (row.expires !== null && row.expires <= nowSeconds) {
      result.rejected.push({ line, reason: 'expired' })
    } else {
      live.push({ row, line })
    }
  })
  const systemPrefix = platform === 'darwin' ? 'v10' : 'v11'
  const needsSecret = live.some(({ row }) => prefixOf(row.encrypted) === systemPrefix)
  const answer = needsSecret ? await readSecret(profile.browser) : null
  const keyProblem = answer && 'problem' in answer ? answer.problem : null
  // A refusal is an answer. Importing the rest would go on after the Operator said no.
  if (keyProblem === 'refused' || keyProblem === 'locked') {
    throw new BrowserImportError(KEY_CODES[keyProblem])
  }

  const secret = answer && 'secret' in answer ? answer.secret : null
  const keys = keysFor(platform, secret)
  try {
    for (const { row, line } of live) {
      const value = valueOf(row, keys, hashed)
      if (value === null) result.undecryptable += 1
      else result.cookies.push(toImportedCookie(row, value, line))
    }
  } finally {
    secret?.fill(0)
    Object.values(keys).forEach((list) => list.forEach((key) => key.fill(0)))
  }
  if (keyProblem && result.undecryptable === live.length) {
    throw new BrowserImportError(KEY_CODES[keyProblem])
  }
  return result
}
