import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IpcCaller } from '@main/ipc/handlers'
import { closeDatabase, getDb, initDatabase, LATEST_SCHEMA_VERSION } from '@main/services/db/core'
import { createPreMigrationSnapshot } from '@main/services/db/dbSnapshots'
import { createPersona, getPersona } from '@main/services/db/personaRepo'
import {
  describePersona,
  importCookies,
  partitionForPersona
} from '@main/services/persona/personaSessions'
import type { PersonaCookieSummary } from '@shared/ipc'

// A restore whose database lacks a Persona keeps that Persona's sign-in (#1628). The restores,
// the snapshots and the Persona sessions run for real, over a fake Chromium cookie store for each
// partition. The session data folder is the user data folder, and each Persona's partition folder
// is on disk, because a restore looks there for the Personas its database lacks.
const electron = vi.hoisted(() => ({
  sessionData: '',
  stores: new Map<string, Map<string, Record<string, unknown>>>(),
  cleared: [] as string[]
}))
vi.mock('electron', () => ({
  app: { getPath: () => electron.sessionData },
  session: {
    fromPartition: (partition: string) => {
      const store = electron.stores.get(partition) ?? new Map<string, Record<string, unknown>>()
      electron.stores.set(partition, store)
      return {
        cookies: {
          set: async (details: Record<string, unknown>) => {
            store.set(`${String(details.domain)}|${String(details.name)}`, details)
          },
          get: async () => [...store.values()],
          flushStore: async () => {}
        },
        clearStorageData: async () => {
          electron.cleared.push(partition)
          store.clear()
        }
      }
    }
  }
}))

const snapshotRestore = vi.hoisted(() => ({ failOnce: false }))
vi.mock('@main/services/db/dbSnapshots', async (importActual) => {
  const actual = await importActual<typeof import('@main/services/db/dbSnapshots')>()
  return {
    ...actual,
    restoreSnapshotFile: (...args: Parameters<typeof actual.restoreSnapshotFile>) => {
      if (snapshotRestore.failOnce) {
        snapshotRestore.failOnce = false
        throw new Error('EBUSY')
      }
      actual.restoreSnapshotFile(...args)
    }
  }
})

const { dbAdminHandlers } = await import('@main/ipc/dbAdminHandlers')

const COOKIE_FILE = join(process.cwd(), 'tests/fixtures/cookies/netscape.txt')
const NOW = 1767225600
const caller: IpcCaller = { send: vi.fn() }

describe('a restore whose database lacks a Persona', () => {
  let userData = ''
  let dbPath = ''
  const showSaveDialog = vi.fn()
  const showOpenDialog = vi.fn()

  beforeEach(async () => {
    userData = mkdtempSync(join(tmpdir(), 'birdbrain-kept-sign-in-'))
    dbPath = join(userData, 'birdbrain.db')
    electron.sessionData = userData
    electron.stores.clear()
    electron.cleared.length = 0
    snapshotRestore.failOnce = false
    await initDatabase(dbPath)
  })

  afterEach(() => {
    closeDatabase()
    rmSync(userData, { recursive: true, force: true })
  })

  const handlers = () =>
    dbAdminHandlers({
      dialog: { showSaveDialog, showOpenDialog },
      getUserDataPath: () => userData,
      quit: vi.fn(),
      recaptureService: {
        beginRestore: () => [],
        finishRestore: vi.fn(),
        restartQueue: vi.fn(),
        withPersonaStopped: (_personaId, action) => action()
      }
    })

  async function backUp(name: string): Promise<string> {
    const filePath = join(userData, name)
    showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath })
    await handlers()['db:backup'](caller)
    return filePath
  }

  async function restore(filePath: string): Promise<void> {
    showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [filePath] })
    await expect(handlers()['db:restore'](caller)).resolves.toMatchObject({ restored: true })
  }

  async function takeSnapshot(): Promise<string> {
    const { fileName } = await createPreMigrationSnapshot(
      getDb(),
      dbPath,
      LATEST_SCHEMA_VERSION,
      LATEST_SCHEMA_VERSION
    )
    return fileName
  }

  // A Persona with imported cookies, and the folder Chromium made for its partition.
  async function signedInPersona(): Promise<{
    id: string
    cookieFile: string
    signIn: PersonaCookieSummary
  }> {
    const { id } = createPersona({ label: 'Harbor Desk' })
    const folder = join(userData, 'Partitions', `persona-${id}`)
    mkdirSync(folder, { recursive: true })
    const cookieFile = join(folder, 'Cookies')
    writeFileSync(cookieFile, 'cookies')
    await importCookies(id, COOKIE_FILE, {
      nowSeconds: () => NOW,
      seedProfiles: async () => ({ state: 'not-seeded', reason: 'no-browser' })
    })
    const signIn = await describePersona(id)
    expect(signIn.count).toBe(3)
    expect(signIn.earliestExpiry).not.toBeNull()
    return { id, cookieFile, signIn }
  }

  const storedCookies = (id: string) => [
    ...(electron.stores.get(partitionForPersona(id))?.values() ?? [])
  ]

  it('keeps the sign-in of a Persona an older backup lacks, and the newer backup brings it back', async () => {
    const older = await backUp('older.db')
    const { id, cookieFile, signIn } = await signedInPersona()
    const newer = await backUp('newer.db')

    await restore(older)
    expect(getPersona(id)).toBeUndefined()
    await restore(newer)

    expect(await describePersona(id)).toEqual(signIn)
    expect(electron.cleared).toEqual([])
    expect(existsSync(cookieFile)).toBe(true)
  })

  it('keeps the sign-in of a Persona an older snapshot lacks', async () => {
    const fileName = await takeSnapshot()
    const { id, cookieFile } = await signedInPersona()
    const before = storedCookies(id)

    await expect(handlers()['db:restoreSnapshot'](caller, { fileName })).resolves.toMatchObject({
      restored: true
    })

    expect(getPersona(id)).toBeUndefined()
    expect(storedCookies(id)).toEqual(before)
    expect(electron.cleared).toEqual([])
    expect(existsSync(cookieFile)).toBe(true)
  })

  it('keeps the sign-in of a missing Persona when a snapshot restore fails', async () => {
    const fileName = await takeSnapshot()
    const { id, cookieFile } = await signedInPersona()
    const before = storedCookies(id)
    getDb().prepare('DELETE FROM personas WHERE id = ?').run(id)

    snapshotRestore.failOnce = true
    await expect(handlers()['db:restoreSnapshot'](caller, { fileName })).rejects.toMatchObject({
      code: 'DB_RESTORE_FAILED'
    })

    expect(snapshotRestore.failOnce).toBe(false)
    expect(storedCookies(id)).toEqual(before)
    expect(electron.cleared).toEqual([])
    expect(existsSync(cookieFile)).toBe(true)
  })
})
