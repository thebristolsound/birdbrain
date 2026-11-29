# OSINT tool adapter review handoff

**Status:** active, [pull request #2300](https://github.com/thebristolsound/birdbrain/pull/2300)

## Saved checkpoint

Published head `a41ff9b85e60fc3c3653742d56811475a845e9d1` passed local preflight. The
[design](../specs/2026-11-28-osint-tool-adapter-design.md), ADR-0061, and five report fixtures
are under review. The package folder contains fixtures. Implementation starts through
[issue #2299](https://github.com/thebristolsound/birdbrain/issues/2299) after the design merges.

The [per-finding replies](https://github.com/thebristolsound/birdbrain/pull/2300#issuecomment-7264676113)
record the corrections at that head. Automated fixture tests remain in #2299.

This file records the authoring checkpoint. Publishing and checks can complete after its
commit, so read the live PR before treating the remaining actions as current status.

## Completed design corrections

- The draft defines the signed-size rule, final line terminators, the accepted baseline,
  the attachment scope of the notice, bounded reader call paths, and the shared result type.
- The draft distinguishes a database-size-only edit from real file growth, names the recorder's
  read-only dependencies, requires orphan cleanup to protect signed outputs, and pins profile
  addresses in the known-answer checks.

## Remaining actions at authoring time

- Resolve the size-skip product question below and record the ruling.
- Run full verification at the corrected head, then publish it, update #2299, and reply to the
  review findings. Read back the live bodies before treating those writes as complete.
- Continue watching checks and reviews. Merge remains with the maintainer.

## Resume

After recording the product ruling and committing the correction, the next command from the
repository root is

```bash
BIRDBRAIN_TEST_SYSTEM_SHARP=1 mise exec -- pnpm preflight
```

If a report already exists for the current head, inspect it before repeating verification.
Read the live PR and issue before changing their bodies. Preserve the scope split in the
design. Automated fixture tests belong to the first implementation issue.

## Open questions

The first two product questions were answered on 2026-11-29. The
[approval record](https://github.com/thebristolsound/birdbrain/issues/2299#issuecomment-7263596197)
names those choices. The later
[notice ruling](https://github.com/thebristolsound/birdbrain/issues/2299#issuecomment-7264219866)
records the choice to show an inspection-failure notice for an unclassified verification
failure while preserving the committed file.

One question remains: when an attachment's verified signed size exceeds the 32 MB report limit,
should the successful commit show "File committed; too large for automatic report reading",
or stay quiet and log the skip? The earlier rulings do not decide this case.
Later implementation work requires its own review of the evidence path.
