import { createHash, randomBytes } from 'crypto'
import { createReadStream, createWriteStream } from 'fs'
import { realpath, rm, stat } from 'fs/promises'
import { dirname, extname, join } from 'path'
import { Transform } from 'stream'
import { pipeline } from 'stream/promises'
import { safeFilename } from '@shared/safeFilename'
import type { Exhibit } from '@shared/types'
import { IpcFailure } from '@main/ipcWrap'
import { defaultCaptureStore, type CaptureStore } from '@main/services/captureStore'
import { renameWithRetry } from '@main/services/db/dbRestore'
import { getExhibit } from '@main/services/db/exhibitRepo'
import { storedFile } from '@main/services/exhibits'

// "Save a copy…" on the Data screen (#1194): the way to a stored evidence file's bytes, since
// the original is never revealed in its folder. It reads the original and writes one file
// outside the storage root. It changes no row and writes no Manifest Entry.

// A sentence the Operator can act on. Any other error is the disk's.
const refusal = (message: string): IpcFailure => new IpcFailure(message, 'EXHIBIT_COPY_REFUSED')

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

// The Exhibit an id names in a Case, once it has a stored file to copy.
export function copyableExhibit(caseId: string, exhibitId: string): Exhibit {
  const exhibit = getExhibit(exhibitId)
  if (!exhibit || exhibit.caseId !== caseId) throw refusal('This Exhibit is not in this Case.')
  if (!exhibit.path)
    throw refusal(`${exhibit.name} records no stored file, so there is nothing to copy.`)
  return exhibit
}

// The recorded name with the stored file's extension. The extension is added after the name is
// shortened, which could cut it off, and a Capture's name is its page's title, which has none.
export function suggestedCopyName({ name, path }: Exhibit): string {
  const extension = extname(path ?? '')
  const named = extension !== '' && name.toLowerCase().endsWith(extension.toLowerCase())
  const stem = named ? name.slice(0, -extension.length) : name
  return safeFilename(stem, 'exhibit') + extension
}

// Whether a folder is the storage root or below it. Compared by the folders' identity and not
// by their paths, because one folder has several spellings on a disk that ignores letter case.
async function isInStorageRoot(folder: string, store: CaptureStore): Promise<boolean> {
  const root = await stat(store.resolveAbsolute(''), { bigint: true })
  let current = await realpath(folder)
  for (;;) {
    const { dev, ino } = await stat(current, { bigint: true })
    if (dev === root.dev && ino === root.ino) return true
    const parent = dirname(current)
    if (parent === current) return false
    current = parent
  }
}

// The file a destination already is, with symbolic links followed, or null when there is none.
async function existingFile(destination: string): Promise<string | null> {
  try {
    return await realpath(destination)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

// Writes the Exhibit's stored bytes to `destination`, whole or not at all: under a temporary
// name beside it, hashed on the way, and renamed onto it only when the hash is the recorded
// one. Streamed, since an uploaded file can be 200 MB.
export async function saveExhibitCopy(
  { name, path, contentHash }: Exhibit,
  destination: string,
  store: CaptureStore = defaultCaptureStore
): Promise<void> {
  // An absent hash must not read as a match.
  if (!contentHash) {
    throw refusal(`${name} has no recorded SHA-256 to check a copy against, so none was saved.`)
  }
  const target = await existingFile(destination)
  if (
    (await isInStorageRoot(dirname(destination), store)) ||
    (target !== null && (await isInStorageRoot(dirname(target), store)))
  ) {
    throw refusal("A copy can't be saved inside Birdbrain's storage folder. Pick another folder.")
  }

  let source: string
  try {
    source = await storedFile(path ?? '', store)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    throw refusal(`No copy of ${name} was saved: its stored file is missing.`)
  }

  const partial = join(dirname(destination), `.birdbrain-${randomBytes(6).toString('hex')}.partial`)
  const hasher = createHash('sha256')
  const hashing = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      hasher.update(chunk)
      callback(null, chunk)
    }
  })
  try {
    await pipeline(
      createReadStream(source),
      hashing,
      createWriteStream(partial, { flags: 'wx', flush: true })
    )
    if (hasher.digest('hex') !== contentHash) {
      throw refusal(
        `No copy of ${name} was saved: its stored file does not match its recorded SHA-256. ` +
          'Run Verify on it to see its state.'
      )
    }
    await renameWithRetry(partial, destination)
  } catch (err) {
    try {
      await rm(partial, { force: true })
    } catch (cleanupErr) {
      // The first failure still leads; the message now names the file left behind. Not a refusal,
      // so the notice opens by saying that no copy was saved.
      throw new Error(
        `${messageOf(err)} (the temporary file ${partial} could not be removed: ` +
          `${messageOf(cleanupErr)})`,
        { cause: cleanupErr }
      )
    }
    throw err
  }
}
