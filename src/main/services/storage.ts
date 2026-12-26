import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync, statSync } from 'fs'
import { join } from 'path'

// Owns the storage-root singleton and case-level directory concerns only.
// Everything that knows capture artifact filenames lives in captureStore.ts.

let storageRoot: string

export function initStorage(root: string): void {
  storageRoot = root
  if (!existsSync(root)) {
    mkdirSync(root, { recursive: true })
  }
}

export function getStorageRoot(): string {
  if (!storageRoot) throw new Error('Storage not initialized')
  return storageRoot
}

export function ensureCaseDir(caseId: string): string {
  const dir = join(getStorageRoot(), caseId)
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }
  return dir
}

// A plain name and nothing a path can be built from. An allowlist, because `a\b` is one name
// on Linux and two levels on Windows, so the separators cannot be left to `path`.
const CASE_DIRECTORY_NAME = /^[A-Za-z0-9_-]+$/

// The Case directory for a caller about to delete it. Throws unless the id names a direct
// child of the storage root: an empty id would name the root, and so every Case.
export function deletableCaseDir(caseId: string): string {
  if (!CASE_DIRECTORY_NAME.test(caseId)) {
    throw new Error('Case id does not name a directory in the storage root')
  }
  return join(getStorageRoot(), caseId)
}

// Deletes the Case directory and everything in it. A missing directory is not an error; one
// that is still there afterwards is. A directory that is itself a symbolic link is refused:
// deleting the link would report success with the files still at its target. Links inside the
// directory are deleted as links, and their targets stay.
export function removeCaseDir(caseId: string): void {
  const dir = deletableCaseDir(caseId)
  const found = lstatSync(dir, { throwIfNoEntry: false })
  if (!found) return
  if (found.isSymbolicLink()) throw new Error('Case directory is a symbolic link')
  rmSync(dir, { recursive: true, force: true })
  if (lstatSync(dir, { throwIfNoEntry: false })) throw new Error('Case directory was not deleted')
}

// Every byte the Case directory holds, subdirectories included. The recursion
// is what makes the per-kind Exhibit directories and the Staging Pool count
// (ADR-0023 X4, ADR-0024): a flat scan reported a Case with pooled or
// non-Capture bytes as smaller than it is, and a storage figure that omits
// files the operator can see is worse than none.
export function getCaseStorageSize(caseId: string): number {
  return directorySize(join(getStorageRoot(), caseId))
}

function directorySize(dir: string): number {
  if (!existsSync(dir)) return 0

  let totalSize = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    totalSize += entry.isDirectory() ? directorySize(path) : statSync(path).size
  }
  return totalSize
}
