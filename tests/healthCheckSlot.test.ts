import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'child_process'
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'fs'
import { tmpdir } from 'os'
import { delimiter, join, resolve } from 'path'

// check.sh's token slot block, run from a copy whose neighbouring probes pass and whose
// `gh` accepts the token and reports every workflow disabled, so the only findings left
// are the slot ones. The workflows compare the slot with `== 'b'`, which GitHub evaluates
// without regard to case, so the check must read `B` as slot B too.
const SCRIPT = resolve(__dirname, '../.github/scripts/health/check.sh')
const LOGIN = 'birdbrain-agent'

const GH = `#!/usr/bin/env bash
case "$*" in
  *'api user'*) echo ${LOGIN} ;;
  *) echo disabled_manually ;;
esac
`

let root: string

const check = (slot: string | undefined, slotBSet: boolean) => {
  const env: Record<string, string | undefined> = {
    ...process.env,
    PATH: `${join(root, 'bin')}${delimiter}${process.env.PATH}`,
    GITHUB_OUTPUT: join(root, 'output'),
    GITHUB_REPOSITORY: 'owner/repo',
    BIRDBRAIN_AGENT_GH_TOKEN: 'token',
    BIRDBRAIN_AGENT_GH_LOGIN: LOGIN,
    BIRDBRAIN_AGENT_GH_TOKEN_EXPIRES: '2099-01-01',
    BIRDBRAIN_AGENT_GH_TOKEN_B_SET: String(slotBSet),
    BIRDBRAIN_AGENT_GH_TOKEN_SLOT: slot
  }
  if (slot === undefined) delete env.BIRDBRAIN_AGENT_GH_TOKEN_SLOT
  const result = spawnSync('bash', [join(root, 'scripts', 'check.sh')], {
    cwd: root,
    encoding: 'utf8',
    env
  })
  expect(result.status, result.stderr).toBe(0)
  return readFileSync(join(root, '.health', 'findings.md'), 'utf8')
}

describe('check.sh token slot', () => {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'health-slot-'))
    mkdirSync(join(root, 'bin'))
    mkdirSync(join(root, 'scripts'))
    writeFileSync(join(root, 'bin', 'gh'), GH)
    chmodSync(join(root, 'bin', 'gh'), 0o755)
    copyFileSync(SCRIPT, join(root, 'scripts', 'check.sh'))
    writeFileSync(join(root, 'scripts', 'claude-token.sh'), 'exit 0\n')
    writeFileSync(join(root, 'scripts', 'stall.sh'), 'exit 0\n')
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it.each([
    ['unset', undefined, false],
    ['a', 'a', false],
    ['A', 'A', false],
    ['b with slot B filled', 'b', true],
    ['B with slot B filled', 'B', true]
  ])('reports nothing for %s', (_name, slot, slotBSet) => {
    expect(check(slot, slotBSet)).toBe('')
  })

  it.each(['b', 'B'])('reports %s with slot B empty, which reads slot A', (slot) => {
    expect(check(slot, false)).toBe(
      `- BIRDBRAIN_AGENT_GH_TOKEN_SLOT is ${slot} but slot B is empty (workflows are reading slot A)\n`
    )
  })

  it('reports a value that is neither slot, which reads slot A', () => {
    expect(check('c', true)).toBe(
      "- BIRDBRAIN_AGENT_GH_TOKEN_SLOT is 'c'; set it to a or b (workflows are reading slot A)\n"
    )
  })
})
