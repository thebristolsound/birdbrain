# A weekly task drafts the friction fixes

**Status:** Accepted

**Date:** 2026-11-30

Amends [ADR-0050](0050-agents-leave-friction-notes-for-human-curation.md), rules 4 and 5. New
automation under [ADR-0029](0029-measure-before-expanding-agent-automation.md): the maintainer
asked for it on 2026-11-30
([record](https://github.com/thebristolsound/birdbrain/issues/2057#issuecomment-7282862131)).

## Context

ADR-0050 has the maintainer run a curation each week. Between its first capture on 2026-10-12 and
2026-11-30 one curation pull request merged, on 2026-11-04. In the 25 days after it the scheduled
runs left 173 notes, and the most frequent causes were one-line defects that each run paid for
again. One cause, a hook that read `--body-file x.md;` as a file named `x.md;`, was reported in 16
notes.

## Decision

1. **A weekly task runs the `curate-friction` skill.** It is a T3 Code scheduled task on the
   maintainer's machine, in a new thread each Monday. It uses the maintainer's own session and
   GitHub account. No workflow, stored credential or trigger is added to the repository.
2. **It drafts; the maintainer curates by reviewing.** The task groups the notes, confirms each
   recurring cause on `main`, and opens one pull request. The maintainer's decision to merge it is
   the human gate of ADR-0050, and ADR-0017 is unchanged. The maintainer can still run the skill by
   hand.
3. **Notes are still never work for the dispatcher.** No note becomes an issue or queued work. The
   change to ADR-0050 rule 4 is that a scheduled session, and not only an interactive one, may
   write the fix.
4. **The scope is a list a script checks.** `scope.mjs` allows agent files, skills, hooks,
   `docs/agents/` and named dispatch and setup scripts with their tests, at most 20 files. It
   refuses workflows, merge and label guards, the settings file, `src/`, ADRs and the skill itself.
   A theme outside the scope is reported and left open.
5. **The limits are counts.** One run a week, one open curation pull request at a time, no
   subagent, and one fix round. A run that finds a curation pull request open changes nothing, and
   a failed run is not retried before the next week, which is what ADR-0029 asks of an exhausted
   budget. T3 Code offers no spend cap for a task, so there is none in money.
6. **The ledger is the marker.** `docs/agents/friction-curations.md` records what each curation
   fixed and left open, and the time through which it read. The marker moves in the pull request
   that carries the fixes.

## Consequences

- The maintainer reviews one more pull request in a week that has a recurring cause. It costs a
  session, a preflight and at least one review fleet run.
- The task runs under the maintainer's account, for which `merge-gate` asks for no reviewer
  pre-pass. `review/fleet` reads every head (ADR-0057), and the maintainer merges.
- Notes are written by agents that read untrusted text. `notes.mjs` takes only the machine
  account's comments, the skill treats a note's fix as a suggestion to confirm, and a note cannot
  widen the scope list.
- The scope list bounds files, not meaning. A change inside an allowed skill could still weaken a
  rule. The skill forbids it, and the maintainer's review is what catches it.
- The machine must be on at the scheduled time for a run to start.
- To pause it, disable the task in T3 Code. Nothing in the repository depends on it.

## Alternatives rejected

- **A GitHub Actions workflow.** It needs the paid-run environment, the spend cap and a push by the
  machine account to files that instruct that same account.
- **Merging without the maintainer.** The change edits the instructions and checks of the agents
  that would approve it.
- **A reminder to run the curation by hand.** This is what ADR-0050 already asks for.
