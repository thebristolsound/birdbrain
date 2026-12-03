# Improve the agent development pipeline

**Status:** active. The maintainer approved the scope and count limits on 2026-12-01. Three
council rounds are complete; all members support implementation subject to the runtime
prerequisites below. Health and review readers, interrupted-verification recovery, capture
adapters, bounded planning inputs, and replay verification are implemented locally. Model
planning, model replay, same-head finder recovery, and their activation prerequisites remain open.

## Scope and authorization

The seven authorized outcomes are pipeline measurements, fleet repairs, queue proposals,
review scoring, implementer replays, screenshot automation, and triage briefs. The maintainer
approved the complete plan and its count limits, satisfying the size gate in
[ADR-0016](../adr/0016-convention-shaped-plans-proceed-without-approval.md). The requested council
judgment is complete. These revisions change mechanisms without adding outcomes.

No new dependency, schema migration, or app behavior change is proposed. Keep process work out
of Dispatch under [ADR-0028](../adr/0028-dispatch-works-a-hand-picked-queue.md). Matt still
chooses the queue and merges pull requests. Publishing branches, issue comments, and pull
requests remains a separate external action unless Matt authorizes it.

## Sources checked

Source inspection uses `855bcf922`; the first council reviewed plan commit `8be3ae7f4`.

- `scripts/repo-health/lib/signals.mjs`, `remote.mjs`, and `report.mjs`: every existing signal
  has a budget and a grade. Durations need formatting support. Missing measurements are not zero.
- `scripts/review-outcomes.mjs`: the existing reader parses pre-pass rounds and responses. Some
  outcome categories are inferred, not explicit human judgments. Fleet state comments and
  ADR-0060 description rows provide other existing records.
- `.github/scripts/review-fleet/fleet.mjs`: version 2 separates runtime limitations from
  incomplete source work. Verification starts are recorded before paid work; the existing
  ceiling is three starts of the Claude check of Codex per head, not three full reviews.
  A failed finding set does not automatically retry.
- `.github/scripts/merge/gate.mjs`: the gate reads fleet success at the commit, without a
  description generation. It must participate in a same-commit re-review design.
- `.github/scripts/review-fleet/inputs.mjs`: explicit links recurse through source bodies;
  bare references in the description do not recurse. The ceilings are 60 sources, 200 retained
  comments, and one mebibyte of serialized sources. Traversal is bounded, not unlimited.
- `.github/workflows/review-fleet.yml`: description edits are not pull request triggers.
- `.github/scripts/review-fleet/leg.sh`: the model receives prepared diff, contracts, history,
  and stack context, with read tools and no shell.
- `.claude/skills/post-pr-body/SKILL.md`: screenshot pairs must reach the description as GitHub
  attachments. Check its unchecked-work wording against the current source-review contract.
- `.claude/skills/run-birdbrain/SKILL.md`, `e2e/fixtures/electronApp.ts`, and
  `e2e/readme-screenshots.spec.ts`: existing tools launch disposable profiles and capture screens,
  but do not form an automatic base/head comparison pipeline. The app uses port 19845.
- `.claude/skills/curate-friction/scripts/run-lock.mjs` and
  [ADR-0062](../adr/0062-a-weekly-task-drafts-the-friction-fixes.md): the weekly local task and
  unfinished-run lock provide a precedent, with an explicit count-limit exception to ADR-0029.
- [Issue 2191](https://github.com/thebristolsound/birdbrain/issues/2191) and
  [issue 2192](https://github.com/thebristolsound/birdbrain/issues/2192), read with their comments
  on 2026-12-01, remain open. Their reports are reproduction leads, not proof that every cause
  still exists at this head.

The local `docs/agent-orchestration-cost-audit` branch contains a parser, tests, rates, and
findings. Inspect its implementation and provenance before reusing code. Do not merge the
branch or publish its recorded results here. Bubblewrap is installed on the local Linux host;
that alone does not prove that the selected agent harness can enforce isolation.

## Delivery order

The numbered sections identify outcomes. Deliver in order 2, 3, 1, 4, 6, 5, 7 so the record
reader precedes dependent metrics. Commit each logical slice and update this handoff before
starting the next. Run targeted checks for each slice and the full verification block at the
final clean committed head before reporting implementation complete.

### 1. Measure pipeline outcomes

- [ ] Add a descriptive pipeline section to the weekly health report, separate from budgeted
  signals. It has values, sample counts, and unavailable reasons, but no within/outside grade
  and no status-change notifications. Amend ADR-0058 explicitly. Preserve existing signals,
  notifications, and their eight-run review clock.
- [ ] Read complete, paginated GitHub data through the injected command interface. Cache shared
  reads per run, bound pagination, and report partial histories as unavailable.
- [ ] Count merged agent pull requests over seven days using the repository's agent labels.
  Report the cohort and window. Read fix rounds from explicit cycle records, never every push.
- [ ] Count override-label applications and pre-pass overrides from events and existing records.
  An absent current label does not prove that nobody used it.
- [ ] Count merge-time review invalidations descriptively, with their reason and cohort, so
  excessive invalidation churn is visible without creating another notification or gate.
- [ ] Measure median queue-to-merge hours for agent pull requests with linked queued issues.
  Use the latest queue entry before the implementation cycle begins. Report eligible samples
  and missing links or histories. Add duration formatting without breaking existing state.
- [ ] Feed review outcomes from section 3 into this section. A false failed review needs an
  explicit trusted record identifying the error; override, dismissal, and later success alone
  do not prove it. Unknown outcomes stay visible.
- [ ] Define human-intervention proxies separately: maintainer override-label applications,
  explicit override records, and maintainer commits on machine-authored pull requests. These
  do not measure all human time or imply that approval is rework.
- [ ] Keep cost per merged task in an on-demand local command until a publishable usage source
  exists. Missing use or price information stays unknown. Distinguish measured usage from cost
  estimates; never infer spend from patch size or session counts. No private ledger becomes
  a permanently unavailable scheduled health signal.
- [ ] Establish the baseline with a no-write dry run. A complete empty event list yields zero;
  an empty duration or adjudication cohort has no median or rate. Missing input never passes.
- [ ] Review the new section after its own eight weekly reports. Keep it only if Matt used it
  for a decision and maintenance did not exceed the work it prompted. Otherwise remove the
  section while retaining the original health signals.

Expected areas: `scripts/repo-health/`, `tests/repoHealth/`, and an ADR-0058 amendment.
Acceptance: known-answer counts and durations, partial-history failures, empty cohorts, state
compatibility, and proof that descriptive pipeline values cannot trigger health notifications.

### 2. Repair the remaining fleet failures

- [ ] Reproduce all four reported causes from issue 2191 before promising fixes. Preserve the
  implemented runtime/source separation: runtime limits remain visible and unverified;
  unfinished source work still fails. Correct inconsistent authoring guidance, not that rule.
- [ ] Keep recursive source loading and its ceilings while reproducing source-limit failures.
  First remove avoidable authoring references, as ADR-0060 already requires for findings
  history. Authors cannot declare required contracts contextual. If an irreducible contract
  still exceeds a cap, report the blocker and propose a measured policy amendment separately.
  Do not drop sources or raise caps merely to obtain a pass.
- [ ] Reproduce cancellation using Actions run and job conclusions. First fix an unnecessary
  cancellation trigger. Recovery is maintainer-only and requires a conclusively terminated
  check, never age alone. Persist run identity and attempt before paid work. Retain the
  three-start ceiling for the Claude check of Codex per head across generations; edits,
  sweeps, and lost results cannot reset it. Each full finder re-review requires a separate
  maintainer request and counts against the daily finder cap; add no implied three-review cap.
  A head whose verification starts are exhausted stays failed until a substantive new commit
  or Matt's authorized break-glass override. Test those outcomes, not an automatic reset.
- [ ] Store the head's verification attempts in a versioned machine-authored ledger comment,
  separate from generation comments, with append-only start entries and run identities. Read
  the complete generation, ledger, and head commit-status history before claiming work.
  Deleted comments must not make a previously reviewed head appear new. Only an initial head
  with no prior review evidence may initialize zero. A missing, malformed, inconsistent, or
  unreadable existing ledger is unknown allocation and fails closed, never a fresh zero.
  Create, persist, and read back a start before launching paid work; test failed writes,
  deleted ledgers, duplicate requests, and interrupted runs. Artifacts are not the ledger.
  Unknown allocation uses the exhausted-head recovery: a substantive new commit or Matt's
  break-glass decision with a recorded explanation, never silent reinitialization.
- [ ] Reproduce the line-count mismatch with the historical commits if available. Use the
  same scope and diff policy for counts and model input. If not reproduced, say so and retain
  a known-answer stack/diff fixture instead of claiming a repair.
- [ ] Recover from a description-only correction with a maintainer-only manual re-review
  request, without an empty commit. No description or linked-source edit starts paid work.
  First prove with one supervised check that Codex can review the same head again and identify
  its generation. Unsupported behavior blocks this mechanism rather than weakening the gate.
  The fallback is a substantive new commit or Matt's break-glass decision with a recorded
  explanation; follow ADR-0007 when unresolved pre-pass findings also need an override record.
  An agent never applies that label, invents a code change, or creates an empty commit to reset
  the allocation.
- [ ] Define identity end to end: repository, pull request, head, effective base, reviewed
  description-claims digest, and a unique generation. Pin fetched source contracts in that
  generation. Result writers, relays, ruling readers, the merge gate, and merge entry points
  must agree. A timestamp and reused F1 alone cannot identify a generation; ambiguous late
  responses stay undecided.
- [ ] Carry the generation in a versioned machine-authored state comment, one distinct comment
  per paid finder claim. Bind the fleet status to that exact comment through its target URL;
  retain the run URL inside the state. The gate reads and authenticates the referenced state,
  checks repository, pull request, full head, base, generation, and claims digest, and rejects
  missing, obsolete, or mismatched carriers. Size overflow fails rather than dropping fields.
- [ ] Exempt only routine screenshot attachment replacement and findings-history attribution
  edits from paid identity changes. A trusted deterministic validator checks exempt-section
  structure, counts, fixing commits, and attachment provenance. New source references and
  substantive claims are never exempt. Unparseable shapes are not exempt: their identity
  changes and requires manual re-review, rather than failing an exempt-edit parser or passing
  unchecked. Preserve ADR-0060's wrap behavior without paid rounds for routine findings records.
- [ ] At merge authorization, compare current claims and source snapshots to the reviewed
  generation. A mismatch fails closed even before any replacement fleet status exists.
  Outside-authored source changes can invalidate success but never trigger model spend through
  the sweep. An authorized re-review records a new countable claim and pending status before
  paid work, preserves previous claims for daily accounting, and preserves head-level attempts.
- [ ] Define source identity as canonical source bodies and the trusted-author contract
  comment bodies the passes received, excluding comment totals, pagination metadata, fleet
  records, and authenticated machine claim/release, friction-note, and upload records whose
  complete shape matches a known operational schema. Share that selection with the input
  reader; a new source or substantive contract edit is never ignored. Unknown machine text
  remains input. Exclusions apply only to automatically attached conversation comments; an
  explicitly referenced source remains required, including an operational record. Test that
  an untrusted comment, ordinary dispatch claim/release, friction note, and image-upload record
  do not invalidate success, while a trusted contract edit does.
- [ ] Test the armed auto-merge race: reviewed generation and merge gate green, one unrelated
  required check pending, then edit a linked contract at the same head and finish the pending
  check before a replacement gate verdict arrives. The pull request must remain open and the
  edit must start no paid work. Reinvoking the gate alone does not prove this. If the merge
  path cannot enforce that result, block same-head recovery and retain the explicit fallback.
  Disabling recovery alone does not close this race: a source edit starts no current merge
  workflow, so an already green status may remain usable by armed auto-merge. If the test fails,
  document that limitation in gate guidance and do not claim continuous source freshness for
  auto-merge. Fixing that remaining gap requires an explicit follow-up decision; no new trigger
  or automatic disarming mechanism is silently added here.
- [ ] Keep privileged merge-entry scripts on the trusted default branch and pass pull request
  text as data through environment variables or files. No source body becomes shell code.
- [ ] Record the stacked-child description update in authoring guidance. Test base changes,
  concurrent body edits, an old F1 arriving after a new claim, unauthorized requests, and an
  outside reporter editing a linked issue. Neither stale green nor stale rulings may pass.

Expected areas: fleet scripts and workflow, merge scripts and merge-entry tests, fleet tests,
body guidance, and amendments to ADR-0057 and ADR-0060. Acceptance requires immediate gate
rejection after a substantive contract edit, no paid work from exempt edits or outside source
changes, and the reproduced failures passing without weakening completeness or evidence gates.

### 3. Read and score existing review outcomes

- [ ] Extend `scripts/review-outcomes.mjs` to combine trusted pre-pass replies, fleet states and
  rulings, and ADR-0060 description rows. Add no human-maintained disposition ledger. Key
  observations by repository, pull request, head, generation, lens, and finding; retain source
  and actor. Human outcomes and cross-model rulings are separate observations.
- [ ] Keep explicit outcomes distinct from inferred legacy categories. Missing, conflicting,
  unjoinable, and unsupported records stay unknown. Matt need not grade every finding.
- [ ] Report per-lens findings, adjudicated share, confirmed and dismissed shares, repeats, and
  latency, with retained, dropped, adjudicated, and unknown totals. Current truncation is
  blocking-first and lacks per-lens dropped counts: show the missing denominator, label rates
  as among retained adjudicated findings, and generalize neither to all findings nor to recall.
- [ ] Count a false failed review only from an explicit trusted record identifying a tooling
  or review error. A finding dismissal alone does not prove that the whole failure was false.
- [ ] Feed aggregates into section 1. No automatic lens retirement or gate changes.

Expected areas: the existing outcome reader, fixtures, tests, and operational guidance.
Acceptance: duplicate F1 records across generations cannot collide; dropped findings never
receive invented lens assignments; a resolved thread alone never becomes a human dismissal.

### 4. Propose the queue and draft triage briefs

- [ ] Share one weekly planning task between the queue shortlist and triage briefs.
- [ ] Require queue candidates to be open, ready-for-agent, unqueued, unassigned, unclaimed,
  non-process, and free of open dependencies. Recheck live labels and claims before reporting.
  A failed dependency read means unknown eligibility, not ready.
- [ ] Collect issue text and repository snapshots through a trusted read-only collector. Run
  the model with read/grep tools confined to those inputs and no host shell, GitHub tools, or
  credential-file access. The controller writes returned reports and owns the lock. Treat
  issue text as data; test a malicious issue's attempted write and attempted secret read.
  If the selected harness cannot enforce those restrictions, report that prerequisite and do
  not run the planning session or substitute instructions for isolation.
- [ ] Rank at most five candidates by readiness, size, evidence risk, and dependencies, citing
  sources and unknowns. Apply no label and dispatch nothing.
- [ ] Draft at most three briefs from open needs-triage issues, separately from the ready
  shortlist: acceptance criteria, exclusions, affected areas, evidence classification, and
  open questions. Preserve reporter intent. Product decisions become questions, not inventions.
  Five and three are maxima; no eligible issues is valid if the listing is complete.
- [ ] Save reports and briefs locally. No comments, issue edits, new issues, or pull requests.
  Matt chooses the queue and adopts briefs. Use a persistent lock and attempt ledger so an
  interrupted or exhausted run holds future runs until Matt inspects and releases it.

Expected areas: one task skill, bounded-input and run-control scripts, tests, and a decision.
Acceptance: a cited dry-run report without GitHub writes; ineligible issues stay out; hostile
inputs cannot access credentials or host tools; duplicate and unfinished starts fail closed.

### 5. Replay the implementer on closed tasks

- [ ] Select three small merged agent tasks with reproducible tests, invented data, and no
  required external services. Pin start commit, issue contract, oracle, toolchain, prompt,
  instructions, and exact model. Call this a smoke regression set, not evidence of broad model
  superiority or a statistically reliable comparison.
- [ ] Export only the starting snapshot into a fresh sandbox, with no later git objects,
  remotes, sibling worktrees, merged solution, or oracle. Provision dependencies before the run.
- [ ] Use Linux bubblewrap namespaces, a disposable home, an allowlisted filesystem, and no
  network for candidate commands. Exclude host credentials and sessions. A trusted controller
  keeps model authentication outside the sandbox and routes every candidate file read and
  command through it. If the selected harness cannot enforce this boundary, report that
  prerequisite and do not substitute a weaker run.
- [ ] Add replay instructions that end with a local patch: no push, issue mutation, pull
  request, or ordinary implementer publishing tools. Read existing local-dispatch code before
  reuse; token removal and an instruction to behave are not sandbox isolation.
- [ ] Run pinned hidden oracle tests from a trusted entry point in a separate credential-free
  verifier sandbox. Accept only allowlisted task-source changes; reject test, runner,
  package-script, dependency, and symlink changes that could replace the oracle. Candidate code
  remains untrusted when the verifier executes it.
- [ ] Prove baseline failure and known-good success first. Invalid fixtures are not implementer
  passes or failures. Score acceptance tests, required checks, time, available usage, and
  interventions. Fix rounds are not applicable because none is authorized. Different correct
  patches are valid; exact diff equality is not the oracle.
- [ ] Provide an on-demand runner, then the approved weekly controller. It calls no model if
  prompt, model, toolchain, instructions, and corpus fingerprints are unchanged since a
  completed run. A changed configuration may run each case once. Exhausted task attempts
  survive schedule invocations and fingerprint changes until Matt authorizes another attempt.
- [ ] Serialize verification with the existing full-suite lock. Publish nothing automatically.

Acceptance: a supervised replay reaches the oracle; wrong and test-disabling patches fail;
reads of the answer, oracle, and host session and a GitHub fetch fail; an exhausted task cannot
retry next week. No replay executes before those isolation probes pass.

### 6. Capture screenshot pairs automatically

- [ ] Select explicit scenarios with invented seed data, routes, viewport, theme, and readiness
  conditions. Start with dashboard, populated capture view, and settings. Build base and head
  separately and capture with fresh identical profiles, serially because of app port 19845.
- [ ] Produce PNG pairs and a manifest naming both commits and scenario settings. Missing images,
  failed navigation, inconsistent inputs, and unavailable builds fail capture.
- [ ] Implement on the local Linux host first. Build and capture inside bubblewrap with a
  disposable home, no host credentials or sessions, no publishing tools, and no external
  network after provisioning. Mount only selected builds, fixtures, and outputs. Do not execute
  pull request code beside an Actions publishing credential; report Actions unsupported until
  a separately tested artifact adapter exists.
- [ ] A separate trusted uploader chooses paths in a fresh artifact directory, accepting only
  expected bounded regular PNG files. Reject symlinks, traversal, extra files, malformed PNGs,
  and manifest paths outside that directory. Decode under isolation. Recheck head and effective
  base before upload and before updating the description; base-only changes invalidate pairs.
  Preserve concurrent body edits. Use the existing GitHub attachment procedure, not a new host.
- [ ] Deliver app, extension, and docs adapters as separate sub-slices, each with a real
  before/after smoke capture before activation. Until its adapter passes, retain manual
  screenshots and the draft fallback for unsupported screens. Path matching is a selection
  hint, not proof of coverage. Generated images are artifacts, never tracked files.

Acceptance: real identical-input pairs; rejected stale head, changed base, symlink, and
path-escape artifacts; build and capture subprocesses cannot read a canary at the uploader's
credential location. A missing isolation primitive stops capture. These are planned tests,
not a claim that the current driver already isolates anything.

### 7. Verify and activate

- [ ] Record approved choices and count-limit exceptions in the relevant decision amendments.
  The fleet must be able to read those choices at the implementation head; do not claim that
  currently unanswered issue comments record them. External issue posting requires its own
  authorization and is not a prerequisite to this local council pass.
- [ ] Run targeted regressions per slice, shell tests under `bash -c`, prose checks, and skill
  checks where relevant. Commit, then run `pnpm preflight` on Node 24 at the final clean head,
  with actual exit codes and `.preflight/verification.md`. Name unavailable checks.
- [ ] Supervise no-write report, planning, replay, and capture runs. Record available usage and
  Matt's interventions, including lock releases. Test that interruptions hold later runs.
- [ ] Activate model schedules only after controls pass and two no-model pipeline reports
  establish the collection baseline. Keep schedules separate from Dispatch. Record task IDs,
  next run times, pause instructions, and retained lock paths. A failed prerequisite blocks
  that mechanism, not independent no-model slices.

## Approved limits and activation conditions

Local T3 Code tasks follow ADR-0062. Matt approved these work-count maxima, not a monetary
ceiling. Record that exception to ADR-0029 explicitly. Infrastructure failure retains locks;
repeated invocations cannot grant an exhausted task another allocation.

| Task | Frequency | Maximum work | On failure or exhaustion |
| --- | --- | --- | --- |
| Queue proposals and triage briefs | Weekly | Five candidates, three briefs, one session, no subagents or fix round | Retain lock for Matt |
| Implementer replay | Weekly configuration check | No model if unchanged; otherwise three pinned tasks, one attempt each, no fix round or nested agents | Retain lock and task attempts for Matt |
| Health and review scoring | Existing weekly report | Read existing records; no model call | Report missing measurements |
| Screenshot capture | Visual authoring handoff | Selected scenarios once per base/head pair; no model call | Stop with missing screen named |

Use the existing session model initially and record its exact ID. Verify any claimed command
line ceiling against the installed version. Count maxima and disposable homes do not prove
monetary limits or isolation. After eight eligible planning or replay runs, keep the task only
if Matt used an output and maintenance plus lock handling did not exceed its benefit; otherwise
pause it and retain the manual command. Unchanged replay checks do not count as model runs.
No comparison sweep, new paid API credential, automatic retry, or queue assignment is authorized.

## Council changes and decisions

The first round returned revise from GPT and Opus. The third delegate returned no final review.
Accepted findings: end-to-end review generations; no paid edit loops or outside-reporter spend
triggers; persistent caps; candidate and capture isolation; upload validation; reuse of existing
outcome records; descriptive metrics without false budgets; and producers before consumers.
All three members subsequently supported implementation. The final handoff includes the two
wording corrections about armed auto-merge limitations and recovery from unknown allocations.

Choose manual re-review over automatic description reviews, retaining description-only recovery.
Keep recursive source loading unless a measured amendment is justified. Retain the approved
weekly replay controller but skip unchanged setups. Keep all three screenshot adapters, delivered
and verified separately. These choices reduce mechanisms without adding outcomes or spend.

## Handoff

- Resume on 2026-12-02: the maintainer asked to finish the remaining mechanisms and approved a
  repository-owned Codex app-server controller for model planning and replay. Keep the live
  review fleet disabled while completing this work.
- Shipped locally: a separate authenticated head-level verification journal now reserves and
  reads back each start before paid handoff, retains the three-start ceiling across report
  generations, and rejects lost stores, duplicate requests, failed writes and stale results.
  Legacy heads without a journal cannot recover another verification. Schema-valid machine
  journals are excluded from automatic source conversations. The focused regression run
  passed 78 tests and all six TypeScript projects passed. The broader fleet run passed 439
  tests and timed out one authorization test under concurrent host load; its seven-test file
  passed alone. Final preflight follows the remaining slices.
- Shipped locally: the pinned Codex app-server controller now confines every task tool through
  bubblewrap. Its gateway replaces backend tool definitions, buffers responses and rejects
  unapproved calls before the client sees them. The real installed client passed a free
  interception probe with zero forwarded model requests. Filesystem probes denied host reads
  and planner writes. The controller enforces weekly planning allocation and one replay
  attempt per case, rechecks selected issues, and saves reports before releasing locks.
  The pipeline suites passed 27 tests with Linux probes and all six TypeScript projects
  passed. No actual model allocation or schedule has started at this checkpoint.
- Next command for this resume: `mise exec -- node scripts/agent-pipeline/jobs.mjs plan`.
  Run the approved replay allocation afterward. Generation-aware finder recovery remains next.
- Supervised model rollout: all three replay sessions ran once. Filename and response-header
  patches passed their independent oracles; the capture-proof patch failed its nine-check
  oracle. Its case and configuration locks remain held, with no repair or retry. Main merged
  between the first and second cases, so this transition run does not represent one stable
  prompt configuration. Future runs pin all instructions before starting any case and retain
  candidate source artifacts and the model summary for inspection.
- Planning collection stopped on a GitHub TLS timeout before a model started. Matt explicitly
  authorized resuming the same weekly allocation, preserving its failure record and lock.
  The resume path checks original ownership, accepts only a failed collection and refuses any
  allocation with a persisted model start. Transient read failures get at most three attempts;
  model sessions do not retry. Report completion now verifies that its report exists and holds
  a nonempty JSON object before releasing a lock. The absent-report defect was reproduced
  before its correction.
- Next command: `mise exec -- node scripts/agent-pipeline/jobs.mjs resume-plan
  ~/.local/state/birdbrain-pipeline 8ca1685a-79f5-4f37-ade1-53d155af0828`.
- Shipped locally: generation carriers now bind fleet statuses, paid input receipts, finder
  results, relays, cross-model rulings and the merge entry point to the reviewed contract.
  A maintainer-only manual re-review preserves old claims and the head journal; missing stores,
  exhausted heads and duplicate requests fail. Local CLI regressions exercise a fresh claim,
  description correction, authorized re-review, rejected outsider and duplicate requests,
  a stale result and a lost journal. The merge-entry regression rejects a changed linked
  contract before a new fleet status exists. The focused fleet and gate suites passed 305
  tests, and the expanded acceptance tests passed 37. The new end-to-end generation test also
  passed. All six TypeScript projects passed. Generation variables remain inactive and the
  live fleet stays off. No live repeat-Codex or armed-auto-merge probe ran; the known missing
  source-edit trigger still blocks activation.
- Integration: merged main at `63021b2cb`, preserving the opt-in fleet and the retired evidence
  label and merge-gate job. Compared with pre-merge `602c8191f`, no branch commit was dropped;
  the pipeline controller and its skills were unchanged. Both fleet ADR amendments survive.
  This handoff stays in its user-requested tracked path despite main's plan-directory removal.
- The authorized collection resume reached the model, which returned an output item outside
  the gateway's allowlist. The gateway rejected it before client routing; planning remains
  held without proposals. Its type was not captured, so no cause is claimed. The controller now
  retains bounded item/tool identifiers and returns a permanent error for policy failures,
  preventing transport retries of those responses. The original fetch error was recovered
  into a separate provenance-labelled record after the latest failure file was overwritten;
  future resume records retain their prior failure. Ten focused allocation and boundary tests
  passed. Matt authorized one additional diagnostic model attempt on 2026-12-02. This is a
  one-off exception for the held planning allocation, with its original record retained, a
  separate second model claim and no third attempt. It has not started at this checkpoint.
- Shipped locally: the direct systemd installer exports a committed controller release,
  requires a green full preflight at that exact revision and two measured baselines, probes the
  exported controller, validates units, and enables the two approved weekly timers. Six unit
  tests passed for schedules, direct commands and path injection. Installation is still owed
  after final preflight. Existing failed allocations will remain held.
- The single authorized diagnostic planning attempt identified `custom_tool_call` as the
  rejected item type. The gateway did not forward it. The allocation has two model-start
  records, remains held, and cannot run a third diagnostic attempt. No ranked proposals were
  accepted. Its fresh input snapshot and bounded transport audit are preserved locally.
- Final verification found two new circular imports. Operational-record parsing and closed
  issue references now live in separate leaf modules; no cycle exception was added. The
  superseded preflight and its owned test descendants were stopped before rerunning checks.
  Next command: `BIRDBRAIN_PIPELINE_PROBES=1 mise exec -- pnpm preflight` at the next clean head,
  then install the committed weekly controllers against `/home/matt/Projects/birdbrain`.
- The full run on synchronized dependencies passed 13,295 tests and failed three. A deleted-state
  fixture lacked main's new fleet request label, so it tested an ineligible pull request;
  its label now matches the scenario. The replay boundary test combined all real snapshot
  probes under one timeout; those assertions now run as four separate acceptance cases with
  the same timeout. The dispatch shutdown fixture disabled both signals while waiting out
  real grace sleeps. It now skips those sleeps only in that deliberately unkillable phase;
  all retention and later-shutdown assertions remain. No timeout or coverage floor increased.

- Shipped locally: maintainer-only recovery for an Actions verification attempt conclusively
  cancelled or timed out, retaining the three-start counter and recording run identity. New
  regression tests first failed twice, then passed, including a real CLI invocation against
  a fixture GitHub executable. Runtime/source guidance and stacked-child guidance now match
  the existing source-only review contract.
- Validation: the original fleet baseline passed 161 tests. The expanded fleet, history,
  authorization, policy, and spending-guard run passed 474 tests across nine files. All six
  TypeScript projects passed. Prose, formatting, ESLint, and shell syntax checks passed.
  Full final preflight is still owed.
- Shipped locally: `scripts/review-outcomes.mjs --fleet` reads authenticated fleet snapshots
  and their displayed cross-model rulings. Generation keys include the state comment ID.
  Retained, dropped, unknown, pending, and unreadable counts stay separate. Human history
  rows with no finding identity stay unjoined; false-failure classification and review
  latency remain unknown because current records do not establish them. The legacy pre-pass
  reader is unchanged. The two outcome suites passed 34 tests, and a no-write GitHub run
  produced a local JSON report for tasks created since 2026-11-25.
- Shipped locally: the health command includes a descriptive pipeline section, separate from
  budgeted signals and notification logic. It reads bounded histories, measures merges,
  maintainer overrides and commits, and queue-to-merge samples, and keeps unsupported metrics
  unknown. Pipeline values survive report-state round trips. Two no-write GitHub baseline
  reports are in `.preflight/pipeline-baseline-{1,2}.{json,md}`. The reporting and usage suites
  passed 290 tests across fifteen files. A publishing-test fixture now serves the new read-only
  endpoint; its existing notification expectations did not change.
- Shipped locally: `node scripts/pipeline-usage.mjs <local-ledger.json>` accepts a sanitized
  version 1 USD ledger with nonempty `tasks`: each task has `id`, `source`, `mergedAt` or null,
  and optional `cost: {kind: 'reported' | 'estimated', usd: number}`. Duplicate identities,
  absent provenance, and invalid amounts fail. Cohort cost stays unknown when reported costs
  are incomplete. It neither reads private transcripts nor publishes a ledger.
- Shipped locally: bounded queue and triage collection with direct label and dependency reads,
  open agent-branch claim exclusion, cited report validation, stale-input rejection, and
  persistent allocation records. Seven tests passed, including real bubblewrap probes that
  deny host file reads, writes to inputs, inherited credentials, symlink escape, and host
  loopback access. The worker uses installed Node 24 rather than the Electron test executable.
  TypeScript and ESLint passed. The command sandbox is available for capture and replay;
  it does not constrain the model's other tools.
- Shipped locally: the app screenshot adapter exported and built two actual commits, then
  captured dashboard, an invented capture with an image, and settings under bubblewrap/Xvfb.
  Three pairs in `.preflight/screenshot-smoke-3/` passed isolated PNG decoding. The snapshot
  contains no Git history. Artifact staging rejects stale bases and heads, unknown screens,
  unexpected files, symlinks, and malformed images. Nine task/control/artifact tests passed;
  TypeScript passed. Disabling GLX inside Xvfb avoids a reproduced graphics-library crash;
  no host graphics setting changed. Publishing remains the existing separate procedure.
- Shipped locally: the extension adapter builds both targets, loads the real extension into
  isolated system Chromium, and captures its disconnected popup and options page. Two actual
  before/after pairs in `.preflight/extension-smoke-2/` passed isolated PNG decoding. Worker
  deadlines now use SIGKILL; a regression checks that a descendant cannot write after timeout.
- Shipped locally: the docs adapter renders Overview offline with provisioned Mintlify CLI
  4.2.952 and preview client 0.0.4415. Its actual pair in `.preflight/docs-smoke-5/` passed
  isolated PNG decoding. The vendor environment lives outside the workspace because its
  front-matter dependency fails under the workspace YAML override. The capture copies only
  vendor preview data into a disposable home, records versions, and terminates the server
  process group. All ten task/control/artifact tests passed with Linux probes enabled.
- Shipped locally: three frozen API and CLI smoke cases from merged agent tasks, with pinned
  contracts for safe filenames, cached response headers, and the capture-proof command,
  bodies, starting commits, merged commits, and hidden expected results. All three starting
  snapshots failed and all merged snapshots passed. Candidate inspection and execution both
  run inside isolation; only allowlisted source bytes reach a fresh verifier snapshot.
  Tests rejected wrong, test-disabling, symlink, and early-exit patches and denied reads of
  answer, oracle, and session canaries. A different correct filename implementation passed.
  The final cases replace two probes that depended on APIs introduced by their solutions;
  each final oracle calls a pre-existing API or CLI. Source mounts are read-only and CLI
  fixtures are separate. These smoke cases do not measure a full app launch or build.
  The CLI takes the existing full-suite lock. Model replay and
  its schedule remain blocked by the unverified model-tool router. Replay-mode instructions
  end at a local patch, and changed configurations cannot clear an unfinished case lock.
- Shipped locally: finder claims now consult complete authenticated commit-status history.
  Deleted state comments and an existing scope cannot reset the head's allocation. Known
  no-model statuses remain eligible for a first claim. A fixture GitHub reproduction against
  the previous commit returned `action=review`; the same saved inputs now return `action=none`
  and a failed status. The broader fleet and spending-guard suites passed 485 tests across
  eleven files. Three stack fixtures now expect failure instead of an automatic same-head
  paid review, matching the approved generation prerequisite. The initial targeted run passed
  127 tests, including the real planner CLI.
  No live GitHub writes or paid runs occurred. The generation carrier, linked-source identity,
  exempt-edit validator, and separate verification ledger remain unimplemented; same-head
  finder recovery stays unavailable. The decision now records the armed auto-merge limitation.
- Shipped locally: the no-write planning collection completed with 93 eligible queue inputs and
  12 triage inputs in `.preflight/planning-snapshot-2.json` (638,094 bytes). These are inputs,
  not ranked proposals or adopted briefs. The collector now uses unfiltered REST listing leads
  before direct eligibility reads, bounds intermediate lists, and avoids loading blocked
  conversations. Six tests passed; the new blocked-conversation regression failed before its
  fix. A fresh run of the optimized collector stopped on a dependency-read TLS timeout and
  saved no partial result. The earlier complete snapshot remains a dated input artifact.
- Shipped locally: archive extraction now runs inside the command sandbox, receiving the Git
  archive on standard input. Capture rejects a snapshot that supplies `node_modules` before
  provisioning dependencies. The hostile-dependency fixture preserved the outside canary,
  exported no Git history, and failed before capture. All eighteen task-pipeline tests passed
  with Linux probes enabled; TypeScript and ESLint passed.
- Shipped locally: planning reports require complete versioned input snapshots and recomputed
  content digests. Completing a run requires valid matching caller, lock, and start records;
  absent IDs cannot compare equal and release a lock. Both missing-record regressions failed
  before their fixes. All twenty pipeline tests passed with Linux probes enabled. The stale
  input test now changes a complete collected snapshot, rather than passing a partial record.
  An earlier preflight was stopped after these reproductions because its head was superseded.
- Validation: preflight at `fb0f5de5e` passed 13,227 tests with 66 skipped, overall coverage
  thresholds, lint, formatting, boundaries, prose, TypeScript, and the app build. Diff coverage
  failed at 89.84% against a 90% floor. Seven added history tests cover trusted interventions,
  missing identities and dates, latest queue entries, and truncated pagination. All eleven
  pipeline-report tests passed. The coverage floor is unchanged.
- Validation: the next full run passed 13,233 tests but hit an existing zombie-process fixture
  race. Its shell could reap the child before executing the intended non-reaping parent. The
  unchanged suite passed all 62 tests alone. The fixture now waits for that parent transition
  before releasing the child; its zombie and stale-lock assertions remain unchanged. All 62
  tests passed after the fix, followed by the zombie case with 20 additional repetitions.
- In flight: final clean-head preflight. Its result belongs in `.preflight/verification.md`,
  not in a tracked verification block that would move the measured head.
  Model planning is blocked because the selected T3 harness has no verified confined tool
  router. The skill reports this prerequisite instead of starting an unrestricted session.
  Same-head
  finder re-review and its separate persistent ledger remain unimplemented and inactive.
  No live cancellation or historical line-count mismatch has been reproduced; the recovery
  regression covers the saved interrupted state, not the original platform cancellation.
- Next command: `BIRDBRAIN_PIPELINE_PROBES=1 mise exec -- pnpm preflight` at the clean committed
  head. The no-write planning collection and fleet prerequisite record are preserved above.
- Next implementation step: resolve failures from the full verification block, then retain
  the unavailable same-head checks and model-runtime prerequisite as explicit blockers.
- Open prerequisites: same-head Codex generation support, safe armed auto-merge behavior, and
  tested planner, replay, and capture isolation in the selected harness. These prerequisites
  block their mechanisms, not the independent no-model slices. No model schedule or external
  publication has started.
