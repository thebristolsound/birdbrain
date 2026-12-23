---
name: waves
description: Chunk a large body of work into waves of parallel agent sessions and kick each wave off. Use when the maintainer asks to chunk, wave or batch a set of tickets, a roadmap item or a goal too large for one pull request, or says to start the next wave.
---

# waves

A **wave** is a set of tickets whose files do not overlap, worked in parallel by one session,
every branch cut from `origin/main`. Wave N+1 starts when the maintainer has merged wave N.
The plan lives in its tracking issue (`docs/agents/issue-tracker.md`, "Working plans"), so any
session can start the next wave from the issue alone.

Two kinds of session use this skill, told apart by the first word of the prompt that started
them:

- A **wave session** was started with a prompt that begins with the word `ultracode` and names
  one tracking issue and one wave number. `ultracode` is the harness's opt-in for Workflows at
  full depth, and the word in a session's first prompt is what turns it on. A wave session
  runs step 1, then steps 4 and 5, for the wave its prompt names, and starts no other session.
- Every other session is a **planner**: it runs steps 1 to 3 and 6, starts a wave session
  for each wave the maintainer gives the go on, and runs a wave itself only under the small
  wave rule in step 4. A planner cannot turn `ultracode` on for itself, which is why the wave
  gets a session of its own.

Invoking this skill is the maintainer's request for both: the planner to start wave sessions,
and each wave session to run Workflows.

## 1. Find the plan

Read the tracking issue the maintainer named. A row is merged when GitHub says its pull
request is, whatever the row says: read each one's state and write `merged` into the row. A
planner whose issue body already holds a wave
table takes the first wave whose rows are not all merged, dropped or `failed`; when the
maintainer named a later wave, it says which wave it took and why. When the next action line
holds a running mark for that wave (step 4 says what one is), the
planner asks the maintainer whether that session is still running. On yes its turn ends. On
no it removes the running mark, leaves the rest of the line, and carries on.

A wave session takes the wave its prompt names. It stops and reports to the maintainer with
`AskUserQuestion`, running nothing, when an earlier wave has a row that is not merged, dropped
or `failed`, or when a ticket in its wave has no issue that meets the implementer's intake
bar; a ticket that builds on a `failed` or unmerged one stays out of its run. Past that
check, and unless the next action line says its wave was handed over, it makes sure the line
holds the running mark for its own wave, adding one beside any other wave's and replacing
only a mark for its own wave. A session with no link of its own writes "wave N running:
started by hand".

A session can die between opening a
pull request and recording it, so first search for a pull request, open or merged, that names
each of that wave's tickets on line 1, and write any you find into its row. A row is
**reviewed** when it records every review step 4 gives its pull request and no must-fix
finding still waits for its one fix push. Each reviewer's round must be recorded at the
current head. The `sol-loop` round is recorded once, at the head it read or as not run, and a
fix push does not reopen it. When every row is merged, dropped or `failed`, the wave is
finished: a planner goes to step 6, and a wave session says so and ends. When the rest are reviewed and the next action line
says the wave was handed over, the session tells the maintainer which pull requests wait on
their merge and its turn ends. When the rest are reviewed and the line does not say so, the
session runs step 5. Otherwise go to step 4, a planner by way of step 6's re-read when a wave
has merged since the plan was written. Step 4 runs
only what each remaining row lacks: the implementer for a row with no pull request, each
review the row does not record at head, the fix push for a must-fix finding. When they gave a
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
- A next action line, which names the wave that starts next and, while a wave runs, links its
  wave session.

Then ask the maintainer for the go on wave 1 with `AskUserQuestion`, giving the ticket count
per wave and the number of merge rounds. Done when the issue body holds the plan and the
maintainer has answered.

## 4. Run one wave

### The planner starts it

File a sub-issue for each ticket in this wave that has no issue of its own, under the issue it
slices, or under the tracking issue when it slices none (a slice filed under the roadmap issue
shows as drift, ADR-0066), carrying the implementer's intake bar: acceptance criteria, a named
verification path and starting files, and write each number into its row. Later waves get
theirs when they start, because a merged wave reshapes them.

A wave with one row left to run or review, whose ticket changes no blocking-tier file, is too
small for a session of its own. The planner removes any hand-over note for that wave from
the next action line, then runs the three steps under "The wave session runs it" with the
Agent tool, and step 5, itself.

For any other wave, start the wave session with the harness's tool for a new top-level session, asking it
for a worktree cut from `origin/main`. The prompt is one line: the word `ultracode`, then
"run wave N of #issue with the waves skill". Then write the wave's **running mark** into the
plan's next action line, in place of any hand-over note for that wave: "wave N running:" and
the session's link. In a harness that cannot start a session, print the prompt for the
maintainer to paste, and the mark reads "wave N running: prompt handed to the maintainer". A
pasted session with no link of its own leaves that mark as it is. Done when the next action
line holds the mark; the planner's turn ends there.

### The wave session runs it

Run the wave with the harness's Workflow tool, after loading its `workflow-authoring` skill;
in a harness without that tool, spawn the same agents with the Agent tool:

1. **Implement.** One `birdbrain-implementer` per ticket in worktree isolation. Tell each in
   its prompt that it runs ad hoc with no dispatcher, so it opens its own draft pull request
   with the maintainer's `gh` and labels it `agent-authored`; an implementer not told so
   pushes a branch and opens nothing. Each ends on that pull request, with a green
   `pnpm preflight` block at head and its ticket on line 1.
2. **Review.** Mark each pull request ready first, because Codex reads no draft and `merge-gate`
   needs its review (`docs/agents/background-jobs.md`, "The second-family review"). Its findings
   then arrive before the one fix push. One `birdbrain-reviewer` pre-pass per pull request at its head. A pull request
   that changes a blocking-tier file gets two, run independently and each told to refute the
   change, and one `sol-loop` round, so a second model family reads it; a session without that
   skill says in the hand-over that the round did not run. Write each review into the row as
   it returns: who read it, the head, the verdict; a `sol-loop` round that could not run is
   written as not run. The pull request's verdict at head is
   `request changes` when a reviewer says so, or when the session confirmed a `sol-loop`
   blocker in the code; a blocker it could not confirm goes to the hand-over as an open
   finding.
3. **Fix.** Sort each finding by the table in `.claude/skills/ship-unit/SKILL.md`, "Sorting a
   finding"; a `sol-loop` blocker the session confirmed in the code counts as must-fix, and so does a Codex P0
   or P1 finding it confirmed. Reply to each Codex P0 or P1 thread and resolve it. A pull
   request with a must-fix finding gets one fix push and one more round from each reviewer it
   had, with no second `sol-loop` round; the round is a delta pass only when the fix changed
   no executable line. Write the fix push into the row with its head, so a restarted
   session sees that the one push is spent. A finding still
   open after that goes to the maintainer in the hand-over.

A ticket whose implementer fails keeps its row, marked `failed` with why. Every ticket that
builds on it waits, in whatever wave it sits, until the failed ticket is retried and merged or
the maintainer replans. The maintainer retries one by clearing its `failed` mark; the next
planner they invoke finds that wave unfinished in step 1 and starts it under this step's
rules, the small wave rule included. Done when every ticket in the wave has a pull request with a verdict
and a Codex review at head, or a `failed` row.

## 5. Hand over

The session that ran the wave hands it over. Update the tracking issue: each row gets its pull request and verdict, and the next action
names the wave that starts after these merge. Then ask the maintainer with `AskUserQuestion`:
each pull request link, its head sha, its verdict, each finding left open, and which pull
requests to merge. Merging stays with the maintainer. Done when they have answered, the
issue body matches the answer, and the next action line holds, in place of the wave's
running mark, a note that wave N was handed over and when. A wave session then ends: its last message names its worktree
as ready for the `teardown` skill, which cannot close the tree it runs in, and the next wave
is a planner's to start.

## 6. Next wave

A planner starts it on the maintainer's go, once every row of the previous wave is merged,
dropped by the maintainer, or `failed`. Before step 4, read each remaining ticket's file list against
`origin/main`: a merged wave moves files, and a ticket whose files now overlap another's moves
to a later wave. So does a ticket that builds on a `failed` or unmerged one. Done when
the plan's completion test holds, and the tracking issue says so.
