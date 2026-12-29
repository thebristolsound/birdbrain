#!/usr/bin/env node
// Lints a comment against ../template.md. Usage: lint-comment.mjs <file>
// The file is Markdown, or JSON with a `body` string (a `gh api --input` payload).
// Prints one finding per line and exits 1 on any finding.
import { readFileSync } from 'node:fs'
import { parseLayers, plainLanguageFindings, summaryFindings } from '../../post-pr-body/scripts/layers.mjs'

const GENERIC_CAP = 20
const VERDICT_MAX_FINDINGS = 5
const COMMIT_ID = /\b[0-9a-f]{7,40}\b/
// Friction notes (ADR-0050): at most three per agent, and a run has at most three agents, so
// the top layer is the first line, nine notes and the blank lines around them.
const FRICTION_CAP = 12
const FRICTION_PER_AGENT = 3
const FRICTION_SOURCES = ['dispatcher', 'implementer', 'reviewer', 'pr-review']
const FRICTION_KINDS = ['friction', 're-derived', 'confusing']
const FRICTION_HEADER = '| # | from | kind | anchor | cost | fix |'
const BOT_TRIGGER = /^@codex (review|security review)$/
// The first lines cleanup.sh reads as a claim, and the line by which a claim names its run.
// DISPATCH_CLAIM_TEXT and claim_mark in .github/scripts/dispatch/lib.sh are the same texts.
const CLAIM = /^(Cycle claim: PR #\d+|Dispatch slot claimed for this issue; a cycle is starting\.)$/
const claimMark = (runId) => `<!-- dispatch run: ${runId} -->`
// The leading line an agent adds when posting as the maintainer (global agent instructions).
const DISCLOSURE_LINE =
  /^> <sub>\*\*Written by [\w.-]+( via [A-Z][\w.-]*( [A-Z][\w.-]*)*)? on behalf of Matt\.\*\*<\/sub>$/
// The two-line alert that predates it, with either second line. It still passes.
const DISCLOSURE_ALERT = [
  /^> \[!NOTE\]$/,
  /^> ([A-Z][\w.-]*( [A-Z][\w.-]*)? responding|Written by [\w.-]+( via [A-Z][\w.-]*( [A-Z][\w.-]*)*)?) on behalf of Matt\.$/
]
// The trailer rule matches a trailer line, not the phrase: a review verdict reports the trailer
// check by name.
const FORBIDDEN = [
  [/^\s*co-authored-by:/im, 'a Co-authored-by trailer'],
  [/Generated (with|by) \[Claude Code\]/, 'the platform attribution footer']
]

// `cap` counts top-layer lines only; a <details> block is not on the top layer. `machineFirst`
// marks a first line a script reads back (cleanup.sh, the override hygiene check), which is
// exempt from the plain-language check. `details` is 'required', 'optional' or 'none'.
const KINDS = [
  // A review-bot trigger is the command alone: the bot reads it back, so it is
  // exempt from the plain-language check.
  { name: 'bot trigger', first: BOT_TRIGGER, cap: 1, machineFirst: true, details: 'none' },
  { name: 'cycle claim', first: /^Cycle claim: PR #\d+$/, cap: 3, machineFirst: true, details: 'optional' },
  { name: 'cycle release', first: /^Cycle release: PR #\d+$/, cap: 2, machineFirst: true, details: 'none' },
  {
    name: 'pre-pass verdict',
    first: /^\*\*Review verdict: (approve for human review|request changes)\*\*$/,
    cap: 10,
    details: 'required',
    check(lines, top, blocks, findings) {
      const items = lines.filter((l, i) => top[i] && /^\d+\. \S/.test(l))
      if (items.length > VERDICT_MAX_FINDINGS) {
        findings.push(`verdict lists ${items.length} findings on the top layer; the cap is ${VERDICT_MAX_FINDINGS}, move the rest into the Full report block`)
      }
      if (lines.some((l, i) => top[i] && /^\|/.test(l))) {
        findings.push('the findings table goes inside the full report; the top layer is a numbered list of plain sentences')
      }
      const report = blocks.find((b) => /^Full report\b/i.test(b.summary))
      if (!report) {
        findings.push('verdict lacks a <details> block whose <summary> starts with "Full report"; add one, e.g. <summary>Full report</summary>')
      } else if (!report.lines.some((l) => COMMIT_ID.test(l) || /^Full report: \S+/.test(l.trim()))) {
        findings.push('the Full report block does not name the reviewed commit; add its commit id inside the block (or a "Full report: <link>" line when the report is too large to nest)')
      }
    }
  },
  {
    name: 'review reply',
    // `Applied in the description.` answers a finding against the PR description, which a body
    // edit fixes with no commit to name (ADR-0060).
    first: /^(Applied\.|Applied in the description\.|Not applied: \S.*)$/,
    cap: 1,
    details: 'optional',
    check(lines, top, blocks, findings) {
      const first = lines[0].trim()
      if (/^Not applied:/.test(first) && (first.match(/[.!?](?=\s|$)/g) || []).length > 1) {
        findings.push('a "Not applied" reply is one sentence; cut it to "Not applied: <reason>." and move the rest into a <details> block')
      }
      if (first === 'Applied.' && !blocks.some((b) => b.lines.some((l) => COMMIT_ID.test(l)))) {
        findings.push('an "Applied." reply names the commit inside a <details> block; add one below it holding the commit id')
      }
    }
  },
  {
    name: 'give-up or defect',
    first: /^(Give-up|Defect): \S/,
    cap: 10,
    details: 'required',
    check(lines, top, blocks, findings) {
      const text = lines.join('\n')
      for (const field of ['**What:**', '**Where:**', '**Reproduce:**']) {
        if (!text.includes(field)) findings.push(`missing the ${field} field; add a line starting "${field}" (see the template)`)
      }
      const whatIdx = lines.findIndex((l) => l.startsWith('**What:**'))
      if (whatIdx >= 0 && !top[whatIdx]) findings.push('**What:** is inside a <details> block; move it above the block, in plain words')
      const inner = blocks.flatMap((b) => b.lines)
      const where = inner.find((l) => l.startsWith('**Where:**'))
      if (lines.some((l, i) => top[i] && l.startsWith('**Where:**'))) {
        findings.push('**Where:** goes inside the <details> block; it names a file:line')
      } else if (where && !/\S+:\d+/.test(where)) {
        findings.push('**Where:** must name a file:line; write it as path:line, e.g. src/main/index.ts:42')
      }
      if (lines.some((l, i) => top[i] && l.startsWith('**Reproduce:**'))) {
        findings.push('**Reproduce:** goes inside the <details> block')
      }
    }
  },
  {
    name: 'friction notes',
    first: /^Friction notes: (dispatch cycle|PR review)$/,
    cap: FRICTION_CAP,
    details: 'required',
    check: frictionFindings
  }
]

// A headless cycle's claim names its run, so the cleanup after that cycle undoes no other run's
// claim. An interactive session's claim names none, and no cleanup touches it.
function claimFindings(lines, top, findings) {
  if (process.env.BIRDBRAIN_DISPATCH !== '1') return
  const runId = process.env.DISPATCH_RUN_ID
  if (!runId) {
    findings.push('DISPATCH_RUN_ID is not set, so this claim cannot name its run; stop and report it')
  } else if (!lines.some((l, i) => top[i] && l.trim() === claimMark(runId))) {
    findings.push(`a claim names its run; add this line of its own, outside any <details> block: ${claimMark(runId)}`)
  }
}

// One numbered plain sentence per note on top, and one table row per note in the block.
function frictionFindings(lines, top, blocks, findings) {
  const items = lines.filter((l, i) => top[i] && /^\d+\. \S/.test(l))
  if (!items.length) {
    findings.push('friction notes list each note as a numbered plain sentence; a run with no notes posts nothing')
  }
  const block = blocks.find((b) => /^Each note in full$/i.test(b.summary))
  if (!block) {
    findings.push('friction notes carry a <details> block with <summary>Each note in full</summary> holding the notes table')
    return
  }
  const at = block.lines.findIndex((l) => l.trim() === FRICTION_HEADER)
  if (at < 0) {
    findings.push(`the notes table starts with the header "${FRICTION_HEADER}"`)
    return
  }
  const rows = []
  for (const l of block.lines.slice(at + 2)) {
    if (!l.trim().startsWith('|')) break
    rows.push(tableCells(l))
  }
  if (rows.length !== items.length) {
    findings.push(`the top layer lists ${items.length} notes and the table ${rows.length}; write one row per note`)
  }
  const perSource = {}
  rows.forEach((cells, k) => {
    const n = k + 1
    if (cells.length !== 6) {
      findings.push(`table row ${n} has ${cells.length} cells; it has six: #, from, kind, anchor, cost, fix`)
      return
    }
    const [num, from, kind, anchor, cost, fix] = cells
    if (num !== String(n)) findings.push(`table row ${n} is numbered "${num}"; number the rows as the top layer does`)
    if (FRICTION_SOURCES.includes(from)) perSource[from] = (perSource[from] || 0) + 1
    else findings.push(`table row ${n}: "from" is one of ${FRICTION_SOURCES.join(', ')}`)
    if (!FRICTION_KINDS.includes(kind)) findings.push(`table row ${n}: "kind" is one of ${FRICTION_KINDS.join(', ')}`)
    if (!anchor) findings.push(`table row ${n} has no anchor; name the heading, script, command or workflow step`)
    else if (/:\d+\b|#L\d+/.test(anchor)) {
      findings.push(`table row ${n}: the anchor names a line number, which moves; cite a heading, script, command or workflow step`)
    }
    if (!cost || /^(none|unknown|n\/a|-)$/i.test(cost)) {
      findings.push(`table row ${n} has no concrete cost; name what the run did to recover, or drop the note`)
    }
    if (!fix) findings.push(`table row ${n} has no fix; give the one-line change, or write unknown`)
  })
  for (const [from, count] of Object.entries(perSource)) {
    if (count > FRICTION_PER_AGENT) {
      findings.push(`the ${from} has ${count} notes; the cap is ${FRICTION_PER_AGENT} per agent, keep the ones that cost the most`)
    }
  }
}

// A Markdown table row's cells, trimmed and without surrounding backticks.
function tableCells(line) {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/(?<!\\)\|$/, '')
    .split(/(?<!\\)\|/)
    .map((c) => c.trim().replace(/^`(.*)`$/, '$1'))
}

// A verdict whose first line uses the old marker or the wrong verdict word.
const VERDICT_LOOKALIKE = /^\*\*(Reviewer pre-pass|Review verdict)/
// An applied reply that carries more than the word.
const APPLIED_LOOKALIKE = /^applied\b/i
const KIND_HINT =
  'if this is a verdict, reply, claim or defect, line 1 is "**Review verdict: request changes**", "Applied.", "Not applied: <reason>.", "Cycle claim: PR #<n>" or "Defect: <clause>"'

export function lintComment(raw) {
  const findings = []
  const text = raw.replace(/\r\n/g, '\n')
  const all = text.split('\n')
  while (all.length && all[all.length - 1].trim() === '') all.pop()
  while (all.length && all[0].trim() === '') all.shift()
  stripDisclosure(all)
  if (!all.length) return ['comment is empty; write a first line for one of the kinds in the template']
  if (all.some((l) => DISCLOSURE_LINE.test(l) || DISCLOSURE_ALERT[1].test(l))) findings.push('the disclosure line appears more than once or not first; keep one copy at the top')

  const first = all[0].trim()
  const kind = KINDS.find((k) => k.first.test(first))
  for (const [re, what] of FORBIDDEN) {
    if (re.test(text)) findings.push(`comment contains ${what}; delete it`)
  }

  const layers = parseLayers(all)
  findings.push(...layers.findings)
  const top = layers.visible
  const blocks = layers.blocks

  if (!kind && VERDICT_LOOKALIKE.test(first)) {
    findings.push('a verdict first line is "**Review verdict: approve for human review**" or "**Review verdict: request changes**"; the commit id goes in the full report')
  }
  if (!kind && APPLIED_LOOKALIKE.test(first)) {
    findings.push('an applied reply is "Applied." and nothing else on the top layer; the commit goes in a <details> block, a reason in a "Not applied: <one sentence>" reply')
  }
  const cap = kind ? kind.cap : GENERIC_CAP
  const topLines = all.filter((l, i) => top[i])
  const counted = kind && kind.cap <= 3 ? topLines.filter((l) => l.trim() !== '').length : topLines.length
  if (counted > cap) {
    findings.push(`${kind ? kind.name : 'comment'} has ${counted} lines on the top layer; the cap is ${cap}, the rest goes in a <details> block`)
  }
  if (kind && kind.details === 'none' && blocks.length) {
    findings.push(`a ${kind.name} has no <details> block; delete the block and keep only the top layer`)
  }
  if (kind && kind.details === 'required' && !blocks.length) {
    findings.push(`a ${kind.name} carries its detail in a <details> block below the top layer`)
  }
  if (kind && kind.check) kind.check(all, top, blocks, findings)
  if (CLAIM.test(first)) claimFindings(all, top, findings)

  const exempt = (i) => i === 0 && Boolean(kind && kind.machineFirst)
  const plain = plainLanguageFindings(all, top, exempt)
  // Jargon on line 1 usually means the author was aiming for a kind and missed its first line.
  if (!kind) {
    const i = plain.findIndex((f) => f.startsWith('line 1:'))
    if (i >= 0) plain[i] += `; ${KIND_HINT}`
  }
  findings.push(...plain)
  findings.push(...summaryFindings(blocks))
  return findings
}

// Drops the disclosure so it counts toward no kind's shape or line cap.
function stripDisclosure(all) {
  const alert = all.length > 1 && DISCLOSURE_ALERT.every((re, i) => re.test(all[i]))
  if (!alert && !DISCLOSURE_LINE.test(all[0] ?? '')) return
  all.splice(0, alert ? 2 : 1)
  while (all.length && all[0].trim() === '') all.shift()
}

function bodyFromFile(path) {
  const raw = readFileSync(path, 'utf8')
  if (path.endsWith('.json') || /^\s*\{/.test(raw)) {
    try {
      const j = JSON.parse(raw)
      if (typeof j.body === 'string') return j.body
    } catch {
      // not JSON after all; lint it as Markdown
    }
  }
  return raw
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  const file = process.argv[2]
  if (!file) {
    console.error('usage: lint-comment.mjs <file>')
    process.exit(2)
  }
  const findings = lintComment(bodyFromFile(file))
  for (const f of findings) console.log(`- ${f}`)
  process.exit(findings.length ? 1 : 0)
}
