import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { open } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { handleExifMessage, type ExifFileRequest } from '@main/services/exifReader/handler'
import { createExifReader, MAX_EXIF_PROCESSES } from '@main/services/exifReader/processClient'
import { fakeExifFork, FakeExifChild } from '../../../helpers/inProcessExifReader'
import { jpegWith, makeExif, PHOTO } from '../../../helpers/makeExif'
import { sha256 } from '../../../helpers/makePdf'

const IMAGE = jpegWith(makeExif(PHOTO))

let dir: string
let request: ExifFileRequest

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'birdbrain-exif-reader-'))
  const absolutePath = join(dir, 'file.jpg')
  writeFileSync(absolutePath, IMAGE)
  request = { absolutePath, contentHash: sha256(IMAGE), maxFileBytes: 1_000_000 }
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

// A client over one child that answers only when the test says so.
function scripted() {
  const child = new FakeExifChild('hang')
  return { child, client: createExifReader({ entryPath: 'x', fork: () => child }) }
}

describe('createExifReader', () => {
  it('sends one message to the entry it was given, returns the reading and stops the process', async () => {
    const { fork, children } = fakeExifFork()
    const entries: string[] = []
    const client = createExifReader({
      entryPath: '/app/out/main/exifReader.js',
      fork: (entryPath) => {
        entries.push(entryPath)
        return fork(entryPath)
      }
    })
    expect(children).toHaveLength(0)
    expect(await client.read(request)).toMatchObject({ status: 'read', make: 'Acme' })
    expect(entries).toEqual(['/app/out/main/exifReader.js'])
    expect(children[0].received).toEqual([request])
    expect(children[0].kills).toBe(1)
  })

  it('says a process that exits or meets a fatal error crashed, and reads the next image', async () => {
    const { fork, children } = fakeExifFork(['exit', 'hang'])
    const client = createExifReader({ entryPath: 'x', fork })
    expect(await client.read(request)).toEqual({ status: 'crashed' })

    const second = client.read(request)
    // An EventEmitter throws an 'error' event nothing listens to, which would crash the app.
    children[1].emit('error', 'FatalError', 'heap', '{}')
    expect(await second).toEqual({ status: 'crashed' })

    expect((await client.read(request)).status).toBe('read')
    expect(children).toHaveLength(3)
  })

  it('stops a process that does not answer in time, says so, and reads the next image', async () => {
    const { fork, children } = fakeExifFork(['hang', 'hang'])
    const client = createExifReader({ entryPath: 'x', fork, timeoutMs: 20 })
    expect(await client.read(request)).toEqual({ status: 'timeout', seconds: 0.02 })
    expect(children[0].kills).toBe(1)

    // Answered here: a real parse can take longer than the 20 ms.
    const second = client.read(request)
    children[1].emit('message', { ok: true, result: { status: 'unreadable' } })
    expect(await second).toEqual({ status: 'unreadable' })
  })

  it('waits 30 seconds for an answer unless told otherwise', async () => {
    vi.useFakeTimers()
    try {
      const { child, client } = scripted()
      const pending = client.read(request)
      vi.advanceTimersByTime(29_999)
      expect(child.kills).toBe(0)
      vi.advanceTimersByTime(1)
      expect(child.kills).toBe(1)
      expect(await pending).toEqual({ status: 'timeout', seconds: 30 })
    } finally {
      vi.useRealTimers()
    }
  })

  it('answers an image while another is still being read, and starts no more than two at once', async () => {
    const { fork, children } = fakeExifFork(['hang', 'hang'])
    const client = createExifReader({ entryPath: 'x', fork })
    const [first, second, third] = [1, 2, 3].map(() => client.read(request))
    expect(MAX_EXIF_PROCESSES).toBe(2)
    expect(children).toHaveLength(2)

    children[1].emit('message', { ok: true, result: { status: 'unreadable' } })
    expect(await second).toEqual({ status: 'unreadable' })
    expect((await third).status).toBe('read')
    expect(children).toHaveLength(3)
    expect(children[0].kills).toBe(0)

    children[0].emit('message', { ok: true, result: { status: 'none' } })
    expect(await first).toEqual({ status: 'none' })
  })

  it('rejects with the name and code of an error the process answers with', async () => {
    const { child, client } = scripted()
    const pending = client.read(request)
    const error = { name: 'TypeError', code: 'EACCES', message: 'denied' }
    child.emit('message', { ok: false, error })
    await expect(pending).rejects.toMatchObject(error)
    expect(child.kills).toBe(1)
  })

  // A reading that lacks a field would show as an image that records none.
  it('rejects an answer that is no reading', async () => {
    const nothing = { status: 'read', make: null, model: null, taken: null, location: null }
    const reading = { ...nothing, partial: false, fields: {}, tiffPage: null }
    const wrong: [string, unknown][] = [
      ['no answer', undefined],
      ['text', 'read'],
      ['no result', { ok: true }],
      ['a result without a status', { ok: true, result: {} }],
      ...['location', 'partial', 'fields', 'tiffPage'].map((field): [string, unknown] => [
        `a reading without its ${field}`,
        { ok: true, result: { ...reading, [field]: undefined } }
      ]),
      ['a failure with no error', { ok: false }]
    ]
    for (const [name, reply] of wrong) {
      const { child, client } = scripted()
      const pending = client.read(request)
      child.emit('message', reply)
      await expect(pending, name).rejects.toMatchObject({ code: 'EXIF_READER_BAD_REPLY' })
      expect(child.kills, name).toBe(1)
    }
  })

  it('rejects when the fork throws, and forks again for the next read', async () => {
    const { fork } = fakeExifFork()
    let attempts = 0
    const client = createExifReader({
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
    await expect(createExifReader({ entryPath: 'x' }).read(request)).rejects.toThrow()
  })

  it('stops every running process on dispose, rejects their reads and those waiting, and forks no more', async () => {
    const { fork, children } = fakeExifFork(['hang', 'hang'])
    const client = createExifReader({ entryPath: 'x', fork })
    const reads = [1, 2, 3].map(() => client.read(request))
    client.dispose()
    for (const read of [...reads, client.read(request)]) {
      await expect(read).rejects.toMatchObject({ code: 'EXIF_READER_STOPPED' })
    }
    expect(children.map(({ kills }) => kills)).toEqual([1, 1])
  })
})

describe('handleExifMessage', () => {
  it('reads a file of the limit, and refuses one a byte over it', async () => {
    const at = (maxFileBytes: number) => handleExifMessage({ ...request, maxFileBytes })
    expect(await at(IMAGE.length)).toMatchObject({ ok: true, result: { status: 'read' } })
    expect(await at(IMAGE.length - 1)).toEqual({
      ok: true,
      result: { status: 'too-large', size: IMAGE.length, limit: IMAGE.length - 1 }
    })
  })

  it('reads nothing from a file that does not have the recorded hash', async () => {
    writeFileSync(request.absolutePath, jpegWith(null))
    expect(await handleExifMessage(request)).toEqual({ ok: true, result: { status: 'changed' } })
  })

  // The recorded bytes are all there, with more after them.
  it('reads nothing from a file that grew after its size was taken', async () => {
    const probe = await open(request.absolutePath, 'r')
    const handles = Object.getPrototypeOf(probe) as typeof probe
    await probe.close()
    const stat = handles.stat
    const grown = vi.spyOn(handles, 'stat').mockImplementation(async function (this: typeof probe) {
      const before = await stat.call(this)
      appendFileSync(request.absolutePath, 'more')
      return before
    } as typeof stat)
    try {
      expect(await handleExifMessage(request)).toEqual({ ok: true, result: { status: 'changed' } })
      expect(grown).toHaveBeenCalledOnce()
    } finally {
      grown.mockRestore()
    }
  })

  it('passes on what the reader says of an image without EXIF data', async () => {
    const bytes = jpegWith(null)
    writeFileSync(request.absolutePath, bytes)
    expect(await handleExifMessage({ ...request, contentHash: sha256(bytes) })).toEqual({
      ok: true,
      result: { status: 'none' }
    })
  })

  it('answers a file it cannot read with the error name and code', async () => {
    expect(await handleExifMessage({ ...request, absolutePath: join(dir, 'gone.jpg') })).toEqual({
      ok: false,
      error: { name: 'Error', code: 'ENOENT', message: expect.any(String) }
    })
  })
})
