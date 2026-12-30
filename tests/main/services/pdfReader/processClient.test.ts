import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { handlePdfMessage, type PdfPartRequest } from '@main/services/pdfReader/handler'
import { createPdfReader, MAX_PDF_PROCESSES } from '@main/services/pdfReader/processClient'
import { fakePdfFork, FakePdfChild } from '../../../helpers/inProcessPdfReader'
import {
  attachmentList,
  FIRST_CONTENT,
  makePdf,
  pdfStream,
  savedAgain,
  sha256,
  textPage
} from '../../../helpers/makePdf'

const PDF = makePdf({ pages: [textPage('First'), textPage('Second')] })

let dir: string
let request: PdfPartRequest

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'birdbrain-pdf-reader-'))
  const absolutePath = join(dir, 'file.pdf')
  writeFileSync(absolutePath, PDF)
  request = { absolutePath, contentHash: sha256(PDF), maxFileBytes: 1_000_000, part: 'text' }
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

// A client over one child that answers only when the test says so.
function scripted() {
  const child = new FakePdfChild('hang')
  return { child, client: createPdfReader({ entryPath: 'x', fork: () => child }) }
}

describe('createPdfReader', () => {
  it('sends one message to the entry it was given, returns the reading and stops the process', async () => {
    const { fork, children } = fakePdfFork()
    const entries: string[] = []
    const client = createPdfReader({
      entryPath: '/app/out/main/pdfReader.js',
      fork: (entryPath) => {
        entries.push(entryPath)
        return fork(entryPath)
      }
    })
    expect(children).toHaveLength(0)
    expect(await client.read(request)).toMatchObject({ status: 'read', pages: ['First', 'Second'] })
    expect(entries).toEqual(['/app/out/main/pdfReader.js'])
    expect(children[0].received).toEqual([request])
    expect(children[0].kills).toBe(1)
  })

  it('says a process that exits or meets a fatal error crashed, and reads the next PDF', async () => {
    const { fork, children } = fakePdfFork(['exit', 'hang'])
    const client = createPdfReader({ entryPath: 'x', fork })
    expect(await client.read(request)).toEqual({ status: 'crashed' })

    const second = client.read(request)
    // An EventEmitter throws an 'error' event nothing listens to, which would crash the app.
    children[1].emit('error', 'FatalError', 'heap', '{}')
    expect(await second).toEqual({ status: 'crashed' })

    expect((await client.read(request)).status).toBe('read')
    expect(children).toHaveLength(3)
  })

  it('stops a process that does not answer in time, says so, and reads the next PDF', async () => {
    const { fork, children } = fakePdfFork(['hang', 'hang'])
    const client = createPdfReader({ entryPath: 'x', fork, timeoutMs: 20 })
    expect(await client.read(request)).toEqual({ status: 'timeout', seconds: 0.02 })
    expect(children[0].kills).toBe(1)

    // Answered here: a real parse can take longer than the 20 ms.
    const second = client.read(request)
    children[1].emit('message', { ok: true, result: { status: 'damaged' } })
    expect(await second).toEqual({ status: 'damaged' })
  })

  it('waits 60 seconds for an answer unless told otherwise', async () => {
    vi.useFakeTimers()
    try {
      const { child, client } = scripted()
      const pending = client.read(request)
      vi.advanceTimersByTime(59_999)
      expect(child.kills).toBe(0)
      vi.advanceTimersByTime(1)
      expect(child.kills).toBe(1)
      expect(await pending).toEqual({ status: 'timeout', seconds: 60 })
    } finally {
      vi.useRealTimers()
    }
  })

  it('answers a PDF while another is still being read, and starts no more than two at once', async () => {
    const { fork, children } = fakePdfFork(['hang', 'hang'])
    const client = createPdfReader({ entryPath: 'x', fork })
    const [first, second, third] = [1, 2, 3].map(() => client.read(request))
    expect(MAX_PDF_PROCESSES).toBe(2)
    expect(children).toHaveLength(2)

    children[1].emit('message', { ok: true, result: { status: 'damaged' } })
    expect(await second).toEqual({ status: 'damaged' })
    expect((await third).status).toBe('read')
    expect(children).toHaveLength(3)
    expect(children[0].kills).toBe(0)

    children[0].emit('message', { ok: true, result: { status: 'password' } })
    expect(await first).toEqual({ status: 'password' })
  })

  it('rejects with the name and code of an error the process answers with', async () => {
    const { child, client } = scripted()
    const pending = client.read(request)
    const error = { name: 'TypeError', code: 'EACCES', message: 'denied' }
    child.emit('message', { ok: false, error })
    await expect(pending).rejects.toMatchObject(error)
    expect(child.kills).toBe(1)
  })

  // A reading with no pages would show as a PDF without text.
  it('rejects an answer that is no reading', async () => {
    const reading = { status: 'read', pageCount: 2 }
    const wrong: [string, unknown][] = [
      ['no answer', undefined],
      ['text', 'read'],
      ['no result', { ok: true }],
      ['a result without a status', { ok: true, result: {} }],
      ['no pages', { ok: true, result: reading }],
      ['an empty list of pages', { ok: true, result: { ...reading, pages: [] } }],
      ['more pages than it counted', { ok: true, result: { ...reading, pages: ['', '', ''] } }],
      ['a failure with no error', { ok: false }]
    ]
    for (const [name, reply] of wrong) {
      const { child, client } = scripted()
      const pending = client.read(request)
      child.emit('message', reply)
      await expect(pending, name).rejects.toMatchObject({ code: 'PDF_READER_BAD_REPLY' })
      expect(child.kills, name).toBe(1)
    }
  })

  // A PDF without versions or files is what such an answer would show as.
  it('rejects an answer that is no list of versions or files', async () => {
    const read = { status: 'read' }
    const wrong = {
      readVersions: [read, { ...read, found: 0, versions: [{}] }, { ...read, versions: [] }],
      readFiles: [read, { ...read, files: 2 }, {}]
    }
    for (const method of ['readVersions', 'readFiles'] as const) {
      for (const result of wrong[method]) {
        const { child, client } = scripted()
        const pending = client[method](request)
        child.emit('message', { ok: true, result })
        await expect(pending).rejects.toMatchObject({ code: 'PDF_READER_BAD_REPLY' })
      }
    }
  })

  it('reads the versions and the files in a process each, with the same limits (#1191)', async () => {
    const first = makePdf({
      pages: [textPage('Before')],
      catalog: attachmentList(['note.txt', 6]),
      objects: [pdfStream('a note')]
    })
    const saved = savedAgain(first, { [FIRST_CONTENT]: pdfStream(textPage('After')) })
    writeFileSync(request.absolutePath, saved)
    const asked = { ...request, contentHash: sha256(saved) }

    const { fork, children } = fakePdfFork()
    const client = createPdfReader({ entryPath: 'x', fork })
    expect(await client.readVersions(asked)).toMatchObject({
      found: 1,
      versions: [{ number: 1, size: first.length, text: { pages: ['Before'] } }]
    })
    expect(await client.readFiles(asked)).toMatchObject({
      files: [{ name: 'note.txt', content: { size: 6, sha256: sha256(Buffer.from('a note')) } }]
    })
    expect(children.map(({ received }) => received.map(({ part }) => part))).toEqual([
      ['versions'],
      ['files']
    ])
    expect(children.map(({ kills }) => kills)).toEqual([1, 1])

    // The hash and the size are checked before either is looked for.
    expect(await client.readVersions(request)).toEqual({ status: 'changed' })
    expect(await client.readFiles({ ...asked, maxFileBytes: 9 })).toMatchObject({
      status: 'too-large'
    })
  })

  it('says a read of the versions or the files crashed or ran out of time', async () => {
    const { fork } = fakePdfFork(['exit', 'hang'])
    const client = createPdfReader({ entryPath: 'x', fork, timeoutMs: 20 })
    expect(await client.readFiles(request)).toEqual({ status: 'crashed' })
    expect(await client.readVersions(request)).toEqual({ status: 'timeout', seconds: 0.02 })
  })

  it('rejects when the fork throws, and forks again for the next read', async () => {
    const { fork } = fakePdfFork()
    let attempts = 0
    const client = createPdfReader({
      entryPath: 'x',
      fork: (entryPath) => {
        attempts += 1
        if (attempts === 1) throw new TypeError('fork failed')
        return fork(entryPath)
      }
    })
    await expect(client.read(request)).rejects.toThrow('fork failed')
    expect((await client.read(request)).status).toBe('read')
  })

  it('stops a process that cannot be sent the request, and rejects', async () => {
    const { child, client } = scripted()
    child.postMessage = () => {
      throw new Error('channel closed')
    }
    await expect(client.read(request)).rejects.toThrow('channel closed')
    expect(child.kills).toBe(1)
  })

  it("rejects where Electron's utilityProcess is absent, as in this runner", async () => {
    await expect(createPdfReader({ entryPath: 'x' }).read(request)).rejects.toThrow()
  })

  it('stops every running process on dispose, rejects their reads and those waiting, and forks no more', async () => {
    const { fork, children } = fakePdfFork(['hang', 'hang'])
    const client = createPdfReader({ entryPath: 'x', fork })
    const reads = [1, 2, 3].map(() => client.read(request))
    client.dispose()
    for (const read of [...reads, client.read(request)]) {
      await expect(read).rejects.toMatchObject({ code: 'PDF_READER_STOPPED' })
    }
    expect(children.map(({ kills }) => kills)).toEqual([1, 1])
  })
})

describe('handlePdfMessage', () => {
  it('reads a file of the limit, and refuses one a byte over it', async () => {
    const at = (maxFileBytes: number) => handlePdfMessage({ ...request, maxFileBytes })
    expect(await at(PDF.length)).toMatchObject({ ok: true, result: { status: 'read' } })
    expect(await at(PDF.length - 1)).toEqual({
      ok: true,
      result: { status: 'too-large', size: PDF.length, limit: PDF.length - 1 }
    })
  })

  it('reads nothing from a file that does not have the recorded hash', async () => {
    writeFileSync(request.absolutePath, makePdf({ pages: [textPage('Changed')] }))
    expect(await handlePdfMessage(request)).toEqual({ ok: true, result: { status: 'changed' } })
  })

  it('passes on what the reader says of a file it cannot open', async () => {
    const bytes = Buffer.from('%PDF-1.7\nnothing more')
    writeFileSync(request.absolutePath, bytes)
    expect(await handlePdfMessage({ ...request, contentHash: sha256(bytes) })).toEqual({
      ok: true,
      result: { status: 'damaged' }
    })
  })

  it('answers a file it cannot read with the error name and code', async () => {
    expect(await handlePdfMessage({ ...request, absolutePath: join(dir, 'gone.pdf') })).toEqual({
      ok: false,
      error: { name: 'Error', code: 'ENOENT', message: expect.any(String) }
    })
  })
})
