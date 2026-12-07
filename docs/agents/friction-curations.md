# Curation of friction notes

Each curation of the friction notes on issue 1822, newest first
([ADR-0050](../adr/0050-agents-leave-friction-notes-for-human-curation.md),
[ADR-0062](../adr/0062-a-weekly-task-drafts-the-friction-fixes.md)). The `curate-friction` skill
adds a row and moves the marker in the same pull request as its fixes, so a curation that does not
merge leaves the notes to be read again. `notes.mjs` reads the marker; keep its form.

<!-- notes through 2026-12-07T10:29:50Z -->

| Curated | Notes through | Pull request | Fixed | Left open |
| :-- | :-- | :-- | :-- | :-- |
| 2026-12-07 | 2026-12-07T10:29:50Z | branch `friction/2026-12-07` | Preflight runs past the ten-minute foreground limit; the probe report is hard to find in its job log | `RUN_URL` and `TARGET_PR` leak from review and dispatch jobs into unit tests; the mutation probe does not change string, condition or table-row edits; the probe report names the merge commit; whether a fix round and its pre-pass share a dispatch cycle; no recipe for seeding app state in `run-birdbrain`; an escaped invisible character lands raw through the edit tool; no command prints one verification guide block; the PR body hook refused a comment post (not reproduced) |
| 2026-11-03 | 2026-11-04T05:44:04Z | 2058 | Nine themes in issue 2057 | Single occurrences listed in issue 2057 |
