import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import type { Session } from 'electron'

// A fake Chromium cookie store per partition: `set` records what Electron
// would be handed and `get` reads it back, so the fields the import maps can
// be asserted end to end. `rejectNames` steers per-cookie set failures.
const ctl = vi.hoisted(() => ({
  stores: new Map<string, Map<string, Record<string, unknown>>>(),
  cleared: [] as string[],
  // Every `session.fromPartition` call, with the options it was given.
  opened: [] as Array<{ partition: string; options: unknown }>,
  rejectNames: new Set<string>(),
  // What safeStorage puts before a result; null when it refuses to encrypt.
  encryptionPrefix: 'v11' as string | null,
  // When set, every `cookies.set` waits on it, holding an import mid-flight.
  gate: null as Promise<void> | null,
  flushes: [] as Array<{ partition: string; storedCookies: number }>,
  onFlush: null as (() => void) | null
}))

vi.mock('electron', () => ({
  session: {
    fromPartition: (partition: string, options?: unknown) => {
      ctl.opened.push({ partition, options })
      const store = ctl.stores.get(partition) ?? new Map<string, Record<string, unknown>>()
      ctl.stores.set(partition, store)
      return {
        cookies: {
          set: async (details: Record<string, unknown>) => {
            if (ctl.gate) await ctl.gate
            if (ctl.rejectNames.has(details.name as string)) {
              throw new Error(`Failed to set cookie ${String(details.name)}`)
            }
            store.set(`${String(details.domain)}|${String(details.name)}`, details)
          },
          get: async () => [...store.values()],
          flushStore: async () => {
            ctl.flushes.push({ partition, storedCookies: store.size })
            ctl.onFlush?.()
          }
        },
        clearStorageData: async () => {
          ctl.cleared.push(partition)
          store.clear()
        }
      }
    }
  },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (plain: string) => {
      if (ctl.encryptionPrefix === null) throw new Error('keychain locked')
      return Buffer.from(ctl.encryptionPrefix + plain)
    }
  }
}))

import { initDatabase, closeDatabase, getDb } from '@main/services/db/core'
import { createPersona, getPersona, listPersonas } from '@main/services/db/personaRepo'
import {
  clearPersona,
  cookieUrl,
  describePersona,
  openRenderSession,
  getPersonaStorageState,
  importBrowserCookies,
  importCookies,
  partitionForPersona,
  PersonaNotFoundError,
  stopJobsOfMissingPersonas,
  type ClearPersonaDeps,
  type ImportCookiesDeps
} from '@main/services/persona/personaSessions'
import type { PersonaProfilesResult } from '@shared/types'
import { openPersonaProfile, personaProfileDir } from '@main/services/launchedBrowser/profiles'
import { UnsupportedCookieFileError, type ImportedCookie } from '@main/services/persona/cookieFiles'
import { logger } from '@main/services/logger'

const FIXTURES = join(process.cwd(), 'tests/fixtures/cookies')
const NOW = 1767225600
const NO_BROWSER: PersonaProfilesResult = { state: 'not-seeded', reason: 'no-browser' }
const deps: ImportCookiesDeps = { nowSeconds: () => NOW, seedProfiles: async () => NO_BROWSER }

let userData: string

beforeEach(async () => {
  ctl.stores.clear()
  ctl.cleared.length = 0
  ctl.opened.length = 0
  ctl.rejectNames.clear()
  ctl.encryptionPrefix = 'v11'
  ctl.gate = null
  ctl.flushes.length = 0
  ctl.onFlush = null
  userData = mkdtempSync(join(tmpdir(), 'birdbrain-persona-userdata-'))
  await initDatabase(join(userData, 'birdbrain.db'))
})

afterEach(() => {
  closeDatabase()
  rmSync(userData, { recursive: true, force: true })
})

// A delete whose Persona's browser profiles are under user data.
function underUserData(): ClearPersonaDeps {
  return { sessionDataPath: userData }
}

// The hold of a queue with nothing running under any Persona.
const unheld = (_personaId: string, action: () => Promise<void>): Promise<void> => action()

async function cookiesOn(personaId: string) {
  const store = ctl.stores.get(partitionForPersona(personaId))
  return store ? [...store.values()] : []
}

// Every regular file under the user data directory, read as text. The
// database is included: its WAL and main file are where a copied value
// would land if the import ever wrote one.
function userDataText(): string {
  const parts: string[] = []
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      if (statSync(p).isDirectory()) walk(p)
      else parts.push(readFileSync(p, 'latin1'))
    }
  }
  walk(userData)
  return parts.join('\n')
}

describe('partitionForPersona / cookieUrl', () => {
  it('names one persistent partition per persona', () => {
    expect(partitionForPersona('abc')).toBe('persist:persona-abc')
  })

  it('derives the url from domain, path and secure, dropping the leading dot', () => {
    expect(cookieUrl({ domain: '.example.com', path: '/', secure: true })).toBe(
      'https://example.com/'
    )
    expect(cookieUrl({ domain: 'forum.example.org', path: '/threads', secure: false })).toBe(
      'http://forum.example.org/threads'
    )
  })
})

describe('importBrowserCookies', () => {
  const cookie: ImportedCookie = {
    line: 1,
    name: 'sid',
    value: 'INVENTED-browser',
    domain: '.example.com',
    hostOnly: false,
    path: '/',
    secure: true,
    httpOnly: true,
    expirationDate: 4102444800,
    sameSite: 'lax'
  }

  it('loads the cookies as a file import does, and carries the isolated count', async () => {
    const p = createPersona({ label: 'browser' })
    ctl.rejectNames.add('refused')
    const cookies = [cookie, { ...cookie, line: 3, name: 'refused' }]
    const read = vi.fn(async () => ({
      cookies,
      rejected: [{ line: 2, reason: 'expired' as const }],
      isolated: 4,
      undecryptable: 5
    }))
    const seedProfiles = vi.fn(async () => NO_BROWSER)
    const result = await importBrowserCookies(p.id, read, { ...deps, seedProfiles })
    expect(read).toHaveBeenCalledExactlyOnceWith(NOW)
    expect(result).toMatchObject({
      accepted: 1,
      rejected: [
        { line: 2, reason: 'expired' },
        { line: 3, reason: 'rejected-by-session' }
      ],
      isolated: 4,
      undecryptable: 5,
      profiles: NO_BROWSER
    })
    expect(seedProfiles).toHaveBeenCalledExactlyOnceWith(cookies)
    expect(await cookiesOn(p.id)).toMatchObject([{ name: 'sid', value: 'INVENTED-browser' }])
    expect(getPersona(p.id)).toMatchObject({ lastImportCount: 1 })
  })

  it('changes nothing when the read is refused, or the Persona is gone', async () => {
    const p = createPersona({ label: 'refused' })
    const refusal = new Error('refused')
    const read = vi.fn(async () => {
      throw refusal
    })
    await expect(importBrowserCookies(p.id, read, deps)).rejects.toBe(refusal)
    expect(getPersona(p.id)).toMatchObject({ lastImportAt: null, lastImportCount: null })
    expect(ctl.opened).toEqual([])
    read.mockClear()
    await expect(importBrowserCookies('missing', read, deps)).rejects.toThrow(PersonaNotFoundError)
    expect(read).not.toHaveBeenCalled()
  })
})

describe('importCookies', () => {
  it('loads the Netscape fixture into the partition with every field mapped', async () => {
    const p = createPersona({ label: 'netscape' })
    const result = await importCookies(p.id, join(FIXTURES, 'netscape.txt'), deps)
    expect(result.accepted).toBe(3)
    expect(result.rejected).toEqual([
      { line: 7, reason: 'expired' },
      { line: 8, reason: 'malformed' },
      { line: 9, reason: 'malformed' }
    ])
    const cookies = await cookiesOn(p.id)
    expect(cookies).toEqual([
      {
        url: 'https://example.com/',
        name: 'sid',
        value: 'SENTINEL-NETSCAPE-9f3a',
        domain: '.example.com',
        path: '/',
        secure: true,
        httpOnly: false,
        sameSite: 'unspecified',
        expirationDate: 4102444800
      },
      {
        url: 'https://example.com/',
        name: 'auth',
        value: 'http-only-value',
        domain: '.example.com',
        path: '/',
        secure: true,
        httpOnly: true,
        sameSite: 'unspecified',
        expirationDate: 4102444800
      },
      {
        url: 'http://forum.example.org/threads',
        name: 'view',
        value: 'session-only',
        path: '/threads',
        secure: false,
        httpOnly: false,
        sameSite: 'unspecified'
      }
    ])
  })

  it('loads the JSON fixture with sameSite carried through', async () => {
    const p = createPersona({ label: 'json' })
    const result = await importCookies(p.id, join(FIXTURES, 'cookie-editor.json'), deps)
    expect(result.accepted).toBe(3)
    expect(result.rejected).toEqual([
      { line: 4, reason: 'expired' },
      { line: 5, reason: 'unknown-same-site' },
      { line: 6, reason: 'malformed' }
    ])
    const cookies = await cookiesOn(p.id)
    expect(cookies.map((c) => [c.name, c.sameSite, c.httpOnly])).toEqual([
      ['sid', 'lax', true],
      ['view', 'unspecified', false],
      ['strict', 'strict', false]
    ])
  })

  it('records the accepted count and time on the row and returns the same time', async () => {
    const p = createPersona({ label: 'counted' })
    const result = await importCookies(p.id, join(FIXTURES, 'netscape.txt'), deps)
    expect(result.importedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(getPersona(p.id)).toMatchObject({
      lastImportAt: result.importedAt,
      lastImportCount: 3
    })
  })

  // Decision 8 (ADR-0030): the file is read, loaded and discarded. With the
  // partition store faked, this proves what the app itself writes — the
  // database and anything else under user data — carries no cookie value.
  // Chromium's own store on the real partition is outside this test.
  it('writes no cookie value anywhere under the user data directory', async () => {
    const p = createPersona({ label: 'sealed' })
    await importCookies(p.id, join(FIXTURES, 'netscape.txt'), deps)
    await importCookies(p.id, join(FIXTURES, 'cookie-editor.json'), deps)
    getDb().pragma('wal_checkpoint(TRUNCATE)')
    const text = userDataText()
    expect(text).not.toContain('SENTINEL-NETSCAPE-9f3a')
    expect(text).not.toContain('SENTINEL-JSON-7c1d')
    expect(text).not.toContain('http-only-value')
  })

  it('counts a cookie the session refuses as rejected-by-session and keeps going', async () => {
    const p = createPersona({ label: 'partial' })
    ctl.rejectNames.add('auth')
    const result = await importCookies(p.id, join(FIXTURES, 'netscape.txt'), deps)
    expect(result.accepted).toBe(2)
    expect(result.rejected).toContainEqual({ line: 5, reason: 'rejected-by-session' })
    expect((await cookiesOn(p.id)).map((c) => c.name)).toEqual(['sid', 'view'])
    expect(getPersona(p.id)?.lastImportCount).toBe(2)
  })

  it('refuses an unsupported file before touching the partition', async () => {
    const p = createPersona({ label: 'refused' })
    await expect(importCookies(p.id, FIXTURES, deps)).rejects.toThrow(UnsupportedCookieFileError)
    expect(ctl.stores.has(partitionForPersona(p.id))).toBe(false)
    expect(getPersona(p.id)?.lastImportAt).toBeNull()
  })

  it('throws PersonaNotFoundError for an unknown or deleted persona', async () => {
    await expect(importCookies('missing', join(FIXTURES, 'netscape.txt'), deps)).rejects.toThrow(
      PersonaNotFoundError
    )
    const p = createPersona({ label: 'deleted' })
    await clearPersona(p.id, underUserData())
    await expect(importCookies(p.id, join(FIXTURES, 'netscape.txt'), deps)).rejects.toThrow(
      PersonaNotFoundError
    )
  })

  it('uses the injected partition factory when one is given', async () => {
    const p = createPersona({ label: 'injected' })
    const set = vi.fn(async () => undefined)
    const flushStore = vi.fn(async () => undefined)
    const fromPartition = vi.fn(() => ({
      cookies: { set, flushStore },
      clearStorageData: vi.fn()
    }))
    await importCookies(p.id, join(FIXTURES, 'netscape.txt'), {
      ...deps,
      fromPartition: fromPartition as unknown as (partition: string) => Electron.Session
    })
    expect(fromPartition).toHaveBeenCalledWith(partitionForPersona(p.id), { cache: false })
    expect(set).toHaveBeenCalledTimes(3)
    expect(flushStore).toHaveBeenCalledTimes(1)
  })

  it('omits domain for a host-only cookie so it is not widened to subdomains', async () => {
    const p = createPersona({ label: 'host-only' })
    await importCookies(p.id, join(FIXTURES, 'cookie-editor.json'), deps)
    const byName = new Map((await cookiesOn(p.id)).map((c) => [c.name, c]))
    expect(byName.get('view')).not.toHaveProperty('domain')
    expect(byName.get('view')?.url).toBe('http://forum.example.org/threads')
    expect(byName.get('sid')?.domain).toBe('.example.com')
  })

  // #1833: the same parsed cookies seed the launched browser's profiles, once the partition holds
  // them and the row records the import.
  it('seeds the browser profiles with the accepted rows after the partition, and returns what they did', async () => {
    const p = createPersona({ label: 'seeded' })
    const seen: Array<{ names: string[]; flushed: number; recorded: string | null | undefined }> =
      []
    const profiles: PersonaProfilesResult = {
      state: 'seeded',
      stores: [
        { family: 'chrome', label: 'Google Chrome', state: 'seeded', accepted: 3, rejected: [] }
      ]
    }
    const result = await importCookies(p.id, join(FIXTURES, 'netscape.txt'), {
      ...deps,
      seedProfiles: async (cookies) => {
        seen.push({
          names: cookies.map(({ name }) => name),
          flushed: ctl.flushes.length,
          recorded: getPersona(p.id)?.lastImportAt
        })
        return profiles
      }
    })
    expect(seen).toEqual([
      { names: ['sid', 'auth', 'view'], flushed: 1, recorded: result.importedAt }
    ])
    expect(result.profiles).toBe(profiles)
    expect(result.accepted).toBe(3)
  })

  it('starts no seeding launch when the partition accepted no cookie', async () => {
    const p = createPersona({ label: 'all expired' })
    const file = join(userData, 'expired.txt')
    writeFileSync(
      file,
      '# Netscape HTTP Cookie File\n.example.com\tTRUE\t/\tTRUE\t1000000000\told\tgone\n'
    )
    const seedProfiles = vi.fn(async () => NO_BROWSER)
    const result = await importCookies(p.id, file, { ...deps, seedProfiles })
    expect(result).toMatchObject({
      accepted: 0,
      rejected: [{ line: 2, reason: 'expired' }],
      profiles: { state: 'not-seeded', reason: 'no-cookies' }
    })
    expect(seedProfiles).not.toHaveBeenCalled()
  })

  it('seeds no browser profile from a file it refuses', async () => {
    const p = createPersona({ label: 'refused file' })
    const seedProfiles = vi.fn(async () => NO_BROWSER)
    await expect(importCookies(p.id, FIXTURES, { ...deps, seedProfiles })).rejects.toThrow(
      UnsupportedCookieFileError
    )
    expect(seedProfiles).not.toHaveBeenCalled()
  })

  it('holds a delete of the Persona until the seeding has ended', async () => {
    const p = createPersona({ label: 'seeding' })
    let finish!: (result: PersonaProfilesResult) => void
    const importing = importCookies(p.id, join(FIXTURES, 'netscape.txt'), {
      ...deps,
      seedProfiles: () =>
        new Promise<PersonaProfilesResult>((resolve) => {
          finish = resolve
        })
    })
    await new Promise((r) => setTimeout(r, 0))
    const deleting = clearPersona(p.id, {
      ...underUserData(),
      removeBrowserProfiles: () => {}
    })
    await new Promise((r) => setTimeout(r, 0))
    expect(ctl.cleared).toEqual([])
    finish(NO_BROWSER)
    await expect(importing).resolves.toMatchObject({ profiles: NO_BROWSER })
    await expect(deleting).resolves.toBe(true)
    expect(ctl.cleared).toEqual([partitionForPersona(p.id)])
  })

  it('flushes the cookie store after the last set and before recording the import', async () => {
    const p = createPersona({ label: 'flushed' })
    let recordedAtFlush: string | null | undefined
    ctl.onFlush = () => {
      recordedAtFlush = getPersona(p.id)?.lastImportAt
    }
    await importCookies(p.id, join(FIXTURES, 'netscape.txt'), deps)
    expect(ctl.flushes).toEqual([{ partition: partitionForPersona(p.id), storedCookies: 3 }])
    expect(recordedAtFlush).toBeNull()
    expect(getPersona(p.id)?.lastImportCount).toBe(3)
  })
})

describe('clearPersona', () => {
  it('empties the partition, soft-deletes the row and drops it from the list', async () => {
    const p = createPersona({ label: 'cleared' })
    await importCookies(p.id, join(FIXTURES, 'netscape.txt'), deps)
    expect(await cookiesOn(p.id)).toHaveLength(3)

    expect(await clearPersona(p.id, underUserData())).toBe(true)

    expect(ctl.cleared).toEqual([partitionForPersona(p.id)])
    expect(await cookiesOn(p.id)).toEqual([])
    expect(listPersonas()).toEqual([])
    const row = getDb().prepare('SELECT deleted_at FROM personas WHERE id = ?').get(p.id) as {
      deleted_at: string | null
    }
    expect(row.deleted_at).not.toBeNull()
  })

  it('waits for an in-flight import so no cookie lands after the clear', async () => {
    const p = createPersona({ label: 'racing' })
    let release!: () => void
    ctl.gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const importing = importCookies(p.id, join(FIXTURES, 'netscape.txt'), deps)
    const deleting = clearPersona(p.id, underUserData())
    await Promise.resolve()
    expect(ctl.cleared).toEqual([])
    release()
    await expect(importing).resolves.toMatchObject({ accepted: 3 })
    await expect(deleting).resolves.toBe(true)
    expect(await cookiesOn(p.id)).toEqual([])
    expect(getPersona(p.id)).toBeUndefined()
  })

  it('refuses an import queued behind a delete of the same persona', async () => {
    const p = createPersona({ label: 'queued' })
    const deleting = clearPersona(p.id, underUserData())
    const importing = importCookies(p.id, join(FIXTURES, 'netscape.txt'), deps)
    await expect(deleting).resolves.toBe(true)
    await expect(importing).rejects.toThrow(PersonaNotFoundError)
    expect(await cookiesOn(p.id)).toEqual([])
  })

  it('returns false and clears nothing for an unknown or already deleted persona', async () => {
    expect(await clearPersona('missing', underUserData())).toBe(false)
    const p = createPersona({ label: 'twice' })
    await clearPersona(p.id, underUserData())
    expect(await clearPersona(p.id, underUserData())).toBe(false)
    expect(ctl.cleared).toHaveLength(1)
  })
})

// The launched browser's profiles of the Persona (#1833, design "Browser profiles per Persona").
describe('clearPersona and the launched browser profiles', () => {
  const live = (id: string) => getPersona(id) !== undefined

  it("removes the Persona's launched-browsers folder before the partition clear and the soft delete", async () => {
    const p = createPersona({ label: 'profiled' })
    await importCookies(p.id, join(FIXTURES, 'netscape.txt'), deps)
    const { profileDir } = openPersonaProfile(userData, p.id, 'chrome')
    const seen: Array<{ cleared: string[]; live: boolean; folder: boolean }> = []
    const result = await clearPersona(p.id, {
      ...underUserData(),
      removeBrowserProfiles: (path, id) => {
        seen.push({ cleared: [...ctl.cleared], live: live(id), folder: existsSync(profileDir) })
        rmSync(join(path, 'launched-browsers', `persona-${id}`), { recursive: true })
      }
    })
    expect(result).toBe(true)
    expect(seen).toEqual([{ cleared: [], live: true, folder: true }])
    expect(ctl.cleared).toEqual([partitionForPersona(p.id)])
    expect(existsSync(join(userData, 'launched-browsers', `persona-${p.id}`))).toBe(false)
    expect(live(p.id)).toBe(false)
  })

  it('removes the folder with the real removal, every family in it', async () => {
    const p = createPersona({ label: 'two browsers' })
    openPersonaProfile(userData, p.id, 'chrome')
    openPersonaProfile(userData, p.id, 'brave')
    expect(await clearPersona(p.id, underUserData())).toBe(true)
    expect(existsSync(personaProfileDir(userData, p.id, 'chrome'))).toBe(false)
    expect(existsSync(join(userData, 'launched-browsers', `persona-${p.id}`))).toBe(false)
  })

  it('keeps the cookies and the row when the folder cannot be removed', async () => {
    const p = createPersona({ label: 'stuck' })
    await importCookies(p.id, join(FIXTURES, 'netscape.txt'), deps)
    const { profileDir } = openPersonaProfile(userData, p.id, 'chrome')
    const busy = new Error('EBUSY: resource busy or locked')
    const deleting = clearPersona(p.id, {
      ...underUserData(),
      removeBrowserProfiles: () => {
        throw busy
      }
    })
    await expect(deleting).rejects.toBe(busy)
    expect(ctl.cleared).toEqual([])
    expect(await cookiesOn(p.id)).toHaveLength(3)
    expect(existsSync(profileDir)).toBe(true)
    expect(listPersonas().map(({ id }) => id)).toEqual([p.id])
  })

  it('keeps the cookies and the row when the clear fails, and a second delete finishes', async () => {
    const p = createPersona({ label: 'unclearable' })
    await importCookies(p.id, join(FIXTURES, 'netscape.txt'), deps)
    const { profileDir } = openPersonaProfile(userData, p.id, 'chrome')
    const broke = new Error('clear broke')
    const failing = {
      clearStorageData: () => Promise.reject(broke)
    } as unknown as Session

    await expect(
      clearPersona(p.id, { ...underUserData(), fromPartition: () => failing })
    ).rejects.toBe(broke)
    expect(existsSync(profileDir)).toBe(false)
    expect(await cookiesOn(p.id)).toHaveLength(3)
    expect(listPersonas().map(({ id }) => id)).toEqual([p.id])

    await expect(clearPersona(p.id, underUserData())).resolves.toBe(true)
    expect(await cookiesOn(p.id)).toEqual([])
    expect(live(p.id)).toBe(false)
  })

  it('keeps the row listed when only the soft delete fails, and a second delete finishes', async () => {
    const p = createPersona({ label: 'unhideable' })
    await importCookies(p.id, join(FIXTURES, 'netscape.txt'), deps)
    const { profileDir } = openPersonaProfile(userData, p.id, 'chrome')
    getDb().exec(`CREATE TEMP TRIGGER refuse_soft_delete BEFORE UPDATE OF deleted_at ON personas
      BEGIN SELECT RAISE(ABORT, 'soft delete refused'); END`)

    await expect(clearPersona(p.id, underUserData())).rejects.toThrow('soft delete refused')
    // Both earlier steps ran, so a row hidden before either of them would show here.
    expect(existsSync(profileDir)).toBe(false)
    expect(await cookiesOn(p.id)).toEqual([])
    expect(listPersonas().map(({ id }) => id)).toEqual([p.id])

    getDb().exec('DROP TRIGGER refuse_soft_delete')
    await expect(clearPersona(p.id, underUserData())).resolves.toBe(true)
    expect(live(p.id)).toBe(false)
  })
})

describe('describePersona', () => {
  it("counts the JSON fixture's cookies and reports their earliest expirationDate", async () => {
    const p = createPersona({ label: 'described' })
    await importCookies(p.id, join(FIXTURES, 'cookie-editor.json'), deps)
    expect(await describePersona(p.id)).toEqual({ count: 3, earliestExpiry: 4102444800 })
  })

  it('picks the earliest of several dates and leaves a cookie with none out of it', async () => {
    const p = createPersona({ label: 'mixed' })
    ctl.stores.set(
      partitionForPersona(p.id),
      new Map<string, Record<string, unknown>>([
        ['a', { name: 'a', expirationDate: 1900000000 }],
        ['b', { name: 'b' }],
        ['c', { name: 'c', expirationDate: 1800000000.5 }],
        ['d', { name: 'd', expirationDate: 2000000000 }]
      ])
    )
    expect(await describePersona(p.id)).toEqual({ count: 4, earliestExpiry: 1800000000.5 })
  })

  it('reports zero and no expiry for a persona that has never imported', async () => {
    const p = createPersona({ label: 'empty' })
    expect(await describePersona(p.id)).toEqual({ count: 0, earliestExpiry: null })
  })

  it('counts cookies that carry no expirationDate and reports no expiry for them', async () => {
    const p = createPersona({ label: 'session-only' })
    ctl.stores.set(
      partitionForPersona(p.id),
      new Map<string, Record<string, unknown>>([
        ['a', { name: 'a' }],
        ['b', { name: 'b' }]
      ])
    )
    expect(await describePersona(p.id)).toEqual({ count: 2, earliestExpiry: null })
  })

  // The channel returns this object as it is (ipcHandlers.test.ts), so what
  // it holds is all that crosses to the renderer.
  it('returns two numbers and neither a cookie name nor a value', async () => {
    const p = createPersona({ label: 'sealed' })
    await importCookies(p.id, join(FIXTURES, 'cookie-editor.json'), deps)
    const stored = await cookiesOn(p.id)
    expect(stored.map((c) => c.value)).toContain('SENTINEL-JSON-7c1d')

    const result = await describePersona(p.id)
    expect(Object.keys(result).sort()).toEqual(['count', 'earliestExpiry'])
    expect(typeof result.count).toBe('number')
    expect(typeof result.earliestExpiry).toBe('number')
    const serialized = JSON.stringify(result)
    for (const { name, value } of stored) {
      expect(serialized).not.toContain(String(name))
      expect(serialized).not.toContain(String(value))
    }
  })

  it('refuses an unknown or deleted persona without opening its partition', async () => {
    await expect(describePersona('missing')).rejects.toThrow(PersonaNotFoundError)
    const p = createPersona({ label: 'deleted' })
    await clearPersona(p.id, underUserData())
    ctl.opened.length = 0
    await expect(describePersona(p.id)).rejects.toThrow(PersonaNotFoundError)
    expect(ctl.opened).toEqual([])
  })

  it('waits for an in-flight import, so it never counts a half-loaded store', async () => {
    const p = createPersona({ label: 'racing' })
    let release!: () => void
    ctl.gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const importing = importCookies(p.id, join(FIXTURES, 'netscape.txt'), deps)
    let described: unknown = null
    const describing = describePersona(p.id).then((result) => {
      described = result
      return result
    })
    await new Promise((r) => setTimeout(r, 0))
    expect(described).toBeNull()
    release()
    await importing
    expect((await describing).count).toBe(3)
  })
})

// Electron fixes a session's options at the first open of a partition in a
// run, so each opener is run alone here: whichever comes first in the app
// must be one that turns the HTTP cache off.
describe('opening a persona partition', () => {
  const openers: Array<[string, () => Promise<string>]> = [
    [
      'the import',
      async () => {
        const p = createPersona({ label: 'import' })
        await importCookies(p.id, join(FIXTURES, 'netscape.txt'), deps)
        return p.id
      }
    ],
    [
      'the delete',
      async () => {
        const p = createPersona({ label: 'delete' })
        await clearPersona(p.id, underUserData())
        return p.id
      }
    ],
    [
      'the cookie count',
      async () => {
        const p = createPersona({ label: 'count' })
        await describePersona(p.id)
        return p.id
      }
    ],
    [
      'the render',
      async () => {
        const p = createPersona({ label: 'render' })
        openRenderSession(p.id)
        return p.id
      }
    ]
  ]

  it.each(openers)('%s opens it with the HTTP cache off', async (_name, open) => {
    const id = await open()
    expect(ctl.opened).toEqual([{ partition: partitionForPersona(id), options: { cache: false } }])
  })
})

// The folders Chromium would have made for three personas: one live, one
// deleted through the app, and one whose row a snapshot restore dropped.
function seedPartitionFolders() {
  const live = createPersona({ label: 'live' })
  const deleted = createPersona({ label: 'deleted' })
  const orphan = '0f8e2c1a-1b2c-4d5e-9f00-aabbccddeeff'
  const root = join(userData, 'Partitions')
  for (const id of [live.id, deleted.id, orphan]) {
    mkdirSync(join(root, `persona-${id}`), { recursive: true })
    writeFileSync(join(root, `persona-${id}`, 'Cookies'), 'x')
  }
  mkdirSync(join(root, 'other-partition'))
  return { live: live.id, deleted: deleted.id, orphan, root }
}

describe('stopJobsOfMissingPersonas', () => {
  it('stops the jobs of a persona with no row, live or deleted, and keeps its sign-in', async () => {
    const { deleted, orphan, root } = seedPartitionFolders()
    await clearPersona(deleted, underUserData())
    ctl.cleared.length = 0
    ctl.opened.length = 0
    const before = readdirSync(root).sort()
    const stop = vi.fn(unheld)
    await stopJobsOfMissingPersonas(userData, stop, { sessionDataPath: userData })
    expect(stop.mock.calls.map(([personaId]) => personaId)).toEqual([orphan])
    expect(ctl.opened).toEqual([])
    expect(ctl.cleared).toEqual([])
    expect(readdirSync(root).sort()).toEqual(before)
    expect(existsSync(join(root, `persona-${orphan}`, 'Cookies'))).toBe(true)
  })

  it('stops every missing persona in the turn of the call, and waits for each', async () => {
    const { orphan, root } = seedPartitionFolders()
    const second = '1f8e2c1a-1b2c-4d5e-9f00-aabbccddeeff'
    mkdirSync(join(root, `persona-${second}`))
    const held: string[] = []
    const releases: Array<() => void> = []
    let settled = false
    const stopping = stopJobsOfMissingPersonas(
      userData,
      async (personaId, action) => {
        held.push(personaId)
        await new Promise<void>((resolve) => releases.push(resolve))
        await action()
      },
      { sessionDataPath: userData }
    ).then(() => {
      settled = true
    })
    // In the same turn, with nothing awaited.
    expect(held.sort()).toEqual([orphan, second])
    releases[0]()
    await new Promise((r) => setTimeout(r, 0))
    expect(settled).toBe(false)

    releases[1]()
    await stopping
    expect(ctl.cleared).toEqual([])
  })

  it('keeps going past a persona whose jobs fail to stop', async () => {
    const { root } = seedPartitionFolders()
    mkdirSync(join(root, 'persona-1f8e2c1a-1b2c-4d5e-9f00-aabbccddeeff'))
    const warned = vi.spyOn(logger, 'warn')
    warned.mockClear()
    const stop = vi.fn(unheld)
    const failure = new Error('locked')
    stop.mockRejectedValueOnce(failure)
    await expect(
      stopJobsOfMissingPersonas(userData, stop, { sessionDataPath: userData })
    ).resolves.toBeUndefined()
    expect(stop).toHaveBeenCalledTimes(2)
    expect(warned.mock.calls).toEqual([
      ['persona', 'persona.orphan_partition_clear_failed', undefined, failure]
    ])
  })

  it('stops nothing when there are no partition folders, or they cannot be listed', async () => {
    const warned = vi.spyOn(logger, 'warn')
    warned.mockClear()
    const stop = vi.fn(unheld)
    await stopJobsOfMissingPersonas(userData, stop, { sessionDataPath: userData })
    expect(warned).not.toHaveBeenCalled()
    writeFileSync(join(userData, 'Partitions'), 'not a folder')
    await stopJobsOfMissingPersonas(userData, stop, { sessionDataPath: userData })
    expect(stop).not.toHaveBeenCalled()
    expect(warned.mock.calls).toEqual([
      [
        'persona',
        'persona.orphan_partition_clear_failed',
        undefined,
        expect.objectContaining({ code: 'ENOTDIR' })
      ]
    ])
  })

  it('stops nothing when the database is not beside the session folders', async () => {
    seedPartitionFolders()
    const informed = vi.spyOn(logger, 'info')
    informed.mockClear()
    const stop = vi.fn(unheld)
    await stopJobsOfMissingPersonas(userData, stop, {
      sessionDataPath: join(userData, 'elsewhere')
    })
    expect(stop).not.toHaveBeenCalled()
    expect(informed.mock.calls).toEqual([['persona', 'persona.orphan_sweep_skipped']])
  })
})

describe('getPersonaStorageState', () => {
  const onPlatform = async (platform: NodeJS.Platform, prefix: string | null) => {
    const real = process.platform
    Object.defineProperty(process, 'platform', { value: platform })
    ctl.encryptionPrefix = prefix
    try {
      return (await getPersonaStorageState()).encryptionAvailable
    } finally {
      Object.defineProperty(process, 'platform', { value: real })
    }
  }

  it('reports a key only when safeStorage encrypts with one of the operating system', async () => {
    expect(await onPlatform('linux', 'v11')).toBe(true)
    expect(await onPlatform('linux', null)).toBe(false)
    expect(await onPlatform('win32', 'v10')).toBe(true)
  })

  it('reports no key on Linux when safeStorage uses the one fixed in Chromium (#588)', async () => {
    expect(await onPlatform('linux', 'v10')).toBe(false)
  })
})
