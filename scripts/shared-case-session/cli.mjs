// Two copies of Birdbrain, a made-up case and a chat, for two agents who work one Shared Case
// through the app's own screens. How to run one: "Shared Case session" in docs/agents/testing.md.

import { readFile } from 'node:fs/promises'
import { parseArgs, USAGE } from './lib/args.mjs'
import { COMPARED } from './lib/compare.mjs'

async function ask(request) {
  const { INFO_FILE, TOKEN_HEADER } = await import('./session.mjs')
  let info
  try {
    info = JSON.parse(await readFile(INFO_FILE, 'utf8'))
  } catch {
    throw new Error('no session is running: start one first')
  }
  const res = await fetch(`http://127.0.0.1:${info.port}/`, {
    method: 'POST',
    headers: { [TOKEN_HEADER]: info.token },
    body: JSON.stringify(request)
  })
  const { ok, result, error } = await res.json()
  if (!ok) throw new Error(error)
  return result
}

async function main(request) {
  if (request.command === 'start') {
    const { startSession } = await import('./session.mjs')
    const { dir, sites } = await startSession(request)
    console.log(`Both copies are open, with ${request.limit} commands for each person.`)
    console.log(`Websites: ${sites.join(' ')}`)
    console.log(`Pictures, diaries and the chat: ${dir}`)
    return 0
  }
  if (request.command === 'desk' && request.tool === 'wait') {
    const seconds = Math.min(Number(request.args[0]) || 10, 60)
    await new Promise((done) => setTimeout(done, seconds * 1000))
    console.log('waited')
    return 0
  }
  const result = await ask(request)
  if (request.command !== 'check') {
    console.log(result)
    return 0
  }
  for (const count of result.counts) console.log(JSON.stringify(count))
  const agree = `The two copies agree on ${COMPARED}.`
  console.log(result.problems.length === 0 ? agree : result.problems.join('\n'))
  console.log(`\nThe answer to the made-up case: ${result.answer}`)
  return result.problems.length === 0 ? 0 : 1
}

let request
try {
  request = parseArgs(process.argv.slice(2))
} catch (e) {
  console.error(`${e.message}\n\n${USAGE}`)
  process.exit(2)
}
try {
  process.exitCode = await main(request)
} catch (e) {
  console.error(`FAILED: ${e.message}`)
  process.exitCode = 2
}
