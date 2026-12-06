---
name: waves
description: Chunk a large body of work into waves of parallel agent sessions and kick each wave off. Use when the maintainer asks to chunk, wave or batch a set of tickets, a roadmap item or a goal too large for one pull request, or says to start the next wave.
---

# waves

A **wave** is a set of tickets whose files do not overlap, worked in parallel by one Workflow
run, every branch cut from `origin/main`. Wave N+1 starts when the maintainer has merged wave N.
The plan lives in its tracking issue (`docs/agents/issue-tracker.md`, "Working plans"), so any
session can start the next wave from the issue alone.

Invoking this skill is the maintainer's request to run a Workflow for each wave they start.

## 1. Find the plan

Read the tracking issue the maintainer named. When its body already holds a wave table, take
the first wave whose rows are not all merged or dropped: go to step 5 when its rows already
name pull requests, and to step 4 when they name none. When they gave a goal with no issue,
file one labelled `plan` and use it; the label grants no dispatch authority (ADR-0065). Done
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
Then run the wave with the harness's Workflow tool, after loading its `workflow-authoring`
skill; in a harness without that tool, spawn the same agents with the Agent tool:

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

A ticket whose implementer fails leaves the wave; its row says why. Done when every ticket in
the wave has a pull request with a verdict at head, or a row saying why it has none.

## 5. Hand over

Update the tracking issue: each row gets its pull request and verdict, and the next action
names the wave that starts after these merge. Then ask the maintainer with `AskUserQuestion`:
each pull request link, its head sha, its verdict, each finding left open, and which pull
requests to merge. Merging stays with the maintainer. Done when they have answered and the
issue body matches the answer.

## 6. Next wave

Start it on the maintainer's go, once every pull request of the previous wave is merged or
the maintainer dropped it. Before step 4, read each remaining ticket's file list against `origin/main`: a merged wave
moves files, and a ticket whose files now overlap another's moves to a later wave. Done when
the plan's completion test holds, and the tracking issue says so.
