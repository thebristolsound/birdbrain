# OSINT tool adapter review handoff

**Status:** active, [pull request #2300](https://github.com/thebristolsound/birdbrain/pull/2300)

## Saved checkpoint

Published head `6434b80f17f88a06e8e6ee62239a6134a00ab605` passed local preflight. The
[design](../specs/2026-11-28-osint-tool-adapter-design.md), ADR-0061, and five report fixtures
are under review. The package folder contains fixtures. Implementation starts through
[issue #2299](https://github.com/thebristolsound/birdbrain/issues/2299) after the design merges.

The corrections at that head received per-finding replies, linked in the PR description's
source index. Automated fixture tests remain in #2299.

This file records the authoring checkpoint. Publishing and checks can complete after its
commit, so read the live PR before treating the remaining actions as current status.

## Remaining actions at authoring time

- Complete the signed-size rule: only the verified parent's size permits a quiet automatic
  skip. A within-limit signed report whose file grows gets the inspection-failure notice.
- Clarify final line terminators, the accepted revision used as the comparison baseline,
  the attachment scope of the notice, bounded reader call paths, and the shared result type.
- Validate and publish the correction, update #2299, and reply to the review findings.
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
failure while preserving the committed file. No product question remains open here.
Later implementation work requires its own review of the evidence path.
