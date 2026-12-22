# Curation of friction notes

Each curation of the friction notes on issue 1822, newest first
([ADR-0050](../adr/0050-agents-leave-friction-notes-for-human-curation.md),
[ADR-0062](../adr/0062-a-weekly-task-drafts-the-friction-fixes.md)). The `curate-friction` skill
adds a row and moves the marker in the same pull request as its fixes, so a curation that does not
merge leaves the notes to be read again. `notes.mjs` reads the marker; keep its form.

<!-- notes through 2026-12-22T14:28:34Z -->

| Curated | Notes through | Pull request | Fixed | Left open |
| :-- | :-- | :-- | :-- | :-- |
| 2026-12-22 | 2026-12-22T14:28:34Z | branch `friction/2026-12-22` | The documented preflight and coverage commands fail in a dispatch job that exports `RUN_URL`; no fallback is named when the shell tool has no background option, and the reviewer's coverage run outlasts the ten-minute limit; the key for a reply to a test-pass finding is not stated; a comment built or posted in one command with another write or a `pulls/<n>` read is refused | `tests/mergeGateStatus.test.ts` passes `RUN_URL` to the merge gate script; the PR body hook reads any `pulls/<n>` in a command as a body write; the merge script counts check runs a later run at the same head replaced; a finished required check that still reads as in progress holds a merge; a review bot summary with no findings starts a paid cycle; the mutation probe finds no site in code held in a string or read from disk, lacks string and dropped-condition edits, and stops at its time budget; the probe report names the merge commit and not what it mutated or reverted; whether a pull request opened in a cycle gets its pre-pass in that cycle; the extension screenshot route needs a sandbox tool the runner lacks and forces the dark theme; the isolation guard refuses ordinary single commands; whether a read-only review tree is detached |
| 2026-12-07 | 2026-12-07T10:29:50Z | branch `friction/2026-12-07` | Preflight runs past the ten-minute foreground limit; the probe report is hard to find in its job log | `RUN_URL` and `TARGET_PR` leak from review and dispatch jobs into unit tests; the mutation probe does not change string, condition or table-row edits; the probe report names the merge commit; whether a fix round and its pre-pass share a dispatch cycle; no recipe for seeding app state in `run-birdbrain`; an escaped invisible character lands raw through the edit tool; no command prints one verification guide block; the PR body hook refused a comment post (not reproduced) |
| 2026-11-03 | 2026-11-04T05:44:04Z | 2058 | Nine themes in issue 2057 | Single occurrences listed in issue 2057 |
