# OSINT tool adapter review handoff

**Status:** active, [pull request #2300](https://github.com/thebristolsound/birdbrain/pull/2300)

## Saved checkpoint

Published head `652a02372015e27debbcce152dc9dbbb2c2dea6c` passed local preflight. The
[design](../specs/2026-11-28-osint-tool-adapter-design.md), ADR-0061, and five report fixtures
are under review. The package folder contains fixtures. Implementation starts through
[issue #2299](https://github.com/thebristolsound/birdbrain/issues/2299) after the design merges.

The sixth review corrections shipped with that head and received per-finding replies. They
cover deterministic names, synchronous append/rollback, and precise approval attribution.
The description counts two line-ending rules. Automated fixture tests remain in #2299.

This file records the authoring checkpoint. Publishing and checks can complete after its
commit, so read the live PR before treating the remaining actions as current status.

## Remaining actions at authoring time

- Validate recovery of outputs written before append and resolution of the parent chain's
  installation identity, then publish the correction and its preflight block.
- Answer the seventh review's four findings. The old fleet failed because its claims pass
  left cited sources unread. A push starts a fresh review at the new head.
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

No product ruling is outstanding for this correction. Later implementation work requires
its own review of the evidence path.
