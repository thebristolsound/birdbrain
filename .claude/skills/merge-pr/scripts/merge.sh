#!/usr/bin/env bash
# Squash-merge one PR the way ADR-0022 expects, then read back what landed.
#   merge.sh <pr-number> [--cli gh|agh] [--dry-run] [--admin] [--wait [minutes]]
# --cli agh runs every GitHub write as the machine account (ADR-0027); the dispatcher uses it.
# --dry-run stops after composing the subject and body.
# --admin merges through the ruleset bypass. While the main-merge-authority ruleset
# (2026-10-24) keeps its update rule on main, the plain merge is refused with "the base branch
# policy prohibits the merge" and the `merge` label's auto-merge (ADR-0041) never fires, so
# under gh the bypass is the maintainer's path until that rule changes. agh never takes it.
# --wait polls the merge-gate runs this script re-runs or finds running, and the merge-gate
# status it asks for (15 minutes unless a number follows), then re-reads every check once, so
# one call carries a stale gate through.
set -u

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="${CLAUDE_PROJECT_DIR:-$(git -C "$here" rev-parse --show-toplevel)}"
body_check="$root/.claude/skills/post-pr-body/scripts/check.sh"

n="" cli="gh" dry=0 admin="" wait_min=""
while [ $# -gt 0 ]; do
  case "$1" in
    --cli) cli="$2"; shift 2 ;;
    --cli=*) cli="${1#--cli=}"; shift ;;
    --dry-run) dry=1; shift ;;
    --admin) admin="--admin"; shift ;;
    --wait) wait_min=15; if [[ "${2:-}" =~ ^[0-9]+$ ]]; then wait_min="$2"; shift; fi; shift ;;
    -*) echo "merge-pr: unknown flag $1" >&2; exit 2 ;;
    *) n="$1"; shift ;;
  esac
done
[ -n "$n" ] || { echo "usage: merge.sh <pr-number> [--cli gh|agh] [--dry-run] [--admin] [--wait [minutes]]" >&2; exit 2; }
case "$cli" in gh|agh) ;; *) echo "merge-pr: --cli must be gh or agh" >&2; exit 2 ;; esac
[ -n "$admin" ] && [ "$cli" = "agh" ] && { echo "merge-pr: --admin is the maintainer's bypass, never the machine account's" >&2; exit 2; }
if [ "$cli" = "agh" ]; then
  # agh is a shell function on the maintainer's machine (docs/agents/github-access.md); a script
  # has to define it from the same token and prove the identity before any write (ADR-0027).
  [ -n "${BIRDBRAIN_AGENT_GH_TOKEN:-}" ] || { echo "merge-pr: BIRDBRAIN_AGENT_GH_TOKEN is not set; see docs/agents/github-access.md" >&2; exit 2; }
  agh() { GH_TOKEN="$BIRDBRAIN_AGENT_GH_TOKEN" gh "$@"; }
  login="$(agh api user --jq .login)"
  [ "$login" = "${BIRDBRAIN_AGENT_GH_LOGIN:-birdbrain-agent}" ] || { echo "merge-pr: agh authenticates as '$login', not the machine account" >&2; exit 2; }
fi

fail() { echo "merge-pr: refused: $*" >&2; exit 1; }
say() { echo "merge-pr: $*"; }

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# 1. The PR as it is now (REST, not GraphQL: docs/agents/github-access.md).
"$cli" api "repos/{owner}/{repo}/pulls/$n" > "$work/pr.json" || fail "cannot read PR #$n"
field() { node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); const v=process.argv[2].split(".").reduce((o,k)=>o==null?o:o[k], j); process.stdout.write(v==null?"":(typeof v==="object"?JSON.stringify(v):String(v)))' "$work/pr.json" "$1"; }
state="$(field state)"; draft="$(field draft)"; title="$(field title)"; head_ref="$(field head.ref)"
head_sha="$(field head.sha)"; base_ref="$(field base.ref)"; merged="$(field merged)"
head_repo="$(field head.repo.full_name)"; base_repo="$(field base.repo.full_name)"
node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.stdout.write(j.body||"")' "$work/pr.json" > "$work/body.md"
labels="$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.stdout.write(j.labels.map(l=>l.name).join(" "))' "$work/pr.json")"

[ "$state" = "open" ] || fail "PR #$n is $state (merged=$merged)"
[ "$base_ref" = "main" ] || fail "base is $base_ref, not main"
say "PR #$n  $title"
say "head $head_ref @ ${head_sha:0:12}  draft=$draft  labels: ${labels:-none}"

# Fleet PRs cannot wait in auto-merge with a source snapshot that may change meanwhile.
fleet=0
case " $labels " in
  *" review:fleet "*)
    fleet=1
    [ "$cli" = gh ] || fail "fleet review requires a fresh maintainer merge, never the dispatcher"
    owner="$(awk '$1=="*" {sub(/^@/,"",$2); print $2; exit}' "$root/.github/CODEOWNERS")"
    [ -n "$owner" ] || fail "CODEOWNERS names no maintainer"
    [ "$(gh api user --jq .login)" = "$owner" ] || fail "only $owner may merge a fleet PR"
    node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if(!Object.hasOwn(j,"auto_merge"))process.exit(1)' \
      "$work/pr.json" || fail "cannot read the auto-merge state"
    if [ "$dry" -eq 0 ] && [ "$(field auto_merge)" != "" ]; then
      gh pr merge "$n" --repo "$base_repo" --disable-auto || fail "cannot disable auto-merge"
    fi ;;
esac

# The newest verdict merge-gate posted at head; its "Judging" placeholder is not one.
gate_status_id() {
  "$cli" api "repos/{owner}/{repo}/commits/$head_sha/statuses?per_page=100" \
    --jq '[.[] | select(.context == "merge-gate" and .creator.login == "github-actions[bot]" and (.description // "" | startswith("Judging") | not)) | .id][0] // ""'
}

# 2. Checks at head. The gate is the required status checks of the rules that apply to main, read
#    from the API, so a red check the ruleset does not require warns instead of blocking every
#    merge (#1331). Every required context needs a green check run or commit status, and a
#    missing one refuses. pregate.sh reads the same rules with jq; each script keeps its own
#    parser (node here, jq there) rather than sourcing across the skill and workflow trees.
"$cli" api "repos/{owner}/{repo}/rules/branches/main" > "$work/rules.json" || fail "cannot read the rules for main, so the required checks are unknown"
# Every page: one page holds 100 runs, and a required check on a later page would read as missing.
"$cli" api --paginate "repos/{owner}/{repo}/commits/$head_sha/check-runs?per_page=100" --jq '.check_runs[]' > "$work/check-runs.ndjson" || fail "cannot read check runs"
node -e 'const fs=require("fs"); const runs=fs.readFileSync(process.argv[1],"utf8").split("\n").filter(Boolean).map(l=>JSON.parse(l)); fs.writeFileSync(process.argv[2],JSON.stringify({total_count:runs.length,check_runs:runs}))' \
  "$work/check-runs.ndjson" "$work/checks.json" || fail "cannot parse check runs"
"$cli" api "repos/{owner}/{repo}/commits/$head_sha/status?per_page=100" > "$work/status.json" || fail "cannot read commit statuses"
# The combined status names no creator, and the ruleset takes merge-gate only from GitHub Actions.
# --admin skips the ruleset, so this script has to refuse a merge-gate status anyone else posted.
# Its description can name the PR's own file paths, so it stays out of the output agents read.
"$cli" api --paginate "repos/{owner}/{repo}/commits/$head_sha/statuses?per_page=100" --jq '.[] | select(.context == "merge-gate" and .creator.login == "github-actions[bot]")' > "$work/gate.ndjson" || fail "cannot read who posted the merge-gate status"
verdict="$(node -e '
const fs=require("fs")
const [rules,checks,status]=process.argv.slice(1,4).map(f=>JSON.parse(fs.readFileSync(f,"utf8")))
const required=[...new Set(rules.filter(r=>r.type==="required_status_checks").flatMap(r=>(r.parameters.required_status_checks||[]).map(s=>s.context)))]
const ok=new Set(["success","skipped","neutral"])
const seen=[
  ...checks.check_runs.map(c=>({name:c.name,green:c.status==="completed"&&ok.has(c.conclusion),text:`${c.name}=${c.status}/${c.conclusion}`})),
  ...status.statuses.filter(s=>s.context!=="merge-gate").map(s=>({name:s.context,green:s.state==="success",text:`${s.context}=${s.state}`})),
  ...fs.readFileSync(process.argv[4],"utf8").split("\n").filter(Boolean).slice(0,1).map(l=>JSON.parse(l)).map(s=>({name:s.context,green:s.state==="success",text:`${s.context}=${s.state}`}))
]
const bad=required.flatMap(name=>{const mine=seen.filter(s=>s.name===name); return mine.length?mine.filter(s=>!s.green).map(s=>s.text):[`${name}=missing`]})
const other=seen.filter(s=>!required.includes(s.name)&&!s.green).map(s=>s.text)
process.stdout.write([required.join(", "),bad.join(" "),other.join(" "),checks.total_count].join("\n")+"\n")' \
  "$work/rules.json" "$work/checks.json" "$work/status.json" "$work/gate.ndjson")" || fail "cannot parse the rules, check runs or statuses"
{ read -r required; read -r bad_checks; read -r other_bad; read -r runs; } <<<"$verdict"
[ -n "$required" ] || fail "the rules for main name no required status checks, so nothing defines green; refusing rather than guessing"
if [ "$runs" -eq 0 ]; then
  # CI skips a draft unless it carries the agent labels (ci.yml); marking it ready starts the run.
  if [ "$draft" = "true" ]; then
    if [ "$dry" -eq 1 ]; then
      say "draft with no check runs: a real run marks it ready, waits for CI, and stops here"
    else
      "$cli" pr ready "$n" || fail "could not mark ready"
      fail "no check runs at head ${head_sha:0:12}; the PR is now ready for review and CI is starting. Re-run once it is green"
    fi
  else
    fail "no check runs at head ${head_sha:0:12}; CI has not run on this commit, so nothing is green"
  fi
else
  # A pre-pass verdict is a commit status, which triggers no PR event, so merge-gate can be
  # stale after one. Re-run the last attempt of every red merge-gate run at head, since one
  # commit can carry several: a re-run keeps the workflow definition that run was started with,
  # where a dispatch on the head branch would run whatever that branch holds.
  case " $bad_checks " in
    *" merge-gate="*)
      # Red completed runs are re-run; a run still in progress is only waited for, since
      # GitHub refuses to re-run it.
      gate_lists="$(node -e '
const ok=new Set(["success","skipped","neutral"])
const runs=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).check_runs.filter(r=>r.name==="merge-gate"&&!(r.status==="completed"&&ok.has(r.conclusion)))
const id=r=>(r.details_url||"").match(/\/actions\/runs\/(\d+)/)?.[1]
const red=[...new Set(runs.filter(r=>r.status==="completed").map(id).filter(Boolean))]
const live=[...new Set(runs.filter(r=>r.status!=="completed").map(id).filter(Boolean))]
process.stdout.write(red.join(" ")+"\n"+live.join(" ")+"\n")' "$work/checks.json")"
      { read -r gate_red; read -r gate_live; } <<<"$gate_lists"
      if [ "$dry" -eq 0 ]; then
        for gate_run in $gate_red; do
          "$cli" run rerun "$gate_run" >/dev/null \
            && say "merge-gate re-run started (run $gate_run)" || say "WARN could not re-run merge-gate (run $gate_run)"
        done
        [ -z "$gate_live" ] || say "merge-gate still running (run $gate_live)"
        # With no check run to blame, the status is what is not green or not there.
        gate_asked=""
        if [ -z "$gate_red$gate_live" ]; then
          gate_seen="$(gate_status_id)"
          "$cli" workflow run merge-gate-status.yml -f "sha=$head_sha" >/dev/null \
            && { gate_asked=1; say "merge-gate asked to judge ${head_sha:0:12} again"; } \
            || say "WARN could not ask merge-gate to judge ${head_sha:0:12} again"
        fi
        if [ -n "$wait_min" ] && [ -n "$gate_red$gate_live$gate_asked" ]; then
          deadline=$(( $(date +%s) + wait_min * 60 ))
          sleep 10  # a re-run keeps the old attempt's "completed" status for a moment
          for gate_run in $gate_red $gate_live; do
            until [ "$("$cli" run view "$gate_run" --json status --jq .status 2>/dev/null)" = completed ]; do
              [ "$(date +%s)" -lt "$deadline" ] || fail "merge-gate run $gate_run still running after ${wait_min}m"
              sleep 30
            done
          done
          if [ -n "$gate_asked" ]; then
            until gate_now="$(gate_status_id)" && [ -n "$gate_now" ] && [ "$gate_now" != "$gate_seen" ]; do
              [ "$(date +%s)" -lt "$deadline" ] || fail "merge-gate posted no new verdict after ${wait_min}m"
              sleep 10
            done
          fi
          say "merge-gate finished; re-reading every check"
          rm -rf "$work"
          # shellcheck disable=SC2086
          exec "$0" "$n" --cli "$cli" $admin
        fi
      fi ;;
  esac
  [ -z "$bad_checks" ] || fail "required checks not green at head: $bad_checks"
  [ -z "$other_bad" ] || say "WARN checks not required on main and not green at head: $other_bad"
  say "required checks green at head: $required ($runs runs)"
fi

# 3. The body passes the PR body shape (the linter tolerates a cloud-proxy footer after the
# attribution line). Under gh the author may be human, so the attribution line is optional.
any_author=""; [ "$cli" = "gh" ] && any_author="--any-author"
# shellcheck disable=SC2086
"$body_check" --posted $any_author "$work/body.md" || fail "the body does not pass post-pr-body; fix it with '$cli pr edit $n --body-file <file>' first"
say "body passes post-pr-body"

# Only a "Closes" first line names issues; "No issue: follow-up to #N" closes nothing.
closes=""
case "$(head -1 "$work/body.md")" in
  Closes\ *) closes="$(head -1 "$work/body.md" | grep -oE '#[0-9]+' | tr -d '#' | tr '\n' ' ')" ;;
esac

# 4. The review rule is gone (ADR-0041); merge-gate, checked above, is the sign-off. --admin is
#    the ruleset bypass and is never chosen here on the caller's behalf.
[ -n "$admin" ] && say "merging with the admin bypass, as asked"

# 5. Subject and body for the squash commit.
node "$here/compose.mjs" "$work/body.md" "$title" "$n" "$work" > "$work/composed.txt" || fail "cannot compose the merge message"
say "merge message:"; sed 's/^/    /' "$work/composed.txt"
if [ "$dry" -eq 1 ]; then say "dry run: stopping before 'pr ready' and 'pr merge'"; exit 0; fi

# 6. Merge. --match-head-commit refuses if the head moved since step 1. No --delete-branch:
#    gh would also try to switch the local branch, which fails inside a worktree; the repository's
#    delete_branch_on_merge removes the remote branch and step 8 handles the local one.
if [ "$draft" = "true" ]; then "$cli" pr ready "$n" || fail "could not mark ready"; fi
if [ "$fleet" -eq 1 ]; then
  # Read live contracts after all other checks. REST merges now or refuses; it never queues.
  node "$root/.github/scripts/merge/gate.mjs" "$base_repo" "$n" \
    || fail "the fresh fleet merge gate refused; no merge was queued"
  gh api "repos/$base_repo/pulls/$n" > "$work/current.json" || fail "cannot re-read the PR"
  node -e '
const fs=require("fs")
const before=JSON.parse(fs.readFileSync(process.argv[1],"utf8"))
const now=JSON.parse(fs.readFileSync(process.argv[2],"utf8"))
if(now.state!=="open"||now.draft||now.auto_merge!==null||now.head.sha!==before.head.sha||now.body!==before.body||now.base.ref!==before.base.ref||now.base.sha!==before.base.sha||!now.labels.some(l=>l.name==="review:fleet")) process.exit(1)
' "$work/pr.json" "$work/current.json" || fail "PR identity changed or auto-merge is armed"
  gh api -X PUT "repos/$base_repo/pulls/$n/merge" -f "sha=$head_sha" -f merge_method=squash \
    -f "commit_title=$(cat "$work/subject.txt")" -F "commit_message=@$work/body.txt" > "$work/merged.json" \
    || fail "GitHub refused the immediate merge; no merge was queued"
  node -e 'if(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).merged!==true)process.exit(1)' \
    "$work/merged.json" || fail "GitHub did not merge the PR; no merge was queued"
else
  # shellcheck disable=SC2086
  "$cli" pr merge "$n" --squash $admin --match-head-commit "$head_sha" --subject "$(cat "$work/subject.txt")" --body-file "$work/body.txt" \
    || fail "merge command failed; read the PR before retrying"
fi

# 7. Read back what landed rather than asserting it.
"$cli" api "repos/{owner}/{repo}/pulls/$n" > "$work/after.json"
merge_sha="$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.stdout.write(j.merged?j.merge_commit_sha:"")' "$work/after.json")"
[ -n "$merge_sha" ] || fail "PR #$n does not report merged after the merge command"
git -C "$root" fetch -q origin main
say "merged as $(git -C "$root" log -1 --format='%h %s' "$merge_sha")"
if [ "$head_repo" != "$base_repo" ]; then
  say "head branch lives in $head_repo, not this repository; leaving it to its owner"
elif git -C "$root" ls-remote --exit-code --heads origin "$head_ref" >/dev/null 2>&1; then
  "$cli" api -X DELETE "repos/{owner}/{repo}/git/refs/heads/$head_ref" && say "remote branch $head_ref deleted" || say "WARN remote branch $head_ref still exists"
else
  say "remote branch $head_ref deleted"
fi
for i in $closes; do
  st="$("$cli" api "repos/{owner}/{repo}/issues/$i" --jq .state)"
  [ "$st" = "closed" ] && say "issue #$i closed" || say "WARN issue #$i is $st; GitHub closes it on merge to the default branch, re-read in a moment"
done

# 8. Local cleanup: prune, then close the worktree holding the branch (the teardown skill decides
#    whether its lane allows removal and deletes the branch with it), or drop the branch directly.
git -C "$root" fetch -q --prune origin
if git -C "$root" show-ref --verify --quiet "refs/heads/$head_ref"; then
  holder="$(git -C "$root" worktree list --porcelain | awk -v b="refs/heads/$head_ref" '$1=="worktree"{w=$2} $1=="branch"&&$2==b{print w}')"
  if [ -n "$holder" ]; then
    (cd "$root" && "$root/.claude/skills/teardown/scripts/teardown.sh" close --branch "$head_ref" --merged "$head_sha") \
      || say "local branch $head_ref stays checked out in $holder; teardown gave the reason above"
  else
    # A squash leaves no ancestry, so -d refuses; the forced delete is safe only when the local
    # tip is the sha that was just merged.
    local_tip="$(git -C "$root" rev-parse "refs/heads/$head_ref")"
    if [ "$local_tip" = "$head_sha" ]; then
      git -C "$root" branch -D "$head_ref" >/dev/null && say "local branch $head_ref deleted" || say "WARN could not delete local branch $head_ref"
    else
      say "WARN local branch $head_ref is at ${local_tip:0:12}, not the merged ${head_sha:0:12}; leaving it"
    fi
  fi
else
  say "no local branch $head_ref"
fi
say "done"
