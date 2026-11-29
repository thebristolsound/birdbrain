# OSINT tool adapter review handoff

**Status:** active, [pull request #2300](https://github.com/thebristolsound/birdbrain/pull/2300)

## Checkpoint before the current correction

Published head `5ab25bbc0537a98e510e2ec7a03b1decc827bd2c` passed local preflight. The
[design](../specs/2026-11-28-osint-tool-adapter-design.md), ADR-0061, and five report fixtures
are under review. The package folder contains fixtures. Implementation starts through
[issue #2299](https://github.com/thebristolsound/birdbrain/issues/2299) after the design merges.

The fifth review corrections shipped with that head and received per-finding replies. The
description marks combined recorder locking and recovery as a proposed design. A later
file-count finding was already corrected in the live description and its thread is resolved.

## In flight

- Validate the sixth review corrections: deterministic output names across members,
  synchronous append/rollback, and precise approval attribution.
- Correct the description's line-ending rule count, publish the corrected head with its
  preflight block, and answer all eight findings. Fixture tests remain deferred to #2299.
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
