import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'child_process'
import { createServer as createHttpServer, request } from 'http'
import { connect, createServer, type AddressInfo, type Server } from 'net'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir, userInfo } from 'os'
import { join, resolve } from 'path'
import {
  ALLOWED_HOSTS,
  allowedTarget,
  startProxy
  // @ts-expect-error -- a plain script with no declarations
} from '../scripts/dispatch-workflow/egress-proxy.mjs'

const SANDBOX = resolve(__dirname, '../scripts/dispatch-workflow/sandbox.sh')

const listen = (server: Server) =>
  new Promise<number>((done) =>
    server.listen(0, '127.0.0.1', () => done((server.address() as AddressInfo).port))
  )

describe('scripts/dispatch-workflow/egress-proxy.mjs', () => {
  it('reaches a listed host on the HTTPS port and nothing else', () => {
    for (const host of ALLOWED_HOSTS) {
      expect(allowedTarget(`${host}:443`)).toEqual({ host, port: 443 })
    }
    for (const target of [
      'github.com:22',
      'github.com:80',
      'github.com',
      'example.com:443',
      'github.com.example.com:443',
      'notgithub.com:443',
      'x.github.com:443',
      '127.0.0.1:443',
      '[::1]:443',
      'github.com@127.0.0.1:443',
      '',
      undefined
    ]) {
      expect(allowedTarget(target), String(target)).toBe(null)
    }
  })

  describe('as a server', () => {
    let upstream: Server
    let proxy: ReturnType<typeof createHttpServer>
    let dialled: string[]
    let port: number

    beforeEach(async () => {
      dialled = []
      upstream = createServer((socket) => socket.end('from upstream'))
      const upstreamPort = await listen(upstream)
      proxy = startProxy((to: number, host: string, ready: () => void) => {
        dialled.push(`${host}:${to}`)
        return connect(upstreamPort, '127.0.0.1', ready)
      })
      port = await listen(proxy)
    })
    afterEach(() => {
      proxy.close()
      upstream.close()
    })

    const tunnel = (path: string) =>
      new Promise<{ status: number; body: string }>((done, reject) => {
        const req = request({ port, host: '127.0.0.1', method: 'CONNECT', path })
        req.on('connect', (response, socket, head) => {
          let body = head.toString()
          socket.on('data', (chunk) => (body += chunk))
          socket.on('close', () => done({ status: response.statusCode ?? 0, body }))
        })
        req.on('error', reject)
        req.end()
      })

    it('passes a listed host through', async () => {
      expect(await tunnel('github.com:443')).toEqual({ status: 200, body: 'from upstream' })
      expect(dialled).toEqual(['github.com:443'])
    })

    it('closes a connection that never answers', async () => {
      const silent = createServer()
      const silentPort = await listen(silent)
      const impatient = startProxy(
        (_to: number, _host: string, ready: () => void) => connect(silentPort, '127.0.0.1', ready),
        200
      )
      port = await listen(impatient)

      expect(await tunnel('github.com:443')).toEqual({ status: 200, body: '' })

      impatient.close()
      silent.close()
    })

    it('refuses any other host without dialling it', async () => {
      expect((await tunnel('192.168.1.1:443')).status).toBe(403)
      expect(dialled).toEqual([])
    })

    it('refuses a plain request', async () => {
      const response = await fetch(`http://127.0.0.1:${port}/`)
      expect(response.status).toBe(403)
      expect(dialled).toEqual([])
    })
  })
})

const canSandbox =
  process.platform === 'linux' &&
  spawnSync('socat', ['-V']).status === 0 &&
  spawnSync('gh', ['--version']).status === 0 &&
  spawnSync('bwrap', [
    '--unshare-user',
    '--unshare-all',
    '--disable-userns',
    '--ro-bind',
    '/',
    '/',
    'true'
  ]).status === 0

// Skipped off Linux, where a process cannot make a user namespace, and without socat or gh. The
// sandbox refuses to start there too, so no cycle runs without it.
describe.skipIf(!canSandbox)('scripts/dispatch-workflow/sandbox.sh', () => {
  let root: string
  let runDir: string

  const run = (script: string, env: NodeJS.ProcessEnv = {}, args: string[] = []) =>
    spawnSync('bash', [SANDBOX, runDir, 'bash', '-c', script, '_', ...args], {
      encoding: 'utf8',
      env: { ...process.env, ...env }
    })

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'dispatch-sandbox-'))
    runDir = join(root, 'run')
    mkdirSync(runDir)
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('hides the files and the sockets outside the box', () => {
    const secret = join(root, 'secret')
    writeFileSync(secret, 'the maintainer')

    const result = run(
      `cat "$1" "$2/.config/gh/hosts.yml" 2> /dev/null
       ls -A /home /run /root 2> /dev/null; ls -d /box/* /run/user /var/run /mnt 2> /dev/null; echo "$HOME"`,
      {},
      [secret, process.env.HOME ?? '']
    )

    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).not.toContain('the maintainer')
    expect(result.stdout.trim().split('\n')).toEqual([
      '/run:',
      'egress.sock',
      '/box/home',
      '/box/work',
      '/box/home'
    ])
  })

  it('passes only the named variables on, and no exported function', () => {
    const result = run('env; git --version', {
      GH_TOKEN: 'the-machine-token',
      SSH_AUTH_SOCK: '/run/agent',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/bus',
      A_SECRET: 'the maintainer',
      'BASH_FUNC_git%%': '() { echo the maintainer; }'
    })

    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('GH_TOKEN=the-machine-token')
    expect(result.stdout).not.toMatch(/SSH_AUTH_SOCK|DBUS|A_SECRET|BASH_FUNC|the maintainer/)
    expect(result.stdout).toContain('git version')
  })

  it('hands on no file or folder the caller has open', () => {
    const secret = join(root, 'secret')
    writeFileSync(secret, 'the maintainer')

    const result = spawnSync(
      'bash',
      [
        '-c',
        'exec 7< "$1" 9< "$1/secret"; exec bash "$2" "$3" bash -c "ls /proc/self/fd; cat /proc/self/fd/7/secret /proc/self/fd/9 /dev/fd/9"',
        '_',
        root,
        SANDBOX,
        runDir
      ],
      { encoding: 'utf8' }
    )

    expect(result.stdout).not.toContain('the maintainer')
    // ls holds the folder it is listing.
    expect(result.stdout.trim().split('\n')).toEqual(['0', '1', '2', '3'])
  })

  it('reaches no port of this machine, and only listed hosts through the proxy', async () => {
    const server = createServer((socket) => socket.end('local'))
    const port = await listen(server)

    const result = run(
      `(exec 3<> "/dev/tcp/127.0.0.1/$1") 2> /dev/null && echo reached
       curl -sS -o /dev/null https://example.invalid/ 2>&1
       curl -s --noproxy '*' -m 3 https://github.com/ > /dev/null; echo "direct $?"`,
      {},
      [String(port)]
    )

    server.close()
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).not.toContain('reached')
    expect(result.stdout).not.toContain('direct 0')
    // The relay was ready for the first command, and the proxy answered it.
    expect(result.stdout).toContain('response 403')
    expect(readFileSync(join(runDir, 'net', 'refused.log'), 'utf8')).toContain(
      'example.invalid:443'
    )
  })

  it('gives the account and the machine names of its own', () => {
    const result = run(
      'id -un; getent passwd; cat /etc/hostname /etc/hosts; uname -n; echo "$DISPATCH_RUN_DIR"',
      {
        DISPATCH_RUN_DIR: runDir
      }
    )

    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toMatch(
      /^dispatch\ndispatch:x:\d+:\d+::\/box\/home:\/bin\/bash\ndispatch\n/
    )
    expect(result.stdout).toMatch(/\ndispatch\n\/runs\/run\n$/)
    expect(result.stdout).not.toContain(userInfo().homedir)
    expect(result.stdout).not.toContain(root)
    expect(userInfo().username === 'dispatch' || !result.stdout.includes(userInfo().username)).toBe(
      true
    )
  })

  it('brings in the tools one file at a time, and the steps of this checkout read-only', () => {
    const result = run(
      'ls /tools /tools/bin /tools/lib; corepack --version > /dev/null && npm --version > /dev/null && echo managers; touch /steps/.github/scripts/x /tools/bin/x 2> /dev/null || echo read-only; ls /steps/.github/scripts/dispatch/run.sh; ls -A /steps /steps/.claude'
    )

    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toMatch(/^\/tools:\nbin\nlib\n/)
    const names = result.stdout.split('/tools/bin:\n')[1].split('\n\n')[0].split('\n')
    const known = ['corepack', 'gh', 'jq', 'node', 'npm', 'npx', 'socat', 'vale']
    expect(names.filter((name) => !known.includes(name))).toEqual([])
    expect(names).toEqual(expect.arrayContaining(['corepack', 'gh', 'node', 'socat']))
    expect(result.stdout).toContain('managers\nread-only\n/steps/.github/scripts/dispatch/run.sh')
    expect(result.stdout).toContain('/steps:\n.claude\n.github\n')
  })

  it('finds a tool that lives outside the usual folders, and shows nothing beside it', () => {
    const bin = join(root, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'claude'), '#!/bin/bash\necho found\n', { mode: 0o755 })
    writeFileSync(join(bin, 'secret'), 'the maintainer')

    const result = run('claude; ls /tools/bin', { SANDBOX_CLAUDE_BIN: join(bin, 'claude') })

    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toMatch(/^found\n/)
    expect(result.stdout).not.toContain('secret')
  })

  it('makes no nested user namespace', () => {
    expect(run('unshare -Ur true').status).not.toBe(0)
  })

  it("gives the command's status and ends what it left running", async () => {
    const mark = join(runDir, 'box', 'work', 'beat')
    const result = run(
      'setsid bash -c "while :; do date +%N > beat; sleep 0.1; done" & sleep 0.5; exit 7'
    )

    expect(result.status).toBe(7)
    const last = readFileSync(mark, 'utf8')
    await new Promise((r) => setTimeout(r, 600))
    expect(readFileSync(mark, 'utf8')).toBe(last)
  })

  it.each(['work', 'home'])('refuses a %s folder that is a link', (name) => {
    mkdirSync(join(runDir, 'box'))
    symlinkSync(root, join(runDir, 'box', name))

    const result = run('true')

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('is a link')
  })
})
