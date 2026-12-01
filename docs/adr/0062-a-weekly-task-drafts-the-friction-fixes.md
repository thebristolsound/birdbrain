# A weekly task drafts the friction fixes

**Status:** Accepted

**Date:** 2026-11-30

Amends [ADR-0050](0050-agents-leave-friction-notes-for-human-curation.md), rules 4 and 5. New
automation under [ADR-0029](0029-measure-before-expanding-agent-automation.md): the maintainer
asked for it on 2026-11-30
([record](https://github.com/thebristolsound/birdbrain/issues/2057#issuecomment-7282862131)).

## Context

ADR-0050 has the maintainer run a curation each week. The first one is issue #2057, fixed in #2058.
Many of the causes it lists are one-line defects that every run pays for again until someone fixes
them, and a curation that waits for the maintainer to start it leaves them in place.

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
   write the fix. The change to rule 5 is that notes are grouped by cause, and a theme is fixed,
   already fixed or left open: the task writes no `docs/agents/crib-notes.md` entry, and rule 5's
   limits on that file apply to one the maintainer starts by hand.
4. **The scope is a list a script checks.** `scope.mjs` allows agent files, skills, hooks,
   `docs/agents/`, two setup scripts and two named test files, at most 20 files. It refuses
   everything under `.github/`, the merge skill, the scripts of `post-pr-body` (the label merge runs
   them), the label guard, the settings file, `src/`, ADRs, and the skill itself. A theme outside
   the scope is reported and left open.
5. **The limits are counts.** One run a week, one open curation pull request of the
   maintainer account in this repository at a time, no
   subagent, and one fix round. A run that finds a curation pull request open changes nothing,
   and a fix the maintainer declined by closing one is not drafted again.
   ADR-0029 says an exhausted budget must not give the same task a fresh allocation on the next
   scheduled run, so `run-lock.mjs` holds every later run after one that did not finish, until the
   maintainer deletes its file. No cap in money is set on the task. ADR-0029 asks for verified
   spending limits, so merging this decision accepts counts in their place.
6. **The ledger is the marker.** `docs/agents/friction-curations.md` records what each merged
   curation fixed and left open, and the time through which it read. The marker moves in the pull request
   that carries the fixes.

## Consequences

- The maintainer reviews one more pull request in a week that has a recurring cause. It costs a
  session, a preflight and at least one review fleet run.
- The task runs under the maintainer's account, for which `merge-gate` asks for no reviewer
  pre-pass and, for release-credential files, no sign-off at head. The hand-over names both.
  `review/fleet` reads every head (ADR-0057), and the maintainer merges.
- Agents that read untrusted text write the notes. `notes.mjs` takes only the machine account's
  comments, and the skill treats a note's fix as a suggestion to confirm.
- The session holds the maintainer's own GitHub rights, and nothing outside it enforces these rules.
  The instructions, the lock and `scope.mjs` bind a session that follows them. They are no barrier
  to one that does not: no required check runs `scope.mjs`. The maintainer accepts that by merging.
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
