import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createCipheriv, createHash } from 'crypto'
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync
} from 'fs'
import { hostname, tmpdir } from 'os'
import { join } from 'path'
import Database from 'better-sqlite3'
import type { CookieFixture, StoreFixture } from '../../../../helpers/chromiumCookieStore'
import { chromiumKey, writeChromiumCookies } from '../../../../helpers/chromiumCookieStore'
import type { ChromiumReadDeps } from '@main/services/persona/browserImport/chromiumCookies'
import {
  listChromiumSites,
  readChromiumCookies
} from '@main/services/persona/browserImport/chromiumCookies'
import type {
  BrowserImportCode,
  PickedSites
} from '@main/services/persona/browserImport/cookieStore'
import { BrowserImportError } from '@main/services/persona/browserImport/cookieStore'
import type { KeyProblem, SecretReader } from '@main/services/persona/browserImport/chromiumKey'
import type { ChromiumProfile } from '@main/services/persona/browserImport/chromiumProfiles'

vi.mock('electron', () => ({ app: { isPackaged: false } }))

const NOW = 1_800_000_000
const LATER = NOW + 86_400
const KEYRING_SECRET = 'invented-keyring-secret'
const FIXED = chromiumKey('peanuts')
const KEYRING = chromiumKey(KEYRING_SECRET)
const KEYCHAIN = chromiumKey(KEYRING_SECRET, 1003)

let dir: string
let profile: ChromiumProfile

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'birdbrain-chromium-'))
  profile = {
    browser: 'chromium',
    label: 'Chromium',
    userDataDir: dir,
    folder: 'Default',
    name: 'Default',
    cookieFile: join(dir, 'Default', 'Cookies')
  }
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

const store = (cookies: CookieFixture[], options?: StoreFixture): void =>
  writeChromiumCookies(profile.cookieFile, cookies, options)

const giving = (secret = KEYRING_SECRET): ReturnType<typeof vi.fn<SecretReader>> =>
  vi.fn<SecretReader>(async () => ({ secret: Buffer.from(secret) }))

const failing =
  (problem: KeyProblem): SecretReader =>
  async () => ({ problem })

const read = (sites: PickedSites, deps: ChromiumReadDeps = {}) =>
  readChromiumCookies(profile, sites, NOW, { platform: 'linux', readSecret: giving(), ...deps })

const code = (expected: BrowserImportCode) =>
  expect.objectContaining({ name: 'BrowserImportError', code: expected })

describe('listChromiumSites', () => {
  it('groups hosts by registrable domain and counts the cookies an import could take', () => {
    store([
      { host: 'accounts.example.com', name: 'a', value: '1', key: KEYRING, prefix: 'v11' },
      { host: '.example.com', name: 'b', value: '2', key: FIXED },
      { host: 'www.example.co.uk', name: 'c', value: '3', key: FIXED },
      { host: '192.0.2.7', name: 'd', value: '4', key: FIXED },
      { host: 'localhost', name: 'e', value: '5', key: FIXED },
      { host: 'example.com', name: 'f', value: '6', key: FIXED, partition: 'https://a.test' },
      { host: 'tracker.test', name: 'g', value: '7', key: FIXED, partition: 'https://a.test' }
    ])
    expect(listChromiumSites(profile)).toEqual([
      { site: '192.0.2.7', cookies: 1 },
      { site: 'example.co.uk', cookies: 1 },
      { site: 'example.com', cookies: 2 },
      { site: 'localhost', cookies: 1 }
    ])
  })

  it('refuses while the browser holds the profile', () => {
    store([{ host: 'example.com', name: 'a', value: '1' }])
    symlinkSync(`${hostname()}-${process.pid}`, join(dir, 'SingletonLock'))
    expect(() => listChromiumSites(profile)).toThrow(code('SOURCE_BROWSER_RUNNING'))
  })

  it.each([
    ['opens during the read', [false, true]],
    ['closes during the read', [true, false]]
  ])('refuses when the browser %s', (_, answers) => {
    store([{ host: 'example.com', name: 'a', value: '1' }])
    const inUse = vi.fn(() => answers.shift() ?? false)
    expect(() => listChromiumSites(profile, { inUse })).toThrow(code('SOURCE_BROWSER_RUNNING'))
  })

  it.each([
    ['is absent', () => undefined],
    ['is empty', () => writeFileSync(profile.cookieFile, '')],
    ['is not a database', () => writeFileSync(profile.cookieFile, 'x'.repeat(4096))]
  ])('refuses a cookie file that %s, and never reads it as no sites', (_, damage) => {
    store([])
    rmSync(profile.cookieFile)
    damage()
    expect(() => listChromiumSites(profile)).toThrow(code('COOKIE_STORE_UNREADABLE'))
  })

  it('refuses a cookie file too large to hold in memory', () => {
    store([{ host: 'example.com', name: 'a', value: '1' }])
    // Sparse, so the added length takes no space on the disk.
    truncateSync(profile.cookieFile, 1024 * 1024)
    expect(listChromiumSites(profile)).toHaveLength(1)
    truncateSync(profile.cookieFile, 257 * 1024 * 1024)
    expect(() => listChromiumSites(profile)).toThrow(code('COOKIE_STORE_UNREADABLE'))
  })

  it.each(['-journal', '-wal'])('refuses a cookie file with an unfinished change in %s', (end) => {
    store([{ host: 'example.com', name: 'a', value: '1' }])
    writeFileSync(profile.cookieFile + end, '')
    expect(listChromiumSites(profile)).toHaveLength(1)
    writeFileSync(profile.cookieFile + end, 'pending')
    expect(() => listChromiumSites(profile)).toThrow(code('COOKIE_STORE_UNREADABLE'))
  })
})

describe('readChromiumCookies', () => {
  it('reads the picked cookies under both Linux keys, field by field', async () => {
    store([
      {
        host: '.example.com',
        name: 'wide',
        value: 'INVENTED-1',
        key: KEYRING,
        prefix: 'v11',
        path: '/app',
        expires: LATER,
        secure: true,
        httpOnly: true,
        sameSite: 1
      },
      { host: 'accounts.example.com', name: 'narrow', value: 'INVENTED-é', key: FIXED }
    ])
    const readSecret = giving()
    expect(await read(['example.com'], { readSecret })).toEqual({
      cookies: [
        {
          line: 1,
          name: 'wide',
          value: 'INVENTED-1',
          domain: '.example.com',
          hostOnly: false,
          path: '/app',
          secure: true,
          httpOnly: true,
          expirationDate: LATER,
          sameSite: 'lax'
        },
        {
          line: 2,
          name: 'narrow',
          value: 'INVENTED-é',
          domain: 'accounts.example.com',
          hostOnly: true,
          path: '/',
          secure: false,
          httpOnly: false,
          sameSite: 'unspecified'
        }
      ],
      rejected: [],
      isolated: 0,
      undecryptable: 0
    })
    expect(readSecret.mock.calls).toEqual([['chromium']])
  })

  it.each([
    [-1, 'unspecified'],
    [0, 'no_restriction'],
    [1, 'lax'],
    [2, 'strict'],
    [7, 'unspecified']
  ])('reads SameSite %i as %s', async (sameSite, expected) => {
    store([{ host: 'example.com', name: 'a', value: 'x', key: FIXED, sameSite }])
    expect((await read(['example.com'])).cookies.map((cookie) => cookie.sameSite)).toEqual([
      expected
    ])
  })

  it.each([23, 24])('reads a value as version %i of the table encrypts it', async (version) => {
    const value = 'INVENTED-value-that-is-longer-than-a-host-hash'
    store([{ host: 'example.com', name: 'a', value, key: FIXED }], { version })
    expect((await read(['example.com'])).cookies.map((cookie) => cookie.value)).toEqual([value])
  })

  it('counts a value that opens to something other than text', async () => {
    const cipher = createCipheriv('aes-128-cbc', FIXED, Buffer.alloc(16, ' '))
    const garbage = [Buffer.from('v10'), cipher.update(Buffer.from([0xff, 0xfe])), cipher.final()]
    store([{ host: 'example.com', name: 'a', value: '', encrypted: Buffer.concat(garbage) }], {
      version: 23
    })
    expect(await read(['example.com'])).toMatchObject({ cookies: [], undecryptable: 1 })
  })

  it('reads macOS cookies with the keychain key', async () => {
    store([{ host: 'example.com', name: 'a', value: 'INVENTED-mac', key: KEYCHAIN }])
    const { cookies } = await read(['example.com'], { platform: 'darwin' })
    expect(cookies.map(({ value }) => value)).toEqual(['INVENTED-mac'])
  })

  // The other sites' values open with no key, so one decryption of them would show in the count.
  it('loads no cookie of a site that was not picked', async () => {
    const sealed = Buffer.from('v11 not a value any key opens')
    store([
      { host: 'example.com', name: 'a', value: 'INVENTED-1', key: FIXED },
      { host: 'example.org', name: 'b', value: '', encrypted: sealed },
      { host: '.example.com.example.net', name: 'c', value: '', encrypted: sealed },
      { host: 'notexample.com', name: 'd', value: '', encrypted: sealed }
    ])
    const readSecret = giving()
    const result = await read(['example.com'], { readSecret })
    expect(result.cookies.map(({ name }) => name)).toEqual(['a'])
    expect(result.undecryptable).toBe(0)
    expect(readSecret).not.toHaveBeenCalled()
  })

  it('counts expired, partitioned and undecryptable cookies and reads the rest', async () => {
    store([
      { host: 'example.com', name: 'good', value: 'INVENTED-1', key: FIXED },
      { host: 'example.com', name: 'old', value: 'x', key: FIXED, expires: NOW - 1 },
      { host: 'example.com', name: 'part', value: 'x', key: FIXED, partition: 'https://a.test' },
      { host: 'example.com', name: 'portal', value: '', encrypted: Buffer.from('v12abcdefghijk') },
      { host: 'example.com', name: 'other', value: 'x', key: chromiumKey('other'), prefix: 'v11' }
    ])
    expect(await read(['example.com'])).toMatchObject({
      cookies: [{ name: 'good' }],
      rejected: [{ line: 2, reason: 'expired' }],
      isolated: 1,
      undecryptable: 2
    })
  })

  it('reads every site when asked for every one, and counts what it left out of each', async () => {
    store([
      { host: 'example.com', name: 'a', value: 'x', key: FIXED },
      { host: 'example.org', name: 'b', value: 'x', key: FIXED },
      { host: 'login.example.org', name: 'c', value: 'x', key: FIXED, partition: 'https://a.test' }
    ])
    const { cookies, isolated } = await read('every')
    expect(cookies.map(({ name }) => name)).toEqual(['a', 'b'])
    expect(isolated).toBe(1)
    expect(await read(['example.org'])).toMatchObject({ cookies: [{ name: 'b' }], isolated: 1 })
  })

  it('asks for no key when only expired cookies need it', async () => {
    store([
      { host: 'example.com', name: 'good', value: 'INVENTED-1', key: FIXED },
      { host: 'example.com', name: 'old', value: 'x', key: KEYRING, prefix: 'v11', expires: NOW }
    ])
    const readSecret = giving()
    expect(await read(['example.com'], { readSecret })).toMatchObject({
      cookies: [{ name: 'good' }],
      rejected: [{ line: 2, reason: 'expired' }],
      undecryptable: 0
    })
    expect(readSecret).not.toHaveBeenCalled()
  })

  it('counts an encrypted value that is stored as text, and does not fail on it', async () => {
    store([{ host: 'example.com', name: 'a', value: 'x', key: FIXED }])
    const db = new Database(profile.cookieFile)
    db.exec("UPDATE cookies SET encrypted_value = 'v10 text'")
    db.close()
    expect(await read(['example.com'])).toMatchObject({ cookies: [], undecryptable: 1 })
  })

  it('refuses a value that was encrypted for another host', async () => {
    store([{ host: 'example.com', name: 'a', value: 'x', key: FIXED }])
    const moved = readFileSync(profile.cookieFile)
    const at = moved.indexOf('example.com')
    moved.write('example.net', at)
    writeFileSync(profile.cookieFile, moved)
    expect(await read(['example.net'])).toMatchObject({ cookies: [], undecryptable: 1 })
  })

  it('reads a table from before host hashes and partitions, and one in write-ahead mode', async () => {
    store([{ host: 'example.com', name: 'a', value: 'INVENTED-1', key: FIXED }], {
      version: 14,
      partitions: false,
      walMode: true
    })
    const { cookies } = await read(['example.com'])
    expect(cookies.map(({ value }) => value)).toEqual(['INVENTED-1'])
  })

  it('reads a value the browser kept as it is', async () => {
    store([{ host: 'example.com', name: 'a', value: 'INVENTED-plain' }])
    const { cookies } = await read(['example.com'])
    expect(cookies.map(({ value }) => value)).toEqual(['INVENTED-plain'])
  })

  it.each([
    ['v10', 'linux'],
    ['v11', 'linux']
  ] as const)('falls back to the empty secret for %s', async (prefix, platform) => {
    store([{ host: 'example.com', name: 'a', value: 'INVENTED-1', key: chromiumKey(''), prefix }])
    const { cookies } = await read(['example.com'], { platform })
    expect(cookies.map(({ value }) => value)).toEqual(['INVENTED-1'])
  })

  it.each([
    ['refused', 'KEY_REFUSED', 'darwin'],
    ['locked', 'KEYRING_LOCKED', 'linux']
  ] as const)('imports nothing when the key is %s', async (problem, expected, platform) => {
    store([
      { host: 'example.com', name: 'plain', value: 'INVENTED-1' },
      { host: 'example.com', name: 'a', value: 'x', key: KEYRING, prefix: 'v11' },
      { host: 'example.com', name: 'b', value: 'x', key: KEYCHAIN, prefix: 'v10' }
    ])
    await expect(read(['example.com'], { platform, readSecret: failing(problem) })).rejects.toEqual(
      code(expected)
    )
  })

  it.each([
    ['missing', 'KEY_MISSING'],
    ['unavailable', 'KEYRING_UNAVAILABLE']
  ] as const)('with the key %s, reads the fixed key cookies alone', async (problem, expected) => {
    store([
      { host: 'example.com', name: 'fixed', value: 'INVENTED-1', key: FIXED },
      { host: 'example.com', name: 'sealed', value: 'x', key: KEYRING, prefix: 'v11' },
      { host: 'example.org', name: 'sealed', value: 'x', key: KEYRING, prefix: 'v11' }
    ])
    const readSecret = failing(problem)
    expect(await read(['example.com'], { readSecret })).toMatchObject({
      cookies: [{ name: 'fixed' }],
      undecryptable: 1
    })
    await expect(read(['example.org'], { readSecret })).rejects.toEqual(code(expected))
  })

  it('refuses no site, and a site the profile does not have', async () => {
    store([{ host: 'example.com', name: 'a', value: 'x', key: FIXED }])
    await expect(read([])).rejects.toEqual(code('NO_SITE_PICKED'))
    await expect(read(['example.com', 'example.org'])).rejects.toEqual(code('SITE_UNKNOWN'))
  })

  it('refuses while the browser holds the profile, before it asks for the key', async () => {
    store([{ host: 'example.com', name: 'a', value: 'x', key: KEYRING, prefix: 'v11' }])
    const readSecret = giving()
    await expect(read(['example.com'], { inUse: () => true, readSecret })).rejects.toEqual(
      code('SOURCE_BROWSER_RUNNING')
    )
    expect(readSecret).not.toHaveBeenCalled()
  })

  it('clears the secret, and leaves the profile folder as it was', async () => {
    store([{ host: 'example.com', name: 'a', value: 'x', key: KEYRING, prefix: 'v11' }])
    const digest = (): string =>
      createHash('sha256').update(readFileSync(profile.cookieFile)).digest('hex')
    const before = digest()
    const secret = Buffer.from(KEYRING_SECRET)
    await read(['example.com'], { readSecret: async () => ({ secret }) })
    expect(secret.every((byte) => byte === 0)).toBe(true)
    expect(digest()).toBe(before)
    expect(readdirSync(join(dir, 'Default'))).toEqual(['Cookies'])
  })

  it('names no site, cookie or path in an error', async () => {
    store([{ host: 'example.com', name: 'cookie-name', value: 'x', key: KEYRING, prefix: 'v11' }])
    const err = await read(['example.com'], { readSecret: failing('missing') }).catch((e) => e)
    expect(err).toBeInstanceOf(BrowserImportError)
    expect(String(err)).not.toMatch(/example|cookie-name|birdbrain-chromium/)
    expect(err.cause).toBeUndefined()
  })
})
