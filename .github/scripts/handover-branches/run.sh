#!/usr/bin/env bash
# Daily pass over the hand-over branches: `reports/*` and `shots/*`, which a cloud build session
# pushes so that the session that started it can read a report or attach screenshots. Nothing else
# removes them: the sessions that make and read them do not delete them, and automatic deletion after a merge never
# sees a branch without a pull request. On 2026-12-31 there were 209.
#
# A branch goes when its name has one of the two prefixes, it shares no history with `main`, and
# its last commit is over 7 days old. A branch cut from `main` may hold code, so it stays.
#
# Env in: DRY_RUN (`true` prints the plan and deletes nothing; only `false` deletes). Runs in a
# full clone whose `origin` accepts the push. Uses only git, so the test needs no stub.
set -euo pipefail

dry_run="${DRY_RUN:-true}"
max_age_days=7
# The description of #2702 links to these reports. Add a branch here to keep it for good.
keep=(reports/650-654 reports/2702-3 reports/2702-4)

# In a shallow clone every branch looks unrelated to `main`, code branches included.
if [ "$(git rev-parse --is-shallow-repository)" != false ]; then
  echo 'refusing to run in a shallow clone: shared history cannot be checked' >&2
  exit 1
fi
git fetch --quiet --prune origin '+refs/heads/*:refs/remotes/origin/*'
git rev-parse --verify --quiet 'refs/remotes/origin/main^{commit}' > /dev/null || {
  echo 'origin has no main branch, so shared history cannot be checked' >&2
  exit 1
}

is_kept() {
  local name
  for name in "${keep[@]}"; do
    if [ "$1" = "$name" ]; then return 0; fi
  done
  return 1
}

delete_before=$(($(date -u +%s) - max_age_days * 86400))
refs="$(git for-each-ref --format='%(objectname) %(committerdate:unix) %(refname:lstrip=3)' \
  refs/remotes/origin/reports/ refs/remotes/origin/shots/)"

deleted=0 left=0 failed=0
while read -r sha committed branch; do
  [ -n "$sha" ] || continue
  if is_kept "$branch" || [ "$committed" -ge "$delete_before" ]; then
    left=$((left + 1))
    continue
  fi
  # 0: shared history. 1: none. Anything else is a failed read, which must not pass as "none".
  related=0
  git merge-base refs/remotes/origin/main "$sha" > /dev/null || related=$?
  if [ "$related" -eq 0 ]; then
    echo "left, shares history with main: $branch"
    left=$((left + 1))
    continue
  elif [ "$related" -ne 1 ]; then
    echo "could not compare $branch with main" >&2
    failed=$((failed + 1))
    continue
  fi
  echo "delete $branch ($sha)"
  if [ "$dry_run" = false ]; then
    # The lease refuses the deletion when someone has pushed to the branch since the fetch. One
    # branch per push stays under the repository's limit on branches changed by one push.
    if ! git push --quiet --force-with-lease="refs/heads/$branch:$sha" origin ":refs/heads/$branch"; then
      failed=$((failed + 1))
      continue
    fi
  fi
  deleted=$((deleted + 1))
done <<< "$refs"

summary="deleted $deleted, left $left, failed $failed"
if [ "$dry_run" != false ]; then summary="$summary (dry run: nothing deleted)"; fi
echo "$summary"
[ "$failed" -eq 0 ]
