# The frozen schema 8 package

`schema-8-package/` is one unzipped Evidence Package, written by the app on 2026-12-29 and frozen
([#417](https://github.com/thebristolsound/birdbrain/issues/417)). It shows that a package already
handed over still verifies after the verifier changes.

**Never regenerate it, and never edit a file in it.** Bytes that today's code wrote cannot show
that yesterday's package still verifies. When the manifest format moves on, add a second package
beside this one. The folder holds only what the export wrote, so these notes sit outside it.

`tests/shared/verify/schema8Fixture.test.ts` pins every file, hash, and check of the package.
`tests/verifier/binary.test.ts` and section 4a of
[Validate a tester build](../../../../docs/agents/pre-ship-validation.md) run the built verifier
on it.

## What it holds

| Exhibit | Capture | Manifest Entry schema | Carries |
| --- | --- | --- | --- |
| 1 | Manual, from the extension route | 3 | Screenshot, timestamp token |
| 2 | `background` | 6 | Screenshot, Transaction Record, PDF, timestamp token |
| 3 | `launched`, with `browserConnection` | 8 | Screenshot |

The chain also holds the two `timestamp` entries, and `export-entry.json` holds the `export`
entry that seals the whole Case. The pages, images, PDF, Transaction Record, and certificate
details are invented, and every captured address is under `.invalid`.

## How it was made

A temporary test, not committed, ran at commit
`18052fe738c11df294a25e167d021ee1936938b3` (version 1.0.1-beta.27):

1. It admitted the three Captures through the Capture Lifecycle's `admit`, with a stub in place of
   the certificate re-fetch, so nothing went over the network.
2. It appended the two `timestamp` entries with `appendManifestEntry`.
3. It exported the Case with `generateReport` as an Evidence Package and unzipped the result here.

The signing key was generated for that run and its private half was deleted with the run's
temporary folder. Only `signing-public-key.pem` remains.

## What the timestamp tokens are

Both tokens are synthetic. `buildSyntheticToken` in `tests/helpers/timestampFixtures.ts` built
them, no timestamp authority issued them, and they carry no signature.

- `birdbrain-verify` passes them, because it checks a token's structure: that it covers the
  Capture's Content Hash and matches the signed entry.
- The package's own `verify.sh` fails this package at step 6, and only there, because that step
  checks the authority's signature. That failure is correct.

`tests/fixtures/timestamp/` holds real tokens from a timestamp authority.
