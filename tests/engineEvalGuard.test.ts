import { spawn } from 'child_process'
import { createSocket } from 'dgram'
import * as dns from 'dns'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { Agent, createServer, request } from 'http'
import { connect, createServer as createNetServer, type ListenOptions } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Worker } from 'worker_threads'
import { chromiumAttempts, guarded, watchNode } from '../scripts/engine-eval/networkGuard'

// Electron's own interfaces do not exist under the test runtime. This one writes a log that holds
// what a test puts in `events`, and the guard's probe when the log is running.
const chromium = vi.hoisted(() => ({ file: '', events: [] as object[], blind: false }))
vi.mock('electron', () => ({
  net: {
    resolveHost: async (host: string) => {
      if (!chromium.blind) chromium.events.push({ params: { host: `${host}:0` } })
      throw new Error('not resolved')
    }
  },
  netLog: {
    startLogging: async (file: string) => {
      Object.assign(chromium, { file, events: [] })
    },
    stopLogging: async () => {
      writeFileSync(chromium.file, JSON.stringify({ events: chromium.events }))
    }
  }
}))

const CLOSED_PORT = 4

function connectOnce(options: { port: number; host: string } | { path: string }): Promise<void> {
  return new Promise((resolve) => {
    connect(options)
      .on('error', () => {})
      .on('close', () => resolve())
  })
}

function listenOnce(options: ListenOptions): Promise<void> {
  return new Promise((resolve) => {
    const server = createNetServer().listen(options, () => server.close(() => resolve()))
  })
}

const localPort = { port: CLOSED_PORT, host: '127.0.0.1' }

describe('watchNode', () => {
  const attemptsOf = async (task: () => unknown): Promise<string[]> => {
    const watch = watchNode()
    try {
      await task()
      return watch.take()
    } finally {
      watch.disable()
    }
  }

  it('records nothing while nothing is tried', async () => {
    expect(await attemptsOf(() => new Promise((resolve) => setTimeout(resolve, 5)))).toEqual([])
  })

  it('records a connection attempt to a closed local port and a lookup of localhost', async () => {
    expect(await attemptsOf(() => connectOnce(localPort))).toEqual([
      'node TCPCONNECTWRAP 127.0.0.1 4'
    ])
    expect(await attemptsOf(() => dns.promises.lookup('localhost'))).toEqual([
      'node GETADDRINFOREQWRAP localhost'
    ])
  })

  it('records neither once it is removed', async () => {
    const watch = watchNode()
    watch.disable()
    await connectOnce(localPort)
    await dns.promises.lookup('localhost')
    // It does not see the one handle `take()` makes for its own check either.
    expect(watch.take).toThrow('does not see')
  })

  it('records every other way out of the process that Node has', async () => {
    const resolver = new dns.promises.Resolver({ timeout: 100, tries: 1 })
    resolver.setServers([`127.0.0.1:${CLOSED_PORT}`])
    const ways: [string, () => unknown][] = [
      ['TCPCONNECTWRAP', () => fetch(`http://127.0.0.1:${CLOSED_PORT}/`).catch(() => {})],
      [
        'TCPCONNECTWRAP',
        () =>
          new Promise((resolve) => {
            request({ host: '127.0.0.1', port: CLOSED_PORT }).on('error', resolve).end()
          })
      ],
      ['QUERYWRAP', () => resolver.resolve4('a.example.com').catch(() => {})],
      ['GETNAMEINFOREQWRAP', () => dns.promises.lookupService('127.0.0.1', 80).catch(() => {})],
      ['UDPWRAP', () => createSocket('udp4').close()],
      ['TCPSERVERWRAP', () => listenOnce({ port: 0, host: '127.0.0.1' })],
      ['PIPESERVERWRAP', () => listenOnce({ path: join(tmpdir(), `engine-guard-${process.pid}`) })],
      ['PIPECONNECTWRAP', () => connectOnce({ path: join(tmpdir(), 'no-such-socket') })],
      [
        'PROCESSWRAP',
        () => new Promise((resolve) => spawn(process.execPath, ['--version']).on('close', resolve))
      ],
      ['WORKER', () => new Promise((resolve) => new Worker('', { eval: true }).on('exit', resolve))]
    ]
    for (const [type, way] of ways) {
      expect((await attemptsOf(way)).join('\n'), type).toContain(type)
    }
  })
})

describe('chromiumAttempts', () => {
  const probe = { params: { host: 'engine-eval-probe.localhost:0' } }

  it('gives each URL, host and address once, without the probe', () => {
    const url = 'http://a.example.com/'
    const events = [
      {},
      { params: { url } },
      { params: { url } },
      { params: { host: 'a.example.com', address: '192.0.2.1:80', port: 80 } },
      probe
    ]
    expect(chromiumAttempts(JSON.stringify({ events }))).toEqual([
      `chromium ${url}`,
      'chromium a.example.com',
      'chromium 192.0.2.1:80'
    ])
  })

  it('refuses a log without the probe, and a file that is no log', () => {
    expect(() => chromiumAttempts('{"events":[]}')).toThrow("does not see Chromium's requests")
    expect(() => chromiumAttempts('{"events":[')).toThrow()
    // A request for a host that only starts like the probe's is not the probe.
    const other = { params: { host: 'engine-eval-probe.localhost.example.com' } }
    expect(() => chromiumAttempts(JSON.stringify({ events: [other] }))).toThrow('does not see')
  })
})

it('the command loads the guard before anything else', () => {
  const entry = readFileSync(join(__dirname, '../scripts/engine-eval/build.ts'), 'utf-8')
  const [first] = [...entry.matchAll(/^import\b.*?'([^']+)'$/gms)]
  expect(first[1]).toBe('./networkGuard')
})

describe('guarded', () => {
  let dir: string
  let log: string
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'engine-guard-'))
    log = join(dir, 'network.json')
    chromium.blind = false
    // The guard answers for what was opened since the last task, the tests above included.
    await guarded(log, async () => {})
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('returns what the task returns, with what it tried on both interfaces', async () => {
    const quiet = await guarded(log, async () => 'done')
    expect(quiet).toEqual({ value: 'done', attempts: [] })
    const { attempts } = await guarded(log, async () => {
      chromium.events.push({ params: { url: 'http://a.example.com/' } })
      await connectOnce(localPort)
    })
    expect(attempts).toEqual(['node TCPCONNECTWRAP 127.0.0.1 4', 'chromium http://a.example.com/'])
    expect(existsSync(log)).toBe(false)
  })

  it('records a request the task did not wait for', async () => {
    const { attempts } = await guarded(log, async () => {
      setTimeout(() => void connectOnce(localPort), 5)
    })
    expect(attempts).toEqual(['node TCPCONNECTWRAP 127.0.0.1 4'])
  })

  it('records the connection opened before a task that the task sends its requests on', async () => {
    let answered = 0
    const server = createServer((_request, response) => {
      answered += 1
      response.end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as { port: number }
    const agent = new Agent({ keepAlive: true, maxSockets: 1 })
    const overAgent = (): Promise<unknown> =>
      new Promise((resolve, reject) => {
        const sent = request({ host: '127.0.0.1', port, agent }, (response) =>
          response.resume().on('end', () => resolve(sent.reusedSocket))
        )
        sent.on('error', reject).end()
      })
    const overFetch = async (): Promise<unknown> => (await fetch(`http://127.0.0.1:${port}`)).text()
    try {
      // Takes in the server, so that only the connections are left to find.
      await guarded(log, async () => {})
      for (const send of [overAgent, overFetch]) {
        await send()
        // Lets the connection go back to its pool.
        await new Promise((resolve) => setTimeout(resolve, 5))
        const before = answered
        const { value, attempts } = await guarded(log, send)
        expect(answered).toBe(before + 1)
        if (send === overAgent) expect(value).toBe(true)
        expect(attempts).toEqual([`node TCPCONNECTWRAP 127.0.0.1 ${port}`])
      }
    } finally {
      agent.destroy()
      server.closeAllConnections()
      server.close()
    }
  })

  it('fails when Chromium does not log', async () => {
    chromium.blind = true
    await expect(guarded(log, async () => 'done')).rejects.toThrow('does not see')
  })

  it('passes on what the task throws', async () => {
    const failing = async (): Promise<never> => {
      throw new Error('the engine failed')
    }
    await expect(guarded(log, failing)).rejects.toThrow('the engine failed')
    expect(existsSync(log)).toBe(false)
  })
})
