---
name: plan-agent-queue
description: Collect the weekly queue shortlist and triage inputs. Use when asked for agent queue proposals or triage briefs. Model planning remains blocked until the harness confines every tool to the snapshot.
---

# Queue shortlist and triage briefs

Run `node scripts/agent-pipeline/planning.mjs <fresh-local-snapshot.json>` from the repository
root. This command reads GitHub and writes one local file. Read failures stop collection.

The selected T3 harness has no verified tool router that confines a model to these inputs.
Stop after collection and report that prerequisite. A disposable command sandbox alone does
not constrain the model's other tools. Do not start a model session or schedule around it.

Once a constrained runtime passes its probes, the controller must claim a weekly allocation
through `scripts/agent-pipeline/runs.mjs` before one session. The model receives the snapshot
and a repository archive as data. Return version 1 JSON identifying `inputDigest`, with `queue`
and `triage` arrays. Queue rows contain issue `number`, `reason`, `size`, `evidenceRisk`,
`unknowns`, and `sources`. Triage rows contain `number`, `acceptance`, `exclusions`,
`affectedAreas`, `evidenceRisk`, `questions`, and `sources`. Cite each issue URL. Preserve open
product questions. Counts are maxima: five queue candidates and three briefs, including zero.

Collect again and call `validatePlanning` before saving a report. Finish the allocation only
after the local report exists. Interrupted allocations retain `run.lock` and their start
records. Matt inspects and releases held runs; a later schedule never resets an allocation.
The completion report names the snapshot, current eligibility, unknowns, and held lock path.
