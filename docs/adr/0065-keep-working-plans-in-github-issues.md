# Keep working plans in GitHub issues

**Status:** Proposed

**Date:** 2026-12-02

[PR #2356](https://github.com/thebristolsound/birdbrain/pull/2356) removed working plans from the
repository. The [roadmap PR](https://github.com/thebristolsound/birdbrain/pull/2333) then had no file
to update, so its plan moved to the [delivery roadmap issue](https://github.com/thebristolsound/birdbrain/issues/2357).
An issue gives a plan one address across branches, worktrees, and agent sessions.

## Decision

Keep the shared plan in the body of its tracking issue. Update that issue as work progresses, use
sub-issues for independently tracked slices, and record accepted decisions in a spec or architecture
decision record. Keep scratch drafts outside the worktree and move the plan into the issue before
another person or session needs to resume it.

The required `lint` job checks the committed tree for `docs/plans` paths, including on docs-only
pull requests that run CI. Preflight runs the same check locally. Cite historical plans at the commit
that contains them.

Amend [ADR-0053](0053-stale-agent-issues-spare-high-impact-work-and-warn-first.md) to exempt issues
labelled `plan` from stale warnings and closures. Apply the label when filing a plan issue, or when
an existing issue becomes the plan. The label grants no dispatch authority. The maintainer still
decides which work enters the queue and when a plan closes.
