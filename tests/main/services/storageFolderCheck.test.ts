import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { closeDatabase, initDatabase } from '@main/services/db/core'
import { createCase, updateCase } from '@main/services/db/caseRepo'
import { insertCapture } from '@main/services/db/captureRepo'
import {
  createPipelineSelfTestSandbox,
  PIPELINE_SELF_TEST_URL
} from '@main/services/pipelineSelfTest'
import { ensureCaseDir, initStorage } from '@main/services/storage'
import { checkStorageFolder, StorageFolderRefusal } from '@main/services/storageFolderCheck'

// Every Case, page and host is invented.

let dir: string
let current: string
let next: string

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'birdbrain-folder-check-'))
  current = join(dir, 'current')
  next = join(dir, 'next')
  mkdirSync(next)
  initStorage(current)
  await initDatabase(':memory:')
})

afterEach(() => {
  closeDatabase()
  rmSync(dir, { recursive: true, force: true })
})

function captureRow(caseId: string, url = 'https://harbour.example.org/'): void {
  insertCapture({
    caseId,
    url,
    title: 'Harbour',
    hash: 'c'.repeat(64),
    timestamp: '2026-05-01T10:00:00.000Z',
    format: 'mhtml'
  })
}

// A Case with a Capture row, a page, a pooled file, a delete in progress and its record files.
function storedCase(name: string): string {
  const { id } = createCase({ name })
  captureRow(id)
  const folder = ensureCaseDir(id)
  writeFileSync(join(folder, 'page.mhtml'), 'page')
  writeFileSync(join(folder, 'manifest.jsonl'), '{"index":0}\n')
  writeFileSync(join(folder, 'sync-state.json'), '{"localVersionHighWater":7}\n')
  mkdirSync(join(folder, 'staging'))
  writeFileSync(join(folder, 'staging', 'pooled.bin'), 'pooled')
  mkdirSync(join(folder, '.pending-delete', 'cap-1'), { recursive: true })
  writeFileSync(join(folder, '.pending-delete', 'cap-1', 'old.mhtml'), 'old page')
  return id
}

const leadsNowhere =
  'It is a link to something that is not there. Connect the drive that holds it, or restore it.'

const copyAll = (): void => cpSync(current, next, { recursive: true })

async function refusal(): Promise<StorageFolderRefusal> {
  const answer = await checkStorageFolder(next).catch((err: unknown) => err)
  if (!(answer instanceof StorageFolderRefusal)) {
    throw new Error(`expected a refusal, got ${String(answer)}`)
  }
  return answer
}

// Every path under the test folder, with a file's bytes and its time of change.
function snapshot(): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((entry) => {
      const path = join(entry.parentPath, entry.name)
      if (!entry.isFile()) return path
      return `${path} ${statSync(path).mtimeMs} ${readFileSync(path, 'utf-8')}`
    })
    .sort()
}

describe('checkStorageFolder', () => {
  it('refuses an empty folder, naming each Case, its folder and the folder in use', async () => {
    const harbour = storedCase('Harbour')
    const quarry = storedCase('Quarry\nroad')
    const before = snapshot()

    const { code, message } = await refusal()

    expect(code).toBe('STORAGE_FOLDER_INCOMPLETE')
    const lines = message.split('\n')
    expect(lines).toContain(`Harbour (${harbour}): not in the new folder`)
    expect(lines).toContain(`Quarry road (${quarry}): not in the new folder`)
    expect(lines).toHaveLength(4)
    expect(message).toContain(`Copy these from ${current},`)
    expect(snapshot()).toEqual(before)
  })

  it('refuses a folder that does not exist, and does not create it', async () => {
    storedCase('Harbour')
    rmSync(next, { recursive: true })
    expect((await refusal()).message).toContain('not in the new folder')
    expect(existsSync(next)).toBe(false)
  })

  it('accepts a complete copy, with other files beside it', async () => {
    const id = storedCase('Harbour')
    copyAll()
    writeFileSync(join(next, id, 'extra.txt'), 'extra')
    mkdirSync(join(next, 'holiday photos'))
    const before = snapshot()

    expect(await checkStorageFolder(next)).toBe(false)
    expect(snapshot()).toEqual(before)
  })

  it.each([
    ['page.mhtml'],
    ['manifest.jsonl'],
    [join('staging', 'pooled.bin')],
    [join('.pending-delete', 'cap-1', 'old.mhtml')]
  ])('refuses a copy that lacks %s', async (file) => {
    const id = storedCase('Harbour')
    copyAll()
    rmSync(join(next, id, file))
    expect((await refusal()).message).toContain(`Harbour (${id}): ${file} is missing or different`)
  })

  it.each([
    ['a page of another size', 'page.mhtml', 'pag'],
    ['a Manifest that ends earlier', 'manifest.jsonl', ''],
    ['an older sync state of the same size', 'sync-state.json', '{"localVersionHighWater":6}\n']
  ])('refuses a copy with %s', async (_name, file, text) => {
    const id = storedCase('Harbour')
    copyAll()
    writeFileSync(join(next, id, file), text)
    expect((await refusal()).message).toContain(`${file} is missing or different`)
  })

  // The Case was used in both folders, so each holds records that the other lacks (#2338).
  describe('a Case that the new folder has other records of', () => {
    const inUse = '{"index":0,"entryHash":"a1"}\n'
    const original = '{"index":0,"entryHash":"b1"}\n{"index":1,"entryHash":"b2"}\n'
    const keepBoth = 'Do not copy these, because a copy would destroy records. Keep both folders:'

    it.each([
      ['another Manifest', 'manifest.jsonl', inUse, original],
      ['another Manifest of the same size', 'manifest.jsonl', inUse, inUse.replace('a1', 'b1')],
      ['another chain of a member', 'manifest.m-1.jsonl', inUse, original]
    ])('does not ask for a copy over %s', async (_name, file, held, other) => {
      const id = storedCase('Harbour')
      writeFileSync(join(current, id, file), held)
      copyAll()
      writeFileSync(join(next, id, file), other)
      const before = snapshot()

      const { code, message } = await refusal()

      expect(code).toBe('STORAGE_FOLDER_INCOMPLETE')
      expect(message.split('\n').slice(1)).toEqual([
        keepBoth,
        `Harbour (${id}): the new folder has records in ${file} that the folder in use lacks`
      ])
      expect(message).not.toContain('Copy these')
      expect(snapshot()).toEqual(before)
    })

    it.each(['manifest.jsonl', 'manifest.m-1.jsonl', 'sync-state.json'])(
      'does not ask for a copy when the folder in use has no %s',
      async (file) => {
        const id = storedCase('Harbour')
        writeFileSync(join(current, id, 'manifest.m-1.jsonl'), inUse)
        copyAll()
        rmSync(join(current, id, file))
        writeFileSync(join(current, id, 'late.mhtml'), 'late page')
        const { message } = await refusal()
        expect(message).toContain(keepBoth)
        expect(message).toContain(`records in ${file}`)
      }
    )

    it.each([
      ['a Manifest that goes on', 'manifest.jsonl', '{"index":0}\n{"index":1}\n'],
      ['a later sync state', 'sync-state.json', '{"localVersionHighWater":8}\n']
    ])('does not ask for a copy over %s when it lacks a page', async (_name, file, text) => {
      const id = storedCase('Harbour')
      copyAll()
      writeFileSync(join(next, id, file), text)
      writeFileSync(join(current, id, 'late.mhtml'), 'late page')
      const { message } = await refusal()
      expect(message).toContain(keepBoth)
      expect(message).toContain(`records in ${file}`)
    })

    it('refuses a sync state that it cannot read', async () => {
      const id = storedCase('Harbour')
      copyAll()
      writeFileSync(join(next, id, 'sync-state.json'), '{}')
      const { code, message } = await refusal()
      expect(code).toBe('STORAGE_FOLDER_UNREADABLE')
      expect(message).toContain(join(next, id, 'sync-state.json'))
    })

    it('puts each Case under what to do about it', async () => {
      const split = storedCase('Split')
      copyAll()
      writeFileSync(join(next, split, 'manifest.jsonl'), original)
      const late = storedCase('Late')
      const lost = createCase({ name: 'Lost' }).id
      captureRow(lost)

      expect((await refusal()).message.split('\n')).toEqual([
        'The new folder does not hold every Case folder.',
        `Copy these from ${current}, then choose the new folder again:`,
        `Late (${late}): not in the new folder`,
        keepBoth,
        `Split (${split}): the new folder has records in manifest.jsonl that the folder in use lacks`,
        'Restore the folders of these, or delete the Cases:',
        `Lost (${lost}): in neither folder`
      ])
    })
  })

  // The folder in use is an older copy, so the new one lacks nothing (#2338).
  describe('a Case that the new folder has later records of', () => {
    const chain = '{"index":0,"entryHash":"a1"}\n'
    const longer = `${chain}{"index":1,"entryHash":"a2"}\n`

    it.each([
      ['a Manifest that goes on', 'manifest.jsonl', chain, longer],
      ['a chain of a member that goes on', 'manifest.m-1.jsonl', chain, longer],
      ['the first entries of a member', 'manifest.m-1.jsonl', '', chain],
      [
        'a later sync state',
        'sync-state.json',
        '{"localVersionHighWater":7}\n',
        '{"localVersionHighWater":18}\n'
      ],
      ['a later member list', 'members.json', '{"members":[]}', '{"members":["m-1"]}'],
      ['later sync pauses', 'sync-pauses.json', '{"m-1":{}}', '{}']
    ])('accepts %s, and changes nothing', async (_name, file, held, later) => {
      const id = storedCase('Harbour')
      writeFileSync(join(current, id, file), held)
      copyAll()
      writeFileSync(join(next, id, file), later)
      writeFileSync(join(next, id, 'later.mhtml'), 'later page')
      const before = snapshot()

      expect(await checkStorageFolder(next)).toBe(false)
      expect(snapshot()).toEqual(before)
    })

    // An uploaded file is no chain, whatever its name says.
    it.each(['notes.jsonl', 'manifest.jsonl'])('refuses a pooled %s that goes on', async (name) => {
      const id = storedCase('Harbour')
      const file = join('staging', name)
      writeFileSync(join(current, id, file), chain)
      copyAll()
      writeFileSync(join(next, id, file), longer)
      expect((await refusal()).message).toContain(`${file} is missing or different`)
    })
  })

  it('walks a linked folder inside a Case like a folder', async () => {
    const id = storedCase('Harbour')
    const elsewhere = join(dir, 'elsewhere')
    mkdirSync(elsewhere)
    writeFileSync(join(elsewhere, 'linked.png'), 'image')
    copyAll()
    symlinkSync(elsewhere, join(current, id, 'linked'))
    cpSync(elsewhere, join(next, id, 'linked'), { recursive: true })
    expect(await checkStorageFolder(next)).toBe(false)

    rmSync(join(next, id, 'linked', 'linked.png'))
    expect((await refusal()).message).toContain(
      `${join('linked', 'linked.png')} is missing or different`
    )
  })

  // A Case whose every file is a link still holds files (#2338).
  describe('a Case that holds only linked files', () => {
    const linkedCase = (): string => {
      const { id } = createCase({ name: 'Linked' })
      captureRow(id)
      const folder = ensureCaseDir(id)
      for (const name of ['cap-1.mhtml', 'cap-2.mhtml']) {
        writeFileSync(join(dir, name), 'page')
        symlinkSync(join(dir, name), join(folder, name))
      }
      return id
    }

    it('refuses a copy that lacks one of them', async () => {
      const id = linkedCase()
      mkdirSync(join(next, id))
      writeFileSync(join(next, id, 'cap-1.mhtml'), 'page')
      expect((await refusal()).message).toContain(
        `Linked (${id}): cap-2.mhtml is missing or different`
      )
    })

    it('accepts a copy that has them, as files or as links', async () => {
      const id = linkedCase()
      copyAll()
      expect(await checkStorageFolder(next)).toBe(false)
      rmSync(join(next, id, 'cap-1.mhtml'))
      writeFileSync(join(next, id, 'cap-1.mhtml'), 'page')
      expect(await checkStorageFolder(next)).toBe(false)
    })

    it('finds them when only the new folder has them', async () => {
      const id = linkedCase()
      copyAll()
      rmSync(join(current, id), { recursive: true })
      expect(await checkStorageFolder(next)).toBe(false)
    })

    it.each([
      ['in use', () => current],
      ['in the new place', () => next]
    ])('refuses when a link %s leads nowhere', async (_name, root) => {
      const id = linkedCase()
      copyAll()
      const other = root() === current ? next : current
      rmSync(join(other, id), { recursive: true })
      for (const name of ['cap-1.mhtml', 'cap-2.mhtml']) rmSync(join(dir, name))
      const { code, message } = await refusal()
      expect(code).toBe('STORAGE_FOLDER_UNREADABLE')
      expect(message).toContain(join(root(), id))
      expect(message).toContain(leadsNowhere)
    })
  })

  // The Case folder is a link to a drive that is not connected.
  it.each([
    ['holds an older copy', true],
    ['has no folder for it', false]
  ])(
    'refuses a Case folder that is a link to nowhere when the new folder %s',
    async (_name, copied) => {
      const id = storedCase('Away')
      if (copied) copyAll()
      rmSync(join(current, id), { recursive: true })
      symlinkSync(join(dir, 'disconnected'), join(current, id))
      const { code, message } = await refusal()
      expect(code).toBe('STORAGE_FOLDER_UNREADABLE')
      expect(message).toBe(`Birdbrain could not read ${join(current, id)}.\n${leadsNowhere}`)
    }
  )

  it('refuses a copy in which a file is a link to nowhere', async () => {
    const id = storedCase('Harbour')
    copyAll()
    rmSync(join(next, id, 'page.mhtml'))
    symlinkSync(join(dir, 'disconnected'), join(next, id, 'page.mhtml'))
    const { code, message } = await refusal()
    expect(code).toBe('STORAGE_FOLDER_UNREADABLE')
    expect(message).toContain(join(next, id, 'page.mhtml'))
  })

  it('finds the one bad file among more than one batch', async () => {
    const id = storedCase('Harbour')
    for (let i = 0; i < 80; i++) writeFileSync(join(current, id, `cap-${i}.png`), 'image')
    copyAll()
    rmSync(join(next, id, 'cap-79.png'))
    expect((await refusal()).message).toContain('cap-79.png is missing or different')
  })

  it('names only the Cases that are not there, archived ones included', async () => {
    const archived = storedCase('Archived')
    updateCase({ id: archived, archived: true })
    copyAll()
    const late = storedCase('Late')
    rmSync(join(next, archived), { recursive: true })

    const { message } = await refusal()
    expect(message).toContain(`Archived (${archived}): not in the new folder`)
    expect(message).toContain(`Late (${late}): not in the new folder`)

    cpSync(join(current, archived), join(next, archived), { recursive: true })
    expect((await refusal()).message).not.toContain('Archived')
  })

  it('lists a Case that stored something and has a folder in neither place', async () => {
    const { id } = createCase({ name: 'Lost' })
    captureRow(id)
    const line = `Lost (${id}): in neither folder`
    expect((await refusal()).message.split('\n')).toContain(line)

    // An empty folder is no copy.
    mkdirSync(join(next, id))
    expect((await refusal()).message.split('\n')).toContain(line)
  })

  // Two empty folders match, which must not read as a complete copy.
  it.each([
    ['empty', []],
    ['with empty folders in it', ['staging', '.pending-delete']]
  ])('refuses a Case that stored something when its folder is %s', async (_, inside) => {
    const id = storedCase('Emptied')
    rmSync(join(current, id), { recursive: true })
    for (const folder of [join(current, id), join(next, id)]) {
      for (const path of ['', ...inside]) mkdirSync(join(folder, path), { recursive: true })
    }
    expect((await refusal()).message.split('\n')).toContain(`Emptied (${id}): in neither folder`)

    writeFileSync(join(next, id, 'page.mhtml'), 'page')
    expect(await checkStorageFolder(next)).toBe(false)
  })

  it('accepts a Case whose folder is only in the new place', async () => {
    const id = storedCase('Harbour')
    copyAll()
    rmSync(join(current, id), { recursive: true })
    expect(await checkStorageFolder(next)).toBe(false)
  })

  it('passes over a Case with nothing stored and one a self-test left', async () => {
    createCase({ name: 'Nothing yet' })
    const { caseId, root } = createPipelineSelfTestSandbox()
    captureRow(caseId, PIPELINE_SELF_TEST_URL)
    rmSync(root, { recursive: true, force: true })
    expect(await checkStorageFolder(next)).toBe(false)
  })

  it('passes with no Cases, for a folder that is not there yet too', async () => {
    expect(await checkStorageFolder(next)).toBe(false)
    expect(await checkStorageFolder(join(dir, 'later'))).toBe(false)
    expect(existsSync(join(dir, 'later'))).toBe(false)
  })

  it('knows the folder in use by its path and through a link', async () => {
    const id = storedCase('Harbour')
    // In neither place, which refuses any other folder.
    rmSync(join(current, id), { recursive: true })
    symlinkSync(current, join(dir, 'link'))
    expect(await checkStorageFolder(`${current}/`)).toBe(true)
    expect(await checkStorageFolder(join(dir, 'link'))).toBe(true)
  })

  it('takes a configured folder that it cannot read for one that did not open', async () => {
    const id = storedCase('Harbour')
    rmSync(join(current, id), { recursive: true })
    const configured = join(dir, 'configured')
    symlinkSync(configured, configured)
    await expect(checkStorageFolder(current, configured)).rejects.toThrow(
      `These can be in ${configured}, which did not open.`
    )
  })

  it('refuses the original folder after a new Capture until it is copied back', async () => {
    const id = storedCase('Harbour')
    copyAll()
    initStorage(next)
    writeFileSync(join(next, id, 'second.mhtml'), 'second page')

    const back = await checkStorageFolder(current).catch((err: unknown) => err)
    expect(back).toMatchObject({ code: 'STORAGE_FOLDER_INCOMPLETE' })
    expect(String(back)).toContain('second.mhtml is missing or different')

    cpSync(join(next, id), join(current, id), { recursive: true })
    expect(await checkStorageFolder(current)).toBe(false)
  })

  describe('a folder it cannot read', () => {
    // A link to itself fails with ELOOP for every user, root included.
    const loopAt = (path: string): void => {
      rmSync(path, { recursive: true, force: true })
      symlinkSync(path, path)
    }

    it.each([
      ['the Case folder in the new place', () => next, ''],
      ['a file in the new place', () => next, 'page.mhtml'],
      ['the Case folder in use', () => current, ''],
      ['a file in use', () => current, 'page.mhtml']
    ])('refuses when it is %s', async (_name, root, file) => {
      const id = storedCase('Harbour')
      copyAll()
      const path = join(root(), id, file)
      loopAt(path)
      const { code, message } = await refusal()
      expect(code).toBe('STORAGE_FOLDER_UNREADABLE')
      expect(message).toContain(`Birdbrain could not read ${path}`)
    })

    it('refuses a file chosen as the folder', async () => {
      rmSync(next, { recursive: true })
      writeFileSync(next, 'a file')
      expect((await refusal()).code).toBe('STORAGE_FOLDER_UNREADABLE')
    })

    it('refuses when the folder in use has gone', async () => {
      storedCase('Harbour')
      copyAll()
      rmSync(current, { recursive: true })
      const { code, message } = await refusal()
      expect(code).toBe('STORAGE_FOLDER_UNREADABLE')
      expect(message).toContain(current)
    })

    // Every Case would otherwise read as one with no folder, and as one to delete.
    it('refuses when the folder in use and the new one have both gone', async () => {
      storedCase('Harbour')
      rmSync(current, { recursive: true })
      rmSync(next, { recursive: true })
      const { code, message } = await refusal()
      expect(code).toBe('STORAGE_FOLDER_UNREADABLE')
      expect(message).toContain(`Birdbrain could not read ${current}`)
    })
  })
})
