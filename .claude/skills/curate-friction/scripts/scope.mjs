// Checks that a curation branch changes only files a scheduled curation may change.
//   scope.mjs [--base <ref>]    default origin/main
// Exit 0 in scope, 1 out of scope or nothing to check. It reads committed and uncommitted
// changes, so an edit left out of a commit is caught as well.
import { execFileSync } from 'child_process'

const MAX_FILES = 20

// The session may not edit the list that bounds it, the merge and label guards, or a workflow.
const DENIED = [
  /^\.claude\/skills\/curate-friction\//,
  /^\.claude\/skills\/merge-pr\//,
  /^\.claude\/hooks\/(test-)?guard-/,
  /^\.claude\/settings\.json$/
]
const ALLOWED = [
  /^\.claude\/(agents|skills|hooks)\//,
  /^docs\/agents\/[^/]+\.md$/,
  /^\.github\/scripts\/dispatch\/(run|friction|redact|scrub|checks)\.sh$/,
  /^scripts\/(setup-worktree|install-tools)\.sh$/,
  /^tests\/(dispatch|postComment|prBody|verifyBeforeStopHook)[^/]*\.test\.ts$/
]

const base = process.argv[2] === '--base' ? process.argv[3] : 'origin/main'
if (!base) {
  console.error('scope: --base needs a ref')
  process.exit(1)
}
const git = (...args) =>
  execFileSync('git', args, { encoding: 'utf8' }).split('\0').filter(Boolean)

const mergeBase = execFileSync('git', ['merge-base', base, 'HEAD'], { encoding: 'utf8' }).trim()
// --no-renames lists both sides of a move, so a file cannot leave a denied path unseen.
const files = new Set([
  ...git('diff', '--name-only', '--no-renames', '-z', mergeBase),
  ...git('ls-files', '--others', '--exclude-standard', '-z')
])

if (files.size === 0) {
  console.error(`scope: no changed file since ${base}; nothing was checked`)
  process.exit(1)
}
const outside = [...files].filter(
  (file) => DENIED.some((rule) => rule.test(file)) || !ALLOWED.some((rule) => rule.test(file))
)
for (const file of outside) console.error(`scope: ${file} is outside a scheduled curation`)
if (files.size > MAX_FILES)
  console.error(`scope: ${files.size} files changed, more than ${MAX_FILES}`)
if (outside.length > 0 || files.size > MAX_FILES) process.exit(1)
console.log(`scope: ${files.size} changed files, all in scope`)
