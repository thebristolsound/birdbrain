import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const validSha = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value)
const known = (pr) =>
  typeof pr?.body === 'string' &&
  pr.body.trim().length > 0 &&
  validSha(pr.head?.sha) &&
  validSha(pr.base?.sha) &&
  pr.base.ref === 'main' &&
  Array.isArray(pr.labels) &&
  pr.labels.some((label) => label?.name === 'review:fleet')

export function manualIdentityMatches(before, now) {
  return Boolean(
    known(before) &&
    known(now) &&
    now.state === 'open' &&
    now.draft === false &&
    now.auto_merge === null &&
    now.head.sha === before.head.sha &&
    now.body === before.body &&
    now.base.sha === before.base.sha
  )
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const files = process.argv.slice(2)
  if (files.length !== 2) throw new Error('usage: identity.mjs <before.json> <current.json>')
  const [before, now] = files.map((file) => JSON.parse(readFileSync(file, 'utf8')))
  if (!known(before) || !known(now)) {
    console.error('manual merge: missing or invalid head/base hash, description, or fleet request')
    process.exitCode = 1
  } else if (!manualIdentityMatches(before, now)) {
    console.error('manual merge: identity changed, auto-merge is not known off, or PR is not ready')
    process.exitCode = 1
  }
}
