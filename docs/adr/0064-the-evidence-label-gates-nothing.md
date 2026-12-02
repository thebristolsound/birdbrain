# The evidence label gates nothing

**Status:** Accepted

**Date:** 2026-12-02

Decided by the maintainer in a chat session on 2026-12-02, which approved the plan this record
describes. Amends [ADR-0005](0005-unattended-agents-on-the-evidence-path.md),
[ADR-0014](0014-tier-the-evidence-backstop-and-widen-the-dispatch-slot.md),
[ADR-0025](0025-the-evidence-label-serves-two-purposes.md),
[ADR-0041](0041-merges-are-requested-by-label.md) and
[ADR-0053](0053-stale-agent-issues-spare-high-impact-work-and-warn-first.md). Where those records
give the `evidence-affecting` label a gate, this record replaces that part. The obligations
[ADR-0004](0004-adopt-osint-assurance-baseline.md) sets for an Evidence-Affecting Change stay, as a
review rule.

## Context

ADR-0025 gave the label two purposes: merge routing, so a human merges a change that could alter
an evidentiary result, and claim discipline, so the author states what the change does to what
verification proves. The label carried six mechanisms by 2026-12-02:

- `merge-gate` required the maintainer's sign-off at head on a pull request with the label, or one
  that closes an issue with it.
- `merge.sh` refused to merge such a pull request as the machine account, and the dispatch
  pre-gate started no merge cycle for one.
- `merge-on-label.yml` cancelled the merge request of every open pull request closing an issue
  that gained the label.
- `pr-next` labelled such a pull request `next: approve`.
- The stale-issue job never warned or closed a machine-filed issue with the label.
- The pull request body carried an `Evidence-affecting` section with a four-field Evidence impact
  block when the answer was Yes.

The maintainer judged that these guardrails did not return their cost, and wants agents to work
anywhere in the codebase, with gates that agents can pass replacing the human sign-off. On
2026-12-02, 2 of the 8 open pull requests carried the label.

## Decision

1. **The label gates nothing.** `merge-gate`, `merge.sh`, the dispatch pre-gate,
   `merge-on-label.yml`, `pr-next` and the stale-issue job no longer read it. An agent pull request
   that changes the evidence path merges on the same terms as any other: green required checks, a
   success `agent/pre-pass` at head, and `review/fleet` where
   [ADR-0057](0057-a-two-family-review-fleet-reads-every-pr-and-gates-the-merge.md) requires it.
   The dispatcher may merge it.
2. **Nobody applies the label.** The implementer stops copying it to a pull request, and the
   triage bar in `docs/agents/triage-labels.md` no longer asks for the call. Deleting the label
   from the repository is a separate step for the maintainer.
3. **The evidence path stays a review rule.** A pull request that changes a `blocking` file in the
   include list of `docs/specs/2026-07-31-evidence-affecting-paths-assessment.md` owes a
   known-answer test that covers the changed behaviour, or a written justification in its
   description for why none applies, and must keep packages that earlier versions exported
   verifying. The reviewer pre-pass and the review fleet check this from the path list, and a
   missing test or justification is a blocking finding. No label, no sign-off and no Evidence
   impact block is involved. The `Evidence-affecting` body section leaves the template; the body
   linter still accepts it, so descriptions written before this record pass.
4. **A human sign-off remains in two places.** A change that reaches the release credentials
   still needs the maintainer's sign-off at head
   ([ADR-0048](0048-changes-that-reach-release-credentials-need-sign-off.md)), and only the
   maintainer's `break-glass` label overrides a failed review fleet. The maintainer's `merge` label
   still requests every merge the dispatcher does not make (ADR-0041). Which of these an agent may
   take over is a later decision.

## Consequences

- An agent change to hashing, signing, timestamps, manifests, export or verification can merge
  with no human reading it. The reviewer pre-pass is the check that reads it; on 2026-12-02 the
  review fleet was switched off and is to become opt-in by label (ADR-0057).
- The two open pull requests that carried the label lose their sign-off requirement at their next
  `merge-gate` run.
- Five open machine-filed issues kept from going stale only by the label (#1278, #2005, #2060,
  #2253, #2254) can now be warned and closed. Each carries `ready-for-agent`; queueing one exempts
  it again.
- The label stays on closed issues and merged pull requests. The Jev lens score still reads it
  there as a historical measurement.
- ADRs 0005, 0014, 0025, 0041, and 0053 keep their text. Read this record over the parts that give
  the label a gate.

## Alternatives rejected

- **Remove the review rule too.** Dropping the known-answer test and backward-verification check
  would withdraw ADR-0004's per-change obligations. On #1170 the reviewer pre-pass found two
  chain-forgery paths behind green CI, which is the check the rule keeps.
- **Keep the label as an advisory marker.** A label nothing reads goes stale, and agents would
  keep spending a step on applying it.
