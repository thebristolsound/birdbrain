import type { Dirent, Stats } from 'fs'
import { readdir, readFile, realpath, stat } from 'fs/promises'
import { extname, join, resolve } from 'path'
import { hasStoredRecord, listAllCases } from '@main/services/db/caseRepo'
import { isPipelineSelfTestResidue } from '@main/services/pipelineSelfTest'
import { getStorageRoot } from '@main/services/storage'

// Whether another folder can take the place of the storage folder in use (#2338). Birdbrain
// never moves Case folders, so a folder that lacks one would leave that Case's Captures missing
// after the restart. This reads both folders and writes to neither.
//
// The promise forms of `fs`, because either folder can be a slow network drive.

export type StorageFolderRefusalCode = 'STORAGE_FOLDER_INCOMPLETE' | 'STORAGE_FOLDER_UNREADABLE'

// The message is for the screen only: it holds Case names and paths.
export class StorageFolderRefusal extends Error {
  constructor(
    message: string,
    public readonly code: StorageFolderRefusalCode
  ) {
    super(message)
    this.name = 'StorageFolderRefusal'
  }
}

// How many files of one folder are compared at once.
const COMPARED_AT_ONCE = 32

// Birdbrain writes these again in place, so one can change and keep its size: the Manifest and
// the other chains, and a Shared Case's sync state, whose version mark must not go back.
const RECORD_EXTENSIONS: ReadonlySet<string> = new Set(['.json', '.jsonl'])

function unreadable(path: string, err: unknown): StorageFolderRefusal {
  const reason = err instanceof Error ? err.message : String(err)
  return new StorageFolderRefusal(
    `Birdbrain could not read ${path}.\n${reason}`,
    'STORAGE_FOLDER_UNREADABLE'
  )
}

function isAbsent(err: unknown): boolean {
  const { code } = err as { code?: unknown }
  return code === 'ENOENT' || code === 'ENOTDIR'
}

async function read<T>(path: string, reading: Promise<T>): Promise<T> {
  try {
    return await reading
  } catch (err) {
    throw unreadable(path, err)
  }
}

// Null only when nothing is there. Any other failure is a refusal, never an absence.
async function statOrNull(path: string): Promise<Stats | null> {
  try {
    return await stat(path)
  } catch (err) {
    if (isAbsent(err)) return null
    throw unreadable(path, err)
  }
}

async function isFolder(path: string): Promise<boolean> {
  return (await statOrNull(path))?.isDirectory() ?? false
}

const entriesOf = (path: string): Promise<Dirent[]> =>
  read(path, readdir(path, { withFileTypes: true }))

async function isSameFile(current: string, next: string): Promise<boolean> {
  const [held, copy] = [await read(current, stat(current)), await statOrNull(next)]
  if (!copy?.isFile() || copy.size !== held.size) return false
  if (!RECORD_EXTENSIONS.has(extname(current).toLowerCase())) return true
  const [heldBytes, copyBytes] = [
    await read(current, readFile(current)),
    await read(next, readFile(next))
  ]
  return heldBytes.equals(copyBytes)
}

// The first file under `current` that `next` lacks or holds differently, as a path inside the
// Case folder. Files only `next` holds are not looked at.
async function firstDifference(current: string, next: string, inside = ''): Promise<string | null> {
  const entries = await entriesOf(join(current, inside))
  for (let start = 0; start < entries.length; start += COMPARED_AT_ONCE) {
    const found = await Promise.all(
      entries.slice(start, start + COMPARED_AT_ONCE).map(async (entry) => {
        const path = join(inside, entry.name)
        if (entry.isDirectory()) return null
        // A link to a folder is walked below, like a folder.
        if (entry.isSymbolicLink() && (await isFolder(join(current, path)))) return null
        return (await isSameFile(join(current, path), join(next, path))) ? null : path
      })
    )
    const different = found.find((path) => path !== null)
    if (different) return different
  }
  for (const entry of entries) {
    const path = join(inside, entry.name)
    if (entry.isFile() || !(await isFolder(join(current, path)))) continue
    const different = await firstDifference(current, next, path)
    if (different) return different
  }
  return null
}

// Why the Case is not wholly in `next`, or null when it is or has nothing stored.
async function problemWith(caseId: string, current: string, next: string): Promise<string | null> {
  const [held, copy] = [join(current, caseId), join(next, caseId)]
  if (await isFolder(held)) {
    if (!(await isFolder(copy))) return 'not in the new folder'
    const different = await firstDifference(held, copy)
    return different && `${different} is missing or different`
  }
  // An interrupted self-test leaves a Case with rows whose files were never stored here.
  if (!hasStoredRecord(caseId) || isPipelineSelfTestResidue(caseId)) return null
  // Nothing in use to compare with, so an empty folder is no sign of a copy.
  if ((await isFolder(copy)) && (await entriesOf(copy)).length > 0) return null
  return 'in neither folder. Restore its folder or delete the Case'
}

// Whether both paths lead to one folder, by a link too. A `next` that is not there yet is
// another folder.
async function isSameFolder(current: string, next: string): Promise<boolean> {
  if (resolve(current) === resolve(next)) return true
  if (!(await statOrNull(next))) return false
  return (await read(current, realpath(current))) === (await read(next, realpath(next)))
}

/**
 * Resolves when `next` can be the storage folder: with true when it is the one in use, with false
 * when it is another that holds every Case folder of the one in use, archived Cases included.
 * Throws a `StorageFolderRefusal` otherwise, naming each Case that is not there. A folder counts
 * as there when it has every file of the current one at the same size, and the record files
 * with the same bytes.
 */
export async function checkStorageFolder(next: string): Promise<boolean> {
  const current = getStorageRoot()
  if (await isSameFolder(current, next)) return true
  if (await statOrNull(next)) await entriesOf(next)

  const cases = listAllCases()
  if (cases.length === 0) return false
  // A drive that went away would otherwise read as Cases that have no folder.
  await entriesOf(current)

  const missing: string[] = []
  for (const { id, name } of cases) {
    const problem = await problemWith(id, current, next)
    if (problem) missing.push(`${name.replace(/\s+/g, ' ').trim()} (${id}): ${problem}`)
  }
  if (missing.length === 0) return false
  throw new StorageFolderRefusal(
    [
      'The new folder does not hold every Case folder.',
      `Copy these from ${current}, then choose the new folder again:`,
      ...missing
    ].join('\n'),
    'STORAGE_FOLDER_INCOMPLETE'
  )
}
