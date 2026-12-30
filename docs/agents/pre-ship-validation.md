# Validate a tester build

Run this checklist before handing a build to a tester.

**Decided in:** [#291](https://github.com/thebristolsound/birdbrain/issues/291) (2026-08-12), written as [#415](https://github.com/thebristolsound/birdbrain/issues/415), under map [#284](https://github.com/thebristolsound/birdbrain/issues/284)

## What this gate is for

Map #284 sets one floor: **Birdbrain must not silently lose, corrupt, or mis-attest
evidence.** UI roughness, missing features, and known architectural debt ship as-is,
deliberately. This checklist is what makes that floor enforceable at the moment a build
leaves for a tester — it is the only thing standing between a tagged release and someone
else's real case.

It is a floor, not a ceiling. Do not add steps here because they would be nice to have;
add them when a step's absence would let evidence loss, corruption, or mis-attestation
reach a tester unnoticed.

**Human-run, target ≤45 minutes**, scripted where scripting is cheap. Every item is
pass/fail. Any **must-pass** failure is a no-go: fix, re-tag, and start section 1 again.

## Before you start the release: code scanning findings

Do this step before you run `.github/workflows/release.yml`. That workflow publishes the release
when it finishes, and the rest of this checklist runs on the published release.

- [ ] The maintainer has read the
      [open findings](https://github.com/thebristolsound/birdbrain/security/code-scanning).

This item is the reading itself: record it in the go/no-go block. The ruling on
[#273](https://github.com/thebristolsound/birdbrain/issues/273) does not say whether an open
finding holds the release, so the maintainer decides that each time.

CodeQL scans most pull requests and pushes to `main`, and runs once a week. GitHub's default
setup runs it from the repository settings, so no file under `.github/workflows/` configures it.

Some pull requests are not scanned. They include:

- pull requests from forks, which get no `CodeQL` check
- some that Dependabot opens, which get a neutral `CodeQL` check saying that configurations were
  not found, and no `Analyze` jobs

Both signs mean that the change was not scanned, not that it passed. Its findings first appear in
the list of open findings, after the merge to `main`.

The rule for findings, from the same ruling:

- **On a pull request,** read the report of the `CodeQL` check, not only its result. The check
  can pass with a medium-severity finding. A neutral result means that GitHub could not tell
  which findings the pull request adds, and with no `Analyze` jobs nothing was scanned.
- **Before each release,** the maintainer reads the list of open findings.
- **To accept a finding,** the maintainer, who owns the decision, dismisses it on GitHub. The
  dismissal comment says why the finding is accepted and what would reopen it. GitHub lets the
  comment stay empty; this rule does not. A reply on the pull request does not replace it.

## How to run it

Copy this file's checklist sections into the release's notes (or a scratch file) and tick
them there — do not tick the boxes in this document, which is the template. Record the
outcome in the go/no-go block at the bottom and keep it with the release.

Two machines are needed: a clean Windows VM and an Ubuntu box or VM. "Clean" means no
prior Birdbrain install for section 3, and the previous beta installed for section 5 — so
either run section 5 first on a snapshot, or roll the VM back between them.

**Preconditions**

- [ ] The candidate is a pushed `v*` tag, not a branch build.
- [ ] `release.yml` finished green for that tag and the GitHub Release carries the
      Windows `.exe`, Linux `.AppImage` and `.deb`, the `latest*.yml` update manifests, and
      `birdbrain-extension.zip`.
- [ ] The previous beta's installers are still downloadable (section 5 needs them) — that is
      the tag immediately below the candidate in
      <https://github.com/thebristolsound/birdbrain/releases>, not a version named
      here. Naming one dates this document at every release, which is how the previous
      version of this line came to point at a build two releases old.

---

## 1. CI and Security green — must pass

The `CI` workflow (`.github/workflows/ci.yml`) must be green **on the tagged commit**, all
five jobs below. A sixth job, `changes`, decides whether those five run at all; on a `push`
to `main` or a dispatched run it always lets them through, and its own path-filter step
skips. Read it as plumbing, not as a gate — but a run where the five report `skipped`
rather than `success` is **not** a pass:

- [ ] `lint` — `pnpm lint`
- [ ] `typecheck` — `pnpm typecheck`
- [ ] `test` — `pnpm test:coverage` with `BIRDBRAIN_REQUIRE_OPENSSL=1`
- [ ] `build` — `pnpm build` and `pnpm build:extension`
- [ ] `e2e` — Playwright against the built app

The `Security` workflow (`.github/workflows/security.yml`) runs on the same triggers and
must be green on the same commit:

- [ ] `Secret scan (full history)` — gitleaks over the whole history
- [ ] `Dependency audit` — dependency advisories
- [ ] `Registry publish guard` — `package.json` still marked private
- [ ] `Font licence check` — tracked font folders carry licence files

Notes worth knowing before you read a green tick as meaning more than it does:

- Both workflows run on `push` to `main`, on pull requests, and — since #445 — on
  `workflow_dispatch`. **Prefer cutting the tag at a commit that already has a green `main`
  run**: if the commit is not on `main` yet, push it to `main` first, wait for that run, then
  tag it. That is no longer the only path. When the tagged commit has no green run of its
  own, dispatch one at the tag directly:

  ```sh
  gh workflow run ci.yml --ref <tag>
  gh workflow run security.yml --ref <tag>
  ```

  A tag must contain the workflow dispatch trigger. A green run on a different commit does
  not verify the candidate. Rerunning another run replays its original commit.
- A dispatched run is not identical to the `push` run it stands in for. `github.event_name` is
  `workflow_dispatch`, and `github.base_ref` is empty; two steps in either workflow read
  those — the diff-coverage step (the next note) and the `changes` job's path filter — and
  both skip. The difference that bears hardest on what a green tick
  means is the same rule as above: a dispatched run executes the **job definitions at the
  target ref**, not today's. These workflow files change often and materially, so dispatching
  at an older tag can green-tick a weaker gate than `main` currently runs. Read the result as
  evidence about that commit under the job set that commit carried.
- The diff-coverage step is gated `if: github.event_name == 'pull_request'`
  (`.github/workflows/ci.yml`, `test` job, step `Diff coverage`), so
  `scripts/diff-coverage.mjs` does **not** run on the push-to-`main` run this section reads,
  nor on a dispatched one. Diff coverage is a per-PR gate; a green `test` here means the suite
  and the project-wide coverage thresholds passed, nothing more.
- `BIRDBRAIN_REQUIRE_OPENSSL=1` is what stops the OpenSSL-dependent timestamp tests from
  turning green-by-skipping (`tests/helpers/openssl.ts`). Locally, run
  `BIRDBRAIN_REQUIRE_OPENSSL=1 pnpm test` for the same reason.

## 2. CI-built artifacts only — must pass

- [ ] Every installer used from here on was downloaded from the GitHub Release for this
      tag.
- [ ] No locally built installer is used anywhere in sections 3–5, including "just to
      check something".

A local build is not the artifact the tester runs: it comes from a different toolchain, a
different `node_modules`, and a working tree that may not match the tag. Testing one tells
you nothing checkable about the other.

## 3. Smoke checklist — Windows NSIS and Ubuntu AppImage must pass

`.deb` is **best-effort**: run it if there is time, record failures as ordinary issues, do
not block the release on them. macOS ships as a byproduct and is unsupported — not tested
here.

Run the same nine steps per platform.

The first step, install then launch, also runs by machine on the CI-built artifact:
`release.yml` runs `scripts/package-smoke.mjs` on each leg between packaging and upload
(silent NSIS install on Windows, the AppImage on Ubuntu, a throwaway profile, and the
capture server must answer). A leg whose artifact does not boot uploads nothing, so a tag
that reaches the release page has passed it. Tick the human step anyway: the script proves
the packaged main process starts and one background Capture works, not that every screen is
usable.

That script first launches twice against the same profile and requires the extension folder and
its `extension-version` stamp under user data after both (#653). On the Ubuntu leg each
launch gets its own `TMPDIR`, which is where `--appimage-extract-and-run` unpacks the app;
the first is deleted before the second launch, and the script asserts that the two launches
unpacked to different directories and that the first one is gone. What that establishes is
one thing: the folder under user data is there after a launch from a directory the first
launch never used. It does not tell a copy that was left alone from one the second launch
rewrote, and it cannot show that Chrome's loaded extension still runs, which is why the
load goes through **Open extension folder** below and is re-checked after the relaunch.

A third launch takes one background Capture of a page the script serves on the runner, through
the app's window, and exports the Case. The script fails the leg unless the Case's
`manifest.jsonl` holds a `capture` entry for the page, the page archive on disk matches the
entry's hash, and the standalone verifier passes the exported package. This does not cover a
Capture through the extension, viewing a Capture, or a page on the public web, so those steps
stay below.

**Windows (NSIS `.exe`) — must pass**

- [ ] Install (expect the SmartScreen "More info → Run anyway" click-through; builds are
      unsigned) → launch
- [ ] Create a case
- [ ] Sideload the extension the way the app documents: **Open extension folder** in
      Birdbrain, then `chrome://extensions` → Developer mode → Load unpacked on the folder
      that opened, then pair it: **Settings → Browser extension → Show a code** in Birdbrain,
      and type the code into the extension's options; the dashboard banner flips to **Browser
      Extension Connected** and the top-bar indicator reads **Connected**
- [ ] Capture a page (MHTML is the only format the extension produces; there is no
      HTML capture path)
- [ ] Capture a second, different page
- [ ] View both captures in the app
- [ ] Export the case
- [ ] Quit, relaunch, confirm the case and both captures are still there
- [ ] After that relaunch, without reloading anything in Chrome: `chrome://extensions`
      shows the extension with no error, the banner still reads **Browser Extension
      Connected**, and a third capture arrives (#653)

**Ubuntu (AppImage) — must pass**

- [ ] `chmod +x` → launch
- [ ] Create a case
- [ ] Sideload the extension the way the app documents: **Open extension folder** in
      Birdbrain, then `chrome://extensions` → Developer mode → Load unpacked on the folder
      that opened, then pair it: **Settings → Browser extension → Show a code** in Birdbrain,
      and type the code into the extension's options; the dashboard banner flips to **Browser
      Extension Connected** and the top-bar indicator reads **Connected**
- [ ] Capture a page (MHTML is the only format the extension produces; there is no
      HTML capture path)
- [ ] Capture a second, different page
- [ ] View both captures in the app
- [ ] Export the case
- [ ] Quit, relaunch, confirm the case and both captures are still there
- [ ] After that relaunch, without reloading anything in Chrome: `chrome://extensions`
      shows the extension with no error, the banner still reads **Browser Extension
      Connected**, and a third capture arrives. This is the step #653 is about, and the
      AppImage is the platform it failed on, because its mount is a different directory
      on every launch

**Ubuntu (`.deb`) — best-effort**

- [ ] `sudo apt install ./birdbrain_<version>_amd64.deb`, then the same nine steps

## 4. Verification — must pass

Two halves. The first is a known-answer check that the shipped verification path still
produces the known-good result; the second is an end-to-end pass on evidence this build
actually produced.

**4a. Known-answer fixtures**

`tests/fixtures/timestamp/` holds a real DigiCert RFC 3161 token over a fixed content hash,
with the trust anchor alongside it, so this check needs no network and no system trust
store.

The first three boxes below decompose #291's single "run the verifier against
`tests/fixtures/timestamp/`" item, because that item was not implementable as written: the
standalone verifier has no mode that reads the fixture. `--self-check` routes to
`runSelfCheck()` in `src/verifier/cli.ts`, which compares a frozen canonical-JSON golden
vector, and the only other mode takes a package directory. So the fixture is exercised by
the test suite and by hand with `openssl`, and `--self-check` covers the canonical JSON —
the same coverage, split across the tools that can actually deliver it.

The fourth box is the verifier's known-answer check over a whole package. It reads
`tests/shared/verify/fixtures/schema-8-package/`, an Evidence Package that is frozen and
never regenerated ([how it was made](../../tests/shared/verify/fixtures/schema-8-package.README.md)).

- [ ] `BIRDBRAIN_REQUIRE_OPENSSL=1 pnpm test` passed on the tagged commit (section 1
      covers this) — that is what exercises the fixture through
      `parseTimestampToken` and the canonical `openssl ts -verify` path.
- [ ] By hand, from `tests/fixtures/timestamp/`:

      ```sh
      openssl ts -verify \
        -in   digicert-response.tsr \
        -queryfile request.tsq \
        -CAfile digicert-trusted-root-g4.pem
      # => Verification: OK
      ```

- [ ] The standalone verifier's self-check passes on a binary built from the tagged commit
      (`pnpm build:verifier`, then `dist/verifier/birdbrain-verify --self-check`; on Windows
      the binary is `dist\verifier\birdbrain-verify.exe`). This asserts the bundled
      canonical-JSON core is byte-identical to the in-app core; it says nothing about any
      particular package.
- [ ] The same binary passes the frozen package:
      `dist/verifier/birdbrain-verify tests/shared/verify/fixtures/schema-8-package` prints
      `RESULT: PASS`. A failure means this build's verifier rejects a package that an earlier
      build wrote. The package's timestamp tokens are synthetic, so a PASS here says nothing
      about a timestamp authority; the `openssl` box above covers that.

The verifier binary is **not** a release artifact — `release.yml` publishes installers and
the extension zip only, and Node SEA builds for the OS it runs on. Build it locally from
the tagged commit, and note that the verifier is section 2's one exception: the last two boxes
here and the re-verify step in 4b run a locally built binary rather than a CI-built one. That
exception covers the verifier and nothing else — every installer stays CI-built.

**4b. Live capture → verify → export → re-verify**

Do this on one of the section 3 platforms, using that platform's captures.

- [ ] **Capture** — take a fresh capture in the smoke case.
- [ ] **Verify in-app** — open the capture and run **Verify** on its provenance badge;
      the result is not tampered.
- [ ] **Export** — export the case as an evidence package.
- [ ] **Re-verify outside the app** — unzip the package and run
      `birdbrain-verify <package-dir>` against it. It reports PASS.
- [ ] The unzipped package contains `manifest.jsonl`, `evidence.json`, `report.html`,
      `certification.html`, `signing-public-key.pem`, `VERIFY.md` and
      `tsa-intermediates.pem`. It also contains one root for each known service **that a
      token in its chains names**, whatever authority is set: `tsa-root.pem` for DigiCert and
      `tsa-root-freetsa.pem` for FreeTSA. A Case with no token has neither, and that absence
      is correct. Record which case this build is in rather than ticking past it: a token of
      any other service is not fully checked until the runner supplies that service's root,
      obtained independently. (#579 split the single `tsa-ca-chain.pem` this step used to
      name; a package has not carried that file since.)

What a PASS here does and does not mean, so the tick is not read as more than it is: it is
an integrity and internal-consistency result. The manifest chain shows nobody edited the
manifest *without this installation's signing key* — it does not constrain the Operator,
who holds that key. The verifier's timestamp checks are structural (imprint and
byte-binding); canonical TSA authenticity is the `openssl ts -verify` path in the package's
`VERIFY.md`, which is why 4a exists separately.

## 5. Upgrade path — must pass

The gate item that exists because the durability contract from
[#286](https://github.com/thebristolsound/birdbrain/issues/286) is only worth what a real
upgrade demonstrates.

- [ ] Install the **previous** beta on a clean machine.
- [ ] Create a case and take at least one capture in it.
- [ ] Install the candidate over the top. **Use the in-app path when the previous beta is on
      the same public update feed** — **Settings → Updates → Check for updates**, then
      **Download**, then **Restart to update**. Manual installation (Windows: run the new
      installer; AppImage: replace the file; do not remove user data) is the fallback, and is
      the only option when the previous beta predates the feed.
- [ ] Launch. The case and its capture are still there, and the capture still opens.
- [ ] The extension folder was refreshed for the new version: the `extension-version` file
      in the user data directory reads the candidate's version, and the folder **Open
      extension folder** opens holds that build's `manifest.json`. Reload the extension on
      `chrome://extensions` and confirm it connects again (#653).
- [ ] A pre-migration snapshot exists in the `db-snapshots` folder next to the database in
      the user data directory, and it is listed under **Settings → Database → Utilities →
      Database copies**.

**Why the in-app path is now first.** Until `1.0.1-beta.18` every shipped build had the
private source repository baked into its `app-update.yml`, so electron-updater's
unauthenticated GitHub provider could never reach a feed and no gate run could exercise the
update mechanism (#567). Builds from `1.0.1-beta.18` onward point at the public
`thebristolsound/birdbrain` release feed, so an upgrade between two of them tests what a
tester will actually do. A manual install-over-the-top proves the data survives; it proves
nothing about the mechanism that is meant to deliver the upgrade.

Record which path was used. On the `.deb`, the download is automatic but the install runs
`dpkg` behind a system password prompt, so it happens only on **Restart to update** — that is
expected, not a failure.

If the candidate carries no schema change, no snapshot is taken and none is expected —
record that rather than ticking the last box. Check `LATEST_SCHEMA_VERSION` in
`src/main/services/db/core.ts` against the previous beta if you need to know which case you
are in.

Run this section on at least one must-pass platform. Running it on both is better and is
where the 45-minute target usually goes; one is the floor.

---

## Deliberately not in gate v1

Named here so nobody re-litigates them mid-release:

- **macOS** — ships as a byproduct, unsupported for round 1, untested here.
- **Code signing / notarization** — out of scope per map #284; the SmartScreen
  click-through in section 3 is expected, not a failure.
- **Anything above the floor** — performance, UI polish, feature gaps. Not this gate's
  business.

## Go / no-go record

| Field | Value |
| --- | --- |
| Candidate tag | |
| CI run (link) | |
| Security run (link) | |
| Code scanning findings read | yes / no |
| Section 1 CI + Security green | pass / fail |
| Section 2 CI artifacts only | pass / fail |
| Section 3 Windows NSIS | pass / fail |
| Section 3 Ubuntu AppImage | pass / fail |
| Section 3 Ubuntu `.deb` (best-effort) | pass / fail / not run |
| Section 4a known-answer fixtures | pass / fail |
| Section 4b live capture → re-verify | pass / fail |
| Section 5 upgrade path | pass / fail |
| Elapsed | |
| Verdict | **go / no-go** |
| Run by / date | |

Anything that failed and was accepted anyway belongs in the release notes, not in a memory.
