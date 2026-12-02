// The only way out of the sandbox (sandbox.sh): an HTTP CONNECT proxy on a unix socket, which
// reaches the hosts a cycle needs and no other. The sandbox has a network of its own with
// nothing on it, so this machine's own ports, the local network and the tailnet are not there.
//
// Usage: node egress-proxy.mjs <socket path>, with a pipe on stdin. It ends when the pipe does,
// so it never outlives the process that started it.
import { createServer } from 'node:http'
import { connect } from 'node:net'

export const ALLOWED_HOSTS = [
  'api.anthropic.com',
  'github.com',
  'api.github.com',
  'uploads.github.com',
  'codeload.github.com',
  'raw.githubusercontent.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'registry.npmjs.org',
  'nodejs.org',
  'electronjs.org',
  'www.electronjs.org',
  'artifacts.electronjs.org'
]

// The host and port of a CONNECT target, or null for one this proxy does not reach.
export function allowedTarget(target) {
  const [, host, port] = /^([A-Za-z0-9.-]+):(\d+)$/.exec(target ?? '') ?? []
  if (port !== '443' || !ALLOWED_HOSTS.includes(host.toLowerCase())) return null
  return { host: host.toLowerCase(), port: 443 }
}

// What the log of refusals says of a target, which the command in the sandbox chose.
export function describeTarget(target) {
  return /^[A-Za-z0-9.-]{1,80}:\d{1,5}$/.test(target ?? '') ? target : 'not a host and a port'
}

// A connection that never answers is closed, so that the client tries another: on 2026-12-01
// three of a package install's connections to the registry sent their first bytes, got nothing
// back and held it for ten minutes.
const ANSWER_WITHIN_MS = 20_000

export function startProxy(dial = connect, answerWithin = ANSWER_WITHIN_MS) {
  const server = createServer((_request, response) => {
    response.writeHead(403).end('The dispatch sandbox passes HTTPS to listed hosts only\n')
  })
  server.on('connect', (request, client, head) => {
    client.on('error', () => client.destroy())
    const target = allowedTarget(request.url)
    if (target === null) {
      console.error(`refused: ${describeTarget(request.url)}`)
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n')
      return
    }
    const upstream = dial(target.port, target.host, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      upstream.write(head)
      upstream.pipe(client)
      client.pipe(upstream)
    })
    upstream.setTimeout(answerWithin, () => upstream.destroy(new Error('no answer')))
    upstream.once('data', () => upstream.setTimeout(0))
    // The pipes end each side after its last byte; destroying here would drop what is still queued.
    upstream.on('error', () => client.destroy())
    client.on('close', () => upstream.destroy())
  })
  return server
}

if (import.meta.main) {
  const server = startProxy()
  // With no path, listen() would take a port on every interface.
  if (!process.argv[2]) {
    console.error('egress-proxy: no socket path to listen on')
    process.exit(1)
  }
  server.listen(process.argv[2])
  process.stdin.resume()
  process.stdin.on('end', () => process.exit(0))
}
