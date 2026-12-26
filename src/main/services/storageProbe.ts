import { randomUUID } from 'crypto'
import { open, unlink } from 'fs/promises'
import { join, resolve } from 'path'
import type { StorageProbeError, StorageProbeReport, StorageProbeResult } from '@shared/types'
import { getStorageRoot } from '@main/services/storage'

// Whether the storage root takes a write (#1184). The pipeline self-test ingests
// into a temporary folder, so nothing else in the app tests this one.
//
// Nothing here is logged: an error message can hold the absolute storage path, and
// the bug-report bundle carries the log files. The caller gets the text, for the screen.

interface ProbeFiles {
  open: typeof open
  unlink: (path: string) => Promise<void>
}

function describeError(err: unknown): StorageProbeError {
  if (err instanceof Error) return { name: err.name, message: err.message || err.name }
  return { name: 'UnknownError', message: String(err) }
}

async function writeAndReadBack(path: string, files: ProbeFiles): Promise<void> {
  const written = Buffer.from(`Birdbrain storage write test ${randomUUID()}\n`)
  // 'wx+' fails on an existing name, so the file removed afterwards is always the probe's own.
  const handle = await files.open(path, 'wx+')

  let failure: StorageProbeError | null = null
  try {
    try {
      await handle.writeFile(written)
      await handle.sync()
      const readBack = Buffer.alloc(written.length)
      const { bytesRead } = await handle.read(readBack, 0, readBack.length, 0)
      if (bytesRead !== written.length || !readBack.equals(written)) {
        throw new Error('The test file did not read back as it was written.')
      }
    } finally {
      await handle.close()
    }
  } catch (err) {
    failure = describeError(err)
  }

  try {
    await files.unlink(path)
  } catch (err) {
    const removal = describeError(err)
    const message = `The test file could not be removed: ${removal.message}`
    failure = failure
      ? { name: failure.name, message: `${failure.message.replace(/\.$/, '')}. ${message}` }
      : { name: removal.name, message }
  }
  if (failure) throw Object.assign(new Error(failure.message), { name: failure.name })
}

// Writes, fsyncs, reads back and removes one small file directly under `root`. It never
// creates a directory, so a missing root is reported rather than repaired. The file calls are
// asynchronous because a slow or network volume would otherwise freeze the main process.
export async function probeStorageRoot(
  root: string,
  files: ProbeFiles = { open, unlink }
): Promise<StorageProbeResult> {
  if (!root) {
    return {
      writable: false,
      error: { name: 'StorageNotInitialized', message: 'Storage is not initialized.' }
    }
  }
  try {
    await writeAndReadBack(join(root, `.birdbrain-write-test-${randomUUID()}.tmp`), files)
    return { writable: true }
  } catch (err) {
    return { writable: false, error: describeError(err) }
  }
}

function liveStorageRoot(): string {
  try {
    return getStorageRoot()
  } catch {
    return ''
  }
}

// Probes the folder in use, and names the configured one when it is a different folder. An
// empty configured path stands for the default folder, so it is never a mismatch.
export async function probeLiveStorageRoot(configuredRoot: string): Promise<StorageProbeReport> {
  const storageRoot = liveStorageRoot()
  const differs =
    storageRoot !== '' && configuredRoot !== '' && resolve(configuredRoot) !== resolve(storageRoot)
  return {
    storageRoot,
    unusedConfiguredRoot: differs ? configuredRoot : null,
    ...(await probeStorageRoot(storageRoot))
  }
}
