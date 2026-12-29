import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync, spawnSync } from 'child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import {
  FONT_FILE,
  LICENCE_FILE,
  checkFontLicences
  // @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
} from '../scripts/font-licence-check.mjs'
import { fontCopyright } from './helpers/fontNotices'

const ROOT = resolve(__dirname, '..')
const SCRIPT = join(ROOT, 'scripts', 'font-licence-check.mjs')

describe('checkFontLicences', () => {
  it('passes when every font folder carries a licence file', () => {
    expect(
      checkFontLicences([
        'fonts/inter/inter-latin.woff2',
        'fonts/inter/OFL.txt',
        'fonts/mono/mono.ttf',
        'fonts/mono/LICENSE'
      ])
    ).toEqual({ folders: ['fonts/inter', 'fonts/mono'], missing: [] })
  })

  it('names each font folder that has no licence file, sorted', () => {
    expect(
      checkFontLicences(['z/b.otf', 'a/a.woff', 'a/fonts.css', 'm/OFL.txt', 'm/m.woff2']).missing
    ).toEqual(['a', 'z'])
  })

  // A licence has to sit beside the fonts it covers: one folder up or down is a
  // different folder, and would pass a font copied without its licence.
  it('does not accept a licence from a parent or child folder', () => {
    expect(
      checkFontLicences([
        'fonts/OFL.txt',
        'fonts/inter/inter.woff2',
        'fonts/mono/licence/LICENSE',
        'fonts/mono/mono.woff2'
      ]).missing
    ).toEqual(['fonts/inter', 'fonts/mono'])
  })

  it('reports a font at the repository root as the folder "."', () => {
    expect(checkFontLicences(['stray.woff2', 'README.md']).missing).toEqual(['.'])
  })

  it('passes a tree with no fonts in it', () => {
    expect(checkFontLicences(['src/index.ts', 'LICENSE'])).toEqual({ folders: [], missing: [] })
  })
})

describe('FONT_FILE', () => {
  it.each(['a.woff', 'a.woff2', 'a.ttf', 'a.otf', 'dir/A.WOFF2', 'dir/B.TTF'])(
    'treats %s as a font',
    (path) => expect(FONT_FILE.test(path)).toBe(true)
  )

  it.each(['fonts.css', 'woff2.md', 'a.woff2.map', 'a.eot', 'a.svg'])(
    'does not treat %s as a font',
    (path) => expect(FONT_FILE.test(path)).toBe(false)
  )
})

describe('LICENCE_FILE', () => {
  it.each([
    'OFL.txt',
    'OFL',
    'OFL-1.1.txt',
    'ofl.md',
    'LICENSE',
    'LICENSE.txt',
    'LICENSE.md',
    'Licence.txt',
    'COPYING'
  ])('accepts %s', (name) => expect(LICENCE_FILE.test(name)).toBe(true))

  // Near misses: the OFL FAQ is not the licence, and a stylesheet or a readme
  // beside the fonts says nothing about their terms.
  it.each(['OFL-FAQ.txt', 'README.md', 'fonts.css', 'LICENSE.woff2', 'my-LICENSE.txt'])(
    'rejects %s',
    (name) => expect(LICENCE_FILE.test(name)).toBe(false)
  )
})

// The script as the Security workflow runs it, against a throwaway repository:
// green with the licence tracked, red once the licence is removed, and green
// again when it is restored.
describe('font-licence-check CLI', () => {
  let repo: string

  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 't',
        GIT_AUTHOR_EMAIL: 't@example.com',
        GIT_COMMITTER_NAME: 't',
        GIT_COMMITTER_EMAIL: 't@example.com',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1'
      }
    })

  const write = (rel: string, text: string) => {
    mkdirSync(join(repo, rel, '..'), { recursive: true })
    writeFileSync(join(repo, rel), text)
  }

  const run = () => {
    const result = spawnSync(process.execPath, [SCRIPT], { cwd: repo, encoding: 'utf8' })
    return { status: result.status, output: `${result.stdout}${result.stderr}` }
  }

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'font-licence-check-'))
    git('init', '-q', '-b', 'main')
    write('fonts/inter/inter-latin.woff2', 'wOF2')
    write('fonts/inter/OFL.txt', 'SIL Open Font License, Version 1.1')
    git('add', 'fonts/inter/inter-latin.woff2', 'fonts/inter/OFL.txt')
    git('commit', '-q', '-m', 'fonts with their licence')
  })

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true })
  })

  it('fails with the licence removed and passes with it restored', () => {
    const tracked = run()
    expect(tracked.status).toBe(0)
    expect(tracked.output).toContain('1 tracked font folder(s), each with a licence file')

    git('rm', '-q', 'fonts/inter/OFL.txt')
    const removed = run()
    expect(removed.status).toBe(1)
    expect(removed.output).toContain('no licence file beside the fonts in fonts/inter/')

    write('fonts/inter/OFL.txt', 'SIL Open Font License, Version 1.1')
    git('add', 'fonts/inter/OFL.txt')
    expect(run().status).toBe(0)
  })

  // A licence file on disk that was never added is not in the published tree,
  // so it must not satisfy the check.
  it('ignores an untracked licence file', () => {
    git('rm', '-q', '--cached', 'fonts/inter/OFL.txt')
    expect(run().status).toBe(1)
  })
})

// Each licence file holds the OFL-1.1 text of the @fontsource-variable package its fonts were
// copied from, under the copyright notice those fonts carry in their own name table. The notice
// is not read from the package's LICENSE, which can disagree with the fonts beside it.
// extension/src/fonts belongs to #1363 and is not asserted here.
describe('committed design-font licences', () => {
  const NOTICE = /Copyright \d{4} .+? \(https:[^)]+\)/g
  const afterFirstLine = (text: string) => text.slice(text.indexOf('\n') + 1)

  it.each(['inter', 'jetbrains-mono'])(
    '%s/files/OFL.txt carries the fonts own copyright notice and the package licence text',
    (family) => {
      const folder = join(ROOT, '.design-sync', 'fonts', family, 'files')
      const fonts = readdirSync(folder).filter((name) => FONT_FILE.test(name))
      expect(fonts.length).toBeGreaterThan(0)
      expect(fonts.filter((name) => !name.startsWith(`${family}-`))).toEqual([])

      const committed = readFileSync(join(folder, 'OFL.txt'), 'utf8')
      const carried = new Set(fonts.map((name) => fontCopyright(join(folder, name))))
      expect(new Set(committed.split('\n')[0].match(NOTICE))).toEqual(carried)

      const packaged = readFileSync(
        join(ROOT, 'node_modules', '@fontsource-variable', family, 'LICENSE'),
        'utf8'
      )
      expect(packaged).toContain('SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007')
      expect(afterFirstLine(committed)).toBe(afterFirstLine(packaged))
    }
  )
})
