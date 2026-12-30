import { afterAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { UNPDF_VERSION } from '../src/packages/pdf-document/types'

const REPO = join(__dirname, '..')
const read = (path: string): string => readFileSync(join(REPO, path), 'utf8')

const { dependencies, devDependencies } = JSON.parse(read('package.json')) as Record<
  'dependencies' | 'devDependencies',
  Record<string, string>
>

// The library that reads uploaded PDFs (#1190): one exact version, bumped alone.
describe('the PDF library', () => {
  it('is pinned to one exact version, in package.json and in the lockfile', () => {
    expect(dependencies.unpdf).toMatch(/^\d+\.\d+\.\d+$/)
    const importer = read('pnpm-lock.yaml').match(
      /^ {6}unpdf:\n {8}specifier: (\S+)\n {8}version: ([^(\s]+)/m
    )
    expect(importer?.slice(1)).toEqual([dependencies.unpdf, dependencies.unpdf])
  })

  // A signed `derivation` entry says which version read the PDF.
  it('is the version its package states in signed entries', () => {
    const installed = JSON.parse(read('node_modules/unpdf/package.json')) as { version: string }
    expect([dependencies.unpdf, installed.version]).toEqual([UNPDF_VERSION, UNPDF_VERSION])
  })

  // unpdf names both as optional peers, so pnpm would link either into the shipped app.
  it('brings in neither pdfjs-dist nor the native canvas package', () => {
    expect({ ...dependencies, ...devDependencies }).not.toHaveProperty('pdfjs-dist')
    expect(read('pnpm-lock.yaml')).not.toMatch(/^ {2}'?(pdfjs-dist|@napi-rs\/canvas[\w-]*)@/m)
  })

  it("is left out of Dependabot's grouped npm update", () => {
    const config = read('.github/dependabot.yml')
    const group = config.slice(config.indexOf('\n      npm:\n'), config.indexOf('\n    ignore:\n'))
    expect(group).toMatch(/\n {8}exclude-patterns:\n(?: {10}.*\n)* {10}- 'unpdf'\n/)
  })
})

describe('the PDF library import rule', () => {
  const root = mkdtempSync(join(tmpdir(), 'pdf-library-boundaries-'))
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  // Starts a process that loads the TypeScript compiler.
  it('refuses unpdf everywhere but in its package', { timeout: 60_000 }, () => {
    const used = "import { getMeta } from 'unpdf'\nexport const used = getMeta\n"
    const files: Record<string, string> = {
      'src/packages/pdf-document/lib/read.ts': used,
      'src/packages/other/lib/read.ts': used,
      'src/main/services/direct.ts': used,
      'src/renderer/typeOnly.ts':
        "import type { getMeta } from 'unpdf'\nexport type T = typeof getMeta\n",
      'node_modules/unpdf/package.json': JSON.stringify({ name: 'unpdf', main: 'index.js' }),
      'node_modules/unpdf/index.js': 'exports.getMeta = 1\n'
    }
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), content)
    }
    // The rule set names tsconfig.boundaries.json, which extends tsconfig.json.
    for (const name of ['tsconfig.boundaries.json', 'tsconfig.json']) {
      copyFileSync(join(REPO, name), join(root, name))
    }
    const { stdout } = spawnSync(
      process.execPath,
      [
        join(REPO, 'node_modules/dependency-cruiser/bin/dependency-cruiser.mjs'),
        ...['--config', join(REPO, '.dependency-cruiser.cjs'), '--output-type', 'json', 'src']
      ],
      { cwd: root, encoding: 'utf8' }
    )
    const { summary } = JSON.parse(stdout) as {
      summary: { violations: { rule: { name: string }; from: string }[] }
    }
    expect(summary.violations.map(({ rule, from }) => `${rule.name} ${from}`).sort()).toEqual([
      'unpdf-behind-its-package src/main/services/direct.ts',
      'unpdf-behind-its-package src/packages/other/lib/read.ts',
      'unpdf-behind-its-package src/renderer/typeOnly.ts'
    ])
  })
})
