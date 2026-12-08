# Measure before expanding agent automation

**Status:** Accepted

**Date:** 2026-09-13

Extends [ADR-0028](0028-dispatch-works-a-hand-picked-queue.md) with a restart condition
for scheduled Dispatch and Doc curator. Its queue, review, and issue-filing rules remain
in force.

**Amended 2026-10-06:** the maintainer confirmed that scheduled Dispatch is restarted. It has
fired every four hours since 2026-10-02, bounded by the spend cap in
`.github/scripts/dispatch/pregate.sh` (the maintainer's ruling of 2026-09-28 on #1310). Doc
curator stays off under the condition below.

**Amended 2026-12-06:** Doc curator is removed
([ADR-0012](0012-doc-curation-as-a-two-model-pre-gated-job.md) is retired), so the restart
condition below now applies only to new automation.

## Context

ADR-0028 records unsustainable agent spend and maintainer review load. A subsequent
cost-reduction plan proposed verification reuse, shared change classification, instruction
reorganization, and budget accounting. Implementing all of them before measuring their
benefit would create more pipeline maintenance in response to a pipeline cost problem.

## Decision

Remove duplicate full-suite execution and move occasional instruction reference material
behind explicit pointers. Defer automated reuse of continuous integration (CI) results,
shared change classification, and elaborate budget accounting until measurements justify
their maintenance cost.

Keep scheduled Dispatch and Doc curator disabled until basic spending limits are verified
and the maintainer explicitly authorizes restart. Verify limits against the selected command
line interface (CLI) version, including any additional calls or subagents. If unattended
operation resumes, budget exhaustion must not automatically grant the same task a fresh
allocation on the next scheduled run. Implementing those controls is separate future work;
the current pause does not prove limits work.

Evaluate agent usage per merged, maintainer-selected task alongside maintainer intervention.
A reduction that requires more intervention is not success. Record unavailable historical
usage as unknown, and identify any provisional limits as maintainer-selected allocations.
Calibrate those allocations in a separately authorized supervised rollout.

### Approved local tasks, 2026-12-01

The maintainer approved the seven outcomes and count limits in
[the pipeline plan](https://github.com/thebristolsound/birdbrain/blob/4732ca6378c5d3c582487e0fb8ecfd740ed4c183/docs/plans/2026-12-01-agent-development-next-steps.md), then authorized
implementation after three council rounds. This is an explicit count-limit exception, like
ADR-0062. It introduces no monetary ceiling or new paid credential.

The weekly planning allocation is one session, at most five queue proposals and three triage
briefs, with no subagents or fix round. The weekly replay controller skips unchanged
configurations. A changed configuration may attempt each of three pinned smoke cases once,
with no fix round or nested agents. A new configuration does not replenish an exhausted case.
Both tasks save available usage and maintainer interventions locally. After eight eligible
runs, retain a task only if Matt used its output and maintenance did not exceed the work saved.

Activation requires two no-model pipeline baselines and a harness that confines every model
tool to the approved inputs. Command isolation does not establish model-tool isolation.
`scripts/agent-pipeline/runs.mjs` persists allocations before work and retains unfinished locks.
The collector reads GitHub but applies no labels and publishes nothing. Its report validator
rechecks the live snapshot and enforces the five/three maxima.

Matt selected the isolated repository-owned Codex controller on 2026-12-02. It uses the existing
Codex login outside the worker, pins the tested app-server version, replaces the model's tools
at a loopback gateway and rejects unapproved calls before the client receives them. Every
task tool enters bubblewrap. Planning gets snapshot reads; replay also gets isolated commands.
The controller's free boundary probe must pass for its current runtime digest before model
work starts. The controller never falls back to an unrestricted harness.

The controller saves local reports before releasing allocations. It rechecks selected planning
issues and independently verifies replay patches. Interrupted or failed allocations retain
their locks, including across weeks and configuration changes. Matt inspects held allocations
before releasing their lock; scheduled work never deletes them to obtain another attempt.

The two approved weekly jobs use user-level systemd timers that call an exported committed
controller release directly. Planning runs Monday at 09:00 America/Los_Angeles; replay runs
Tuesday at 09:00. This replaces the T3 supervisor mechanism without adding a model session.
Installation requires a green full preflight at that revision, the two measured baselines and
the exported controller's isolation probe. Reports and locks survive release changes. An
explicit maintainer-authorized collection resume retains the same allocation. Any additional
model attempt needs a separate count-limit exception; the weekly timers never grant one.

**Controller repair, 2026-12-03:** the gateway also removes the client's native-tool catalog
from request input. If the backend still emits an unapproved function or custom call, the
gateway returns a tool error to the backend within the same task. It forwards none of that
response to Codex and executes no rejected call. A bounded denial count stops repeated
attempts. The audit counts upstream requests separately from client requests. Backend client
errors retain their status, so the client cannot turn one rejected request into repeated
transport retries. The installed app-server regression exercises denial followed by an
isolated read and completion without a model call. The maintainer-authorized planning repair
then completed with five queue proposals and three triage briefs, all rechecked against live
issue eligibility. Earlier failed allocations remain in the audit history.

## Consequences

Scheduled implementation and documentation curation remain unavailable during the pause;
the maintainer handles necessary work interactively. Local verification and CI still repeat
some checks. We accept that cost until measurements justify reducing it. The coverage floor,
source review, and human review of evidence-affecting changes remain required.
