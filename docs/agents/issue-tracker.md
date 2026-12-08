# Issue tracker: GitHub

Issues and PRDs for this repo live as GitHub issues in `thebristolsound/birdbrain`. Use the `gh` CLI for all operations.

## Conventions

- **Create an issue**: `gh issue create --title "..." --body "..."`. Use a heredoc for multi-line bodies.
- **Read an issue**: `gh issue view <number> --comments`, filtering comments by `jq` and also fetching labels.
- **List issues**: `gh issue list --state open --json number,title,body,labels,comments --jq '[.[] | {number, title, body, labels: [.labels[].name], comments: [.comments[].body]}]'` with appropriate `--label` and `--state` filters.
- **Comment on an issue**: `gh issue comment <number> --body "..."`
- **Apply / remove labels**: `gh issue edit <number> --add-label "..."` / `--remove-label "..."`
- **Close**: `gh issue close <number> --comment "..."`

Infer the repo from `git remote -v` — `gh` does this automatically when run inside a clone.

## Working plans

Use the existing tracking issue as the plan. Apply `plan` and keep the steps, completion criteria,
and next action in its body. Use sub-issues for slices you track independently. Link the issue from
each implementing pull request and update the plan before handing work to another person or session.
Keep scratch drafts outside the worktree, and move accepted decisions into a spec or ADR.

The `plan` label exempts the issue from the stale-issue workflow. It grants no dispatch authority.
See [ADR-0065](../adr/0065-keep-working-plans-in-github-issues.md).

## The roadmap

The delivery roadmap is a tree of sub-issues
([ADR-0066](../adr/0066-the-roadmap-is-a-tree-of-sub-issues-and-its-status-is-computed.md)). One
open issue carries `roadmap:root`. Its sub-issues, in order, are the programmes
(`roadmap:programme`) and the standing lanes (`roadmap:lane`), and their sub-issues, in order,
are the work.

- **Read the state**: `pnpm roadmap` prints what waits on the maintainer, what is in flight,
  what comes next in each lane, and the drift checks. `pnpm roadmap --json` prints the same
  facts for a script. The open issue labelled `roadmap-status` holds the last published copy.
- **Put work on the roadmap**: add it as a sub-issue of its programme or lane with
  `gh api --method POST repos/<owner>/<repo>/issues/<parent>/sub_issues -F sub_issue_id=<db-id>`,
  where `<db-id>` is the issue's numeric database id, as under "Wayfinding operations". File a
  slice of a roadmap issue under that issue, never under the roadmap issue.
- **Change the order**: move a sub-issue with
  `gh api --method PATCH repos/<owner>/<repo>/issues/<parent>/sub_issues/priority -F sub_issue_id=<db-id> -F after_id=<db-id>`
  (or `before_id`). Programme order is the maintainer's to change.
- **Record a dependency**: add a native "blocked by" link, as under "Wayfinding operations".
- **Fix drift**: when the status lists an issue you own under "Drift", fix the tracker so the
  line goes. The command never changes an issue, and it never applies `queued`.

## Pull requests as a triage surface

**PRs as a request surface: no.** _(Set to `yes` if this repo treats external PRs as feature requests; `/triage` reads this flag.)_

When set to `yes`, PRs run through the same labels and states as issues, using the `gh pr` equivalents:

- **Read a PR**: `gh pr view <number> --comments` and `gh pr diff <number>` for the diff.
- **List external PRs for triage**: `gh pr list --state open --json number,title,body,labels,author,authorAssociation,comments` then keep only `authorAssociation` of `CONTRIBUTOR`, `FIRST_TIME_CONTRIBUTOR`, or `NONE` (drop `OWNER`/`MEMBER`/`COLLABORATOR`).
- **Comment / label / close**: `gh pr comment`, `gh pr edit --add-label`/`--remove-label`, `gh pr close`.

GitHub shares one number space across issues and PRs, so a bare `#42` may be either — resolve with `gh pr view 42` and fall back to `gh issue view 42`.

## Severity of a findings list

If the issue carries a findings table (a `Sev` column, the shape a review pass files), or its severity is in question, run the `jev-severity` skill (`.claude/skills/jev-severity/SKILL.md`) before recommending a state. It buckets every finding into blocking, should-fix and polish with Jev and lists where that differs from the author. The `evidence-affecting` call stays with the human triaging.

## When a skill says "publish to the issue tracker"

Create a GitHub issue.

## When a skill says "fetch the relevant ticket"

Run `gh issue view <number> --comments`.

## Wayfinding operations

Used by `/wayfinder`. The **map** is a single issue with **child** issues as tickets.

- **Map**: a single issue labelled `wayfinder:map`, holding the Notes / Decisions-so-far / Fog body. `gh issue create --label wayfinder:map`.
- **Child ticket**: an issue linked to the map as a GitHub sub-issue (`gh api` on the sub-issues endpoint). Where sub-issues aren't enabled, add the child to a task list in the map body and put `Part of #<map>` at the top of the child body. Labels: `wayfinder:<type>` (`research`/`prototype`/`grilling`/`task`). Once claimed, the ticket is assigned to the driving dev.
- **Blocking**: GitHub's **native issue dependencies** — the canonical, UI-visible representation. Add an edge with `gh api --method POST repos/<owner>/<repo>/issues/<child>/dependencies/blocked_by -F issue_id=<blocker-db-id>`, where `<blocker-db-id>` is the blocker's numeric **database id** (`gh api repos/<owner>/<repo>/issues/<n> --jq .id`, _not_ the `#number` or `node_id`). GitHub reports `issue_dependencies_summary.blocked_by` (open blockers only — the live gate). Where dependencies aren't available, fall back to a `Blocked by: #<n>, #<n>` line at the top of the child body. A ticket is unblocked when every blocker is closed.
- **Frontier query**: list the map's open children (`gh issue list --state open`, scoped to the map's sub-issues / task list), drop any with an open blocker (`issue_dependencies_summary.blocked_by > 0`, or an open issue in the `Blocked by` line) or an assignee; first in map order wins.
- **Claim**: `gh issue edit <n> --add-assignee @me` — the session's first write.
- **Resolve**: `gh issue comment <n> --body "<answer>"`, then `gh issue close <n>`, then append a context pointer (gist + link) to the map's Decisions-so-far.
