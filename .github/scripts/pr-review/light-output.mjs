#!/usr/bin/env node
// Renders the light review's structured output as a verdict comment (ADR-0046).
// Usage: light-output.mjs <findings.json> <reviewed sha>, verdict on stdout.
// The output is validated again here: the artifact crosses jobs, and the job that posts must not
// rely on the model CLI having enforced the schema. Invalid output exits 1 and writes nothing,
// so post.sh labels the PR `review:failed`.
import { readFileSync } from 'node:fs'
import { jargonIn } from '../../../.claude/skills/post-pr-body/scripts/layers.mjs'

const MAX_FINDINGS = 5
const SEVERITIES = ['BLOCKING', 'NON-BLOCKING']
const LIMITS = { file: 300, plain: 300, detail: 2000, failure_scenario: 1500 }
const SUMMARY_LIMIT = 600
// GitHub refuses a comment over 65536 characters, and escaping lengthens model text.
const MAX_COMMENT = 60000
// lib.sh's last_verdict reads this line back to tell a light verdict from a full one.
export const DEPTH_LINE = 'Depth: light'
const NOTE =
  'This was a light review: one read of the change and its description, with no tests run.'

const isText = (value, max) =>
  typeof value === 'string' && value.trim() !== '' && value.length <= max

/** The reason `output` is not a light review's output, or null. */
export function invalidReason(output) {
  if (!output || typeof output !== 'object' || Array.isArray(output)) return 'not an object'
  const extra = Object.keys(output).filter((key) => key !== 'summary' && key !== 'findings')
  if (extra.length) return `unknown field ${extra[0]}`
  if (!isText(output.summary, SUMMARY_LIMIT)) return 'summary is missing, empty or too long'
  if (!Array.isArray(output.findings)) return 'findings is not a list'
  if (output.findings.length > MAX_FINDINGS)
    return `${output.findings.length} findings; the limit is ${MAX_FINDINGS}`
  for (const [i, finding] of output.findings.entries()) {
    const at = `finding ${i + 1}`
    if (!finding || typeof finding !== 'object' || Array.isArray(finding))
      return `${at} is not an object`
    const unknown = Object.keys(finding).filter(
      (key) => key !== 'severity' && key !== 'line' && !Object.hasOwn(LIMITS, key)
    )
    if (unknown.length) return `${at} has the unknown field ${unknown[0]}`
    if (!SEVERITIES.includes(finding.severity)) return `${at} has no valid severity`
    if (!Number.isInteger(finding.line)) return `${at} has no line number`
    for (const [key, max] of Object.entries(LIMITS)) {
      if (!isText(finding[key], max)) return `${at}: ${key} is missing, empty or too long`
    }
  }
  return null
}

// One line of model text made safe to post under the machine account: no line break, no HTML
// or character reference, no link or image, no reference to another issue, and no mention,
// which would ping an account or start a review bot. The empty comment splits a mention,
// an issue reference or a bare address and renders as nothing.
// A backslash is escaped in the same pass as the characters it escapes, so model text cannot
// bring its own backslash to undo one.
const clean = (value, escaped) =>
  value
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(escaped, '\\$&')
    .replace(/@/g, '@<!-- -->')
    .replace(/#(?=\d)/g, '#<!-- -->')
    .replace(/:\/\//g, ':<!-- -->//')

const inline = (value) => clean(value, /[\\[\]]/g)
const cell = (value) => clean(value, /[\\[\]|]/g)

/** The verdict comment for a valid output reviewed at `sha`. Throws on an invalid one. */
export function renderVerdict(output, sha) {
  const reason = invalidReason(output)
  if (reason) throw new Error(`the light review's output is invalid: ${reason}`)
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('the reviewed commit is not a full commit id')
  const { findings, summary } = output
  const blocking = findings.some(({ severity }) => severity === 'BLOCKING')
  const lines = [
    `**Review verdict: ${blocking ? 'request changes' : 'approve for human review'}**`,
    '',
    findings.length ? NOTE : `${NOTE} It found nothing to report.`,
    ''
  ]
  findings.forEach(({ plain }, i) => {
    const sentence = inline(plain)
    // The comment linter refuses jargon on the top layer, and a refused verdict posts nothing.
    lines.push(
      `${i + 1}. ${jargonIn(sentence) ? `Finding ${i + 1} is explained in the full report below.` : sentence}`
    )
  })
  if (findings.length) lines.push('')
  lines.push(
    '<details>',
    '<summary>Full report</summary>',
    '',
    `Reviewed commit: ${sha}`,
    '',
    DEPTH_LINE,
    '',
    `Summary: ${inline(summary)}`,
    ''
  )
  if (findings.length) {
    lines.push('| # | severity | file:line | finding |', '|---|---|---|---|')
    findings.forEach(({ severity, file, line, detail }, i) => {
      lines.push(
        `| ${i + 1} | ${severity.toLowerCase()} | ${cell(file)}:${line} | ${cell(detail)} |`
      )
    })
    lines.push('')
    findings.forEach(({ failure_scenario: scenario }, i) => {
      lines.push(`Failure scenario for ${i + 1}: ${inline(scenario)}`, '')
    })
  }
  lines.push('</details>')
  const verdict = `${lines.join('\n')}\n`
  if (verdict.length > MAX_COMMENT) throw new Error('the rendered verdict is too long to post')
  return verdict
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  const [file, sha] = process.argv.slice(2)
  if (!file || !sha) {
    console.error('usage: light-output.mjs <findings.json> <reviewed sha>')
    process.exit(2)
  }
  try {
    process.stdout.write(renderVerdict(JSON.parse(readFileSync(file, 'utf8')), sha))
  } catch (error) {
    console.error(error.message)
    process.exit(1)
  }
}
