// Checks that a curation branch changes only files a scheduled curation may change.
//   scope.mjs [--base <ref>]    default origin/main
// Exit 0 in scope, 1 out of scope or nothing to check. It reads the commits, the index and the
// working tree, each against the merge base, so a file changed in any one of them counts.
import { execFileSync } from 'child_process'

const MAX_FILES = 20

// Left out: the list itself, the label guard, the settings, the merge script, and the post-pr-body
// scripts that merge-on-label.yml runs. The instructions dispatch and its reviewer follow, which
// bear on a merge too, are allowed: that is where most notes point. The allowed files are read by jobs that hold
// a credential too, so this bounds which files change and the maintainer's review bounds the rest.
const DENIED = [
  /^\.claude\/skills\/(curate-friction|merge-pr)\//,
  /^\.claude\/skills\/post-pr-body\/scripts\//,
  /^\.claude\/hooks\/(test-)?guard-/,
  /^\.claude\/settings\.json$/
]
const ALLOWED = [
  /^\.claude\/(agents|skills|hooks)\//,
  /^docs\/agents\/[^/]+\.md$/,
  /^scripts\/(setup-worktree|install-tools)\.sh$/,
  /^tests\/(installTools|verifyBeforeStopHook)\.test\.ts$/
]

const base = process.argv[2] === '--base' ? process.argv[3] : 'origin/main'
if (!base) {
  console.error('scope: --base needs a ref')
  process.exit(1)
}
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).split('\0').filter(Boolean)

const mergeBase = execFileSync('git', ['merge-base', base, 'HEAD'], { encoding: 'utf8' }).trim()
// --no-renames lists both sides of a move, so a file cannot leave a denied path unseen.
const files = new Set([
  ...git('diff', '--name-only', '--no-renames', '-z', mergeBase, 'HEAD'),
  ...git('diff', '--name-only', '--no-renames', '-z', '--cached', mergeBase),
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
