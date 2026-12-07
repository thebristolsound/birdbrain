---
name: waves
description: Chunk a large body of work into waves of parallel agent sessions and kick each wave off. Use when the maintainer asks to chunk, wave or batch a set of tickets, a roadmap item or a goal too large for one pull request, or says to start the next wave.
---

# waves

A **wave** is a set of tickets whose files do not overlap, worked in parallel by one ultracode
session, every branch cut from `origin/main`. Wave N+1 starts when the maintainer has merged wave N.
The plan lives in its tracking issue (`docs/agents/issue-tracker.md`, "Working plans"), so any
session can start the next wave from the issue alone.

The session that plans is the **planner**; the session that runs one wave is the **wave
session**. Invoking this skill is the maintainer's request to start a wave session for each
wave they give the go on, and for that session to run Workflows.

## 1. Find the plan

Read the tracking issue the maintainer named. When its body already holds a wave table, take
the first wave whose rows are not all merged or dropped. A session can die between opening a
pull request and recording it, so first search for a pull request, open or merged, that names
each of that wave's tickets on line 1, and write any you find into its row. Then go to step 5
when every row says `failed` or names a pull request with a reviewer verdict at its head.
Otherwise go to step 4 and run only what each remaining row lacks: the implementer for a row
with no pull request, the review for a pull request with no verdict at head. When they gave a
goal with no issue, file one labelled `plan` and use it; the label grants no dispatch authority (ADR-0065). Done
when you hold one issue number and know which step comes next.

## 2. Slice

Turn the goal into tickets, each one pull request an implementer can finish alone. An open
issue too large for that becomes several tickets, named by its number and a slice. For each
ticket, read the code it will change and list the files, marking the blocking-tier ones
(`docs/specs/2026-07-31-evidence-affecting-paths-assessment.md`). A ticket that needs a product
ruling stays out of every wave and goes in the plan's open questions, and so does an issue
labelled `process` (ADR-0028). Done when every ticket has acceptance criteria and a file list
drawn from the code, not from its title.

## 3. Order into waves and write the plan

Put two tickets in the same wave only when their file lists share no file. Put a ticket after
every ticket it builds on, shared foundations first. A wave holds at most five tickets.

Write the plan into the tracking issue body:

- The completion test for the whole plan.
- One table: wave, ticket, title, blocking-tier files, starts when.
- Open questions, each restated in full.
- The model and effort for implementers and for reviewers.

Then ask the maintainer for the go on wave 1 with `AskUserQuestion`, giving the ticket count
per wave and the number of merge rounds. Done when the issue body holds the plan and the
maintainer has answered.

## 4. Run one wave

File a sub-issue of the tracking issue for each ticket in this wave that has no issue of its
own, carrying the implementer's intake bar: acceptance criteria, a named verification path and
starting files. Later waves get theirs when they start, because a merged wave reshapes them.

Then start the wave session: a new top-level session of the harness, in a worktree of its own
cut from `origin/main`, whose prompt begins with the word `ultracode` and gives the tracking
issue number, the wave number and this skill's name. That word turns ultracode on there, so the
wave session runs Workflows at full depth; a planner cannot turn it on for itself. In a harness
that cannot start a session, print that prompt for the maintainer to paste. The planner's turn
ends once the wave session is started and its link is in the tracking issue. A wave of one
ticket that changes no blocking-tier file is too small for this: the planner runs the three
steps below itself, with one implementer and one reviewer.

A session whose prompt names a wave is that wave session: it starts no other, enters at
step 1, which sends it here, and files any sub-issue still missing. It runs the wave with the harness's
Workflow tool, after loading its `workflow-authoring` skill, and spends ultracode's depth on
the Review step: each pull request that changes a blocking-tier file gets independent
reviewers that each try to refute the change, where a plain run gives it one. In a harness
without the Workflow tool, spawn the same agents with the Agent tool:

1. **Implement.** One `birdbrain-implementer` per ticket in worktree isolation. Tell each in
   its prompt that it runs ad hoc with no dispatcher, so it opens its own draft pull request
   with the maintainer's `gh` and labels it `agent-authored`; an implementer not told so
   pushes a branch and opens nothing. Each ends on that pull request, with a green
   `pnpm preflight` block at head and its ticket on line 1.
2. **Review.** One `birdbrain-reviewer` pre-pass per pull request at its head, one reviewer at
   a time. A pull request that changes a blocking-tier file also gets one `sol-loop` round, so
   a second model family reads it; a session without that skill says in the hand-over that
   the round did not run.
3. **Fix.** Sort each finding by the table in `.claude/skills/ship-unit/SKILL.md`, "Sorting a
   finding". A pull request with a must-fix finding gets one fix push and one more reviewer
   round, which is a delta pass only when the fix changed no executable line. A finding still
   open after that goes to the maintainer in the hand-over.

A ticket whose implementer fails keeps its row, marked `failed` with why. Every ticket that
builds on it waits, in whatever wave it sits, until the failed ticket is retried and merged or
the maintainer replans. The maintainer retries one at the hand-over by clearing its `failed`
mark, which sends the row back through this step. Done when every ticket in the wave has a pull request with a verdict
at head, or a `failed` row.

## 5. Hand over

The wave session hands over its own wave. Update the tracking issue: each row gets its pull request and verdict, and the next action
names the wave that starts after these merge. Then ask the maintainer with `AskUserQuestion`:
each pull request link, its head sha, its verdict, each finding left open, and which pull
requests to merge. Merging stays with the maintainer. Done when they have answered and the
issue body matches the answer.

## 6. Next wave

Start it on the maintainer's go, once every row of the previous wave is merged, dropped by
the maintainer, or `failed`. Before step 4, read each remaining ticket's file list against
`origin/main`: a merged wave moves files, and a ticket whose files now overlap another's moves
to a later wave. So does a ticket that builds on a `failed` or unmerged one. Done when
the plan's completion test holds, and the tracking issue says so.
