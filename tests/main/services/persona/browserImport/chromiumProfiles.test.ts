import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { listChromiumProfiles } from '@main/services/persona/browserImport/chromiumProfiles'

let home: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'birdbrain-profiles-'))
})

afterEach(() => rmSync(home, { recursive: true, force: true }))

function touch(path: string, text = ''): string {
  const file = join(home, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
  return file
}

const localState = (profiles: Record<string, unknown>): string =>
  JSON.stringify({ profile: { info_cache: profiles } })

const list = (platform: NodeJS.Platform, env: Record<string, string> = {}) =>
  listChromiumProfiles({ platform, home, env })

describe('listChromiumProfiles', () => {
  it('lists each profile that has a cookie file, by the name the browser gives it', () => {
    touch(
      '.config/google-chrome/Local State',
      localState({
        Default: { name: 'Ada' },
        'Profile 1': { name: ' ' },
        'Profile 2': { name: 'Never used' }
      })
    )
    const first = touch('.config/google-chrome/Default/Cookies')
    touch('.config/google-chrome/Profile 1/Cookies')
    const moved = touch('.config/google-chrome/Profile 1/Network/Cookies')
    const userDataDir = join(home, '.config/google-chrome')
    expect(list('linux')).toEqual([
      {
        browser: 'chrome',
        label: 'Google Chrome',
        userDataDir,
        folder: 'Default',
        name: 'Ada',
        cookieFile: first
      },
      {
        browser: 'chrome',
        label: 'Google Chrome',
        userDataDir,
        folder: 'Profile 1',
        name: 'Profile 1',
        cookieFile: moved
      }
    ])
  })

  it.each([
    [
      'linux',
      [
        '.config/google-chrome',
        '.config/chromium',
        '.config/BraveSoftware/Brave-Browser',
        '.config/microsoft-edge'
      ]
    ],
    [
      'darwin',
      [
        'Library/Application Support/Google/Chrome',
        'Library/Application Support/Chromium',
        'Library/Application Support/BraveSoftware/Brave-Browser',
        'Library/Application Support/Microsoft Edge'
      ]
    ]
  ] as const)('finds the four browsers on %s', (platform, folders) => {
    folders.forEach((folder) => touch(`${folder}/Default/Cookies`))
    expect(list(platform).map(({ browser, userDataDir }) => [browser, userDataDir])).toEqual(
      ['chrome', 'chromium', 'brave', 'edge'].map((browser, i) => [browser, join(home, folders[i])])
    )
  })

  it('lists none on Windows, and none where no browser is installed', () => {
    expect(list('linux')).toEqual([])
    touch('.config/google-chrome/Default/Cookies')
    touch('AppData/Local/Google/Chrome/User Data/Default/Network/Cookies')
    expect(list('win32')).toEqual([])
  })

  it('follows the folder the environment names, and no relative one', () => {
    touch('elsewhere/chromium/Default/Cookies')
    touch('elsewhere/microsoft-edge/Default/Cookies')
    touch('chrome-only/chromium/Default/Cookies')
    const found = (env: Record<string, string>) =>
      list('linux', env).map(({ userDataDir }) => userDataDir)
    const elsewhere = join(home, 'elsewhere')
    expect(found({ XDG_CONFIG_HOME: elsewhere })).toEqual([
      join(elsewhere, 'chromium'),
      join(elsewhere, 'microsoft-edge')
    ])
    expect(
      found({ XDG_CONFIG_HOME: elsewhere, CHROME_CONFIG_HOME: join(home, 'chrome-only') })
    ).toEqual([join(home, 'chrome-only/chromium'), join(elsewhere, 'microsoft-edge')])
    expect(found({ XDG_CONFIG_HOME: 'elsewhere' })).toEqual([])
  })

  it.each([
    ['absent', undefined],
    ['not JSON', '{'],
    ['without a profile list', '{"profile":{"info_cache":[]}}'],
    ['naming folders outside the browser', localState({ '../other': { name: 'x' }, '..': {} })]
  ])('reads Default alone when the browser’s list is %s', (_, text) => {
    touch('.config/chromium/Default/Cookies')
    touch('.config/other/Cookies')
    if (text !== undefined) touch('.config/chromium/Local State', text)
    expect(list('linux').map(({ folder, name }) => [folder, name])).toEqual([
      ['Default', 'Default']
    ])
  })
})
