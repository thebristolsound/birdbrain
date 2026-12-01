// Holds the next scheduled run when the last one did not finish, so a run that spent its
// session is not given another by the schedule (ADR-0029).
//   run-lock.mjs start     exit 1 when an earlier run started and did not finish
//   run-lock.mjs finish    the last act of every run that reached its report
// The maintainer clears a held run by deleting the file it names.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { dirname, join } from 'path'

const file =
  process.env.FRICTION_RUN_LOCK ??
  join(homedir(), '.local', 'state', 'birdbrain-friction', 'run.lock')

const fail = (message) => {
  console.error(`run-lock: ${message}`)
  process.exit(1)
}

const [action] = process.argv.slice(2)
if (action === 'start') {
  mkdirSync(dirname(file), { recursive: true })
  try {
    writeFileSync(file, `${new Date().toISOString()}\n`, { flag: 'wx' })
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    fail(
      `the run started ${readFileSync(file, 'utf8').trim()} did not finish; the maintainer deletes ${file} to allow another`
    )
  }
} else if (action === 'finish') {
  try {
    rmSync(file)
  } catch (error) {
    fail(`no run to finish: ${error.message}`)
  }
} else fail('expected start or finish')
