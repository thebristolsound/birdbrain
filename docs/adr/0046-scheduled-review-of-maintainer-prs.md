# Scheduled review of the maintainer's PRs

**Status:** Accepted

**Date:** 2026-10-09

A new scheduled job, under its own spend cap, authorized by the maintainer on 2026-10-09 as
[ADR-0029](0029-measure-before-expanding-agent-automation.md) requires. It does not change
dispatch, its slots or its cap ([ADR-0045](0045-dispatch-runs-two-slots-every-hour.md)), or the
merge flow of [ADR-0041](0041-merges-are-requested-by-label.md).

**Amended 2026-10-12:** the maintainer asked for a review he can request by label. Applying
`review:requested` to a PR starts a fire at once and puts that PR first in the queue, past the
one-hour wait and the other-reviewer rule. The spend cap is unchanged. Decision 6 has the
detail; [the plan](https://github.com/thebristolsound/birdbrain/blob/3732deda582651e2e6f6a7b4ddeb757d9ce83d86/docs/plans/2026-10-12-review-on-request-label.md) has the implementation.

**Amended 2026-11-10:** [ADR-0057](0057-a-two-family-review-fleet-reads-every-pr-and-gates-the-merge.md)
replaces the hourly schedule with the review fleet, which reads every PR on each push. The
`review:requested` label path of decision 6 stays; nothing else here runs on its own.

**Amended 2026-12-10:** the review gains a light depth. In a T3 Code session on 2026-12-10 the
maintainer asked for a lighter review in CI than the fleet of ADR-0057, which he had switched
off for its cost, and authorized this one as ADR-0029 requires.

- **The pass.** One read-only Claude session reads the PR's diff, its title, description and
  commit messages, and the Code Review Rules of `CLAUDE.md` from `main`. It runs
  `claude-opus-5-5` at `medium` effort (first `low`; see the measurement below) with the
  `Read`, `Grep` and `Glob` tools, and stops at 40 turns, 15 minutes or a diff over 256 KiB.
  It runs no tests. Its job holds the Claude token and no machine token.
- **The verdict.** Advisory, as in decision 1. A script renders the pass's structured output
  into the same comment shape, with a `Depth: light` line inside the report, and a second job
  posts it and sets the labels of decision 3. A missing input, an oversized diff, a pass that
  hits its turn limit and output that fails validation each label the PR `review:failed`.
- **The cap.** 8 light reviews in 24 hours and 1 per PR in 6 hours, counted apart from the 4
  full reviews of decision 5. Both limits are provisional maintainer-selected allocations in
  the sense of ADR-0029.
- **Requests stay full.** A `review:requested` PR always gets the full review of decision 1,
  and a light verdict at its head does not answer the request: posting one leaves the label on.
- **No retry.** A light run does not pick a PR labelled `review:failed`; the maintainer removes
  the label to try again. Decision 4 keeps its one retry for the full review, and a full run
  counts a failed light review as that PR's first failure. A re-run of a light job is refused,
  because it would skip the pre-gate and its cap.
- **The other-reviewer rule counts only the head.** Decision 2 left out a PR that anyone else
  had reviewed since the pipeline's last verdict. It now leaves out a PR only when that review
  is of the head commit, at both depths. Codex reviews most PRs within minutes of opening, so
  the old rule held a PR back for every later push.
- **Drafts are read**, as they always were: the pre-gate has no draft rule, and the
  maintainer's PRs stay drafts until the merge script marks them ready.
- **No schedule yet.** Only a manual run with `depth: light` starts a light review. The hourly
  schedule returns after supervised runs record what one pass uses, with its own dated
  amendment here.

**Amended 2026-12-10, after the supervised runs:** the light pass runs at `medium` effort. The
maintainer had three light runs started that day, on PRs #2466, #2465 and #2467. Each ended in
about 15 seconds of model time and 6 to 8 turns with no finding.

The session then ran the pass on its own machine, 12 times, against two commits where a full
review had found defects. Eight runs read the first commit of #2476, where posting a light
verdict removed a `review:requested` label. They reported that defect in none of 1 run at
`low`, 3 of 4 at `medium` and 3 of 3 at `high`. Four runs read PR #2351 at the commit of its
first verdict, one at `low`, two at `medium` and one at `high`. All four reported a launch
that leaves the browser running after a malformed reply, and none reported that an impostor on
the port passes the process check. Model time was about 20 to 35 seconds at `low`, 55 to 100
at `medium` and 90 to 180 at `high`. The maintainer chose `medium` in the same session, after
the first run at each effort.

The prompt changed after the first six of those runs, in three ways. It asks for line numbers
of the source file, because the pass had reported positions in the diff file. It rates as
blocking a break of behaviour the description promises, and a defect the maintainer would
meet as well as one a user would, because the pass had rated the removed request
non-blocking. Of the six runs with the new prompt, five read the #2476 commit: three at
`medium`, of which two reported the defect, and two at `high`, which both did. Those four
reports rated it blocking twice, once at each effort. These are a few samples of two changes,
so they show a direction and not a rate.

A label event that the review job ignores now runs in a concurrency group of its own. In the
shared group, a label the post step set started a skipped run that cancelled a review waiting
its turn. That happened to a fourth manual run, the first start of the review of #2467, which
was started again.

**Amended 2026-12-10, the schedule:** the hourly schedule returns, at light depth. The
maintainer approved it with the light depth, on the condition of the supervised runs above, and
asked for it in the same T3 Code session once those runs and the check below had passed.

**Amended 2026-12-28:** a full review asks for changes on a `gate` finding as well as a `blocking`
one, because the reviewer now files every failed mechanical control as `gate`. The state label table
says so. The light review has only the `blocking` tier and is unchanged.

- **The fire.** `pr-review.yml` fires at minute 13 of every hour, as decision 1 first had it.
  A scheduled fire reviews at light depth. It still takes a `review:requested` PR first, at
  full depth. Decision 6 says no later fire takes a request the cap held or the queue
  dropped; with the schedule on, the next fire does. A manual run that a scheduled fire
  drops from the queue's one waiting place is not replayed, and is started again by hand.
- **The switch.** A scheduled run does nothing unless the repository variable
  `PR_REVIEW_SCHEDULE_ENABLED` is exactly `true`. Unset, or set to anything else, the review
  job is skipped, and the light jobs with it, so no job starts and no credential is read.
  Such a run also takes a concurrency group of its own, as an ignored label event does, so it
  cannot cancel a request or a manual run that is waiting. Merging the schedule does not turn
  it on: the maintainer sets the variable.
- **The caps are unchanged.** 8 light and 4 full reviews in 24 hours, and 1 of each per PR in
  6 hours. Only the first attempt of a scheduled run is admitted, as the spend guard of #1310
  requires, or an attempt the maintainer starts.
- **The queue was checked first.** After the concurrency change above merged, two report-only
  runs were queued and a label the review ignores was added to #2466 while the first ran. The
  label's run was skipped in a group of its own, and the waiting run started after the first
  and succeeded (runs 48717394561, 48717398551 and 48717408510). That check covered a label
  event. No scheduled run with the switch off existed to check before this change merged.

## Context

The `pr-sweep` skill reviews, fixes and merges the open PRs, and it does so on the strength of
the maintainer's presence. The maintainer asked for a scheduled version that runs on the
GitHub Actions runner. An unattended run cannot carry that presence, so it cannot merge, and it
cannot push to his branches without colliding with his interactive sessions.

His PRs get no review from the pipeline: since #1759 the merge rule requires the reviewer only on
machine-account PRs. The 61 PRs he opened that merged on 2026-10-01 or later, read on
2026-10-09:

| Measure | Value |
|---|---|
| Reviewed by the Codex review bot | 40 |
| Reviewed by nobody but him | 20, about 2.4 a day |
| Of those 20, at most 50 changed lines | 13 |
| Median time to merge, unreviewed PRs | 1.8 hours |
| Median time from opening to Codex's first review | 28 minutes |

## Decision

1. **Review only.** `.github/workflows/pr-review.yml` fires hourly at minute 13. Each fire
   reviews at most one PR with `birdbrain-reviewer`, through the `pr-review` skill, and the
   machine account posts the verdict as one comment in the pre-pass verdict shape. The job never
   pushes, merges, marks a PR ready, or writes `agent/pre-pass` or any status the merge gate
   reads. The Claude session runs with the job's read-only token.
2. **Which PRs.** A PR the maintainer opened from this repository, open for at least an hour,
   outside the dispatch slots (no `agent-pr`), and reviewed by nobody but him and the pipeline
   since the pipeline's last verdict on it. The hour gives the review bots the first look. PRs
   by anyone else are out, under the maintainer's 2026-09-28 money rule on #1310. A diff
   confined to `.claude/`, `docs/` and root Markdown gets no review, as in dispatch.
3. **State labels.** A PR carries at most one:

   | Label | Set by | Meaning |
   |---|---|---|
   | `review:passed` | the job | No `blocking` or `gate` finding at the reviewed commit. |
   | `review:changes` | the job | At least one `blocking` or `gate` finding. |
   | `review:stale` | the job, without starting Claude | A push landed after the verdict. |
   | `review:failed` | the job | The run ended without a usable verdict. |
   | `review:skipped` | the maintainer, or the job | Opted out, or a process-doc diff. |

   No label means the PR is waiting. The verdict comment's `Reviewed commit:` line is what the
   pre-gate compares with the head to find a stale verdict.
4. **Order.** Requested reviews (decision 6), then first reviews, oldest first, then one retry
   of a failed review, then stale PRs. A stale PR is reviewed again without the maintainer
   asking. A second failure waits until he removes `review:failed` or requests a review.
5. **Spend cap.** 4 reviews in 24 hours and 1 per PR in 6 hours, counted from this workflow's
   runs by the counter dispatch uses (`.github/scripts/dispatch/cap.sh`). Dispatch's cap of 6
   counts only its own runs, so each job's spend is bounded separately.
6. **Review on request.** The maintainer applies `review:requested` to a PR to ask for a review
   now. The label is a request, not a state label, so it sits beside the state label. The
   workflow also runs on `pull_request_target` when the maintainer applies that label, with
   that PR as the target. The pre-gate honours the label only when the maintainer applied it
   last. A requested PR must still be one he opened from this repository, outside the dispatch
   slots. It skips the one-hour wait, the other-reviewer rule, the two-failure stop and the
   process-doc skip, and a maintainer-applied `review:skipped` comes off. The post step removes the label on every
   outcome. A PR already reviewed at its head loses the label without a new review. When the
   spend cap holds a request, the label stays. Since ADR-0057 removed the schedule, no later
   fire takes it: the maintainer removes and re-applies the label, or starts a manual run, once
   the cap has room.

## Consequences

- Paid runs can rise by 4 a day, to 10 with dispatch's 6.
- About 2.4 PRs a day qualify at the October rate, so the cap is not the limit on a normal day.
  A PR that merges within its first hour gets no review; a quarter of his PRs merged within 36 minutes.
- The verdict is advisory. The merge still waits on his `merge` label, and on his approval when
  the PR is `evidence-affecting`.
- A run cannot count runs that someone deleted. The ceiling is then the schedule: 24 a day.
- A requested review counts against the same cap, so requests can use all 4 daily reviews
  and starve the scheduled round. Label events add fires, so the ceiling on deleted runs is
  24 a day plus one per label the maintainer applies.

## Alternatives rejected

- **A review step inside dispatch.** Dispatch takes one paid action per cycle (ADR-0045), so
  reviews would compete with agent work, and the cap the maintainer set is separate.
- **Reviewing every PR he opens.** About 7.5 a day, most of which Codex already reviews.
- **Review on the PR-opened event.** The maintainer asked for a scheduled round, and a fixed
  schedule bounds the spend without depending on how many PRs open. The 2026-10-12 label
  trigger does not reopen this: only a label the maintainer applies starts a fire.
- **A review request through an `@claude` comment** (2026-10-12). `.github/workflows/claude.yml`
  already answers one, but it runs a general session at low effort, not `birdbrain-reviewer`,
  and it sets no state label and counts against no cap.
