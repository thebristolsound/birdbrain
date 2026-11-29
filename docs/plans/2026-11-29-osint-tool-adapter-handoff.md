# OSINT tool adapter review handoff

**Status:** active, [pull request #2300](https://github.com/thebristolsound/birdbrain/pull/2300)

## Checkpoint before the current correction

Published head `394a7c1e5969008ae9bb7bd2c3297f120e3c9da3` passed local preflight. The
[design](../specs/2026-11-28-osint-tool-adapter-design.md), ADR-0061, and five report fixtures
are under review. The package folder contains fixtures. Implementation starts through
[issue #2299](https://github.com/thebristolsound/birdbrain/issues/2299) after the design merges.

The fifth review found an incorrect production-pattern grade in the PR description. The
body now marks the combined recorder locking and recovery strategy as a proposed design.

## In flight

- Validate the specification corrections for shared export directories, path-aware recovery,
  private thumbnail references, commit integration, and the acceptance checks.
- Publish the corrected head with its preflight block and answer the fifth review findings.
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
