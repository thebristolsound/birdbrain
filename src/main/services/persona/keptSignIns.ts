import { existsSync, readdirSync, readFileSync, statSync } from 'fs'
import { join } from 'path'
import Database from 'better-sqlite3'
import type { KeptSignIn } from '@shared/types'
import * as personaRepo from '@main/services/db/personaRepo'
import { launchedBrowsersRoot } from '@main/services/launchedBrowser/profiles'
import {
  partitionEmptied,
  personaIdOfFolder,
  sessionFoldersBesideDatabase
} from '@main/services/persona/personaSessions'

// The sign-ins on this computer whose Persona has no row in the open database, live or deleted
// (#1628). A restore of an older database, or a database file that went missing, drops the row
// and leaves the folders, so that a later restore can bring the Persona back signed in. Settings
// lists what is left, and the Operator clears it there.

// Persona ids are lowercase v4 UUIDs (`personaRepo.createPersona`).
const PERSONA_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

// Where Chromium keeps the cookies of a profile folder. The second path is the one on Windows.
const COOKIE_STORES = ['Cookies', join('Network', 'Cookies')]

// The milliseconds from 1601-01-01, where Chromium's clock starts, to the Unix epoch.
const CHROMIUM_EPOCH_MS = 11_644_473_600_000

// What one cookie store holds. `lastAccess` is null when no cookie in it was ever sent.
type CookieStore =
  { state: 'read'; lastAccess: string | null; modified: string } | { state: 'unreadable' }

const errorCode = (err: unknown): string | undefined => (err as NodeJS.ErrnoException).code

// Reads one store, or undefined where there is none or it holds no cookie. It works on a copy in
// memory, so it takes no lock on a file that Chromium may hold and leaves nothing beside it.
function readCookieStore(path: string): CookieStore | undefined {
  let file: Buffer
  let modified: string
  try {
    file = readFileSync(path)
    modified = statSync(path).mtime.toISOString()
  } catch (err) {
    const absent = errorCode(err) === 'ENOENT' || errorCode(err) === 'ENOTDIR'
    return absent ? undefined : { state: 'unreadable' }
  }
  // SQLite creates the file before its first page.
  if (file.length === 0) return undefined
  try {
    // Chromium leaves an empty journal beside a store at rest. One with content belongs to a
    // change that is not finished, so the store file alone is not what the store holds.
    if (['-journal', '-wal'].some((end) => existsSync(path + end) && statSync(path + end).size)) {
      return { state: 'unreadable' }
    }
    const db = new Database(file, { readonly: true })
    try {
      // Whole milliseconds: Chromium's microseconds are past the integers a number holds exactly.
      const { cookies, accessedMs } = db
        .prepare(
          'SELECT COUNT(*) AS cookies, MAX(last_access_utc) / 1000 AS accessedMs FROM cookies'
        )
        .get() as { cookies: number; accessedMs: number | null }
      if (cookies === 0) return undefined
      const lastAccess = accessedMs ? new Date(accessedMs - CHROMIUM_EPOCH_MS).toISOString() : null
      return { state: 'read', lastAccess, modified }
    } finally {
      db.close()
    }
  } catch {
    return { state: 'unreadable' }
  }
}

function foldersIn(path: string): string[] {
  return readdirSync(path, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map(({ name }) => join(path, name))
}

// The cookie stores of a launched browser's profiles: `persona-<id>/<family>/<profile>`, where
// the profile is `Default` unless the Operator added another in the browser.
function browserStores(personaFolder: string): (CookieStore | undefined)[] {
  let profiles: string[]
  try {
    profiles = foldersIn(personaFolder).flatMap(foldersIn)
  } catch {
    return [{ state: 'unreadable' }]
  }
  return profiles.flatMap(storesIn)
}

const storesIn = (folder: string): (CookieStore | undefined)[] =>
  COOKIE_STORES.map((name) => readCookieStore(join(folder, name)))

// The folder of each Persona that has no row, by its id. Throws when `root` exists and cannot be
// listed, so that a failure never reads as an empty list.
function foldersWithNoRow(root: string): Map<string, string> {
  const folders = new Map<string, string>()
  let names: string[]
  try {
    names = readdirSync(root)
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return folders
    throw err
  }
  for (const name of names) {
    const id = personaIdOfFolder(name)
    if (id === undefined || !PERSONA_ID.test(id)) continue
    if (personaRepo.getPersonaLabel(id) === undefined) folders.set(id, join(root, name))
  }
  return folders
}

const newest = (dates: readonly (string | null)[]): string | null =>
  dates.reduce((a, b) => (a !== null && (b === null || a > b) ? a : b), null)

// When the sign-in was last used: the newest use a cookie records, or else the newest change to a
// store. With a store that cannot be read there is no telling which use was the newest.
function lastUsed(stores: readonly CookieStore[]): string | null {
  const read = stores.filter((store) => store.state === 'read')
  if (read.length < stores.length) return null
  return (
    newest(read.map(({ lastAccess }) => lastAccess)) ?? newest(read.map(({ modified }) => modified))
  )
}

export interface KeptSignInPaths {
  sessionDataPath: string
  userDataPath: string
}

// One entry for each id, the newest use first and the undated ones last. It reads the cookie
// stores alone, never a session, and no name or value of a cookie leaves this module.
export function listKeptSignIns({ sessionDataPath, userDataPath }: KeptSignInPaths): KeptSignIn[] {
  if (!sessionFoldersBesideDatabase(sessionDataPath, userDataPath)) return []
  const partitions = foldersWithNoRow(join(sessionDataPath, 'Partitions'))
  const browsers = foldersWithNoRow(launchedBrowsersRoot(sessionDataPath))
  const kept: KeptSignIn[] = []
  for (const personaId of new Set([...partitions.keys(), ...browsers.keys()])) {
    const partition = partitionEmptied(personaId) ? undefined : partitions.get(personaId)
    const browser = browsers.get(personaId)
    const stores = [
      ...(partition === undefined ? [] : storesIn(partition)),
      ...(browser === undefined ? [] : browserStores(browser))
    ].filter((store) => store !== undefined)
    if (stores.length > 0) kept.push({ personaId, lastUsedAt: lastUsed(stores) })
  }
  return kept.sort(
    (a, b) =>
      (b.lastUsedAt ?? '').localeCompare(a.lastUsedAt ?? '') ||
      a.personaId.localeCompare(b.personaId)
  )
}
