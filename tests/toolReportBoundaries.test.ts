import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

// Each cruise starts a process that loads the TypeScript compiler.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const REPO = join(__dirname, '..')
const RULE = 'tool-report-imports-stay-inside'
const PACKAGE = 'src/packages/tool-report'

// What a tool report package that keeps the rule looks like, plus the modules the probes
// reach for. The package's test imports a Node built-in, which its tests may.
const CLEAN: Record<string, string> = {
  [`${PACKAGE}/index.ts`]: "export { ok } from './lib/ok'\n",
  [`${PACKAGE}/lib/ok.ts`]: "import type { Kind } from './kind'\nexport const ok: Kind = 1\n",
  [`${PACKAGE}/lib/kind.ts`]: 'export type Kind = number\n',
  [`${PACKAGE}/tests/probe.test.ts`]:
    "import { readFileSync } from 'node:fs'\nimport { ok } from '../index'\nexport const used = [readFileSync, ok]\n",
  'src/packages/example/index.ts': 'export const greet = 1\n',
  'src/shared/thing.ts': 'export const thing = 1\n'
}

// One production file per import the rule refuses, keyed by the file's name under lib/.
const PROBES: Record<string, string> = {
  nodeFs: "import { readFileSync } from 'node:fs'\nexport const used = readFileSync\n",
  nodeNet: "import net from 'net'\nexport const used = net\n",
  electron: "import { app } from 'electron'\nexport const used = app\n",
  hono: "import { Hono } from 'hono'\nexport const used = Hono\n",
  honoType: "import type { Hono } from 'hono'\nexport type Used = Hono\n",
  appModule: "import { thing } from '../../../shared/thing'\nexport const used = thing\n",
  otherPackage: "import { greet } from '../../example/index'\nexport const used = greet\n",
  ownTests: "import { used } from '../tests/probe.test'\nexport const again = used\n"
}

// Stand-ins for the installed packages the probes import, with the same `main`. The tree holds no
// link to the repository's node_modules: on Windows, the recursive delete in the Electron that
// runs the tests follows a junction and empties the folder behind it.
const MODULES: Record<string, string> = {
  'node_modules/electron/package.json': JSON.stringify({ name: 'electron', main: 'index.js' }),
  'node_modules/electron/index.js': 'module.exports = { app: 1 }\n',
  'node_modules/hono/package.json': JSON.stringify({ name: 'hono', main: 'dist/cjs/index.js' }),
  'node_modules/hono/dist/cjs/index.js': 'exports.Hono = class Hono {}\n'
}

type Violation = { rule: { name: string }; from: string; to: string }

// A tree outside the worktree that the repository's own rule set is run over.
function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'tool-report-boundaries-'))
  for (const [path, content] of Object.entries({ ...MODULES, ...files })) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  // The rule set names tsconfig.boundaries.json, which extends tsconfig.json.
  copyFileSync(join(REPO, 'tsconfig.boundaries.json'), join(root, 'tsconfig.boundaries.json'))
  copyFileSync(join(REPO, 'tsconfig.json'), join(root, 'tsconfig.json'))
  return root
}

// `depcruise src` as `pnpm lint:boundaries` runs it, with the repository's rule set.
function cruise(root: string, ...options: string[]) {
  const result = spawnSync(
    process.execPath,
    [
      join(REPO, 'node_modules/dependency-cruiser/bin/dependency-cruiser.mjs'),
      '--config',
      join(REPO, '.dependency-cruiser.cjs'),
      ...options,
      'src'
    ],
    { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
  )
  if (result.error) throw result.error
  return result
}

describe('the tool report import rule', () => {
  let clean = ''
  let probed = ''

  beforeAll(() => {
    clean = tree(CLEAN)
    const probes = Object.entries(PROBES).map(([name, content]) => [
      `${PACKAGE}/lib/${name}.ts`,
      content
    ])
    probed = tree({ ...CLEAN, ...Object.fromEntries(probes) })
  })

  afterAll(() => {
    for (const root of [clean, probed]) if (root) rmSync(root, { recursive: true, force: true })
  })

  it('passes a package whose production files import only each other', () => {
    const { status, stdout } = cruise(clean)
    expect(stdout).toContain('no dependency violations found')
    expect(status).toBe(0)
  })

  it('fails the cruise when production files import anything else', () => {
    const { status, stdout } = cruise(probed)
    expect(status).not.toBe(0)
    expect(stdout).toContain(`error ${RULE}: ${PACKAGE}/lib/nodeFs.ts`)
  })

  it('names every refused import, and no import the package may make', () => {
    const { stdout } = cruise(probed, '--output-type', 'json')
    const { violations } = JSON.parse(stdout).summary as { violations: Violation[] }
    const refused = violations
      .filter(({ rule }) => rule.name === RULE)
      .map(({ from, to }) => [from.replace(`${PACKAGE}/lib/`, ''), to.replaceAll('\\', '/')])
      .sort(([a], [b]) => a.localeCompare(b))
    expect(refused).toEqual([
      ['appModule.ts', 'src/shared/thing.ts'],
      ['electron.ts', expect.stringMatching(/node_modules\/electron\/index\.js$/)],
      ['hono.ts', expect.stringMatching(/node_modules\/hono\//)],
      ['honoType.ts', expect.stringMatching(/node_modules\/hono\//)],
      ['nodeFs.ts', 'fs'],
      ['nodeNet.ts', 'net'],
      ['otherPackage.ts', 'src/packages/example/index.ts'],
      ['ownTests.ts', `${PACKAGE}/tests/probe.test.ts`]
    ])
  })
})

describe('the rule against unresolved imports', () => {
  it('refuses an import that resolves to nothing, and reads aliases and exports maps', () => {
    const root = tree({
      ...CLEAN,
      'node_modules/mapped/package.json': JSON.stringify({
        name: 'mapped',
        exports: { './sub': './dist/sub.js', './types': { types: './types.d.ts' } }
      }),
      'node_modules/mapped/dist/sub.js': 'export const sub = 1\n',
      'node_modules/mapped/types.d.ts': 'export type Mapped = 1\n',
      'src/shared/resolved.ts':
        "import type { Mapped } from 'mapped/types'\nimport { sub } from 'mapped/sub'\nimport { thing } from '@shared/thing'\nexport const used: Mapped[] = [sub, thing]\n",
      'src/shared/unresolved.ts': "import { gone } from '@nosuch/alias'\nexport const used = gone\n"
    })
    try {
      const { stdout } = cruise(root, '--output-type', 'json')
      const { violations } = JSON.parse(stdout).summary as { violations: Violation[] }
      expect(violations.map(({ rule, from, to }) => [rule, from, to])).toEqual([
        [
          { name: 'not-to-unresolvable', severity: 'error' },
          'src/shared/unresolved.ts',
          '@nosuch/alias'
        ]
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
