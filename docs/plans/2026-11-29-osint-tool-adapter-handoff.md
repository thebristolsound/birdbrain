# OSINT tool adapter review handoff

**Status:** active, [pull request #2300](https://github.com/thebristolsound/birdbrain/pull/2300)

## Saved checkpoint

Published head `53be8d9acf3be48aefc9fa30b28827e46f8c95e6` passed local preflight. The
[design](../specs/2026-11-28-osint-tool-adapter-design.md), ADR-0061, and five report fixtures
are under review. The package folder contains fixtures. Implementation starts through
[issue #2299](https://github.com/thebristolsound/birdbrain/issues/2299) after the design merges.

The eighth review corrections shipped with that head and received per-finding replies. The
maintainer chose quiet ordinary-file handling and acceptance of recognized zero-record
reports. Automated fixture tests remain in #2299.

This file records the authoring checkpoint. Publishing and checks can complete after its
commit, so read the live PR before treating the remaining actions as current status.

## Remaining actions at authoring time

- Validate diagnostic-only handling of automatic skips and pre-recognition failures, precise
  approval/decision references, and typed refusal/source-line assertions.
- Publish the correction, update #2299, and answer the ninth review's eight findings.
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
