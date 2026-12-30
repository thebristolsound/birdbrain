import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import {
  initStorage,
  ensureCaseDir,
  getCaseStorageSize,
  removeCaseDir
} from '@main/services/storage'

// Both pass through, so a test can make the removal call return without removing anything, or
// answer for the mount table, which only root can change.
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>()
  return {
    ...actual,
    rmSync: vi.fn(actual.rmSync),
    readFileSync: vi.fn(actual.readFileSync)
  }
})

describe('storage', () => {
  let tempDir: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-test-'))
    initStorage(tempDir)
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('ensureCaseDir creates the case directory', () => {
    const dir = ensureCaseDir('new-case')
    expect(dir).toBe(join(tempDir, 'new-case'))
    expect(existsSync(dir)).toBe(true)
  })

  it('calculates case storage size', () => {
    const dir = join(tempDir, 'case-1')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'cap-1.html'), 'a'.repeat(100))
    writeFileSync(join(dir, 'cap-2.html'), 'b'.repeat(200))

    const size = getCaseStorageSize('case-1')
    expect(size).toBe(300)
  })

  it('returns 0 for non-existent case directory', () => {
    expect(getCaseStorageSize('nonexistent')).toBe(0)
  })

  describe('removeCaseDir', () => {
    let root: string

    // The root sits one level down, so an id that climbs out has a file to hit.
    beforeEach(() => {
      root = join(tempDir, 'captures')
      initStorage(root)
      writeFileSync(join(tempDir, 'outside.txt'), 'outside')
      mkdirSync(join(root, 'case-1', 'staging'), { recursive: true })
      writeFileSync(join(root, 'case-1', 'page.mhtml'), 'page')
      writeFileSync(join(root, 'case-1', 'staging', 'pooled.bin'), 'pooled')
      mkdirSync(join(root, 'case-2'))
      writeFileSync(join(root, 'case-2', 'manifest.jsonl'), '{}\n')
    })

    it('removes the directory with its subdirectories and leaves every other Case', () => {
      removeCaseDir('case-1')
      expect(readdirSync(root)).toEqual(['case-2'])
      expect(readFileSync(join(root, 'case-2', 'manifest.jsonl'), 'utf-8')).toBe('{}\n')
    })

    it('does nothing for a directory that is not there', () => {
      expect(() => removeCaseDir('case-3')).not.toThrow()
      expect(readdirSync(root).sort()).toEqual(['case-1', 'case-2'])
    })

    it.each([
      ['an empty id', () => ''],
      ['the root itself', () => '.'],
      ['the parent', () => '..'],
      ['a sibling of the root', () => '../x'],
      ['a file outside the root', () => '../outside.txt'],
      ['a nested path', () => 'case-1/staging'],
      ['a nested path with a backslash', () => 'case-1\\staging'],
      ['a path back to a Case', () => 'case-2/../case-1'],
      ['an absolute path', () => join(root, 'case-1')],
      ['a Windows drive', () => 'C:'],
      ['a trailing dot, which Windows drops', () => 'case-1.'],
      ['a trailing space, which Windows drops', () => 'case-1 '],
      ['a trailing line break', () => 'case-1\n']
    ])('refuses %s and removes nothing', (_, id) => {
      // On Linux these are ordinary names, so give the call something to find.
      mkdirSync(join(root, 'case-1\\staging'), { recursive: true })
      vi.mocked(rmSync).mockClear()

      expect(() => removeCaseDir(id())).toThrow('does not name a directory in the storage root')

      expect(rmSync).not.toHaveBeenCalled()
      expect(readFileSync(join(root, 'case-1', 'page.mhtml'), 'utf-8')).toBe('page')
      expect(existsSync(join(root, 'case-1', 'staging', 'pooled.bin'))).toBe(true)
      expect(existsSync(join(root, 'case-1\\staging'))).toBe(true)
      expect(existsSync(join(root, 'case-2', 'manifest.jsonl'))).toBe(true)
      expect(existsSync(join(tempDir, 'outside.txt'))).toBe(true)
    })

    it('refuses a Case directory that is a link, leaving the link and its target', () => {
      const target = join(tempDir, 'elsewhere')
      mkdirSync(target)
      writeFileSync(join(target, 'page.mhtml'), 'page')
      symlinkSync(target, join(root, 'linked'), 'junction')

      expect(() => removeCaseDir('linked')).toThrow('symbolic link')
      expect(lstatSync(join(root, 'linked')).isSymbolicLink()).toBe(true)
      expect(readdirSync(target)).toEqual(['page.mhtml'])
    })

    it('deletes a link inside the directory without following it', () => {
      const target = join(tempDir, 'elsewhere')
      mkdirSync(target)
      writeFileSync(join(target, 'page.mhtml'), 'page')
      symlinkSync(target, join(root, 'case-1', 'linked'), 'junction')

      removeCaseDir('case-1')
      expect(existsSync(join(root, 'case-1'))).toBe(false)
      expect(readdirSync(target)).toEqual(['page.mhtml'])
    })

    it('refuses a file where the Case directory should be', () => {
      writeFileSync(join(root, 'case-3'), 'not a folder')
      expect(() => removeCaseDir('case-3')).toThrow('a file in its place')
      expect(readFileSync(join(root, 'case-3'), 'utf-8')).toBe('not a folder')
    })

    describe.skipIf(process.platform !== 'linux')('with something mounted in the root', () => {
      const mountAt = (path: string): void => {
        const point = join(realpathSync(tempDir), path).replaceAll(' ', '\\040')
        vi.mocked(readFileSync).mockReturnValueOnce(
          '22 1 0:21 / / rw - ext4 /dev/sda1 rw\n' +
            `36 22 0:21 /case-2 ${point} rw,relatime - ext4 /dev/sda1 rw\n`
        )
      }

      it.each([
        ['on the directory', 'captures/case-1'],
        ['inside it', 'captures/case-1/staging/my drive']
      ])('refuses a mount %s and removes nothing', (_, path) => {
        vi.mocked(rmSync).mockClear()
        mountAt(path)
        expect(() => removeCaseDir('case-1')).toThrow('is mounted there')
        expect(rmSync).not.toHaveBeenCalled()
        expect(readFileSync(join(root, 'case-1', 'page.mhtml'), 'utf-8')).toBe('page')
      })

      it('goes ahead with a mount on another Case whose id starts the same', () => {
        mountAt('captures/case-10')
        removeCaseDir('case-1')
        expect(readdirSync(root)).toEqual(['case-2'])
      })
    })

    it('throws when the removal call returns with the directory still there', () => {
      vi.mocked(rmSync).mockImplementationOnce(() => undefined)
      expect(() => removeCaseDir('case-1')).toThrow('still there')
    })
  })
})

// `src/main/index.ts` is outside the unit runner, so the order is read from its source (#2610):
// the notice says that the default folder is in use, so that folder must have opened first.
describe('the storage folder fallback in index.ts', () => {
  const boot = readFileSync(join(process.cwd(), 'src/main/index.ts'), 'utf-8')
  const fallback = 'initStorage(defaultCapturesDir)'
  const notice = "'app.storage_init_failed'"

  it('logs the fallback only after the default folder opened', () => {
    expect(boot.split(fallback)).toHaveLength(2)
    expect(boot.split(notice)).toHaveLength(2)
    expect(boot.indexOf(fallback)).toBeLessThan(boot.indexOf(notice))
    // Both in the one catch block: a log call moved out of it would run on every launch. Only
    // whole comment lines may stand between the calls, so a commented-out call does not match.
    expect(boot).toMatch(
      /try \{\s*initStorage\(capturesDir\)\s*\} catch \(err\) \{\s*(?:\/\/.*\n\s*)*initStorage\(defaultCapturesDir\)\s*(?:\/\/.*\n\s*)*logger\.warn\('app', 'app\.storage_init_failed', undefined, err\)\s*\}/
    )
  })

  // The change is compared with the folder that opened, and before the first writer to it.
  it('opens a waiting storage folder after the fallback and before anything uses one', () => {
    const step = 'await openPendingStorageFolder()'
    expect(boot.split(step)).toHaveLength(2)
    expect(boot.indexOf(notice)).toBeLessThan(boot.indexOf(step))
    expect(boot.indexOf(step)).toBeLessThan(boot.indexOf('sweepPipelineSelfTestResidue()\n'))
    expect(boot.indexOf(step)).toBeLessThan(boot.indexOf('await seedDemoCaseIfNeeded()'))
  })
})
