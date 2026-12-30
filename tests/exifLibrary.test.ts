import { afterAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { EXIF_READER_VERSION } from '../src/packages/image-exif/types'

const REPO = join(__dirname, '..')
const read = (path: string): string => readFileSync(join(REPO, path), 'utf8')

// The library that reads an uploaded image's EXIF data (#47): one exact version, bumped alone.
describe('the EXIF library', () => {
  it('is pinned to one exact version, in package.json and in the lockfile', () => {
    const { dependencies } = JSON.parse(read('package.json')) as {
      dependencies: Record<string, string>
    }
    expect(dependencies['exif-reader']).toBe('2.0.3')
    const importer = read('pnpm-lock.yaml').match(
      /^ {6}exif-reader:\n {8}specifier: (\S+)\n {8}version: (\S+)/m
    )
    expect(importer?.slice(1)).toEqual(['2.0.3', '2.0.3'])
  })

  // A signed `derivation` entry says which version read the image.
  it('is the version its package states in signed entries', () => {
    const installed = JSON.parse(read('node_modules/exif-reader/package.json')) as {
      version: string
    }
    expect(installed.version).toBe(EXIF_READER_VERSION)
  })

  it("is left out of Dependabot's grouped npm update", () => {
    const config = read('.github/dependabot.yml')
    const group = config.slice(config.indexOf('\n      npm:\n'), config.indexOf('\n    ignore:\n'))
    expect(group).toMatch(/\n {8}exclude-patterns:\n(?: {10}.*\n)* {10}- 'exif-reader'\n/)
  })
})

describe('the EXIF library import rule', () => {
  const root = mkdtempSync(join(tmpdir(), 'exif-library-boundaries-'))
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  // Starts a process that loads the TypeScript compiler.
  it('refuses exif-reader everywhere but in its package', { timeout: 60_000 }, () => {
    const used = "import parse from 'exif-reader'\nexport const used = parse\n"
    const files: Record<string, string> = {
      'src/packages/image-exif/lib/read.ts': used,
      'src/packages/other/lib/read.ts': used,
      'src/main/services/direct.ts': used,
      'node_modules/exif-reader/package.json': JSON.stringify({
        name: 'exif-reader',
        main: 'index.js'
      }),
      'node_modules/exif-reader/index.js': 'module.exports = 1\n'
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
      'exif-reader-behind-its-package src/main/services/direct.ts',
      'exif-reader-behind-its-package src/packages/other/lib/read.ts'
    ])
  })
})
