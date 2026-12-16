import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'child_process'
import { chmodSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join, resolve } from 'path'

const SCRIPTS = resolve(__dirname, '../scripts')
const VERSION = '9.9.9'

let root: string
let bin: string

const executable = (path: string, body: string) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
}

// The script runs from a checkout of its own whose install always succeeds, with stand-ins for
// pnpm and vale. `node` is the runtime of this test, which reports the major the script wants.
const run = (env: Record<string, string>) => {
  const { status, stdout, stderr } = spawnSync('bash', [join(root, 'scripts/setup-worktree.sh')], {
    encoding: 'utf8',
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root, ELECTRON_RUN_AS_NODE: '1', ...env }
  })
  return { status, output: stdout + stderr }
}

const addonPath = () =>
  join(
    root,
    '.cache/test-sharp/sharp/src/build/Release',
    `sharp-linux-${process.arch}-${VERSION}.node`
  )

const placeAddon = (place: (path: string) => void) => {
  mkdirSync(dirname(addonPath()), { recursive: true })
  place(addonPath())
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'setup-worktree-'))
  bin = join(root, 'bin')
  cpSync(SCRIPTS, join(root, 'scripts'), { recursive: true })
  executable(join(root, 'scripts/install-tools.sh'), 'exit 0')
  executable(join(root, 'node_modules/.bin/commitlint'), 'exit 0')
  mkdirSync(join(root, 'node_modules/electron/dist'), { recursive: true })
  mkdirSync(join(root, 'node_modules/sharp'), { recursive: true })
  writeFileSync(join(root, 'node_modules/sharp/package.json'), JSON.stringify({ version: VERSION }))
  executable(join(bin, 'node'), `exec '${process.execPath}' "$@"`)
  executable(join(bin, 'pnpm'), 'echo 10.28.2')
  executable(join(bin, 'vale'), 'echo "vale version 3.24.0"')
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe.runIf(process.platform === 'linux')('setup-worktree.sh and the test-only sharp', () => {
  it('stops when the shell asks for the build and it is missing', () => {
    const { status, output } = run({ BIRDBRAIN_TEST_SYSTEM_SHARP: '1' })

    expect(output).toContain('ERROR: BIRDBRAIN_TEST_SYSTEM_SHARP=1 is set')
    expect(output).toContain('pnpm build:test-sharp')
    expect(output).not.toContain('[setup-worktree] ready')
    expect(status).toBe(1)
  })

  it('stops when the build is there but does not load', () => {
    placeAddon((path) => writeFileSync(path, 'not an ELF file'))

    const { status, output } = run({ BIRDBRAIN_TEST_SYSTEM_SHARP: '1' })

    expect(output).toContain(addonPath())
    expect(output).toContain('ERROR: BIRDBRAIN_TEST_SYSTEM_SHARP=1 is set')
    expect(status).toBe(1)
  })

  it('finishes when the build loads', () => {
    // Any addon with no libraries of its own beside it will do; sharp's needs its libvips.
    const addon = join(
      dirname(require.resolve('better-sqlite3/package.json')),
      `prebuilds/linux-${process.arch}.node`
    )
    placeAddon((path) => cpSync(addon, path))

    const { status, output } = run({ BIRDBRAIN_TEST_SYSTEM_SHARP: '1' })

    expect(output).toContain('test-only sharp loads')
    expect(output).toContain('[setup-worktree] ready')
    expect(status).toBe(0)
  })

  it.each<[string, Record<string, string>]>([
    ['unset', {}],
    ['0', { BIRDBRAIN_TEST_SYSTEM_SHARP: '0' }]
  ])('does not ask for the build when the variable is %s', (_, env) => {
    const { status, output } = run(env)

    expect(output).not.toContain('sharp')
    expect(output).toContain('[setup-worktree] ready')
    expect(status).toBe(0)
  })
})
