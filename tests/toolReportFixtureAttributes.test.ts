import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const REPO = join(__dirname, '..')
const DIR = 'src/packages/tool-report/tests/fixtures'
const CSV = ['maigret-0.6.7.csv', 'sherlock-0.16.2.csv', 'sherlock-0.16.2-print-all.csv']
const JSON_FILES = [
  'maigret-0.6.7-ndjson.json',
  'maigret-0.6.7-similar-ndjson.json',
  'maigret-0.6.7-simple.json'
]
const FIXTURES = [...CSV, ...JSON_FILES].map((name) => `${DIR}/${name}`)

// The two rules in .gitattributes that keep a checkout from changing the fixture bytes.
const CSV_RULE = `${DIR}/*.csv -text`
const JSON_RULE = `${DIR}/*.json -text`

// A hook or a wrapper can export GIT_DIR and its relatives, which would point every call
// below at the repository that started the test run.
const gitEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))),
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1'
}

const git = (cwd: string, ...args: string[]): Buffer =>
  execFileSync('git', args, { cwd, env: gitEnv, maxBuffer: 64 * 1024 * 1024 })

// The fixtures whose `text` attribute is anything but `unset`, each with what git reports.
function notUnset(cwd: string): string[] {
  const fields = git(cwd, 'check-attr', '-z', 'text', '--', ...FIXTURES)
    .toString('utf8')
    .split('\0')
  const found: string[] = []
  for (let i = 0; i + 2 < fields.length; i += 3) {
    if (fields[i + 2] !== 'unset') found.push(`${fields[i]}: ${fields[i + 2]}`)
  }
  // Absence must not read as a pass: git has to answer for every fixture.
  if (Math.floor(fields.length / 3) !== FIXTURES.length) {
    throw new Error(`git check-attr answered for ${Math.floor(fields.length / 3)} paths`)
  }
  return found
}

const committed = (path: string): Buffer => git(REPO, 'cat-file', 'blob', `HEAD:${path}`)

describe('the tool report fixture attributes', () => {
  const attributes = readFileSync(join(REPO, '.gitattributes'), 'utf8')
  let scratch = ''

  // A scratch repository outside the worktree: the committed fixture bytes and the
  // repository's .gitattributes, added to an index a checkout can be made from.
  beforeAll(() => {
    scratch = mkdtempSync(join(tmpdir(), 'tool-report-fixtures-'))
    git(scratch, 'init', '-q', '-b', 'main')
    writeFileSync(join(scratch, '.gitattributes'), attributes)
    for (const path of FIXTURES) {
      mkdirSync(dirname(join(scratch, path)), { recursive: true })
      writeFileSync(join(scratch, path), committed(path))
    }
    git(scratch, '-c', 'core.autocrlf=false', 'add', '--', '.gitattributes', ...FIXTURES)
  })

  afterAll(() => {
    rmSync(scratch, { recursive: true, force: true })
  })

  it('holds both fixture rules in .gitattributes', () => {
    const rules = attributes.split('\n')
    expect(rules).toContain(CSV_RULE)
    expect(rules).toContain(JSON_RULE)
  })

  it('reports text as unset for all six fixtures in this checkout', () => {
    expect(FIXTURES.length).toBe(6)
    expect(notUnset(REPO)).toEqual([])
  })

  it('holds the committed bytes in this checkout', () => {
    for (const path of FIXTURES) {
      expect(readFileSync(join(REPO, path)).equals(committed(path)), path).toBe(true)
    }
  })

  it('holds the committed blobs in the scratch index', () => {
    for (const path of FIXTURES) {
      const scratchBlob = git(scratch, 'rev-parse', `:${path}`).toString('utf8')
      expect(scratchBlob, path).toBe(git(REPO, 'rev-parse', `HEAD:${path}`).toString('utf8'))
    }
  })

  it('checks out the committed bytes under core.autocrlf=true', () => {
    for (const path of FIXTURES) rmSync(join(scratch, path))
    git(scratch, '-c', 'core.autocrlf=true', 'checkout-index', '--force', '--', ...FIXTURES)
    for (const path of FIXTURES) {
      expect(readFileSync(join(scratch, path)).equals(committed(path)), path).toBe(true)
    }
    expect(notUnset(scratch)).toEqual([])
  })

  // The assertion above is `notUnset(...)` equal to an empty list. With a rule removed it
  // names that rule's fixtures, so the assertion fails for exactly them.
  it.each([
    ['CSV', CSV_RULE, CSV],
    ['JSON', JSON_RULE, JSON_FILES]
  ])('fails the attribute assertion when the %s rule is removed', (_, rule, names) => {
    const without = attributes.split('\n').filter((line) => line !== rule)
    expect(without.length).toBe(attributes.split('\n').length - 1)
    writeFileSync(join(scratch, '.gitattributes'), without.join('\n'))
    try {
      const found = notUnset(scratch)
      expect(found).toEqual(names.map((name) => `${DIR}/${name}: unspecified`))
      expect(() => expect(found).toEqual([])).toThrow()
    } finally {
      writeFileSync(join(scratch, '.gitattributes'), attributes)
    }
    expect(notUnset(scratch)).toEqual([])
  })
})
