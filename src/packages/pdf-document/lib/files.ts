import { createHash } from 'crypto'
import type { PdfFile, PdfFiles, PdfFilesResult } from '../types'
import { inTurn, withPdf, type OpenPdf } from './document'
import { watchLists, type ListWatch } from './lists'

export interface PdfFileLimits {
  maxFiles: number
  /** Pages to look for file comments on. */
  maxPages: number
  /**
   * Bytes of all files unpacked. The library unpacks a file whole or not at all, so the one that
   * goes over this is still given and no other is unpacked after it.
   */
  maxUnpacked: number
  /** After this long no other page or file is started. */
  maxMilliseconds: number
}

const LIMITS: PdfFileLimits = {
  maxFiles: 1_000,
  maxPages: 5_000,
  maxUnpacked: 250_000_000,
  // The process that calls this is stopped after 60 seconds, and its answer is lost.
  maxMilliseconds: 40_000
}

const MAX_NAME = 1_000

/** A file the PDF names. The library gives its content for the id, which one without content lacks. */
interface NamedFile {
  name: string
  page: number | null
  id: string | undefined
}

// The library's annotations are untyped. These are the fields of a file comment's.
interface Annotation {
  subtype?: string
  fileId?: string
  file?: { rawFilename: string }
}

/**
 * Lists the files packed in a PDF and works out the size and SHA-256 of each. Nothing is written
 * and nothing in a file is opened. The library takes over the bytes.
 */
export function readPdfFiles(
  bytes: Uint8Array,
  limits: Partial<PdfFileLimits> = {}
): Promise<PdfFilesResult> {
  const all = { ...LIMITS, ...limits }
  return inTurn(async () => {
    const lists = watchLists()
    try {
      return await withPdf(bytes, (open) => readFiles(open, lists, all), { forFiles: true })
    } finally {
      lists.stop()
    }
  })
}

async function readFiles(
  open: OpenPdf,
  lists: ListWatch,
  limits: PdfFileLimits
): Promise<PdfFiles> {
  const { pdf, damageSince } = open
  const until = Date.now() + limits.maxMilliseconds
  let failed = false
  const named: NamedFile[] = []

  try {
    // One for each decoded key. Of two entries with the same key the library gives the name of the
    // last, and when their keys are encoded differently it unpacks the first. It reports neither.
    for (const [id, { rawFilename }] of (await pdf.getAttachments()) ?? []) {
      named.push({ name: rawFilename, page: null, id })
    }
  } catch {
    failed = true
  }
  let page = 0
  const lastPage = Math.min(pdf.numPages, limits.maxPages)
  while (page < lastPage && named.length <= limits.maxFiles && Date.now() < until) {
    page += 1
    try {
      const shown = await pdf.getPage(page)
      // Any intent, so that a comment marked as hidden is one of them.
      const annotations: Annotation[] = await shown.getAnnotations({ intent: 'any' })
      for (const { subtype, file, fileId } of annotations) {
        if (subtype === 'FileAttachment') {
          named.push({ name: file?.rawFilename ?? '', page, id: fileId })
        }
      }
    } catch {
      failed = true
    }
  }
  if (!failed && !lists.whole(page)) failed = true
  // Read before the unpacking, which tells the damage in each file apart.
  const damaged = damageSince() || failed

  const files: PdfFile[] = []
  let unpacked = 0
  let stopped: PdfFiles['stopped'] = null
  for (const { name, page: on, id } of named.slice(0, limits.maxFiles)) {
    if (unpacked > limits.maxUnpacked) stopped ??= 'size'
    else if (Date.now() >= until) stopped ??= 'time'
    const content = stopped ? { status: 'not-reached' as const } : await unpack(open, id)
    if (content.status === 'read') unpacked += content.size
    files.push({
      name: name.length > MAX_NAME ? `${name.slice(0, MAX_NAME)}…` : name,
      page: on,
      content
    })
  }
  return {
    status: 'read',
    files,
    cut: named.length > limits.maxFiles,
    pagesLeftOut: page < pdf.numPages,
    damaged,
    stopped
  }
}

async function unpack({ pdf, damageSince }: OpenPdf, id?: string): Promise<PdfFile['content']> {
  try {
    const bytes = id === undefined ? null : await pdf.getAttachmentContent(id)
    const damaged = damageSince()
    // The library gives no bytes, and notes damage, for data that does not start as packed data.
    if (!bytes || (damaged && bytes.length === 0)) return { status: 'unreadable' }
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    return { status: 'read', size: bytes.length, sha256, damaged }
  } catch {
    damageSince()
    return { status: 'unreadable' }
  }
}
