import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawn } from 'child_process'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, truncateSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { writeProfileGroup, writeProfilesIni } from '../../../../helpers/firefoxCookieStore'
import {
  firefoxProfileInUse,
  listFirefoxProfiles
} from '@main/services/persona/browserImport/firefoxProfiles'

let home: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'birdbrain-firefox-'))
})

afterEach(() => rmSync(home, { recursive: true, force: true }))

function cookieFile(...path: string[]): string {
  const dir = join(home, ...path)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'cookies.sqlite'), '')
  return join(dir, 'cookies.sqlite')
}

const list = (platform: NodeJS.Platform, env: Record<string, string> = {}) =>
  listFirefoxProfiles({ platform, home, env })

describe('listFirefoxProfiles', () => {
  it('lists each profile that has a cookie database, by the name Firefox gives it', () => {
    const folder = join(home, '.mozilla/firefox')
    writeProfilesIni(folder, [
      ['abcd.default-release', 'Ada'],
      ['efgh.empty', 'Never used']
    ])
    const file = cookieFile('.mozilla/firefox/abcd.default-release')
    mkdirSync(join(folder, 'efgh.empty'))
    expect(list('linux')).toEqual([
      { name: 'Ada', profileDir: join(folder, 'abcd.default-release'), cookieFile: file }
    ])
  })

  it.each([
    ['linux', '.mozilla/firefox'],
    ['linux', '.config/mozilla/firefox'],
    ['linux', 'snap/firefox/common/.mozilla/firefox'],
    ['linux', '.var/app/org.mozilla.firefox/.mozilla/firefox'],
    ['linux', '.var/app/org.mozilla.firefox/config/mozilla/firefox'],
    ['linux', 'named/mozilla/firefox'],
    ['darwin', 'Library/Application Support/Firefox'],
    ['win32', 'Roaming/Mozilla/Firefox'],
    ['win32', 'Local/Packages/Mozilla.Firefox_abc/LocalCache/Roaming/Mozilla/Firefox']
  ] as const)('looks on %s in %s', (platform, folder) => {
    writeProfilesIni(join(home, folder), [['Profiles/one', 'Ada']])
    cookieFile(folder, 'Profiles/one')
    const env: Record<string, string> = folder.startsWith('named')
      ? { XDG_CONFIG_HOME: join(home, 'named') }
      : { APPDATA: join(home, 'Roaming'), LOCALAPPDATA: join(home, 'Local') }
    expect(list(platform, env).map(({ name }) => name)).toEqual(['Ada'])
  })

  it('finds none, and does not fail, without Firefox', () => {
    expect(list('linux')).toEqual([])
    expect(list('win32')).toEqual([])
    expect(list('win32', { LOCALAPPDATA: join(home, 'Local') })).toEqual([])
    expect(list('freebsd')).toEqual([])
  })

  it('takes a profile outside the folder by its absolute path alone', () => {
    const folder = join(home, '.mozilla/firefox')
    mkdirSync(folder, { recursive: true })
    cookieFile('elsewhere')
    cookieFile('.mozilla')
    const section = (index: number, name: string, relative: number, path: string): string =>
      `[Profile${index}]\nName=${name}\nIsRelative=${relative}\nPath=${path}\n`
    writeFileSync(
      join(folder, 'profiles.ini'),
      [
        section(0, 'Absolute', 0, join(home, 'elsewhere')),
        section(1, 'Again', 0, join(home, 'elsewhere')),
        section(2, 'Climbs out', 1, '../../elsewhere'),
        section(3, 'The parent', 1, '..'),
        section(4, 'Not absolute', 0, 'elsewhere'),
        '[Profile5]\nName=No path\n'
      ].join('\n')
    )
    expect(list('linux').map(({ name }) => name)).toEqual(['Absolute'])
  })
})

// Profiles made from Firefox's own profile menu, which `profiles.ini` holds one section for.
describe('a group of profiles', () => {
  const folder = () => join(home, '.mozilla/firefox')

  function group(storeId: string): void {
    mkdirSync(folder(), { recursive: true })
    writeFileSync(
      join(folder(), 'profiles.ini'),
      `[Profile0]\nName=default-release\nIsRelative=1\nPath=b.work\nStoreID=${storeId}\n`
    )
    cookieFile('.mozilla/firefox/b.work')
  }

  it('lists each by its own name, not by the name of the section', () => {
    group('0c8d1f2a')
    const first = cookieFile('.mozilla/firefox/a.default-release')
    const outside = cookieFile('elsewhere')
    mkdirSync(join(folder(), 'c.empty'))
    writeProfileGroup(folder(), '0c8d1f2a', [
      ['a.default-release', 'Original profile'],
      ['b.work', 'Work'],
      ['c.empty', 'Never used'],
      ['../../elsewhere', 'Moved']
    ])
    expect(list('linux').map(({ name, cookieFile: file }) => [name, file])).toEqual([
      ['Original profile', first],
      ['Work', join(folder(), 'b.work/cookies.sqlite')],
      ['Moved', outside]
    ])
    expect(readdirSync(join(folder(), 'Profile Groups'))).toEqual(['0c8d1f2a.sqlite'])
  })

  it.each([
    ['is missing', '0c8d1f2a'],
    ['is damaged', 'damaged'],
    ['has a name that is a path', '../0c8d1f2a']
  ])('names the one profile it knows by its folder when the database %s', (_, storeId) => {
    group(storeId)
    mkdirSync(join(folder(), 'Profile Groups'))
    writeFileSync(join(folder(), 'Profile Groups/damaged.sqlite'), 'x'.repeat(4096))
    writeProfileGroup(join(folder(), 'x'), '0c8d1f2a', [['b.work', 'Not this one']])
    expect(list('linux').map(({ name }) => name)).toEqual(['b.work'])
  })

  it('does not read a group database too large to hold in memory', () => {
    group('0c8d1f2a')
    writeProfileGroup(folder(), '0c8d1f2a', [['b.work', 'Work']])
    const file = join(folder(), 'Profile Groups/0c8d1f2a.sqlite')
    // Sparse, so the added length takes no space on the disk.
    truncateSync(file, 1024 * 1024)
    expect(list('linux').map(({ name }) => name)).toEqual(['Work'])
    truncateSync(file, 257 * 1024 * 1024)
    expect(list('linux').map(({ name }) => name)).toEqual(['b.work'])
  })
})

describe('firefoxProfileInUse', () => {
  it('is free with no lock file, and with one that Firefox left behind', () => {
    expect(firefoxProfileInUse(home, 'linux')).toBe(false)
    expect(firefoxProfileInUse(home, 'win32')).toBe(false)
    writeFileSync(join(home, '.parentlock'), '')
    writeFileSync(join(home, 'parent.lock'), '')
    expect(firefoxProfileInUse(home, 'darwin')).toBe(false)
    expect(firefoxProfileInUse(home, 'win32')).toBe(false)
    expect(readdirSync(home).sort()).toEqual(['.parentlock', 'parent.lock'])
  })

  it('counts a lock that cannot be read as in use', () => {
    mkdirSync(join(home, '.parentlock'))
    mkdirSync(join(home, 'parent.lock'))
    expect(firefoxProfileInUse(home, 'linux')).toBe(true)
    expect(firefoxProfileInUse(home, 'win32')).toBe(true)
  })

  // Takes the lock as Firefox does: a write lock over the whole file, from another process.
  it.skipIf(process.platform === 'win32')('is in use while another process holds it', async () => {
    const lock = join(home, '.parentlock')
    writeFileSync(lock, '')
    const script =
      'import fcntl,sys\nf=open(sys.argv[1],"w")\nfcntl.lockf(f,fcntl.LOCK_EX)\n' +
      'print("held",flush=True)\nsys.stdin.read()'
    const holder = spawn('python3', ['-c', script, lock], { stdio: ['pipe', 'pipe', 'ignore'] })
    const closed = new Promise((done) => holder.once('close', done))
    await new Promise((done, fail) => {
      holder.once('error', fail)
      holder.stdout.once('data', done)
    })
    expect(firefoxProfileInUse(home, 'linux')).toBe(true)
    holder.stdin.end()
    await closed
    expect(firefoxProfileInUse(home, 'linux')).toBe(false)
  })
})
