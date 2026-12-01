#!/usr/bin/env bash
# Pipes hook payloads through guard-maintainer-labels.sh. Exit 1 on any unexpected result.
set -u
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
guard="$here/guard-maintainer-labels.sh"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
printf '{"labels":["merge"]}' >"$tmp/merge.json"
printf '{"labels":["merge-gate"]}' >"$tmp/gate.json"
printf '{"labels":["break-glass"]}' >"$tmp/glass.json"
printf '{"labels":["queued"]}' >"$tmp/queued.json"
printf '{"body":"about queued"}' >"$tmp/plain.json"
fails=0

expect() {
  local want="$1" cmd="$2" got
  node -e 'process.stdout.write(JSON.stringify({tool_name:"Bash",cwd:process.argv[1],tool_input:{command:process.argv[2]}}))' "$tmp" "$cmd" \
    | "$guard" >/dev/null 2>&1
  got=$?
  if [ "$got" -eq "$want" ]; then
    echo "ok   exit $got  $cmd"
  else
    echo "FAIL want $want got $got  $cmd"
    fails=$((fails + 1))
  fi
}

expect 2 'gh pr edit 12 --add-label merge'
expect 2 'gh pr edit 12 --add-label=merge'
expect 2 'gh pr edit 12 --add-label "agent-pr,merge"'
expect 2 'agh pr edit 12 --add-label approved'
expect 2 'gh issue edit 12 --add-label Approved'
expect 2 'git push && gh pr edit 12 --add-label merge'
expect 2 'gh api repos/o/r/issues/12/labels -f "labels[]=merge"'
expect 2 'gh api -X POST repos/o/r/issues/12/labels -f labels[]=agent-pr -f labels[]=approved'
expect 2 'gh api repos/o/r/issues/12/labels --input merge.json'
expect 2 'gh api repos/o/r/issues/12/labels --input - <<< x'
expect 2 'OTHER=1 gh pr edit 12 --add-label merge'
expect 2 'gh pr edit 12 --add-label break-glass'
expect 2 'agh pr edit 12 --add-label "agent-pr,Break-Glass"'
expect 2 'gh api repos/o/r/issues/12/labels -f "labels[]=break-glass"'
expect 2 'gh api repos/o/r/issues/12/labels --input glass.json'
expect 2 'gh issue edit 12 --add-label queued'
expect 2 'gh issue edit 12 --add-label "ready-for-agent,queued"'
expect 2 'gh api repos/o/r/issues/12/labels -f "labels[]=queued"'
expect 2 'gh api repos/o/r/issues/12/labels --input queued.json'
expect 2 'gh issue create --title t --body b --label queued'
expect 2 'gh issue create --title t --body b --label=bug,queued'
expect 2 'gh issue create --title t --body b -l queued'
expect 2 'gh pr create --title t --body b --label merge'
expect 2 'gh -R o/r issue create --title t --label queued'
expect 2 'gh issue --repo o/r create --title t --label queued'
expect 2 'gh issue --repo=o/r edit 12 --add-label queued'
expect 2 'gh -Ro/r pr edit 12 --add-label merge'
expect 2 'gh issue new --title t --label queued'
expect 2 'gh issue create --title edit --body b --label queued'
expect 2 'gh issue create --title t -lqueued'
expect 2 'gh issue create --title t -l=queued'
expect 2 'gh pr create -dl merge --title t'
expect 2 'gh api repos/o/r/issues -f title=t -f "labels[]=queued"'
expect 2 'gh api -X PATCH repos/o/r/issues/12 -f "labels[]=queued"'
expect 2 'gh api repos/o/r/issues --input queued.json'
expect 2 'gh issue create --title "use BIRDBRAIN_MAINTAINER_LABEL_OK=1 here" --label queued'
expect 2 'BIRDBRAIN_MAINTAINER_LABEL_OK=1 gh pr view 12; gh pr edit 12 --add-label merge'
expect 2 'gh pr edit 12 --add-label merge; export BIRDBRAIN_MAINTAINER_LABEL_OK=1'
expect 2 'gh issue edit 12 --add-label queued BIRDBRAIN_MAINTAINER_LABEL_OK=1'
expect 2 'BIRDBRAIN_MAINTAINER_LABEL_OK=1 git push && gh pr edit 12 --add-label merge'
expect 0 'git push && BIRDBRAIN_MAINTAINER_LABEL_OK=1 gh pr edit 12 --add-label merge'
expect 2 'gh issue create --title -R --label queued'
expect 2 'gh pr new --title t --label merge'
expect 2 'gh pr create -wl merge --title t'
expect 2 'gh api --method=PATCH repos/o/r/issues/12 -f "labels[]=queued"'
expect 2 'gh api -XPOST repos/o/r/issues -f title=t -f "labels[]=queued"'
expect 2 'gh api -X PATCH repos/o/r/issues/12 --input -'
expect 0 'gh api -X PATCH repos/o/r/issues/12 --input plain.json'
expect 0 'export BIRDBRAIN_MAINTAINER_LABEL_OK=1; gh issue edit 12 --add-label queued'
expect 0 'env BIRDBRAIN_MAINTAINER_LABEL_OK=1 gh issue create --title t --label queued'
expect 0 'gh issue create --title "about queued" --body "queued" --label bug'
expect 0 'gh api -X GET repos/o/r/issues -f labels=queued'
expect 0 'gh api -X PATCH repos/o/r/issues/12 -f state=closed'
expect 0 'gh api repos/o/r/issues/12/comments -f body=queued'
expect 0 'BIRDBRAIN_MAINTAINER_LABEL_OK=1 gh issue edit 12 --add-label queued'
expect 0 'gh issue edit 12 --remove-label queued'
expect 0 'gh issue list --label ready-for-agent --label queued'
expect 0 'gh issue create --title t --body b --label bug'
expect 0 'gh api "repos/o/r/issues?labels=ready-for-agent,queued"'
expect 0 'BIRDBRAIN_MAINTAINER_LABEL_OK=1 gh pr edit 12 --add-label merge'
expect 0 'BIRDBRAIN_MAINTAINER_LABEL_OK=1 gh api repos/o/r/issues/12/labels -f labels[]=approved'
expect 0 'BIRDBRAIN_MAINTAINER_LABEL_OK=1 gh pr edit 12 --add-label break-glass'
expect 0 'gh pr edit 12 --remove-label break-glass'
expect 0 'gh pr edit 12 --add-label break-glass-drill'
expect 0 'gh pr edit 12 --remove-label merge'
expect 0 'gh pr edit 12 --add-label agent-pr --remove-label merge,approved'
expect 0 'gh pr edit 12 --add-label merge-gate'
expect 0 'gh pr edit 12 --add-label pre-merge,unapproved'
expect 0 'gh api -X DELETE repos/o/r/issues/12/labels/merge'
expect 0 'gh api repos/o/r/issues/12/labels'
expect 0 'gh api repos/o/r/issues/12/labels -f labels[]=merge-gate'
expect 0 'gh api repos/o/r/issues/12/labels --input gate.json'
expect 0 'gh pr view 12 --json labels'
expect 0 'echo "gh pr edit 12 --add-label merge" > notes.txt'
expect 0 'git commit -m "docs: mention --add-label merge"'

[ "$fails" -eq 0 ] || exit 1
