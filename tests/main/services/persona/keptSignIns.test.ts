import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'fs'
import { hostname, tmpdir } from 'os'
import { dirname, join, relative } from 'path'
import Database from 'better-sqlite3'

// The partition's session: `clearStorageData` empties the store file that the test wrote, as
// Chromium does, and `opened` counts every opener.
const ctl = vi.hoisted(() => ({
  opened: [] as string[],
  calls: [] as string[],
  clear: (() => {}) as (partition: string) => void
}))

vi.mock('electron', () => ({
  session: {
    fromPartition: (partition: string) => {
      ctl.opened.push(partition)
      return {
        clearStorageData: async () => {
          ctl.calls.push('clear')
          ctl.clear(partition)
        },
        cookies: { flushStore: async () => void ctl.calls.push('flush') }
      }
    }
  }
}))

import { closeDatabase, getDb, initDatabase } from '@main/services/db/core'
import { createPersona, softDeletePersona } from '@main/services/db/personaRepo'
import { listKeptSignIns } from '@main/services/persona/keptSignIns'
import {
  clearPersona,
  clearRemovedPersona,
  openRenderSession
} from '@main/services/persona/personaSessions'
import { tagHandlers } from '@main/ipc/tagHandlers'

const ID_A = '11111111-1111-4111-8111-111111111111'
const ID_B = '22222222-2222-4222-8222-222222222222'
const ID_C = '33333333-3333-4333-8333-333333333333'

const DAY_1 = '2026-11-02T08:30:00.000Z'
const DAY_2 = '2026-12-03T09:15:00.000Z'
const DAY_3 = '2026-12-20T10:45:00.000Z'

let root: string

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'birdbrain-kept-'))
  // An open drops the note that an earlier test's Clear left about the partition.
  for (const id of [ID_A, ID_B, ID_C]) openRenderSession(id)
  ctl.opened.length = 0
  ctl.calls.length = 0
  ctl.clear = (partition) => {
    const store = partitionStore(partition.replace('persist:persona-', ''))
    if (existsSync(store)) emptyStore(store)
  }
  await initDatabase(join(root, 'birdbrain.db'))
})

afterEach(() => {
  closeDatabase()
  rmSync(root, { recursive: true, force: true })
})

const partitionStore = (id: string) => join(root, 'Partitions', `persona-${id}`, 'Cookies')
const browserFolder = (id: string) => join(root, 'launched-browsers', `persona-${id}`)
const browserStore = (id: string, family = 'chrome') =>
  join(browserFolder(id), family, 'Default', 'Cookies')

// Chromium counts microseconds from 1601-01-01.
const chromiumTime = (iso: string): bigint =>
  (BigInt(Date.parse(iso)) + 11_644_473_600_000n) * 1000n

// The columns of Chromium's table that matter here; one row for each last-access time, and null
// for a cookie that was imported and never sent.
function writeStore(path: string, lastAccess: readonly (string | null)[], modified = DAY_1): void {
  mkdirSync(dirname(path), { recursive: true })
  const db = new Database(path)
  db.exec(
    'CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, last_access_utc INTEGER NOT NULL)'
  )
  const insert = db.prepare('INSERT INTO cookies VALUES (?, ?, ?, ?)')
  lastAccess.forEach((iso, n) =>
    insert.run('example.org', `cookie-${n}`, 'secret-value', iso ? chromiumTime(iso) : 0n)
  )
  db.close()
  utimesSync(path, new Date(modified), new Date(modified))
}

function emptyStore(path: string): void {
  const db = new Database(path)
  db.exec('DELETE FROM cookies')
  db.close()
}

const list = (userDataPath = root) => listKeptSignIns({ sessionDataPath: root, userDataPath })

// Every file under the session folders with its bytes and modification time.
function filesOf(): Record<string, string> {
  const files: Record<string, string> = {}
  for (const folder of ['Partitions', 'launched-browsers']) {
    if (!existsSync(join(root, folder))) continue
    for (const entry of readdirSync(join(root, folder), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue
      const path = join(entry.parentPath, entry.name)
      files[relative(root, path)] =
        `${statSync(path).mtimeMs} ${readFileSync(path).toString('base64')}`
    }
  }
  return files
}

describe('listKeptSignIns', () => {
  it('lists an id with no row, and neither a live nor a deleted Persona', () => {
    const live = createPersona({ label: 'Live' }).id
    const deleted = createPersona({ label: 'Deleted' }).id
    softDeletePersona(deleted)
    for (const id of [live, deleted, ID_A]) {
      writeStore(partitionStore(id), [DAY_2])
      writeStore(browserStore(id), [DAY_1])
    }
    expect(list()).toEqual([{ personaId: ID_A, lastUsedAt: DAY_2 }])
  })

  it('makes one entry of both folders, with the newest use in either', () => {
    writeStore(partitionStore(ID_A), [DAY_1, null])
    writeStore(browserStore(ID_A), [DAY_2])
    writeStore(browserStore(ID_A, 'brave'), [DAY_3, DAY_1])
    expect(list()).toEqual([{ personaId: ID_A, lastUsedAt: DAY_3 }])
  })

  it('lists an id that has only one of the folders, the newest use first', () => {
    writeStore(partitionStore(ID_A), [DAY_1])
    writeStore(browserStore(ID_B), [DAY_3])
    writeStore(partitionStore(ID_C), [DAY_2])
    expect(list().map(({ personaId }) => personaId)).toEqual([ID_B, ID_C, ID_A])
  })

  it('finds a store in the Network folder and in a second profile of the browser', () => {
    writeStore(join(dirname(partitionStore(ID_A)), 'Network', 'Cookies'), [DAY_1])
    writeStore(join(browserFolder(ID_B), 'edge', 'Default', 'Network', 'Cookies'), [DAY_2])
    writeStore(join(browserFolder(ID_C), 'chrome', 'Profile 1', 'Cookies'), [DAY_3])
    expect(list()).toEqual([
      { personaId: ID_C, lastUsedAt: DAY_3 },
      { personaId: ID_B, lastUsedAt: DAY_2 },
      { personaId: ID_A, lastUsedAt: DAY_1 }
    ])
  })

  it('leaves out a store with no cookie, and a folder with no store', () => {
    writeStore(partitionStore(ID_A), [])
    writeStore(browserStore(ID_A), [])
    mkdirSync(dirname(partitionStore(ID_B)), { recursive: true })
    mkdirSync(browserFolder(ID_B), { recursive: true })
    mkdirSync(dirname(partitionStore(ID_C)), { recursive: true })
    writeFileSync(partitionStore(ID_C), '')
    expect(list()).toEqual([])
  })

  it('takes the newest modification time when no cookie was ever sent', () => {
    writeStore(partitionStore(ID_A), [null, null], DAY_1)
    writeStore(browserStore(ID_A), [null], DAY_2)
    expect(list()).toEqual([{ personaId: ID_A, lastUsedAt: DAY_2 }])
  })

  it('prefers a recorded use to a newer modification time', () => {
    writeStore(partitionStore(ID_A), [DAY_1], DAY_3)
    writeStore(browserStore(ID_A), [null], DAY_3)
    expect(list()).toEqual([{ personaId: ID_A, lastUsedAt: DAY_1 }])
  })

  it('does not date an entry from a store that holds no cookie', () => {
    writeStore(partitionStore(ID_A), [], DAY_3)
    writeStore(browserStore(ID_A), [null], DAY_1)
    expect(list()).toEqual([{ personaId: ID_A, lastUsedAt: DAY_1 }])
  })

  it('lists a store it cannot read with no date, after the dated entries', () => {
    mkdirSync(dirname(partitionStore(ID_A)), { recursive: true })
    writeFileSync(partitionStore(ID_A), 'not a database')
    // Another store of the id has a date, which may not be the newest one.
    writeStore(browserStore(ID_A), [DAY_3])
    writeStore(partitionStore(ID_B), [DAY_1])
    expect(list()).toEqual([
      { personaId: ID_B, lastUsedAt: DAY_1 },
      { personaId: ID_A, lastUsedAt: null }
    ])
  })

  // A folder fails the read for every account, root included, where a file mode would not.
  it('lists a store whose file cannot be read, with no date', () => {
    mkdirSync(partitionStore(ID_A), { recursive: true })
    expect(list()).toEqual([{ personaId: ID_A, lastUsedAt: null }])
  })

  it('lists an id whose browser profiles cannot be listed, with no date', () => {
    writeStore(partitionStore(ID_A), [DAY_1])
    for (const id of [ID_A, ID_B]) {
      mkdirSync(dirname(browserFolder(id)), { recursive: true })
      writeFileSync(browserFolder(id), 'a file, not a folder')
    }
    expect(list()).toEqual([
      { personaId: ID_A, lastUsedAt: null },
      { personaId: ID_B, lastUsedAt: null }
    ])
  })

  it.each(['-journal', '-wal'])(
    'counts a store with an unfinished %s file as unreadable',
    (end) => {
      writeStore(partitionStore(ID_A), [])
      writeFileSync(`${partitionStore(ID_A)}${end}`, 'pages')
      expect(list()).toEqual([{ personaId: ID_A, lastUsedAt: null }])
      // Chromium leaves an empty journal beside a store at rest.
      writeFileSync(`${partitionStore(ID_A)}${end}`, '')
      expect(list()).toEqual([])
    }
  )

  it('opens no session and changes no file', () => {
    writeStore(partitionStore(ID_A), [DAY_1])
    writeStore(browserStore(ID_A), [DAY_2])
    const before = filesOf()
    expect(list()).toHaveLength(1)
    expect(filesOf()).toEqual(before)
    expect(ctl.opened).toEqual([])
  })

  it('gives ids and dates only', () => {
    writeStore(partitionStore(ID_A), [DAY_1])
    expect(JSON.stringify(list())).not.toMatch(/secret-value|cookie-0|example\.org/)
    expect(Object.keys(list()[0]).sort()).toEqual(['lastUsedAt', 'personaId'])
  })

  it('ignores a folder that is not named for a Persona id', () => {
    writeStore(join(root, 'Partitions', 'persona-', 'Cookies'), [DAY_1])
    writeStore(join(root, 'Partitions', 'persona-notes', 'Cookies'), [DAY_1])
    writeStore(join(root, 'Partitions', ID_A, 'Cookies'), [DAY_1])
    writeStore(join(root, 'launched-browsers', `session-${ID_A}`, 'chrome', 'Default', 'Cookies'), [
      DAY_1
    ])
    expect(list()).toEqual([])
  })

  it('is empty when the database is not beside the session folders', () => {
    writeStore(partitionStore(ID_A), [DAY_1])
    expect(list(join(root, 'elsewhere'))).toEqual([])
  })

  it('fails when the session folders cannot be listed', () => {
    writeFileSync(join(root, 'Partitions'), 'a file, not a folder')
    expect(() => list()).toThrow(/ENOTDIR/)
  })

  it('drops the entry once the row is back, with the sign-in as it was', () => {
    writeStore(partitionStore(ID_A), [DAY_1])
    expect(list()).toHaveLength(1)
    const before = filesOf()
    addRow(ID_A)
    expect(list()).toEqual([])
    expect(filesOf()).toEqual(before)
  })

  // The store on disk can still hold the cookies when the restore comes: a delete does not flush.
  it('leaves out a Persona deleted in this run, after a restore of a database without it', async () => {
    const { id } = createPersona({ label: 'Deleted, then dropped' })
    writeStore(partitionStore(id), [DAY_1])
    ctl.clear = () => {}
    expect(await clearPersona(id, { sessionDataPath: root })).toBe(true)
    getDb().prepare('DELETE FROM personas WHERE id = ?').run(id)
    expect(list()).toEqual([])
    openRenderSession(id)
    expect(list()).toEqual([{ personaId: id, lastUsedAt: DAY_1 }])
  })
})

function addRow(id: string): void {
  getDb()
    .prepare('INSERT INTO personas (id, label, notes, created_at) VALUES (?, ?, ?, ?)')
    .run(id, 'Back', '', DAY_1)
}

// The handler on the real services and folders, with only Electron's session faked.
describe('persona:clearKeptSignIn', () => {
  function setup(launched?: { id: string; label: string }) {
    const release = vi.fn()
    const launchedBrowser = {
      launchedPersona: () => launched,
      holdForDeletion: vi.fn(() => release),
      holdForImport: vi.fn(() => release),
      seedPersonaProfiles: vi.fn()
    }
    const stopped = vi.fn()
    const handlers = tagHandlers({
      dialog: { showOpenDialog: vi.fn() },
      launchedBrowser,
      recaptureService: {
        withPersonaStopped: async (id, clear) => {
          stopped(id)
          return clear()
        }
      },
      sessionDataPath: root,
      getUserDataPath: () => root
    })
    const clear = async (id: string) => handlers['persona:clearKeptSignIn']({ send: vi.fn() }, id)
    return { clear, launchedBrowser, stopped, release }
  }

  it('empties the partition, removes the browser profiles, and leaves another id alone', async () => {
    for (const id of [ID_A, ID_B]) {
      writeStore(partitionStore(id), [DAY_1])
      writeStore(browserStore(id), [DAY_1])
    }
    const { clear, launchedBrowser, stopped, release } = setup()
    await clear(ID_A)
    expect(ctl.opened).toEqual([`persist:persona-${ID_A}`])
    expect(ctl.calls).toEqual(['clear', 'flush'])
    expect(existsSync(browserFolder(ID_A))).toBe(false)
    expect(list()).toEqual([{ personaId: ID_B, lastUsedAt: DAY_1 }])
    expect(launchedBrowser.holdForDeletion).toHaveBeenCalledWith(ID_A)
    expect(stopped).toHaveBeenCalledWith(ID_A)
    expect(release).toHaveBeenCalledTimes(1)
  })

  async function refuses(
    id: string,
    code: string,
    launched?: { id: string; label: string }
  ): Promise<void> {
    const { clear, launchedBrowser, stopped } = setup(launched)
    const before = filesOf()
    expect(Object.keys(before)).not.toEqual([])
    await expect(clear(id)).rejects.toMatchObject({ code })
    expect(filesOf()).toEqual(before)
    expect(ctl.opened).toEqual([])
    expect(stopped).not.toHaveBeenCalled()
    expect(launchedBrowser.holdForDeletion).not.toHaveBeenCalled()
  }

  it.each(['live', 'deleted'])('refuses a %s Persona and changes nothing', async (state) => {
    const { id } = createPersona({ label: 'Has a row' })
    if (state === 'deleted') softDeletePersona(id)
    writeStore(partitionStore(id), [DAY_1])
    writeStore(browserStore(id), [DAY_1])
    await refuses(id, 'PERSONA_SIGN_IN_NOT_KEPT')
  })

  it.each([
    ['a store that is already empty', ID_B],
    ['an id with no folder', ID_C],
    ['a path', `../Partitions/persona-${ID_A}`]
  ])('refuses %s and changes nothing', async (_case, id) => {
    writeStore(partitionStore(ID_A), [DAY_1])
    writeStore(partitionStore(ID_B), [])
    await refuses(id, 'PERSONA_SIGN_IN_NOT_KEPT')
  })

  it('refuses while a browser holds a profile of the id, and changes nothing', async () => {
    writeStore(partitionStore(ID_A), [DAY_1])
    writeStore(browserStore(ID_A), [DAY_1])
    symlinkSync(
      `${hostname()}-${process.pid}`,
      join(browserFolder(ID_A), 'chrome', 'SingletonLock')
    )
    await refuses(ID_A, 'PERSONA_PROFILE_IN_USE')
  })

  it('refuses while the browser launched under the id is open, and changes nothing', async () => {
    writeStore(partitionStore(ID_A), [DAY_1])
    writeStore(browserStore(ID_A), [DAY_1])
    await refuses(ID_A, 'PERSONA_BROWSER_OPEN', { id: ID_A, label: 'Harbor Desk' })
  })

  it('keeps the entry, and the cookies, when the browser profiles cannot be removed', async () => {
    writeStore(partitionStore(ID_A), [DAY_1])
    const failure = new Error('EBUSY')
    await expect(
      clearRemovedPersona(ID_A, {
        sessionDataPath: root,
        removeBrowserProfiles: () => {
          throw failure
        }
      })
    ).rejects.toBe(failure)
    expect(ctl.opened).toEqual([])
    expect(list()).toEqual([{ personaId: ID_A, lastUsedAt: DAY_1 }])
  })

  it('keeps the entry and releases the hold when the partition cannot be cleared', async () => {
    writeStore(partitionStore(ID_A), [DAY_1])
    ctl.clear = () => {
      throw new Error('storage is busy')
    }
    const { clear, release } = setup()
    await expect(clear(ID_A)).rejects.toThrow('storage is busy')
    expect(release).toHaveBeenCalledTimes(1)
    expect(list()).toEqual([{ personaId: ID_A, lastUsedAt: DAY_1 }])
  })

  it('changes nothing when the row came back while the jobs were stopping', async () => {
    writeStore(partitionStore(ID_A), [DAY_1])
    writeStore(browserStore(ID_A), [DAY_1])
    addRow(ID_A)
    const before = filesOf()
    expect(await clearRemovedPersona(ID_A, { sessionDataPath: root })).toBe(false)
    expect(filesOf()).toEqual(before)
    expect(ctl.opened).toEqual([])
  })

  // Windows can refuse to read the store of a session that is open, and a cleared one stays open.
  it('does not list a cleared partition whose store cannot be read, until it is used again', async () => {
    writeStore(partitionStore(ID_A), [DAY_1])
    ctl.clear = () => writeFileSync(partitionStore(ID_A), 'locked')
    await setup().clear(ID_A)
    expect(list()).toEqual([])
    openRenderSession(ID_A)
    expect(list()).toEqual([{ personaId: ID_A, lastUsedAt: null }])
  })
})
