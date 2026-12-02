import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const key = (value) => createHash('sha256').update(value).digest('hex')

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
  const owner = JSON.parse(readFileSync(join(directory, 'run.lock'), 'utf8'))
  const start = JSON.parse(
    readFileSync(join(directory, `${key(run.allocation)}.start.json`), 'utf8')
  )
  if (owner.id !== run.id || start.id !== run.id || !report?.trim()) {
    throw new Error('run ownership or report missing')
  }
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
