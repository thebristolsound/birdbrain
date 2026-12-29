import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash, randomBytes } from 'crypto'
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { ensureCaseDir, initStorage } from '@main/services/storage'
import { closeDatabase, getDb, initDatabase } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { getExhibit, insertExhibit } from '@main/services/db/exhibitRepo'
import { IpcFailure } from '@main/ipcWrap'
import { copyableExhibit, saveExhibitCopy, suggestedCopyName } from '@main/services/exhibitCopy'
import type { Exhibit } from '@shared/types'

// "Save a copy…" on the Data screen (#1194), on real files.

// Longer than one read of a file stream (64 KiB), so the copy and its hash span chunks.
const BYTES = randomBytes(200_000)
const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')

// `blockRemoval` also puts a folder in the temporary file's place, which `rm` does not remove.
const renames = vi.hoisted(() => ({ fail: null as Error | null, blockRemoval: false }))
vi.mock('@main/services/db/dbRestore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@main/services/db/dbRestore')>()
  return {
    ...actual,
    renameWithRetry: async (from: string, to: string) => {
      if (renames.blockRemoval) {
        unlinkSync(from)
        mkdirSync(from)
      }
      if (renames.fail) throw renames.fail
      await actual.renameWithRetry(from, to)
    }
  }
})

describe('a saved copy of a stored evidence file (#1194)', () => {
  let tempDir: string
  let storageRoot: string
  let out: string
  let caseId: string

  function commit(overrides: Partial<Parameters<typeof insertExhibit>[0]> = {}): Exhibit {
    const path = `${caseId}/attachments/ex-1.pdf`
    insertExhibit({
      id: 'ex-1',
      caseId,
      kind: 'document',
      origin: 'manual-upload',
      name: 'report.pdf',
      contentHash: sha256(BYTES),
      path,
      sizeBytes: BYTES.length,
      committedAt: '2026-09-01T10:00:00.000Z',
      manifestSeq: 0,
      exhibitNumber: 1,
      ...overrides
    })
    return getExhibit('ex-1')!
  }

  const storedPath = (): string => join(storageRoot, caseId, 'attachments', 'ex-1.pdf')

  // Every file under a folder, with its bytes' digest and its modified time.
  function onDisk(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) return onDisk(path)
      return [`${path} ${sha256(readFileSync(path))} ${statSync(path).mtimeMs}`]
    })
  }

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-exhibit-copy-'))
    storageRoot = join(tempDir, 'captures')
    out = join(tempDir, 'out')
    mkdirSync(out)
    initStorage(storageRoot)
    await initDatabase(':memory:')
    caseId = createCase({ name: 'Copies' }).id
    ensureCaseDir(caseId)
    mkdirSync(join(storageRoot, caseId, 'attachments'))
    writeFileSync(storedPath(), BYTES)
  })

  afterEach(() => {
    renames.fail = null
    renames.blockRemoval = false
    closeDatabase()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('writes the stored bytes, and changes neither the storage folder nor the database', async () => {
    const exhibit = commit()
    const before = onDisk(storageRoot)
    const { total_changes: changes } = getDb()
      .prepare('SELECT total_changes() AS total_changes')
      .get() as { total_changes: number }

    await saveExhibitCopy(copyableExhibit(caseId, exhibit.id), join(out, 'copy.pdf'))

    expect(readFileSync(join(out, 'copy.pdf')).equals(BYTES)).toBe(true)
    expect(readdirSync(out)).toEqual(['copy.pdf'])
    expect(onDisk(storageRoot)).toEqual(before)
    expect(getDb().prepare('SELECT total_changes() AS total_changes').get()).toEqual({
      total_changes: changes
    })
  })

  it('replaces an existing file, and leaves another name of that file as it was', async () => {
    writeFileSync(join(out, 'copy.pdf'), 'earlier')
    linkSync(join(out, 'copy.pdf'), join(out, 'other-name.pdf'))

    await saveExhibitCopy(commit(), join(out, 'copy.pdf'))

    expect(readFileSync(join(out, 'copy.pdf')).equals(BYTES)).toBe(true)
    expect(readFileSync(join(out, 'other-name.pdf'), 'utf-8')).toBe('earlier')
  })

  it('refuses an unknown id, a row of another Case and a row with no stored file', () => {
    commit()
    const other = createCase({ name: 'Other' }).id
    expect(() => copyableExhibit(caseId, 'nope')).toThrow('not in this Case')
    expect(() => copyableExhibit(other, 'ex-1')).toThrow('not in this Case')

    getDb().prepare("UPDATE exhibits SET path = NULL WHERE id = 'ex-1'").run()
    expect(() => copyableExhibit(caseId, 'ex-1')).toThrow('records no stored file')
  })

  // Each refusal leaves the file already at the destination as it was, and no temporary file.
  async function expectRefusal(exhibit: Exhibit, message: string): Promise<void> {
    writeFileSync(join(out, 'copy.pdf'), 'earlier')
    await expect(saveExhibitCopy(exhibit, join(out, 'copy.pdf'))).rejects.toThrow(message)
    expect(readdirSync(out)).toEqual(['copy.pdf'])
    expect(readFileSync(join(out, 'copy.pdf'), 'utf-8')).toBe('earlier')
  }

  it('refuses a stored file whose bytes changed, and names Verify', async () => {
    const exhibit = commit()
    writeFileSync(storedPath(), Buffer.concat([BYTES, Buffer.from('!')]))
    await expectRefusal(exhibit, 'does not match its recorded SHA-256. Run Verify')
  })

  it('refuses a row with no recorded hash, even over an empty file', async () => {
    writeFileSync(storedPath(), '')
    await expectRefusal(commit({ contentHash: '' }), 'has no recorded SHA-256')
  })

  it('refuses a missing stored file', async () => {
    const exhibit = commit()
    unlinkSync(storedPath())
    await expectRefusal(exhibit, 'its stored file is missing')
  })

  it('reads no file outside the storage root, by `..` or by a symbolic link', async () => {
    writeFileSync(join(tempDir, 'outside.pdf'), BYTES)
    const exhibit = commit({ path: `${caseId}/../../outside.pdf` })
    await expectRefusal(exhibit, 'outside the storage root')

    symlinkSync(join(tempDir, 'outside.pdf'), join(storageRoot, caseId, 'link.pdf'))
    await expectRefusal({ ...exhibit, path: `${caseId}/link.pdf` }, 'outside the storage root')
  })

  it('writes nothing inside the storage root, by its path or through a symbolic link', async () => {
    const exhibit = commit()
    const before = onDisk(storageRoot)
    symlinkSync(join(storageRoot, caseId), join(tempDir, 'linked-folder'), 'junction')
    symlinkSync(storedPath(), join(out, 'linked-file.pdf'))

    for (const destination of [
      storedPath(),
      join(storageRoot, 'new.pdf'),
      join(tempDir, 'linked-folder', 'attachments', 'ex-1.pdf'),
      join(tempDir, 'linked-folder', 'new.pdf'),
      join(out, 'linked-file.pdf')
    ]) {
      await expect(saveExhibitCopy(exhibit, destination), destination).rejects.toThrow(
        "inside Birdbrain's storage folder"
      )
    }
    expect(onDisk(storageRoot)).toEqual(before)
    expect(readdirSync(out)).toEqual(['linked-file.pdf'])
  })

  it('leaves the destination as it was when the last step fails', async () => {
    renames.fail = new Error('the file is in use')
    await expectRefusal(commit(), 'the file is in use')
  })

  it('says why, and names the temporary file, when that cannot be removed either', async () => {
    renames.fail = new Error('the file is in use')
    renames.blockRemoval = true
    writeFileSync(join(out, 'copy.pdf'), 'earlier')

    const err = await saveExhibitCopy(commit(), join(out, 'copy.pdf')).catch((e: unknown) => e)

    const [partial] = readdirSync(out).filter((name) => name !== 'copy.pdf')
    const { message, cause } = err as Error & { cause: Error }
    expect(cause).toBeInstanceOf(Error)
    expect(message).toBe(
      `the file is in use (the temporary file ${join(out, partial)} could not be removed: ` +
        `${cause.message})`
    )
    // The renderer shows a refusal as it is, and starts any other error with "Couldn't save a copy."
    expect(err).not.toBeInstanceOf(IpcFailure)
    expect(readFileSync(join(out, 'copy.pdf'), 'utf-8')).toBe('earlier')
  })

  it.each([
    ['report.pdf', 'ex-1.pdf', 'report.pdf'],
    ['Report.PDF', 'ex-1.pdf', 'Report.pdf'],
    // A Capture is named after its page, so a dot in the name starts no extension.
    ['Release 1.2: notes', 'ex-1.mhtml', 'Release 1.2 notes.mhtml'],
    [`${'long '.repeat(40)}name.pdf`, 'ex-1.pdf', `${'long '.repeat(20).trim()}.pdf`],
    ['README', 'ex-1', 'README'],
    ['', 'ex-1.pdf', 'exhibit.pdf']
  ])('suggests a name that keeps the extension: %j stored as %s', (name, file, suggested) => {
    const exhibit = { name, path: `case-1/attachments/${file}` } as Exhibit
    expect(suggestedCopyName(exhibit)).toBe(suggested)
  })
})
