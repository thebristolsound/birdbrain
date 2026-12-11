#!/usr/bin/env bash
# The light depth of the PR review (ADR-0046): one read-only Claude pass over a PR's diff, its
# description and the Code Review Rules, leaving JSON in .dispatch/findings.json for
# light-output.mjs to render in the job that holds the machine token.
#
# $1 = inputs | review. `inputs` writes the files the pass reads and fails on a missing or
# oversized one, before the paid step. `review` runs the pass.
# Env: PR, SHA (from the pre-gate), PR_DIR (the PR's head checked out), GH_TOKEN (the job's
# read-only token), and for `review` CLAUDE_CODE_OAUTH_TOKEN, LIGHT_MODEL, LIGHT_EFFORT.
#
# The session runs in the PR's tree with only user settings loaded, so a PR's own .claude/
# settings and hooks never load next to the credential. It may read, grep and glob files, and
# gets no shell. The answer comes back as structured output, checked against the schema.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=.github/scripts/dispatch/redact.sh
. "$here/../dispatch/redact.sh"

mode="${1:?usage: light.sh inputs|review}"
: "${PR:?}" "${SHA:?}" "${PR_DIR:?}"
R="${GITHUB_REPOSITORY:-thebristolsound/birdbrain}"
summary="${GITHUB_STEP_SUMMARY:-/dev/stdout}"
out="$PWD/.dispatch"
in="$out/in"
MAX_DIFF_BYTES=262144
MAX_TURNS=40

fail() {
  echo "Light review of #$PR: $*" | tee -a "$summary" >&2
  exit 1
}

case "$mode" in
  inputs)
    mkdir -p "$in"
    head="$(git -C "$PR_DIR" rev-parse HEAD)"
    [ "$head" = "$SHA" ] || fail "checked out $head, expected $SHA"
    base="$(git -C "$PR_DIR" merge-base origin/main HEAD)"
    # Attributes come from an empty tree and no diff program runs, so a .gitattributes in the
    # PR cannot mark a file as binary and empty its hunks from the diff the pass reviews.
    no_attributes="$(git -C "$PR_DIR" hash-object -t tree /dev/null)"
    git -C "$PR_DIR" --attr-source="$no_attributes" diff --no-ext-diff --no-textconv "$base" HEAD \
      > "$in/diff.patch"
    size="$(wc -c < "$in/diff.patch")"
    [ "$size" -gt 0 ] || fail "the diff from the merge base with main to the head is empty"
    [ "$size" -le "$MAX_DIFF_BYTES" ] \
      || fail "the diff is $size bytes and a light review reads at most $MAX_DIFF_BYTES; request a full review"
    gh pr view "$PR" -R "$R" --json title,body,commits \
      --jq '{title, body, commits: [.commits[] | {oid, messageHeadline, messageBody}]}' > "$in/pr.json"
    [ -s "$in/pr.json" ] || fail "the title, description and commits could not be read"
    awk '/^## Code Review Rules$/ { on = 1; print; next } on && /^## / { exit } on' \
      "$here/../../../CLAUDE.md" > "$in/rules.md"
    [ -s "$in/rules.md" ] || fail "CLAUDE.md on the default branch has no Code Review Rules section"
    ;;
  review)
    for f in diff.patch pr.json rules.md; do
      [ -s "$in/$f" ] || fail "the input $f is missing; the inputs step did not finish"
    done
    prompt="$(cat "$here/prompts/light.md")

## Inputs

- The pull request's head commit \`$SHA\` is checked out in the working directory.
- \`$in/diff.patch\`: the diff from the merge base with \`main\` to the head. This is your review scope.
- \`$in/pr.json\`: the title, description and commits.
- \`$in/rules.md\`: the Code Review Rules of this repository, from \`main\`."

    cd "$PR_DIR"
    export CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1
    set +e
    claude -p "$prompt" \
      --model "${LIGHT_MODEL:-claude-opus-5-5}" \
      --effort "${LIGHT_EFFORT:-medium}" \
      --max-turns "$MAX_TURNS" \
      --setting-sources user \
      --add-dir "$in" \
      --permission-mode dontAsk \
      --allowedTools 'Read' 'Grep' 'Glob' \
      --strict-mcp-config --mcp-config '{"mcpServers":{}}' \
      --json-schema "$(cat "$here/schemas/light.json")" \
      --output-format stream-json --verbose \
      > "$out/transcript.jsonl" 2> "$out/claude.err"
    status=$?
    set -e
    scrub "$out/transcript.jsonl"
    scrub "$out/claude.err"
    strip_spend "$out/transcript.jsonl"

    result="$(jq -R -c 'fromjson? | select(type == "object" and .type == "result")' \
      "$out/transcript.jsonl" | tail -n 1)"
    [ -n "$result" ] || result='{}'
    # Turns and duration only: the run summary shows no spend figure (#1369).
    if [ "$result" != '{}' ]; then
      jq -r '"Light review: \(.num_turns // "unknown") turns, \(.duration_ms // "unknown") ms, ended \(.subtype // "unknown")"' \
        <<<"$result" | tee -a "$summary"
    fi
    if [ "$(jq -r '.subtype // ""' <<<"$result")" = error_max_turns ]; then
      fail "the pass hit its limit of $MAX_TURNS turns and returned no findings"
    fi
    if [ "$status" -ne 0 ]; then
      tail -n 40 "$out/claude.err" >&2
      fail "claude exited $status"
    fi
    jq -c '.structured_output // empty' <<<"$result" | redact > "$out/findings.json"
    if [ ! -s "$out/findings.json" ]; then
      tail -n 40 "$out/claude.err" >&2
      fail "the pass returned no structured output"
    fi
    ;;
  *)
    echo "usage: light.sh inputs|review" >&2
    exit 2
    ;;
esac
