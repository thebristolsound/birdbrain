import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  existsSync,
  writeFileSync,
  mkdirSync,
  createWriteStream,
  readdirSync,
  renameSync
} from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { createHash } from 'crypto'
import { Readable, Writable } from 'stream'
import {
  createCaptureStore,
  parseArtifactFilename,
  splitArtifactFilename,
  StagedRestoreError
} from '@main/services/captureStore'
import type { CaptureStore } from '@main/services/captureStore'

// Wrap createWriteStream and renameSync so a single test can substitute a
// failing stream or rename; everything else in 'fs' stays real.
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>()
  return {
    ...actual,
    createWriteStream: vi.fn(actual.createWriteStream),
    renameSync: vi.fn(actual.renameSync)
  }
})

// The store is created with an injected root getter — no initStorage — proving
// the storage-root seam is injectable (#142 AC#6).
describe('captureStore', () => {
  let tempDir: string
  let store: CaptureStore

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-store-'))
    store = createCaptureStore({ getRoot: () => tempDir })
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  describe('path resolution', () => {
    it('returns rel/abs pairs matching the on-disk layout for every artifact type', () => {
      for (const type of ['mhtml', 'html', 'png', 'txt'] as const) {
        const paths = store.artifactPaths('case-1', 'cap-1', type)
        expect(paths.rel).toBe(join('case-1', `cap-1.${type}`))
        expect(paths.abs).toBe(join(tempDir, 'case-1', `cap-1.${type}`))
      }
    })

    it('returns thumbnail paths with the _thumb.jpg suffix', () => {
      const paths = store.thumbnailPaths('case-1', 'cap-1')
      expect(paths.rel).toBe(join('case-1', 'cap-1_thumb.jpg'))
      expect(paths.abs).toBe(join(tempDir, 'case-1', 'cap-1_thumb.jpg'))
    })

    it('resolves a DB-row relative path to an absolute path', () => {
      expect(store.resolveAbsolute(join('case-1', 'cap-1.mhtml'))).toBe(
        join(tempDir, 'case-1', 'cap-1.mhtml')
      )
    })

    it('returns the absolute case directory', () => {
      expect(store.caseDir('case-1')).toBe(join(tempDir, 'case-1'))
    })
  })

  describe('writeMhtmlStream', () => {
    it('writes stream to disk and returns SHA-256 + size', async () => {
      const content = Buffer.from('hello mhtml world')
      const stream = Readable.from([content])
      const result = await store.writeMhtmlStream(
        'case-x',
        'cap-x',
        stream as unknown as ReadableStream<Uint8Array>
      )
      expect(result.hash).toBe(createHash('sha256').update(content).digest('hex'))
      expect(result.sizeBytes).toBe(content.length)
      expect(result.rel).toBe(join('case-x', 'cap-x.mhtml'))
      expect(result.abs).toBe(join(tempDir, 'case-x', 'cap-x.mhtml'))

      const onDisk = readFileSync(join(tempDir, 'case-x', 'cap-x.mhtml'))
      expect(onDisk.equals(content)).toBe(true)
    })

    it('aborts and deletes partial file when size cap exceeded', async () => {
      const oneMb = Buffer.alloc(1024 * 1024, 0x41)
      async function* gen() {
        for (let i = 0; i < 3; i++) yield oneMb
      }
      const stream = Readable.from(gen())
      await expect(
        store.writeMhtmlStream(
          'case-x',
          'cap-big',
          stream as unknown as ReadableStream<Uint8Array>,
          2 * 1024 * 1024
        )
      ).rejects.toThrow(/^The page archive is over the 2 MB limit\.$/)
      expect(existsSync(join(tempDir, 'case-x', 'cap-big.mhtml'))).toBe(false)
    })

    it('rejects instead of hanging when the stream errors during a backpressure wait', async () => {
      // highWaterMark 1 forces write() to return false (backpressure wait);
      // the write callback then fails before 'drain' can ever fire.
      const failing = new Writable({
        highWaterMark: 1,
        write(_chunk, _enc, cb) {
          queueMicrotask(() => cb(new Error('disk gone')))
        }
      })
      vi.mocked(createWriteStream).mockReturnValueOnce(
        failing as unknown as ReturnType<typeof createWriteStream>
      )

      async function* gen() {
        yield Buffer.alloc(64)
        yield Buffer.alloc(64)
      }
      await expect(
        store.writeMhtmlStream(
          'case-x',
          'cap-err',
          Readable.from(gen()) as unknown as ReadableStream<Uint8Array>
        )
      ).rejects.toThrow('disk gone')
    })

    it('hashes large streams in a single pass', async () => {
      const chunk = Buffer.alloc(64 * 1024, 0x7a)
      const expected = createHash('sha256')
      async function* gen() {
        for (let i = 0; i < 10; i++) {
          expected.update(chunk)
          yield chunk
        }
      }
      const stream = Readable.from(gen())
      const result = await store.writeMhtmlStream(
        'case-x',
        'cap-big-ok',
        stream as unknown as ReadableStream<Uint8Array>
      )
      expect(result.hash).toBe(expected.digest('hex'))
      expect(result.sizeBytes).toBe(64 * 1024 * 10)
    })
  })

  describe('sidecar writes', () => {
    it('writes text and returns the DB-format relative path', () => {
      const paths = store.writeText('case-1', 'cap-1', 'extracted text')
      expect(paths.rel).toBe(join('case-1', 'cap-1.txt'))
      expect(readFileSync(paths.abs, 'utf-8')).toBe('extracted text')
    })

    it('writes screenshot bytes and returns the DB-format relative path', () => {
      const png = Buffer.from('fake-png-bytes')
      const paths = store.writeScreenshot('case-1', 'cap-1', png)
      expect(paths.rel).toBe(join('case-1', 'cap-1.png'))
      expect(readFileSync(paths.abs).equals(png)).toBe(true)
    })

    it('creates the case directory on demand', () => {
      store.writeText('fresh-case', 'cap-1', 'x')
      expect(existsSync(join(tempDir, 'fresh-case', 'cap-1.txt'))).toBe(true)
    })
  })

  describe('reads', () => {
    it('round-trips artifacts through readArtifact', () => {
      store.writeText('case-1', 'cap-1', 'some text')
      expect(store.readArtifact('case-1', 'cap-1', 'txt')?.toString('utf-8')).toBe('some text')
    })

    it('returns null for missing artifacts', () => {
      expect(store.readArtifact('case-1', 'cap-none', 'mhtml')).toBeNull()
      expect(store.readThumbnail('case-1', 'cap-none')).toBeNull()
    })

    it('round-trips thumbnails', () => {
      const jpeg = Buffer.from('fake-jpeg')
      store.writeThumbnail('case-1', 'cap-1', jpeg)
      expect(store.readThumbnail('case-1', 'cap-1')?.equals(jpeg)).toBe(true)
      expect(existsSync(join(tempDir, 'case-1', 'cap-1_thumb.jpg'))).toBe(true)
    })
  })

  describe('deleteArtifacts', () => {
    it('removes every artifact extension plus the thumbnail', () => {
      const dir = join(tempDir, 'case-1')
      mkdirSync(dir, { recursive: true })
      for (const name of ['cap-1.mhtml', 'cap-1.html', 'cap-1.png', 'cap-1.txt']) {
        writeFileSync(join(dir, name), 'x')
      }
      writeFileSync(join(dir, 'cap-1_thumb.jpg'), 'x')
      writeFileSync(join(dir, 'cap-2.mhtml'), 'other capture untouched')

      store.deleteArtifacts('case-1', 'cap-1')

      expect(existsSync(join(dir, 'cap-1.mhtml'))).toBe(false)
      expect(existsSync(join(dir, 'cap-1.html'))).toBe(false)
      expect(existsSync(join(dir, 'cap-1.png'))).toBe(false)
      expect(existsSync(join(dir, 'cap-1.txt'))).toBe(false)
      expect(existsSync(join(dir, 'cap-1_thumb.jpg'))).toBe(false)
      expect(existsSync(join(dir, 'cap-2.mhtml'))).toBe(true)
    })

    it('is a no-op when nothing exists', () => {
      expect(() => store.deleteArtifacts('case-none', 'cap-none')).not.toThrow()
    })
  })

  // The reversible delete (#1786): rename aside, then restore or purge.
  describe('staged delete', () => {
    const NAMES = ['cap-1.mhtml', 'cap-1.png', 'cap-1.txt', 'cap-1_thumb.jpg']
    let dir: string
    let staged: string

    beforeEach(() => {
      dir = join(tempDir, 'case-1')
      staged = join(dir, '.pending-delete', 'cap-1')
      mkdirSync(dir, { recursive: true })
      for (const name of NAMES) writeFileSync(join(dir, name), name)
      writeFileSync(join(dir, 'cap-2.mhtml'), 'other capture untouched')
    })

    afterEach(() => {
      vi.mocked(renameSync).mockReset()
    })

    function failRenameOf(name: string): void {
      const real = vi.mocked(renameSync).getMockImplementation()!
      vi.mocked(renameSync).mockImplementation((from, to) => {
        if (String(from).endsWith(name)) {
          const err: NodeJS.ErrnoException = new Error(`EBUSY: simulated rename of ${name}`)
          err.code = 'EBUSY'
          throw err
        }
        return real(from, to)
      })
    }

    it('moves every present artifact and the thumbnail aside under their own names', () => {
      store.stageArtifacts('case-1', 'cap-1')

      for (const name of NAMES) {
        expect(existsSync(join(dir, name))).toBe(false)
        expect(readFileSync(join(staged, name), 'utf-8')).toBe(name)
      }
      expect(existsSync(join(dir, 'cap-2.mhtml'))).toBe(true)
      expect(store.listStagedDeletes('case-1')).toEqual(['cap-1'])
    })

    it('stages a further file named directly in the Case directory, and restores it', () => {
      writeFileSync(join(dir, 'src-1_thumb.jpg'), 'restored under the source id')

      store.stageArtifacts('case-1', 'cap-1', ['src-1_thumb.jpg'])

      expect(existsSync(join(dir, 'src-1_thumb.jpg'))).toBe(false)
      store.restoreStaged('case-1', 'cap-1')
      expect(readFileSync(join(dir, 'src-1_thumb.jpg'), 'utf-8')).toBe(
        'restored under the source id'
      )
    })

    // A restore moves each staged file back into the Case directory by its
    // name, so anything else would land somewhere it never was.
    it('stages no further name that is not a bare file in the Case directory', () => {
      const other = join(tempDir, 'case-2')
      mkdirSync(other, { recursive: true })
      mkdirSync(join(dir, 'sub'), { recursive: true })
      for (const path of [
        join(other, 'cap-9.mhtml'),
        join(dir, 'sub', 'cap-9.mhtml'),
        join(tempDir, 'abs.jpg')
      ]) {
        writeFileSync(path, 'not this capture')
      }

      store.stageArtifacts('case-1', 'cap-1', [
        '',
        '.',
        '..',
        'sub',
        '../case-2/cap-9.mhtml',
        'sub/cap-9.mhtml',
        join(tempDir, 'abs.jpg')
      ])

      expect(readFileSync(join(other, 'cap-9.mhtml'), 'utf-8')).toBe('not this capture')
      expect(readFileSync(join(dir, 'sub', 'cap-9.mhtml'), 'utf-8')).toBe('not this capture')
      expect(readFileSync(join(tempDir, 'abs.jpg'), 'utf-8')).toBe('not this capture')
      expect(existsSync(join(dir, 'sub'))).toBe(true)
      expect(readdirSync(staged).sort()).toEqual([...NAMES].sort())
    })

    it('restores staged files to their original paths and removes the staging directory', () => {
      store.stageArtifacts('case-1', 'cap-1')
      store.restoreStaged('case-1', 'cap-1')

      for (const name of NAMES) expect(readFileSync(join(dir, name), 'utf-8')).toBe(name)
      expect(existsSync(staged)).toBe(false)
      expect(store.listStagedDeletes('case-1')).toEqual([])
    })

    it('purges staged files and leaves other captures alone', () => {
      store.stageArtifacts('case-1', 'cap-1')
      store.purgeStaged('case-1', 'cap-1')

      expect(existsSync(staged)).toBe(false)
      for (const name of NAMES) expect(existsSync(join(dir, name))).toBe(false)
      expect(existsSync(join(dir, 'cap-2.mhtml'))).toBe(true)
    })

    it('moves the earlier files back when a later rename fails, then rethrows', () => {
      // mhtml moves first; png is the one that refuses.
      failRenameOf('cap-1.png')

      expect(() => store.stageArtifacts('case-1', 'cap-1')).toThrow('EBUSY')

      for (const name of NAMES) expect(readFileSync(join(dir, name), 'utf-8')).toBe(name)
      expect(existsSync(staged)).toBe(false)
    })

    it('throws StagedRestoreError when moving a staged file back fails too', () => {
      const real = vi.mocked(renameSync).getMockImplementation()!
      vi.mocked(renameSync).mockImplementation((from, to) => {
        // The png rename aside fails, and so does moving the mhtml back.
        if (String(from).endsWith('cap-1.png')) throw new Error('EBUSY: png')
        if (String(from).startsWith(staged)) throw new Error('EBUSY: restore')
        return real(from, to)
      })

      expect(() => store.stageArtifacts('case-1', 'cap-1')).toThrow(StagedRestoreError)
      // Nothing is lost: the mhtml is parked in the staging directory.
      expect(readFileSync(join(staged, 'cap-1.mhtml'), 'utf-8')).toBe('cap-1.mhtml')
    })

    it('restoreStaged tries every file before throwing, and is a no-op with nothing staged', () => {
      store.stageArtifacts('case-1', 'cap-1')
      failRenameOf(join('.pending-delete', 'cap-1', 'cap-1.mhtml'))

      expect(() => store.restoreStaged('case-1', 'cap-1')).toThrow(StagedRestoreError)
      expect(readFileSync(join(dir, 'cap-1.png'), 'utf-8')).toBe('cap-1.png')
      expect(existsSync(join(staged, 'cap-1.mhtml'))).toBe(true)

      expect(() => store.restoreStaged('case-none', 'cap-none')).not.toThrow()
      expect(store.listStagedDeletes('case-none')).toEqual([])
    })
  })

  describe('copyArtifacts (#827)', () => {
    it('copies every artifact plus the thumbnail onto the new id, byte for byte', async () => {
      const dir = join(tempDir, 'case-1')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'cap-1.mhtml'), 'mhtml bytes')
      writeFileSync(join(dir, 'cap-1.png'), 'png bytes')
      writeFileSync(join(dir, 'cap-1.txt'), 'text bytes')
      writeFileSync(join(dir, 'cap-1_thumb.jpg'), 'thumb bytes')

      const copied = await store.copyArtifacts('case-1', 'cap-1', 'cap-2')

      expect(copied.thumbnail).toBe(true)
      expect(readFileSync(join(dir, 'cap-2.mhtml'), 'utf-8')).toBe('mhtml bytes')
      expect(readFileSync(join(dir, 'cap-2.png'), 'utf-8')).toBe('png bytes')
      expect(readFileSync(join(dir, 'cap-2.txt'), 'utf-8')).toBe('text bytes')
      expect(readFileSync(join(dir, 'cap-2_thumb.jpg'), 'utf-8')).toBe('thumb bytes')
      // The source keeps its own files: this is a copy, not a move.
      expect(existsSync(join(dir, 'cap-1.mhtml'))).toBe(true)
    })

    it('reports the digest and size of the bytes that landed, not of the source', async () => {
      const dir = join(tempDir, 'case-1')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'cap-1.mhtml'), 'mhtml bytes')

      const { artifacts } = await store.copyArtifacts('case-1', 'cap-1', 'cap-2')

      // Read back from the destination file, so a short or failed write can
      // never be anchored into a manifest entry as if it were intact.
      const onDisk = readFileSync(join(dir, 'cap-2.mhtml'))
      expect(artifacts.mhtml?.hash).toBe(createHash('sha256').update(onDisk).digest('hex'))
      expect(artifacts.mhtml?.sizeBytes).toBe(onDisk.length)
      expect(artifacts.mhtml?.rel).toBe(join('case-1', 'cap-2.mhtml'))
    })

    it('omits artifact types the source does not have, and reports no thumbnail', async () => {
      const dir = join(tempDir, 'case-1')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'cap-1.mhtml'), 'mhtml bytes')

      const copied = await store.copyArtifacts('case-1', 'cap-1', 'cap-2')

      expect(copied.artifacts.png).toBeUndefined()
      expect(copied.artifacts.txt).toBeUndefined()
      expect(copied.thumbnail).toBe(false)
      expect(existsSync(join(dir, 'cap-2.png'))).toBe(false)
    })
  })
})

// The capture engine's two files (docs/plans/2026-10-10-capture-engine-first-slice.md, D3),
// with hand-made bytes: nothing acquires either file yet.
describe('captureStore: the Transaction Record and the PDF', () => {
  const RECORD = Buffer.from('hand-made Transaction Record bytes')
  const PDF = Buffer.from('%PDF-1.7 hand-made bytes')
  let tempDir: string
  let store: CaptureStore
  let dir: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-store-engine-'))
    store = createCaptureStore({ getRoot: () => tempDir })
    dir = join(tempDir, 'case-1')
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  function writeBoth(captureId = 'cap-1'): void {
    store.writeTransactionRecord('case-1', captureId, RECORD)
    store.writePdf('case-1', captureId, PDF)
  }

  it('names them {captureId}.warc.gz and {captureId}.pdf, flat beside the MHTML', () => {
    expect(store.artifactPaths('case-1', 'cap-1', 'warc.gz')).toEqual({
      rel: join('case-1', 'cap-1.warc.gz'),
      abs: join(tempDir, 'case-1', 'cap-1.warc.gz')
    })
    expect(store.artifactPaths('case-1', 'cap-1', 'pdf')).toEqual({
      rel: join('case-1', 'cap-1.pdf'),
      abs: join(tempDir, 'case-1', 'cap-1.pdf')
    })
  })

  it('writes each, creating the Case directory, and returns its relative path', () => {
    expect(store.writeTransactionRecord('case-1', 'cap-1', RECORD).rel).toBe(
      join('case-1', 'cap-1.warc.gz')
    )
    expect(store.writePdf('case-1', 'cap-1', PDF).rel).toBe(join('case-1', 'cap-1.pdf'))
    expect(readFileSync(join(dir, 'cap-1.warc.gz'))).toEqual(RECORD)
    expect(readFileSync(join(dir, 'cap-1.pdf'))).toEqual(PDF)
  })

  it('reads each back, and reads null for one that is absent', () => {
    writeBoth()
    expect(store.readArtifact('case-1', 'cap-1', 'warc.gz')).toEqual(RECORD)
    expect(store.readArtifact('case-1', 'cap-1', 'pdf')).toEqual(PDF)
    expect(store.readArtifact('case-1', 'cap-2', 'warc.gz')).toBeNull()
    expect(store.readArtifact('case-1', 'cap-2', 'pdf')).toBeNull()
  })

  it('hashes each as it streams from disk, and answers null for one that is absent', async () => {
    writeBoth()
    await expect(store.hashArtifact('case-1', 'cap-1', 'warc.gz')).resolves.toBe(
      createHash('sha256').update(RECORD).digest('hex')
    )
    await expect(store.hashArtifact('case-1', 'cap-1', 'pdf')).resolves.toBe(
      createHash('sha256').update(PDF).digest('hex')
    )
    await expect(store.hashArtifact('case-1', 'cap-2', 'pdf')).resolves.toBeNull()
  })

  it('copies each onto the new id, reporting the digest of the bytes that landed', async () => {
    writeBoth()
    const { artifacts } = await store.copyArtifacts('case-1', 'cap-1', 'cap-2')

    expect(readFileSync(join(dir, 'cap-2.warc.gz'))).toEqual(RECORD)
    expect(readFileSync(join(dir, 'cap-2.pdf'))).toEqual(PDF)
    expect(artifacts['warc.gz']).toEqual({
      rel: join('case-1', 'cap-2.warc.gz'),
      hash: createHash('sha256').update(RECORD).digest('hex'),
      sizeBytes: RECORD.length
    })
    expect(artifacts.pdf).toEqual({
      rel: join('case-1', 'cap-2.pdf'),
      hash: createHash('sha256').update(PDF).digest('hex'),
      sizeBytes: PDF.length
    })
  })

  it('stages each aside with the rest of the Capture, and restores it', () => {
    writeBoth()
    store.stageArtifacts('case-1', 'cap-1')

    const staged = join(dir, '.pending-delete', 'cap-1')
    expect(readdirSync(staged).sort()).toEqual(['cap-1.pdf', 'cap-1.warc.gz'])
    expect(existsSync(join(dir, 'cap-1.warc.gz'))).toBe(false)
    expect(existsSync(join(dir, 'cap-1.pdf'))).toBe(false)

    store.restoreStaged('case-1', 'cap-1')
    expect(readFileSync(join(dir, 'cap-1.warc.gz'))).toEqual(RECORD)
    expect(readFileSync(join(dir, 'cap-1.pdf'))).toEqual(PDF)
    expect(existsSync(staged)).toBe(false)
  })

  it("deletes each with the Capture, and leaves another Capture's alone", () => {
    writeBoth()
    writeBoth('cap-2')
    store.deleteArtifacts('case-1', 'cap-1')

    expect(existsSync(join(dir, 'cap-1.warc.gz'))).toBe(false)
    expect(existsSync(join(dir, 'cap-1.pdf'))).toBe(false)
    expect(readFileSync(join(dir, 'cap-2.warc.gz'))).toEqual(RECORD)
    expect(readFileSync(join(dir, 'cap-2.pdf'))).toEqual(PDF)
  })
})

describe('splitArtifactFilename', () => {
  it('takes .warc.gz whole, and every other extension from the last dot', () => {
    expect(splitArtifactFilename('cap-1.warc.gz')).toEqual({ stem: 'cap-1', ext: '.warc.gz' })
    expect(splitArtifactFilename('cap-1.pdf')).toEqual({ stem: 'cap-1', ext: '.pdf' })
    expect(splitArtifactFilename('archive.tar.gz')).toEqual({ stem: 'archive.tar', ext: '.gz' })
    expect(splitArtifactFilename('README')).toEqual({ stem: 'README', ext: '' })
  })
})

describe('parseArtifactFilename', () => {
  it('maps the Transaction Record and PDF names to their capture id', () => {
    expect(parseArtifactFilename('cap-1.warc.gz')).toEqual({ captureId: 'cap-1' })
    expect(parseArtifactFilename('cap-1.pdf')).toEqual({ captureId: 'cap-1' })
  })

  it('ignores a .gz that is not a Transaction Record, and an extension with no name', () => {
    expect(parseArtifactFilename('cap-1.gz')).toBeNull()
    expect(parseArtifactFilename('.warc.gz')).toBeNull()
    expect(parseArtifactFilename('.png')).toBeNull()
  })

  it('maps artifact filenames to their capture id', () => {
    expect(parseArtifactFilename('cap-1.mhtml')).toEqual({ captureId: 'cap-1' })
    expect(parseArtifactFilename('cap-1.html')).toEqual({ captureId: 'cap-1' })
    expect(parseArtifactFilename('cap-1.png')).toEqual({ captureId: 'cap-1' })
    expect(parseArtifactFilename('cap-1.txt')).toEqual({ captureId: 'cap-1' })
  })

  it('strips the _thumb suffix from thumbnails', () => {
    expect(parseArtifactFilename('cap-1_thumb.jpg')).toEqual({ captureId: 'cap-1' })
  })

  it('treats plain .jpg files as artifacts (matching orphan-scan behavior)', () => {
    expect(parseArtifactFilename('cap-1.jpg')).toEqual({ captureId: 'cap-1' })
  })

  it('ignores non-artifact filenames', () => {
    expect(parseArtifactFilename('manifest.jsonl')).toBeNull()
    expect(parseArtifactFilename('notes.md')).toBeNull()
  })
})
