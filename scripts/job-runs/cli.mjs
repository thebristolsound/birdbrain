#!/usr/bin/env node
// Publishes the last ten scheduled runs of every scheduled workflow to one issue, so a
// reader that can see issues but not Actions runs can tell whether the jobs are alive.
// Decision: docs/adr/0072.
//
// Usage: node scripts/job-runs/cli.mjs
//
// It prints the issue body, and writes the issue only when DRY_RUN is exactly `false`.
//
// Env in: GITHUB_REPOSITORY (required); GH_TOKEN or GITHUB_TOKEN (the `gh` login when
//         unset); RUN_URL, DRY_RUN and GITHUB_STEP_SUMMARY under the workflow.
//
// Exit codes: 0 the runs were read, whatever they say; 2 could not read or publish them.

import { appendFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createGh } from '../repo-health/lib/gh.mjs'
import { readJobs } from './lib/jobs.mjs'
import { publish, renderBody } from './lib/publish.mjs'

const WORKFLOWS = join(dirname(fileURLToPath(import.meta.url)), '../../.github/workflows')

export const main = (deps = {}) => {
  const {
    env = process.env,
    gh = createGh({ env }),
    folder = WORKFLOWS,
    now = Date.now(),
    appendFile = appendFileSync,
    stdout = console.log,
    stderr = console.error
  } = deps
  try {
    const repo = env.GITHUB_REPOSITORY
    if (!repo) throw new Error('GITHUB_REPOSITORY is not set')
    const body = renderBody({
      jobs: readJobs({ gh, repo, folder, now }),
      repo,
      generatedAt: new Date(now).toISOString(),
      runUrl: env.RUN_URL || null
    })
    stdout(body)
    if (env.GITHUB_STEP_SUMMARY) appendFile(env.GITHUB_STEP_SUMMARY, body)
    const notes = publish({ gh, repo, body, dryRun: env.DRY_RUN !== 'false' })
    for (const note of notes) stderr(`job-runs: ${note}`)
    return 0
  } catch (error) {
    stderr(`job-runs: ${error.message}`)
    return 2
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main()
}
