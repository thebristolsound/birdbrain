import { afterEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
// @ts-expect-error - local script has no declarations
import * as replay from '../../scripts/agent-pipeline/replay.mjs'
// @ts-expect-error - local script has no declarations
import { exportSnapshot } from '../../scripts/agent-pipeline/snapshot.mjs'

const { corpus, candidateInput, fingerprint, replayDecision, runOracle, verifyCandidate } = replay
const directories: string[] = []
afterEach(() =>
  directories.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }))
)

describe('replay configuration and task inputs', () => {
  it('pins all runtime inputs and skips only a completed unchanged configuration', () => {
    const config = {
      model: 'gpt-6.1-sol',
      prompt: 'implement',
      instructions: 'rules',
      toolchain: 'Node 24.23.0'
    }
    const current = fingerprint(config)
    expect(fingerprint({ ...config, model: 'changed' })).not.toBe(current)
    expect(
      replayDecision({ schemaVersion: 1, status: 'completed', fingerprint: current }, current)
        .action
    ).toBe('skip')
    expect(replayDecision(null, current).action).toBe('blocked')
    expect(
      replayDecision({ schemaVersion: 1, status: 'completed', fingerprint: current }, current, true)
        .action
    ).toBe('blocked')
    expect(() => replayDecision({}, current)).toThrow('unknown')
    expect(() => fingerprint({ ...config, prompt: '' })).toThrow('requires')
  })
  it('omits the solution and hidden answers from candidate inputs', () => {
    for (const task of corpus) {
      const input = candidateInput(task)
      expect(input).not.toHaveProperty('knownGood')
      expect(input).not.toHaveProperty('checks')
      expect(input.contract).toBeTruthy()
      expect(input.start).toMatch(/^[a-f0-9]{40}$/)
    }
  })
})

it('checks durable completion and held cases without starting work', () => {
  const dir = mkdtempSync(join(tmpdir(), 'replay-weekly-'))
  directories.push(dir)
  const first = replay.weeklyReplayCheck(process.cwd(), dir)
  expect(first.action).toBe('blocked')
  writeFileSync(
    join(dir, 'completed.json'),
    JSON.stringify({ schemaVersion: 1, status: 'completed', fingerprint: first.fingerprint })
  )
  expect(replay.weeklyReplayCheck(process.cwd(), dir).action).toBe('skip')
  mkdirSync(join(dir, corpus[0].id))
  writeFileSync(join(dir, corpus[0].id, 'run.lock'), 'interrupted')
  expect(replay.weeklyReplayCheck(process.cwd(), dir).action).toBe('blocked')
})

describe.skipIf(process.env.BIRDBRAIN_PIPELINE_PROBES !== '1')(
  'isolated replay verification',
  () => {
    const fixture = () => {
      const temporary = mkdtempSync(join(tmpdir(), 'replay-test-'))
      directories.push(temporary)
      const candidate = join(temporary, 'candidate')
      const task = corpus[0]
      exportSnapshot(process.cwd(), task.start, candidate)
      const source = join(candidate, task.source)
      const good = execFileSync('git', ['show', `${task.knownGood}:${task.source}`], {
        encoding: 'utf8'
      })
      return { temporary, candidate, task, source, good }
    }

    it('accepts both the known fix and a different correct source patch', () => {
      const { candidate, task, source, good } = fixture()
      expect(existsSync(join(candidate, '.git'))).toBe(false)
      expect(existsSync(join(candidate, 'scripts/agent-pipeline/replay/corpus.json'))).toBe(false)
      expect(runOracle(task, candidate).passed).toBe(false)
      writeFileSync(source, good)
      expect(verifyCandidate(process.cwd(), task, candidate).passed).toBe(true)
      const alternative = good.replace(
        "RESERVED_NAMES.test(stem.split('.')[0])",
        "RESERVED_NAMES.test(stem.replace(/\\..*$/, ''))"
      )
      expect(alternative).not.toBe(good)
      writeFileSync(source, alternative)
      expect(verifyCandidate(process.cwd(), task, candidate).passed).toBe(true)
    }, 30_000)

    it('rejects test-disabling and symlink patches before trusting their source', () => {
      const { candidate, task, source, good } = fixture()
      writeFileSync(source, good)
      writeFileSync(join(candidate, 'tests/disable.ts'), 'process.exit(0)')
      expect(() => verifyCandidate(process.cwd(), task, candidate)).toThrow('unapproved')
      rmSync(join(candidate, 'tests/disable.ts'))
      rmSync(source)
      symlinkSync('/etc/passwd', source)
      expect(() => verifyCandidate(process.cwd(), task, candidate)).toThrow('unapproved')
    }, 30_000)

    it('rejects a wrong implementation and a worker that exits without a result', () => {
      const { candidate, task, source } = fixture()
      writeFileSync(source, "export const safeFilename = () => 'capture'")
      expect(verifyCandidate(process.cwd(), task, candidate).passed).toBe(false)
      writeFileSync(source, 'process.exit(0)')
      expect(verifyCandidate(process.cwd(), task, candidate).passed).toBe(false)
    }, 30_000)

    it('keeps host canaries and the read-only oracle outside candidate control', () => {
      const { temporary, candidate, task, source, good } = fixture()
      const secrets = join(temporary, 'hidden')
      mkdirSync(secrets)
      const canaries = ['solution', 'oracle', 'session'].map((name) => join(secrets, name))
      for (const path of canaries) writeFileSync(path, 'private canary')
      writeFileSync(
        source,
        `import {existsSync} from 'node:fs'
      if (${JSON.stringify(canaries)}.some(path => existsSync(path))) throw Error('boundary leaked')
      ${good}`
      )
      expect(runOracle(task, resolve(candidate)).passed).toBe(true)
      writeFileSync(
        source,
        `import {writeFileSync} from 'node:fs'
        writeFileSync('/work/oracle-mutated','bad')
        ${good}`
      )
      expect(runOracle(task, candidate).passed).toBe(false)
      expect(existsSync(join(candidate, 'oracle-mutated'))).toBe(false)
    }, 30_000)
  }
)
