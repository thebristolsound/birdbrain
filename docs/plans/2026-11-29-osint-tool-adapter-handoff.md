# OSINT tool adapter review handoff

**Status:** active, [pull request #2300](https://github.com/thebristolsound/birdbrain/pull/2300)

## Saved checkpoint

Published head `8ab0a502c89201a6759f1ef8e812fff35c84ecc5` passed local preflight. The
[design](../specs/2026-11-28-osint-tool-adapter-design.md), ADR-0061, and five report fixtures
are under review. The package folder contains fixtures. Implementation starts through
[issue #2299](https://github.com/thebristolsound/birdbrain/issues/2299) after the design merges.

The seventh review corrections shipped with that head and received per-finding replies. They
cover orphan recovery and signing-chain identity. The eighth fleet failed on unfinished
claims review: one issue was absent from its inputs, and merge timestamps were unavailable.
Automated fixture tests remain in #2299.

This file records the authoring checkpoint. Publishing and checks can complete after its
commit, so read the live PR before treating the remaining actions as current status.

## Remaining actions at authoring time

- The source index now includes #1811 and limits its completeness claims to named items.
- The maintainer chose quiet ordinary-file handling and acceptance of recognized zero-record
  reports. The spec and ADR record those choices with the approval link.
- Validate and publish the completed correction, update #2299, and answer all eight findings.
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

Both product questions were answered on 2026-11-29. The
[approval record](https://github.com/thebristolsound/birdbrain/issues/2299#issuecomment-7263596197)
names the choices. No product question remains open for this correction.
Later implementation work requires its own review of the evidence path.
