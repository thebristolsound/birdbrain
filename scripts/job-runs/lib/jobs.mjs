// Reads which workflows run on a schedule, from the files in the checkout, and the last
// scheduled runs of each, from the Actions API. Missing input throws: a job left out of
// the table would read as a job with nothing wrong.

import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describeSchedule, nthFireAfter } from './cron.mjs'

export const RUNS = 10
// A job is overdue once this many scheduled starts have passed since its last run began.
// GitHub starts scheduled runs late and sometimes drops one, so a single miss is normal.
export const MISSED_STARTS = 3
const FAILED = ['failure', 'timed_out', 'startup_failure']

// The cron lines under `on: schedule:`. Nothing is installed, so there is no YAML parser
// here. A `schedule:` key with no cron line read under it throws instead of being skipped.
export const schedulesOf = (text, file) => {
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex((line) => /^ {2}schedule:\s*(#.*)?$/.test(line))
  if (start === -1) {
    if (lines.some((line) => /^\s*[^#\s].*\bschedule:/.test(line) || /^\s+schedule:/.test(line))) {
      throw new Error(`${file} has a schedule this tool cannot read`)
    }
    return []
  }
  const crons = []
  for (const line of lines.slice(start + 1)) {
    if (/^\s*(#.*)?$/.test(line)) continue
    if (!/^ {4}/.test(line)) break
    const match = /^ {4}- cron: (['"])([^'"]+)\1\s*(#.*)?$/.exec(line)
    if (!match) throw new Error(`${file} has a schedule line this tool cannot read: ${line.trim()}`)
    crons.push(match[2])
  }
  if (crons.length === 0) throw new Error(`${file} has a schedule with no cron line`)
  return crons
}

export const scheduledWorkflows = (folder) => {
  const jobs = readdirSync(folder)
    .filter((file) => /\.ya?ml$/.test(file))
    .sort()
    .map((file) => {
      const text = readFileSync(join(folder, file), 'utf8')
      const crons = schedulesOf(text, file)
      const name = /^name: (.+)$/m.exec(text)?.[1].trim() ?? file
      return { file, name, crons }
    })
    .filter((job) => job.crons.length > 0)
  if (jobs.length === 0) throw new Error(`no scheduled workflow found in ${folder}`)
  return jobs
}

const readRuns = (gh, repo, file) => {
  // Only scheduled runs that finished: a run started by hand says nothing about the schedule.
  const query = `event=schedule&status=completed&per_page=${RUNS}`
  const answer = gh([`repos/${repo}/actions/workflows/${file}/runs?${query}`])
  if (!Array.isArray(answer?.workflow_runs)) {
    throw new Error(`GitHub returned no run list for ${file}`)
  }
  return answer.workflow_runs.map((run) => {
    if (!Number.isInteger(run?.id) || !run.conclusion || Number.isNaN(Date.parse(run.created_at))) {
      throw new Error(`GitHub returned an incomplete run for ${file}`)
    }
    return { id: run.id, conclusion: run.conclusion, at: run.created_at }
  })
}

const streakOf = (runs) => {
  const end = runs.findIndex((run) => !FAILED.includes(run.conclusion))
  return end === -1 ? runs.length : end
}

export const readJobs = ({ gh, repo, folder, now }) =>
  scheduledWorkflows(folder).map(({ file, name, crons }) => {
    const state = gh([`repos/${repo}/actions/workflows/${file}`])?.state
    if (typeof state !== 'string') throw new Error(`GitHub returned no state for ${file}`)
    const runs = readRuns(gh, repo, file)
    // No run yet means no start to count from, and a paused job is not late.
    const due =
      runs.length > 0 && state === 'active'
        ? nthFireAfter(crons, Date.parse(runs[0].at), MISSED_STARTS)
        : null
    return {
      file,
      workflow: name,
      schedule: describeSchedule(crons),
      state,
      failed: runs.filter((run) => FAILED.includes(run.conclusion)).length,
      failureStreak: streakOf(runs),
      overdueAfter: due === null ? null : new Date(due).toISOString(),
      overdue: due === null ? 'unknown' : now > due ? 'yes' : 'no',
      runs
    }
  })
