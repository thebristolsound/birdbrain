import { mkdirSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import Database from 'better-sqlite3'

// Builds a Firefox profile with invented cookies, in the table of a given `user_version`.

export interface FirefoxCookieFixture {
  host: string
  name: string
  value?: string
  // As the version stores it: seconds before 16, milliseconds from 16 on.
  expiry: number
  path?: string
  secure?: boolean
  httpOnly?: boolean
  sameSite?: number | null
  // Only tables before version 15 have the column.
  rawSameSite?: number
  originAttributes?: string
}

export function writeFirefoxCookies(
  file: string,
  cookies: readonly FirefoxCookieFixture[],
  version = 17
): void {
  mkdirSync(dirname(file), { recursive: true })
  const db = new Database(file)
  const raw = version >= 10 && version < 15
  try {
    // Firefox keeps the file in write-ahead mode.
    db.pragma('journal_mode = WAL')
    db.pragma(`user_version = ${version}`)
    db.exec(`CREATE TABLE moz_cookies (
      id INTEGER PRIMARY KEY, originAttributes TEXT NOT NULL DEFAULT '', name TEXT, value TEXT,
      host TEXT, path TEXT, expiry INTEGER, isSecure INTEGER, isHttpOnly INTEGER,
      sameSite INTEGER DEFAULT 0${raw ? ', rawSameSite INTEGER DEFAULT 0' : ''})`)
    for (const cookie of cookies) {
      const row: Record<string, unknown> = {
        originAttributes: cookie.originAttributes ?? '',
        name: cookie.name,
        value: cookie.value ?? 'INVENTED',
        host: cookie.host,
        path: cookie.path ?? '/',
        expiry: cookie.expiry,
        isSecure: cookie.secure ? 1 : 0,
        isHttpOnly: cookie.httpOnly ? 1 : 0,
        sameSite: cookie.sameSite === undefined ? 256 : cookie.sameSite,
        ...(raw ? { rawSameSite: cookie.rawSameSite ?? cookie.sameSite ?? 0 } : {})
      }
      const names = Object.keys(row)
      db.prepare(
        `INSERT INTO moz_cookies (${names.join(', ')}) VALUES (${names.map((n) => `@${n}`).join(', ')})`
      ).run(row)
    }
  } finally {
    db.close()
  }
}

// A `profiles.ini` with one profile for each `[folder, name]`, and the sections Firefox adds.
export function writeProfilesIni(folder: string, profiles: readonly [string, string][]): void {
  mkdirSync(folder, { recursive: true })
  const sections = profiles.map(
    ([path, name], index) => `[Profile${index}]\nName=${name}\nIsRelative=1\nPath=${path}\n`
  )
  const install = `[Install4F96D1932A9F858E]\nDefault=${profiles[0]?.[0] ?? ''}\nLocked=1\n`
  writeFileSync(
    join(folder, 'profiles.ini'),
    [install, ...sections, '[General]\nStartWithLastProfile=1\nVersion=2\n'].join('\n')
  )
}

// The database of a group of profiles, each `[path, name]`, with the columns Firefox gives it.
export function writeProfileGroup(
  folder: string,
  storeId: string,
  profiles: readonly [string, string][]
): void {
  mkdirSync(join(folder, 'Profile Groups'), { recursive: true })
  const db = new Database(join(folder, 'Profile Groups', `${storeId}.sqlite`))
  try {
    db.pragma('journal_mode = WAL')
    db.exec(`CREATE TABLE Profiles (
      id INTEGER NOT NULL, path TEXT NOT NULL UNIQUE, name TEXT NOT NULL, avatar TEXT NOT NULL,
      themeId TEXT NOT NULL, themeFg TEXT NOT NULL, themeBg TEXT NOT NULL, PRIMARY KEY(id))`)
    const insert = db.prepare(`INSERT INTO Profiles VALUES (NULL, ?, ?, 'star', '', '', '')`)
    for (const profile of profiles) insert.run(...profile)
  } finally {
    db.close()
  }
}
