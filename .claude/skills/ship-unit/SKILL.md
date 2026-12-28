---
name: ship-unit
description: Take one change in this repository from a branch to a pull request that is ready to merge, while the maintainer is away, and hand the merge decision to them. Use when the maintainer's own `full-send` skill, which is kept outside this repository, is invoked here, or when asked to ship, land or own a change through its merge.
---

# ship-unit

The maintainer is not watching. You own the change until its pull request is ready to merge,
and a question reaches them only through `AskUserQuestion`. Merging stays a human act
(ADR-0017): the maintainer decides each merge, and step 6 is where you ask. Each step ends on a
state you can read; start the next step when that state holds.

This skill is for a session the maintainer started and handed one change to. A job working a
`ready-for-agent` issue unattended, or one a dispatcher spawned, follows
`docs/agents/background-jobs.md` instead: it opens a draft, or hands off to the dispatcher.

## Steps

1. **Branch.** Work on a branch cut from `origin/main`, in a worktree of its own
   (`docs/agents/worktrees.md`). Done when `pnpm check --dry-run` prints a plan there.
2. **Pin, when a changed file is blocking tier**
   (`docs/specs/2026-07-31-evidence-affecting-paths-assessment.md`). Before the change, commit a
   known-answer test that passes on the unchanged source. Done when that commit exists; from
   then on its expected values stay as committed.
3. **Change and prove.** Run `pnpm check` between edits. When the change is complete, and it
   edits more than docs or tests, commit it and run `/simplify` once on the branch's diff; in a
   session without that skill, skip the pass and say in step 6 that it did not run. `git diff`
   then shows the pass's edits alone. Keep those that fall on lines the change added or edited
   (`git diff origin/main...HEAD`) outside blocking-tier files, and revert the rest. Run
   `pnpm check` again and commit what you kept. Proof is something you observed in this
   session, after that pass. For
   behaviour the app shows, that is the running app (`run-birdbrain`); for a
   change to what a Capture writes, it is that skill's `capture-proof.mjs` against a build of
   `origin/main`. Done when every changed behaviour has an observation you can quote.
4. **Open.** Run `pnpm preflight` at head, write the description (`post-pr-body`), push, open
   the pull request non-draft, and label it (`docs/agents/background-jobs.md`, "Label it").
   Non-draft, because step 6 hands it to the maintainer to merge. Done when the description's
   Verification block names the pushed head.
5. **Review.** Spawn one `birdbrain-reviewer` in the foreground on the pull request at its
   head. When the change touches a blocking-tier file, also run one `sol-loop` round, so a
   second model family reads it (ADR-0057, amended 2026-12-06); without that skill, say in
   step 6 that the round did not run. Codex reads the non-draft pull request by itself, and
   `merge-gate` needs its review of the head (`docs/agents/background-jobs.md`, "The second-family
   review"). Wait for CI and for Codex with the harness's pull request watcher, and for `review/fleet` only on a pull request that carries
   `review:fleet` while the fleet is on. Then sort every finding by the table below; a fix push
   gets one more reviewer round, a delta pass only when it changed no executable line. Done when the reviewer has a verdict
   at head, every required check, `merge-gate` included, is green at head, and each finding
   has its row in the description's Review findings section and, when it came on a thread, its
   reply there, and each Codex P0 or P1 thread is resolved. While the hourly light review is on, the machine account may also post a
   `Depth: light` verdict on the pull request (ADR-0046): it is advisory, and its findings go
   through the same table. The
   `evidence-affecting` label gates nothing (ADR-0064), so no label holds `merge-gate` here.
6. **Hand over.** Ask the maintainer with `AskUserQuestion`: the link, the head sha, what you
   proved, and what is still theirs. On a pull request that changes a release-credential file
   (below) that is also their approving review or their `approved` label at head (ADR-0041,
   ADR-0048), which `merge-gate` does not ask of their account; on every pull request it is
   the merge. Say which review the pull request had, the reviewer's verdict at head, and
   name both conditions `merge-gate` did not apply. It drops two for a pull request opened
   under the maintainer's account, on the premise that the maintainer watched the session, and
   nobody watched this one. It asked for no `agent/pre-pass` status, so the reviewer's verdict
   gates nothing. And no sign-off at head was required for
   a change to a file that reaches the release credentials, which is every file under
   `.github/workflows/` and `.github/scripts/release/` (ADR-0048): list each such file the
   pull request changes, or say that it changes none. Done when they have answered.
7. **Act on the answer, at the head the question named.** Read the head again before each
   act; a new head voids the answer, so ask again. When the answer tells you to apply
   `approved`, use the override `.claude/hooks/guard-maintainer-labels.sh` documents for a
   label the maintainer asked for, then read the head once more: if it moved while you
   applied the label, remove the label and ask again. When it tells you to merge, run
   `.claude/skills/merge-pr/scripts/merge.sh <n> --admin` once `merge-gate` and every required
   check are green; the `merge-pr` skill says what the script checks first. When the script
   refuses, or the session cannot run it (`docs/agents/github-access.md`), report its output
   and leave the merge to the maintainer. When they keep either act for themselves, do nothing
   more. Done when the answer is carried out, or the pull request waits on the maintainer alone.
8. **Report.** The link, the merge commit when there is one, the proof, each decision you took
   for the maintainer, and each finding you left in place. Done when the report holds all five.

## A new head is expensive

Every push costs a full `pnpm preflight`, a review round, and on a pull request that
changes a release-credential file a new approval. Spend heads on purpose:

- **A pushed branch only gains commits.** Answer a finding with a new commit, and leave
  rebasing and amending to the time before the first push.
- **One push per review round.** Collect every fix the round calls for, commit them, run one
  preflight, push once.
- **Merge `origin/main` in on a signal** (ADR-0021): GitHub reports a conflict, or a required
  check needs the merged tree. Use `git merge --no-commit --no-ff origin/main` and a
  `chore(merge): ...` commit. When the diff against `main` is unchanged, push the merge and
  wait for the required checks at the new head. Once they are green, `pnpm preflight --carry`
  writes the block for that head without a run (ADR-0021 makes the green checks the
  precondition, because nothing ran on the merged tree locally); then update the description.
  The implementer's stop hook takes no carried block, and that agent does not run this skill.
- **The description is edited in place.** A wrong sentence in it needs a `PATCH` of the body,
  never a push.
- **Another open pull request that edits the same files** can leave the second to land in
  conflict. It then needs `main` merged in, and with the new head a new approval. Name the
  other pull request in the hand-over question.

## Sorting a finding

This table is the one place that decides what a review finding gets (ADR-0060). The implementer
and the dispatch skill sort findings by it too, so change the rule here; the row shape and its
reason names are the `post-pr-body` skill's.

| Finding | What it gets |
| --- | --- |
| Must-fix: a blocking finding the other model family confirmed (the one that fails `review/fleet`), a required check that fails, a `blocking` or `gate` finding in a `request changes` pre-pass, an evidence-gate finding, a Codex P0 or P1 finding you confirmed in the code, or a request the maintainer wrote | A fix and a new head. On a pull request that carries `review:fleet`, ask the maintainer to take the label off first, because each push under it starts another fleet review (ADR-0057). |
| Non-blocking, a behaviour bug you reproduced or traced, in a file the change already edits and inside its scope, or a missing test for a branch the change adds | A fix in a push that a must-fix finding already forces. With no such push, a `needs its own push` row. |
| Non-blocking, about wording, style or the strength of a test | A `test or style only` row. Never a push. |
| Must-fix, left unfixed when the PR is parked for the maintainer | A `needs its own push` row. The maintainer decides the next push. |
| Against the description | An edit of the description, which runs `merge-gate` and not the review fleet. |
| Outside the change | An `out of scope` row; an issue only under the rule in `CLAUDE.md`, "Issue tracker", which makes it a `filed as #N` row. |

A row is a line in the description's `## Review findings` section, in the shape the
`post-pr-body` skill gives. Every finding gets one, taken or not. A finding that came on a
thread also gets a reply there, written from the same disposition; the review fleet's own
findings have no thread.

- **A round with no must-fix finding pushes nothing.** Edit the description and reply
  on the threads; neither starts a review fleet round.
- **The reviewer's severity stands.** You may dispute a finding, as a `disputed` row citing the
  `file:line` at head that shows it is wrong. You may not relabel it as something smaller. A Codex
  P0 or P1 finding you dispute gets that citation as its reply, and then you resolve the thread
  (ADR-0067).
- **A gate no push of yours will clear goes to the maintainer.** A must-fix finding you dispute,
  or a `review/fleet` failure you can answer only in the description, leaves the gate red: say
  so in the hand-over (dispatch parks the PR for the maintainer instead).
- **A user-visible or evidence-affecting finding that is not taken is filed** under the rule in
  `CLAUDE.md`, "Issue tracker", within its two per PR, and its row says `filed as #N`. Past
  those two it stays a row with its other reason.

A reviewer's reply to a wording fix is new wording to review. The table is what ends that loop.

## When to ask

Ask with `AskUserQuestion`, and put everything the answer needs in the question:

- The hand-over in step 6.
- A required check that only something outside this pull request can turn green.
- Everything `CLAUDE.md` lists after "Still ask for" under "Interactive sessions: standing
  approvals". An absent maintainer waives none of it.

Decide the rest yourself, on a repository document, an ADR or an existing pattern, and list
each decision in the report.
