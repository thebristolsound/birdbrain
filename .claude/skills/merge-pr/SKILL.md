---
name: merge-pr
description: Squash-merge one PR into main with the subject and body ADR-0022 expects, read back what landed, and clean up the branch. Run it for every merge, yours with `gh` and the dispatcher's with `agh`.
---

# merge-pr

Every PR lands on `main` the same way: one squash commit whose subject is the PR title with
`(#n)` and whose body is the PR's `## Summary` section. The repository allows only squash
merges and sets the message to `PR_TITLE` + `BLANK`, so a merge that supplies nothing lands
with an empty body. This skill supplies it and then checks the result instead of assuming it.

## Run

```shell
.claude/skills/merge-pr/scripts/merge.sh <n> --admin      # you, as the maintainer (see below)
.claude/skills/merge-pr/scripts/merge.sh <n> --cli agh    # the dispatcher (ADR-0027)
.claude/skills/merge-pr/scripts/merge.sh <n> --dry-run    # stop after composing the message
.claude/skills/merge-pr/scripts/merge.sh <n> --admin --wait   # also wait out a stale merge-gate
```

**Under `gh`, pass `--admin`.** The main-merge-authority ruleset (2026-10-24) has an `update`
rule on `main` whose bypass covers only the admin role and the machine account. So the plain
call fails with "the base branch policy prohibits the merge" on every PR, and the bypass is the
maintainer's path under `gh` until that rule is changed or dropped. The `merge` label does
merge: the machine account enables its auto-merge, and the ruleset exempts that account. The
script never adds the flag itself, and `agh` refuses it.

`--cli agh` defines `agh` from `BIRDBRAIN_AGENT_GH_TOKEN` and refuses to continue unless it
authenticates as the machine account.

## What it checks before merging

1. The PR is open and its base is `main`.
2. At least one check run exists at the head commit, and every required status check of the
   rules that apply to `main` (read from the API) has a green check run or commit status there.
   A commit CI never ran on is refused, not treated as green; so is a rules read that fails or
   names no required checks. A check the rules do not require is printed as a `WARN` line when
   it is not green, and does not refuse.
3. The body passes `post-pr-body` (the linter tolerates a cloud-proxy footer after the
   attribution line). Under `gh` the check runs with `--any-author`, so a human-written body
   without the attribution line passes; under `agh` the line is required. Both run it with
   `--posted`, so a Yes body whose screenshots are local files or missing is refused. A body
   that fails is fixed with `pr edit <n> --body-file <file>` first.
4. The `merge-gate` check (ADR-0041) replaces the code-owner review rule, so no author needs
   the bypass. When it is the red check, the script first re-runs the last attempt of every red
   completed `merge-gate` run at head, because a pre-pass verdict is a commit status and
   does not start that job; a run still in progress is left to finish. When no run is red or in
   progress, it starts `merge-gate-status.yml` at the head instead.
   Only a `merge-gate` status from `github-actions[bot]` counts. Without `--wait` it then
   refuses, and the caller runs it again once the gate is green. With `--wait [minutes]`
   (15 by default) it polls those runs, or waits for the new status, itself and re-reads every check once, so the
   `approved` label or a body edit that left the gate stale usually costs one call. It takes another
   when both a run and the status were stale, or when an earlier run's verdict ends the wait.

A gate that stays red with `second-family` in its reason needs a review or a resolved thread, not
another run: see "The second-family review" in `docs/agents/background-jobs.md` (ADR-0067).

If the PR carries `review:fleet`, run the script as the maintainer through `gh`. It disables
any existing auto-merge before reading checks. After those checks pass, it re-reads the fleet's
linked contracts through the live merge gate and immediately requests a squash merge at the
checked head. A changed contract refuses the request. The dispatcher cannot merge fleet PRs.
The immediate REST request either merges or refuses; it queues no future merge. A later
contract edit still needs a fresh maintainer invocation because the reads and merge are
separate GitHub operations.

For fleet PRs, the `merge` label path disables auto-merge and refuses. For other PRs,
`.github/workflows/merge-on-label.yml` composes the same message with `scripts/compose.mjs`
and enables auto-merge as the machine account, which the ruleset above exempts.

The dispatcher's other conditions (a `success` pre-pass verdict on this sha, slot state) stay
the dispatcher's to establish. The script reads no `evidence-affecting` label: it gates nothing
since ADR-0064.

## What it does

- Composes the subject and the 72-column body with `scripts/compose.mjs`, which reads only
  `## Summary`. Test output, the Verification block and the attribution line never reach
  `main`.
- Takes the PR out of draft, then `pr merge --squash --match-head-commit <sha>`: a head that
  moved since the checks were read makes the merge refuse.
- Reads back: the merge commit on `main`, the remote branch (deleted by the repository setting,
  or deleted here; a branch in a fork is left to its owner), and the state of every issue on
  the `Closes` line.
- Locally: `git fetch --prune`, then deletes the branch when its tip is the sha that was merged
  (a squash leaves no ancestry, so the plain `-d` would refuse). A branch whose tip moved is
  reported and left alone. A worktree holding the branch goes to the `teardown` skill's
  `close --branch`, which removes it and the branch when the tree is clean, and refuses a
  t3code thread tree or the tree the merge runs from, printing why.

It does not pass `--delete-branch` to `gh`: that flag also switches the local branch, which
fails inside a worktree after the merge has already happened.

`scripts/test-compose.sh` runs `compose.mjs` over the `post-pr-body` fixtures.
