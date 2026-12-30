import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, symlinkSync } from 'fs'
import { tmpdir } from 'os'
import { join, posix, win32 } from 'path'
import { verifyEvidencePackage } from '@shared/verify/evidencePackage'

// Where a package lies, and the name the reader gives its folder, say nothing about the package.
// The frozen packages carry the answer: schema8Fixture.test.ts and preScopeFixture.test.ts pin what
// each gets by its own path.
describe('a frozen package read through a link to its folder', () => {
  let tempDir: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'bb-package-location-'))
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  it.each(['schema-8-package', 'pre-scope-package'])('%s gets the same answer', (name) => {
    const folder = join(__dirname, 'fixtures', name)
    const link = join(tempDir, name)
    symlinkSync(folder, link, 'junction')

    const direct = verifyEvidencePackage(folder)
    expect(direct.pass).toBe(true)
    expect(verifyEvidencePackage(link)).toEqual(direct)
  })
})

// The unit tests run on Linux, so the Windows rules are put in place of the host's.
describe('safeJoin', () => {
  afterEach(() => {
    vi.doUnmock('path')
    vi.resetModules()
  })

  async function safeJoinUnder(rules: typeof posix) {
    vi.resetModules()
    vi.doMock('path', () => ({ ...rules, default: rules }))
    return (await import('@shared/verify/evidencePackage')).safeJoin
  }

  it.each([
    [
      'a short name',
      'C:\\Users\\RUNNER~1\\package',
      'C:\\Users\\RUNNER~1\\package\\pages\\a.mhtml'
    ],
    ['a trailing separator', 'C:\\package\\', 'C:\\package\\pages\\a.mhtml'],
    ['forward slashes', 'c:/package', 'c:\\package\\pages\\a.mhtml'],
    ['a drive root', 'E:\\', 'E:\\pages\\a.mhtml'],
    ['a share', '\\\\server\\share', '\\\\server\\share\\pages\\a.mhtml']
  ])('on Windows, keeps a listed file in a package given by %s', async (_, base, expected) => {
    const safeJoin = await safeJoinUnder(win32)
    expect(safeJoin(base, 'pages/a.mhtml')).toBe(expected)
  })

  it.each([
    ['C:\\package', '../outside.txt'],
    ['C:\\package', '..\\outside.txt'],
    ['C:\\package', '..\\package-2\\outside.txt'],
    ['C:\\package\\', 'pages\\..\\..\\outside.txt']
  ])('on Windows, refuses in %s the listed path %s', async (base, path) => {
    const safeJoin = await safeJoinUnder(win32)
    expect(safeJoin(base, path)).toBeUndefined()
  })

  it.each([
    ['/', '/pages/a.mhtml'],
    ['/cases/package/', '/cases/package/pages/a.mhtml'],
    ['/cases/../package', '/package/pages/a.mhtml'],
    ['package', 'package/pages/a.mhtml'],
    ['.', 'pages/a.mhtml']
  ])('elsewhere, keeps a listed file in the package %s', async (base, expected) => {
    const safeJoin = await safeJoinUnder(posix)
    expect(safeJoin(base, 'pages/a.mhtml')).toBe(expected)
  })

  it.each([
    ['/cases/package', '../outside.txt'],
    ['/cases/package/', '../package-2/outside.txt'],
    ['package', 'pages/../../outside.txt'],
    ['.', '../outside.txt']
  ])('elsewhere, refuses in %s the listed path %s', async (base, path) => {
    const safeJoin = await safeJoinUnder(posix)
    expect(safeJoin(base, path)).toBeUndefined()
  })

  // Joined to the package, so it names a file inside it or nothing.
  it('reads a listed absolute path as one inside the package', async () => {
    expect((await safeJoinUnder(posix))('/package', '/etc/passwd')).toBe('/package/etc/passwd')
    expect((await safeJoinUnder(win32))('C:\\package', 'D:\\a.txt')).toBe('C:\\package\\D:\\a.txt')
  })
})
