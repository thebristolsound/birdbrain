---
name: pr-sweep
description: Maintainer-present sweep of every open PR — pre-pass each, dispatch fixes, merge the approved ones, until main holds every mergeable PR.
disable-model-invocation: true
---

# pr-sweep

The maintainer is in the session and has asked for the whole open-PR queue to land. Their
presence is the human review that ADR-0048 reserves release-credential changes for, so
`merge.sh` runs under `gh` and merges them. That authority is the maintainer's, which is why
this skill is user-invoked: the dispatch routine and any unattended job keep the
`dispatch` skill's rules.

You are the **coordinator**. Reviewers and implementers do the reading and the code; you hold
the queue, post every GitHub write, and merge. Two identities:

- `agh` (machine account) posts comments, replies, statuses and filed issues. Load it as the
  `dispatch` skill's GitHub access section says; never export the token.
- `gh` (maintainer) edits PR bodies and runs `.claude/skills/merge-pr/scripts/merge.sh <n>`.

## 1. Survey

List every open PR with labels, draft state, `mergeable`, head sha, failing required checks
and any `**Review verdict:` comment. A verdict counts only if its reviewed sha is the current
head. Link every PR to the thread (`link_pull_request`) when the t3-code tools exist.

Classify each PR into exactly one lane:

- **merge**: approve verdict on head, required checks green, `MERGEABLE`.
- **review**: green and conflict-free, no verdict on head.
- **fix**: red CI, `CONFLICTING`, or a request-changes verdict. A dependabot PR goes here
  when red; fixes push to its existing branch.

Then check for other writers: a cloud Claude session pushes under the maintainer's login and
may not appear in `ListAgents`. Read each PR's commits with
`gh api repos/thebristolsound/birdbrain/pulls/<n>/commits --paginate` and record its head sha.
Mark the PR **held** when that read fails or returns no commits, when the newest commit is
authored `Claude <noreply@anthropic.com>`, or when a commit not authored by `dependabot[bot]`
has a commit date in the last two hours. Ask the maintainer whether another session is still
working each held PR. A held PR keeps its lane but gets no fixer, conflict push or merge until
they answer.

Read `~/.local/state/birdbrain/pr-sweep-parked`, the list of PRs a sweep parked ("Parking",
below), one number per line; no file means none. A listed PR that is still a draft is one you
parked, so it counts as such after a session restart too. Drop the line of any other.

Done with this step when every open PR sits in a lane and the list holds only parked drafts.

## 2. Run the lanes

The machine has 4 cores and every agent runs tests: keep **three agents in flight**, and
refill a slot the moment one returns. Order the review lane smallest diff first; keep a
conflicted PR back until the clean ones ahead of it have merged, so it is resolved once.

Spawn every agent with `model: opus`; without it an agent runs on this thread's model. Every
round gets a new agent, whose prompt names the earlier round by comment id and sha: resuming
the last round's agent sends its whole transcript again.

- **review**: post `agent/pre-pass` `pending` on the head
  (`.claude/skills/pr-sweep/scripts/post-status.sh <n> pending 'Reviewer pre-pass running.'`),
  then spawn
  `birdbrain-reviewer` with the review prompt in [prompts.md](prompts.md).
- **fix**: re-read the head as "Before every write" below states, park the PR as "Parking"
  states, then spawn `birdbrain-implementer` with the fix prompt in [prompts.md](prompts.md). If
  it returns having pushed nothing because the head moved, post nothing from it and hold the PR.
  Otherwise post its replies and body, record its new head, and send the PR back to
  **review** as a delta round against the previous reviewed sha.
- **merge**: section 4.

**Parking.** The review fleet reads a PR only while it carries `review:fleet` and
`REVIEW_FLEET_ENABLED` is not `false` (ADR-0057). Every push to one that is not a draft starts a
review, so a parked PR gets one fleet review per batch of fixes. Park only a PR the fleet reads,
that is not held, and whose head you just re-read: add its number to
`~/.local/state/birdbrain/pr-sweep-parked`, then run `gh pr ready <n> --undo`. Leave a PR that was already a draft as it is. Mark each PR you parked
ready again (`gh pr ready <n>`, then drop its line) at the first of these:

- **`agent-authored` or `agent-pr`**: after the delta review approves. CI runs on its drafts.
- **Any other PR**: when the fixer has returned and its body is posted. CI skips its drafts, so
  the delta review has no required checks to read until then.
- **Any PR you hold after parking it**: at once, so the other writer's pushes are read again.

The fleet reads the new head once the PR is ready. A `review/fleet` failure there holds the PR for
the maintainer, whatever the delta review said: its report is advice, and the maintainer takes the
label off before any fix push.

A PR the sweep parked is ready again, or named as a draft in the report, before the sweep ends.

Before every write to a PR branch (parking it, spawning a fixer, pushing a conflict resolution,
merging), re-read the remote head and compare it with the head you recorded at the survey,
from an agent's return or from your own push. When dependabot alone moved it, record the new
head and go on. A failed read, or any other change, holds the PR: ask the maintainer.

Pass each agent the PR number, head sha, labels, and any other worktree holding the branch
(`git worktree list`) so it stays out of it. Relay review feedback by pointer: the agent
re-reads the review surface itself.

## 3. Act on a verdict

Run `.claude/skills/post-comment/scripts/check.sh` on the verdict file, post it with `agh`,
then set the status (`.claude/skills/pr-sweep/scripts/post-status.sh <n> success|failure
'<what is wrong, ≤140 chars>' <comment url>`).

- **Approve**: apply any `## Summary` corrections the reviewer gave before merging, because
  the Summary becomes the squash commit body on `main`. Then merge.
- **Blockers only in the body, sha unchanged**: fix the body yourself (`gh pr edit
  --body-file`, after `post-pr-body` check), post a short follow-up comment saying so, and
  set `success` on the same sha. No new code round.
- **No Summary and no Verification** (a dependabot or human body): write the body in the
  `post-pr-body` layout yourself (the Merge risk notice, Summary, Proof, Screenshots, Blast
  radius and Changes) and append the block
  `.claude/skills/post-pr-body/scripts/verification-from-ci.sh <n>` prints from the
  required checks at head. No local preflight: CI already ran that loop at this sha.
- **Code blockers**: post `failure` and move the PR to **fix**.

An agent that surfaces a product question does not block the merge. Put the question to the
maintainer in plain words and keep going.

## 4. Merge

Before merging a PR the fleet reads, wait for `review/fleet` at its head, because merge-gate is
red until then. Run this as a background command and refill agent slots while it runs:

```shell
timeout 5400 bash -c 'until s=$(gh api "repos/thebristolsound/birdbrain/commits/$1/status?per_page=100" --jq "[.statuses[]|select(.context==\"review/fleet\")][0].state") && [[ $s =~ ^(success|failure|error)$ ]]; do sleep 60; done; echo "$s"' -- <head sha>
```

`success` goes on; `failure` or `error` holds the PR for the maintainer, as "Parking" states. Exit
124 means the fleet never reported, so put the status description (the daily cap can hold a head)
to the maintainer.

Every PR also needs the second-family review (ADR-0067). `merge-gate` stays pending, never red,
while Codex has not read the head or has a P0 or P1 thread open, so read its reason before you
watch anything: `node .github/scripts/merge/gate.mjs thebristolsound/birdbrain <n>`. Clear a reason that names the
review or a thread by "The second-family review" in `docs/agents/background-jobs.md`.

Then start `timeout 5400 gh pr checks <n> --required --watch --interval 60` as a background command
the same way. When it exits green, or 124 with merge-gate alone pending (`--wait` below has it judged again), confirm
`mergeable` settled to `MERGEABLE` (it reads `UNKNOWN` for a few seconds after any merge; poll)
and a `success` pre-pass on head.

A PR that changes a release-credential file and was not opened under the maintainer's account
also needs the sign-off merge-gate reads (ADR-0048; the evidence label needs none since
ADR-0064): apply the label at the reviewed head with `BIRDBRAIN_MAINTAINER_LABEL_OK=1 gh pr edit <n> --add-label approved`. An
approving review is refused on the maintainer's own PRs, and the prefix is the label hook's
path for a session the maintainer invoked.

Then `merge.sh <n> --admin --wait`. The sweep carries the maintainer's authority, so the
bypass needs no further ask (the plain call is refused by the base branch policy; see the
`merge-pr` skill), and `--wait` carries the merge-gate re-run that the label or a body edit
left stale through to the merge in one call.

After every merge, re-read `mergeable` on the rest. A PR that turned `CONFLICTING`:

- **Small conflict** (one or two hunks, no evidence-path or migration file): resolve it
  yourself in a scratch worktree made by the `teardown` skill's creation rule. Merge
  `origin/main` (never rebase), run lint, typecheck and the touched tests, and commit with the
  `post-commit-message` check. Push only as a fast-forward of the head you started from, then
  `teardown.sh close <path>`. Comment the resolution and carry the pre-pass `success` forward
  to the new sha for a merge-only delta.
- **Anything larger**: **fix** lane, then a delta review of the resolution.

When a merge brings a toolchain change (compiler, linter, lockfile) onto `main`, message every
in-flight implementer to merge the latest `main` before its final preflight.

If a PR's `Closes` line would close an issue with an item the PR left for the maintainer,
reopen that issue after the merge with a comment naming the remaining item.

## 5. File what the queue found

A user-visible or evidence-affecting defect that an agent found and correctly left out of its
PR gets filed (CLAUDE.md: at most two per PR). Search open issues first. A finding that
extends an existing issue is a comment on it. File as `agh`, label `needs-triage`, in the
`post-comment` defect shape (its `Where:` line must name a `file:line`), and name the issue
number you got back.

## 6. Done

The sweep is done when both hold:

- `gh pr list --state open` is empty, or every PR left is named in the report with the
  blocker that keeps it off `main`.
- `main`'s CI run at the final merge commit is green (`gh run watch`), watched once, there;
  the runs at intermediate merges are not waited on. Runs cancelled by a newer push are not
  failures.

Report: what merged, blockers caught and fixed before merge, bodies corrected, issues filed,
and each open question for the maintainer restated in full.

## Gotchas

- CI does not run at all on a conflicting PR.
- The top layer of a comment or body is plain language: the checks reject "pre-pass",
  "linter", ADR numbers and inline code there. Write "review", "style check", and the
  decision in words.
- A session restart kills background agents. Check each PR's remote head, then resume each
  agent by id with `SendMessage` rather than respawning it.
- `git branch -D` is blocked by a hook; delete temp branches with `-d` after their commits
  are on the remote.
- Diagnostics that appear from `/tmp` worktrees without `node_modules` are noise.
- The `post-pr-body` Summary cap is five sentences: drop process sentences ("opened directly
  by the agent") first.
