import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { FirefoxCookieFixture } from '../../../../helpers/firefoxCookieStore'
import { writeFirefoxCookies, writeProfilesIni } from '../../../../helpers/firefoxCookieStore'
import type {
  BrowserImportCode,
  PickedSites
} from '@main/services/persona/browserImport/cookieStore'
import { chromiumKey, writeChromiumCookies } from '../../../../helpers/chromiumCookieStore'
import { withCookieStore } from '@main/services/persona/browserImport/cookieStore'
import {
  BrowserImportError,
  listBrowserProfiles,
  listBrowserSites,
  readBrowserCookies
} from '@main/services/persona/browserImport'

vi.mock('electron', () => ({ app: { isPackaged: false } }))

const NOW = 1_800_000_000
const LATER = NOW + 86_400
const LATER_MS = LATER * 1000

let home: string
let folder: string
let file: string
let profileId: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'birdbrain-firefox-'))
  folder = join(home, '.mozilla/firefox')
  file = join(folder, 'abcd.default', 'cookies.sqlite')
  writeProfilesIni(folder, [['abcd.default', 'Ada']])
})

afterEach(() => rmSync(home, { recursive: true, force: true }))

const deps = () => ({ platform: 'linux', home, env: {} }) as const

function store(cookies: FirefoxCookieFixture[], version?: number): void {
  writeFirefoxCookies(file, cookies, version)
  const [profile] = listBrowserProfiles(deps())
  profileId = profile.id
}

const sites = () => listBrowserSites(profileId, deps())
const read = (picked: PickedSites) => readBrowserCookies(profileId, picked, NOW, deps())

const code = (expected: BrowserImportCode) =>
  expect.objectContaining({ name: 'BrowserImportError', code: expected })

const cookie = (host: string, name = 'sid'): FirefoxCookieFixture => ({
  host,
  name,
  expiry: LATER_MS
})

describe('listBrowserProfiles', () => {
  it('names a profile without its path', () => {
    store([])
    expect(listBrowserProfiles(deps())).toEqual([
      {
        id: expect.stringMatching(/^[0-9a-f]{32}$/),
        browser: 'firefox',
        label: 'Firefox',
        name: 'Ada'
      }
    ])
  })
})

describe('listBrowserSites', () => {
  it('groups hosts by registrable domain and counts the cookies an import could take', () => {
    store([
      cookie('accounts.example.com'),
      cookie('.example.com'),
      cookie('www.example.co.uk'),
      cookie('192.0.2.7'),
      cookie('localhost'),
      { ...cookie('.example.com', 'contained'), originAttributes: '^userContextId=2' },
      { ...cookie('tracker.example.net'), originAttributes: '^partitionKey=%28https%2Ca.test%29' }
    ])
    expect(sites()).toEqual([
      { site: '192.0.2.7', cookies: 1 },
      { site: 'example.co.uk', cookies: 1 },
      { site: 'example.com', cookies: 2 },
      { site: 'localhost', cookies: 1 }
    ])
  })

  it('refuses a profile it did not list', () => {
    store([cookie('example.com')])
    expect(() => listBrowserSites('made-up', deps())).toThrow(code('SOURCE_PROFILE_UNKNOWN'))
    expect(() => listBrowserSites(folder, deps())).toThrow(code('SOURCE_PROFILE_UNKNOWN'))
  })

  it.each([
    ['is empty', ''],
    ['is encrypted or damaged', 'x'.repeat(4096)]
  ])('refuses a database that %s, and never reads it as no sites', (_, content) => {
    store([cookie('example.com')])
    writeFileSync(file, content)
    expect(sites).toThrow(code('COOKIE_STORE_UNREADABLE'))
  })

  it('refuses a database too large to hold in memory', () => {
    store([cookie('example.com')])
    // Sparse, so the added length takes no space on the disk.
    truncateSync(file, 1024 * 1024)
    expect(sites()).toHaveLength(1)
    truncateSync(file, 257 * 1024 * 1024)
    expect(sites).toThrow(code('COOKIE_STORE_UNREADABLE'))
  })

  it.each(['-wal', '-journal'])('refuses a database with an unfinished change in %s', (end) => {
    store([cookie('example.com')])
    writeFileSync(file + end, '')
    expect(sites()).toHaveLength(1)
    writeFileSync(file + end, 'pending')
    expect(sites).toThrow(code('COOKIE_STORE_UNREADABLE'))
  })

  it.each([
    ['is open', [true]],
    ['opens during the read', [false, true]],
    ['closes during the read', [true, false]]
  ])('refuses when the browser %s', (_, answers) => {
    store([cookie('example.com')])
    const inUse = vi.fn(() => answers.shift() ?? false)
    const look = vi.fn()
    expect(() => withCookieStore({ cookieFile: file, inUse }, look)).toThrow(
      code('SOURCE_BROWSER_RUNNING')
    )
    expect(look).not.toHaveBeenCalled()
  })
})

describe('readBrowserCookies', () => {
  it('reads the picked cookies, field by field', async () => {
    store([
      {
        host: '.example.com',
        name: 'wide',
        value: 'INVENTED-1',
        path: '/app',
        expiry: LATER_MS + 999,
        secure: true,
        httpOnly: true,
        sameSite: 1
      },
      { host: 'accounts.example.com', name: 'narrow', value: 'INVENTED-é', expiry: LATER_MS }
    ])
    expect(await read(['example.com'])).toEqual({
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
          expirationDate: LATER,
          sameSite: 'unspecified'
        }
      ],
      rejected: [],
      isolated: 0,
      undecryptable: 0
    })
  })

  // An expired cookie is counted when it is read, so one of the other sites would show.
  it('loads no row of a site that was not picked', async () => {
    store([
      cookie('example.com', 'picked'),
      { ...cookie('example.org'), expiry: 1 },
      { ...cookie('notexample.com'), expiry: 1 },
      { ...cookie('.example.com.example.net'), expiry: 1 },
      { ...cookie('example.org', 'c'), originAttributes: '^userContextId=2' }
    ])
    const { cookies, rejected, isolated } = await read(['example.com'])
    expect(cookies.map(({ name }) => name)).toEqual(['picked'])
    expect({ rejected, isolated }).toEqual({ rejected: [], isolated: 0 })
  })

  it('leaves out container and partitioned cookies and expired ones, and counts them', async () => {
    store([
      cookie('example.com', 'good'),
      { ...cookie('example.com', 'old'), expiry: NOW * 1000 },
      { ...cookie('example.com', 'container'), originAttributes: '^userContextId=2' },
      { ...cookie('example.com', 'parted'), originAttributes: '^partitionKey=%28https%2Ca.b%29' }
    ])
    expect(await read(['example.com'])).toMatchObject({
      cookies: [{ name: 'good' }],
      rejected: [{ line: 2, reason: 'expired' }],
      isolated: 2
    })
  })

  // A sign-in kept in a container is often on another host of the site than the ordinary cookies.
  it.each([[['example.com']], ['every' as const]])(
    'counts isolated cookies on a host that has no other, for %j',
    async (picked) => {
      store([
        cookie('.example.com'),
        { ...cookie('accounts.example.com'), originAttributes: '^userContextId=2' },
        { ...cookie('mail.example.com'), originAttributes: '^userContextId=3' }
      ])
      expect(await read(picked)).toMatchObject({ cookies: [{ name: 'sid' }], isolated: 2 })
    }
  )

  it.each([
    [14, LATER],
    [15, LATER],
    [16, LATER_MS],
    [17, LATER_MS]
  ])('reads the expiry of a version %i database', async (version, expiry) => {
    store([{ host: 'example.com', name: 'a', expiry }], version)
    expect(
      (await read(['example.com'])).cookies.map(({ expirationDate }) => expirationDate)
    ).toEqual([LATER])
  })

  it.each([
    [17, 0, undefined, 'no_restriction'],
    [17, 1, undefined, 'lax'],
    [17, 2, undefined, 'strict'],
    [17, 256, undefined, 'unspecified'],
    [17, 9, undefined, 'unspecified'],
    [17, null, undefined, 'unspecified'],
    // Version 14 stores a cookie with no SameSite as 0 and 0, or as 1 beside a raw 0.
    [14, 0, 0, 'unspecified'],
    [14, 1, 0, 'unspecified'],
    [14, 1, 1, 'lax'],
    [14, 2, 2, 'strict'],
    [9, 0, undefined, 'unspecified'],
    [9, 2, undefined, 'strict']
  ] as const)(
    'reads version %i SameSite %s with raw %s as %s',
    async (version, sameSite, rawSameSite, expected) => {
      store([{ host: 'example.com', name: 'a', expiry: LATER_MS, sameSite, rawSameSite }], version)
      expect((await read(['example.com'])).cookies.map((entry) => entry.sameSite)).toEqual([
        expected
      ])
    }
  )

  it('reads every site when asked for every one', async () => {
    store([cookie('example.com'), cookie('example.org')])
    expect((await read('every')).cookies.map(({ domain }) => domain)).toEqual([
      'example.com',
      'example.org'
    ])
  })

  it('refuses no site, and a site the profile does not have', async () => {
    store([cookie('example.com')])
    await expect(read([])).rejects.toEqual(code('NO_SITE_PICKED'))
    await expect(read(['example.com', 'example.org'])).rejects.toEqual(code('SITE_UNKNOWN'))
    await expect(read(['www.example.com'])).rejects.toEqual(code('SITE_UNKNOWN'))
  })

  it('leaves the profile folder as it was', async () => {
    store([cookie('example.com')])
    const digest = (): string => createHash('sha256').update(readFileSync(file)).digest('hex')
    const before = digest()
    await read(['example.com'])
    expect(digest()).toBe(before)
    expect(readdirSync(join(folder, 'abcd.default'))).toEqual(['cookies.sqlite'])
  })

  it('names no site, cookie or path in an error', async () => {
    store([cookie('example.com', 'cookie-name')])
    let error: unknown
    try {
      await read(['example.org'])
    } catch (err) {
      error = err
    }
    expect(error).toBeInstanceOf(BrowserImportError)
    expect(String(error)).not.toMatch(/example|cookie-name|birdbrain-firefox/)
    expect((error as Error).cause).toBeUndefined()
  })
})

describe('a Chromium browser beside Firefox', () => {
  it('is listed after it, and its cookies are read with its own key', async () => {
    store([cookie('example.org')])
    const secret = 'invented-keyring-secret'
    writeChromiumCookies(join(home, '.config/google-chrome/Default/Cookies'), [
      {
        host: 'example.com',
        name: 'sealed',
        value: 'INVENTED',
        key: chromiumKey(secret),
        prefix: 'v11'
      }
    ])
    const [firefox, chrome, ...rest] = listBrowserProfiles(deps())
    expect(rest).toEqual([])
    expect(firefox.browser).toBe('firefox')
    expect(chrome).toEqual({
      id: expect.stringMatching(/^[0-9a-f]{32}$/),
      browser: 'chrome',
      label: 'Google Chrome',
      name: 'Default'
    })
    expect(listBrowserSites(chrome.id, deps())).toEqual([{ site: 'example.com', cookies: 1 }])
    const readSecret = vi.fn(async () => ({ secret: Buffer.from(secret) }))
    const { cookies } = await readBrowserCookies(chrome.id, 'every', NOW, { ...deps(), readSecret })
    expect(cookies.map(({ name, value }) => [name, value])).toEqual([['sealed', 'INVENTED']])
    expect(readSecret).toHaveBeenCalledExactlyOnceWith('chrome')
  })

  it('tells two profiles of one name apart by their folders', () => {
    const userDataDir = join(home, '.config/google-chrome')
    const names = { Default: 'Work', 'Profile 1': 'Work', 'Profile 2': 'Ada' }
    for (const folder of Object.keys(names)) {
      writeChromiumCookies(join(userDataDir, folder, 'Cookies'), [])
    }
    const info_cache = Object.fromEntries(
      Object.entries(names).map(([folder, name]) => [folder, { name }])
    )
    writeFileSync(join(userDataDir, 'Local State'), JSON.stringify({ profile: { info_cache } }))
    store([])
    expect(listBrowserProfiles(deps()).map(({ label, name }) => [label, name])).toEqual([
      ['Firefox', 'Ada'],
      ['Google Chrome', 'Work (Default)'],
      ['Google Chrome', 'Work (Profile 1)'],
      ['Google Chrome', 'Ada']
    ])
  })
})
