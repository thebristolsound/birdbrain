#!/usr/bin/env bash
# Branch-commit message check. Two modes:
#   check.sh <message-file>   lint the file and exit 0/1 (3: dependencies not installed)
#   check.sh                  PreToolUse hook: read the tool call on stdin, act on `git commit`,
#                             `git merge` and `git revert`
# Hook exit codes: 0 allows the command, 2 blocks it and feeds stderr back to the agent.
set -u

# Agents this hook binds, space-separated. Widen it one agent at a time (ADR-0022).
bound="birdbrain-implementer"

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="${CLAUDE_PROJECT_DIR:-$(git -C "$here" rev-parse --show-toplevel)}"

# A branch cut before a linter change runs its own copy, which can disagree with main's: a
# text that passes here can fail on main, or the reverse. Say so on stderr; never block.
# Paths are relative to $root, the tree whose linter runs.
warn_if_stale() {
  local rel
  for rel in "$@"; do
    git -C "$root" cat-file -e "origin/main:$rel" 2>/dev/null || continue
    git -C "$root" diff --quiet origin/main -- "$rel" 2>/dev/null && continue
    echo "post-commit-message: note: $rel differs from origin/main, so main's linter may judge this file differently. If this branch did not change it, rebase onto origin/main." >&2
  done
}

lint() {
  local file="$1" out
  if [ ! -f "$file" ]; then
    echo "post-commit-message: message file not found: $file. The hook runs before the command does, so a file this same command writes (a heredoc ahead of the commit) does not exist yet: write the file in one call, then run this command in the next." >&2
    return 1
  fi
  # A missing linter is not a bad message: say so, with its own exit code, so the agent
  # installs dependencies instead of rewriting a message that may be fine.
  if [ ! -x "$root/node_modules/.bin/commitlint" ]; then
    echo "post-commit-message: commitlint is not installed in $root, so the message was not checked. Run scripts/setup-worktree.sh, then re-run the same command." >&2
    return 3
  fi
  warn_if_stale commitlint.config.mjs
  if out="$(cd "$root" && pnpm exec commitlint --edit "$file" 2>&1)"; then
    return 0
  fi
  {
    echo "post-commit-message: $file fails the branch-commit shape. Fix the file, then re-run the same command."
    echo "$out"
  } >&2
  return 1
}

if [ $# -ge 1 ]; then
  # lint() runs commitlint from $root, where a path relative to the caller names another file.
  case "$1" in /*) path="$1" ;; *) path="$PWD/$1" ;; esac
  lint "$path"
  exit $?
fi

input="$(cat)"
read -r agent cwd cmd < <(printf '%s' "$input" | node -e '
  let s = ""
  process.stdin.on("data", (d) => (s += d)).on("end", () => {
    let j = {}
    try { j = JSON.parse(s) } catch {}
    const agent = j.agent_type || "-"
    const cwd = j.cwd || process.cwd()
    const cmd = (j.tool_input && j.tool_input.command) || ""
    const b64 = (v) => Buffer.from(String(v)).toString("base64")
    process.stdout.write(agent + " " + b64(cwd) + " " + b64(cmd) + "\n")
  })')
cwd="$(printf '%s' "$cwd" | base64 -d)"
cmd="$(printf '%s' "$cmd" | base64 -d)"

# The hook is registered in .claude/settings.json, so it sees every session; it acts only for
# the agents named in $bound (the payload's agent_type), and for every agent of a headless
# dispatch cycle, which sets BIRDBRAIN_DISPATCH=1 (.github/scripts/dispatch/run.sh): its
# top-level session posts claims and verdicts under no agent_type. Interactive sessions pass
# through.
case " $bound " in *" $agent "*) ;; *) [ "${BIRDBRAIN_DISPATCH:-}" = 1 ] || exit 0 ;; esac

# CLAUDE_PROJECT_DIR names the top-level session's tree, but a subagent in its own worktree
# reports that worktree as the payload's cwd. Lint there when it has commitlint installed.
if top="$(git -C "$cwd" rev-parse --show-toplevel 2>/dev/null)" \
  && [ -x "$top/node_modules/.bin/commitlint" ]; then
  root="$top"
fi

# `git merge` and `git revert` write their own commit with a generated message that no file
# can carry through the linter. Allow only the forms that stop before the commit; the checked
# `git commit -F <file>` then finishes the job.
git_sub() {
  printf '%s' "$cmd" | grep -Eq '(^|[;&|(]|[[:space:]])git[[:space:]]+'"$1"'([[:space:]]|$)'
}
has_flag() {
  printf '%s' "$cmd" | grep -Eq '(^|[[:space:]])('"$1"')([[:space:]=;&|)]|$)'
}
if git_sub merge && ! has_flag '--no-commit|--squash|--ff-only|--abort|--quit'; then
  echo "post-commit-message: 'git merge' commits with a generated message. Run 'git merge --no-commit --no-ff <ref>', then 'git commit -F <file>'." >&2
  exit 2
fi
if git_sub revert && ! has_flag '--no-commit|-n|--abort|--quit|--skip'; then
  echo "post-commit-message: 'git revert' commits with a generated message. Run 'git revert --no-commit <sha>', then 'git commit -F <file>'." >&2
  exit 2
fi

# Only a command that runs `git commit` (not commit-tree, not a mention in a string).
if ! printf '%s' "$cmd" | grep -Eq '(^|[;&|(]|[[:space:]])git[[:space:]]+commit([[:space:]]|$)'; then
  exit 0
fi

if printf '%s' "$cmd" | grep -Eq '(^|[[:space:]])(-m|--message)([[:space:]=]|$)'; then
  echo "post-commit-message: write the message to a file and commit with 'git commit -F <file>'. A -m message cannot be linted before it lands." >&2
  exit 2
fi

files="$(printf '%s' "$cmd" | grep -oE '(^|[[:space:]])(-F|--file)([[:space:]]+|=)("[^"]+"|'"'"'[^'"'"']+'"'"'|[^[:space:]]+)' \
  | sed -E 's/^[[:space:]]*(-F|--file)([[:space:]]+|=)//; s/^"(.*)"$/\1/; s/^'"'"'(.*)'"'"'$/\1/')"

if [ -z "$files" ]; then
  if printf '%s' "$cmd" | grep -Eq '(^|[[:space:]])(--amend|-C|-c|--reuse-message|--reedit-message)([[:space:]=]|$)'; then
    exit 0
  fi
  echo "post-commit-message: no message file. Write the message to a file and commit with 'git commit -F <file>'." >&2
  exit 2
fi

status=0
while IFS= read -r f; do
  [ -z "$f" ] && continue
  if [ "$f" = "-" ]; then
    echo "post-commit-message: '-F -' reads a heredoc that cannot be linted first. Write the message to a file and pass its path." >&2
    exit 2
  fi
  case "$f" in /*) path="$f" ;; *) path="$cwd/$f" ;; esac
  lint "$path" || status=2
done <<< "$files"
exit $status
