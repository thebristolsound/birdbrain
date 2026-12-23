# Merges are requested by label

**Status:** Proposed

**Date:** 2026-10-06

Decided by the maintainer on 2026-10-06 in a triage session. Amends
[ADR-0005](0005-unattended-agents-on-the-evidence-path.md) and
[ADR-0014](0014-tier-the-evidence-backstop-and-widen-the-dispatch-slot.md) on what "never
auto-merge" means for an Evidence-Affecting Change, and amends the `main` ruleset that
[ADR-0008](0008-public-release-decisions.md) selected under Decision 4. The squash message rule of
[ADR-0022](0022-one-shape-per-posting-surface.md) and the machine account of
[ADR-0027](0027-agent-prs-are-opened-by-a-machine-account.md) are unchanged. Nothing is built; the
plan is [`docs/plans/2026-10-06-label-to-merge.md`](https://github.com/thebristolsound/birdbrain/blob/3732deda582651e2e6f6a7b4ddeb757d9ce83d86/docs/plans/2026-10-06-label-to-merge.md).

**Amended 2026-11-10:** [ADR-0057](0057-a-two-family-review-fleet-reads-every-pr-and-gates-the-merge.md)
adds a requirement to the `merge-gate` rule of decision 1. On a pull request the review fleet
covers, the `review/fleet` status must be success at head, or the maintainer's `break-glass`
label must stand. The push in decision 2 removes `break-glass` with `approved` and `merge`.

**Amended 2026-11-27:** [ADR-0022](0022-one-shape-per-posting-surface.md) records description-edit
withdrawal. Editing an open pull request's description removes its merge request and disables
auto-merge. The sign-off and review override stay bound to the unchanged commit.

**Amended 2026-11-30:** `merge-gate-status.yml` posts `merge-gate` as a commit status from the
workflow token, defined on the default branch. GitHub notifies whoever starts a workflow run that
fails, and the job failed on every event of a pull request that was only waiting, so the verdict
is now `pending` with its reason until the pull request may merge. Four rules hold:

- The gate posts `pending` before it reads anything, so a run that cannot read the pull request
  leaves no earlier `success` standing. A run that fails before that post, or still waits in the
  queue, does.
- A status belongs to a commit, so it is `success` only when every open pull request with that
  head that counts may merge. Closing one, or pushing it off the commit, judges the commit again
  for the others. Anyone can open a fork pull request on a commit, so a fork does not count beside
  a pull request into `main` from this repository, which lands the same change. The fork then shows
  that verdict, and only the maintainer can request its merge. A fork can still hold another fork.
- A `merge-gate` status counts only from `github-actions[bot]`. The ruleset takes the check from
  that app, and `merge.sh` and `pregate.sh` make the same test, because `--admin` skips the ruleset.
- A `review/fleet` or `agent/pre-pass` status starts the gate. The stamps of decision 1 start it
  from `merge-on-label.yml`, because a status that the workflow token posts starts no workflow.

The `merge-gate` job stays beside the status until a later change removes it. While both report,
GitHub needs both to pass. The consequences below about a job conclusion, a job definition taken
from the pull request's branch, and stale red runs describe that job, not the status. A branch
workflow with `statuses: write` can forge the status, as one with `checks: write` can forge the
job's check.

**Amended 2026-12-02:** the maintainer removed the `merge-gate` job, because it failed on every
pull request that was only waiting and filled the pull request list with red checks. The status is
now the only `merge-gate` report. A branch cut before the removal still holds `merge-gate.yml` and
runs the job until it merges `main` in, so the scripts that re-run a red `merge-gate` run stay
until no such branch is open.

**Amended 2026-12-22:** [ADR-0067](0067-nothing-merges-without-a-second-family-review.md) adds a
requirement to the `merge-gate` rule of decision 1. A model from another provider than the
author's must have finished a review of the head commit, and no P0 or P1 finding from Codex may be
open. A `review/second-family` status and a Codex summary comment also start the gate.

## Context

The `main` ruleset requires one approving review from a code owner, and `CODEOWNERS` names only
the maintainer. Most pull requests are opened under the maintainer's account, by the maintainer
or by an interactive agent session, and GitHub does not let an author approve their own pull
request. The rule therefore cannot be met for most pull requests. Of the 20 most recent merges
on 2026-10-06, 18 landed with no approving review, through the ruleset bypass.

Two paths exist today, and the maintainer finds neither workable: run
`.claude/skills/merge-pr/scripts/merge.sh`, which composes the squash message and merges with
`--admin`, or click the bypass on the pull request page, which merges with an empty commit body
because `squash_merge_commit_message` is `BLANK`.

The review rule does real work in one case: a pull request the machine account opened, where
the maintainer's approval is a real second identity. The sign-off that matters for an
Evidence-Affecting Change is the maintainer's, whoever opened the pull request.

## Decision

1. **A workflow replaces the review rule.** The ruleset stops requiring an approving review and
   instead requires a check named `merge-gate`, the conclusion of a workflow job. The job is
   green when:
   - the machine account did not open it with an agent label, or its `agent/pre-pass` status
     at head is success. A pull request opened under the maintainer's account comes from a
     session the maintainer watched, so it needs no pre-pass (ruled 2026-10-07); and
   - it is not an Evidence-Affecting Change, or the maintainer has signed off at head, either
     by an approving review on the head commit or, on a pull request the maintainer opened, by
     the `approved` label. Applying the label makes a workflow post a `merge/approved` status on
     the commit that was the head at that moment, and the gate counts the label only with that
     status on the current head, so the sign-off names one commit however the head later moves.
2. **A push withdraws the sign-off.** On every push the workflow removes `approved` and `merge`
   and turns off auto-merge. Removing `merge` also turns auto-merge off.
   Editing an open pull request's description removes only `merge` and turns auto-merge off;
   the sign-off and review override remain tied to the commit.
3. **The maintainer requests a merge with the `merge` label.** A second workflow checks that a
   code owner applied it, composes the squash subject and body exactly as `merge-pr` does, and
   enables GitHub auto-merge as the machine account against the head commit. GitHub merges when
   every required check is green.
4. **For an Evidence-Affecting Change, the maintainer's labels are the human merge.** ADR-0005's
   "never auto-merge" means no merge without a human decision at the head commit. The `approved`
   and `merge` labels are that decision; the machine account only performs it. The machine
   account still never decides to merge one: the dispatcher does not apply either label.
5. **The bypass is for emergencies.** `merge.sh` stays as the manual fallback and no longer
   reaches for `--admin` on its own.
6. **The ruleset does not require signed commits.** Commits from the machine account and from
   implementer worktrees are unsigned. With the rule in place, GitHub refused to merge their
   pull requests with every required check green and auto-merge armed, so each one needed the
   bypass. The maintainer removed the rule on 2026-10-07.

## Consequences

- Merging is one label on the pull request page, for the maintainer's pull requests, the
  machine account's, and Dependabot's.
- No rule checks who made a branch commit. Its author is whatever the committing tool recorded,
  and the `merge` label, not a signature, is the maintainer's mark on what lands.
- The merge runs as the machine account, so the `push` workflows on `main` (CI, docs, security)
  run as they do today. A merge made with the workflow's own `GITHUB_TOKEN` would not trigger
  them.
- `merge-gate` is a job conclusion, not a posted status, so it reports on Dependabot pull
  requests, where a status write fails on the read-only token. That is the blocker that has kept
  `agent/pre-pass` from being a required check.
- The merge workflow runs on `pull_request_target` with the machine account's token. It must
  never check out or run the pull request's code.
- `merge-gate` runs on `pull_request`, so its job definition comes from the pull request's
  branch and a same-repository branch could replace it; only the rule script is read from the
  default branch. The trusted controls are the `merge-on-label.yml` jobs, which run from the
  default branch: auto-merge is armed only on the maintainer's `merge` label, and disarmed on a
  push, on a description edit of an open pull request, on the label's removal, and when a
  closed issue becomes evidence-affecting. A manual
  merge by an account with write access remains possible once the checks are green, as it was
  for any account allowed the bypass before.
- A pre-pass verdict is a commit status, which starts no workflow on the pull request, so
  `merge-gate` can be stale after one. The `merge` label and every push run it again. Each
  event leaves its own result on the head, and an older red one keeps blocking the merge after
  later runs pass, so the `merge` label's request job and `merge.sh` both re-run every red
  `merge-gate` run on the head.

## Alternatives rejected

- **Drop the review rule and use GitHub's merge button.** Loses the composed message (ADR-0022)
  and leaves Evidence-Affecting Changes with no enforced sign-off.
- **Move every agent pull request to the machine account.** The maintainer's own pull requests
  would still need the bypass, and the composed message would still need a script.
- **Set the squash message to the pull request body.** The body carries the verification block
  and collapsed detail, which ADR-0022 deliberately kept off `main`.
