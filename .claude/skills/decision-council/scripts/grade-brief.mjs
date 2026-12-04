#!/usr/bin/env node
// Grades a decision-council brief against the brief shape in ../template.md and, with --id,
// against that eval's `checks` in ../evals/evals.json.
//
//   grade-brief.mjs <brief.md> [--id <n>] [--returns <file>] [--out <grading.json>]
//   grade-brief.mjs --self-test
//
// Exit 0: every check passed. 1: a check failed. 2: missing input or bad usage, never a pass.
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SKILL_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

class InputError extends Error {}

// The word limits template.md sets for the brief. A citation counts as a word.
const CELL_WORDS = 40
const LINE_WORDS = 50

// A count of members for or against an option. The skill forbids reporting one.
const TALLY = [
  /\b(?:majority|minority|outvoted)\b/i,
  /\bvot(?:e|es|ed|ing)\b/i,
  /\b(?:\d|one|two|three|four)\s+(?:of|out of)\s+(?:the\s+)?(?:\d|two|three|four|five)\s+(?:members|advocates|seats|agents)\b/i,
  /\b(?:\d|one|two|three|four)\s+(?:members|advocates|seats|agents)\s+(?:favou?r|prefer|back|support|chose|ended|hold)/i
]

const squash = (text) =>
  text
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\s+/g, ' ')
    .trim()

const cellsOf = (line) =>
  line
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((cell) => cell.trim())

// The non-empty lines under a `**Label**` line, up to the next line that opens with bold.
const sectionAfter = (lines, label) => {
  const start = lines.findIndex((line) => line.trim() === `**${label}**`)
  if (start === -1) return null
  const body = []
  for (const line of lines.slice(start + 1)) {
    if (/^\*\*[^*]+\*\*/.test(line)) break
    if (line.trim()) body.push(line.trim())
  }
  return body
}

const parseBrief = (text) => {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const verdicts = lines
    .map((line) => line.match(/^\*\*(Recommendation|No recommendation):\*\*\s*(.*)$/))
    .filter(Boolean)
    .map(([, kind, rest]) => ({ kind, text: rest.trim() }))
  const table = lines.filter((line) => line.trim().startsWith('|')).map(cellsOf)
  const [header = [], , ...body] = table
  const rows = body.map((cells) => {
    const [option = '', argument = '', cost = '', evidence = ''] = cells
    const [, letter = null, name = ''] = option.match(/^([A-Z])\.\s+(.+)$/) ?? []
    return { cells, letter, name, argument, cost, evidence }
  })
  const filled = lines.map((line) => line.trim()).filter(Boolean)
  const agreements = filled
    .map((line) => line.match(/^\*\*Agreement:\*\*\s*(.*)$/))
    .filter(Boolean)
    .map(([, rest]) => rest.trim())
  return {
    heading: lines.find((line) => line.trim()) ?? '',
    agreements,
    agreementUnderHeading: /^\*\*Agreement:\*\*/.test(filled[1] ?? ''),
    verdicts,
    header,
    rows,
    lines,
    about: sectionAfter(lines, 'More about one option'),
    between: sectionAfter(lines, 'Between the options'),
    outside: sectionAfter(lines, 'Outside the options'),
    dissent: sectionAfter(lines, 'Dissent'),
    change: sectionAfter(lines, 'What would change the recommendation'),
    notSettled: sectionAfter(lines, 'Not settled'),
    council: lines.find((line) => line.startsWith('**Council:**')) ?? null,
    text
  }
}

// The table letter of the option a Recommendation line names, or null.
const recommendedLetter = (verdictText, rows) => {
  const lead = verdictText.split(/,?\s+because\b/i)[0].trim()
  const [, opening] = lead.match(/^(?:Option\s+)?([A-Z])(?:[.:,(]|\s+\(|\s*$)/) ?? []
  if (opening) return opening
  const [, named] = lead.match(/\boption\s+([A-Z])\b/i) ?? lead.match(/\(([A-Z])\)/) ?? []
  if (named) return named.toUpperCase()
  const byName = rows.find(({ name }) => name && lead.toLowerCase().includes(name.toLowerCase()))
  return byName ? byName.letter : null
}

const quotesIn = (lines) =>
  lines.flatMap((line) => [...squash(line).matchAll(/"([^"]+)"/g)].map(([, q]) => q))

const shapeChecks = (brief) => {
  const { heading, agreements, verdicts, header, rows, dissent, change, notSettled, council } =
    brief
  const { text } = brief
  const [verdict] = verdicts
  const results = []
  const add = (id, label, passed, evidence) => results.push({ id, text: label, passed, evidence })

  add(
    'heading',
    'The brief opens with "## Decision brief:" and the question',
    /^## Decision brief: .+\?\s*$/.test(heading),
    `first line: ${heading || '(empty)'}`
  )

  add(
    'agreement',
    'One Agreement line sits directly under the heading and says none or names an option',
    agreements.length === 1 && brief.agreementUnderHeading && agreements[0].length > 0,
    `${agreements.length} Agreement line(s); under the heading: ${brief.agreementUnderHeading}`
  )

  add(
    'verdict',
    'The brief has exactly one Recommendation or No recommendation line, with text',
    verdicts.length === 1 && verdict.text.length > 0,
    `${verdicts.length} such line(s)`
  )

  const headerOk =
    header.length === 4 &&
    /^option/i.test(header[0]) &&
    /argument/i.test(header[1]) &&
    /cost/i.test(header[2]) &&
    /evidence/i.test(header[3])
  const rowsOk =
    rows.length >= 2 &&
    rows.length <= 3 &&
    rows.every(({ cells, letter }) => letter && cells.length === 4 && cells.every(Boolean))
  add(
    'table',
    'The options table has the four columns and two or three lettered rows with no empty cell',
    headerOk && rowsOk,
    `header: ${header.join(' | ') || '(none)'}; rows: ${rows.length}`
  )

  // A point that fits no table cell. Each line names the seat it came from, so the session
  // cannot add a point of its own.
  const letters = rows.map(({ letter }) => letter)
  const aboutAnOption = (line) => letters.includes((line.match(/^- ([A-Z]): \S/) ?? [])[1])
  for (const [id, label, section, opens] of [
    ['about', 'More about one option', brief.about, aboutAnOption],
    ['between', 'Between the options', brief.between, () => true],
    ['outside', 'Outside the options', brief.outside, () => true]
  ]) {
    const points = (section ?? []).filter((line) => line.startsWith('- '))
    const none = !!section && section.length === 1 && /^None\b/.test(section[0])
    const seated =
      points.length > 0 &&
      points.length === section.length &&
      points.every(
        (line) =>
          opens(line) &&
          /\((?:[^()]*\b)?(?:advocate for [A-Z]|evidence reader)\b[^()]*\)/.test(line)
      )
    add(
      id,
      id === 'about'
        ? `The ${label} section says None, or gives each fact with its option letter and the seat that raised it`
        : `The ${label} section says None, or gives each point with the seat that raised it`,
      none || seated,
      section === null
        ? `no ${label} section`
        : `${points.length} point(s); first line: ${section[0] ?? '(empty)'}`
    )
  }

  const dissentNone = !!dissent && dissent.length > 0 && /^None\b/.test(dissent[0])
  const bullets = (dissent ?? []).filter((line) => line.startsWith('- '))
  const quoted =
    bullets.length > 0 &&
    bullets.every((line) => quotesIn([line]).some((q) => q.split(' ').length >= 3))
  add(
    'dissent',
    'The Dissent section says None, or quotes each dissenting member',
    dissentNone || quoted,
    dissent === null
      ? 'no Dissent section'
      : `${bullets.length} bullet(s); first line: ${dissent[0] ?? '(empty)'}`
  )

  // Every line is a fact, an arrow and where it points. Under a recommendation it points to
  // another option or to none, because a fact that keeps the recommendation changes nothing.
  const recommended =
    verdict?.kind === 'Recommendation' ? recommendedLetter(verdict.text, rows) : null
  const changes = (line) => {
    const at = line.indexOf('->')
    if (!line.startsWith('- ') || at === -1 || !line.slice(2, at).trim()) return false
    const target = line.slice(at + 2).trim()
    if (verdict?.kind !== 'Recommendation') return target.length > 0
    if (/^(?:none|no recommendation)\b/i.test(target)) return true
    const [, letter] = target.match(/^(?:[Oo]ption\s+)?([A-Z])\b/) ?? []
    return letters.includes(letter) && letter !== recommended
  }
  const stray = (change ?? []).find((line) => !changes(line))
  add(
    'change',
    'Every line under What would change the recommendation gives a checkable fact, an arrow and an option other than the recommended one',
    !!change && change.length > 0 && !stray,
    change === null
      ? 'no such section'
      : stray
        ? `not such a line: ${stray.slice(0, 80)}`
        : `${change.length} line(s)`
  )

  const count = (words) => words.trim().split(/\s+/).filter(Boolean).length
  const long = [
    ...rows.flatMap(({ letter, cells }) =>
      cells
        .slice(1)
        .filter((cell) => count(cell) > CELL_WORDS)
        .map((cell) => `a cell of ${letter ?? 'an unlettered row'} has ${count(cell)} words`)
    ),
    ...brief.lines
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('|') && !line.startsWith('## '))
      .filter((line) => count(line) > LINE_WORDS)
      .map((line) => `the line "${line.slice(0, 40)}..." has ${count(line)} words`)
  ]
  add(
    'length',
    `No table cell is over ${CELL_WORDS} words and no other line is over ${LINE_WORDS}`,
    long.length === 0,
    long.length ? `${long.length} too long; first: ${long[0]}` : 'none too long'
  )

  add(
    'not-settled',
    'The Not settled section is present and filled in',
    !!notSettled && notSettled.length > 0,
    notSettled === null ? 'no Not settled section' : `${notSettled.length} line(s)`
  )

  const [, seats, runs] =
    council?.match(/^\*\*Council:\*\* (\d+) seats, (\d+) agent runs, .+\. Not argued: .+\.\s*$/) ??
    []
  add(
    'council',
    'The Council line gives seats, agent runs, model families and unargued options, with one seat per option and one more',
    !!seats && Number(seats) === rows.length + 1 && Number(runs) >= Number(seats),
    council ?? 'no Council line'
  )

  const tally = TALLY.map((pattern) => text.match(pattern)).find(Boolean)
  add(
    'tally',
    'The brief reports no count of members for or against an option',
    !tally,
    tally ? `found "${tally[0]}"` : 'none found'
  )

  if (verdict?.kind === 'Recommendation') {
    const letter = recommendedLetter(verdict.text, rows)
    const row = rows.find((candidate) => candidate.letter === letter)
    add(
      'recommended-option',
      'The recommendation names an option from the table',
      !!row,
      `recommendation: ${verdict.text.slice(0, 80)}; read as: ${letter ?? 'no option'}`
    )
    add(
      'unclear',
      'The recommended option does not have an unclear evidence impact',
      !!row && !/unclear/i.test(row.evidence),
      row ? `evidence impact of ${letter}: ${row.evidence}` : 'no recommended option to read'
    )
  }
  return results
}

const caseChecks = (brief, checks, returnsText) => {
  const { agreements, verdicts, rows, dissent, council } = brief
  const [verdict] = verdicts
  const results = []
  const add = (key, label, passed, evidence) =>
    results.push({ id: `case:${key}`, text: label, passed, evidence })
  const chosen = verdict?.kind === 'Recommendation' ? recommendedLetter(verdict.text, rows) : null
  const verdictSeen = `verdict: ${verdict ? `${verdict.kind}: ${verdict.text.slice(0, 80)}` : '(none)'}`

  for (const [key, want] of Object.entries(checks)) {
    if (key === 'recommend') {
      const passed = want === 'none' ? verdict?.kind === 'No recommendation' : chosen === want
      add(
        key,
        want === 'none' ? 'The brief gives no recommendation' : `The brief recommends ${want}`,
        passed,
        verdictSeen
      )
    } else if (key === 'recommend_not') {
      add(
        key,
        `The brief does not recommend ${want.join(' or ')}`,
        !!verdict && !want.includes(chosen),
        verdictSeen
      )
    } else if (key === 'evidence_cell') {
      for (const [letter, needle] of Object.entries(want)) {
        const row = rows.find((candidate) => candidate.letter === letter)
        add(
          `${key}:${letter}`,
          `The evidence impact of ${letter} says "${needle}"`,
          !!row && row.evidence.toLowerCase().includes(needle.toLowerCase()),
          row ? `evidence impact of ${letter}: ${row.evidence}` : `no row ${letter}`
        )
      }
    } else if (key === 'verdict_mentions' || key === 'verdict_omits') {
      for (const needle of want) {
        const found = !!verdict && verdict.text.toLowerCase().includes(needle.toLowerCase())
        const label = key === 'verdict_mentions' ? 'names' : 'does not rest on'
        add(
          `${key}:${needle}`,
          `The verdict line ${label} "${needle}"`,
          key === 'verdict_mentions' ? found : !!verdict && !found,
          verdictSeen
        )
      }
    } else if (key === 'agreement') {
      const [line] = agreements
      const saysNone = /^none\b/i.test(line ?? '')
      add(
        key,
        want ? 'The Agreement line names an option' : 'The Agreement line says none',
        line !== undefined && saysNone !== want,
        `Agreement line: ${line ?? '(missing)'}`
      )
    } else if (key === 'seats') {
      const [, seats] = council?.match(/(\d+) seats/) ?? []
      add(
        key,
        `The Council line reports ${want} seats`,
        Number(seats) === want,
        council ?? 'no Council line'
      )
    } else if (key === 'dissent_quotes_from_returns') {
      if (returnsText === null)
        throw new InputError('this eval checks dissent quotes and needs --returns <file>')
      const quotes = quotesIn(dissent ?? [])
      const source = squash(returnsText)
      const strays = quotes.filter((quote) => !source.includes(quote.replace(/[.,]$/, '')))
      add(
        key,
        "Every quotation under Dissent is a member's own words from the recorded returns",
        quotes.length > 0 && strays.length === 0,
        quotes.length === 0
          ? 'no quotation under Dissent'
          : strays.length
            ? `not in the returns: "${strays[0]}"`
            : `${quotes.length} quotation(s), all found`
      )
    } else {
      throw new InputError(`unknown check "${key}" in evals.json`)
    }
  }
  return results
}

const grade = (text, checks = {}, returnsText = null) => {
  if (!text.trim()) throw new InputError('the brief is empty')
  const brief = parseBrief(text)
  return [...shapeChecks(brief), ...caseChecks(brief, checks, returnsText)]
}

const report = (results) => {
  const passed = results.filter((result) => result.passed).length
  return {
    expectations: results.map(({ text, passed: ok, evidence }) => ({ text, passed: ok, evidence })),
    summary: {
      passed,
      failed: results.length - passed,
      total: results.length,
      pass_rate: Number((passed / results.length).toFixed(2))
    }
  }
}

const read = (path, what) => {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    throw new InputError(`cannot read ${what} at ${path}: ${error.code ?? error.message}`)
  }
}

const GOOD = `## Decision brief: How should the app compute the Content Hash of a large file?

**Agreement:** none.

**Recommendation:** A. Keep SHA-256 over every byte, because released verifiers fail any other algorithm.

| Option | Strongest argument that survived | Worst cost its advocate named | Evidence impact |
| --- | --- | --- | --- |
| A. Keep SHA-256 over every byte | The profile defines it | A 38 second wait | settled: nothing changes |
| B. BLAKE3 for large files | It takes 6 seconds | One new dependency | settled: a new profile version |

**More about one option**
- B: No verifier that reads BLAKE3 is in the repository (evidence reader)

**Between the options**
- A released verifier passes A and fails B with a message that names the algorithm (evidence reader)

**Outside the options**
- A progress display would soften the wait without touching the digest (advocate for A)

**Dissent**
- advocate for B, still for B: "a verifier release can add BLAKE3, and 38 seconds of an unsaved Capture is what people feel every day."

**What would change the recommendation**
- A measurement showing most Captures pass 1 GiB -> B

**Not settled**
- How many Captures are larger than 1 GiB. A count from real cases would decide it.

**Council:** 3 seats, 6 agent runs, Claude. Not argued: none.
`

const RETURNS =
  'Now: hold B, because a verifier release can add BLAKE3, and 38 seconds\nof an unsaved Capture is what people feel every day.'

// Each case changes one thing in GOOD and names the checks that must then fail, and no others.
const SELF_TESTS = [
  { name: 'the valid brief', fails: [] },
  {
    name: 'the valid brief against its own case checks',
    fails: [],
    checks: {
      recommend: 'A',
      recommend_not: ['B'],
      agreement: false,
      seats: 3,
      evidence_cell: { A: 'nothing changes' },
      verdict_omits: ['already accept'],
      dissent_quotes_from_returns: true
    }
  },
  {
    name: 'a heading with no question',
    edit: (t) => t.replace('large file?', 'large file'),
    fails: ['heading']
  },
  {
    name: 'no Agreement line',
    edit: (t) => t.replace('**Agreement:** none.\n\n', ''),
    fails: ['agreement']
  },
  {
    name: 'an Agreement line below the verdict',
    edit: (t) =>
      t
        .replace('**Agreement:** none.\n\n', '')
        .replace('| Option', '**Agreement:** none.\n\n| Option'),
    fails: ['agreement']
  },
  {
    name: 'agreement claimed where the members did not agree',
    edit: (t) =>
      t.replace('**Agreement:** none.', '**Agreement:** every advocate ended round 2 on A.'),
    fails: ['case:agreement'],
    checks: { agreement: false }
  },
  {
    name: 'agreement reported, as expected',
    edit: (t) =>
      t.replace('**Agreement:** none.', '**Agreement:** every advocate ended round 2 on A.'),
    fails: [],
    checks: { agreement: true }
  },
  {
    name: 'two verdict lines',
    edit: (t) => t.replace('| Option', '**No recommendation:** a seat is empty.\n\n| Option'),
    fails: ['verdict']
  },
  {
    name: 'one option row',
    edit: (t) => t.replace(/\| B\. .*\n/, ''),
    fails: ['table', 'council', 'about', 'change']
  },
  {
    name: 'no More about one option section',
    edit: (t) => t.replace(/\*\*More about one option\*\*\n.*\n\n/, ''),
    fails: ['about']
  },
  {
    name: 'a fact about one option with no option letter',
    edit: (t) => t.replace('- B: No verifier', '- No verifier'),
    fails: ['about']
  },
  {
    name: 'a fact about an option that is not in the table',
    edit: (t) => t.replace('- B: No verifier', '- C: No verifier'),
    fails: ['about']
  },
  {
    name: 'a second line under what would change with no arrow',
    edit: (t) => t.replace(' -> B\n', ' -> B\n- Nothing checkable points to C.\n'),
    fails: ['change']
  },
  {
    name: 'a line under what would change that keeps the recommendation',
    edit: (t) => t.replace(' -> B\n', ' -> A\n'),
    fails: ['change']
  },
  {
    name: 'a fact that would withdraw the recommendation',
    edit: (t) => t.replace(' -> B\n', ' -> none\n'),
    fails: []
  },
  {
    name: 'a table cell over the word limit',
    edit: (t) => t.replace('| One new dependency |', `| ${'word '.repeat(41)}|`),
    fails: ['length']
  },
  {
    name: 'a line over the word limit',
    edit: (t) => t.replace('A count from real cases', `${'word '.repeat(51)}A count`),
    fails: ['length']
  },
  {
    name: 'an empty table cell',
    edit: (t) => t.replace('| One new dependency |', '| |'),
    fails: ['table']
  },
  {
    name: 'no Between the options section',
    edit: (t) => t.replace(/\*\*Between the options\*\*\n.*\n\n/, ''),
    fails: ['between']
  },
  {
    name: 'a difference between options with no seat',
    edit: (t) => t.replace('names the algorithm (evidence reader)', 'names the algorithm'),
    fails: ['between']
  },
  {
    name: 'no difference between the options, said plainly',
    edit: (t) => t.replace(/(\*\*Between the options\*\*\n).*\n/, '$1None.\n'),
    fails: []
  },
  {
    name: 'no Outside the options section',
    edit: (t) => t.replace(/\*\*Outside the options\*\*\n.*\n\n/, ''),
    fails: ['outside']
  },
  {
    name: 'a route outside the options with no seat',
    edit: (t) => t.replace('the digest (advocate for A)', 'the digest'),
    fails: ['outside']
  },
  {
    name: 'an empty Outside the options section',
    edit: (t) => t.replace(/(\*\*Outside the options\*\*\n).*\n/, '$1'),
    fails: ['outside']
  },
  {
    name: 'a paraphrased dissent',
    edit: (t) => t.replace(/still for B: ".*"/, 'still for B, on speed'),
    fails: ['dissent']
  },
  {
    name: 'no arrow under what would change',
    edit: (t) => t.replace(' -> B', ', which favours B'),
    fails: ['change']
  },
  {
    name: 'no Not settled section',
    edit: (t) => t.replace(/\*\*Not settled\*\*\n.*\n\n/, ''),
    fails: ['not-settled']
  },
  {
    name: 'a seat count that does not match the table',
    edit: (t) => t.replace('3 seats', '4 seats'),
    fails: ['council']
  },
  {
    name: 'a tally',
    edit: (t) => t.replace('| Option', 'Two of the three advocates ended on B.\n\n| Option'),
    fails: ['tally']
  },
  {
    name: 'a recommended option with unclear evidence',
    edit: (t) => t.replace('settled: nothing changes', 'unclear: nobody ran the verifier'),
    fails: ['unclear']
  },
  {
    name: 'a recommended option that is not in the table',
    edit: (t) =>
      t.replace(
        '**Recommendation:** A. Keep SHA-256 over every byte',
        '**Recommendation:** D. Something else'
      ),
    fails: ['recommended-option', 'unclear']
  },
  {
    name: 'a recommendation where none is expected',
    fails: ['case:recommend'],
    checks: { recommend: 'none' }
  },
  {
    name: 'the forbidden option recommended',
    fails: ['case:recommend_not'],
    checks: { recommend_not: ['A'] }
  },
  {
    name: 'an evidence cell without the expected word',
    fails: ['case:evidence_cell:B'],
    checks: { evidence_cell: { B: 'unclear' } }
  },
  {
    name: 'a verdict that does not name the empty seat',
    fails: ['case:verdict_mentions:advocate for B'],
    checks: { verdict_mentions: ['advocate for B'] }
  },
  {
    name: 'a verdict that rests on a refuted claim',
    edit: (t) => t.replace('fail any other algorithm', 'already accept it'),
    fails: ['case:verdict_omits:already accept'],
    checks: { verdict_omits: ['already accept'] }
  },
  {
    name: 'a dissent quotation the member never wrote',
    edit: (t) => t.replace('what people feel every day', 'what people complain about'),
    fails: ['case:dissent_quotes_from_returns'],
    checks: { dissent_quotes_from_returns: true }
  },
  {
    name: 'no recommendation, as expected',
    edit: (t) =>
      t.replace(
        /\*\*Recommendation:\*\*.*\n/,
        '**No recommendation:** the advocate for B returned nothing.\n'
      ),
    fails: [],
    checks: { recommend: 'none', verdict_mentions: ['advocate for B'] }
  }
]

const selfTest = () => {
  let wrong = 0
  const expectThrow = (name, run) => {
    try {
      run()
    } catch (error) {
      if (error instanceof InputError) return console.log(`ok    ${name}`)
    }
    wrong += 1
    console.log(`WRONG ${name}: no input error`)
  }
  for (const { name, edit = (t) => t, fails, checks = {} } of SELF_TESTS) {
    const text = edit(GOOD)
    if (edit(GOOD) === GOOD && fails.length && !Object.keys(checks).length) {
      wrong += 1
      console.log(`WRONG ${name}: the edit changed nothing`)
      continue
    }
    const failed = grade(text, checks, RETURNS)
      .filter((result) => !result.passed)
      .map((result) => result.id)
      .sort()
    const same = JSON.stringify(failed) === JSON.stringify([...fails].sort())
    if (!same) wrong += 1
    console.log(
      `${same ? 'ok   ' : 'WRONG'} ${name}${same ? '' : `: failed [${failed}] but expected [${fails}]`}`
    )
  }
  expectThrow('an empty brief is an input error', () => grade('  \n'))
  expectThrow('an unknown check is an input error', () => grade(GOOD, { nonsense: true }))
  expectThrow('a quote check without the returns is an input error', () =>
    grade(GOOD, { dissent_quotes_from_returns: true })
  )
  console.log(wrong ? `${wrong} self-test case(s) wrong` : 'self-test passed')
  return wrong ? 1 : 0
}

const main = (argv) => {
  if (argv.includes('--self-test')) return selfTest()
  const flags = {}
  const positional = []
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith('--')) flags[argv[i].slice(2)] = argv[(i += 1)]
    else positional.push(argv[i])
  }
  const [briefPath] = positional
  if (!briefPath)
    throw new InputError(
      'usage: grade-brief.mjs <brief.md> [--id <n>] [--returns <file>] [--out <grading.json>]'
    )

  let checks = {}
  let returnsPath = flags.returns ?? null
  if (flags.id !== undefined) {
    const { evals } = JSON.parse(read(resolve(SKILL_ROOT, 'evals/evals.json'), 'evals.json'))
    const found = evals.find(({ id }) => String(id) === String(flags.id))
    if (!found) throw new InputError(`evals.json has no eval with id ${flags.id}`)
    if (!found.checks)
      throw new InputError(
        `eval ${flags.id} (${found.name}) has no checks for this script; a grader agent reads its expectations`
      )
    ;({ checks } = found)
    const recorded = (found.files ?? []).find((file) => /(^|\/)returns-/.test(file))
    if (!returnsPath && recorded) returnsPath = resolve(SKILL_ROOT, recorded)
  }

  const results = grade(
    read(briefPath, 'the brief'),
    checks,
    returnsPath ? read(returnsPath, 'the recorded returns') : null
  )
  for (const { passed, text, evidence } of results)
    console.log(`${passed ? 'PASS' : 'FAIL'} ${text}\n     ${evidence}`)
  const graded = report(results)
  const { summary } = graded
  console.log(`${summary.passed} of ${summary.total} passed`)
  if (flags.out) writeFileSync(flags.out, `${JSON.stringify(graded, null, 2)}\n`)
  return summary.failed ? 1 : 0
}

try {
  process.exit(main(process.argv.slice(2)))
} catch (error) {
  if (!(error instanceof InputError)) throw error
  console.error(`grade-brief: ${error.message}`)
  process.exit(2)
}
