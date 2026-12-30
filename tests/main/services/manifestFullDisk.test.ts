import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeSync
} from 'fs'
import { createHash } from 'crypto'
import { join } from 'path'
import { tmpdir } from 'os'
import { closeDatabase, initDatabase } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { getCapture, insertCapture, setCaptureTrustedTime } from '@main/services/db/captureRepo'
import { initInstallationId, resetInstallationId } from '@main/services/installationId'
import {
  appendManifestEntry,
  appendMemberChainLines,
  initManifest,
  verifyManifestChain,
  withManifestEntry
} from '@main/services/manifest'
import { initSettings, updateSettings } from '@main/services/settings'
import { ensureCaseDir, getStorageRoot, initStorage } from '@main/services/storage'
import { createTimestampWorker } from '@main/services/timestampWorker'
import { memberChainPath } from '../../../src/packages/evidence-package-layout/index'
import { buildSyntheticToken } from '../../helpers/timestampFixtures'

// These act as fs does, unless a test makes one of them fail or take part of a write.
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>()
  return {
    ...actual,
    closeSync: vi.fn(actual.closeSync),
    fsyncSync: vi.fn(actual.fsyncSync),
    truncateSync: vi.fn(actual.truncateSync),
    writeSync: vi.fn(actual.writeSync)
  }
})

const { writeSync: write } = await vi.importActual<typeof import('fs')>('fs')

function mockWrite(take: (wanted: number) => number): void {
  vi.mocked(writeSync).mockImplementation(((
    fd: number,
    data: string | Buffer,
    offset?: number | null,
    length?: number | null
  ) => {
    const bytes = Buffer.from(data)
    const from = offset ?? 0
    return write(fd, bytes, from, take(length ?? bytes.length - from))
  }) as typeof writeSync)
}

// A disk with room for `free` more bytes: it takes the part of a write that fits, as Linux does,
// and refuses the next one.
function fillDisk(free: number): void {
  mockWrite((wanted) => {
    if (free === 0) {
      throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })
    }
    const taken = Math.min(free, wanted)
    free -= taken
    return taken
  })
}

function freeDisk(): void {
  vi.mocked(writeSync).mockReset()
}

const CONTENT_HASH = 'a'.repeat(64)
const MEMBER_ID = '0196f7a2-aaaa-bbbb-cccc-000000000009'

function captureEntry(caseId: string, captureId: string, contentHash = CONTENT_HASH) {
  return {
    type: 'capture' as const,
    captureId,
    caseId,
    url: 'https://example.com/',
    timestamp: '2026-05-30T09:00:00.000Z',
    contentHash,
    sizeBytes: 1,
    operatorId: 'op-1',
    operatorName: 'Zoë Operator',
    toolVersion: '0.1.0'
  }
}

describe('an append that the disk cuts short', () => {
  let tempDir: string
  let manifestPath: string
  let memberPath: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-full-disk-'))
    manifestPath = join(tempDir, 'manifest.jsonl')
    memberPath = join(tempDir, memberChainPath(MEMBER_ID))
    initManifest(tempDir)
    appendManifestEntry(tempDir, captureEntry('case-1', 'cap-1'))
  })

  afterEach(() => {
    vi.mocked(closeSync).mockReset()
    vi.mocked(fsyncSync).mockReset()
    vi.mocked(truncateSync).mockReset()
    freeDisk()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('leaves the manifest as it was, and the next append works', () => {
    const before = readFileSync(manifestPath)

    fillDisk(100)
    expect(() => appendManifestEntry(tempDir, captureEntry('case-1', 'cap-2'))).toThrow('ENOSPC')
    expect(readFileSync(manifestPath)).toEqual(before)

    freeDisk()
    expect(appendManifestEntry(tempDir, captureEntry('case-1', 'cap-2')).index).toBe(1)
    expect(verifyManifestChain(tempDir)).toMatchObject({ valid: true })
  })

  it('does not run the side effect of an entry it could not write', async () => {
    const before = readFileSync(manifestPath)
    const sideEffect = vi.fn()

    fillDisk(100)
    await expect(
      withManifestEntry(tempDir, captureEntry('case-1', 'cap-2'), sideEffect)
    ).rejects.toThrow('ENOSPC')

    expect(sideEffect).not.toHaveBeenCalled()
    expect(readFileSync(manifestPath)).toEqual(before)
  })

  it('writes the whole line when each write takes a few bytes', () => {
    const before = readFileSync(manifestPath, 'utf-8')

    mockWrite((wanted) => Math.min(wanted, 3))
    const { line } = appendManifestEntry(tempDir, captureEntry('case-1', 'cap-2'))

    expect(readFileSync(manifestPath, 'utf-8')).toBe(before + line)
    expect(verifyManifestChain(tempDir)).toMatchObject({ valid: true })
  })

  it('stops when a write takes no bytes', () => {
    const before = readFileSync(manifestPath)

    mockWrite(() => 0)
    expect(() => appendManifestEntry(tempDir, captureEntry('case-1', 'cap-2'))).toThrow(
      'no bytes written'
    )
    expect(readFileSync(manifestPath)).toEqual(before)
  })

  it('takes the line out when the flush fails, after closing the file', () => {
    const before = readFileSync(manifestPath)
    vi.mocked(closeSync).mockClear()
    vi.mocked(fsyncSync).mockImplementationOnce(() => {
      throw new Error('EIO: i/o error, fsync')
    })

    expect(() => appendManifestEntry(tempDir, captureEntry('case-1', 'cap-2'))).toThrow('EIO')

    expect(readFileSync(manifestPath)).toEqual(before)
    // Windows can refuse to shorten a file through the descriptor that appends to it.
    const [closed] = vi.mocked(closeSync).mock.invocationCallOrder.slice(-1)
    const [truncated] = vi.mocked(truncateSync).mock.invocationCallOrder.slice(-1)
    expect(closed).toBeLessThan(truncated)
  })

  it('reports the write error when the file cannot be shortened either', () => {
    fillDisk(100)
    vi.mocked(truncateSync).mockImplementationOnce(() => {
      throw new Error('EPERM: operation not permitted, truncate')
    })

    expect(() => appendManifestEntry(tempDir, captureEntry('case-1', 'cap-2'))).toThrow('ENOSPC')
  })

  it("leaves another member's chain as it was, and the next append works", () => {
    appendMemberChainLines(tempDir, MEMBER_ID, ['{"index":0}'])

    fillDisk(20)
    expect(() =>
      appendMemberChainLines(tempDir, MEMBER_ID, ['{"index":1}', '{"index":2}'])
    ).toThrow('ENOSPC')
    expect(readFileSync(memberPath, 'utf-8')).toBe('{"index":0}\n')

    freeDisk()
    appendMemberChainLines(tempDir, MEMBER_ID, ['{"index":1}', '{"index":2}'])
    expect(readFileSync(memberPath, 'utf-8')).toBe('{"index":0}\n{"index":1}\n{"index":2}\n')
  })

  it("leaves no part of another member's first line", () => {
    fillDisk(5)
    expect(() => appendMemberChainLines(tempDir, MEMBER_ID, ['{"index":0}'])).toThrow('ENOSPC')
    expect(existsSync(memberPath) ? readFileSync(memberPath, 'utf-8') : '').toBe('')
  })
})

describe('a timestamp that the disk cuts short', () => {
  let tempDir: string
  let caseDir: string
  let captureId: string

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-full-disk-stamp-'))
    initStorage(join(tempDir, 'captures'))
    await initDatabase(':memory:')
    initSettings(tempDir)
    updateSettings({ tsaUrl: 'http://tsa.example.com', operatorName: 'Op' })
    initInstallationId(tempDir)
    const caseId = createCase({ name: 'Full disk' }).id
    ensureCaseDir(caseId)
    caseDir = join(getStorageRoot(), caseId)
    initManifest(caseDir)
    const hash = createHash('sha256').update('page').digest('hex')
    captureId = insertCapture({
      caseId,
      url: 'https://example.com/',
      title: 'Page',
      hash,
      timestamp: '2026-05-30T09:00:00.000Z',
      format: 'mhtml'
    }).id
    appendManifestEntry(caseDir, captureEntry(caseId, captureId, hash))
    setCaptureTrustedTime(captureId, 'pending')
  })

  afterEach(() => {
    freeDisk()
    closeDatabase()
    resetInstallationId()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('leaves the Capture pending, and a later run stamps it', async () => {
    const manifestPath = join(caseDir, 'manifest.jsonl')
    const before = readFileSync(manifestPath)
    const worker = createTimestampWorker({
      requestToken: async (contentHash) =>
        buildSyntheticToken({ contentHash, genTime: new Date('2026-05-30T09:05:00.000Z') })
    })

    fillDisk(100)
    expect(await worker.processPending()).toMatchObject({ stamped: 0, failed: 1 })
    expect(getCapture(captureId)?.trustedTimeStatus).toBe('pending')
    expect(readFileSync(manifestPath)).toEqual(before)

    freeDisk()
    expect(await worker.processPending()).toMatchObject({ stamped: 1, failed: 0 })
    expect(getCapture(captureId)?.trustedTimeStatus).toBe('rfc3161')
    expect(verifyManifestChain(caseDir)).toMatchObject({ valid: true })
  })
})
