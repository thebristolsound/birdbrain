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

- Add #1811 to the PR description's source index and keep its completeness claims precise.
- Resolve two product questions before completing the eighth review correction: warnings for
  ordinary committed files and acceptance of recognized reports with zero kept records.
- Validate and publish the completed correction, update #2299, and answer all eight findings.
- Continue watching checks and reviews. Merge remains with the maintainer.

## Resume

After committing the correction, the next command from the repository root is

```bash
BIRDBRAIN_TEST_SYSTEM_SHARP=1 mise exec -- pnpm preflight
```

Resolve the open product questions and finish their sections before running final preflight.
If a report already exists for the current head, inspect it before repeating verification.
Read the live PR and issue before changing their bodies. Preserve the scope split in the
design. Automated fixture tests belong to the first implementation issue.

## Open questions

- Should automatic report reading silently skip ordinary files and warn only for a
  recognized report that cannot be recorded? Recommended: skip ordinary files silently.
- Should a valid Sherlock report with zero claimed accounts anchor a zero-record reading?
  Recommended: accept it. A blank Maigret file remains refused by the existing empty-file rule.

The asynchronous questions are pending. Do not treat the recommended choices as approved.
Later implementation work requires its own review of the evidence path.
