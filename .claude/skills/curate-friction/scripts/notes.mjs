// Prints, as JSON, the friction notes posted on the tracking issue since the last curation.
//   notes.mjs [--since <ISO time>] [--comments <file>] [--ledger <file>]
// --since replaces the ledger's marker. --comments reads a saved `gh api --paginate --slurp`
// answer in place of GitHub. A comment counts only when the machine account posted it. Anything
// missing (no marker, no comments at all, a notes comment without a run link, a complete row or
// its sentence) exits 1: an empty answer here would read as a quiet week.
import { execFileSync } from 'child_process'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import { parseLayers } from '../../post-pr-body/scripts/layers.mjs'

const REPO = 'thebristolsound/birdbrain'
const ISSUE = 1822
const AUTHOR = 'birdbrain-agent'
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/
const HEADER = '| # | from | kind | anchor | cost | fix |'
const KINDS = ['friction', 're-derived', 'confusing']

const fail = (message) => {
  console.error(`notes: ${message}`)
  process.exit(1)
}

const options = {}
const args = process.argv.slice(2)
for (let i = 0; i < args.length; i += 2) {
  const name = args[i].replace(/^--/, '')
  if (!['since', 'comments', 'ledger'].includes(name) || args[i + 1] === undefined)
    fail(`unknown or incomplete option ${args[i]}`)
  options[name] = args[i + 1]
}

const ledger =
  options.ledger ??
  resolve(import.meta.dirname, '..', '..', '..', '..', 'docs', 'agents', 'friction-curations.md')

const readMarker = () => {
  let text
  try {
    text = readFileSync(ledger, 'utf8')
  } catch (error) {
    fail(`cannot read the ledger: ${error.message}`)
  }
  const markers = [...text.matchAll(/^<!-- notes through (\S+) -->$/gm)].map(([, at]) => at)
  if (markers.length !== 1) fail(`the ledger holds ${markers.length} markers, not one`)
  return markers[0]
}

const since = options.since ?? readMarker()
if (!ISO.test(since)) fail(`not a UTC time to the second: ${since}`)

const raw = options.comments
  ? readFileSync(options.comments, 'utf8')
  : execFileSync(
      'gh',
      ['api', '--paginate', '--slurp', `repos/${REPO}/issues/${ISSUE}/comments?per_page=100`],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
    )
const comments = JSON.parse(raw).flat()
if (comments.length === 0) fail('the tracking issue returned no comments')

const cells = (line) =>
  line
    .trim()
    .replace(/^\|/, '')
    .replace(/(?<!\\)\|$/, '')
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim().replaceAll('\\|', '|'))

// The comment linter reads a cell past its backticks, so a posted kind may carry them.
const plain = (cell) => cell.replace(/^`(.*)`$/, '$1')

const skipped = []
const notes = []
let through = since
for (const { user, created_at: at, body, html_url: url } of comments) {
  if (at <= since) continue
  if (user?.login !== AUTHOR || !/^Friction notes: /m.test(body)) {
    skipped.push({ url, author: user?.login ?? null })
    continue
  }
  // Rows and sentences are the ones the comment linter counts, so a comment it passed reads here:
  // numbered lines outside every block, and the table under the header in the notes block.
  const lines = body.split(/\r?\n/)
  const { blocks, visible } = parseLayers(lines)
  const sentences = lines.filter((line, i) => visible[i] && /^\d+\. \S/.test(line))
  const table = blocks.find(({ summary }) => /^Each note in full$/i.test(summary))?.lines ?? []
  const header = table.findIndex((line) => line.trim() === HEADER)
  const under = header < 0 ? [] : table.slice(header + 2)
  const end = under.findIndex((line) => !line.trim().startsWith('|'))
  const rows = (end < 0 ? under : under.slice(0, end)).map(cells)
  const run = body.match(/^Run: (https:\/\/\S+)/m)?.[1]
  const complete = rows.every(
    (row) => row.length === 6 && row.every((cell) => cell !== '') && KINDS.includes(plain(row[2]))
  )
  if (rows.length !== sentences.length)
    fail(`${rows.length} rows and ${sentences.length} sentences in ${url}`)
  if (rows.length === 0 || !complete) fail(`cannot read the rows of ${url}`)
  if (!run) fail(`no run link in ${url}`)
  for (const [i, [, from, kind, anchor, cost, fix]] of rows.entries()) {
    // By position: Markdown lets every item be numbered 1, and the linter counts them only.
    const what = sentences[i].replace(/^\d+\. /, '')
    notes.push({ at, url, run, from: plain(from), kind: plain(kind), anchor, what, cost, fix })
  }
  if (at > through) through = at
}

console.log(
  JSON.stringify(
    { since, through, comments: new Set(notes.map((n) => n.url)).size, skipped, notes },
    null,
    2
  )
)
