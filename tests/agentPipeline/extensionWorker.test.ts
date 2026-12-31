import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
// @ts-expect-error - local script has no declarations
import * as worker from '../../scripts/agent-pipeline/extension-worker.mjs'

const { main, serve, withOverrides } = worker
const table = { '/api/status': { running: true, theme: 'dark' }, '/api/captures': { status: 'ok' } }
const closers: (() => void)[] = []
afterEach(() => closers.splice(0).forEach((close) => close()))

async function standIn(answers: object, offline = false) {
  const server = await serve(answers, offline, null)
  closers.push(() => server.close())
  return { server, url: (path: string) => `http://127.0.0.1:${server.port}${path}` }
}

function temp() {
  const dir = mkdtempSync(join(tmpdir(), 'extension-shots-'))
  closers.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

describe('extension screenshot stand-in', () => {
  it('merges an override over the default answer and leaves the default table alone', () => {
    const changed = withOverrides(table, ['/api/status={"theme":"light"}', '/api/captures=500'])
    expect(changed).toEqual({
      '/api/status': { running: true, theme: 'light' },
      '/api/captures': 500
    })
    expect(table['/api/status'].theme).toBe('dark')
  })

  it('merges over the default answer when a scenario had already held the route', () => {
    const changed = withOverrides(table, ['/api/captures=hold', '/api/captures={"hash":"b"}'])
    expect(changed['/api/captures']).toEqual({ status: 'ok', hash: 'b' })
  })

  it.each([
    '/api/capture=hold',
    '/api/captures',
    '/api/captures=',
    '/api/captures=null',
    '/api/captures=200',
    '/api/captures=[]'
  ])('refuses the override %s', (override) => {
    expect(() => withOverrides(table, [override])).toThrow()
  })

  it('answers from the table, and records a route it has no answer for', async () => {
    const { server, url } = await standIn({ ...table, '/api/captures': 403 })
    expect(await (await fetch(url('/api/status?includeCases=0'))).json()).toEqual(
      table['/api/status']
    )
    expect((await fetch(url('/api/captures'), { method: 'POST', body: 'x' })).status).toBe(403)
    expect(server.unknown).toEqual([])
    expect((await fetch(url('/api/new-route'))).status).toBe(404)
    expect(server.unknown).toEqual(['GET /api/new-route'])
  })

  it('answers nothing under /api/ when offline or dropped, and holds a held route', async () => {
    const offline = await standIn(table, true)
    await expect(fetch(offline.url('/api/status'))).rejects.toThrow()
    const { server, url } = await standIn({ '/api/status': 'drop', '/api/captures': 'hold' })
    await expect(fetch(url('/api/status'))).rejects.toThrow()
    const signal = AbortSignal.timeout(200)
    const held = expect(fetch(url('/api/captures'), { signal })).rejects.toThrow()
    await server.waitFor('/api/captures')
    await held
  })

  it('counts an answer as used only when it was asked for after it was installed', async () => {
    const { server, url } = await standIn(table)
    const overrides = ['/api/status={"theme":"light"}', '/api/captures=500']
    await fetch(url('/api/status'))
    await fetch(url('/api/captures'))
    expect(server.unused(overrides)).toEqual([])
    server.override(withOverrides(table, overrides))
    expect(server.unused(overrides)).toEqual(['/api/status', '/api/captures'])
    expect(await (await fetch(url('/api/status'))).json()).toEqual({
      running: true,
      theme: 'light'
    })
    expect(server.unused(overrides)).toEqual(['/api/captures'])
  })

  it('refuses a run with no scenario, an unknown one, a path for a label or no build', async () => {
    const dir = temp()
    const run = (...args: string[]) => main(['--repo', dir, '--output', dir, ...args])
    await expect(run('--label', 'before')).rejects.toThrow('usage')
    await expect(run('--label', 'before', 'toast')).rejects.toThrow('usage')
    await expect(run('--label', '../before', 'popup')).rejects.toThrow('usage')
    await expect(run('--label', 'before', 'popup')).rejects.toThrow('run pnpm build:extension')
    expect(readdirSync(dir)).toEqual([])
  })

  it('refuses an unknown theme, no output folder and an answer it cannot give', async () => {
    const dir = temp()
    const run = (...args: string[]) => main(['--repo', dir, '--label', 'before', ...args])
    const output = ['--output', dir]
    await expect(run('popup')).rejects.toThrow('usage')
    await expect(run(...output, '--theme', 'blue', 'popup')).rejects.toThrow('usage')
    const answer = [...output, '--answer', '/api/capture=hold']
    await expect(run(...answer, 'menu-capture')).rejects.toThrow('names no route')
    const status = [...output, '--answer', '/api/status=500']
    await expect(run(...status, 'menu-capture', 'popup')).rejects.toThrow(
      '--answer cannot change popup: it shows the app closed'
    )
  })

  it.each(['background.js', 'content.js', 'manifest.json'])(
    'refuses a build with no %s',
    async (missing) => {
      const dir = temp()
      const dist = join(dir, 'extension/dist')
      mkdirSync(dist, { recursive: true })
      for (const file of ['background.js', 'content.js', 'manifest.json']) {
        if (file !== missing) writeFileSync(join(dist, file), '')
      }
      const run = main(['--repo', dir, '--output', dir, '--label', 'before', 'popup'])
      await expect(run).rejects.toThrow(`${missing} is missing`)
    }
  )
})

// A tree whose Playwright is the module text given, so what the tool does around the browser can be
// checked without one. TMPDIR is a folder of the tree's own, which a run must leave empty.
function fakeTree(playwright: string) {
  const tree = temp()
  const files = {
    'package.json': '{}',
    'node_modules/@playwright/test/index.js': playwright,
    'extension/dist/background.js': '',
    'extension/dist/content.js': '',
    'extension/dist/manifest.json': '{"host_permissions":[]}'
  }
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(tree, name, '..'), { recursive: true })
    writeFileSync(join(tree, name), text)
  }
  const [output, scratch] = ['output', 'scratch'].map((name) => join(tree, name))
  mkdirSync(scratch)
  const args = ['--repo', tree, '--output', output, '--label', 'after']
  return { args, output, scratch }
}

const fakeBrowser = ({ seen = true, close = '' }) => `
  const locator = { waitFor() {}, dblclick() {}, isVisible: async () => ${seen} }
  const page = {
    setViewportSize() {}, goto() {}, evaluate() {}, close() {}, addInitScript() {},
    getByRole: () => locator, locator: () => locator, screenshot: async () => 'image'
  }
  const worker = { url: () => 'chrome-extension://id/background.js', evaluate: async () => ${seen} }
  const context = {
    serviceWorkers: () => [worker], newPage: async () => page, close: async () => { ${close} }
  }
  exports.chromium = { launchPersistentContext: async () => context }`

describe('extension screenshot run', () => {
  afterEach(() => vi.unstubAllEnvs())

  it.each([
    ['a state that is gone once the shot is taken', 'options', 'options was gone before its shot'],
    ['a bar that did not show', 'selection-bar', 'the selection bar did not show']
  ])('writes no image of %s', async (_, scenario, message) => {
    const { args, output, scratch } = fakeTree(fakeBrowser({ seen: false }))
    vi.stubEnv('TMPDIR', scratch)
    await expect(main([...args, scenario])).rejects.toThrow(message)
    expect(readdirSync(output)).toEqual([])
  })

  it('writes no image when the scenario never asks for the changed answer', async () => {
    const { args, output } = fakeTree(fakeBrowser({}))
    const run = main([...args, '--answer', '/api/captures=500', 'popup-connected'])
    await expect(run).rejects.toThrow('--answer /api/captures had no effect')
    expect(readdirSync(output)).toEqual([])
  })

  it('writes the image, and leaves no temporary folder when the browser fails to close', async () => {
    const { args, output, scratch } = fakeTree(fakeBrowser({ close: 'throw Error("stuck")' }))
    vi.stubEnv('TMPDIR', scratch)
    await expect(main([...args, 'options'])).rejects.toThrow('stuck')
    expect(readdirSync(output)).toEqual(['options-after.png'])
    expect(readdirSync(scratch)).toEqual([])
  })

  it('leaves no temporary folder when the build cannot be read', async () => {
    const { args, scratch } = fakeTree(fakeBrowser({}))
    writeFileSync(join(args[1], 'extension/dist/manifest.json'), '')
    vi.stubEnv('TMPDIR', scratch)
    await expect(main([...args, 'options'])).rejects.toThrow('JSON')
    expect(readdirSync(scratch)).toEqual([])
  })

  it('leaves no temporary folder when Playwright ends the process, as on Ctrl+C', () => {
    const { args, scratch } = fakeTree(
      'exports.chromium = { launchPersistentContext: () => process.exit(130) }'
    )
    const file = resolve('scripts/agent-pipeline/extension-worker.mjs')
    const env = { ...process.env, TMPDIR: scratch }
    const run = spawnSync(process.execPath, [file, ...args, 'options'], { env, encoding: 'utf8' })
    expect({ status: run.status, left: readdirSync(scratch) }).toEqual({ status: 130, left: [] })
  })
})

// Needs Chromium and `pnpm build:extension`, so it runs by hand like the other pipeline probes.
describe.skipIf(process.env.BIRDBRAIN_PIPELINE_PROBES !== '1')('extension scenarios', () => {
  const repo = resolve('.')
  const run = (from: string, output: string, ...args: string[]) =>
    main(['--repo', from, '--output', output, '--label', 'after', ...args])

  it.each(['/api/tags/apply=hold', '/api/captures/lookup=500'])(
    'shoots a tag stopped by %s',
    async (answer) => {
      const dir = temp()
      await run(repo, dir, '--answer', answer, 'selection-tag')
      expect(readdirSync(dir)).toEqual(['selection-tag-after.png'])
    },
    60_000
  )

  it('removes the last image and refuses an answer the tag never asked for', async () => {
    const dir = temp()
    writeFileSync(join(dir, 'selection-tag-after.png'), '')
    const unused = ['--answer', '/api/status={"running":false}']
    unused.push('--answer', '/api/selectors/active=500')
    await expect(run(repo, dir, ...unused, 'selection-tag')).rejects.toThrow(
      '--answer /api/selectors/active had no effect'
    )
    expect(readdirSync(dir)).toEqual([])
  }, 60_000)

  it('writes no image when the extension does not accept the stand-in, and so shows no bar', async () => {
    // Without the shared module the stand-in names no version, as an app from before pairing.
    const tree = temp()
    cpSync(join(repo, 'extension/dist'), join(tree, 'extension/dist'), { recursive: true })
    symlinkSync(join(repo, 'node_modules'), join(tree, 'node_modules'))
    writeFileSync(join(tree, 'package.json'), '{}')
    const dir = temp()
    await expect(run(tree, dir, 'selection-bar')).rejects.toThrow('did not show')
    expect(readdirSync(dir)).toEqual([])
  }, 60_000)
})
