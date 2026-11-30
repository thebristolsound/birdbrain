# OSINT tool adapter review handoff

**Status:** active, [pull request #2300](https://github.com/thebristolsound/birdbrain/pull/2300)

## Saved checkpoint

Published head `a2b2824b8f4852839af9d5f93245f166c7022b1f` passed local preflight. The
[design](../specs/2026-11-28-osint-tool-adapter-design.md), ADR-0061, and five report fixtures
are under review. The package folder contains fixtures. Implementation starts through
[issue #2299](https://github.com/thebristolsound/birdbrain/issues/2299) after the design merges.

The [per-finding replies](https://github.com/thebristolsound/birdbrain/pull/2300#issuecomment-7266694766)
record the corrections at that head. Automated fixture tests remain in #2299.

This file records the authoring checkpoint. Publishing and checks can complete after its
commit, so read the live PR before treating the remaining actions as current status.

## Completed design corrections

- The draft defines the signed-size rule, final line terminators, the accepted baseline,
  the attachment scope of the notice, bounded reader call paths, and the shared result type.
- The draft distinguishes a database-size-only edit from real file growth, lists the files
  the recorder calls without editing, requires orphan cleanup to protect signed outputs,
  and pins profile addresses in the known-answer checks.
- The maintainer chose a visible size-skip notice. The draft records the ruling and its
  acceptance check; no product question remains open.
- The draft requires platform-specific persistence before signing, qualifies the quiet
  non-report rule, names every listed dependency as blocking-tier, includes size-skip results
  and cleanup in the second step, and pins literal byte/kept-record boundaries.
- Windows synchronizes the final file without attempting a directory fsync. Real anchoring
  must pass on all shipped platforms. Export automatically restores missing rows before file
  collection, and rollback/removal retain that unsigned recovery and cleanup protection.
  The corrections summary lists these agent choices separately from maintainer approvals.
- Recovery binds parent and Derivation to the same owning chain and import lineage, including
  valid post-import readings with a different historical signer. Export completes asynchronous
  recovery before its final synchronous rows, snapshots, report-output checks and export
  append. Planned checks require export-entry continuity across intervening writes and reject
  an await at either final boundary, including sync writers that bypass the slot.
  Existing form-specific export refusals and failure reporting remain. The shared slot is
  not held through all capture verification or burn-in; per-reading recovery still shares it.
- Maigret requires nested Claimed status. Platform integration must pass before the second
  step merges, and cut-point tests check synchronization order before append.
- Planned mapping tests use distinct decoy fields and conflicting HTTP status codes.
  Sherlock checks pin each of its five statuses and case-sensitive near-miss refusals.
- Mapped values in kept records must be nonblank strings; planned refusals cover damaged
  values, missing fields and wrong CSV widths. The upload description names the 200 MiB cap.

## Remaining actions at authoring time

- Run full verification at the corrected head, then publish it, update #2299, and reply to the
  review findings. Read back the live bodies before treating those writes as complete.
- Continue watching checks and reviews. Merge remains with the maintainer.

## Resume

After committing the correction, the next command from the repository root is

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

The [size-skip ruling](https://github.com/thebristolsound/birdbrain/issues/2299#issuecomment-7265114356)
records the later choice to show "File committed; too large for automatic report reading"
when an attachment exceeds the report limit. No product question remains open here.
Later implementation work requires its own review of the evidence path.
