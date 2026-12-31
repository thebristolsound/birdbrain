import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'crypto'
import {
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync
} from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { RENAME_ATTEMPTS } from '@main/services/db/renameRetry'
import {
  createStoredZip,
  storedZipSize,
  writeStoredZip,
  type ZipEntrySource
} from '@main/services/zip'
import { readStoredZip } from '@main/services/zipRead'
import { seededBytes } from '../../helpers/seededBytes'

// These act as fs does, unless a test makes writeSync take fewer bytes than it was handed, or
// makes the flush or the move fail.
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>()
  return {
    ...actual,
    fsyncSync: vi.fn(actual.fsyncSync),
    renameSync: vi.fn(actual.renameSync),
    writeSync: vi.fn(actual.writeSync)
  }
})

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')

// The known answer's bytes, as they were when the answer was taken. They repeat every 65,536
// bytes, the chunk size below, so the chunked tests use seededBytes instead.
function counterBytes(size: number): Buffer {
  const bytes = Buffer.alloc(size)
  for (let i = 0; i < size; i++) bytes[i] = (i * 31 + (i >>> 8)) & 0xff
  return bytes
}

const KNOWN_ENTRIES = () => [
  { name: 'export-entry.json', data: '{"type":"export"}\n' },
  { name: 'pages\\cap-1.mhtml', data: counterBytes(300_000) },
  { name: 'empty.txt', data: Buffer.alloc(0) },
  { name: 'notes/é.md', data: '# Notes — é\n' }
]

const CHUNK = 64 * 1024

// What an entry named `a` takes beside its bytes, in its two headers, and what the end record takes.
const HEADERS = 30 + 1 + 46 + 1
const END = 22
// The largest value of a 32-bit zip field, which marks a zip64 archive.
const MARKER_32 = 0xffffffff
const TOO_LARGE =
  'This export is larger than 4 GB, the most one export can hold. ' +
  'Select fewer captures and export them instead.'
const TOO_MANY =
  'This export holds more than 65,534 files, the most one export can hold. ' +
  'Select fewer captures and export them instead.'

/** A source of `sizeBytes` bytes on paper, which fails the test's `reads` when it is read. */
function unread(sizeBytes: number, reads: () => void): ZipEntrySource {
  return {
    sizeBytes,
    chunks() {
      reads()
      return []
    }
  }
}

/**
 * `bytes` as a source that hands out one reused buffer per chunk, as a file read from disk
 * does, and calls `onPull` before each chunk after the first with the bytes handed out so far.
 */
function chunkedSource(bytes: Buffer, onPull: (handedOut: number) => void = () => {}) {
  return {
    sizeBytes: bytes.length,
    *chunks() {
      const reused = Buffer.alloc(CHUNK)
      for (let at = 0; at < bytes.length; at += CHUNK) {
        if (at > 0) onPull(at)
        const length = bytes.copy(reused, 0, at, Math.min(at + CHUNK, bytes.length))
        yield reused.subarray(0, length)
      }
    }
  } satisfies ZipEntrySource
}

function fsError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: refused by the test`), { code })
}

describe('stored zip', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bb-zip-'))
    vi.useFakeTimers({ toFake: ['Date'] })
    // Local time, as the DOS timestamps are, so the answer holds in any time zone.
    vi.setSystemTime(new Date(2026, 10, 28, 13, 45, 30))
  })

  afterEach(() => {
    vi.mocked(fsyncSync).mockReset()
    vi.mocked(renameSync).mockReset()
    vi.mocked(writeSync).mockReset()
    vi.useRealTimers()
    rmSync(dir, { recursive: true, force: true })
  })

  // The answer was taken from createStoredZip as it stood before writeStoredZip existed
  // (#932), so it pins the layout both writers now share.
  it('writes the known bytes for a fixed set of entries and clock', () => {
    const zip = createStoredZip(KNOWN_ENTRIES())
    expect({ size: zip.length, sha256: sha256(zip) }).toEqual({
      size: 300467,
      sha256: '704fdad4ef7c0f1fa98b40ddca7450d60f9995d37327a19f0ee05df01d6eb6e2'
    })
  })

  it('uses chunked test bytes that differ from one chunk to the next', () => {
    const large = seededBytes(4 * CHUNK)
    const chunks = [0, 1, 2, 3].map((n) =>
      large.subarray(n * CHUNK, (n + 1) * CHUNK).toString('hex')
    )
    expect(new Set(chunks).size).toBe(4)
  })

  it('writes to disk the bytes it builds in memory, a chunked entry included', () => {
    // Over 50 chunks of one reused buffer, ending on a partial chunk.
    const large = seededBytes(50 * CHUNK + 12_345)
    const entries = [...KNOWN_ENTRIES(), { name: 'pages/large.mhtml', data: large }]
    const out = join(dir, 'out.zip')

    writeStoredZip(out, [
      ...KNOWN_ENTRIES(),
      { name: 'pages/large.mhtml', data: chunkedSource(large) }
    ])

    const written = readFileSync(out)
    expect(written.equals(createStoredZip(entries))).toBe(true)
    expect(readStoredZip(written).get('pages/large.mhtml')?.equals(large)).toBe(true)
  })

  it('builds the same bytes in memory from a chunked entry as from a buffer', () => {
    const large = seededBytes(3 * CHUNK + 7)
    const zip = createStoredZip([{ name: 'a.bin', data: chunkedSource(large) }])

    expect(readStoredZip(zip).get('a.bin')?.equals(large)).toBe(true)
    expect(zip.equals(createStoredZip([{ name: 'a.bin', data: large }]))).toBe(true)
  })

  it('writes each chunk to disk before it asks for the next', () => {
    const large = seededBytes(20 * CHUNK)
    const header = 30 + 'pages/large.mhtml'.length
    const onDisk: number[] = []
    writeStoredZip(join(dir, 'out.zip'), [
      {
        name: 'pages/large.mhtml',
        data: chunkedSource(large, (handedOut) => {
          const [partial] = readdirSync(dir).filter((name) => name.endsWith('.partial'))
          onDisk.push(statSync(join(dir, partial)).size - header - handedOut)
        })
      }
    ])

    // Every byte handed out was on disk when the next chunk was asked for.
    expect(onDisk).toHaveLength(19)
    expect(onDisk.every((behind) => behind === 0)).toBe(true)
  })

  it('leaves nothing at the output path, and no temporary file, when a read fails', () => {
    const out = join(dir, 'out.zip')
    const failing: ZipEntrySource = {
      sizeBytes: 3 * CHUNK,
      *chunks() {
        yield Buffer.alloc(CHUNK)
        throw new Error('EIO: read failed')
      }
    }

    expect(() =>
      writeStoredZip(out, [
        { name: 'a.txt', data: 'a' },
        { name: 'b.bin', data: failing }
      ])
    ).toThrow('EIO: read failed')
    expect(readdirSync(dir)).toEqual([])
  })

  it('reports the read error, and names the temporary file it could not remove', () => {
    const out = join(dir, 'out.zip')
    let partial = ''
    const failing: ZipEntrySource = {
      sizeBytes: 3 * CHUNK,
      *chunks() {
        yield Buffer.alloc(CHUNK)
        // A directory where the temporary file was, which removing a file refuses.
        partial = join(
          dir,
          readdirSync(dir).find((name) => name.endsWith('.partial'))!
        )
        unlinkSync(partial)
        mkdirSync(partial)
        throw new Error('EIO: read failed')
      }
    }
    const errorFrom = (act: () => void): Error | undefined => {
      try {
        act()
      } catch (err) {
        return err as Error
      }
    }

    const reported = errorFrom(() => writeStoredZip(out, [{ name: 'b.bin', data: failing }]))
    const removal = errorFrom(() => rmSync(partial, { force: true }))

    expect(removal?.message).toContain(partial)
    expect(reported?.message).toBe(
      `EIO: read failed (the temporary file ${partial} could not be removed: ${removal?.message})`
    )
    expect(reported?.cause).toMatchObject({ message: removal?.message })
  })

  it('writes every byte when a write takes fewer bytes than it was handed', async () => {
    const { writeSync: write } = await vi.importActual<typeof import('fs')>('fs')
    // At most three bytes a call, so each header, chunk and four-byte CRC takes two or more.
    vi.mocked(writeSync).mockImplementation(((
      fd: number,
      bytes: Buffer,
      offset: number,
      length: number,
      position: number
    ) => write(fd, bytes, offset, Math.min(length, 3), position)) as typeof writeSync)
    const large = seededBytes(CHUNK + 7)
    const out = join(dir, 'out.zip')

    writeStoredZip(out, [
      { name: 'a.txt', data: 'a' },
      { name: 'pages/large.mhtml', data: chunkedSource(large) }
    ])

    expect(vi.mocked(writeSync).mock.results.every(({ value }) => value <= 3)).toBe(true)
    expect(
      readFileSync(out).equals(
        createStoredZip([
          { name: 'a.txt', data: 'a' },
          { name: 'pages/large.mhtml', data: large }
        ])
      )
    ).toBe(true)
  })

  it('leaves a file already at the output path as it was when the write fails', () => {
    const out = join(dir, 'out.zip')
    writeFileSync(out, 'an earlier export')
    const short: ZipEntrySource = { sizeBytes: 10, chunks: () => [Buffer.from('four')] }

    expect(() => writeStoredZip(out, [{ name: 'short.bin', data: short }])).toThrow(
      'zip: short.bin read 4 bytes, 10 expected'
    )
    expect(readdirSync(dir)).toEqual(['out.zip'])
    expect(readFileSync(out, 'utf-8')).toBe('an earlier export')
  })

  it('refuses an entry that reads more bytes than it declared', () => {
    const long: ZipEntrySource = { sizeBytes: 2, chunks: () => [Buffer.from('three')] }
    expect(() => createStoredZip([{ name: 'long.bin', data: long }])).toThrow(
      'zip: long.bin read 5 bytes, 2 expected'
    )
  })

  it.each([
    { name: 'one entry of 4 GiB', sizes: [2 ** 32] },
    {
      name: 'entries that reach the limit only together',
      sizes: [2 ** 31, MARKER_32 - 2 ** 31 - 2 * HEADERS - END]
    }
  ])('refuses $name in a plain sentence before it reads or writes a byte', ({ sizes }) => {
    const out = join(dir, 'out.zip')
    writeFileSync(out, 'an earlier export')
    const reads = vi.fn()

    expect(() =>
      writeStoredZip(
        out,
        sizes.map((size) => ({ name: 'a', data: unread(size, reads) }))
      )
    ).toThrow(new Error(TOO_LARGE))
    expect(reads).not.toHaveBeenCalled()
    expect(writeSync).not.toHaveBeenCalled()
    expect(readdirSync(dir)).toEqual(['out.zip'])
    expect(readFileSync(out, 'utf-8')).toBe('an earlier export')
  })

  it('goes on to write a package one byte under the size limit', () => {
    const size = MARKER_32 - 1 - HEADERS - END
    // The source holds no bytes, so the write starts and then stops at its missing ones.
    expect(() =>
      writeStoredZip(join(dir, 'out.zip'), [{ name: 'a', data: unread(size, () => {}) }])
    ).toThrow(`zip: a read 0 bytes, ${size} expected`)
  })

  it('counts a name in the bytes it is written as', () => {
    // One character and two bytes, so one byte more in each header than `a` takes.
    const size = MARKER_32 - 1 - HEADERS - END
    expect(() =>
      writeStoredZip(join(dir, 'out.zip'), [{ name: 'é', data: unread(size, () => {}) }])
    ).toThrow(new Error(TOO_LARGE))
  })

  // The source alone is three bytes under the limit, and each entry beside it adds just those three.
  it.each([
    { name: 'a Buffer', data: Buffer.from('abc') },
    { name: 'a string, in the bytes it is written as', data: '€' }
  ])('counts the bytes of $name', ({ data }) => {
    const source = unread(MARKER_32 - 3 - 2 * HEADERS - END, () => {})
    const entries = (counted: Buffer | string) => [
      { name: 'a', data: source },
      { name: 'b', data: counted }
    ]
    const out = join(dir, 'out.zip')

    expect(() => writeStoredZip(out, entries(data))).toThrow(new Error(TOO_LARGE))
    expect(() => createStoredZip(entries(data))).toThrow(new Error(TOO_LARGE))
    // One byte less passes the check, and the write then stops at the source's missing bytes.
    const passed = `zip: a read 0 bytes, ${source.sizeBytes} expected`
    expect(() => writeStoredZip(out, entries('ab'))).toThrow(passed)
    expect(() => createStoredZip(entries('ab'))).toThrow(passed)
  })

  it('knows the size of a zip before it is made', () => {
    expect(storedZipSize(KNOWN_ENTRIES())).toBe(createStoredZip(KNOWN_ENTRIES()).length)
    expect(storedZipSize([])).toBe(createStoredZip([]).length)
  })

  it('refuses 65,535 entries and writes 65,534', () => {
    const entries = Array.from({ length: 65_535 }, (_, n) => ({ name: `${n}`, data: '' }))

    expect(() => writeStoredZip(join(dir, 'out.zip'), entries)).toThrow(new Error(TOO_MANY))
    expect(writeSync).not.toHaveBeenCalled()
    expect(readdirSync(dir)).toEqual([])
    expect(readStoredZip(createStoredZip(entries.slice(1))).size).toBe(65_534)
  })

  it('refuses the same exports when it builds the zip in memory', () => {
    const entries = Array.from({ length: 65_535 }, (_, n) => ({ name: `${n}`, data: '' }))

    expect(() => createStoredZip(entries)).toThrow(new Error(TOO_MANY))
    expect(() => createStoredZip([{ name: 'a', data: unread(2 ** 32, () => {}) }])).toThrow(
      new Error(TOO_LARGE)
    )
  })

  it('replaces a file already at the output path when the write succeeds', () => {
    const out = join(dir, 'out.zip')
    writeFileSync(out, 'an earlier export')

    writeStoredZip(out, KNOWN_ENTRIES())

    expect(readFileSync(out).equals(createStoredZip(KNOWN_ENTRIES()))).toBe(true)
    expect(readdirSync(dir)).toEqual(['out.zip'])
  })

  it('flushes the package after its last byte is written and before it is moved', () => {
    writeStoredZip(join(dir, 'out.zip'), KNOWN_ENTRIES())

    const writes = vi.mocked(writeSync).mock
    const flushes = vi.mocked(fsyncSync).mock
    const moves = vi.mocked(renameSync).mock
    expect(flushes.calls).toEqual([[writes.calls[0][0]]])
    expect(flushes.invocationCallOrder[0]).toBeGreaterThan(Math.max(...writes.invocationCallOrder))
    expect(flushes.invocationCallOrder[0]).toBeLessThan(moves.invocationCallOrder[0])
  })

  it('moves nothing and leaves no file when the flush fails', () => {
    vi.mocked(fsyncSync).mockImplementation(() => {
      throw fsError('EIO')
    })

    expect(() => writeStoredZip(join(dir, 'out.zip'), KNOWN_ENTRIES())).toThrow(fsError('EIO'))
    expect(renameSync).not.toHaveBeenCalled()
    expect(readdirSync(dir)).toEqual([])
  })

  it.each(['EPERM', 'EBUSY', 'EACCES'])(
    'writes the package when a move refused with %s is then allowed',
    (code) => {
      const out = join(dir, 'out.zip')
      vi.mocked(renameSync).mockImplementationOnce(() => {
        throw fsError(code)
      })

      expect(() => writeStoredZip(out, KNOWN_ENTRIES())).not.toThrow()
      expect(readFileSync(out).equals(createStoredZip(KNOWN_ENTRIES()))).toBe(true)
      expect(readdirSync(dir)).toEqual(['out.zip'])
    }
  )

  it('gives up after a bounded number of refused moves and leaves no file', () => {
    vi.mocked(renameSync).mockImplementation(() => {
      throw fsError('EBUSY')
    })

    expect(() => writeStoredZip(join(dir, 'out.zip'), KNOWN_ENTRIES())).toThrow(fsError('EBUSY'))
    expect(renameSync).toHaveBeenCalledTimes(RENAME_ATTEMPTS)
    expect(readdirSync(dir)).toEqual([])
  })

  it('waits between attempts, so a file held for a moment is still moved', async () => {
    const { renameSync: rename } = await vi.importActual<typeof import('fs')>('fs')
    const out = join(dir, 'out.zip')
    let heldUntil: number | undefined
    vi.mocked(renameSync).mockImplementation((from, to) => {
      // Fixed, not taken from the retry constants, so a wait cut too short fails here.
      heldUntil ??= performance.now() + 100
      if (performance.now() < heldUntil) throw fsError('EBUSY')
      rename(from, to)
    })

    expect(() => writeStoredZip(out, KNOWN_ENTRIES())).not.toThrow()
    expect(readdirSync(dir)).toEqual(['out.zip'])
  })

  it.each([
    { code: 'EPERM', attempts: RENAME_ATTEMPTS },
    { code: 'ENOSPC', attempts: 1 }
  ])('leaves an earlier export as it was when the move fails with $code', ({ code, attempts }) => {
    const out = join(dir, 'out.zip')
    writeFileSync(out, 'an earlier export')
    vi.mocked(renameSync).mockImplementation(() => {
      throw fsError(code)
    })

    expect(() => writeStoredZip(out, KNOWN_ENTRIES())).toThrow(fsError(code))
    expect(renameSync).toHaveBeenCalledTimes(attempts)
    expect(readdirSync(dir)).toEqual(['out.zip'])
    expect(readFileSync(out, 'utf-8')).toBe('an earlier export')
  })
})
