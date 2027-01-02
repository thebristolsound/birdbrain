import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { spawnSync } from 'child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
// @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
import { buildKeyringHelper } from '../../../../../scripts/build-keyring-helper.mjs'
import type { ChromiumBrowser } from '@main/services/persona/browserImport/chromiumProfiles'
import { readBrowserSecret } from '@main/services/persona/browserImport/chromiumKey'

const app = vi.hoisted(() => ({ isPackaged: true }))
vi.mock('electron', () => ({ app }))

let dir: string

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'birdbrain-key-'))
})

afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('readBrowserSecret on macOS', () => {
  const read = (getSecret: () => Promise<number[] | null>, browser: ChromiumBrowser = 'chrome') => {
    const openKeychainEntry = vi.fn(async () => ({ getSecret }))
    const result = readBrowserSecret(browser, { platform: 'darwin', openKeychainEntry })
    return { result, openKeychainEntry }
  }

  it.each([
    ['chrome', 'Chrome'],
    ['chromium', 'Chromium'],
    ['brave', 'Brave'],
    ['edge', 'Microsoft Edge']
  ] as const)('reads the keychain item of %s, which is under %s', async (browser, account) => {
    const { result, openKeychainEntry } = read(async () => [104, 105], browser)
    expect(await result).toEqual({ secret: Buffer.from('hi') })
    expect(openKeychainEntry.mock.calls).toEqual([[`${account} Safe Storage`, account]])
  })

  it('tells a refused prompt from a missing item, and passes on no text of the error', async () => {
    expect(await read(async () => Promise.reject(new Error('secret text'))).result).toEqual({
      problem: 'refused'
    })
    expect(await read(async () => null).result).toEqual({ problem: 'missing' })
    expect(await read(async () => []).result).toEqual({ problem: 'missing' })
  })

  it('reads a library that does not load as no key store, not as a refused prompt', async () => {
    const openKeychainEntry = async (): Promise<never> => Promise.reject(new Error('no library'))
    expect(await readBrowserSecret('chrome', { platform: 'darwin', openKeychainEntry })).toEqual({
      problem: 'unavailable'
    })
  })
})

describe.skipIf(process.platform === 'win32')('readBrowserSecret on Linux', () => {
  function helper(script: string): string {
    const path = join(dir, 'helper')
    writeFileSync(path, `#!/bin/sh\n${script}\n`)
    chmodSync(path, 0o755)
    return path
  }

  it.each([
    ['chrome', 'chrome'],
    ['chromium', 'chromium'],
    ['brave', 'brave'],
    // Edge keeps its key under Chromium's name.
    ['edge', 'chromium']
  ] as const)('asks for the key of %s as %s', async (browser, application) => {
    const helperPath = helper('printf "key of %s" "$1"')
    expect(await readBrowserSecret(browser, { platform: 'linux', helperPath })).toEqual({
      secret: Buffer.from(`key of ${application}`)
    })
  })

  it.each([
    ['exit 2', 'missing'],
    ['exit 3', 'locked'],
    ['exit 4', 'unavailable'],
    ['exit 64', 'unavailable'],
    ['exit 0', 'unavailable'],
    ['printf partial; exit 4', 'unavailable']
  ])('reads %s as %s', async (script, problem) => {
    const helperPath = helper(script)
    expect(await readBrowserSecret('chrome', { platform: 'linux', helperPath })).toEqual({
      problem
    })
  })

  it('reads an unlock prompt that nobody answers as a locked keyring', async () => {
    const helperPath = helper('exec sleep 30')
    expect(
      await readBrowserSecret('chrome', { platform: 'linux', helperPath, helperTimeoutMs: 50 })
    ).toEqual({ problem: 'locked' })
  })

  it.each([
    ['resources', true],
    ['out/native', false]
  ])('runs the program from %s when packaged is %s', async (folder, packaged) => {
    const name = 'birdbrain-keyring-secret'
    for (const each of ['resources', 'out/native']) {
      mkdirSync(join(dir, each), { recursive: true })
      writeFileSync(join(dir, each, name), `#!/bin/sh\nprintf ${each}\n`, { mode: 0o755 })
    }
    const before = Object.getOwnPropertyDescriptor(process, 'resourcesPath')
    Object.defineProperty(process, 'resourcesPath', {
      value: join(dir, 'resources'),
      configurable: true
    })
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(dir)
    app.isPackaged = packaged
    try {
      expect(await readBrowserSecret('chrome', { platform: 'linux' })).toEqual({
        secret: Buffer.from(folder)
      })
    } finally {
      app.isPackaged = true
      cwd.mockRestore()
      if (before) Object.defineProperty(process, 'resourcesPath', before)
      else Reflect.deleteProperty(process, 'resourcesPath')
    }
  })

  it('has no key where the package carries no program', async () => {
    const helperPath = join(dir, 'absent')
    expect(await readBrowserSecret('chrome', { platform: 'linux', helperPath })).toEqual({
      problem: 'unavailable'
    })
  })
})

describe('the keyring program', () => {
  it('is built before each Linux package, and put where the app looks for it', () => {
    const { scripts, build } = JSON.parse(readFileSync('package.json', 'utf8')) as {
      scripts: Record<string, string>
      build: { linux: { extraResources: unknown[] } }
    }
    expect(scripts['build:keyring-helper']).toBe('node scripts/build-keyring-helper.mjs')
    for (const script of ['package', 'package:linux']) {
      const steps = scripts[script].split(' && ')
      const helper = steps.indexOf('pnpm build:keyring-helper')
      expect(helper).toBeGreaterThan(steps.indexOf('electron-vite build'))
      expect(helper).toBeLessThan(steps.findIndex((step) => step.startsWith('electron-builder')))
    }
    const name = 'birdbrain-keyring-secret'
    expect(build.linux.extraResources).toEqual([{ from: `out/native/${name}`, to: name }])
  })

  it('is built for x64 Linux alone', () => {
    expect(buildKeyringHelper({ platform: 'darwin', arch: 'x64', outDir: dir })).toBeNull()
    expect(buildKeyringHelper({ platform: 'linux', arch: 'arm64', outDir: dir })).toBeNull()
  })

  // Runs the program itself. No keyring answers at this address, whether or not the computer has
  // libsecret.
  it.runIf(process.platform === 'linux' && process.arch === 'x64')(
    'compiles, and prints nothing when it has no answer',
    () => {
      const program = buildKeyringHelper({ outDir: dir }) as string
      // GLib writes debug text to standard output under the second variable.
      const env = {
        DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(dir, 'no-bus')}`,
        G_MESSAGES_DEBUG: 'all'
      }
      const run = (...args: string[]) => {
        const { status, stdout, stderr } = spawnSync(program, args, { env, encoding: 'utf8' })
        return { status, stdout, stderr }
      }
      expect(run('chromium')).toEqual({ status: 4, stdout: '', stderr: '' })
      expect(run()).toEqual({ status: 64, stdout: '', stderr: '' })
      expect(run('')).toEqual({ status: 64, stdout: '', stderr: '' })
    }
  )
})
