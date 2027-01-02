import { closeSync, existsSync, openSync, readdirSync, readFileSync } from 'fs'
import { homedir } from 'os'
import { basename, isAbsolute, join, relative, resolve } from 'path'
import Database from 'better-sqlite3'
import { readInMemory } from '@main/services/persona/browserImport/cookieStore'

// The Firefox profiles on this computer (#2947). Finding them starts no browser and writes
// nothing.

export interface FirefoxProfile {
  name: string
  profileDir: string
  cookieFile: string
}

export interface ProfileSearchDeps {
  platform?: NodeJS.Platform
  home?: string
  env?: Readonly<Record<string, string | undefined>>
}

const STORE_PACKAGE = /^Mozilla\.Firefox_/

// The Microsoft Store package keeps its own view of the roaming folder.
function storePackageFolders(localAppData: string): string[] {
  const packages = join(localAppData, 'Packages')
  try {
    return readdirSync(packages)
      .filter((name) => STORE_PACKAGE.test(name))
      .map((name) => join(packages, name, 'LocalCache', 'Roaming', 'Mozilla', 'Firefox'))
  } catch {
    return []
  }
}

// Each folder that can hold a `profiles.ini`.
function firefoxFolders(deps: ProfileSearchDeps): string[] {
  const { platform = process.platform, home = homedir(), env = process.env } = deps
  if (platform === 'win32') {
    return [
      ...(env.APPDATA ? [join(env.APPDATA, 'Mozilla', 'Firefox')] : []),
      ...(env.LOCALAPPDATA ? storePackageFolders(env.LOCALAPPDATA) : [])
    ]
  }
  if (platform === 'darwin') return [join(home, 'Library/Application Support/Firefox')]
  if (platform !== 'linux') return []
  const named = env.XDG_CONFIG_HOME
  const config = named && isAbsolute(named) ? named : join(home, '.config')
  const flatpak = join(home, '.var/app/org.mozilla.firefox')
  return [
    join(home, '.mozilla/firefox'),
    // New profiles since Firefox 147, on a computer with no `~/.mozilla`.
    join(config, 'mozilla/firefox'),
    join(home, 'snap/firefox/common/.mozilla/firefox'),
    join(flatpak, '.mozilla/firefox'),
    join(flatpak, 'config/mozilla/firefox')
  ]
}

// The `[ProfileN]` sections of a `profiles.ini`. The other sections name defaults.
function profileSections(ini: string): Map<string, string>[] {
  const sections: Map<string, string>[] = []
  let current: Map<string, string> | null = null
  for (const line of ini.split(/\r?\n/).map((text) => text.trim())) {
    if (line.startsWith('[')) {
      current = /^\[Profile\d+\]$/i.test(line) ? new Map() : null
      if (current) sections.push(current)
      continue
    }
    const at = line.indexOf('=')
    if (current && at > 0) current.set(line.slice(0, at).toLowerCase(), line.slice(at + 1))
  }
  return sections
}

// Where a section says its profile is. A relative path that leaves the folder is no profile.
function profileDirOf(section: Map<string, string>, folder: string): string | null {
  const path = section.get('path')
  if (!path || path.includes('\0')) return null
  if (section.get('isrelative') === '0') return isAbsolute(path) ? path : null
  const dir = resolve(folder, path)
  const inside = relative(folder, dir)
  return inside === '' || inside.startsWith('..') || isAbsolute(inside) ? null : dir
}

// The profiles made from Firefox's own profile menu. They are in a database that the section's
// `StoreID` names, and not in `profiles.ini`: there the whole group has one section, whose path
// moves to the group's default profile while its name stays. A change Firefox has not yet moved
// out of its write-ahead log is missed until it closes.
function groupProfiles(folder: string, storeId: string): { name: string; profileDir: string }[] {
  if (!/^[\w-]+$/.test(storeId)) return []
  try {
    return readInMemory(join(folder, 'Profile Groups', `${storeId}.sqlite`), (db) =>
      (db.prepare('SELECT path, name FROM Profiles ORDER BY id').all() as GroupRow[]).map(
        ({ path, name }) => ({ name, profileDir: resolve(folder, path) })
      )
    )
  } catch {
    return []
  }
}

interface GroupRow {
  path: string
  name: string
}

// The profiles one section stands for. A group's own section is named by its folder, because its
// name can be that of another profile of the group.
function profilesOf(
  section: Map<string, string>,
  folder: string
): { name: string | undefined; profileDir: string }[] {
  const profileDir = profileDirOf(section, folder)
  const storeId = section.get('storeid')
  const own = profileDir === null ? [] : [{ name: section.get('name'), profileDir }]
  if (!storeId) return own
  return [
    ...groupProfiles(folder, storeId),
    ...own.map((entry) => ({ ...entry, name: basename(entry.profileDir) }))
  ]
}

// Every profile that has a cookie database, once each, by the name Firefox gives it.
export function listFirefoxProfiles(deps: ProfileSearchDeps = {}): FirefoxProfile[] {
  const found = new Map<string, FirefoxProfile>()
  for (const folder of firefoxFolders(deps)) {
    let ini: string
    try {
      ini = readFileSync(join(folder, 'profiles.ini'), 'utf8')
    } catch {
      continue
    }
    const listed = profileSections(ini).flatMap((section) => profilesOf(section, folder))
    for (const { name, profileDir } of listed) {
      const cookieFile = join(profileDir, 'cookies.sqlite')
      if (found.has(profileDir) || !existsSync(cookieFile)) continue
      found.set(profileDir, { name: name?.trim() || 'Firefox', profileDir, cookieFile })
    }
  }
  return [...found.values()]
}

const codeOf = (err: unknown): unknown => (err as { code?: unknown } | null)?.code

// Windows: Firefox opens `parent.lock` and shares it with nobody, and leaves the file behind.
function windowsLockHeld(profileDir: string): boolean {
  try {
    closeSync(openSync(join(profileDir, 'parent.lock'), 'r+'))
    return false
  } catch (err) {
    return codeOf(err) !== 'ENOENT'
  }
}

// Linux and macOS: Firefox holds a write lock over the whole of `.parentlock`, and leaves the
// file behind. Node cannot ask for such a lock, and SQLite can: it takes a read lock on any file
// before it reads it, and an empty file is an empty database to it. So SQLite answers "busy"
// while Firefox runs. It writes nothing and starts no other program.
function parentLockHeld(profileDir: string): boolean {
  const lock = join(profileDir, '.parentlock')
  if (!existsSync(lock)) return false
  let db: Database.Database | undefined
  try {
    db = new Database(lock, { readonly: true, timeout: 0 })
    db.prepare('SELECT COUNT(*) FROM sqlite_master').get()
    return false
  } catch {
    return true
  } finally {
    db?.close()
  }
}

// A lock that cannot be checked counts as in use.
export function firefoxProfileInUse(
  profileDir: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  return platform === 'win32' ? windowsLockHeld(profileDir) : parentLockHeld(profileDir)
}
