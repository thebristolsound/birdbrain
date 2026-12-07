#!/usr/bin/env node
// Entry point for the roadmap status: what waits on the maintainer, what is in
// flight, what comes next in each lane, and where the tracker disagrees with itself.
//
// Why this exists: the roadmap's order lived in the prose of one issue, and nothing
// tied the other open issues to it, so "where is everything" had no answer short of
// reading the tracker. The roadmap is now a tree of sub-issues, and this command
// computes the answer from it. Decision: docs/adr/0066.
//
// The status is a view. It reads GitHub and, with --publish, rewrites one issue. It
// never labels, queues, closes or reorders anything, and it calls no model.
//
// Usage: node scripts/roadmap/cli.mjs [--json | --markdown] [--publish]
//
// --publish keeps the one open `roadmap-status` issue up to date. It writes only when
// DRY_RUN is exactly `false`; anything else prints the writes it would make.
//
// Env in: GITHUB_REPOSITORY (the repository of the current folder when unset);
//         GH_TOKEN or GITHUB_TOKEN (the `gh` login when unset); RUN_URL, DRY_RUN and
//         GITHUB_STEP_SUMMARY under the workflow.
//
// Exit codes: 0 the status was produced, whatever it says; 2 could not read the
// roadmap, or could not publish.

import { appendFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { createGh } from '../repo-health/lib/gh.mjs'
import { publish } from './lib/publish.mjs'
import { readSnapshot } from './lib/read.mjs'
import { renderJson, renderMarkdown, renderText } from './lib/render.mjs'
import { computeStatus } from './lib/status.mjs'

export const USAGE = 'usage: roadmap [--json | --markdown] [--publish]'

export const parseArgs = (argv) => {
  const options = { format: 'text', publish: false }
  for (const arg of argv) {
    if (arg === '--publish') {
      options.publish = true
    } else if (arg === '--json' || arg === '--markdown') {
      if (options.format !== 'text') throw new Error(`choose one output format\n${USAGE}`)
      options.format = arg.slice(2)
    } else {
      throw new Error(`unknown argument "${arg}"\n${USAGE}`)
    }
  }
  return options
}

// `gh api` fills `{owner}` and `{repo}` from the folder it runs in.
const repositoryOf = (gh) => {
  const name = gh(['repos/{owner}/{repo}'])?.full_name
  if (typeof name !== 'string' || !name.includes('/')) {
    throw new Error('could not tell which repository this folder belongs to')
  }
  return name
}

// GitHub, the clock, the environment and the console are injectable so the tests
// drive main() without a network. The defaults are the real thing.
export const main = (argv, deps = {}) => {
  const {
    env = process.env,
    gh = createGh({ env }),
    now = () => Date.now(),
    appendFile = appendFileSync,
    stdout = console.log,
    stderr = console.error
  } = deps
  const log = (line) => stderr(`roadmap: ${line}`)

  let options
  let repo
  let status
  try {
    options = parseArgs(argv)
    repo = env.GITHUB_REPOSITORY || repositoryOf(gh)
    status = computeStatus(readSnapshot({ gh, repo }), { now: now() })
  } catch (error) {
    log(error.message)
    return 2
  }

  const runUrl = env.RUN_URL || null
  const notes = []
  let failed = false
  if (options.publish) {
    try {
      const outcome = publish({ gh, repo, status, runUrl, dryRun: env.DRY_RUN !== 'false' })
      notes.push(
        ...outcome.writes.map((write) => (outcome.dryRun ? `would ${write}` : `did ${write}`))
      )
      if (outcome.dryRun) notes.push('dry run: nothing was written (DRY_RUN is not "false")')
      if (outcome.duplicates.length > 0) {
        notes.push(
          `more than one open roadmap-status issue; used #${outcome.issue}, ` +
            `ignored ${outcome.duplicates.map((number) => `#${number}`).join(', ')}`
        )
      }
    } catch (error) {
      // The status was computed, so the run's summary still shows it.
      notes.push(`could not publish: ${error.message}`)
      failed = true
    }
  }

  if (options.format === 'text') stdout(renderText(status))
  else if (options.format === 'json') stdout(renderJson(status))
  else stdout(renderMarkdown(status, { runUrl }))
  for (const note of notes) log(note)

  if (env.GITHUB_STEP_SUMMARY) {
    appendFile(
      env.GITHUB_STEP_SUMMARY,
      `${renderMarkdown(status, { runUrl })}\n${notes.map((note) => `- ${note}`).join('\n')}\n`
    )
  }
  return failed ? 2 : 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2))
}
