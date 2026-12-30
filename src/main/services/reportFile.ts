import { open } from 'fs/promises'
import { MAX_REPORT_BYTES, type ToolReportRefusal } from '../../packages/tool-report/index'

// The one route from a stored tool report to its bytes, for a pooled file (`staging.ts`, #2419)
// and a committed one (`toolReportReading.ts`, #2299). Each opens the file once, checks the
// opened handle's size before any byte is read, and reads at most one byte past the size allowed.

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

export type OpenReportFile = (path: string) => Promise<ReportFileHandle>

export type BoundedReadResult =
  | { status: 'read'; bytes: Buffer }
  | { status: 'over-limit' }
  // Nothing at the path when it was opened.
  | { status: 'missing' }

export type BoundedRead = (path: string, limit: number) => Promise<BoundedReadResult>

// `resized`: the opened file's size is not the one asked for, and no byte was read.
export type ExactReadResult = BoundedReadResult | { status: 'resized' }

export type ExactRead = (path: string, size: number) => Promise<ExactReadResult>

export const openReportFile: OpenReportFile = (path) => open(path, 'r')

// The package's own refusal, for a file its reader is never handed.
export function overSizeLimit(): { ok: false; refusal: ToolReportRefusal } {
  const message = `The file is over the ${MAX_REPORT_BYTES} bytes a tool report may be.`
  return { ok: false, refusal: { kind: 'size-limit', message } }
}

async function withOpenFile<T>(
  path: string,
  openFile: OpenReportFile,
  use: (handle: ReportFileHandle) => Promise<T>
): Promise<T | { status: 'missing' }> {
  let handle: ReportFileHandle
  try {
    handle = await openFile(path)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'missing' }
    throw err
  }
  try {
    return await use(handle)
  } finally {
    await handle.close()
  }
}

// Every read from one handle into one buffer of `limit + 1` bytes, so a file that grows after
// its size check is read no further than that buffer.
async function readUpTo(handle: ReportFileHandle, limit: number): Promise<BoundedReadResult> {
  const buffer = Buffer.allocUnsafe(limit + 1)
  let filled = 0
  while (filled < buffer.length) {
    const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled)
    if (bytesRead === 0) break
    filled += bytesRead
  }
  if (filled > limit) return { status: 'over-limit' }
  return { status: 'read', bytes: buffer.subarray(0, filled) }
}

// "A pooled file gets a preview" in docs/specs/2026-11-28-osint-tool-adapter-design.md: one
// handle, its size checked before any byte is read. A file that is replaced after the check is
// read from the handle already open, and a byte past the limit is the refusal.
export function readBoundedFile(
  path: string,
  limit: number,
  openFile: OpenReportFile
): Promise<BoundedReadResult> {
  return withOpenFile(path, openFile, async (handle) =>
    (await handle.stat()).size > limit ? { status: 'over-limit' } : readUpTo(handle, limit)
  )
}

// The same read for a file whose size is known from its signed entry: any other size answers
// without a byte read.
export function readExactFile(
  path: string,
  size: number,
  openFile: OpenReportFile
): Promise<ExactReadResult> {
  return withOpenFile(path, openFile, async (handle) =>
    (await handle.stat()).size === size ? readUpTo(handle, size) : { status: 'resized' }
  )
}
