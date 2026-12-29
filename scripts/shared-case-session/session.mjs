// The process behind a session: the websites, both desks, the chat, and the loopback server the
// command line talks to. A page in someone's browser can reach a loopback port, so that server
// answers only a request that carries the token and no Origin.

import { spawn } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { Buffer } from 'node:buffer'
import { existsSync } from 'node:fs'
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PEOPLE } from './lib/args.mjs'
import { createBudget } from './lib/budget.mjs'
import { compareCopies } from './lib/compare.mjs'
import { ANSWER, createSites } from './lib/sites.mjs'
import { Desk } from './desk.mjs'

const ROOT = resolve(import.meta.dirname, '../..')
export const INFO_FILE = join(tmpdir(), 'birdbrain-shared-case-session.json')
export const TOKEN_HEADER = 'x-birdbrain-session-token'
// The app syncs on a 60 s timer, so a check gives a difference one full round to go away.
const SETTLE_FOR_MS = 90_000

const listen = (server) =>
  new Promise((done, fail) => {
    server.once('error', fail)
    server.listen(0, '127.0.0.1', () => done(server.address().port))
  })

async function freePort() {
  const server = createServer()
  const port = await listen(server)
  await new Promise((done) => server.close(done))
  return port
}

// A display for each copy, so that each person has a clipboard and a mouse of their own.
function startDisplay(children) {
  return new Promise((done, fail) => {
    const args = ['-displayfd', '3', '-screen', '0', '1440x900x24', '-nolisten', 'tcp']
    const child = spawn('Xvfb', args, { stdio: ['ignore', 'ignore', 'ignore', 'pipe'] })
    children.push(child)
    child.once('error', () => fail(new Error('Xvfb is not installed; on Linux a session needs it')))
    child.once('exit', (code) => fail(new Error(`Xvfb stopped with ${code}`)))
    child.stdio[3].once('data', (data) => done(`:${String(data).trim()}`))
  })
}

async function readBody(req) {
  let body = ''
  for await (const chunk of req) body += chunk
  return JSON.parse(body)
}

export async function startSession({ limit }) {
  if (!existsSync(join(ROOT, 'out/main/index.js'))) {
    throw new Error('the app is not built: run pnpm build first')
  }
  if (existsSync(INFO_FILE)) {
    throw new Error(`a session is already running. Stop it, or delete ${INFO_FILE} if it is not`)
  }
  const dir = await mkdtemp(join(tmpdir(), 'birdbrain-session-'))
  const bridge = join(dir, 'bridge')
  const chat = join(dir, 'chat.txt')
  await mkdir(bridge)
  await writeFile(chat, '')
  const children = []
  const desks = {}
  const budgets = {}
  const seen = {}
  const token = randomBytes(32).toString('hex')
  let web
  let control

  async function stop() {
    await Promise.all(Object.values(desks).map((desk) => desk.close().catch(() => {})))
    for (const child of children) child.kill()
    web?.close()
    control?.close()
    await rm(INFO_FILE, { force: true })
  }

  async function check() {
    const until = Date.now() + SETTLE_FOR_MS
    for (;;) {
      const copies = await Promise.all(Object.values(desks).map((desk) => desk.holds()))
      const problems = compareCopies(...copies)
      if (problems.length === 0 || Date.now() > until || copies.some((copy) => copy.error)) {
        const counts = copies.map((copy) => ({
          name: copy.name,
          captures: copy.captures?.length,
          notes: copy.notes?.length,
          comments: copy.comments?.length,
          entries: copy.entries,
          commands: budgets[copy.name].used()
        }))
        return { problems, counts, answer: ANSWER }
      }
      await new Promise((done) => setTimeout(done, 5000))
    }
  }

  async function desk({ person, tool, args }) {
    if (tool === 'say') {
      const time = new Date().toISOString().slice(11, 19)
      await appendFile(chat, `[${time}] ${person}: ${args.join(' ')}\n`)
      return 'sent'
    }
    if (tool === 'chat') {
      const lines = (await readFile(chat, 'utf8')).split('\n').filter(Boolean)
      const unread = lines.slice(seen[person])
      seen[person] = lines.length
      return unread.join('\n') || 'nothing new'
    }
    if (tool === 'browse') return sites.text(args[0]) ?? 'there is no page at that address'
    const { allowed, note } = budgets[person].take()
    if (!allowed) throw new Error(note)
    const withNote = (text) => (note ? `${text}\n(${note})` : text)
    try {
      return withNote(await desks[person].run(tool, args))
    } catch (e) {
      throw new Error(withNote(e.message), { cause: e })
    }
  }

  const sitePort = await freePort()
  const sites = createSites({ port: sitePort })
  try {
    web = createServer((req, res) => {
      const html = sites.html(req.headers.host, req.url.split('?')[0])
      res.writeHead(html ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' })
      res.end(html ?? 'Not found')
    })
    web.listen(sitePort, '127.0.0.1')

    for (const [person, operatorName] of Object.entries(PEOPLE)) {
      const env = {
        BIRDBRAIN_CAPTURE_SERVER_PORT: String(await freePort()),
        BIRDBRAIN_E2E_ALLOW_LOOPBACK: '1',
        BIRDBRAIN_E2E_SHARING_BRIDGE: bridge,
        BIRDBRAIN_E2E_SHARING_OFF: '0',
        BIRDBRAIN_E2E_VPN: 'seen',
        BIRDBRAIN_WINDOW_SIZE: '1440x900',
        ...(process.platform === 'linux' ? { DISPLAY: await startDisplay(children) } : {})
      }
      desks[person] = new Desk({ person, operatorName, root: ROOT, dir, env })
      budgets[person] = createBudget(limit)
      seen[person] = 0
      await desks[person].open()
    }

    const commands = { desk, check, stop: async () => 'stopped' }
    control = createServer(async (req, res) => {
      const reply = (status, payload) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(payload))
      }
      const given = Buffer.from(String(req.headers[TOKEN_HEADER] ?? ''))
      const known = Buffer.from(token)
      if (req.headers.origin || given.length !== known.length || !timingSafeEqual(given, known)) {
        req.resume()
        return reply(403, { ok: false, error: 'forbidden' })
      }
      try {
        const request = await readBody(req)
        if (!Object.hasOwn(commands, request.command)) throw new Error('unknown command')
        reply(200, { ok: true, result: await commands[request.command](request) })
        if (request.command === 'stop') await stop()
      } catch (e) {
        reply(200, { ok: false, error: String(e?.message ?? e) })
      }
    })
    const port = await listen(control)
    await writeFile(INFO_FILE, JSON.stringify({ port, token, dir }), { mode: 0o600, flag: 'wx' })
  } catch (e) {
    await stop()
    throw e
  }
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, stop)
  return { dir, sites: sites.urls }
}
