import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const warn = vi.hoisted(() => vi.fn())
vi.mock('@main/services/logger', () => ({
  logger: { warn, error: vi.fn(), info: vi.fn() }
}))

// Passes through, so that a test can make the write fail for every user, root included.
vi.mock('@main/services/settings', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@main/services/settings')>()
  return { ...actual, setStorageFolders: vi.fn(actual.setStorageFolders) }
})

import { closeDatabase, initDatabase } from '@main/services/db/core'
import { createCase, deleteCase } from '@main/services/db/caseRepo'
import { insertCapture } from '@main/services/db/captureRepo'
import { chooseStorageFolder, openPendingStorageFolder } from '@main/services/pendingStorageFolder'
import {
  getSettings,
  setSettingsPath,
  setStorageFolders,
  updateSettings
} from '@main/services/settings'
import { ensureCaseDir, getStorageRoot, initStorage } from '@main/services/storage'

// Every Case is invented.

let dir: string
let current: string
let next: string
let caseId: string

const settingsFile = (): string => join(dir, 'settings.json')
const stored = (): Record<string, unknown> =>
  JSON.parse(readFileSync(settingsFile(), 'utf-8')) as Record<string, unknown>

function captureRow(): void {
  insertCapture({
    caseId,
    url: 'https://harbour.example.org/',
    title: 'Harbour',
    hash: 'c'.repeat(64),
    timestamp: '2026-05-01T10:00:00.000Z',
    format: 'mhtml'
  })
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'birdbrain-pending-folder-'))
  current = join(dir, 'current')
  next = join(dir, 'next')
  setSettingsPath(settingsFile())
  updateSettings({ storagePath: current, operatorName: 'Alex Smith' })
  initStorage(current)
  await initDatabase(':memory:')
  caseId = createCase({ name: 'Harbour' }).id
  writeFileSync(join(ensureCaseDir(caseId), 'page.mhtml'), 'page')
  cpSync(current, next, { recursive: true })
  warn.mockClear()
})

afterEach(() => {
  closeDatabase()
  rmSync(dir, { recursive: true, force: true })
})

describe('chooseStorageFolder', () => {
  it('keeps the folder in use and holds the new one for the next start', async () => {
    expect(await chooseStorageFolder(next)).toEqual({
      storagePath: current,
      pendingStoragePath: next
    })
  })

  it('drops a waiting change when the folder in use is chosen again', async () => {
    setStorageFolders({ storagePath: current, pendingStoragePath: next })
    expect(await chooseStorageFolder(current)).toEqual({
      storagePath: current,
      pendingStoragePath: ''
    })
  })

  // The configured folder did not open, so the check compared with the one in use instead. The
  // next start has to open that one, or it could not compare again.
  it('names the folder in use when the configured one is not in use', async () => {
    updateSettings({ storagePath: join(dir, 'unplugged') })
    expect(await chooseStorageFolder(next)).toEqual({
      storagePath: current,
      pendingStoragePath: next
    })
  })

  // The Case is on a drive that was not connected, and the start fell back to the default folder.
  describe('after a start that fell back to the default folder', () => {
    let drive: string

    beforeEach(() => {
      drive = join(dir, 'unplugged')
      updateSettings({ storagePath: drive })
      captureRow()
      rmSync(join(current, caseId), { recursive: true })
    })

    it('refuses the folder in use while it lacks a Case that stored something', async () => {
      const answer = await chooseStorageFolder(current).catch((err: unknown) => err)
      expect(answer).toMatchObject({ code: 'STORAGE_FOLDER_INCOMPLETE' })
      const [, advice, ...cases] = (answer as Error).message.split('\n')
      expect(advice).toContain(`These can be in ${drive}, which did not open. Connect its drive`)
      expect(cases).toEqual([`Harbour (${caseId}): not in the new folder`])
    })

    it('says where the Case can be when another folder lacks it too', async () => {
      const answer = await chooseStorageFolder(join(dir, 'empty')).catch((err: unknown) => err)
      const [, advice, ...cases] = (answer as Error).message.split('\n')
      expect(advice).toContain(`These can be in ${drive}`)
      expect(cases).toEqual([`Harbour (${caseId}): in neither folder`])
    })

    it('takes the folder in use once it holds the Case, or when there is no Case', async () => {
      const taken = { storagePath: current, pendingStoragePath: '' }
      cpSync(join(next, caseId), join(current, caseId), { recursive: true })
      expect(await chooseStorageFolder(current)).toEqual(taken)

      rmSync(join(current, caseId), { recursive: true })
      deleteCase(caseId)
      expect(await chooseStorageFolder(current)).toEqual(taken)
    })
  })

  // The configured path is a link to the folder in use, so nothing was left behind.
  it('takes the folder in use when the configured path is a link to it', async () => {
    symlinkSync(current, join(dir, 'link'))
    updateSettings({ storagePath: join(dir, 'link') })
    rmSync(join(current, caseId), { recursive: true })
    captureRow()
    expect(await chooseStorageFolder(current)).toEqual({
      storagePath: current,
      pendingStoragePath: ''
    })
  })

  it('refuses a folder without the Case folder', async () => {
    rmSync(join(next, caseId), { recursive: true })
    await expect(chooseStorageFolder(next)).rejects.toMatchObject({
      code: 'STORAGE_FOLDER_INCOMPLETE'
    })
  })
})

describe('openPendingStorageFolder', () => {
  it('opens the waiting folder when it still holds every Case folder', async () => {
    setStorageFolders({ storagePath: current, pendingStoragePath: next })
    await openPendingStorageFolder()
    expect(getStorageRoot()).toBe(next)
    expect(stored()).toMatchObject({
      storagePath: next,
      pendingStoragePath: '',
      operatorName: 'Alex Smith'
    })
    expect(warn).not.toHaveBeenCalled()
  })

  it('keeps the old folder and says so after a Capture taken since', async () => {
    setStorageFolders({ storagePath: current, pendingStoragePath: next })
    writeFileSync(join(current, caseId, 'late.mhtml'), 'late page')
    await openPendingStorageFolder()
    expect(getStorageRoot()).toBe(current)
    expect(stored()).toMatchObject({ storagePath: current, pendingStoragePath: '' })
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      'app',
      'app.storage_change_refused',
      undefined,
      expect.objectContaining({ code: 'STORAGE_FOLDER_INCOMPLETE' })
    )
    expect(existsSync(join(next, caseId, 'late.mhtml'))).toBe(false)
  })

  it('goes on with the old folder when the change cannot be written', async () => {
    setStorageFolders({ storagePath: current, pendingStoragePath: next })
    const readOnly = (): never => {
      throw new Error('EROFS: read-only file system')
    }
    vi.mocked(setStorageFolders).mockImplementationOnce(readOnly).mockImplementationOnce(readOnly)
    await openPendingStorageFolder()
    expect(getStorageRoot()).toBe(current)
    expect(warn).toHaveBeenCalledOnce()
  })

  it('does nothing when no change is waiting', async () => {
    await openPendingStorageFolder()
    expect(getStorageRoot()).toBe(current)
    expect(warn).not.toHaveBeenCalled()
  })

  // The hand copy leaves the old Case folder behind, and a start without the drive opens it again.
  it('goes back to the complete folder from the older copy', async () => {
    const drive = next
    const entry = (index: number): string => `{"index":${index},"entryHash":"a${index}"}\n`
    writeFileSync(join(current, caseId, 'manifest.jsonl'), entry(0))
    captureRow()
    cpSync(current, drive, { recursive: true })
    setStorageFolders(await chooseStorageFolder(drive))
    await openPendingStorageFolder()
    expect(getStorageRoot()).toBe(drive)
    writeFileSync(join(drive, caseId, 'second.mhtml'), 'second page')
    writeFileSync(join(drive, caseId, 'manifest.jsonl'), entry(0) + entry(1))

    initStorage(current)
    setStorageFolders(await chooseStorageFolder(current))
    expect(getSettings()).toMatchObject({ storagePath: current, pendingStoragePath: '' })

    setStorageFolders(await chooseStorageFolder(drive))
    expect(getSettings()).toMatchObject({ storagePath: current, pendingStoragePath: drive })
    await openPendingStorageFolder()

    expect(getStorageRoot()).toBe(drive)
    expect(stored()).toMatchObject({ storagePath: drive, pendingStoragePath: '' })
    expect(readFileSync(join(drive, caseId, 'manifest.jsonl'), 'utf-8')).toBe(entry(0) + entry(1))
    expect(existsSync(join(drive, caseId, 'second.mhtml'))).toBe(true)
    expect(warn).not.toHaveBeenCalled()
  })

  // Startup fell back to the default folder, so there is nothing to compare the change with.
  it('leaves the change waiting when the configured folder did not open', async () => {
    setStorageFolders({ storagePath: join(dir, 'unplugged'), pendingStoragePath: next })
    await openPendingStorageFolder()
    expect(getStorageRoot()).toBe(current)
    expect(getSettings().pendingStoragePath).toBe(next)
    expect(warn).not.toHaveBeenCalled()
  })
})
