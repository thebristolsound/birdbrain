import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { open, unlink, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { probeStorageRoot } from '@main/services/storageProbe'

// The real file calls, with chosen methods of the opened file replaced.
function withHandle(overrides: Partial<Record<keyof FileHandle, unknown>>) {
  const opened: string[] = []
  const close = vi.fn()
  return {
    opened,
    close,
    files: {
      open: async (...args: Parameters<typeof open>) => {
        const handle = await open(...args)
        opened.push(String(args[0]))
        return new Proxy(handle, {
          get(target, key) {
            if (key === 'close') {
              return async () => {
                close()
                await target.close()
                const failing = overrides.close as (() => Promise<void>) | undefined
                await failing?.()
              }
            }
            if (key in overrides) return overrides[key as keyof FileHandle]
            const value = Reflect.get(target, key, target) as unknown
            return typeof value === 'function' ? value.bind(target) : value
          }
        })
      },
      unlink
    }
  }
}

const failWith = (message: string) => async () => {
  throw new Error(message)
}

describe('probeStorageRoot', () => {
  let parent = ''
  let root = ''

  beforeEach(() => {
    parent = mkdtempSync(join(tmpdir(), 'birdbrain-storage-probe-'))
    root = join(parent, 'captures')
    mkdirSync(join(root, 'case-1'), { recursive: true })
    writeFileSync(join(root, 'case-1', 'manifest.jsonl'), '{}\n')
  })

  afterEach(() => {
    chmodSync(parent, 0o755)
    if (existsSync(root)) chmodSync(root, 0o755)
    rmSync(parent, { recursive: true, force: true })
  })

  const listing = () => readdirSync(parent, { recursive: true }).sort()

  it('reports a writable root and leaves nothing behind', async () => {
    const before = listing()
    expect(await probeStorageRoot(root)).toEqual({ writable: true })
    expect(listing()).toEqual(before)
  })

  it('writes one new, recognizable file directly under the root', async () => {
    const { files, opened } = withHandle({})
    await probeStorageRoot(root, files)
    await probeStorageRoot(root, files)

    expect(opened.map((path) => dirname(path))).toEqual([root, root])
    expect(basename(opened[0])).toMatch(/^\.birdbrain-write-test-/)
    expect(opened[0]).not.toBe(opened[1])
  })

  it('reports a missing root without throwing or creating it', async () => {
    const missing = join(parent, 'gone', 'captures')
    expect(await probeStorageRoot(missing)).toEqual({
      writable: false,
      error: { name: 'Error', message: expect.stringContaining('ENOENT') }
    })
    expect(existsSync(join(parent, 'gone'))).toBe(false)
  })

  it('reports an empty root path with its own message', async () => {
    const { files, opened } = withHandle({})
    expect(await probeStorageRoot('', files)).toEqual({
      writable: false,
      error: { name: 'StorageNotInitialized', message: 'Storage is not initialized.' }
    })
    expect(opened).toEqual([])
  })

  // Windows ignores the directory mode, and uid 0 writes through it.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'reports a read-only root with the error (skipped on Windows, which ignores the directory mode, and for uid 0, which writes through it)',
    async () => {
      const before = listing()
      chmodSync(root, 0o555)
      expect(await probeStorageRoot(root)).toEqual({
        writable: false,
        error: { name: 'Error', message: expect.stringMatching(/EACCES|EPERM/) }
      })
      expect(listing()).toEqual(before)
    }
  )

  it.each([
    ['write', { writeFile: failWith('ENOSPC: write failed') }, 'ENOSPC: write failed'],
    ['fsync', { sync: failWith('EIO: fsync failed') }, 'EIO: fsync failed'],
    ['read-back', { read: failWith('EIO: read failed') }, 'EIO: read failed'],
    [
      'content comparison',
      {
        read: async (buffer: Buffer) => {
          buffer.fill(0)
          return { bytesRead: buffer.length, buffer }
        }
      },
      'The test file did not read back as it was written.'
    ],
    [
      'length comparison',
      { read: async (buffer: Buffer) => ({ bytesRead: 0, buffer }) },
      'The test file did not read back as it was written.'
    ],
    ['close', { close: failWith('EIO: close failed') }, 'EIO: close failed']
  ])('closes and removes its file when the %s fails', async (_step, overrides, message) => {
    const before = listing()
    const { files, opened, close } = withHandle(overrides)

    expect(await probeStorageRoot(root, files)).toEqual({
      writable: false,
      error: { name: 'Error', message }
    })
    expect(opened).toHaveLength(1)
    expect(close).toHaveBeenCalledOnce()
    expect(listing()).toEqual(before)
  })

  it('reports a failed removal instead of a pass', async () => {
    const { files, close } = withHandle({})
    const result = await probeStorageRoot(root, {
      ...files,
      unlink: failWith('EPERM: unlink refused')
    })
    expect(result).toEqual({
      writable: false,
      error: {
        name: 'Error',
        message: 'The test file could not be removed: EPERM: unlink refused'
      }
    })
    expect(close).toHaveBeenCalledOnce()
  })

  it('reports both errors when a step and the removal fail', async () => {
    const { files } = withHandle({ sync: failWith('EIO: fsync failed') })
    const result = await probeStorageRoot(root, {
      ...files,
      unlink: failWith('EPERM: unlink refused')
    })
    expect(result).toEqual({
      writable: false,
      error: {
        name: 'Error',
        message: 'EIO: fsync failed. The test file could not be removed: EPERM: unlink refused'
      }
    })
  })
})
