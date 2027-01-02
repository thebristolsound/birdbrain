# Scheduled job runs are published to one issue

**Status:** Accepted

**Date:** 2027-01-02

New automation under [ADR-0029](0029-measure-before-expanding-agent-automation.md). The maintainer
authorized it on 2026-12-30, in a comment on the operations dashboard, after reading why the
dashboard's job table was 18 days old. It calls no model and reads no stored credential, so it has
no spend to cap.

## Context

The operations dashboard shows whether each scheduled workflow is alive. It reads GitHub through a
connector that can list issues but not Actions runs. The job table was therefore a file saved by
hand on 2026-12-12, and nothing refreshed it. It went on saying that no job was overdue.

The roadmap status had the same problem, and
[ADR-0066](0066-the-roadmap-is-a-tree-of-sub-issues-and-its-status-is-computed.md) solved it by
publishing to an issue.

## Decision

1. **A workflow publishes the runs to one issue.** `.github/workflows/job-runs.yml` runs every half
   hour and rewrites the one open issue labelled `job-runs`. The issue holds a table for a reader
   and the same facts as JSON for the dashboard.
2. **It covers every scheduled workflow.** The list comes from the `schedule:` blocks in
   `.github/workflows/`, so a new scheduled workflow appears with no change here.
3. **Overdue means three missed starts.** GitHub starts scheduled runs late and sometimes drops
   one. A job is overdue once three of its scheduled starts have passed since its last finished
   scheduled run began. A paused workflow, or one with no run yet, is never called overdue.
4. **It is a view.** It changes no other issue and starts no workflow. Another job's failure never
   turns it red.
5. **Missing input fails.** A schedule it cannot read, a workflow GitHub does not know or a run list
   GitHub did not return stops the run with exit status 2 and leaves the issue as it was.

## Consequences

- The issue is at most about half an hour old when GitHub starts the runs on time. It carries the
  time it was computed, so a reader can tell when the publisher itself has stopped.
- The Health workflow watches this workflow for a failure streak. Health still raises the alerts,
  and this issue raises none.
- The issue holds run history only. The dashboard's switches and token expiry dates come from
  repository variables and stay a saved file.

## Review

Review this after eight weeks, by ADR-0029's test. Remove the workflow if the maintainer no longer
uses the dashboard's job table.
