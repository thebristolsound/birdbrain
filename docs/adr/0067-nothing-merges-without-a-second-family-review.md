# Nothing merges without a second-family review

**Status:** Accepted

**Date:** 2026-12-22

The maintainer asked for this rule on 2026-12-22 in a T3 Code session, and in the same session
chose that P0 and P1 findings block. Amends
[ADR-0041](0041-merges-are-requested-by-label.md) (the `merge-gate` rule of decision 1) and
[ADR-0057](0057-a-two-family-review-fleet-reads-every-pr-and-gates-the-merge.md) (its 2026-12-06
amendment, under which one reviewer read each pull request and nothing gated on a second one).

## Context

Since the review fleet went off on 2026-12-02, the review each agent pull request gets comes from
Claude, which also writes most of the code. Codex reviews pull requests through its own GitHub
app, but `merge-gate` did not read the result, and a draft gets no Codex review.

The last 200 merged pull requests, measured on 2026-12-22:

- Codex had read the merged commit on 187. On 9 it had read only an older commit, on 2 its review
  failed at a usage limit, and on 2 there was no review.
- On 11 pull requests Codex posted findings after the merge, one of them a P1 (#2367). Pull request
  #2561 merged 4 seconds after it was marked ready.
- Codex marked 76 threads P1. Of those, 59 were never resolved.

## Decision

1. **`merge-gate` requires a second-family review of the head commit.** A model from another
   provider than the one that wrote the change must have finished a review of that exact commit.
   A review that is missing, running, failed or of an older commit blocks. The rule covers every
   pull request, whoever opened it, Dependabot included.
2. **Codex is the review that runs by itself.** It starts when a pull request opens ready or is
   marked ready. An agent session marks its pull request ready when its own review step starts.
   Dispatch is the exception: it still marks one ready when the pre-pass approves
   ([ADR-0025](0025-the-evidence-label-serves-two-purposes.md)). When Codex skips a commit
   of a pull request that Dispatch owns, the hourly pre-gate asks once more, without a model run.
3. **A local review counts too.** A session that ran a review with another provider's model
   posts the `review/second-family` commit status. Only a status from the maintainer or the
   machine account counts. A blocker it reports holds the merge until a newer clean report.
4. **A model does not review its own provider's work.** The author's provider is read from the
   attribution line of the description. When OpenAI wrote the change, a Codex review does not
   count and another provider must review it. A model the gate does not know blocks, and so does an
   agent-labelled pull request that names none.
5. **An open P0 or P1 finding from Codex blocks.** The session fixes the finding or answers it on
   the thread, then resolves the thread. A finding whose severity cannot be read blocks as well.
   P2 and lower do not block.
6. **`break-glass` stands in for the review.** The maintainer's label already replaces the fleet's
   review, and now replaces this one, open findings included.
7. **Missing input fails.** The gate cannot pass when it cannot read the comments or the threads.

The procedure is in [Background jobs](../agents/background-jobs.md#the-second-family-review).

8. **A review counts only for the base branch it read.** A review that ended before the pull
   request moved to another base branch covers only the stacked part, so it no longer counts.

## Consequences

- A Codex outage or usage limit stops merges until a local review runs or the maintainer applies
  `break-glass`. Codex reviews draw on the maintainer's Codex plan, as they did before.
- The gate trusts two statements it cannot check: the attribution line, and the session that posts
  a local review. It also cannot tell whether a resolved thread was answered. Anyone who can
  resolve a thread can clear a finding.
- A review that starts before a base branch change and ends after it still counts. Codex takes a few
  minutes, so the gap is short.
- GitHub starts no workflow when a thread is resolved. The merge paths ask for a fresh verdict when
  the gate is not green, and a session can ask for one by hand.
- The gate reads Codex's hidden state comment and its severity badges. If Codex changes either
  format, merges stop. They do not pass unread.
- A `merge-gate` success posted before this rule landed stands until its commit is judged again.
- A repository administrator can still bypass required checks on GitHub.

## Review

Review this after eight weeks. Count the P0 and P1 findings that led to a fix, the merges held only
by a missing review, and the uses of `break-glass`. Lower the bar if most holds came from a review
that did not arrive.
