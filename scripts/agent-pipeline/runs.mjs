import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const key = (value) => createHash('sha256').update(value).digest('hex')
const validRun = (run) =>
  run?.schemaVersion === 1 &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(run.id ?? '') &&
  typeof run.allocation === 'string' &&
  run.allocation.trim().length > 0 &&
  typeof run.startedAt === 'string' &&
  Number.isFinite(Date.parse(run.startedAt))

export function startRun(directory, allocation) {
  if (typeof allocation !== 'string' || !allocation.trim()) throw new Error('missing allocation')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const run = {
    schemaVersion: 1,
    id: randomUUID(),
    allocation,
    startedAt: new Date().toISOString()
  }
  // An interruption after either write retains the lock. No clock or new fingerprint reaps it.
  writeFileSync(join(directory, 'run.lock'), JSON.stringify(run), { flag: 'wx', mode: 0o600 })
  writeFileSync(join(directory, `${key(allocation)}.start.json`), JSON.stringify(run), {
    flag: 'wx',
    mode: 0o600
  })
  return run
}

export function finishRun(directory, run, report) {
  if (!validRun(run)) throw new Error('run ownership or report missing')
  const owner = JSON.parse(readFileSync(join(directory, 'run.lock'), 'utf8'))
  const start = JSON.parse(
    readFileSync(join(directory, `${key(run.allocation)}.start.json`), 'utf8')
  )
  if (
    [owner, start].some(
      (record) =>
        !validRun(record) ||
        record.id !== run.id ||
        record.allocation !== run.allocation ||
        record.startedAt !== run.startedAt
    ) ||
    typeof report !== 'string' ||
    !report.trim()
  ) {
    throw new Error('run ownership or report missing')
  }
  const saved = JSON.parse(readFileSync(report, 'utf8'))
  if (!saved || typeof saved !== 'object' || Array.isArray(saved) || !Object.keys(saved).length)
    throw new Error('run report is empty')
  writeFileSync(
    join(directory, `${key(run.allocation)}.report.json`),
    JSON.stringify({
      ...run,
      completedAt: new Date().toISOString(),
      report
    }),
    { flag: 'wx', mode: 0o600 }
  )
  unlinkSync(join(directory, 'run.lock'))
}

export function resumeRun(directory, allocation, id) {
  const owner = JSON.parse(readFileSync(join(directory, 'run.lock'), 'utf8'))
  const start = JSON.parse(readFileSync(join(directory, `${key(allocation)}.start.json`), 'utf8'))
  if (
    !validRun(owner) ||
    owner.id !== id ||
    owner.allocation !== allocation ||
    JSON.stringify(owner) !== JSON.stringify(start)
  )
    throw new Error('unknown resume ownership')
  return owner
}
