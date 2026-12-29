import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'child_process'
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  changedLinesByFile,
  executableChangedLines,
  isSourceLike,
  lineHitsForFile,
  resolveMergeBase
  // @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
} from '../scripts/diff-coverage.mjs'

type ChangedLines = Map<string, Set<number> | null>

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
  }).trim()

const write = (rel: string, lines: string[]) => {
  mkdirSync(join(repo, rel, '..'), { recursive: true })
  writeFileSync(join(repo, rel), lines.join('\n') + '\n')
}

// Git writes its object files read-only, and on Windows `rmSync` fails with EPERM on a
// read-only file (`force` only ignores a missing path). Links are skipped because
// `chmodSync` would change the file or directory they point at.
const makeTreeWritable = (dir: string) => {
  chmodSync(dir, 0o700)
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) makeTreeWritable(path)
    else if (entry.isFile()) chmodSync(path, 0o600)
  }
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'diff-coverage-'))
  git('init', '-q', '-b', 'main')
  write('src/a.ts', ['a1', 'a2', 'a3'])
  git('add', 'src/a.ts')
  git('commit', '-q', '-m', 'base')
  git('checkout', '-q', '-b', 'topic')
})

afterEach(() => {
  makeTreeWritable(repo)
  // Windows also refuses to remove a file another process, such as a virus scanner, has open.
  rmSync(repo, { recursive: true, force: true, maxRetries: 5 })
})

// The cleanup above only fails on Windows, so check on every platform what it depends on.
describe('makeTreeWritable', () => {
  const isWritable = (...path: string[]) => (statSync(join(repo, ...path)).mode & 0o200) !== 0

  it('makes the object files git wrote writable', () => {
    const blob = git('rev-parse', 'HEAD:src/a.ts')
    const object = ['.git', 'objects', blob.slice(0, 2), blob.slice(2)]
    expect(isWritable(...object)).toBe(false)
    makeTreeWritable(repo)
    expect(isWritable(...object)).toBe(true)
  })

  it('leaves the target of a link alone', () => {
    write('outside/kept.txt', ['kept'])
    chmodSync(join(repo, 'outside/kept.txt'), 0o444)
    mkdirSync(join(repo, 'tree'))
    // A junction, because Windows lets an ordinary user create one; elsewhere the type is ignored.
    symlinkSync(join(repo, 'outside'), join(repo, 'tree/link'), 'junction')
    makeTreeWritable(join(repo, 'tree'))
    expect(isWritable('outside/kept.txt')).toBe(false)
  })
})

describe('changedLinesByFile', () => {
  it('scores committed changes against the merge base', () => {
    write('src/a.ts', ['a1', 'a2 changed', 'a3', 'a4 added'])
    git('commit', '-qam', 'change')
    const changed: ChangedLines = changedLinesByFile(resolveMergeBase('main', repo), repo)
    expect([...changed.keys()]).toEqual(['src/a.ts'])
    expect([...changed.get('src/a.ts')!]).toEqual([2, 4])
  })

  it('scores the working tree, not HEAD, when the tree is dirty (#508)', () => {
    write('src/a.ts', ['a1', 'a2 changed', 'a3'])
    git('commit', '-qam', 'change')
    // Uncommitted edit shifts the committed change down by one line; the
    // coverage run measured this file, so the score must use these numbers.
    write('src/a.ts', ['inserted', 'a1', 'a2 changed', 'a3'])
    const changed: ChangedLines = changedLinesByFile(resolveMergeBase('main', repo), repo)
    expect([...changed.get('src/a.ts')!]).toEqual([1, 3])
  })

  it('counts untracked files as wholly added and drops deletions', () => {
    write('src/new.ts', ['n1', 'n2'])
    write('src/staged.ts', ['s1'])
    git('add', 'src/staged.ts')
    rmSync(join(repo, 'src/a.ts'))
    const changed: ChangedLines = changedLinesByFile(resolveMergeBase('main', repo), repo)
    expect([...changed.keys()].sort()).toEqual(['src/new.ts', 'src/staged.ts'])
    expect(changed.get('src/new.ts')).toBeNull()
    expect([...changed.get('src/staged.ts')!]).toEqual([1])
  })

  it('does not count lines added on main after the branch forked', () => {
    git('checkout', '-q', 'main')
    write('src/main-only.ts', ['m1'])
    git('add', 'src/main-only.ts')
    git('commit', '-qm', 'main moves on')
    git('checkout', '-q', 'topic')
    write('src/a.ts', ['a1', 'a2', 'a3', 'a4'])
    git('commit', '-qam', 'topic change')
    const changed: ChangedLines = changedLinesByFile(resolveMergeBase('main', repo), repo)
    expect([...changed.keys()]).toEqual(['src/a.ts'])
    expect([...changed.get('src/a.ts')!]).toEqual([4])
  })

  // A user's diff.mnemonicPrefix or diff.noprefix replaces the a/ and b/ path prefixes the
  // parser reads, which made every changed file vanish from the score.
  it.each(['diff.mnemonicPrefix', 'diff.noprefix'])(
    'reads paths the same way when %s is set',
    (setting) => {
      git('config', setting, 'true')
      write('src/a.ts', ['a1', 'a2 changed', 'a3', 'a4 added'])
      git('commit', '-qam', 'change')
      const changed: ChangedLines = changedLinesByFile(resolveMergeBase('main', repo), repo)
      expect([...changed.keys()]).toEqual(['src/a.ts'])
      expect([...changed.get('src/a.ts')!]).toEqual([2, 4])
    }
  )
})

describe('resolveMergeBase', () => {
  it('explains an unresolvable base', () => {
    expect(() => resolveMergeBase('no-such-ref', repo)).toThrow(/Cannot resolve a merge base/)
  })
})

describe('executableChangedLines', () => {
  const entry = {
    statementMap: {
      '0': { start: { line: 1 } },
      '1': { start: { line: 3 } },
      '2': { start: { line: 3 } },
      '3': { start: { line: 7 } }
    },
    s: { '0': 1, '1': 0, '2': 2, '3': 0 }
  }

  it('sums statement hits per line', () => {
    const hits: Map<number, number> = lineHitsForFile(entry)
    expect([...hits]).toEqual([
      [1, 1],
      [3, 2],
      [7, 0]
    ])
  })

  it('keeps only statement-bearing changed lines, in order', () => {
    const hits = lineHitsForFile(entry)
    expect(executableChangedLines(new Set([7, 2, 3, 1]), hits)).toEqual([1, 3, 7])
    expect(executableChangedLines(new Set([2, 4]), hits)).toEqual([])
  })

  it('treats an untracked file as entirely new', () => {
    expect(executableChangedLines(null, lineHitsForFile(entry))).toEqual([1, 3, 7])
  })
})

// #684. A changed file outside vitest's coverage `include` is invisible to the score.
// It used to be skipped silently, which is how #673 shipped ~1,300 lines of extension
// code, not instrumented then, under "PASS — diff coverage 100.00%". The report names a
// changed file that isSourceLike accepts when it has no coverage entry.
describe('isSourceLike', () => {
  it('accepts extension source, the case that motivated this', () => {
    expect(isSourceLike('extension/src/background.ts')).toBe(true)
    expect(isSourceLike('extension/src/popup/PopupApp.tsx')).toBe(true)
  })

  it('accepts the preload bridge too', () => {
    // vitest instruments both trees now, so this matters only for a file with no entry.
    expect(isSourceLike('src/preload/index.ts')).toBe(true)
  })

  it('stays quiet about files a coverage report has no business naming', () => {
    expect(isSourceLike('docs/specs/2026-08-20-thing.md')).toBe(false)
    expect(isSourceLike('pnpm-lock.yaml')).toBe(false)
    expect(isSourceLike('.github/workflows/ci.yml')).toBe(false)
    expect(isSourceLike('website/content/docs/capture-pipeline.mdx')).toBe(false)
  })

  it('does not name the test and tooling trees, which are not what the gate scores', () => {
    expect(isSourceLike('tests/main/services/captureServer.test.ts')).toBe(false)
    expect(isSourceLike('e2e/dashboard-activity.spec.ts')).toBe(false)
    expect(isSourceLike('scripts/diff-coverage.mjs')).toBe(false)
    expect(isSourceLike('src/renderer/env.d.ts')).toBe(false)
  })

  it('names scripts/slop-audit/, the one tooling tree vitest instruments', () => {
    expect(isSourceLike('scripts/slop-audit/cli.mjs')).toBe(true)
    expect(isSourceLike('scripts/slop-audit/lib/files.mjs')).toBe(true)
    expect(isSourceLike('scripts/diff-coverage.mjs')).toBe(false)
  })

  it('names scripts/repo-health/, which vitest instruments as well', () => {
    expect(isSourceLike('scripts/repo-health/cli.mjs')).toBe(true)
    expect(isSourceLike('scripts/repo-health/lib/report.mjs')).toBe(true)
  })

  it('does not name co-located package tests, which coverage excludes like tests/', () => {
    expect(isSourceLike('src/packages/example/tests/example.test.ts')).toBe(false)
    expect(isSourceLike('src/packages/example/tests/fixtures/sample.ts')).toBe(false)
    expect(isSourceLike('src/packages/example/index.ts')).toBe(true)
    expect(isSourceLike('src/packages/example/lib/impl.ts')).toBe(true)
  })

  it('excludes every declaration-file variant, not just .d.ts', () => {
    expect(isSourceLike('src/shared/shim.d.mts')).toBe(false)
    expect(isSourceLike('src/shared/shim.d.cts')).toBe(false)
    expect(isSourceLike('src/shared/real.mts')).toBe(true)
    expect(isSourceLike('src/shared/real.cts')).toBe(true)
  })
})
