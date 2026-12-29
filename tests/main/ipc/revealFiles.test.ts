import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { IpcFailure } from '@main/ipcWrap'
import type { IpcCaller } from '@main/ipc/handlers'
import { createRevealFiles } from '@main/ipc/revealFiles'

// The reveal and open handlers, called directly with a fake shell: no Electron
// mock and no handler registration.

const caller: IpcCaller = { send: vi.fn() }

function setup() {
  const shell = { showItemInFolder: vi.fn(), openPath: vi.fn(async () => '') }
  const files = createRevealFiles(shell)
  const show = (path: string) => files.handlers['shell:showItemInFolder'](caller, path)
  const open = (path: string) => files.handlers['shell:openPath'](caller, path)
  return { shell, files, show, open }
}

async function refusal(run: () => unknown): Promise<{ message: string; code?: string }> {
  try {
    await run()
  } catch (err) {
    if (err instanceof IpcFailure) return { message: err.message, code: err.code }
    throw err
  }
  throw new Error('expected a refusal')
}

describe('createRevealFiles', () => {
  let dir = ''
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'reveal-files-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  const written = (name: string): string => {
    const path = join(dir, name)
    writeFileSync(path, '')
    return path
  }

  it('reveals and opens a file it was told about', async () => {
    const { shell, files, show, open } = setup()
    const path = written('evidence.zip')
    files.remember(path)

    show(path)
    expect(shell.showItemInFolder).toHaveBeenCalledWith(path)
    await open(path)
    expect(shell.openPath).toHaveBeenCalledWith(path)
  })

  it('refuses a file it was not told about, without calling the shell', async () => {
    const { shell, show, open } = setup()
    const path = written('evil.exe')

    expect(await refusal(() => show(path))).toEqual({
      message: 'Path not permitted',
      code: 'FORBIDDEN_PATH'
    })
    expect(await refusal(() => open(path))).toEqual({
      message: 'Path not permitted',
      code: 'FORBIDDEN_PATH'
    })
    expect(shell.showItemInFolder).not.toHaveBeenCalled()
    expect(shell.openPath).not.toHaveBeenCalled()
  })

  it('refuses an empty path, and a remembered file that is gone', async () => {
    const { shell, files, show, open } = setup()
    const gone = join(dir, 'gone.zip')
    files.remember(gone)

    expect(await refusal(() => show(''))).toEqual({
      message: 'Path is required',
      code: 'INVALID_PATH'
    })
    expect(await refusal(() => open(gone))).toEqual({
      message: 'File not found',
      code: 'NOT_FOUND'
    })
    expect(shell.openPath).not.toHaveBeenCalled()
  })

  it('matches a file by its resolved path', async () => {
    const { shell, files, open } = setup()
    const path = written('report.html')
    files.remember(relative(process.cwd(), path))

    await open(path)
    expect(shell.openPath).toHaveBeenCalledWith(path)
  })

  it('reports the message the shell gives when the file does not open', async () => {
    const { shell, files, open } = setup()
    const path = written('report.html')
    files.remember(path)
    shell.openPath.mockResolvedValueOnce('No application is registered')

    expect(await refusal(() => open(path))).toEqual({
      message: 'No application is registered',
      code: 'OPEN_PATH_FAILED'
    })
  })

  it('keeps the 64 files told about last, and telling it again counts as last', async () => {
    const { files, open } = setup()
    const first = written('first.zip')
    const second = written('second.zip')
    files.remember(first)
    files.remember(second)
    for (let i = 0; i < 62; i++) files.remember(join(dir, `filler-${i}.zip`))
    // 64 remembered. Telling it about the first again moves it behind the second.
    files.remember(first)
    files.remember(join(dir, 'one-more.zip'))

    await expect(open(first)).resolves.toBeUndefined()
    expect((await refusal(() => open(second))).code).toBe('FORBIDDEN_PATH')
  })

  // #1194: a saved copy of a stored evidence file.
  describe('a file permitted for reveal only', () => {
    it('reveals it and refuses to open it, without calling the shell', async () => {
      const { shell, files, show, open } = setup()
      const path = written('copy.pdf')
      files.rememberRevealOnly(path)

      show(path)
      expect(shell.showItemInFolder).toHaveBeenCalledWith(path)
      expect(await refusal(() => open(path))).toEqual({
        message: 'Path not permitted',
        code: 'FORBIDDEN_PATH'
      })
      expect(shell.openPath).not.toHaveBeenCalled()
    })

    it('takes the permission of the last write to a path', async () => {
      const { files, show, open } = setup()
      const path = written('evidence.zip')

      files.remember(path)
      files.rememberRevealOnly(path)
      expect((await refusal(() => open(path))).code).toBe('FORBIDDEN_PATH')
      expect(() => show(path)).not.toThrow()

      files.remember(path)
      await expect(open(path)).resolves.toBeUndefined()
    })

    // Two names, one file. On a disk that keeps the names apart, a hard link makes them one file;
    // on one that does not, the second name exists already.
    it.each([
      ['letter case', 'evidence.zip', 'Evidence.ZIP'],
      ['the Unicode form of an accent', 'caf\u00e9.zip', 'cafe\u0301.zip']
    ])('takes the last write as well when the two names differ in %s', async (_, first, second) => {
      const { files, show, open } = setup()
      const exported = written(first)
      const copied = join(dir, second)
      if (!existsSync(copied)) linkSync(exported, copied)

      files.remember(exported)
      files.rememberRevealOnly(copied)
      for (const path of [exported, copied]) {
        expect((await refusal(() => open(path))).code).toBe('FORBIDDEN_PATH')
        expect(() => show(path)).not.toThrow()
      }

      files.remember(exported)
      await expect(open(exported)).resolves.toBeUndefined()
      await expect(open(copied)).resolves.toBeUndefined()
    })

    it('takes the last write as well when a folder is reached through a link', async () => {
      const { files, open } = setup()
      mkdirSync(join(dir, 'real'))
      symlinkSync(join(dir, 'real'), join(dir, 'link'), 'junction')
      const exported = written(join('real', 'evidence.zip'))

      files.remember(exported)
      files.rememberRevealOnly(join(dir, 'link', 'evidence.zip'))
      expect((await refusal(() => open(exported))).code).toBe('FORBIDDEN_PATH')
    })

    it('leaves another file alone whose name differs only in letter case or folder', async () => {
      const { files, open } = setup()
      const exported = written('evidence.zip')
      mkdirSync(join(dir, 'other'))
      const elsewhere = written(join('other', 'Evidence.zip'))

      files.remember(exported)
      files.rememberRevealOnly(elsewhere)
      await expect(open(exported)).resolves.toBeUndefined()
      expect((await refusal(() => open(elsewhere))).code).toBe('FORBIDDEN_PATH')
    })

    it('shares the limit of 64 paths with the files that open', async () => {
      const { files, show, open } = setup()
      const copy = written('copy.pdf')
      const exported = written('evidence.zip')
      files.rememberRevealOnly(copy)
      files.remember(exported)
      for (let i = 0; i < 31; i++) {
        files.remember(join(dir, `export-${i}.zip`))
        files.rememberRevealOnly(join(dir, `copy-${i}.pdf`))
      }
      expect(() => show(copy)).not.toThrow()

      files.rememberRevealOnly(join(dir, 'one-more.pdf'))
      expect((await refusal(() => show(copy))).code).toBe('FORBIDDEN_PATH')
      await expect(open(exported)).resolves.toBeUndefined()
    })
  })
})
