# The roadmap is a tree of sub-issues and its status is computed

**Status:** Accepted

**Date:** 2026-12-06

Extends [ADR-0065](0065-keep-working-plans-in-github-issues.md). New automation under
[ADR-0029](0029-measure-before-expanding-agent-automation.md): the maintainer authorized it on
2026-12-06 in a T3 Code session, after reading
[the assessment](../specs/2026-12-06-agent-run-project-management-assessment.md), and chose the
repository board on GitHub's preview feature in the same session. It calls no model and reads no
stored credential, so it has no spend to cap.

## Context

ADR-0065 moved the delivery roadmap into the body of one issue. On 2026-12-06 that body held the
programme order, the defect order and a wave table as prose, and named about 40 of the 215 open
issues. Nothing tied the other issues to a programme or a lane. Changing the order meant
rewriting paragraphs. Four of the seven issues labelled `severity:blocking` had seen no change
since 2026-10-24, and neither the roadmap nor the dispatch list named them.

The maintainer asked for one place that shows what is going on and where to pick up, with
agents and scripts doing the upkeep. The assessment found that a workflow's own token cannot
read or write a Projects board, and that the only credential that can, for a user-owned
project, is a classic personal access token. It also found that GitHub now carries the same
facts on the issue itself: ordered sub-issues, dependencies, and a status that a workflow's
token can set and that a repository board groups by.

## Decision

1. **The roadmap is a tree of sub-issues.** One open issue carries the `roadmap:root` label. Its
   sub-issues, in order, are the programmes (`roadmap:programme`) and the standing lanes
   (`roadmap:lane`). The first open programme in that order is the current one. Their
   sub-issues, in order, are the work. An issue that waits on another carries a native
   "blocked by" link. The roadmap issue's body keeps the rules and the record of rulings, and
   no longer lists the order.
2. **One command computes the status.** `pnpm roadmap` (`scripts/roadmap/`) reads the open
   issues, the tree and the open pull requests, and prints four sections. "Pick up here" lists
   what waits on the maintainer. "In flight" lists roadmap issues with an open pull request or
   a status of In progress or In review. "Next" lists the first ready issues of each lane and
   the ready agent work that is not on the dispatch list. "Drift" lists where the tracker
   disagrees with itself. `--json` gives an agent the same facts.
3. **A workflow publishes the status to one issue.** `.github/workflows/roadmap-status.yml`
   runs every half hour and on issue events, and rewrites the one open issue labelled
   `roadmap-status`. It uses its own token with `issues: write`, installs nothing and starts
   from no pull request. The Health workflow watches it for a failure streak.
4. **The status is a view.** The command and the workflow never label, queue, close or reorder
   an issue. The `queued` label stays hand-picked ([ADR-0028](0028-dispatch-works-a-hand-picked-queue.md)).
   The status lists candidates for it and the maintainer chooses.
5. **A repository board shows the same issues by status.** The maintainer keeps a saved board
   view grouped by issue status. GitHub moves the status when a pull request is linked or
   marked ready, and agents set it otherwise. The board holds no state of its own.
6. **Missing input fails.** No open root issue, two root issues, a root with no sub-issues, a
   list GitHub did not return, or a sub-issue from another repository each stop the run with
   exit status 2 and leave the published status as it was. An empty lane is printed as empty
   only when GitHub listed it as empty.

## Consequences

- A session that slices a roadmap issue files the slices as sub-issues of that issue, not of
  the roadmap issue. The `stray-root-child` drift check lists a slice filed in the wrong place.
- The drift checks are the upkeep contract. An agent session that finds a line under "Drift"
  for work it owns fixes the tracker, and a line that stays is visible to the maintainer.
- GitHub sends no event for a sub-issue added or reordered or for a dependency change, and
  the workflow takes no pull request event. Those changes reach the status within half an hour.
- Each issue the status names gets one cross-reference entry on its timeline, the first time it
  is named. Rewrites that name it again add nothing.
- Issue statuses and repository boards are a public preview. If GitHub withdraws them, the
  board goes and "In flight" falls back to open pull requests alone. The tree, the command and
  the status issue do not depend on the preview.
- The workflow rewrites the status issue and no other, though its token's `issues: write`
  permission covers every issue. Pinning the status issue is a one-time step the maintainer
  takes by hand.

## Review

Review this after eight weeks, by ADR-0029's test. Keep the workflow only if the maintainer
used the status issue or the board to decide what to work on, and the upkeep of the tree did
not cost more than the reading it saved. Remove a drift check that never led to a fix.
