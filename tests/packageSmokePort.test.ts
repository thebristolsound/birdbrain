import { createServer as createHttpServer, type RequestListener } from 'http'
import { createServer, type AddressInfo, type Server, type Socket } from 'net'
import { afterEach, expect, it } from 'vitest'
// @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
import { readStatus } from '../scripts/package-smoke-port.mjs'

let server: Server
let sockets: Socket[]

afterEach(() => close())

async function close() {
  for (const socket of sockets) socket.destroy()
  await new Promise((resolve) => server.close(resolve))
}

async function listen(started: Server) {
  server = started
  sockets = []
  started.on('connection', (socket) => sockets.push(socket))
  await new Promise<void>((resolve) => started.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(started.address() as AddressInfo).port}/api/status`
}

const http = (listener: RequestListener) => listen(createHttpServer(listener))

it('returns the status the server answers with', async () => {
  const url = await http((_req, res) => res.end('{"version":"1.0.0"}'))
  expect(await readStatus(url, 5_000)).toEqual({ version: '1.0.0' })
})

it('answers null when nothing holds the port', async () => {
  const url = await http((_req, res) => res.end())
  await close()
  expect(await readStatus(url, 5_000)).toBeNull()
})

it.each([401, 404, 500])('does not call a port free whose server answers %i', async (code) => {
  const url = await http((_req, res) => res.writeHead(code).end('{}'))
  expect(await readStatus(url, 5_000)).toBe(false)
})

it('does not call a port free whose server answers with something else than JSON', async () => {
  const url = await http((_req, res) => res.end('<h1>Another program</h1>'))
  expect(await readStatus(url, 5_000)).toBe(false)
})

it('does not call a port free whose server does not speak HTTP', async () => {
  const url = await listen(createServer((socket) => socket.end('hello\n')))
  expect(await readStatus(url, 5_000)).toBe(false)
})

it('does not call a port free whose server never answers', async () => {
  const url = await listen(createServer())
  expect(await readStatus(url, 100)).toBe(false)
})
