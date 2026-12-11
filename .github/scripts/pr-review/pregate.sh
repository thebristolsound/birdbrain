#!/usr/bin/env bash
# Pick the one PR this fire of the scheduled PR review reviews, from the API alone
# (ADR-0046), and keep every open PR's state label true on the way.
#
# A PR is a candidate when the maintainer opened it from this repository, dispatch
# does not own it (no `agent-pr`), and it does not carry `review:skipped`. A
# candidate is owed a review when:
#   - it opened at least MIN_AGE ago, so the review bots get the first look;
#   - nobody but the maintainer and the pipeline has reviewed its head commit since
#     the pipeline's last verdict on it (or ever, when there is none);
#   - its diff touches more than process docs (.claude/, docs/, root Markdown),
#     which the dispatch skill also leaves to the maintainer. Such a PR gets
#     `review:skipped` here, and loses it again if a later push adds code;
#   - it has no state label (a first review), carries `review:failed` the
#     pipeline applied only once (one retry, full depth only), or carries `review:stale`.
# A `review:requested` the maintainer applied last overrides the age, other-reviewer,
# process-doc and failure rules, and takes `review:skipped` off. A request on a PR
# whose full verdict names the head is answered by that verdict: the label comes off.
# Requests go first, then first reviews, retries, and stale ones, oldest first in each.
#
# Depth. A requested review is always full: the reviewer agent, which runs the tests. Any
# other pick takes DEPTH, which is full unless the run asks for light: one read-only pass
# over the diff (light.sh). A light verdict at head does not answer a request, and a failed
# light review waits for the maintainer to remove `review:failed`.
#
# Free writes, before any decision: a `review:passed` or `review:changes` whose
# verdict names a commit other than the head becomes `review:stale`. Report mode
# makes no write and names each one it would have made.
#
# The spend cap counts this workflow's own runs (cap.sh), each depth by its own paid
# step: CAP_FULL_TOTAL full and CAP_LIGHT_TOTAL light reviews in 24 hours, and
# CAP_PER_TARGET of each per PR in 6 hours. Dispatch counts its runs separately.
#
# $1 = mode: review | report. Report mode decides, writes nothing, and never runs.
# Env: GH_TOKEN (machine token), LOGIN (machine login), TARGET_PR (optional: consider
# only this PR; every check above still applies), DEPTH (optional: full | light).
# Output: run=true|false, reason, pr, sha, depth.
set -euo pipefail

here="$(dirname "${BASH_SOURCE[0]}")"
# shellcheck source=.github/scripts/dispatch/lib.sh
. "$here/../dispatch/lib.sh"
# shellcheck source=.github/scripts/dispatch/cap.sh
. "$here/../dispatch/cap.sh"
# shellcheck source=.github/scripts/pr-review/lib.sh
. "$here/lib.sh"

R="${GITHUB_REPOSITORY:-thebristolsound/birdbrain}"
mode="${1:-review}"
out="${GITHUB_OUTPUT:-/dev/stdout}"
summary="${GITHUB_STEP_SUMMARY:-/dev/stdout}"
me="${LOGIN:?LOGIN is the machine login; the verdicts and labels this step reads are its}"
target="${TARGET_PR:-}"
default_depth="${DEPTH:-full}"
case "$default_depth" in
  full | light) ;;
  *) echo "DEPTH must be full or light, not '$default_depth'" >&2; exit 2 ;;
esac
MIN_AGE='60 minutes ago'
oldest_allowed="$(date -u -d "$MIN_AGE" +%FT%TZ)"

# The maintainer's authorizations of 2026-10-09 (full) and 2026-12-10 (light), ADR-0046.
# Each step name is the paid step of its job in pr-review.yml; rename both together.
CAP_FULL_TOTAL=4
CAP_FULL_STEP='Claude credential'
CAP_LIGHT_TOTAL=8
CAP_LIGHT_STEP='Light review credential'
CAP_TOTAL_WINDOW='24 hours ago'
CAP_PER_TARGET=1
CAP_PER_TARGET_WINDOW='6 hours ago'
CAP_WORKFLOW='pr-review.yml'
CAP_TARGET_TITLE='Review target'
cap_total_since="$(date -u -d "$CAP_TOTAL_WINDOW" +%FT%TZ)"
cap_target_since="$(date -u -d "$CAP_PER_TARGET_WINDOW" +%FT%TZ)"
cap_rerun_since="$(date -u -d '30 days ago' +%FT%TZ)"

say() { echo "$*" >> "$summary"; }

decide() {
  {
    echo "run=$1"
    echo "reason=$2"
    echo "pr=${3:-}"
    echo "sha=${4:-}"
    echo "depth=${5:-}"
  } >> "$out"
  echo "Pre-gate: run=$1 ($2)" | tee -a "$summary"
  exit 0
}

# Make $2 PR $1's only state label, and update the loop's `labels` to match. Report mode
# only says so.
relabel() {
  if [ "$mode" = report ]; then
    say "Would label #$1 $2"
  else
    set_review_label "$R" "$1" "$2" "$labels"
    say "Labelled #$1 $2"
  fi
  labels="$(jq -c --argjson s "$states" --arg l "$2" \
    '[.[] | select(. as $x | $s | index($x) | not)] + [$l]' <<<"$labels")"
}

# Take state label $2 off PR $1 without putting another on.
unlabel() {
  if [ "$mode" = report ]; then
    say "Would remove $2 from #$1"
  else
    gh api -X DELETE "repos/$R/issues/$1/labels/${2//:/%3A}" >/dev/null
    say "Removed $2 from #$1"
  fi
  labels="$(jq -c --arg l "$2" 'map(select(. != $l))' <<<"$labels")"
}

# "true" when every path PR $1 changes is a process doc, else "false". Called as an
# assignment, so a failed read ends the step instead of reading as "false".
process_only() {
  list "repos/$R/pulls/$1/files?per_page=100" \
    | jq 'length > 0 and all(.[].filename; test("^(\\.claude/|docs/)|^[^/]+\\.md$"))'
}

# How many times the pipeline applied label $2 to PR $1, and who applied it last.
label_history() {
  list "repos/$R/issues/$1/events?per_page=100" | jq -r --arg l "$2" --arg me "$me" '
    [.[] | select(.event == "labeled" and .label.name == $l)]
    | "\(map(select(.actor.login == $me)) | length)\t\(last.actor.login // "")"'
}

states="$(printf '%s\n' "${REVIEW_STATES[@]}" | jq -R . | jq -s -c .)"
pulls="$(list "repos/$R/pulls?state=open&per_page=100")"
mine="$(jq -c --arg owner "$MAINTAINER" --arg repo "$R" --arg t "$target" '
  [.[] | select(.user.login == $owner and (.head.repo.full_name // "") == $repo)
    | select($t == "" or (.number | tostring) == $t)
    | {n: .number, sha: .head.sha, created: .created_at, labels: [.labels[].name]}
    | select(.labels | index("agent-pr") | not)]
  | sort_by(.created)' <<<"$pulls")"

if [ "$(jq length <<<"$mine")" -eq 0 ]; then
  if [ -n "$target" ]; then
    decide false "PR #$target is not an open PR the maintainer opened outside the dispatch slots"
  fi
  decide false "no open PR the maintainer opened outside the dispatch slots"
fi

requested=()
first=()
retry=()
stale=()
while IFS=$'\t' read -r n sha created labels; do
  state="$(jq -r --argjson s "$states" '[.[] | select(. as $l | $s | index($l))] | first // ""' \
    <<<"$labels")"

  request=false
  if jq -e --arg l "$REVIEW_REQUESTED" 'index($l)' <<<"$labels" >/dev/null; then
    history="$(label_history "$n" "$REVIEW_REQUESTED")"
    if [ "${history#*$'\t'}" = "$MAINTAINER" ]; then
      request=true
    else
      say "#$n: $REVIEW_REQUESTED ignored, last applied by ${history#*$'\t'}"
    fi
  fi

  verdict="$(last_verdict "$R" "$n" "$me")"
  reviewed="$(jq -r '.sha // ""' <<<"$verdict")"
  verdict_at="$(jq -r '.at // ""' <<<"$verdict")"
  # A request asks for a full review, so a light verdict at head leaves it owed.
  upgrade=false
  if [ "$request" = true ] && [ "$reviewed" = "$sha" ]; then
    if [ "$(jq -r '.depth // "full"' <<<"$verdict")" = full ]; then
      unlabel "$n" "$REVIEW_REQUESTED"
      say "#$n: request answered by the verdict already on ${sha:0:8}"
      continue
    fi
    upgrade=true
  fi

  if [ "$state" = "$REVIEW_SKIPPED" ]; then
    po=true
    if [ "$request" = true ]; then
      po=false
    else
      history="$(label_history "$n" "$REVIEW_SKIPPED")"
      if [ "${history#*$'\t'}" = "$me" ]; then po="$(process_only "$n")"; fi
    fi
    if [ "$po" = false ]; then
      unlabel "$n" "$REVIEW_SKIPPED"
      state=""
    else
      say "#$n: skipped (labelled $REVIEW_SKIPPED)"
      continue
    fi
  fi

  if [ "$upgrade" = false ] \
    && { [ "$state" = "$REVIEW_PASSED" ] || [ "$state" = "$REVIEW_CHANGES" ]; }; then
    if [ "$reviewed" = "$sha" ]; then
      say "#$n: reviewed at head (${state})"
      continue
    fi
    relabel "$n" "$REVIEW_STALE"
    state="$REVIEW_STALE"
  fi

  if [ "$request" = true ]; then
    requested+=("$n:$sha:full")
    continue
  fi

  if [[ "$created" > "$oldest_allowed" ]]; then
    say "#$n: opened at $created, under ${MIN_AGE% ago} ago"
    continue
  fi

  # A review of an older commit says nothing about the head, so it holds nothing back.
  others="$(list "repos/$R/pulls/$n/reviews?per_page=100" \
    | jq -r --arg owner "$MAINTAINER" --arg me "$me" --arg since "$verdict_at" --arg sha "$sha" '
      [.[] | select(.user.login != $owner and .user.login != $me)
        | select((.commit_id // "") == $sha and (.submitted_at // "") > $since)
        | .user.login] | unique | join(", ")')"
  if [ -n "$others" ]; then
    say "#$n: head reviewed by $others${verdict_at:+ since the last verdict}"
    continue
  fi

  po="$(process_only "$n")"
  if [ "$po" = true ]; then
    relabel "$n" "$REVIEW_SKIPPED"
    continue
  fi

  case "$state" in
    "") first+=("$n:$sha:$default_depth") ;;
    "$REVIEW_FAILED")
      history="$(label_history "$n" "$REVIEW_FAILED")"
      failures="${history%%$'\t'*}"
      if [ "$default_depth" = light ]; then
        say "#$n: a light review is not retried; remove $REVIEW_FAILED to try again"
      elif [ "$failures" -le 1 ]; then
        retry+=("$n:$sha:full")
      else
        say "#$n: failed $failures times; remove $REVIEW_FAILED to try again"
      fi
      ;;
    "$REVIEW_STALE") stale+=("$n:$sha:$default_depth") ;;
  esac
done < <(jq -r '.[] | [.n, .sha, .created, (.labels | tojson)] | @tsv' <<<"$mine")

queue=("${requested[@]}" "${first[@]}" "${retry[@]}" "${stale[@]}")
[ "${#queue[@]}" -gt 0 ] || decide false "no PR is owed a review"

# The paid cycles of depth $1 as cap_paid, and its daily limit as cap_limit. Each depth's
# runs are read once.
cap_full=""
cap_light=""
cap_for() {
  local got
  if [ "$1" = light ]; then
    cap_limit="$CAP_LIGHT_TOTAL"
    if [ -z "$cap_light" ]; then
      got="$(CAP_PAID_STEP="$CAP_LIGHT_STEP" paid_cycles)" || return 1
      cap_light="$got"
    fi
    cap_paid="$cap_light"
  else
    cap_limit="$CAP_FULL_TOTAL"
    if [ -z "$cap_full" ]; then
      got="$(CAP_PAID_STEP="$CAP_FULL_STEP" paid_cycles)" || return 1
      cap_full="$got"
    fi
    cap_paid="$cap_full"
  fi
}

total_hold=""
target_hold=false
for entry in "${queue[@]}"; do
  IFS=: read -r n sha depth <<<"$entry"
  cap_for "$depth" \
    || decide false "could not count the reviews already started, so the spend cap holds this one"
  used="$(jq length <<<"$cap_paid")"
  if [ "$used" -ge "$cap_limit" ]; then
    hold="the spend cap holds this review: $used started since $cap_total_since, and the limit is $cap_limit $depth in ${CAP_TOTAL_WINDOW% ago}"
    say "#$n: $hold"
    total_hold="${total_hold:-$hold}"
    continue
  fi
  last="$(jq -r --argjson n "$n" --arg since "$cap_target_since" --argjson max "$CAP_PER_TARGET" '
    [.[] | select(.at >= $since and (.targets == null or (.targets | index($n) != null)))]
    | if length >= $max then map(.at) | max else empty end' <<<"$cap_paid")"
  if [ -n "$last" ]; then
    say "#$n: held by the spend cap, reviewed at $last and the limit is $CAP_PER_TARGET in ${CAP_PER_TARGET_WINDOW% ago}"
    target_hold=true
    continue
  fi
  if [ "$mode" = report ]; then
    decide false "report mode: would review #$n at ${sha:0:8} ($depth)" "$n" "$sha" "$depth"
  fi
  echo "::notice title=$CAP_TARGET_TITLE::$n"
  decide true "#$n at ${sha:0:8} is owed a $depth review" "$n" "$sha" "$depth"
done
if [ -n "$total_hold" ] && [ "$target_hold" = false ]; then decide false "$total_hold"; fi
decide false "the spend cap holds every PR owed a review"
