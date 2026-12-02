# Improve the agent development pipeline

**Status:** active. Prepared for plan approval; implementation has not started.

## Scope and authorization

The maintainer asked to implement all seven proposals in the interactive session on
2026-12-01: pipeline measurements, fleet repairs, queue proposals, review scoring,
implementer replays, screenshot automation, and triage briefs.

The complete plan changes more than ten files and adds scheduled model use. Under
[ADR-0016](../adr/0016-convention-shaped-plans-proceed-without-approval.md), it needs approval
before implementation. Approval should include the proposed run limits below. The existing
authorization covers the seven outcomes; it does not select these new limits.

No new dependency, schema migration, or app behavior change is proposed. Keep process work out
of Dispatch under [ADR-0028](../adr/0028-dispatch-works-a-hand-picked-queue.md). The maintainer
still chooses the queue and merges pull requests.

## Sources checked

Read at `855bcf922` on 2026-12-01:

- `scripts/repo-health/lib/signals.mjs`, `remote.mjs`, and `report.mjs`: the report collects
  numeric signals, uses count or percent formatting, and distinguishes unavailable measurements
  from zero. A duration needs formatting support. The registry has no pipeline family.
- `.github/scripts/review-fleet/fleet.mjs`: version 2 source reviews already separate runtime
  limitations from incomplete source work. Failed verification remains attached to its finding
  set. The existing retry ceiling is three attempts.
- `.github/scripts/review-fleet/inputs.mjs`: explicit links recurse through source bodies;
  bare issue references in the description do not recurse. Limits remain 60 sources, 200
  retained comments, and one mebibyte of serialized sources.
- `.github/workflows/review-fleet.yml`: description edits are not pull request triggers.
- `.github/scripts/review-fleet/leg.sh`: the review input already includes the diff, source
  contracts, history, and stack context; the model has no shell.
- `.claude/skills/post-pr-body/SKILL.md`: screenshot pairs must reach the description as GitHub
  attachments. Its unchecked-work wording needs checking against the current review contract.
- `.claude/skills/run-birdbrain/SKILL.md`, `e2e/fixtures/electronApp.ts`, and
  `e2e/readme-screenshots.spec.ts`: existing tools can launch the app with disposable profiles
  and capture screens, but do not form an automatic base/head comparison pipeline.
- `.claude/skills/curate-friction/scripts/run-lock.mjs` and
  [ADR-0062](../adr/0062-a-weekly-task-drafts-the-friction-fixes.md): a local weekly task and a
  persistent unfinished-run lock provide a precedent. Count limits there are an explicit
  exception, not a spending guarantee for these new tasks.
- [Issue 2191](https://github.com/thebristolsound/birdbrain/issues/2191) and
  [issue 2192](https://github.com/thebristolsound/birdbrain/issues/2192), including their comments:
  both remain open. Their historical reports are reproduction leads, not proof that every cause
  still exists at this head.

The local `docs/agent-orchestration-cost-audit` branch contains an audit parser, tests, rates,
and findings. Reuse requires reading that implementation and checking its data provenance.
Do not merge the branch or publish its recorded results as part of this work.

## Delivery order

Complete one logical slice at a time. Before starting the next slice, commit the completed work
and update the handoff at the end of this plan. Each slice carries its own regression checks;
run the full verification block at the final committed head before reporting completion.

### 1. Measure pipeline outcomes

- [ ] Add a pipeline family to the existing report, preserving its no-model, advisory behavior.
- [ ] Read complete, paginated GitHub data through the existing injected command interface.
  Cache shared reads within a report run. Bound pagination and report an incomplete listing as
  not measured.
- [ ] Count merged agent pull requests over seven days using the repository's agent labels.
  Report the cohort and window with every aggregate.
- [ ] Measure fix rounds from explicit cycle records, with missing historical records reported
  as unknown. Do not count every push as a fix round.
- [ ] Count override-label applications and pre-pass overrides from authoritative events and
  records. A label currently absent does not prove that nobody used it.
- [ ] Measure median queue-to-merge hours for agent pull requests with a linked queued issue.
  Define the start as the latest queue entry before the implementation cycle begins. Report
  missing issue links or queue history and the number of eligible samples.
- [ ] Add hours formatting and round-trip coverage for report state. Preserve existing reports.
- [ ] Read explicit fleet dispositions from slice 3 for false-failure counts. Never interpret
  an override, resolved thread, or later green run as proof that a finding was false.
- [ ] Support an optional validated usage ledger for cost per merged task and human intervention.
  Missing usage or intervention data stays unknown. Do not estimate actual spend from patch size,
  session counts, or assumed token prices. Inspect the local audit parser before reusing code.
- [ ] Establish initial measurement budgets from a dry run. Document each threshold and its
  sample; throughput is descriptive, not a requirement to merge more work.

Expected areas: `scripts/repo-health/`, `tests/repoHealth/`, and the health report decision.
Acceptance: fixed fixtures produce exact counts and durations; pagination failures, empty
cohorts, malformed ledgers, and missing histories never produce a clean zero.

### 2. Repair the remaining fleet failures

- [ ] Reproduce each cause from issue 2191 against this head before changing code. Retain a
  regression for the already implemented separation of runtime limits and source completeness.
- [ ] Replace unbounded link traversal with an explicit source-selection contract. Read directly
  required contracts and explicitly required follow-ups; list contextual references that were
  not expanded. A missing required source must still fail. Keep the existing byte and source
  ceilings unless a measured fixture justifies changing them.
- [ ] Reproduce cancelled verification leaving a failed finding set. Add a bounded recovery
  path that persists the attempt before paid work and stops at the existing attempt ceiling.
  A sweep or comment must not replenish an exhausted allocation.
- [ ] Reproduce the reported line-count mismatch using the historical commits when available.
  Derive counts from the same scope and diff policy the model receives. If reproduction fails,
  record that result and retain a known-answer stack/diff fixture instead of claiming a fix.
- [ ] Handle a description-only correction without requiring an empty commit: bind review
  identity to head, effective base, and relevant contract content. Discard stale rulings for a
  changed contract. Every new paid review must consume the cap; do not create an unlimited
  body-edit retry path.
- [ ] Add the post-parent-merge description update to the authoring guidance. Preserve the rule
  that the description states what the current diff changes.
- [ ] Test authorized and unauthorized edit events, changed base branches, unchanged edits,
  stale results, concurrent events, and exhausted limits. Keep trusted workflow scripts on the
  default branch and pull request text out of shell interpolation.

Expected areas: `.github/scripts/review-fleet/`, its workflow, existing fleet tests, the body
skill, and an amendment to the fleet decision. Acceptance: the reproduced fixtures fail before
the repair and pass after it; incomplete source reviews and stale approvals still fail.

### 3. Score review findings from explicit outcomes

- [ ] Define a versioned disposition record keyed by repository, pull request, reviewed head,
  review generation, lens, and finding identity.
- [ ] Record fixed, dismissed, overridden, and undecided separately, including actor and source.
  Human dispositions and cross-model rulings are separate observations.
- [ ] Build an advisory per-lens report: findings, adjudicated share, confirmed and dismissed
  shares, repeated findings, and review latency. Show denominators and missing observations.
- [ ] Count a fleet false failure only when an explicit disposition identifies a tooling or
  review error. Report unknown outcomes separately. Do not claim recall without labelled
  missed defects in a replay corpus.
- [ ] Feed the machine-readable aggregates to slice 1. No automatic lens removal or gate changes.

Expected areas: a small reporting module, fixtures and tests, and operational guidance.
Acceptance: duplicate finding IDs across heads do not collide; conflicting or absent rulings
stay visible; a resolved thread alone never becomes a dismissal.

### 4. Propose the queue and draft triage briefs

- [ ] Share one weekly planning task between proposals 3 and 7, using the local-task precedent.
- [ ] Read live issue labels directly before recommending work. Exclude process work, claims
  already in flight, and unresolved dependencies. Cite the issue text and relevant code.
- [ ] Rank up to five queue candidates by readiness, size, evidence risk, and dependencies.
  Explain each recommendation and identify unknowns. Apply no labels and dispatch nothing.
- [ ] Draft at most three triage briefs with acceptance criteria, exclusions, affected areas,
  evidence-path classification, and open questions. Preserve the reporter's intent; missing
  product decisions become questions, not invented requirements.
- [ ] Save proposals as a local report and brief files in the task's output directory. Do not
  post comments, file issues, or publish a pull request from this task. Matt applies the queue
  label and decides which briefs become issue edits.
- [ ] Add a persistent lock and a ledger so an interrupted or exhausted run holds later runs
  until the maintainer inspects and releases it. Test duplicate starts and incomplete runs.

Expected areas: one task skill, its bounded input and run-control scripts, tests, and a decision
record. Acceptance: a dry run produces cited proposals without GitHub writes, and process or
blocked issues never appear as dispatchable recommendations.

### 5. Replay the implementer on closed tasks

- [ ] Select three small, merged agent issues with reproducible acceptance tests and no
  credentials, real investigation data, or required external services.
- [ ] Pin the starting commit, issue contract, oracle tests, toolchain, prompt, and model for
  each task. Keep merged solutions and oracle tests out of the implementer's input.
- [ ] Run each task in a disposable checkout and sandbox. Inspect the existing local-dispatch
  implementation before reusing it; do not depend on an unmerged change without recording it.
  Keep GitHub credentials outside the implementation process.
- [ ] Score acceptance tests, required checks, fix rounds, elapsed time, available usage, and
  interventions. Different correct patches are valid; exact diff equality is not the oracle.
- [ ] Validate each oracle against both the baseline and known-good result. A task that cannot
  reproduce those results is invalid, not an implementer failure or pass.
- [ ] Provide an on-demand entry point first, then a weekly task under the limits below. Pin
  baseline and candidate configurations so changes can be compared on the same corpus.
- [ ] Preserve the unfinished-run lock and exhausted-task ledger across scheduled invocations.
  Upload or publish nothing automatically, and never open solution pull requests.

Expected areas: a replay runner and manifest, fixtures and tests, task instructions, and its
decision record. Acceptance: a supervised replay reaches the oracle, a deliberately wrong
solution fails, and the next invocation cannot retry an exhausted task automatically.

### 6. Capture screenshot pairs automatically

- [ ] Add a reproducible scenario manifest for the changed screens, with invented seed data,
  route, viewport, theme, and named readiness conditions. Start with dashboard, a populated
  capture view, and settings; allow a pull request to select additional scenarios.
- [ ] Build the base and head separately and capture both with fresh disposable profiles and
  identical scenario inputs. Run serially because the capture server uses a fixed port.
- [ ] Produce PNG pairs and a manifest recording both commits and scenario settings. Missing
  images, failed navigation, mismatched settings, or unavailable builds fail the capture step.
- [ ] Integrate capture into the authoring handoff for visual changes. Run pull request code
  without publishing credentials; a separate trusted uploader validates the manifest and
  current head, uploads GitHub attachments, and updates the description's screenshot rows.
- [ ] Cover app, extension, and docs scenarios through explicit adapters. A renderer path match
  is a hint for selection, not proof of visual coverage. Report unsupported changed screens.
- [ ] Use artifacts for generated images, never tracked screenshots or an external image host.
  Reuse the attachment process in the existing body skill; verify the installed upload command
  before choosing its automation interface.

Expected areas: capture and upload scripts, scenario fixtures, authoring guidance, and tests.
Acceptance: run a real base/head capture with the same settings, prove that a stale pair is
rejected, and prove that capture code cannot read the uploader's credential.

### 7. Verify and activate

- [ ] Amend the relevant decisions to record the maintainer's approval and the exact limits.
- [ ] Run targeted tests after each slice, including shell behavior under `bash -c`.
- [ ] Run prose checks for changed docs and instruction checks for any changed skill.
- [ ] Commit, then run `pnpm preflight` on Node 24 at the final clean head. Capture actual exit
  codes and preserve `.preflight/verification.md`. Report any unavailable check by name.
- [ ] Run supervised dry runs for the report, planning task, replay runner, and screenshot
  capture. Test that interruption holds subsequent model runs. Do not spend a new allocation
  merely to retry an interrupted run.
- [ ] Activate only after the approved controls pass. Keep schedules separate from Dispatch;
  record task identifiers, next run times, pause instructions, and retained lock locations.
- [ ] Hand over commits and validation results. Publishing branches or pull requests remains
  a separate external action unless the maintainer authorizes it.

## Proposed limits for approval

Use local T3 Code tasks under the maintainer's existing session, following ADR-0062. These are
proposed work-count limits, not a verified monetary ceiling. Accepting them requires an explicit
exception to ADR-0029's spending-limit requirement, as ADR-0062 does for friction curation.

| Task | Frequency | Maximum work per run | On failure or exhaustion |
| --- | --- | --- | --- |
| Queue proposals and triage briefs | Weekly | Five queue candidates and three briefs; one session; no subagents; no fix round | Retain lock; wait for maintainer |
| Implementer replay | Weekly | Three pinned tasks; one attempt each; no fix round; no nested agents | Retain run lock and task attempts; wait for maintainer |
| Health and review scoring | Weekly health schedule | Read and aggregate existing records; no model calls | Publish unavailable measurements explicitly |
| Screenshot capture | Per visual authoring handoff | Selected scenarios once per base/head pair; no model calls | Stop handoff with the missing screen named |

Use the existing session model initially; record its exact identifier in each report. No model
comparison sweep, paid API credential, automatic retry, or automatic queue assignment is part
of this proposal. Verify any claimed CLI ceiling against the installed version before relying
on it. If count limits are not accepted, retain manual entry points and wait for a monetary
allocation before activating model schedules.

## Handoff

- Shipped: no implementation. This plan preserves the seven authorized outcomes and current
  source inspection.
- In flight: approval of the complete plan and proposed count limits.
- Next command after approval: `mise exec -- pnpm test tests/repoHealth` to establish the first
  slice's baseline, then inspect the existing injected GitHub reader and test helpers.
- Open question: approve this plan, including five queue proposals and three triage briefs per
  week, and three replay attempts per week, with unfinished runs holding subsequent runs?
