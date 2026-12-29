---
name: teardown
description: Close out and reclaim git worktrees and local branches. Use when finishing a task in a worktree, when sweeping stale trees and merged branches, or when creating a scratch worktree the sweep must be able to find.
---

# teardown

Every agent-made worktree ends in one of two states: removed, or listed with the reason it
stays. `scripts/teardown.sh` decides which and holds every deletion, so run it rather than
removing trees or force-deleting branches by hand. Who creates which tree, and why none of
them cleaned up before, is in `docs/agents/worktrees.md`.

## Close one tree

```shell
.claude/skills/teardown/scripts/teardown.sh close --artefacts         # task end: outputs only
.claude/skills/teardown/scripts/teardown.sh close [<path>]            # remove the tree if its lane allows
.claude/skills/teardown/scripts/teardown.sh close --branch <ref> --merged <sha>   # merge.sh
```

`--artefacts` deletes the git-ignored outputs (`.preflight/`, `.health/`, `coverage/`,
`test-results/`, `playwright-report/`, `out/`, `dist/`, `extension/dist/`,
`.serena/cache/`) and keeps the tree, so a fix round can still land in it. It leaves one file
in `.preflight/`: `verification.md`, which the implementer's stop hook
(`.claude/hooks/verify-before-stop.sh`) reads after this step. The tree itself
goes when its PR merges, through `merge.sh`. `--merged <sha>` states the merged head instead
of asking GitHub, which can lag a merge by seconds.

Close refuses the main checkout, the tree your shell stands in, and a t3code tree (under
`~/.t3/worktrees/`, or named `t3-*` under `~/worktrees/birdbrain/`) unless `--t3code` is passed.
Off Windows it refuses a tree whose path starts with a drive letter. `--artefacts` removes no
tree, so it accepts the tree your shell stands in, and on the Actions host the main checkout. It exits 1 on any refusal and prints why.

## Sweep everything

```shell
.claude/skills/teardown/scripts/teardown.sh sweep                     # dry run: the table
.claude/skills/teardown/scripts/teardown.sh sweep --apply             # act on apply lanes
```

`--older-than <days>` narrows the apply lanes to trees and branches that have not moved in
that many days. `--count` prints one line of totals; session start runs it.

## Lanes

A tree is **clean** when `git status` is empty, or when its only change is
`.serena/project.yml`: Serena rewrites that file on activation, and older branches still
track it. Merged means the branch is the head of a merged PR, read from `gh pr list`; a squash
merge leaves no ancestry, so `git merge-base` cannot answer it.

| Lane                                         | Action under `--apply`                         |
| -------------------------------------------- | ---------------------------------------------- |
| Registered, directory gone                   | `git worktree prune`                           |
| Clean tree, merged PR                        | remove; `branch -D` when the tip is the merged head, else keep |
| Clean tree, PR closed unmerged               | remove; keep the branch                        |
| Clean detached tree under a scratch root, HEAD on a ref | remove                              |
| Clean detached tree locked by the closing session (`close` only) | remove                     |
| Clean detached tree under a scratch root, lock pid dead | remove                              |
| Branch with no tree, tip is a merged PR head | `branch -D`                                    |

Everything else is a report lane: listed and left, whatever the flags. That covers an open
PR, no PR, a dirty tree, a lock whose process ID is alive or unnamed, the main checkout, mangled
`\wsl.localhost` paths, a drive-letter path seen off Windows, a merged branch whose tip moved,
and every stash entry. Git under WSL lists a tree registered from Windows that way (from 2.48
with the drive path under `.git/worktrees/<id>/`) or, when it was registered at a
`//wsl.localhost/` or `//wsl$/` path, at that path; the check recognises all three in any
letter case, so
while one is listed `--apply` skips `git worktree prune`, which would drop their registrations
too, and exits 1. A t3code tree or one younger than `--older-than` shows its apply lane
demoted, with the reason.

Removal never passes `--force`, so git refuses a tree that turned dirty between the check and
the act. A lock is lifted only when the process ID in its reason is dead.

## Creating a scratch tree

A worktree you create yourself goes under the scratch root, `~/worktrees/birdbrain/scratch/`
(`TEARDOWN_SCRATCH_ROOT`), on disk: `/tmp` on the maintainer's machine is a 7.5 GB shared
tmpfs that two installed trees fill. Lock it with your session's process ID, so the sweep can
find it and leaves it alone while you run. A tree that serves one PR checks out that PR's
branch rather than a detached sha, so `merge.sh` closes it at the merge. A read-only review
pinned to a commit checks out that commit with `--detach <sha>` instead, and closes its tree
when it finishes: `teardown.sh close` leaves a tree on an open PR's branch in place, and git
refuses a branch another tree holds:

```shell
git worktree add ~/worktrees/birdbrain/scratch/<purpose>-<n> <branch-or-ref>
git worktree lock ~/worktrees/birdbrain/scratch/<purpose>-<n> \
  --reason "birdbrain <purpose> pid=${CLAUDE_PID:-$PPID} created=$(date -u +%FT%TZ)"
```

When the work is pushed, `teardown.sh close <path>` removes a clean detached tree your
session locked, and a tree on a branch once its PR has merged or closed: neither loses
anything. Trees under `/tmp/birdbrain-wt/` from before this
rule are still swept. t3code and Agent-tool trees keep their own roots and locks.

A new tree has no `node_modules`. Run `scripts/setup-worktree.sh` in it before the first test,
lint or commit there. Do not link another tree's `node_modules`: the lockfiles can differ, and
the link makes `git worktree remove` refuse.

## Tests

`scripts/test-teardown.sh` builds a throwaway repo with one tree or branch per lane and a
`gh` shim. Run it under `bash -c`, not the agent tool shell.
