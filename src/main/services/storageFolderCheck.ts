import type { Dirent, Stats } from 'fs'
import { lstat, readdir, readFile, realpath, stat } from 'fs/promises'
import { dirname, extname, join, resolve } from 'path'
import { z } from 'zod'
import { hasStoredRecord, listAllCases } from '@main/services/db/caseRepo'
import { isPipelineSelfTestResidue } from '@main/services/pipelineSelfTest'
import {
  MEMBERS_FILENAME,
  SYNC_PAUSES_FILENAME,
  SYNC_STATE_FILENAME
} from '@main/services/sharing/syncState'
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

// The other status files of a Shared Case. Each sync writes them again, so neither holds a record
// that a change of folder could lose.
const SYNC_STATUS_FILES: ReadonlySet<string> = new Set([MEMBERS_FILENAME, SYNC_PAUSES_FILENAME])

// The one field of the sync state that this reads.
const SyncMarkSchema = z.object({ localVersionHighWater: z.number() })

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

// Null only when nothing is there. Any other failure is a refusal, never an absence, and so is a
// link that leads nowhere: the drive that holds what it leads to can be disconnected.
async function statOrNull(path: string): Promise<Stats | null> {
  try {
    return await stat(path)
  } catch (err) {
    if (!isAbsent(err)) throw unreadable(path, err)
  }
  try {
    if (!(await lstat(path)).isSymbolicLink()) return null
  } catch (err) {
    if (isAbsent(err)) return null
    throw unreadable(path, err)
  }
  throw unreadable(
    path,
    'It is a link to something that is not there. Connect the drive that holds it, or restore it.'
  )
}

async function isFolder(path: string): Promise<boolean> {
  return (await statOrNull(path))?.isDirectory() ?? false
}

const entriesOf = (path: string): Promise<Dirent[]> =>
  read(path, readdir(path, { withFileTypes: true }))

// Whether a file is anywhere under `path`. Empty folders say nothing about what a Case stored.
// A link counts as what it leads to.
async function holdsFile(path: string): Promise<boolean> {
  if (!(await isFolder(path))) return false
  for (const entry of await entriesOf(path)) {
    if (entry.isFile()) return true
    const inside = join(path, entry.name)
    const found = await statOrNull(inside)
    if (found && !found.isDirectory()) return true
    if (await holdsFile(inside)) return true
  }
  return false
}

// The Manifest or another member's chain, by its path inside the Case folder. An uploaded file can
// have the same extension, in a folder of its kind.
const isChain = (path: string): boolean =>
  dirname(path) === '.' && extname(path).toLowerCase() === '.jsonl'

// Whether `nextCase` holds what the file at `path` in `currentCase` holds. Birdbrain appends to a
// chain and raises the version mark of the sync state, so either can be further on in `nextCase`,
// as it is when the Operator goes back to a folder that took later Captures.
async function isHeld(currentCase: string, nextCase: string, path: string): Promise<boolean> {
  const [current, next] = [join(currentCase, path), join(nextCase, path)]
  const [held, copy] = [await read(current, stat(current)), await statOrNull(next)]
  if (!copy?.isFile()) return false
  if (SYNC_STATUS_FILES.has(path)) return true
  if (path === SYNC_STATE_FILENAME) {
    return (await syncMark(nextCase)) >= (await syncMark(currentCase))
  }
  if (isChain(path) ? copy.size < held.size : copy.size !== held.size) return false
  if (!RECORD_EXTENSIONS.has(extname(path).toLowerCase())) return true
  const [heldBytes, copyBytes] = [
    await read(current, readFile(current)),
    await read(next, readFile(next))
  ]
  return copyBytes.subarray(0, heldBytes.length).equals(heldBytes)
}

// The first file under `current` that `next` does not hold, as a path inside the Case folder.
// Files only `next` holds are not looked at.
async function firstDifference(current: string, next: string, inside = ''): Promise<string | null> {
  const entries = await entriesOf(join(current, inside))
  for (let start = 0; start < entries.length; start += COMPARED_AT_ONCE) {
    const found = await Promise.all(
      entries.slice(start, start + COMPARED_AT_ONCE).map(async (entry) => {
        const path = join(inside, entry.name)
        if (entry.isDirectory()) return null
        // A link to a folder is walked below, like a folder.
        if (entry.isSymbolicLink() && (await isFolder(join(current, path)))) return null
        return (await isHeld(current, next, path)) ? null : path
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

// The chain of the Case folder that has lines in `next` which `current` lacks, or null when there
// is none. Birdbrain appends to the Manifest and to the other members' chains, so an older copy
// is the start of the file in use. A chain that is not holds lines that a copy would write over,
// as after the Case was used in both folders.
async function chainOnlyInNext(current: string, next: string): Promise<string | null> {
  for (const { name } of await entriesOf(next)) {
    if (!isChain(name)) continue
    const [inUse, inNext] = [join(current, name), join(next, name)]
    const copy = await read(inNext, readFile(inNext))
    if (copy.length === 0) continue
    const held = (await statOrNull(inUse)) ? await read(inUse, readFile(inUse)) : Buffer.alloc(0)
    if (!held.subarray(0, copy.length).equals(copy)) return name
  }
  return null
}

// The mark in a Shared Case's sync state, which must not go back. 0 when there is no file.
async function syncMark(caseDir: string): Promise<number> {
  const path = join(caseDir, SYNC_STATE_FILENAME)
  if (!(await statOrNull(path))) return 0
  const text = await read(path, readFile(path, 'utf-8'))
  try {
    return SyncMarkSchema.parse(JSON.parse(text)).localVersionHighWater
  } catch (err) {
    throw unreadable(path, err)
  }
}

// For a Case that `next` does not wholly hold: the file through which it is ahead of `current` all
// the same, so that a copy would lose records.
async function recordAhead(current: string, next: string): Promise<string | null> {
  const chain = await chainOnlyInNext(current, next)
  if (chain) return chain
  return (await syncMark(next)) > (await syncMark(current)) ? SYNC_STATE_FILENAME : null
}

// What the Operator has to do about a Case: copy its folder, keep both folders as they are, or
// find a folder that is in neither place.
interface Problem {
  remedy: 'copy' | 'keep' | 'find'
  text: string
}

// Why the Case is not wholly in `next`, or null when it is or has nothing stored.
// With `next` the folder in use itself, only a Case that has no files there is a problem.
async function problemWith(
  caseId: string,
  current: string,
  next: string,
  isInUse: boolean
): Promise<Problem | null> {
  const [held, copy] = [join(current, caseId), join(next, caseId)]
  if (!isInUse && (await holdsFile(held))) {
    if (!(await isFolder(copy))) return { remedy: 'copy', text: 'not in the new folder' }
    const different = await firstDifference(held, copy)
    if (!different) return null
    const ahead = await recordAhead(held, copy)
    return ahead
      ? {
          remedy: 'keep',
          text: `the new folder has records in ${ahead} that the folder in use lacks`
        }
      : { remedy: 'copy', text: `${different} is missing or different` }
  }
  // An interrupted self-test leaves a Case with rows whose files were never stored here.
  if (!hasStoredRecord(caseId) || isPipelineSelfTestResidue(caseId)) return null
  // Nothing in use to compare with, so a folder without a file is no sign of a copy.
  if (await holdsFile(copy)) return null
  return { remedy: 'find', text: isInUse ? 'not in the new folder' : 'in neither folder' }
}

// Whether both paths lead to one folder, by a link too. A `next` that is not there yet is
// another folder.
async function isSameFolder(current: string, next: string): Promise<boolean> {
  if (resolve(current) === resolve(next)) return true
  if (!(await statOrNull(next))) return false
  return (await read(current, realpath(current))) === (await read(next, realpath(next)))
}

// Whether the start fell back to another folder, because `configured` did not open. A folder that
// cannot be read is not the one in use.
async function isNotOpen(current: string, configured: string): Promise<boolean> {
  return !(await isSameFolder(current, configured).catch(() => false))
}

/**
 * Resolves when `next` can be the storage folder: with true when it is the one in use, with false
 * when it is another that holds every Case folder of the one in use, archived Cases included.
 * Throws a `StorageFolderRefusal` otherwise, naming each Case that is not there. A folder counts
 * as there when it has every file of the current one, see `isHeld`, and the record files start
 * with the same bytes.
 *
 * `configured` is the folder that Settings names. When the start could not open it and fell back
 * to another, its Cases are not in the folder in use, so that one is checked for them too.
 */
export async function checkStorageFolder(
  next: string,
  configured = getStorageRoot()
): Promise<boolean> {
  const current = getStorageRoot()
  const isInUse = await isSameFolder(current, next)
  const fellBack = await isNotOpen(current, configured)
  if (isInUse && !fellBack) return true
  if (await statOrNull(next)) await entriesOf(next)

  const cases = listAllCases()
  if (cases.length === 0) return isInUse
  // A drive that went away would otherwise read as Cases that have no folder.
  await entriesOf(current)

  const missing: Record<Problem['remedy'], string[]> = { copy: [], keep: [], find: [] }
  for (const { id, name } of cases) {
    const problem = await problemWith(id, current, next, isInUse)
    if (!problem) continue
    missing[problem.remedy].push(`${name.replace(/\s+/g, ' ').trim()} (${id}): ${problem.text}`)
  }
  const list = (remedy: Problem['remedy'], instruction: string): string[] =>
    missing[remedy].length > 0 ? [instruction, ...missing[remedy]] : []
  const lines = [
    ...list('copy', `Copy these from ${current}, then choose the new folder again:`),
    ...list('keep', 'Do not copy these, because a copy would destroy records. Keep both folders:'),
    ...list(
      'find',
      fellBack
        ? `These can be in ${configured}, which did not open. Connect its drive and restart Birdbrain. If it is lost, restore the folders of these, or delete the Cases:`
        : 'Restore the folders of these, or delete the Cases:'
    )
  ]
  if (lines.length === 0) return isInUse
  throw new StorageFolderRefusal(
    ['The new folder does not hold every Case folder.', ...lines].join('\n'),
    'STORAGE_FOLDER_INCOMPLETE'
  )
}
