import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { spawnSync } from 'child_process'
import { createServer as createHttpServer, request } from 'http'
import { connect, createServer, type AddressInfo, type Server } from 'net'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'fs'
import { tmpdir, userInfo } from 'os'
import { join, resolve } from 'path'
import {
  ALLOWED_HOSTS,
  allowedTarget,
  describeTarget,
  startProxy
  // @ts-expect-error -- a plain script with no declarations
} from '../scripts/dispatch-workflow/egress-proxy.mjs'

const SANDBOX = resolve(__dirname, '../scripts/dispatch-workflow/sandbox.sh')
const PROXY = resolve(__dirname, '../scripts/dispatch-workflow/egress-proxy.mjs')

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

  it('refuses to start with no socket path to listen on', () => {
    const result = spawnSync('node', [PROXY], { encoding: 'utf8', timeout: 10_000 })

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('no socket path to listen on')
  })

  it('describes a refused target without repeating what it cannot be', () => {
    expect(describeTarget('example.com:443')).toBe('example.com:443')
    for (const target of ['a/secret=1:443', `${'a'.repeat(81)}:443`, 'a\nb:1', '', undefined]) {
      expect(describeTarget(target)).toBe('not a host and a port')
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

    it('keeps a connection open while it is quiet after its first answer', async () => {
      const slow = createServer((socket) => {
        socket.write('first ')
        setTimeout(() => socket.end('later'), 400)
      })
      const slowPort = await listen(slow)
      const impatient = startProxy(
        (_to: number, _host: string, ready: () => void) => connect(slowPort, '127.0.0.1', ready),
        200
      )
      port = await listen(impatient)

      expect(await tunnel('github.com:443')).toEqual({ status: 200, body: 'first later' })

      impatient.close()
      slow.close()
    })

    it('refuses any other host without dialling it, and logs only a host and port', async () => {
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        expect((await tunnel('192.168.1.1:443')).status).toBe(403)
        expect((await tunnel('a/secret=1:443')).status).toBe(403)
        expect(dialled).toEqual([])
        expect(logged.mock.calls.map(([line]) => line)).toEqual([
          'refused: 192.168.1.1:443',
          'refused: not a host and a port'
        ])
      } finally {
        logged.mockRestore()
      }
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

// Skipped off Linux, without bwrap, socat or gh, and where bwrap cannot make the namespaces it
// needs. The sandbox refuses to start there too, so no cycle runs without it.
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
      GITHUB_REPOSITORY: 'a-fork/birdbrain',
      GITHUB_STEP_SUMMARY: join(root, 'summary.md'),
      SSH_AUTH_SOCK: '/run/agent',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/bus',
      A_SECRET: 'the maintainer',
      'odd.name': 'the maintainer',
      'BASH_FUNC_git%%': '() { echo the maintainer; }'
    })

    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('GH_TOKEN=the-machine-token')
    expect(result.stdout).toContain('GITHUB_REPOSITORY=a-fork/birdbrain')
    // finish adds the cycle's summary to the run's from here.
    expect(result.stdout).toContain('GITHUB_STEP_SUMMARY=/box/work/.dispatch/summary.md')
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
    // The proxy answered a request from inside the box.
    expect(result.stdout).toContain('response 403')
    expect(readFileSync(join(runDir, 'net', 'refused.log'), 'utf8')).toContain(
      'example.invalid:443'
    )
  })

  it('starts with no network at all, and no proxy, when told the command needs none', () => {
    const result = run(
      `ls /run /tools/bin; env | grep -ci proxy; sed 1,2d /proc/net/dev | cut -d: -f1 | tr -d ' '
       curl -s --noproxy '*' -m 3 https://github.com/ > /dev/null; echo "curl $?"; echo ok > /box/work/written`,
      { SANDBOX_OFFLINE: '1', PATH: '/usr/bin:/bin' }
    )

    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).not.toContain('egress.sock')
    // Neither tool comes into a box with no network.
    expect(result.stdout).not.toMatch(/^(socat|gh)$/m)
    // Its only interface is its own loopback, and nothing points a program at a proxy.
    expect(result.stdout).toMatch(/^0\nlo\ncurl /m)
    expect(result.stdout).not.toContain('curl 0')
    expect(existsSync(join(runDir, 'net', 'egress.sock'))).toBe(false)
    expect(readFileSync(join(runDir, 'box', 'work', 'written'), 'utf8')).toBe('ok\n')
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

  it('brings in named tools only, and the steps of this checkout read-only', () => {
    const result = run(
      'ls /tools/bin; echo; ls /tools/lib; echo; corepack --version > /dev/null && npm --version > /dev/null && command -v pnpm; touch /steps/.github/scripts/x 2>&1; ls /steps/.github/scripts/dispatch/run.sh; ls -A /steps /steps/.claude'
    )

    expect(result.status, result.stderr).toBe(0)
    const [bin, lib] = result.stdout.split('\n\n').map((part) => part.split('\n'))
    const known = ['corepack', 'gh', 'jq', 'node', 'npm', 'npx', 'pnpm', 'socat', 'vale']
    expect(bin.filter((name) => !known.includes(name))).toEqual([])
    expect(bin).toEqual(expect.arrayContaining(['corepack', 'gh', 'node', 'pnpm', 'socat']))
    expect(lib.filter((name) => !['corepack', 'npm'].includes(name))).toEqual([])
    expect(result.stdout).toContain('\n/tools/bin/pnpm\n')
    expect(result.stdout).toMatch(/touch: .*\/steps\/.github\/scripts\/x.*Read-only file system/)
    expect(result.stdout).toContain('\n/steps/.github/scripts/dispatch/run.sh\n')
    expect(result.stdout).toContain('/steps:\n.claude\n.github\n')
  })

  it("runs no program left in the box's home in place of a tool or the relay", () => {
    const bin = join(runDir, 'box', 'home', 'bin')
    mkdirSync(bin, { recursive: true })
    for (const name of ['bash', 'sed', 'socat', 'gh', 'node']) {
      writeFileSync(join(bin, name), '#!/bin/sh\necho planted\n', { mode: 0o755 })
    }

    const result = run('bash -c "echo shell"; echo text | sed s/t/T/; gh --version; node --version')

    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).not.toContain('planted')
    expect(result.stdout).toContain('shell\nText\n')
  })

  it('shows no more of /etc than programs need', () => {
    const result = run('ls -A /etc')

    expect(result.status, result.stderr).toBe(0)
    const known =
      'alternatives ca-certificates ca-certificates.conf crypto-policies fonts group hostname hosts ld.so.cache ld.so.conf ld.so.conf.d localtime mime.types nsswitch.conf os-release passwd pki protocols services ssl'
    expect(
      result.stdout
        .trim()
        .split('\n')
        .filter((name) => !known.split(' ').includes(name))
    ).toEqual([])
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
    const result = run(
      'unshare --version > /dev/null && echo has-unshare; unshare -Ur true 2>&1; echo "status $?"'
    )

    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('has-unshare')
    // The kernel's limit of zero, which is what the flag sets; a policy refuses otherwise.
    expect(result.stdout).toMatch(/No space left on device|ENOSPC/)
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
