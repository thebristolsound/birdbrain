import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync, spawnSync } from 'child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join, resolve } from 'path'

const SKILL = resolve(__dirname, '..', '.claude', 'skills', 'curate-friction', 'scripts')
const FIXTURES = resolve(SKILL, '..', '..', 'post-comment', 'scripts', 'fixtures')
const LEDGER = resolve(__dirname, '..', 'docs', 'agents', 'friction-curations.md')

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'friction-curation-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

const write = (path: string, text: string) => {
  const file = join(root, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
  return file
}

const body = (...rows: string[]) =>
  [
    'Friction notes: dispatch cycle',
    '',
    ...rows.map((_, i) => `${i + 1}. Sentence ${i + 1}.`),
    '',
    '<details>',
    '<summary>Each note in full</summary>',
    '',
    '| # | from | kind | anchor | cost | fix |',
    '|---|---|---|---|---|---|',
    ...rows,
    '',
    '</details>',
    '',
    '<details>',
    '<summary>Where these came from</summary>',
    '',
    'Run: https://example.test/run/1',
    '',
    '</details>'
  ].join('\n')

const comment = (created_at: string, text: string, login = 'birdbrain-agent') => ({
  user: { login },
  created_at,
  html_url: `https://example.test/${created_at}`,
  body: text
})

const ROW = '| 1 | reviewer | friction | `a.sh` | one rerun | unknown |'

describe('curate-friction notes.mjs', () => {
  const notes = (comments: unknown[], ledger = '<!-- notes through 2026-11-01T00:00:00Z -->\n') =>
    spawnSync(
      process.execPath,
      [
        join(SKILL, 'notes.mjs'),
        '--comments',
        // gh --slurp wraps each page in an outer array; one comment a page reads them all.
        write('comments.json', JSON.stringify(comments.map((one) => [one]))),
        '--ledger',
        write('ledger.md', ledger)
      ],
      { encoding: 'utf8' }
    )

  it('reads the notes after the marker, with escaped pipes, and reports the newest time', () => {
    const { status, stdout, stderr } = notes([
      comment('2026-11-01T00:00:00Z', body(ROW)),
      comment(
        '2026-11-02T00:00:00Z',
        body(ROW, '| 2 | dispatcher | confusing | `b` | ran `x \\|\\| y` | say so |')
      )
    ])

    expect(status, stderr).toBe(0)
    const read = JSON.parse(stdout)
    expect(read).toMatchObject({ through: '2026-11-02T00:00:00Z', comments: 1, skipped: [] })
    expect(read.notes).toHaveLength(2)
    expect(read.notes[1]).toMatchObject({
      from: 'dispatcher',
      kind: 'confusing',
      what: 'Sentence 2.',
      cost: 'ran `x || y`',
      run: 'https://example.test/run/1'
    })
  })

  it('reads a kind in backticks, and sentences that are all numbered 1', () => {
    const rows = ['| 1 | reviewer | `re-derived` | a | b | c |', ROW.replace('| 1 |', '  | `2` |')]
    const { status, stdout, stderr } = notes([
      comment('2026-11-02T00:00:00Z', body(...rows).replace('2. Sentence 2.', '1. Sentence 2.'))
    ])

    expect(status, stderr).toBe(0)
    const read = JSON.parse(stdout)
    expect(read.notes.map(({ kind }: { kind: string }) => kind)).toEqual(['re-derived', 'friction'])
    expect(read.notes[1].what).toBe('Sentence 2.')
  })

  it.each(['pass-friction.md', 'pass-friction-review.md'])(
    'reads the comment the linter passes as %s',
    (name) => {
      const text = readFileSync(join(FIXTURES, name), 'utf8')
      const { status, stdout, stderr } = notes([
        comment(
          '2026-11-02T00:00:00Z',
          /^Run: /m.test(text) ? text : `${text}\nRun: https://x.test\n`
        )
      ])

      expect(status, stderr).toBe(0)
      expect(JSON.parse(stdout).notes.length).toBeGreaterThan(0)
    }
  )

  it('leaves out numbered lines and rows that the linter does not count', () => {
    const text = body(ROW).replace(
      'Run: ',
      '1. A step.\n2. Another.\n| 9 | not | a | note | at | all |\nRun: '
    )
    const { status, stdout, stderr } = notes([comment('2026-11-02T00:00:00Z', text)])

    expect(status, stderr).toBe(0)
    expect(JSON.parse(stdout).notes).toHaveLength(1)
  })

  it('reads from --since in place of the marker, and refuses an option it does not know', () => {
    const saved = write('c.json', JSON.stringify([[comment('2026-10-02T00:00:00Z', body(ROW))]]))
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [join(SKILL, 'notes.mjs'), '--comments', saved, ...args], {
        encoding: 'utf8'
      })
    const ledger = write('ledger.md', '<!-- notes through 2026-11-01T00:00:00Z -->\n')

    expect(JSON.parse(run('--ledger', ledger).stdout).notes).toHaveLength(0)
    const earlier = run('--ledger', ledger, '--since', '2026-10-01T00:00:00Z')
    expect(JSON.parse(earlier.stdout).notes).toHaveLength(1)
    expect(run('--from', 'x').status).toBe(1)
    expect(run('--since').status).toBe(1)
  })

  it('leaves out a comment from another account, names it, and does not move past it', () => {
    const { status, stdout } = notes([
      comment('2026-11-02T00:00:00Z', body(ROW)),
      comment('2026-11-03T00:00:00Z', body(ROW), 'someone'),
      comment('2026-11-04T00:00:00Z', 'Another comment by the machine account.')
    ])

    expect(status).toBe(0)
    const read = JSON.parse(stdout)
    expect(read.notes).toHaveLength(1)
    expect(read.through).toBe('2026-11-02T00:00:00Z')
    expect(read.skipped).toEqual([
      { url: 'https://example.test/2026-11-03T00:00:00Z', author: 'someone' },
      { url: 'https://example.test/2026-11-04T00:00:00Z', author: 'birdbrain-agent' }
    ])
  })

  it.each([
    ['no comments', [], undefined, 'returned no comments'],
    ['no marker', [comment('2026-11-02T00:00:00Z', body(ROW))], 'no marker\n', '0 markers'],
    [
      'two markers',
      [comment('2026-11-02T00:00:00Z', body(ROW))],
      '<!-- notes through 2026-11-01T00:00:00Z -->\n'.repeat(2),
      '2 markers'
    ],
    [
      'a marker that is not a time',
      [comment('2026-11-02T00:00:00Z', body(ROW))],
      '<!-- notes through yesterday -->\n',
      'not a UTC time'
    ],
    ['a comment with no row', [comment('2026-11-02T00:00:00Z', body())], undefined, 'cannot read'],
    [
      'a row with a missing cell',
      [comment('2026-11-02T00:00:00Z', body('| 1 | reviewer | friction | a | b |'))],
      undefined,
      'cannot read'
    ],
    [
      'a row of an unknown kind',
      [comment('2026-11-02T00:00:00Z', body(ROW.replace('friction', 'other')))],
      undefined,
      'cannot read'
    ],
    [
      'a row with an empty cell',
      [comment('2026-11-02T00:00:00Z', body('| 1 | reviewer | friction | a | | c |'))],
      undefined,
      'cannot read'
    ],
    [
      'a row it cannot see beside one it can',
      [comment('2026-11-02T00:00:00Z', body(ROW).replace('1. Sentence', '1. One.\n2. Sentence'))],
      undefined,
      '1 rows and 2 sentences'
    ],
    [
      'a comment with no run link',
      [comment('2026-11-02T00:00:00Z', body(ROW).replace(/^Run: .*$/m, ''))],
      undefined,
      'no run link'
    ],
    [
      'a note with no sentence',
      [comment('2026-11-02T00:00:00Z', body(ROW).replace(/^1\. .*$/m, ''))],
      undefined,
      'sentences'
    ]
  ])('fails on %s', (_, comments, ledger, message) => {
    const { status, stdout, stderr } = notes(comments, ledger)

    expect(status).toBe(1)
    expect(stdout).toBe('')
    expect(stderr).toContain(message)
  })

  it('fails when the ledger is absent', () => {
    const { status, stderr } = spawnSync(
      process.execPath,
      [join(SKILL, 'notes.mjs'), '--ledger', join(root, 'absent.md')],
      { encoding: 'utf8' }
    )

    expect(status).toBe(1)
    expect(stderr).toContain('cannot read the ledger')
  })

  it('finds its marker in the tracked ledger', () => {
    const { status, stderr } = spawnSync(
      process.execPath,
      [
        join(SKILL, 'notes.mjs'),
        '--comments',
        write('comments.json', JSON.stringify([[comment('2020-01-01T00:00:00Z', body(ROW))]])),
        '--ledger',
        LEDGER
      ],
      { encoding: 'utf8' }
    )

    expect(status, stderr).toBe(0)
  })
})

describe('curate-friction run-lock.mjs', () => {
  const file = () => join(root, 'state', 'run.lock')
  const lock = (...args: string[]) =>
    spawnSync(process.execPath, [join(SKILL, 'run-lock.mjs'), ...args], {
      encoding: 'utf8',
      env: { ...process.env, FRICTION_RUN_LOCK: file() }
    })

  it('holds a run after one that did not finish, and allows one after one that did', () => {
    expect(lock('start').status).toBe(0)
    const held = lock('start')
    expect(held.status).toBe(1)
    expect(held.stderr).toContain(file())
    expect(existsSync(file())).toBe(true)

    expect(lock('finish').status).toBe(0)
    expect(lock('start').status).toBe(0)
  })

  it('fails to finish a run that did not start, and on an unknown action', () => {
    const unstarted = lock('finish')
    expect(unstarted.status).toBe(1)
    expect(unstarted.stderr).toContain('no run to finish')
    expect(lock().status).toBe(1)
  })
})

describe('curate-friction scope.mjs', () => {
  // The machine's own git settings (signing, a global excludes file) must not reach these.
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], {
      cwd: root,
      env: gitEnv,
      encoding: 'utf8'
    })
  const scope = (...args: string[]) =>
    spawnSync(process.execPath, [join(SKILL, 'scope.mjs'), ...args], {
      cwd: root,
      env: gitEnv,
      encoding: 'utf8'
    })

  beforeEach(() => {
    git('init', '-q', '-b', 'main')
    write('.claude/skills/merge-pr/SKILL.md', 'merge\n'.repeat(20))
    git('add', '.claude')
    git('commit', '-qm', 'base')
    git('checkout', '-q', '-b', 'friction/2026-12-07')
  })

  it.each([
    '.claude/agents/birdbrain-implementer.md',
    '.claude/hooks/vale-prose.sh',
    'scripts/setup-worktree.sh',
    'scripts/install-tools.sh',
    'tests/installTools.test.ts',
    'tests/verifyBeforeStopHook.test.ts'
  ])('accepts %s', (path) => {
    write(path, 'a')

    const { status, stderr } = scope('--base', 'main')

    expect(status, stderr).toBe(0)
  })

  it('accepts committed and uncommitted changes inside the list', () => {
    write('.claude/skills/dispatch/SKILL.md', 'a')
    git('add', '.claude')
    git('commit', '-qm', 'change')
    write('docs/agents/friction-curations.md', 'b')

    const { status, stdout, stderr } = scope('--base', 'main')

    expect(status, stderr).toBe(0)
    expect(stdout).toContain('2 changed files')
  })

  it.each([
    '.github/workflows/dispatch.yml',
    '.github/scripts/merge/gate.mjs',
    '.github/scripts/dispatch/redact.sh',
    '.claude/skills/post-pr-body/scripts/lint-body.mjs',
    '.claude/settings.json',
    '.claude/hooks/guard-maintainer-labels.sh',
    '.claude/hooks/test-guard-maintainer-labels.sh',
    '.claude/skills/curate-friction/scripts/scope.mjs',
    'scripts/diff-coverage.mjs',
    'tests/frictionCuration.test.ts',
    'docs/adr/0001-a.md',
    'src/main/index.ts',
    'package.json'
  ])('refuses %s', (path) => {
    write('docs/agents/testing.md', 'a')
    write(path, 'a')

    const { status, stderr } = scope('--base', 'main')

    expect(status).toBe(1)
    expect(stderr).toContain(path)
    expect(stderr).not.toContain('docs/agents/testing.md')
  })

  it('refuses a file the commits change and the working tree restores', () => {
    write('package.json', 'a')
    git('add', 'package.json')
    git('commit', '-qm', 'change')
    git('rm', '-q', 'package.json')
    write('docs/agents/testing.md', 'a')

    const { status, stderr } = scope('--base', 'main')

    expect(status).toBe(1)
    expect(stderr).toContain('package.json')
  })

  it('refuses an unstaged edit to a tracked file', () => {
    write('.claude/skills/merge-pr/SKILL.md', 'changed')
    write('docs/agents/testing.md', 'a')

    const { status, stderr } = scope('--base', 'main')

    expect(status).toBe(1)
    expect(stderr).toContain('.claude/skills/merge-pr/SKILL.md')
  })

  it('refuses a file the index changes and the working tree restores', () => {
    write('package.json', 'a')
    git('add', 'package.json')
    rmSync(join(root, 'package.json'))
    write('docs/agents/testing.md', 'a')

    const { status, stderr } = scope('--base', 'main')

    expect(status).toBe(1)
    expect(stderr).toContain('package.json')
  })

  it('refuses a move out of a refused folder', () => {
    git('mv', '.claude/skills/merge-pr/SKILL.md', '.claude/skills/moved.md')

    const { status, stderr } = scope('--base', 'main')

    expect(status).toBe(1)
    expect(stderr).toContain('.claude/skills/merge-pr/SKILL.md')
  })

  it('accepts twenty files and refuses one more', () => {
    for (let i = 0; i < 20; i++) write(`docs/agents/page-${i}.md`, 'a')
    expect(scope('--base', 'main').status).toBe(0)

    write('docs/agents/page-20.md', 'a')
    expect(scope('--base', 'main').status).toBe(1)
  })

  it('fails with nothing to check, and on a base it cannot read', () => {
    const empty = scope('--base', 'main')

    expect(empty.status).toBe(1)
    expect(empty.stderr).toContain('nothing was checked')
    expect(scope('--base', 'absent').status).not.toBe(0)
    expect(scope('--base').status).toBe(1)
  })
})
