import { randomUUID } from 'crypto'
import { createHash } from 'crypto'
import { createReadStream, createWriteStream, existsSync, mkdirSync, statSync } from 'fs'
import { open, rename, unlink } from 'fs/promises'
import { basename, dirname, extname } from 'path'
import { pipeline } from 'stream/promises'
import { Transform } from 'stream'
import { MAX_MHTML_SIZE } from '@shared/constants'
import type {
  StagingCommitOutcome,
  StagingCommitResult,
  StagingDiscardResult,
  StagingFile,
  StagingToolReportResult
} from '@shared/types'
import { MAX_REPORT_BYTES, type ToolReportRefusal } from '../../packages/tool-report/index'
import { defaultCaptureStore, type CaptureStore } from '@main/services/captureStore'
import { withTransaction } from '@main/services/db/core'
import { getCase } from '@main/services/db/caseRepo'
import { insertExhibit } from '@main/services/db/exhibitRepo'
import { nextExhibitNumber } from '@main/services/exhibitNumbering'
import {
  deleteStagingFile,
  getStagingFile,
  insertStagingFile,
  listStagingFiles
} from '@main/services/db/stagingRepo'
import { withManifestEntry } from '@main/services/manifest'
import { trimmedOperatorName } from '@main/services/operatorName'
import { getInstallationId } from '@main/services/installationId'
import { resolveToolVersion } from '@main/services/toolVersion'
import { logger } from '@main/services/logger'
import { ident } from '@main/services/logSafe'
import { IpcFailure } from '@main/ipcWrap'

// The Staging Pool (ADR-0024, #1148): the one place bytes can sit inside a Case
// directory without being evidence. Upload hashes on arrival and writes no
// Manifest Entry; commit is the only route into the chain and refuses bytes
// that changed since arrival (X13); discard writes nothing (X29). Manual upload
// is the first pooled route, origin `manual-upload`.

export const MANUAL_UPLOAD_ORIGIN = 'manual-upload'

export interface StagingDeps {
  store?: CaptureStore
  // Non-blocking hand-off to the trusted-timestamp worker (X26). Optional so
  // tests that do not care about stamping can omit it.
  enqueueTimestamp?: (exhibitId: string) => void
  // The size ceiling, reused from Captures until a ruling sets one (#1148).
  maxSizeBytes?: number
  // The report-reading path's one source of file bytes, and the handle layer beneath the
  // real one (#2419). Upload and commit keep their own reads.
  readBounded?: BoundedRead
  openReportFile?: (path: string) => Promise<ReportFileHandle>
}

// The parts of a `fs/promises` FileHandle the bounded read uses.
export interface ReportFileHandle {
  stat(): Promise<{ size: number }>
  read(
    buffer: Buffer,
    offset: number,
    length: number,
    position: number
  ): Promise<{ bytesRead: number }>
  close(): Promise<void>
}

export type BoundedReadResult =
  | { status: 'read'; bytes: Buffer }
  | { status: 'over-limit' }
  // Nothing at the path when it was opened.
  | { status: 'missing' }

export type BoundedRead = (path: string, limit: number) => Promise<BoundedReadResult>

// What the pooled read hands back. A file over the limit is already the channel's answer,
// the package's own refusal, so it carries no bytes for anything to parse.
export type PooledReportRead =
  | { status: 'read'; bytes: Buffer }
  | Extract<StagingToolReportResult, { status: 'refused' }>
  | { status: 'report'; report: { ok: false; refusal: ToolReportRefusal } }

// Kind is permanent once anchored, so it is chosen at commit from the detected
// type (X43): `document` for PDF, `image` for raster images, `attachment` for
// everything else. Magic bytes, never the extension — the extension is a
// claim the uploader made and the bytes are what gets anchored.
export function detectExhibitKind(head: Buffer): string {
  if (head.length >= 5 && head.subarray(0, 5).toString('latin1') === '%PDF-') return 'document'
  const startsWith = (...bytes: number[]) =>
    head.length >= bytes.length && bytes.every((b, i) => head[i] === b)
  if (startsWith(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image' // PNG
  if (startsWith(0xff, 0xd8, 0xff)) return 'image' // JPEG
  if (startsWith(0x47, 0x49, 0x46, 0x38)) return 'image' // GIF
  if (startsWith(0x42, 0x4d)) return 'image' // BMP
  if (startsWith(0x49, 0x49, 0x2a, 0x00) || startsWith(0x4d, 0x4d, 0x00, 0x2a)) return 'image' // TIFF
  if (
    head.length >= 12 &&
    head.subarray(0, 4).toString('latin1') === 'RIFF' &&
    head.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    return 'image'
  }
  return 'attachment'
}

async function readHead(path: string, bytes = 16): Promise<Buffer> {
  const handle = await open(path, 'r')
  try {
    const buffer = Buffer.alloc(bytes)
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0)
    return buffer.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
}

// Streams `source` to `destination` in one pass, hashing as it goes, and
// aborts past the size ceiling. An MHTML-sized file is not a buffer worth
// holding, and the hash must be of the bytes that landed. The caller removes
// what a failed copy left at `destination`.
async function copyHashed(
  source: string,
  destination: string,
  maxSizeBytes: number
): Promise<{ hash: string; sizeBytes: number }> {
  const hasher = createHash('sha256')
  let size = 0
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      size += chunk.byteLength
      if (size > maxSizeBytes) {
        callback(new Error(`it is over the ${maxSizeBytes / (1024 * 1024)} MB limit`))
        return
      }
      hasher.update(chunk)
      callback(null, chunk)
    }
  })
  await pipeline(createReadStream(source), counter, createWriteStream(destination))
  return { hash: hasher.digest('hex'), sizeBytes: size }
}

async function hashFile(path: string): Promise<string> {
  const hasher = createHash('sha256')
  await pipeline(
    createReadStream(path),
    new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        hasher.update(chunk)
        callback()
      }
    })
  )
  return hasher.digest('hex')
}

// "A pooled file gets a preview" in docs/specs/2026-11-28-osint-tool-adapter-design.md: one
// handle, its size checked before any byte is read, then every read from that handle into
// one buffer of `limit + 1` bytes. A file that grows or is replaced after the check is read
// no further than that buffer, and a byte past the limit is the refusal.
async function readBoundedFile(
  path: string,
  limit: number,
  openFile: (path: string) => Promise<ReportFileHandle>
): Promise<BoundedReadResult> {
  let handle: ReportFileHandle
  try {
    handle = await openFile(path)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'missing' }
    throw err
  }
  try {
    if ((await handle.stat()).size > limit) return { status: 'over-limit' }
    const buffer = Buffer.allocUnsafe(limit + 1)
    let filled = 0
    while (filled < buffer.length) {
      const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled)
      if (bytesRead === 0) break
      filled += bytesRead
    }
    if (filled > limit) return { status: 'over-limit' }
    return { status: 'read', bytes: buffer.subarray(0, filled) }
  } finally {
    await handle.close()
  }
}

// Whether the Case went away while its files were being copied. The row's one foreign key is its
// Case, so that refusal answers without a lookup. A lookup that fails says nothing.
function caseWasDeleted(caseId: string, err: unknown): boolean {
  if ((err as { code?: unknown } | null)?.code === 'SQLITE_CONSTRAINT_FOREIGNKEY') return true
  try {
    return getCase(caseId) === undefined
  } catch {
    return false
  }
}

// How many of this upload's saved files the pool still lists: one can be committed, discarded or
// deleted with its Case while a later file is copied. Null when the pool cannot be read.
function countStillPooled(caseId: string, staged: StagingFile[]): number | null {
  try {
    const pooled = new Set(listStagingFiles(caseId).map(({ id }) => id))
    return staged.filter(({ id }) => pooled.has(id)).length
  } catch {
    return null
  }
}

// What the Operator reads when an upload stops. The caller gets no list back from a rejected
// upload, so the text counts the files before the failed one that are in the pool now, and
// leaves them out when none is or the count is unknown. Nothing after the failed file was tried.
function uploadStopped(
  caseId: string,
  name: string,
  err: unknown,
  staged: StagingFile[],
  requested: number
): IpcFailure {
  let reason = err instanceof Error ? err.message : String(err)
  if (caseWasDeleted(caseId, err)) reason = 'the Case was deleted'
  let others = ''
  if (staged.length > 0) {
    const pooled = countStillPooled(caseId, staged)
    if (pooled === 1) others = ' 1 file before it is in the Staging Pool.'
    else if (pooled) others = ` ${pooled} files before it are in the Staging Pool.`
  } else if (requested > 1) others = ' No other file was added.'
  return new IpcFailure(`${name} was not added: ${reason}.${others}`, 'STAGING_UPLOAD_FAILED')
}

// Copies each file into `{caseId}/staging/` under its own id (the original
// name is recorded on the row, never derived from the path — X35), hashes it
// on arrival, and inserts the row. Nothing touches the manifest. The insert is
// the last step that can throw, so a failure means no row was saved, and the
// copy is removed: bytes no row lists are the state the pool exists to rule out.
export async function uploadToStaging(
  caseId: string,
  filePaths: string[],
  deps: StagingDeps = {}
): Promise<StagingFile[]> {
  const store = deps.store ?? defaultCaptureStore
  const maxSizeBytes = deps.maxSizeBytes ?? MAX_MHTML_SIZE
  const staged: StagingFile[] = []
  for (const source of filePaths) {
    const id = randomUUID()
    const name = basename(source)
    let copy: string | undefined
    try {
      const { rel, abs } = store.stagingPaths(caseId, id + extname(name))
      copy = abs
      mkdirSync(dirname(abs), { recursive: true })
      const { hash, sizeBytes } = await copyHashed(source, abs, maxSizeBytes)
      const kind = detectExhibitKind(await readHead(abs))
      staged.push(
        insertStagingFile({
          id,
          caseId,
          kind,
          origin: MANUAL_UPLOAD_ORIGIN,
          name,
          contentHash: hash,
          path: rel,
          sizeBytes,
          arrivedAt: new Date().toISOString()
        })
      )
    } catch (err) {
      // The notice carries one general code, so the cause's own code is kept here.
      logger.error('staging', 'staging.upload_failed', { stagingId: ident(id) }, err)
      if (copy) {
        await unlink(copy).catch((unlinkErr: NodeJS.ErrnoException) => {
          if (unlinkErr.code === 'ENOENT') return
          logger.error('staging', 'staging.upload_failed', { stagingId: ident(id) }, unlinkErr)
        })
      }
      throw uploadStopped(caseId, name, err, staged, filePaths.length)
    }
  }
  return staged
}

// Commits pooled files one at a time, each its own `exhibit` entry (X24) and
// its own transaction, so a refusal on one file leaves the others' outcomes
// intact. Per file: re-hash and refuse changed bytes (X13); move into the
// kind's subdirectory; append the entry inside the write-ahead seam and, in
// the same callback, insert the `exhibits` row and delete the pooled row in one
// transaction; then hand the new Exhibit to the timestamp worker (X26). If the
// seam throws, the entry is rolled back and the file is moved back into the
// pool, so the pool and the chain agree again.
export async function commitStagedFiles(
  caseId: string,
  stagingIds: string[],
  deps: StagingDeps = {}
): Promise<StagingCommitResult> {
  const store = deps.store ?? defaultCaptureStore
  const caseDir = store.caseDir(caseId)
  // Read once for the batch: every file is refused, and stays pooled, when no `exhibit` entry
  // can be signed (X47).
  const operatorName = trimmedOperatorName()
  if (!operatorName) {
    return {
      outcomes: stagingIds.map((stagingId) => ({
        stagingId,
        status: 'refused',
        reason: 'operator_name_required'
      }))
    }
  }
  const outcomes: StagingCommitOutcome[] = []
  for (const stagingId of stagingIds) {
    const row = getStagingFile(stagingId)
    if (!row || row.caseId !== caseId) {
      outcomes.push({ stagingId, status: 'refused', reason: 'not_found' })
      continue
    }
    const pooledAbs = store.resolveAbsolute(row.path)
    if (!existsSync(pooledAbs)) {
      outcomes.push({ stagingId, status: 'refused', reason: 'missing' })
      continue
    }
    const hash = await hashFile(pooledAbs)
    if (hash !== row.contentHash) {
      outcomes.push({ stagingId, status: 'refused', reason: 'changed' })
      continue
    }

    const exhibitId = randomUUID()
    const target = store.exhibitPaths(caseId, row.kind, exhibitId + extname(row.path))
    let moved = false
    try {
      const timestamp = new Date().toISOString()
      mkdirSync(dirname(target.abs), { recursive: true })
      await rename(pooledAbs, target.abs)
      moved = true
      // After the last await, so the entry below lands before any other
      // commit or ingest can read the chain for a number.
      const exhibitNumber = nextExhibitNumber(caseId, store)
      await withManifestEntry(
        caseDir,
        {
          type: 'exhibit',
          exhibitId,
          caseId,
          kind: row.kind,
          origin: row.origin,
          name: row.name,
          exhibitNumber,
          path: target.rel,
          contentHash: row.contentHash,
          sizeBytes: statSync(target.abs).size,
          timestamp,
          operatorId: getInstallationId(),
          operatorName,
          toolVersion: resolveToolVersion()
        },
        (appended) =>
          withTransaction(() => {
            insertExhibit({
              id: exhibitId,
              caseId,
              kind: row.kind,
              origin: row.origin,
              name: row.name,
              contentHash: row.contentHash,
              path: target.rel,
              sizeBytes: row.sizeBytes,
              committedAt: timestamp,
              manifestSeq: appended.index,
              exhibitNumber
            })
            deleteStagingFile(stagingId)
          })
      )
      deps.enqueueTimestamp?.(exhibitId)
      outcomes.push({ stagingId, status: 'committed', exhibitId, exhibitNumber })
    } catch (err) {
      logger.error('staging', 'staging.commit_failed', { stagingId: ident(stagingId) }, err)
      if (moved) {
        // The entry (if any) is already truncated by the seam; put the bytes
        // back so the pool row and the file agree again. A failed move back is
        // its own record: the file then sits in the kind directory with no row.
        await rename(target.abs, pooledAbs).catch((moveErr) =>
          logger.error('staging', 'staging.commit_failed', { stagingId: ident(stagingId) }, moveErr)
        )
      }
      outcomes.push({
        stagingId,
        status: 'failed',
        error: err instanceof Error ? err.name : 'UnknownError'
      })
    }
  }
  return { outcomes }
}

// Removes the file and the row and writes nothing to the manifest (X29): the
// pool is outside the chain, so leaving it is not custody.
//
// The row goes only when the bytes are gone. An unlink that fails for any
// reason but "already absent" (EACCES, EPERM, EBUSY with the file open in a
// viewer) keeps the row and leaves the id out of `discarded`: deleting the
// row over bytes still on disk would leave undeclared bytes inside the Case
// directory, which is the state the pool exists to rule out (ADR-0024).
export async function discardStagedFiles(
  caseId: string,
  stagingIds: string[],
  deps: StagingDeps = {}
): Promise<StagingDiscardResult> {
  const store = deps.store ?? defaultCaptureStore
  const discarded: string[] = []
  for (const stagingId of stagingIds) {
    const row = getStagingFile(stagingId)
    if (!row || row.caseId !== caseId) continue
    try {
      await unlink(store.resolveAbsolute(row.path))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.error('staging', 'staging.discard_failed', { stagingId: ident(stagingId) }, err)
        continue
      }
    }
    if (deleteStagingFile(stagingId)) discarded.push(stagingId)
  }
  return { discarded }
}

// Reads a pooled file for the Tool report tab (#2419) and writes nothing. The bytes come
// back only when they still hash to the arrival hash, and they are the buffer that was
// hashed: a second read could return other bytes than the ones checked.
export async function readPooledReport(
  caseId: string,
  stagingId: string,
  deps: StagingDeps = {}
): Promise<PooledReportRead> {
  const store = deps.store ?? defaultCaptureStore
  const openFile = deps.openReportFile ?? ((path: string) => open(path, 'r'))
  const readBounded: BoundedRead =
    deps.readBounded ?? ((path, limit) => readBoundedFile(path, limit, openFile))
  const row = getStagingFile(stagingId)
  if (!row || row.caseId !== caseId) return { status: 'refused', reason: 'not_found' }
  const read = await readBounded(store.resolveAbsolute(row.path), MAX_REPORT_BYTES)
  if (read.status === 'missing') return { status: 'refused', reason: 'missing' }
  if (read.status === 'over-limit') {
    const message = `The file is over the ${MAX_REPORT_BYTES} bytes a tool report may be.`
    return { status: 'report', report: { ok: false, refusal: { kind: 'size-limit', message } } }
  }
  if (createHash('sha256').update(read.bytes).digest('hex') !== row.contentHash) {
    return { status: 'refused', reason: 'changed' }
  }
  return { status: 'read', bytes: read.bytes }
}

export { listStagingFiles }
