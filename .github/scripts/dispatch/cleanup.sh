#!/usr/bin/env bash
# Leave no state behind that a later cycle would wait on (#1141, #1057).
#
# Runs with if: always(). Three things a run can leave when it is cancelled,
# times out, or fails between a write and its counterpart:
#
#   1. An agent/pre-pass=pending it posted before spawning the reviewer. The
#      skill's rule is "never leave a sha without a status"; post failure naming
#      this run. Only the pending text that names this run is touched, never the
#      seed from pre-pass-gate.yml and never a verdict.
#   2. A "Cycle claim: PR #n" comment with no "Cycle release: PR #n" after it.
#      Post the release; an unreleased claim costs a peer four hours.
#   3. A dispatch claim (agent-wip applied during this run) with no PR, when the
#      job did not succeed. Remove the label and say why. On a successful job the
#      routine's own give-up or PR-open path owns this label, so leave it.
#
# A cycle on the other host, or an interactive session, can write as the same
# account during this run. So each of the three is undone only when the write
# names this run (lib.sh), and a claim only while this run holds it: a release
# ends every claim before it and an issue has one agent-wip, so undoing a claim
# that lost would take the winner's. A write that names no run stays, and the
# next cycle waits out a claim's four hours.
#
# Each read counts only what the maintainer or the pipeline wrote (#1310): the
# newest trusted agent/pre-pass status, a claim or release comment either of
# them posted, and an agent-wip either of them applied. A write from anyone
# else must not turn into one this step makes as the machine account, which
# the pre-gate would then count.
#
# Env: GH_TOKEN (machine token), STARTED, LOGIN, JOB_STATUS, RUN_URL, and the run id
# in DISPATCH_RUN_ID or GITHUB_RUN_ID.
set -euo pipefail

# shellcheck source=.github/scripts/dispatch/lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

R="${GITHUB_REPOSITORY:-thebristolsound/birdbrain}"
summary="${GITHUB_STEP_SUMMARY:-/dev/stdout}"
: "${STARTED:?}" "${LOGIN:?}"
run_url="${RUN_URL:-<unknown run>}"
# The local host's RUN_URL is words, so it is not sent as the status link. A status GitHub
# refused would end this step before it releases a claim.
link=()
if [[ "$run_url" =~ ^https?:// ]]; then link=(-f target_url="$run_url"); fi
job_status="${JOB_STATUS:-unknown}"
run_id="$(run_id)"
pending="$(pending_text "$run_id")"
mark="$(claim_mark "$run_id")"

note() { echo "Cleanup: $*" | tee -a "$summary"; }

# When this run took the claim it still holds, or nothing when it holds none. $1 is the
# issue's comments, $2 the first line of such a claim, $3 the time before which every claim
# has ended. The routine's order decides who holds it: the earliest claim wins, a same-second
# tie goes to the lower comment id, and a claim four hours older is stale and does not count.
# This run's own claim ends the same way: when cleanup runs late, a newer run can hold the work.
# A command substitution clears -e, so each read that fails returns its own status.
held_claim() {
  local claims own cutoff stale_before
  claims="$(jq -c --arg first "$2" --arg after "$3" --arg owner "$MAINTAINER" --arg me "$LOGIN" '
    [.[] | select(.user.login == $owner or .user.login == $me) | select(.created_at >= $after)
         | select(.body | split("\n")[0] | sub("\\s+$"; "") == $first)]
    | sort_by(.created_at, .id)' <<<"$1")" || return
  own="$(jq -r --arg me "$LOGIN" --arg since "$STARTED" --arg mark "$mark" '
    [.[] | select(.user.login == $me and .created_at >= $since)
         | select(.body | contains($mark))] | first // empty | "\(.created_at)\t\(.id)"' <<<"$claims")" || return
  [ -n "$own" ] || return 0
  stale_before="$(date -u -d "$CLAIM_MAX_AGE" +%FT%TZ)" || return
  [[ "${own%%$'\t'*}" > "$stale_before" ]] || return 0
  cutoff="$(date -u -d "${own%%$'\t'*} $CLAIM_MAX_AGE" +%FT%TZ)" || return
  jq -r --arg id "${own##*$'\t'}" --arg cutoff "$cutoff" '
    [.[] | select(.created_at > $cutoff)] | first | select("\(.id)" == $id) | .created_at' <<<"$claims"
}

prs="$(gh api --paginate "repos/$R/issues?state=open&labels=agent-pr&per_page=100" \
  | jq -s -r 'add // [] | .[] | select(.pull_request) | .number')"

for n in $prs; do
  pr="$(gh api "repos/$R/pulls/$n")"
  sha="$(jq -r .head.sha <<<"$pr")"

  # 1. Pending status this run posted.
  st="$(trusted_statuses "$R" "$sha" "$LOGIN" \
    | jq -r '.["agent/pre-pass"] // {} | "\(.state)\t\(.desc)\t\(.at)"')"
  IFS=$'\t' read -r state desc updated <<<"$st"
  if [ "$state" = pending ] && [ "$desc" = "$pending" ] && [[ "$updated" > "$STARTED" ]]; then
    gh api "repos/$R/statuses/$sha" -f state=failure -f context='agent/pre-pass' \
      -f description="$CLEANUP_FAILURE_PREFIX ($job_status) before the pre-pass reported." \
      "${link[@]}" >/dev/null
    note "PR #$n ${sha:0:8}: agent/pre-pass pending from this run -> failure"
  fi

  # 2. Cycle claim on the linked issue without a release.
  issue="$(jq -r '(.body // "" | split("\n")[0] | capture("Closes #(?<n>[0-9]+)") // {}).n // empty' <<<"$pr")"
  [ -n "$issue" ] || continue
  comments="$(gh api --paginate "repos/$R/issues/$issue/comments?per_page=100" | jq -s 'add // []')"
  released="$(jq -r --arg first "Cycle release: PR #$n" --arg owner "$MAINTAINER" --arg me "$LOGIN" \
    '[.[] | select(.user.login == $owner or .user.login == $me)
          | select(.body | split("\n")[0] | sub("\\s+$"; "") == $first) | .created_at] | max // empty' <<<"$comments")"
  claim="$(held_claim "$comments" "Cycle claim: PR #$n" "$released")"
  if [ -n "$claim" ]; then
    printf 'Cycle release: PR #%s\nReleased by the dispatch run cleanup step; the run ended (%s) before the cycle did. %s\n' \
      "$n" "$job_status" "$run_url" > .dispatch-release.md
    gh api "repos/$R/issues/$issue/comments" -X POST -F body=@.dispatch-release.md >/dev/null
    rm -f .dispatch-release.md
    note "issue #$issue: released cycle claim on PR #$n taken at $claim"
  fi
done

# 3. Dispatch claims left by a run that did not succeed.
if [ "$job_status" != success ]; then
  for n in $(gh api --paginate "repos/$R/issues?state=open&labels=agent-wip&per_page=100" \
      | jq -s -r 'add // [] | .[] | select(.pull_request | not) | .number'); do
    events="$(gh api --paginate "repos/$R/issues/$n/events?per_page=100" \
      | jq -s -c --arg owner "$MAINTAINER" --arg me "$LOGIN" 'add // []
        | [.[] | select(.label.name == "agent-wip")
            | select(.actor.login == $owner or .actor.login == $me) | {event, at: .created_at}]')"
    labelled_at="$(jq -r '[.[] | select(.event == "labeled") | .at] | max // empty' <<<"$events")"
    [ -n "$labelled_at" ] && [[ "$labelled_at" > "$STARTED" ]] || continue
    # A claim ends when its label comes off, so the label on the issue now belongs to a claim
    # taken since the last time it did.
    removed_at="$(jq -r '[.[] | select(.event == "unlabeled") | .at] | max // empty' <<<"$events")"
    comments="$(gh api --paginate "repos/$R/issues/$n/comments?per_page=100" | jq -s 'add // []')"
    claim="$(held_claim "$comments" "$DISPATCH_CLAIM_TEXT" "$removed_at")"
    if [ -n "$claim" ]; then
      printf 'Claim cleared: the dispatch run that took it ended (%s) before opening a PR. %s\n' \
        "$job_status" "$run_url" > .dispatch-clear.md
      gh api "repos/$R/issues/$n/comments" -X POST -F body=@.dispatch-clear.md >/dev/null
      gh api "repos/$R/issues/$n/labels/agent-wip" -X DELETE >/dev/null
      rm -f .dispatch-clear.md
      note "issue #$n: cleared dispatch claim taken at $claim"
    fi
  done
fi

note "done (job status $job_status)"
