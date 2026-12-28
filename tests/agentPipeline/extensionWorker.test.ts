import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

  it('refuses a run with no scenario, an unknown one, a path for a label or no build', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'extension-shots-'))
    closers.push(() => rmSync(dir, { recursive: true, force: true }))
    const run = (...args: string[]) => main(['--repo', dir, '--output', dir, ...args])
    await expect(run('--label', 'before')).rejects.toThrow('usage')
    await expect(run('--label', 'before', 'toast')).rejects.toThrow('usage')
    await expect(run('--label', '../before', 'popup')).rejects.toThrow('usage')
    await expect(run('--label', 'before', 'popup')).rejects.toThrow('run pnpm build:extension')
    expect(readdirSync(dir)).toEqual([])
  })
})
