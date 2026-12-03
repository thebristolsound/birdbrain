import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Buffer } from 'node:buffer'
import { isDeepStrictEqual } from 'node:util'
import { spawnSync } from 'node:child_process'
import { HELD_ENV } from '../test-suite-lock.mjs'
import { sandbox } from './sandbox.mjs'
import { exportSnapshot } from './snapshot.mjs'
import { scanTree } from './replay/tree.mjs'
import { proofCliResults } from './replay-proof.mjs'
import { runtimeDigest } from './model.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
export const corpus = JSON.parse(readFileSync(join(HERE, 'replay/corpus.json'))).cases

export function fingerprint({ model, prompt, instructions, toolchain, cases = corpus }) {
  if (
    [model, prompt, instructions, toolchain].some(
      (value) => typeof value !== 'string' || !value.trim()
    )
  ) {
    throw new Error('replay fingerprint requires model, prompt, instructions, and toolchain')
  }
  if (!Array.isArray(cases) || cases.length !== 3)
    throw new Error('replay requires three pinned cases')
  return createHash('sha256')
    .update(JSON.stringify({ model, prompt, instructions, toolchain, cases }))
    .digest('hex')
}

export function replayDecision(completed, current, held = false, ready = false) {
  if (held)
    return { action: 'blocked', reason: 'unfinished allocation requires maintainer inspection' }
  if (!/^[a-f0-9]{64}$/.test(current)) throw new Error('invalid replay fingerprint')
  if (
    completed !== null &&
    (completed?.schemaVersion !== 1 ||
      completed.status !== 'completed' ||
      !/^[a-f0-9]{64}$/.test(completed.fingerprint))
  )
    throw new Error('unknown replay completion record')
  if (completed?.fingerprint === current)
    return { action: 'skip', reason: 'configuration unchanged' }
  if (ready)
    return { action: 'replay', reason: 'configuration changed; controller allocation required' }
  return {
    action: 'blocked',
    reason: 'model tool confinement has not passed; no replay session started'
  }
}

export function candidateInput(task) {
  return {
    id: task.id,
    start: task.start,
    contract: task.contract,
    allowed: task.allowed,
    instructions:
      'Return a local source patch in the allowed paths. Finish without publishing. Tests, runners, dependencies, and symlink changes are rejected.'
  }
}

export function replayConfigurationFingerprint(
  repository,
  model,
  toolchain = `${process.version}/${process.platform}/${process.arch}`,
  policies = replayPolicies(repository)
) {
  return fingerprint({
    model,
    toolchain,
    ...policies
  })
}

export function replayPolicies(repository, controller = repository) {
  return {
    prompt: readFileSync(join(controller, '.claude/agents/birdbrain-implementer.md'), 'utf8'),
    instructions:
      readFileSync(join(repository, 'CLAUDE.md'), 'utf8') +
      readFileSync(join(controller, '.claude/skills/replay-implementer/SKILL.md'), 'utf8')
  }
}

export function weeklyReplayCheck(repository, stateDirectory, model = 'gpt-6.1-sol') {
  const proofPath = join(dirname(stateDirectory), 'isolation.json')
  let toolchain
  let ready = false
  if (existsSync(proofPath)) {
    const proof = JSON.parse(readFileSync(proofPath, 'utf8'))
    toolchain = runtimeDigest()
    ready =
      proof.schemaVersion === 1 &&
      proof.runtimeDigest === toolchain &&
      proof.hostReadDenied === true &&
      proof.planningWriteDenied === true &&
      proof.unapprovedCallDenied === true &&
      proof.appServerIntercepted === true &&
      proof.modelRequestsForwarded === 0
  }
  const current = replayConfigurationFingerprint(repository, model, toolchain)
  const list = (path) => {
    try {
      return readdirSync(path)
    } catch (error) {
      if (error.code === 'ENOENT') return []
      throw error
    }
  }
  const entries = list(stateDirectory)
  const held =
    entries.includes('run.lock') ||
    corpus.some((task) => list(join(stateDirectory, task.id)).includes('run.lock'))
  let completed = null
  if (entries.includes('completed.json'))
    completed = JSON.parse(readFileSync(join(stateDirectory, 'completed.json')))
  else if (entries.length && !held)
    throw new Error('replay state exists without a completion record')
  return {
    ...replayDecision(completed, current, held, ready),
    fingerprint: current,
    model,
    stateDirectory,
    modelUsage: null
  }
}

export function runOracle(task, work) {
  if (task.kind === 'capture-proof-cli') {
    try {
      const actual = proofCliResults(task, work)
      const passed = isDeepStrictEqual(
        actual,
        task.checks.map(([, , value]) => value)
      )
      return {
        passed,
        reason: passed ? null : 'CLI oracle result mismatch',
        checks: task.checks[0][2].length
      }
    } catch (error) {
      return { passed: false, reason: error.message }
    }
  }
  const temporary = mkdtempSync(join(tmpdir(), 'birdbrain-oracle-'))
  try {
    // Only calls enter the worker. Expected answers remain in the trusted controller.
    const calls = task.checks.map(([name, args]) => ({ name, args }))
    const driver = `
      import {registerHooks} from 'node:module'
      registerHooks({resolve(specifier,context,nextResolve) {
        if (specifier.startsWith('@shared/')) return nextResolve('file:///work/src/shared/'+specifier.slice(8)+'.ts',context)
        return nextResolve(specifier,context)
      }})
      const module = await import('file:///work/${task.source}')
      const calls = ${JSON.stringify(calls)}
      const results = []
      for (const {name,args} of calls) results.push(await module[name](...args))
      process.stdout.write(JSON.stringify(results))
    `
    writeFileSync(join(temporary, 'oracle-worker.mjs'), driver)
    let output
    try {
      output = sandbox({
        work,
        readOnlyWork: true,
        input: temporary,
        command: ['/runtime/node'],
        args: ['/input/oracle-worker.mjs'],
        timeout: 15_000
      })
    } catch (error) {
      return { passed: false, reason: error.message }
    }
    let actual
    try {
      actual = JSON.parse(output)
    } catch {
      return { passed: false, reason: 'worker returned no complete result' }
    }
    const expected = task.checks.map(([, , value]) => value)
    return {
      passed: isDeepStrictEqual(actual, expected),
      checks: expected.length,
      reason: isDeepStrictEqual(actual, expected) ? null : 'oracle result mismatch'
    }
  } finally {
    rmSync(temporary, { recursive: true, force: true })
  }
}

export function verifyCandidate(repository, task, candidate) {
  const startedAt = Date.now()
  const temporary = mkdtempSync(join(tmpdir(), 'birdbrain-replay-'))
  try {
    const base = join(temporary, 'baseline')
    exportSnapshot(repository, task.start, base)
    const initial = scanTree(base, task.allowed)
    const input = join(temporary, 'stager')
    mkdirSync(input)
    writeFileSync(join(input, 'tree.mjs'), readFileSync(join(HERE, 'replay/tree.mjs')))
    // Inspect candidate files inside isolation too. A symlink race cannot read host secrets.
    const staged = JSON.parse(
      sandbox({
        work: resolve(candidate),
        input,
        command: ['/runtime/node'],
        args: ['/input/tree.mjs', JSON.stringify(task.allowed)]
      })
    )
    const changed = [
      ...new Set([...Object.keys(initial.files), ...Object.keys(staged.files)])
    ].filter((name) => initial.files[name] !== staged.files[name])
    if (!changed.length) throw new Error('candidate contains no source patch')
    if (changed.some((name) => !task.allowed.includes(name) || !staged.sources[name])) {
      throw new Error(
        'candidate changed tests, runner, dependencies, symlinks, or other unapproved files'
      )
    }
    for (const name of changed) {
      mkdirSync(dirname(join(base, name)), { recursive: true })
      writeFileSync(join(base, name), Buffer.from(staged.sources[name], 'base64'))
    }
    return {
      ...runOracle(task, base),
      changed,
      scope: task.scope,
      durationMs: Date.now() - startedAt,
      modelUsage: null,
      fixRounds: null
    }
  } finally {
    rmSync(temporary, { recursive: true, force: true })
  }
}

export function checkFixtures(repository) {
  return corpus.map((task) => {
    const temporary = mkdtempSync(join(tmpdir(), 'birdbrain-fixture-'))
    try {
      exportSnapshot(repository, task.start, join(temporary, 'bad'))
      exportSnapshot(repository, task.knownGood, join(temporary, 'good'))
      const baseline = runOracle(task, join(temporary, 'bad'))
      const knownGood = runOracle(task, join(temporary, 'good'))
      if (baseline.passed || !knownGood.passed)
        throw new Error(`invalid replay fixture: ${task.id}`)
      return { id: task.id, baseline, knownGood, scope: task.scope }
    } finally {
      rmSync(temporary, { recursive: true, force: true })
    }
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.env[HELD_ENV]) {
    const result = spawnSync(
      process.execPath,
      [
        join(HERE, '../test-suite-lock.mjs'),
        process.execPath,
        fileURLToPath(import.meta.url),
        ...process.argv.slice(2)
      ],
      { stdio: 'inherit' }
    )
    if (result.error) throw result.error
    process.exit(result.status ?? 1)
  }
  const [action, id, candidate] = process.argv.slice(2)
  if (action === 'weekly-check') {
    const result = weeklyReplayCheck(
      process.cwd(),
      id ?? join(homedir(), '.local/state/birdbrain-pipeline/replay')
    )
    console.log(JSON.stringify(result, null, 2))
    if (result.action === 'blocked') process.exitCode = 2
  } else if (action === 'fixtures')
    console.log(JSON.stringify(checkFixtures(process.cwd()), null, 2))
  else if (action === 'verify' && candidate) {
    const task = corpus.find((row) => row.id === id)
    if (!task) throw new Error('unknown replay case')
    const result = verifyCandidate(process.cwd(), task, candidate)
    console.log(JSON.stringify(result, null, 2))
    if (!result.passed) process.exitCode = 1
  } else
    throw new Error(
      'usage: replay.mjs fixtures | verify <case-id> <candidate-directory> | weekly-check [state-directory]'
    )
}
