# Evidence-affecting path list — assessment

**Status:** In force. This is the evidence gate's PR-diff backstop list, designated as such by
[`ADR-0005`](../adr/0005-unattended-agents-on-the-evidence-path.md) and linked as the inventory from
`CONTRIBUTING.md` and the pull request template. It stands until a maintained list supersedes it;
the governance-docs ticket (#305) closed without producing one. Individual entries stay
revisable — see "Judgment calls needing confirmation in review". (Origin: wayfinder ticket #303,
autonomy map #298.)
**Amended 2026-08-23 by ADR-0014:** every include-list entry now carries a tier, `blocking` or
`advisory`. Read "Tiers" before using this list for anything; a hit no longer means one thing.
**Definition applied:** CONTEXT.md, Assurance baseline — "An evidence-affecting change includes acquisition, parsing, extraction, storage, hashing, signing, trusted time, manifests, verification, redaction, export, reporting, AI analysis, and software distribution when it can alter an evidentiary result or its interpretation."

## Purpose

This list is the **mechanical PR-diff backstop** for the evidence gate (decision record: #299). The
primary trigger is the `evidence-affecting` label applied at triage; this list catches PRs whose
diff touches an evidence path without the label. It is expressed as globs so a routine or CI step
can match it against `git diff --name-only`. It was drafted as the reviewed source that a
machine-consumed file would be seeded from; #305 closed without relocating or superseding it, so
this document is the list itself until one is produced.

Method note: produced by a three-slice parallel survey of the codebase (main services; db/shared/
ai/extraction; extension/renderer/distribution edges), each reading files rather than classifying
by name, followed by an adversarial completeness/overbreadth challenge. The challenge pass added
six paths both surveyors missed, overturned one exclusion on a factual error, and removed two
inconsistent inclusions — those changes are already folded into the list below.

Amendments since the survey: `src/shared/urlPatterns.ts` added to Acquisition (#227) — the
ignored-URL matcher moved there out of the already-listed `src/main/services/captureServer.ts`,
and the rename-detection-off rule only catches the move itself, not later edits to the new home.
`src/renderer/lib/api/**` added to the exclusion list (#229) — the renderer query layer split out
of `src/renderer/lib/queries.ts` into per-domain modules, so the reasoning recorded against that
one file now applies to the directory. The call is unchanged (still excluded), and judgment call 2
below is restated against the new path; `queries.ts` itself is a re-export barrel that the last PR
of that sequence deletes. `extension/src/popup/PopupApp.tsx`, `extension/src/popup/pageStatus.ts`
and `extension/src/messages.ts` added to Acquisition (#387) — the popup's case routing and its
capture button moved out of the already-listed `extension/src/popup/popup.tsx`, which is now a
mount point, and the same rename-detection caveat applies: without these three the backstop would
stop firing on the code that actually routes a capture.
`src/main/services/exclusionPolicy.ts` added to Acquisition (#400) — the same move as #227, one
step further: the decision about what may enter a case moved out of the already-listed
`src/main/services/captureServer.ts` so that `src/main/services/recapture.ts`, a producer the
capture server never sees, enforces the identical rule rather than a second copy of it. The
rename-detection-off rule catches the move itself and nothing after, and this file is now the
single place that answer is computed, so a later edit touching only it would otherwise match no
entry.
`src/shared/urlCanonicalize.ts` added to Acquisition (#392) — the canonical URL identity the
extension attach routes (tag apply, note create, URL lookup) resolve against. It decides which
Capture a Tag or Note binds to, and whether an attach request acquires new bytes at all (no
canonical match means the supplied payload is ingested), so it shapes what enters a case the same
way `urlPatterns.ts` does; the #227 argument applies unchanged. Shared so the extension and the
server agree on the rules by construction rather than by convention.
`src/main/windowSize.ts` added to the **exclusion** list (#515) — window sizing moved there out
of the already-listed `src/main/index.ts` in #478 and landed on no list at all, so once that
carve-out had settled a PR touching only the new file would have tripped nothing. The call is
exclusion rather than inclusion: window geometry enters no capture, content hash, manifest
entry, canonical JSON field or signature, which #478's Evidence impact section argued and its
round-2 pre-pass verified. `src/main/index.ts` stays included at blocking tier for the
invariants it does still hold.
The Shared Case sync modules under `src/main/services/sharing/` were added on 2026-10-14 with
#1512, the first code that writes another installation's entries, files and rows into a Case.
The four that decide what is stored (`session.ts`, `entryAcceptance.ts`, `blobAcceptance.ts`,
`workingRows.ts`) are blocking; `messages.ts` and `syncState.ts` are advisory; and the transport
interface with its in-process form, `transport.ts`, is an exclusion by the #227 and #515
reasoning: it carries bytes between installations, reads no message, and decides nothing about
what the session accepts. `IrohTransport` (`irohTransport.ts`, #1809) is the same kind of file
and joins that entry. `nodeKey.ts`, which keeps the transport's node key, is advisory: the node id
the Owner's signed `member-add` records is that key's public half. The repo module the rows step writes through,
`src/main/services/db/workingRowRepo.ts`, is already swept in by `src/main/services/db/**`.
#1811 added a fifth blocking module, `receivedEvidence.ts`, which turns received entries into
Capture and Exhibit rows.
On 2026-10-19 #1881 added `syncService.ts` at advisory tier: it decides when sessions run and when
the transport starts and stops, and reads no message and stores nothing, so what a session it
starts may store is still decided in the blocking modules and the roster checks in `session.ts`.
On 2026-10-20 #1882 added two test-only hooks for the two-instance e2e spec, both read only in an
unpackaged build: `src/main/captureServerPort.ts`, the Capture Server port override, joins the
exclusions beside `src/main/windowSize.ts`, since the server behind the port hashes and stores a
Capture the same way on any port; and `src/main/services/sharing/loopbackTransport.ts`, the same
transport interface over sockets on 127.0.0.1, joins the `transport.ts` entry.
`src/packages/transaction-record/**` was added to Acquisition at blocking tier on 2026-10-17 with
#1903, the capture engine's step 7 (D12 of the first-slice plan): it decides which of the
browser's exchanges a Transaction Record holds as complete and how the inventory counts the rest.
`src/packages/evidence-package-layout/**` was added to Integrity core at blocking tier on
2026-10-26 with #1904, the capture engine's step 1, which put the Transaction Record and PDF
package paths in it. It had been on neither list, although Package Verification, `verify.sh`,
Evidence Package export, the Shared Case sync and Case Archive export and import all take paths
from it.
On 2026-11-03 `src/main/services/selectorMatch.ts` was added to the Capture lifecycle table at
blocking tier, the same move as #400: the Selector matcher moved there out of the already-listed
`src/main/services/db/**`, so that the Selector Lifecycle and the live check passive capture is to
add (#600) can share one rule instead of each keeping a copy (launched-browser design, "Selector
matching and passive capture"). It decides which Selectors a Capture's text matches, and so which
Persisted Matches the Selector repo writes. The rename-detection-off rule catches the move itself
and nothing after, so outside `db/**` a later edit touching only this file would otherwise match
no entry.
`src/main/services/launchedBrowser/**` was added to Acquisition at blocking tier on 2026-11-03
for #1831, step 3 of the launched-browser design's stage 2. It is a new acquisition path rather
than a carve-out: it decides which browser starts, with which switches and browser profile, and
whether its traffic can leave around the Egress. That code also holds the constant list of commands
the engine may send the browser, and couples the browser to the Capture Session. The entry is a
directory glob, so the files the clicked-Capture step (#1832) and the Persona browser profiles
step (#1833) add to the same folder match it from their first commit; "Known gap" below explains
why a new file that no entry names is otherwise missed. The step's edits to
`src/main/services/session.ts` and `src/main/index.ts` already match their own blocking rows.
On 2026-11-05 the clicked-Capture step (#1832) added five files under that glob, each matched by
its row from the first commit: `tabRecording.ts` decides which of a tab's exchanges a Capture's
Transaction Record holds and when a page counts as recorded from its first request, `scrub.ts`
replaces credential values and removes request bodies before anything is held, `captureTab.ts`
runs the Capture sequence and the cut, `captures.ts` refuses the tabs a Capture may not take and
hands the rest to admission, and `tabPicking.ts` decides which tab the shortcut captures. The
same step added three renderer files to Acquisition at blocking tier, by the precedent of
`extension/src/popup/PopupApp.tsx`, which routes the extension's Captures: the panel's Capture
control (`CaptureControl.tsx`), the tab picker (`TabPicker.tsx`), and the panel model whose
`captureTarget` decides which tab the control names and takes (`captureSessionPanelModel.ts`).
On 2026-11-09 `src/main/services/backgroundJobPool.ts` was added to Acquisition at blocking tier
with #2132, slice 6 of the batch capture throughput design. It holds rules the already-listed
`src/main/services/recapture.ts` applies: how many background renders run at once, which site a
job's address belongs to for the one-running-job-per-site rule, and the free-memory floor. They
sit in their own file so the unit suite can reach them, the reason #478 moved window sizing out
of `src/main/index.ts`. The call differs from #515's: window geometry enters no evidence, while
these rules decide which pages render side by side and when, which can change what a render
observes, so the file is an inclusion rather than an exclusion.

On 2026-11-10 `src/main/services/mhtmlParts.ts` was added to the Capture lifecycle table at
blocking tier with #991, in the change that creates it. It reads a Capture's stored MHTML and
reports what is inside it, so a wrong part boundary or span is a wrong statement about a Capture.
No entry or glob names the file, so without the row a later edit touching only it would match no
entry.

On 2026-11-16 `src/packages/capture-finish/**` was added to Acquisition at blocking tier, in the
change that creates it. The package holds three steps that were written twice. For a
`background` Capture, `transactionRecorder.ts` held the end phases of a Transaction Record with
its inventory part and Bound TLS Details, `backgroundRenderer.ts` held the print to PDF with its
two limits, and `recapture.ts` held the assembly of the inventory a `capture` entry signs. For a
`launched` Capture, `launchedBrowser/captureTab.ts` held all three. Those four files keep their
blocking rows. Without the row, the code that decides those signed parts would have left the
list by moving.

On 2026-11-16 `src/packages/evidence-package-contents/**` was added to Integrity core at blocking
tier, in the change that creates it. The decision of which files an export encloses moved there
out of the already-listed `src/main/services/export.ts`: which Timestamp Tokens, which
non-Capture Exhibits and which Derived Files, and under which package path. A later change the
same day moved the decision for a Capture's own files there too: the page archive, the
screenshot, the Transaction Record and the PDF. No entry or glob named the new directory, so
without the row an edit touching only it would match no entry.

On 2026-11-28 `src/main/services/packageFile.ts` was added to Export, reporting, archive at
blocking tier, in the change that creates it (#932). An export used to read each file it encloses
whole, in the already-listed `src/main/services/export.ts` and `captureStore.ts`. That read now
happens in the new file, which hashes the file in chunks and reads it again for the zip and the
report's screenshot. No entry or glob names the file, so without the row an edit touching only it
would match no entry.

On 2026-12-06 `src/packages/tool-report/**` was added to the Capture lifecycle table at blocking
tier, in the change that creates the package (#2405, slice 1 of #2299). The package turns the
bytes of a Maigret or Sherlock report into records and encodes a record list into its stored
form. No Case holds those stored bytes yet. The second pull request of the
[OSINT tool adapter design](2026-11-28-osint-tool-adapter-design.md) hashes them into a signed
`derivation` entry, and that design and ADR-0061 put the package on the list in the change that
adds it. The folder's five fixture files had matched no entry until this row.

On 2026-12-13 the start dialog's two files,
`src/renderer/components/launchedBrowser/StartDialog.tsx` and `startDialogModel.ts`, were added
to Acquisition at blocking tier with #2497, the slice of #600 that makes passive capture
reachable, by the precedent of the three renderer files the clicked-Capture step added on
2026-11-05. The dialog chooses the passive rule a launch names, and
the launched browser signs that rule onto each `launched-passive` Capture's entry as
`passiveRule`, so a wrong choice is a wrong signed statement of why a page was taken. Neither file
matched an entry before these rows.

On 2026-12-18 five files that decide which annotations an export draws were added at blocking tier
with #2549 and #2550: `src/main/services/reportAnnotations.ts`, `src/shared/annotationGroups.ts`,
`src/shared/annotationCopies.ts`, and the export dialog's `AnnotationChoices.tsx` and
`UndrawnPrompt.tsx`. They decide whether a Redaction covers the report's image, who the report names
for a pin, what it says it left out, and what the Operator is told before agreeing to an export
without it. None of the five matched an entry before these rows.

On 2026-11-09 the rows that stale-closed issues had left unwritten were added. The selection
bar (`extension/src/selectionBar.ts`, ruling W25 on #967) and the two files of the capture
interface suppression protocol (`captureSuppression.ts`, `captureHygiene.ts`) joined Acquisition
at blocking tier. `src/main/webviewPolicy.ts`, split out of `src/main/index.ts` by #856, joined
Integrity core at blocking tier, and `src/main/windowReveal.ts`, split out by the #643 fix,
joined the exclusions (#1409). The Links tab, `captureLinks.ts`, `htmlParts.ts`,
`guestLink.ts` and `useLinkMenuTarget.ts` joined Interpretation surfaces at blocking tier,
because each reads, resolves or sends the address Capture link signs (#1728).
`src/renderer/components/signals/**` joined the exclusions beside
`src/renderer/components/selectors/**` (#1083).

On 2026-12-28 three files were added to Acquisition at blocking tier with #2379, in the change that
creates them: `src/shared/companionPairing.ts`, `src/main/services/companionPairing.ts` and
`extension/src/utils/pairing.ts`. The extension used to read the app's token from
`/api/status`, so `serverToken.ts` alone decided who could write a Capture. A paired browser's
session token now admits an upload as well, and these files issue it. None of the three matched an
entry before these rows. The two screens that show and take the code, `BrowserExtensionSection.tsx`
and `PairingSection.tsx`, carry no row, because the checks run in the listed files whatever the
screens say.

On the same day three more files were added to Acquisition at blocking tier with #2379, in the change
that creates them: `src/shared/companionRelay.ts`, `src/main/services/companionRelay.ts` and
`extension/src/relay.ts`. No Capture passes through them yet, so nothing they do reaches a signed
entry. The capture step of the
[Companion design](2026-10-17-capture-engine-companion-design.md) (#2380) takes its artifacts
through them, and what the list allows and what ends a session are decided here, in the step
before. None of the three matched an entry before these rows.

On 2026-12-29 `src/main/services/companionCapture.ts` was added to Acquisition at blocking tier with
#2380, in the change that creates it. It drives a tab over that relay and returns the artifacts and
the inventory that a `companion` Capture will sign. Nothing but its tests calls it yet. The file
matched no entry before its row.

On 2026-12-31 `src/main/services/birdbrainUi.ts` and `src/shared/launchedCompanion.ts` were added to
Acquisition at blocking tier with #2951, in the change that creates them. The first holds the page
check that `companionCapture.ts` held, which now also decides whether a Capture in a launched
browser stands. The second names what the app and the extension there ask of each other. Neither
matched an entry before its row. `src/main/services/launchedBrowser/companion.ts`, from the same
change, is under the `launchedBrowser/**` row.

On 2026-12-29 `src/shared/trustedTimeDisclosure.ts` was added to Export, reporting, archive at
blocking tier with ticket W3.4 of #2361. It holds the labels and the fallback phrases for trusted
time that `report.html`, `certification.html` and the PDF cover print, and the phrase for
timestamping switched off, which only the first two print. An edit there changes what an export
says of a token or of its absence. The file matched no entry before this row.

On the same day `src/renderer/components/captures/LegacyHtmlViewer.tsx` was added to Interpretation
surfaces at blocking tier with #933. #906 added that viewer for a pre-v11 `format: 'html'`
Capture, with the same rendering invariants as the listed `MhtmlViewer.tsx`, and it had matched no
entry. The React Compiler skips every blocking renderer file (`scripts/react-compiler.ts`), so it
now skips this one too. The same change removed the "AI analysis" section, whose three rows named
`src/main/services/ai/**`, `AnalysisTab.tsx` and `AIConfig.tsx`, and the exclusion row for
`src/main/services/openrouter.ts`. #1646 removed that feature, and none of the four paths exists.
`tests/jevLens/backstop.test.ts` now fails while an include-list entry matches no tracked file, so
a change that deletes or renames a listed file corrects its row too.

On the same day `src/main/services/mhtmlPartsClient.ts`, `src/main/services/mhtmlPartsHandler.ts`
and `src/main/services/mhtmlPartsProcess.ts` were added to the Capture lifecycle table at blocking
tier with #2183, in the change that creates them. They run the reader in `mhtmlParts.ts` in a
process of its own and carry its answer to the main process, so a fault there could show a wrong
or an empty list of parts for a Capture. None of the three matched an entry before these rows.

On the same day `src/main/services/archiveEncryption.ts` was added to Export, reporting, archive at
blocking tier, in the change that creates it (#418). It turns the finished Case Archive into the
encrypted bytes an export writes, and turns them back. The archive inside, its `packageHash` and the
signed `archive-export` entry come from the already-listed `caseArchive.ts` and do not change. No
entry or glob names the new file, so without the row an edit touching only it would match no entry.

On the same day `src/packages/pdf-document/**` and `src/main/services/pdfReader/**` were added to
the Capture lifecycle table at blocking tier, in the change that creates them (#1190). They read an
uploaded PDF's text and metadata for the Data screen's PDF tab, and nothing they return is stored
or signed yet. The second step of #1190 is to record that reading in a signed `derivation` entry,
so the rows come first, as they did for `src/packages/tool-report/**`. Neither folder matched an
entry before these rows.

On 2026-12-30 `src/packages/image-exif/**` and `src/main/services/exifReader/**` were added to the
same table at blocking tier, in the change that creates them (#47). They read the camera, date and
location an uploaded image states, for the Data screen's Properties tab, and nothing they return is
stored or signed yet. The second step of #47 is to record that reading in a signed `derivation`
entry, so the rows come first, as they did for the PDF reader. Neither folder matched an entry
before these rows.

On 2026-12-30 `src/shared/operatorStatement.ts` was added to Export, reporting, archive at blocking
tier with #2594, in the change that creates it. It holds the statement `report.html` makes in the
Operator's name and the line that names the Operator, which `reportHtml.ts` held until then. An edit
there changes what an export says for the Operator, and what the Export dialog shows before the
export.

On the same day `src/main/services/reportFile.ts` and `src/main/services/toolReportReading.ts` were
added to the same table at blocking tier, in the change that creates them (#2299). The first holds
the bounded read that the already-listed `staging.ts` used for a pooled tool report, moved out so
that a committed report is read the same way. The second checks a committed file against its signed
entry before the Data screen lists its records. Neither file matched an entry before these rows.

On the same day `src/renderer/components/export/ArchiveEncryption.tsx` was added to Export,
reporting, archive at blocking tier with #418, in the change that creates it. It decides whether
the passphrase typed twice in the Export dialog is accepted, as `AnnotationChoices.tsx` holds
another part of that dialog's choices.

On the same day `src/main/services/derivationRecorder.ts` and `src/main/services/signedFiles.ts`
were added to the Capture lifecycle table at blocking tier, in the change that creates them
(#1190). The first stores what was computed from an Exhibit at its commit and signs a `derivation`
entry for it. The second says which files of a Case an `exhibit` or `derivation` entry names, so that
Clean Orphans leaves them. The rows for `src/main/services/pdfReader/**` and `operatorName.ts` changed with it: a
PDF's text and metadata are signed from this change on. Neither new file matched an entry before
these rows.

On the same day the rows for `src/packages/image-exif/**` and `src/main/services/exifReader/**`
changed (#47): what an image states of the camera, date and location is signed from that change on.

On the same day `src/main/services/derivedFileRecovery.ts` and
`src/main/services/toolReportRecording.ts` were added to the same table at blocking tier, in the
change that creates them (#2299). The first restores the database row of a Derived File whose
`derivation` entry is signed and whose row is lost. The second stores and signs the list read from
a committed tool report. The rows for `src/packages/tool-report/**`, `derivationRecorder.ts`,
`toolReportReading.ts` and `exhibits.ts` changed with it. Neither new file matched an entry before
these rows.

### Known gap: carve-outs are caught by review, not by a check

Nothing detects a file being split out of an include-list path. The rename-detection-off rule
under "List format" catches the move itself, because that diff still names the old path, and
nothing after it — once the carve-out has merged, edits touching only the new home match no
entry. That is why each amendment above was needed, and every one of them was written because a
person or an agent noticed while reading a diff.

Whether that is the intended control or a gap worth closing with a check is open (#1410). Read
this as an unresolved gap rather than a decision already taken. It has happened in practice:
two further carve-outs from `src/main/index.ts` sat on neither list until 2026-11-09 (#1409).

### New displays of stored evidence bring their own row

A change that adds a component that displays stored evidence adds the component's row to
"Interpretation surfaces (renderer)" in the same pull request. Nothing detects a missing row, so
the author adds it and the reviewer looks for it.

## List format

These lists are the seed for a machine-consumed file, so entries follow fixed rules. Anything
seeded from this document should be checked against them.

- **One repository-relative glob per entry.** No table row or bullet combines two paths; a rule
  that needs two paths gets two entries. This is what makes the tables extractable by cell.
- **Paths are repository-relative POSIX paths** with no leading `./` or `/`, so they compare
  directly against `git diff --name-only` output. Matching is case-sensitive, and directory
  separators are always `/`.
- **A `**` segment crosses directory separators.** An entry ending in a `**` segment means that
  directory and everything beneath it, recursively. An entry with no wildcard matches exactly one
  file.
- **Run the diff with rename detection off** (`git diff --name-only --no-renames`), so moving a
  file out of an evidence path still trips the backstop on the old path.
- **Only the include list feeds the matcher.** The exclusion list is a review record of paths
  deliberately left out, not a subtraction pass applied on top. Blanket
  exclusion-over-inclusion would be wrong here: `src/renderer/components/dashboard/**` is
  excluded while `src/renderer/components/dashboard/cases/DataExplorer.tsx` and
  `src/renderer/components/dashboard/cases/ImportCaseDialog.tsx` are included, and a blanket
  override would silently drop them. If a future tool does consume both lists, **the more
  specific pattern wins** — an exact path beats a directory glob, and among globs the one with
  the longer literal prefix before its first wildcard beats the shorter.

## Tiers

Added 2026-08-23 by ADR-0014. Every include-list entry carries a tier, and the tier decides what a
hit costs.

**blocking.** A change on this path can alter an evidentiary result or its interpretation. The
backstop finding is blocking, the PR owes the ADR-0004 obligations (an Evidence impact section, a
known-answer test or a written justification, preserved backward verification), it gets human
review, and it never auto-merges.

**advisory.** The path is real evidence surface, but it is shared with a lot of code that is not.
A hit produces a one-line reviewer disposition naming which region the diff touched. It owes no
Evidence impact section and does not by itself make the PR evidence-affecting. A reviewer who finds
the diff *does* reach evidence behaviour relabels the PR blocking and the full obligations apply.

The `evidence-affecting` label applied at triage is unchanged and still the primary trigger. The
tiers govern the mechanical backstop only. A labelled PR owes the full obligations whatever its
diff touches.

### Why the tiers exist

ADR-0005 asked for a mechanical backstop because "looks harmless" is the judgment that fails under
review pressure. That reasoning holds. What did not hold is treating every entry as equally
load-bearing: judgment calls 1, 3 and 10 below predicted, before the pilot ran, that
`ipcHandlers.ts`/`ipc.ts` wholesale, `pnpm-lock.yaml` and the distribution block would fire on
changes that could not touch an evidentiary result, and pre-authorised dropping them if that
proved out.

It proved out. Measured 2026-08-23 over every PR that has carried the label, matching this
document's own include list (extracted by cell per the rules above) against
`git diff --name-only --no-renames` for each merge:

| | Count |
|---|---|
| PRs labelled `evidence-affecting` | 41 |
| of those, merged | 38 |
| merged PRs in the repository overall | 349 |
| labelled merges hitting a narrow-block glob | 26 |
| labelled merges hitting only broad-block globs | 11 |
| labelled merges hitting no include-list glob at all | 1 |

Broad-block means the cross-process contracts block, the software distribution block, or
`src/main/services/db/**`. The eleven include the cross-case recent-activity feed, the UI density
setting, the `tests/` typecheck gating and its reapply, the preload namespace rename, and two
PRs hardening the release supply chain. The one no-hit is #532, a threat-model documentation change labelled by triage
judgment alone, which is the label working as designed.

Four of the twenty-six narrow hits are incidental brushes rather than evidence work, and they are
the more misleading class because they read as substantive:

- **#786** hit `src/renderer/components/export/**` by adding `data-tour="export"` to a `div` in
  `ExportMenu.tsx`. The whole diff is a coach-mark tour.
- **#455** and **#357** hit the same glob changing error handling in `ExportComplete.tsx` and
  `ExportMenu.tsx`. Neither shapes a package.
- **#478** hit `src/main/index.ts` moving window sizing out to `resolveWindowSize`. That file is
  listed for the evidence-viewer invariants, webview navigation blocking and sandbox
  `webPreferences`, and the diff went nowhere near them. The file it moved the sizing into,
  `src/main/windowSize.ts`, is on the exclusion list below (#515).

So 16 of 38 labelled merges, 42%, touched no path where the change could have altered an
evidentiary result.

The tiers do not clear all sixteen. Re-running the same measurement against the tiered list,
**13 of 38 now classify advisory or no-hit and 25 stay blocking.** The gap is `src/main/services/db/**`,
kept blocking deliberately because it holds the evidentiary records, which leaves #677 (the
cross-case recent-activity feed) and #435 firing on a repo read. That is a known residual, not an
oversight: narrowing `db/**` to something that distinguishes a read from a write is a real piece of
work and it is not this one.

### Known exposure of the advisory tier

Recorded rather than resolved, because the tier assignment is a deliberate trade.

`src/main/services/settings.ts` is advisory, and it persists the operator identity that
`src/main/services/certification.ts` embeds verbatim in an export certification. A change there can
therefore reach a shipped package without a blocking finding. The judgment is that the certification
path itself is blocking and is where such a change becomes visible. If an advisory-tier defect ever
does reach `main` through this route, that is the evidence to promote the entry, and it should be
promoted rather than argued with.

`src/main/index.ts` stays blocking despite its only observed fire being incidental. One file's noise
does not buy dropping the evidence-viewer invariants, and the better fix for the specific carve-out
that caused it was to record the carved-out file as an exclusion (#515), which is now done.

## Include list

### Acquisition (extension → capture server)

| Path | Tier | Why |
|---|---|---|
| `extension/src/background.ts` | blocking | Orchestrates MHTML/screenshot/text capture; caches response headers anchored into the signed manifest |
| `extension/src/content.ts` | blocking | In-page capture: screenshot stitching, DOM mutation during capture, selector matching over page text |
| `extension/src/toast.ts` | blocking | Injects DOM before/during capture — its markup can land inside captured bytes |
| `extension/src/selectionBar.ts` | blocking | Injects the in-page selection bar, whose DOM can land inside captured bytes, the same failure mode as `extension/src/toast.ts` (W25). Added 2026-11-09 (#967) |
| `extension/src/captureSuppression.ts` | blocking | The suppress and restore boundary every injected element registers with, so that no extension interface appears in a screenshot or archived DOM. Added 2026-11-09 (#967) |
| `extension/src/captureHygiene.ts` | blocking | The background's fallback strip of injected extension interface from a tab before its frames are taken; a wrong match removes a page's own element from the evidence. Added 2026-11-09 (#967) |
| `extension/src/utils/api.ts` | blocking | Builds the multipart capture payload that becomes hashed evidence and manifest fields |
| `extension/src/utils/headers.ts` | blocking | Deterministic header normalization anchored into the hash-chained manifest |
| `extension/src/popup/popup.tsx` | blocking | Routes a capture to a case (chain-of-custody routing) |
| `extension/src/popup/PopupApp.tsx` | blocking | The popup itself since #387: picks the case a capture is routed to, and gates the capture button on the ignore rules |
| `extension/src/popup/pageStatus.ts` | blocking | Derives what the popup tells the operator about a page, including whether a capture would be refused |
| `extension/src/messages.ts` | blocking | The popup/background contract carrying the block reason and the rules-loaded flag the capture route gates on |
| `extension/manifest.json` | blocking | Acquisition permissions; ships in the release zip |
| `src/main/services/captureServer.ts` | blocking | Ingest endpoint: upload validation, case routing, ingest-time selector matching |
| `src/shared/urlPatterns.ts` | blocking | The ignored-URL matcher both sides run: it decides what never enters a case at all, and names the rule recorded as the reason for the absence |
| `src/shared/urlCanonicalize.ts` | blocking | Canonical URL identity for the extension attach routes: decides which Capture a Tag or Note binds to, and whether an attach request ingests its payload or binds to an existing Capture |
| `src/shared/extensionVersion.ts` | blocking | Decides the extension version every new Capture records, which the PDF cover, `report.html` and a Case Archive's `data.json` carry, and maps the package version into the manifest the release zip ships (#726). Added 2026-11-10 |
| `src/shared/localAddress.ts` | blocking | The address classification the viewer's Capture link, the background capture and the viewer's Wayback link lookup run: it decides which links and redirects a background capture refuses to render and store (#1726), and which link addresses are never sent to archive.org (#1737). Added 2026-10-16 |
| `src/shared/waybackLinkBatch.ts` | advisory | Decides which link addresses a Wayback batch discloses to archive.org (#1738): the list the confirmation shows after de-duplication and the 50-address cap, and main's refusal of a confirmed list that names an address twice or one its own address check rejects. Advisory, because the answers are not stored, anchored or exported, so it changes no evidentiary result; the refusal rule it calls stays in `src/shared/localAddress.ts`, and the single-link refusal sits in `src/main/ipcHandlers.ts`, also advisory. Added 2026-10-26 |
| `src/shared/wayback.ts` | blocking | Decides which pinned archive.org references `report.html` counts as snapshots of the captured URL and which it lists apart, and parses the archive.org link that `waybackMachine.ts` checks before a pin is stored. A rule that matches too much makes the report claim an address nothing established. Added 2026-12-29 (#867) |
| `src/main/services/exclusionPolicy.ts` | blocking | Resolves the per-case exclusion list into the answer the acquisition routes check before ingest, so it decides what those routes refuse. Not every route asks: the pipeline self-test (`POST /api/captures/test`) is a documented exception, so read the call sites rather than assuming coverage is total |
| `src/main/services/serverToken.ts` | blocking | Authenticates ingest; weakening admits spoofed captures into the evidence chain |
| `src/main/services/companionPairing.ts` | blocking | Decides which browser is paired and which session tokens the Capture Server accepts; the same reasoning as `serverToken.ts`. Added 2026-12-28 (#2379) |
| `src/shared/companionPairing.ts` | blocking | The key exchange, proofs and session token both ends of a pairing run; a proof that accepts too much admits spoofed captures. Added 2026-12-28 (#2379) |
| `extension/src/utils/pairing.ts` | blocking | The extension's half of pairing: checks that Birdbrain is what answers before a Capture is sent to it. Added 2026-12-28 (#2379) |
| `src/shared/companionRelay.ts` | blocking | The fixed list of commands, parameters and scripts that may cross the Companion relay, the check both ends apply, and the proof on each message. Added 2026-12-28 (#2379) |
| `src/main/services/companionRelay.ts` | blocking | The app's end of the relay: decides what is sent to a tab of the Operator's browser and accepts what comes back. Added 2026-12-28 (#2379) |
| `extension/src/relay.ts` | blocking | The Companion's end: holds each command to the list whatever the app asks for, and ends the session when the tab leaves its page or the Operator stops it. Added 2026-12-28 (#2379) |
| `src/main/services/companionCapture.ts` | blocking | The capture engine over the relay: decides when a page is captured, takes the screenshot, MHTML, page text and PDF, states what is absent, and abandons a Capture whose page changed or held Birdbrain's own interface. Added 2026-12-29 (#2380) |
| `src/main/services/birdbrainUi.ts` | blocking | The script that counts Birdbrain's own interface on a page. A `companion` Capture, and a Capture in a launched browser, is abandoned when it finds any. Moved from `companionCapture.ts` on 2026-12-31 (#2951) |
| `src/shared/launchedCompanion.ts` | blocking | The calls the app makes into the extension of a browser it launched, the pairing it hands over and the route the extension asks for a Capture on. Added 2026-12-31 (#2951) |
| `src/main/services/session.ts` | blocking | Active-case state deciding which case a capture is filed under |
| `src/main/services/recapture.ts` | blocking | Recapture queue re-acquiring URLs as new evidence |
| `src/main/services/backgroundJobPool.ts` | blocking | The rules `recapture.ts` applies to decide how many background renders run at once, which jobs share a site and so are not started side by side, and when free memory holds a second render (#2132). Added 2026-11-09 |
| `src/main/services/backgroundRenderer.ts` | blocking | Headless render producing the artifacts that get hashed |
| `src/main/services/localAddressPolicy.ts` | blocking | Applies that classification to recapture links and each redirect hop, and holds the test-only loopback switch a packaged build ignores (#1726). Added 2026-10-16 |
| `src/main/services/egress.ts` | blocking | The Egress (ADR-0032): the proxy configuration every render, the Wayback pane and update checks receive, the routed fetch for the TSA request, the Wayback lookup and the filter lists, and what a signed capture entry records about the route (#1695). Added 2026-10-17 |
| `src/main/services/consentBlocker.ts` | blocking | Suppresses consent overlays during recapture — alters acquired page content |
| `src/packages/transaction-record/**` | blocking | Turns the browser's network events into the exchanges a Transaction Record holds and the inventory counts of what it lacks, and a main document's `securityDetails` into Bound TLS Details |
| `src/main/services/transactionRecorder.ts` | blocking | Sets up each debugger session of a background render, decides which events and bodies reach the Transaction Record and under what budget, and whether the record is present or `failed` (#1929). Added 2026-10-26 |
| `src/packages/capture-finish/**` | blocking | Finishes a `background` or `launched` Capture once its recording has stopped: writes the Transaction Record from what the recording collected and states its inventory part and Bound TLS Details or why they are absent, prints the PDF under its height and size limits, and assembles the inventory the `capture` entry signs. Each Capture Method supplies its own bounds, checks and signed facts. Added 2026-11-16 |
| `src/main/services/testCertificateAllowance.ts` | blocking | Holds the test-only switch that makes a render accept one TLS leaf, which a packaged build ignores (#1929). Added 2026-10-26 |
| `src/main/services/launchedBrowser/**` | blocking | Starts the browser the Operator browses in and drives it (#1831): which executable runs, with which switches and browser profile, which commands the engine may send it, and the Egress checks that refuse to start it or close it when its traffic could leave around the proxy. Since #1832 it also records each tab, removes credential values and request bodies, takes clicked Captures and picks the shortcut's tab. Added 2026-11-03, amended 2026-11-05 |
| `src/renderer/components/launchedBrowser/CaptureControl.tsx` | blocking | Names the tab a clicked Capture in the launched browser takes and sends it, with the Operator's Scroll-to-load choice (#1832). Added 2026-11-05 |
| `src/renderer/components/launchedBrowser/TabPicker.tsx` | blocking | Picks the tab a Capture takes when the shortcut cannot tell which tab is meant (#1832). Added 2026-11-05 |
| `src/renderer/components/launchedBrowser/captureSessionPanelModel.ts` | blocking | `captureTarget` decides which tab the Capture control names and takes, and the tab flags say whether a Capture of it carries a Transaction Record (#1832). Added 2026-11-05 |
| `src/renderer/components/launchedBrowser/StartDialog.tsx` | blocking | Sends the passive rule the Operator chose, or the one a joined Capture Session holds, with the launch; each `launched-passive` Capture's entry signs that rule as `passiveRule` (#600). Added 2026-12-13 |
| `src/renderer/components/launchedBrowser/startDialogModel.ts` | blocking | Decides which passive rule each choice in the start dialog names, and which rule a launch that joins a running Capture Session takes; each `launched-passive` Capture's entry signs that rule as `passiveRule` (#600). Added 2026-12-13 |

### Integrity core (hash, manifest, signing, trusted time, verification)

Assurance boundary for this block, stated so the rationales do not overclaim: the manifest chain
and the RFC 3161 token cover **different things**, and neither substitutes for the other. The
timestamp request's message imprint is the capture's `contentHash` (`buildTimestampRequest` in
`src/main/services/timestamp.ts`), so a granted token dates *the captured bytes* — it says nothing
about whether the manifest chain around them is intact. The chain, conversely, covers manifest
entries but is signed with the installation-local keypair generated and held by this install
(`src/main/services/signingKey.ts`), so it detects edits made *without* that key and is not
independent of the Operator who holds it.

| Path | Tier | Why |
|---|---|---|
| `src/main/services/manifest.ts` | blocking | Hash-chained, signed audit manifest append/verify. The chain detects edits made without the installation-local signing key; it is not an Operator-independent guarantee |
| `src/shared/manifestEntryRules.ts` | blocking | The schema version a reader needs for each Manifest Entry type and for each field a later schema added. `appendManifestEntry` stamps it on the entry and `ManifestEntrySchema` refuses an entry stamped lower, so a wrong value writes entries that an older verifier reports as a broken chain, or that it cannot read at all. The chain result's capture fields take their names from it too. Moved out of `src/main/services/manifest.ts` and `src/shared/schemas.ts`. Added 2026-11-16 |
| `src/main/services/signingKey.ts` | blocking | Manifest signing keypair generation/storage/signing — the key the chain's assurance is bounded by |
| `src/main/services/osKeyStore.ts` | blocking | Decides whether this machine can protect the signing key at rest, and encrypts and decrypts it. A wrong answer stores the key readable without the question that `signingKey.ts` asks, and reports it as protected. Added 2026-12-30 (#588) |
| `src/main/services/timestamp.ts` | blocking | RFC 3161 `TimeStampReq` construction (message imprint = the capture's `contentHash`) and TSA round-trip. The token dates the content; it does not prove manifest-chain integrity |
| `src/main/services/timestampWorker.ts` | blocking | Async timestamping worker writing manifest entries |
| `src/main/services/staging.ts` | blocking | The Staging Pool (#1148): upload hashes bytes on arrival outside the chain, commit writes the `exhibit` entry and the row, discard removes both |
| `src/main/services/trustedTime.ts` | blocking | Per-capture trusted-time status resolution |
| `src/main/services/tlsCertChain.ts` | blocking | TLS chain corroboration anchored into signed manifest entries |
| `src/main/services/installationId.ts` | blocking | Installation identity in manifest entries and certification |
| `src/shared/verify/**` | blocking | Verification core: canonical JSON, chain, signature, RFC 3161 token, package verifier |
| `src/verifier/**` | blocking | Standalone verifier CLI (fs+crypto-only constraint) |
| `src/packages/evidence-package-layout/**` | blocking | The Package Layout: the exporter, Package Verification and `verify.sh` read every Evidence Package path from it, so changing a name changes where verification looks for that file in every package already exported. It also names the member and lineage chain files in a Case directory, which the manifest, the Shared Case sync modules and Case Archive export and import read. Added 2026-10-26 with #1904, which put the Transaction Record and PDF paths in it |
| `src/packages/evidence-package-contents/**` | blocking | The Package Contents: decides which files an Evidence Package or a Working Copy encloses for its Timestamp Tokens, non-Capture Exhibits and Derived Files, and the package path of each. `report.html`, `evidence.json`, `certification.html` and the zip are all written from its result, so a wrong decision is a file a signed entry anchors and the package lacks, or a file the documents name and the zip does not hold. Added 2026-11-16, moved out of `src/main/services/export.ts` |
| `src/main/index.ts` | blocking | Wires the evidence-viewer invariants: sandboxed `webPreferences` on its windows, and the guest hooks (`will-attach-webview`, the window-open and navigation handlers, the guest sessions' permission handlers and request filter) that apply the decisions `src/main/webviewPolicy.ts` takes; boots DB/capture server/installation id |
| `src/main/webviewPolicy.ts` | blocking | Decides each `<webview>` guest's policy per partition: which URLs and request hosts the MHTML and legacy HTML evidence viewers may load, with scripts off, navigation blocked and no permission granted, and which the Wayback replay pane may. Split out of the included `src/main/index.ts` by #856, and left off both lists until #1409. Added 2026-11-09 |
| `src/main/webviewAttachedUrls.ts` | blocking | Records the `src` each `<webview>` guest was admitted on, which the request filter in `src/main/index.ts` passes to `decideWebviewRequest` as the one `file:` URL that guest may read. A wrong binding gives an evidence viewer another file on the machine. Added 2026-12-13 with #896 |
| `src/main/storageRootUrl.ts` | blocking | The storage root as a file URL, under which `decideWebviewAttach` admits an evidence viewer's artefact on a network share. Split out of the included `src/main/index.ts` by #896. Added 2026-12-13 |

### Capture lifecycle, storage, parsing, extraction

| Path | Tier | Why |
|---|---|---|
| `src/main/services/captureLifecycle.ts` | blocking | Ingest/delete pipeline: hashing, manifest entries, trusted-time reconciliation |
| `src/main/services/captureRow.ts` | blocking | Maps a signed `capture` entry to the `captures` row the ingest, a Duplicate and the received-row writer insert: which entry field lands in which column, and what each writer states beside the entry. A defect here leaves a row saying something its entry does not. Added 2026-11-16 |
| `src/main/services/operatorName.ts` | blocking | The operator gate (X47): capture admission, recapture, duplicate, deletion, the Staging Pool commit, the recorder of a derivation at commit, the trusted-time worker, the Shared Case pull and the Exhibit backfill refuse to sign an entry when it returns an empty name, so a change here decides whether an entry can name nobody. Added 2026-11-10 (#1332) |
| `src/main/services/captureStore.ts` | blocking | Owner of capture artifact bytes on disk |
| `src/main/services/exhibitNumbering.ts` | blocking | Takes the next Exhibit Number from the signed chain (X45), the number new capture and Exhibit entries record and a citation names. Added 2026-10-01; it shipped off the list with #1660 |
| `src/main/services/exhibitBackfill.ts` | blocking | Startup backfill that appends signed `renumber` and `derivation` entries and anchors each Derived File's `outputHash`. Added 2026-10-01; it shipped off the list |
| `src/main/services/thumbnails.ts` | blocking | Renders the thumbnail bytes the backfill hashes into a signed `derivation` entry; those Derived Files ship in evidence packages and the package verifier binds them. Moved from the exclusions on 2026-10-01 |
| `src/main/services/storage.ts` | blocking | Storage root and case directory layout |
| `src/main/services/storageFolderCheck.ts` | blocking | Decides whether another folder may become the storage root: a copy it wrongly accepts leaves Captures missing after the restart (#2338). It reads both folders and writes to neither. Added 2026-12-29 |
| `src/main/services/pendingStorageFolder.ts` | blocking | Opens the storage folder that waited for a restart, once `src/main/services/storageFolderCheck.ts` has passed it again, and otherwise keeps the old one: it decides which storage root a start uses (#2338). Added 2026-12-29 |
| `src/main/services/mhtmlDecoder.ts` | blocking | MHTML parsing feeding text extraction |
| `src/main/services/mhtmlParts.ts` | blocking | Reads a Capture's stored MHTML and states its parts: the boundaries, types, byte offsets, sizes and per-part SHA-256 it returns over IPC, for the MHTML Parts tab planned in #991. Added 2026-11-10 with #991 |
| `src/main/services/mhtmlPartsClient.ts` | blocking | Sends the path of a Capture's stored MHTML to the process that reads it and lists its parts, and decides which answer is passed on as the listing and which is a failure. Added 2026-12-29 with #2183 |
| `src/main/services/mhtmlPartsHandler.ts` | blocking | Runs the reader of `mhtmlParts.ts` in that process and turns a read error into an answer the main process rejects on. Added 2026-12-29 with #2183 |
| `src/main/services/mhtmlPartsProcess.ts` | blocking | The entry of that process: passes the request to the handler and the answer back. Added 2026-12-29 with #2183 |
| `src/main/services/dataExtractor.ts` | blocking | IOC extraction pipeline entry |
| `src/main/services/extraction/**` | blocking | Source selection, sanitizer, IOC adapter, validators — determine extracted results |
| `src/main/services/db/**` | blocking | All evidentiary records: schema, repos, dbAdmin row edit/restore/purge |
| `src/main/services/selectorLifecycle.ts` | blocking | Retro-matching writes `selector_matches` rows that ride in case archives |
| `src/main/services/safeRegex.ts` | blocking | Regex evaluation deciding those persisted matches (follows the selector cluster call below) |
| `src/main/services/selectorMatch.ts` | blocking | The Selector matcher: decides which Selectors a Capture's text matches, and so which persisted matches the Selector repo writes (follows the selector cluster call below). Added 2026-11-03 |
| `src/packages/tool-report/**` | blocking | Reads a Maigret or Sherlock report's bytes into records through one adapter per format, or refuses the file, and encodes a record list into the stored form that a signed `derivation` entry anchors (ADR-0061). A wrong field mapping or a changed stored form is a wrong statement about what a report held (#2405). Added 2026-12-06 |
| `src/main/services/derivationRecorder.ts` | blocking | The one recorder of a derivation, at a commit or when the Operator asks (#1190): finds the verified `exhibit` entry this installation signed, refuses bytes that were not computed from the file that entry names, stores the output beside the Exhibit, and signs a `derivation` entry for it. It signs no second entry for a reading that is signed already, and takes a file left at the output's name only when it holds the same bytes. For a tool report it also takes an Exhibit from a Case Archive imported here. A defect here signs a statement about the wrong file, or an entry whose file is not there. Added 2026-12-30 |
| `src/main/services/derivedFileRecovery.ts` | blocking | Restores the row of a Derived File from the `derivation` entry its Exhibit's author signed, when the entry's parent hash and the stored file's hash both match. An export runs it before it collects the rows, and an Evidence Package stops when it reports a signed file with no row as missing or changed. A row restored for the wrong file, or for another member's rejected entry, puts that file into an Evidence Package as part of the Exhibit (#2299). Added 2026-12-30 |
| `src/main/services/toolReportRecording.ts` | blocking | Reads a committed attachment's signed bytes through the tool-report package and has the list stored and signed as `transform:<adapter id>.v<version>`, at the commit or when the Operator asks. It refuses an Exhibit another member added. A defect here signs a list the report does not hold, or says that nothing was signed when something was (#2299). Added 2026-12-30 |
| `src/main/services/signedFiles.ts` | blocking | Says whether an `exhibit` or `derivation` entry of a Case names a file, for Clean Orphans, which deletes without a record (#1190). It answers that it cannot tell when the Manifest is missing, empty, cut short or does not verify, and Clean Orphans then keeps the file. A wrong `unsigned` lets it delete a file the Manifest still names. It does not cover the files of a `capture` entry, which gives an id and hashes and no path. Added 2026-12-30 |
| `src/packages/pdf-document/**` | blocking | Reads a PDF's text by page and its metadata, names the pages and character maps its library reports a loss for, and says when it reports a damaged file or a property left out. Such a report dropped without a word is a wrong statement about what a document says, and so is a claim that the text is whole, since the library does not report every loss (#1190). It also finds the earlier versions a PDF holds and the files packed in it, with their SHA-256 (#1191): a version left out, one made up, or a limit reached without a word is a wrong statement about a document's history. Nothing signs those two yet. Added 2026-12-29 |
| `src/main/services/pdfReader/**` | blocking | Finds a stored PDF by its Exhibit or pooled row, checks its bytes against the row's SHA-256, and has them parsed in a process of its own; it states why a file was not read. At a commit it checks them against the signed `exhibit` entry instead, decides whether the text and metadata are whole enough to sign, and lays out both stored files (#1190). It reads the earlier versions and the packed files in processes of their own, and stores neither (#1191). Added 2026-12-29 |
| `src/packages/image-exif/**` | blocking | Finds the EXIF data in an image file and reads the camera, date and location from it, and tells a file without EXIF data from one it could not read any from. A wrong date, hemisphere or time zone is a wrong statement about what a photo says, and so is a claim that it says nothing. At a commit the fields it gives as the file writes them are signed (#47). Added 2026-12-30 |
| `src/main/services/exifReader/**` | blocking | Finds a stored image by its Exhibit or pooled row, checks its bytes against the row's SHA-256, and has its EXIF data read in a process of its own; it states why a file was not read. At a commit it checks them against the signed `exhibit` entry instead, decides whether the reading is whole enough to sign, and lays out the stored file (#47). Added 2026-12-30 |
| `src/main/services/reportFile.ts` | blocking | The one route from a stored tool report to its bytes: opens the file once, checks its size before it reads a byte, and stops one byte past the size allowed. A read that took another file's bytes, or part of a file, would hand the reader a report nobody stored (#2299). Added 2026-12-30 |
| `src/main/services/toolReportReading.ts` | blocking | Reads a committed tool report for the preview on the Data screen. It finds the `exhibit` entry on the chain its author signed, and hands over bytes only when they match the size and Content Hash that entry signs, never the row's. Where a list is signed, it shows the stored list only when the file matches the hash the `derivation` entry signs. A list shown for changed bytes, or shown as anchored without such an entry, is a wrong statement about what the Exhibit says (#2299). Added 2026-12-30 |

### Annotation, redaction, notes-to-evidence binding

| Path | Tier | Why |
|---|---|---|
| `src/main/services/annotations.ts` | blocking | Persists annotation shapes incl. redaction rects burned into exports |
| `src/main/services/burnAnnotations.ts` | blocking | Composites annotations/redactions onto exported pixels |
| `src/main/services/renderAnnotationsSvg.ts` | blocking | Shape rendering for burn-in — a wrong redact rect leaks or destroys content |
| `src/main/services/reportAnnotations.ts` | blocking | Decides which members' annotations and Redactions each report image carries, what its legend lists, when an image is left out, and what a Working Copy holds in place of an uploaded image with a Redaction. Added 2026-12-18 |
| `src/shared/annotationCopies.ts` | blocking | Decides which annotations that two layers hold are drawn, and which author the report names for each. Added 2026-12-18 |
| `src/shared/annotationGroups.ts` | blocking | Maps each kind of annotation to the export switch that leaves it out; a Redaction in another group would be left out by the wrong switch. Also decides whether an export includes pins, and so whether `notes.md` holds the notes on them. Added 2026-12-18 |
| `src/main/services/noteAnchorResolver.ts` | blocking | Binds notes to hash-covered text |
| `src/shared/noteDoc.ts` | blocking | Note document model + text derivation (feeds FTS and exported reports) |
| `src/shared/noteAnchor.ts` | blocking | Anchor model deciding which evidence a note points at |
| `src/renderer/components/captures/annotation/**` | blocking | Annotation editing incl. the redact tool |

### Export, reporting, archive

| Path | Tier | Why |
|---|---|---|
| `src/main/services/export.ts` | blocking | Evidence-package export: hashing, evidence.json, verification, burn-in |
| `src/main/services/pdfExport.ts` | blocking | PDF disclosure rendering |
| `src/main/services/captureMethodFacts.ts` | blocking | Finds the signed entry of one Capture over a chain it verifies, and gives the Capture details panel its method facts and the single-Capture PDF its Persona label and its time limit (#798). A defect here puts another Capture's Persona, or an edited one, on the PDF, or states a limit from the wrong chain. Added 2026-12-30 with #543 |
| `src/main/services/reportHtml.ts` | blocking | Forensic report renderer inside packages |
| `src/main/services/certification.ts` | blocking | Export certification document |
| `src/shared/trustedTimeDisclosure.ts` | blocking | Labels and fallback phrases for trusted time that `report.html`, `certification.html` and the PDF cover print, the phrase for timestamping switched off, which only the first two print, and the sentence that states a time limit (#798), which the package verifier prints too. Added 2026-12-29 with ticket W3.4 of #2361 |
| `src/shared/operatorStatement.ts` | blocking | The statement `report.html` makes in the Operator's name, in both its forms, and the line that names the Operator, which the report's cover prints too. The Export dialog shows the same words. Added 2026-12-30 with #2594 |
| `src/main/services/verifyRunbook.ts` | blocking | By-hand verification runbook shipped in packages |
| `src/main/services/verifyScript.ts` | blocking | `verify.sh`, the runbook's executable form, shipped in packages and hashed into `packageHash`. Added 2026-09-19 with #1156: it binds exhibit and derived-file bytes to the chain, so a defect here reports a tampered package as verified |
| `src/main/services/verifyProcedure.ts` | blocking | The verification step list: step numbers, titles, citations and jq recipes that `verify.sh`, `VERIFY.md` and the report read. Added 2026-10-03; a defect here misnumbers or misspells a step in every package |
| `src/main/services/caseArchive.ts` | blocking | Archive export/import with id remapping |
| `src/main/services/archiveEncryption.ts` | blocking | Encrypts a Case Archive with a passphrase and opens it again (ADR-0071). A defect here can write an archive that nobody can open, or one that opens to other bytes. Added 2026-12-29 (#418) |
| `src/main/services/importIdMaps.ts` | blocking | Checks and composes the import id maps that bind a renamed row to its signed entries and decide which Derived Files a Case Archive carries (#1017) |
| `src/main/services/zip.ts` | blocking | Evidence container write |
| `src/main/services/zipRead.ts` | blocking | Evidence container read |
| `src/main/services/packageFile.ts` | blocking | Hashes each file an export encloses and reads it again for the zip and the report's screenshot, stopping the export when the second read differs. Encodes the images of a report as it is hashed and written (#2304). Added 2026-11-28 (#932) |
| `src/main/services/csvEscape.ts` | blocking | Escaping behind CSV exports of case data |
| `src/renderer/components/export/ExportDialog.tsx` | blocking | Export options directly shape the package. Narrowed from `src/renderer/components/export/**` on 2026-08-23. See the tier amendment |
| `src/renderer/components/export/AnnotationChoices.tsx` | blocking | The switches that choose which annotations the report draws, Redactions among them. Added 2026-12-18 |
| `src/renderer/components/export/ArchiveEncryption.tsx` | blocking | The switch and the two passphrase fields that encrypt a Case Archive (ADR-0071). A defect here can lock an archive with words the Operator did not mean, which nobody can then open. Added 2026-12-30 with #418 |
| `src/renderer/components/export/UndrawnPrompt.tsx` | blocking | Names the Captures whose annotations cannot be drawn and asks before the export goes on without them. Added 2026-12-18 |

### Interpretation surfaces (renderer)

| Path | Tier | Why |
|---|---|---|
| `src/renderer/components/captures/ForensicsTab.tsx` | blocking | Hash chain / chain status / trusted time / headers display |
| `src/renderer/components/captures/getProvenanceColor.ts` | blocking | Status-to-meaning mapping |
| `src/renderer/components/captures/MhtmlViewer.tsx` | blocking | Evidence rendering invariants (JS disabled, navigation blocked) |
| `src/renderer/components/captures/LegacyHtmlViewer.tsx` | blocking | The sibling of `src/renderer/components/captures/MhtmlViewer.tsx`, for a pre-v11 `format: 'html'` Capture: the same guest shape, with scripts off and navigation blocked. Added 2026-12-29 (#933) |
| `src/renderer/components/captures/LinksTab.tsx` | blocking | Shows the links a stored page holds, marks a link whose visible text names another host, and hands the chosen row's address to Capture link, which signs it as the new Capture's `linkHref` (ADR-0040) and prints it in the report. Added 2026-11-09 (#1728) |
| `src/main/services/captureLinks.ts` | blocking | Reads the links out of a Capture's MHTML for the Links tab. The address it reports for a row is the one Capture link signs as `linkHref`, so a wrong resolution signs a claim that the source page named an address it did not. Added 2026-11-09 (#1728) |
| `src/main/services/htmlParts.ts` | blocking | Reads a stored page's HTML parts under fixed ceilings and resolves each link's href, for `src/main/services/captureLinks.ts` and the Case search field index: the resolution that becomes a signed `linkHref`. Added 2026-11-09 |
| `src/renderer/components/captures/useLinkMenuTarget.ts` | blocking | Builds the Capture link request from the Links tab and the viewer's context menu: the address main signs as `linkHref` (ADR-0040), and the source Capture id main uses to find the source's verified entry, whose own id it signs as `linkedFromCaptureId`. Main checks that the address equals the queued URL and that the source verifies, not that the source page holds the link. Added 2026-11-09 |
| `src/renderer/components/captures/guestLink.ts` | blocking | Reads the link address out of the stored-page viewer on a right-click (`readGuestContextMenu`) and on a click (`linkClickOutcome`); that address is the one Capture link signs as `linkHref`. Added 2026-11-09 |
| `src/renderer/components/captures/WaybackPanel.tsx` | blocking | Pins Wayback corroboration refs: builds each pin from the chosen snapshot and the lookup's `checkedAt`. Replaced the `WaybackTab.tsx` entry on 2026-10-12; #856 deleted that file, and the entry matched nothing from then on |
| `src/renderer/components/captures/CaptureDownloadMenu.tsx` | blocking | Per-capture evidence export surface |
| `src/renderer/components/overview/VerifyBar.tsx` | blocking | Case-level verification display |
| `src/renderer/components/overview/overviewModel.ts` | blocking | The actual verified/tampered bucketing VerifyBar shows |
| `src/renderer/components/dashboard/cases/ImportCaseDialog.tsx` | blocking | Archive verification display + `overrideTamper` flow |
| `src/renderer/components/dashboard/cases/DataExplorer.tsx` | blocking | The Data screen shell: per-row SHA-256, anchored versus not-anchored state, Integrity Exceptions and the manifest ledger (#1149). Extraction results display + reprocess trigger before that |
| `src/renderer/components/data/**` | blocking | The Data screen's models and parts (#1149): what the artifact table says about anchoring, verification buckets and hashes is decided here |
| `src/main/services/exhibits.ts` | blocking | The Exhibit model read paths (#1147): inventory with the anchored/pooled discriminator, manifest snapshot verdict and signer segments, per-Exhibit verify, and the check of a Case's Derived Files that decides which of them an export packages. Added 2026-09-14; it shipped off the list |
| `src/main/services/exhibitCopy.ts` | blocking | Save a copy on the Data screen (#1194): hands out an Exhibit's stored bytes, refuses them when they do not match the recorded hash, and keeps the copy out of the storage root. Added 2026-12-29 |
| `src/renderer/components/settings/DatabaseAdmin.tsx` | blocking | Direct DB administration over evidence tables |
| `src/renderer/components/settings/db/**` | blocking | The DB administration views behind it (browse, row edit, utilities) |
| `src/renderer/components/settings/OperatorConfig.tsx` | blocking | Operator identity embedded verbatim in export certification |

### Shared Case sync

The sync session (#1512) is the one path by which another installation's chain entries, Exhibit
bytes and working-layer rows enter a Case directory and database. What it accepts is decided in
six modules, and who is a member in three more (#1810); the rest of the directory moves bytes or
records state.

| Path | Tier | Why |
|---|---|---|
| `src/main/services/sharing/session.ts` | blocking | Runs the pull: proves the peer's key against the roster, asks for entries, files and rows, and writes the `merge` entry that names the heads received. A defect here stores something the acceptance modules never saw, or signs a `merge` for a head this replica does not hold |
| `src/main/services/sharing/mergeHeads.ts` | blocking | Decides when a session owes a `merge` and which heads it names, from the chains as stored (#2769). A defect here leaves received work with no signed record of its receipt, names a head past the one accepted for a revoked member, or has idle copies sign entries without end. Added 2026-12-29 |
| `src/main/services/sharing/entryAcceptance.ts` | blocking | Appends a received chain segment only when the stored chain plus the segment verifies under the member's key and continues the stored head; stops before an entry from a newer schema. Decides which remote entries exist on this replica |
| `src/main/services/sharing/blobAcceptance.ts` | blocking | Writes a received file beside its path, hashes it from disk and renames it in only when the hash is the one a verified entry anchors; refuses paths outside the Case directory. Decides which remote bytes become visible |
| `src/main/services/sharing/workingRows.ts` | blocking | Signs this installation's rows on every write, tombstones instead of deleting in a Shared Case, and applies a received row only under its author's roster key and above the stored version. When a Capture of a Shared Case is deleted, keeps every other author's rows on it as signed and touches only this installation's: it tombstones them when the Capture reaches members and removes them when no member can hold it (a legacy html or imported Capture) (#1877). When a Case is first shared, signs only this installation's unsigned rows of it that are provably its own (#1910): never an older tag; a tag application only when its tag and its note or Exhibit reach members; no row that needs a Capture or Exhibit no member can hold; and, in a Case imported from any archive, this installation's own included, only rows that need a Capture or Exhibit created since the import. Later writes on an older tag sign it as before #1910. Decides what another member's notes, tags and annotations say here |
| `src/main/services/sharing/receivedEvidence.ts` | blocking | Writes the `captures`, `exhibits` and `derived_files` rows for another member's evidence only once every file its entry anchors is on disk with the anchored hash, and applies that member's `deletion` by removing the Capture and its files (#1811). Records a deletion of a Capture this replica never held when the same chain's current segment also created it, keeps the record whatever another chain claims, and refuses a `capture` or `exhibit` entry naming a deleted Capture (#1877). Decides which received Captures and Exhibits this replica lists and which it removes, and whether other members' rows on a deleted Capture are accepted |
| `src/main/services/sharing/messages.ts` | advisory | The CBOR codec and frame reader: parses every frame against a strict schema at the trust boundary and passes it on. It admits nothing by itself, since each message is checked by the module above that consumes it |
| `src/main/services/sharing/membership.ts` | blocking | Writes the Owner's signed `member-add`, `member-revoke` and `exclude` entries (#1810), and refuses before writing any roster the Shared Case walk would call invalid. Before a `member-revoke`, signs a `merge` for what the Owner stores of that chain and has not named (#2769). On the first share, signs the Owner's older rows of the Case that are provably its own, in the same transaction (#1910), and none when the Owner's chain records an `archive-export` or holds a line that does not parse as an entry. Decides which installation and key become a member, and which Exhibits the Owner marks excluded, which exports list |
| `src/main/services/sharing/rosterCache.ts` | blocking | Rebuilds `case_members` from the current segment of the Owner's chain, and keeps an empty chain file for each member in good standing (#1810). Decides which keys every session checks a peer against |
| `src/main/services/sharing/joinHandshake.ts` | blocking | The join handshake (#1810): verifies the join signature over this Owner's node id before the invite is claimed, and on the joiner checks the `welcome` before it writes the roster that the first session trusts |
| `src/main/services/sharing/base32.ts` | advisory | Base32 for the invite string (#1810). A defect here makes an invite unreadable, never admits a member |
| `src/main/services/sharing/invite.ts` | advisory | Encodes and parses the invite string at a trust boundary (#1810). The fields it returns are checked by the join handshake, not here |
| `src/main/services/sharing/inviteRegistry.ts` | advisory | Holds the hash of each open invite's secret in memory, and refuses an unknown, cancelled, used or expired one (#1810). It decides who may ask to join; the Owner's approval and the signed `member-add` decide who joins |
| `src/main/services/sharing/nodeKey.ts` | advisory | Stores the transport's node key (#1809). The node id the Owner's signed `member-add` records is its public half, so a key that changed would leave rosters naming a node this installation no longer is; it signs no entry. A session checks a peer's identity by its signing key in `hello`, whose proof names the Case, the signer and its side, and keeps a peer's ticket only when it names that member's recorded node |
| `src/main/services/sharing/sharingService.ts` | advisory | Routes each incoming stream to the join handshake or the sync session by its first message, and composes the commands behind the `sharing:*` channels (#1810). It runs one Case's sessions one after another (Sync now, the sync service's round and a join's first session), reads the roster again before each member, refuses to sync a Case whose own roster row is revoked, and ends a dialed session whose peer leaves the dial, the stream open, or any read or write idle for 30 s (#1881). It decides nothing a session stores. Two sessions on one Case at once cannot fork a chain: entry acceptance refuses a segment that does not continue the stored head and appends in the same synchronous call, so the serialization spares a spurious `peer` failure and a repeated transfer |
| `src/main/services/sharing/syncService.ts` | advisory | Decides when sessions run (#1881): a round at launch and every 60 s through the sharing service's per-Case single-flight, and the transport's start and stop. It reads no message and stores nothing. Which members a round dials comes from the roster's `revokedAtIndex`, read in `sharingService.ts`, and a session it should not have started still meets both sides' roster checks in `session.ts` |
| `src/main/services/sharing/syncState.ts` | advisory | `sync-state.json` and `members.json`, neither of them evidence, and the version high-water mark the row signing reads. A defect here can make a peer ignore a row as old, never accept one it should not |

### Cross-process contracts and configuration

| Path | Tier | Why |
|---|---|---|
| `src/main/ipcHandlers.ts` | advisory | Shapes inputs/outputs of evidence operations (see judgment call 1) |
| `src/main/ipc/**` | advisory | Handler logic moved out of `ipcHandlers.ts` by domain, so it shapes the same inputs and outputs |
| `src/preload/index.ts` | advisory | Single privileged chokepoint for every evidence channel |
| `src/shared/birdbrainApi.ts` | advisory | Builds the preload's bridge from the channel list, so it decides which channels the renderer reaches and where |
| `src/shared/ipc.ts` | advisory | Typed payloads for evidence operations (see judgment call 1) |
| `src/shared/types.ts` | advisory | Domain contracts for captures, provenance, trusted time, exports |
| `src/shared/schemas.ts` | advisory | Zod validation at trust boundaries (upload, manifest entry, settings) |
| `src/shared/constants.ts` | advisory | Manifest filename/schema version, TSA URL, size caps, default analysis prompt |
| `src/main/services/settings.ts` | advisory | Persists TSA URL, operator identity, capture prefs, key encryption |
| `src/main/services/waybackMachine.ts` | blocking | Corroboration lookups pinned as evidence references, and holds the test-only switch for the lookup's address, which a packaged build ignores (#862) |

### Software distribution

| Path | Tier | Why |
|---|---|---|
| `package.json` | advisory | electron-builder `build` block, dependency pins/overrides |
| `pnpm-lock.yaml` | advisory | The actual dependency pin compiled into shipped bundles (see judgment call 3) |
| `.github/workflows/release.yml` | advisory | Builds/publishes installers, updater manifests, extension zip |
| `electron.vite.config.ts` | advisory | Compiles the exact app bytes the release workflow publishes |
| `extension/vite.config.ts` | advisory | Compiles the exact extension bytes the release workflow publishes |
| `scripts/build-verifier.mjs` | blocking | Build of the distributed verifier binary |
| `sea-config.json` | blocking | SEA definition of that verifier binary |
| `src/main/services/updater.ts` | advisory | Update delivery |

## Notable exclusions

A review record of paths deliberately left out, in the same one-glob-per-entry form as the include
list — see "List format" for why this list is not applied as a subtraction pass over the includes.
It is *notable* exclusions, not an exhaustive complement of the include list.

| Path | Why |
|---|---|
| `src/main/ipcWrap.ts` | Content-agnostic IPC envelope |
| `src/main/services/logger.ts` | Operational logging |
| `src/main/services/logSafe.ts` | Redacts *logs*, not evidence — the definition's "redaction" is the annotation burn-in path |
| `src/main/services/sessionLog.ts` | Operational logging |
| `src/main/services/bugReport.ts` | Bug-report zip deliberately excludes captures and the DB |
| `src/main/services/diagnostics.ts` | Operational telemetry |
| `src/main/services/deepLink.ts` | Navigation plumbing |
| `src/main/services/extensionPath.ts` | Extension setup plumbing |
| `src/main/windowSize.ts` | Main-window geometry, and the `BIRDBRAIN_WINDOW_SIZE` override read only in an unpackaged build. It holds none of the invariants `src/main/index.ts` is listed for: no capture, content hash, manifest entry, canonical JSON field or signature depends on the size of the window the evidence is later viewed in. Split out of the included `src/main/index.ts` by #478, and left off both lists until #515 |
| `src/main/windowReveal.ts` | When the app's windows, the main window and the pop-out, are shown: on `ready-to-show`, or under Linux on `did-finish-load` as well. It holds none of the invariants `src/main/index.ts` is listed for, the same reasoning as `src/main/windowSize.ts`. Split out of the included `src/main/index.ts` by the #643 fix, and left off both lists until #1409 |
| `src/main/focusOrCreateWindow.ts` | What a second launch, a deep link and the macOS dock click do to the main window: focus the open one, or ask `src/main/index.ts` to open one or, when this copy has been quitting for more than 10 seconds, to replace it with a fresh copy, and hold a deep link until the window can follow it. It creates no window and ends no process itself, so every window it asks for gets the `webPreferences` and guest hooks of `createWindow()` in `src/main/index.ts`, the same reasoning as `src/main/windowReveal.ts`. Split out of the included `src/main/index.ts` by the #650 fix |
| `src/main/saveBeforeQuit.ts` | The save step in front of a quit (#650). It asks the main window's page to save its notes and tells `src/main/index.ts` whether a quit, a close or an update install may go on. It ends no process, closes no database and enters no evidence. The included `src/main/index.ts` keeps the order of the quit steps |
| `src/main/captureServerPort.ts` | The Capture Server port, and the `BIRDBRAIN_CAPTURE_SERVER_PORT` override read only in an unpackaged build, for the two-instance e2e spec (#1882). The same reasoning as `src/main/windowSize.ts`: the server behind the port hashes and stores a Capture the same way on any port, and a packaged build always listens where the extension looks |
| `src/main/services/sharing/transport.ts` | The transport interface and its in-process form, `MemoryTransport` (#1512). A transport carries bytes between installations: it reads no message and decides nothing about what the session accepts, which the four blocking modules above do. The same reasoning as `src/main/services/exclusionPolicy.ts`'s inclusion in reverse (#227) and as `src/main/windowSize.ts` (#515): the evidentiary decision lives elsewhere. `irohTransport.ts` (#1809), the same interface over Iroh, joins this entry, and so does `loopbackTransport.ts` (#1882), the test-only form over sockets on 127.0.0.1 that the two-instance e2e spec selects through `BIRDBRAIN_E2E_SHARING_BRIDGE`, read only in an unpackaged build |
| `src/renderer/lib/api/**` | High-churn typed passthrough; evidence parameters originate in included dialogs and are enforced in main (but see judgment call 2) |
| `src/renderer/lib/queries.ts` | Same rationale — the re-export barrel left behind by the split, deleted by the last PR of #229 |
| `src/renderer/components/captures/AddUrlsBox.tsx` | Removed by the challenge pass as inconsistent with the standard applied to `src/renderer/lib/queries.ts` and `src/renderer/components/settings/CapturePreferences.tsx` — UI-side plumbing whose values are enforced in main |
| `src/renderer/components/captures/useVerifyMutation.ts` | Same rationale as `src/renderer/components/captures/AddUrlsBox.tsx` above |
| `src/renderer/components/captures/CaptureViewer.tsx` | Renderer chrome |
| `src/renderer/components/captures/CaptureList.tsx` | Renderer chrome |
| `src/renderer/components/captures/CaptureDetailsPanel.tsx` | Renderer chrome |
| `src/renderer/components/settings/CapturePreferences.tsx` | Capture-preference UI; the values it writes are enforced in main |
| `src/renderer/components/layout/**` | Renderer chrome |
| `src/renderer/components/dashboard/**` | Renderer chrome, *except* the two files listed in the include list — see the precedence rule in "List format" |
| `src/renderer/components/tags/**` | Renderer chrome |
| `src/renderer/components/search/**` | Renderer chrome |
| `src/renderer/components/status/**` | Renderer chrome |
| `src/renderer/components/ui/**` | Shared UI primitives |
| `src/renderer/components/notes/**` | Note-editing UI; the evidence binding lives in the included `src/shared/noteAnchor.ts` / `src/main/services/noteAnchorResolver.ts` |
| `src/renderer/components/selectors/**` | Selector-management UI; matching lives in main |
| `src/renderer/components/signals/**` | Selector and tag management UI, and the per-case capture exclusion card; matching lives in main, and the exclusions it writes are enforced in main by the included `src/main/services/exclusionPolicy.ts` |
| `src/renderer/hooks/**` | Renderer chrome |
| `src/renderer/routes/**` | Renderer chrome |
| `src/renderer/stores/**` | UI-only state |
| `src/renderer/styles/**` | Styling |
| `.github/workflows/ci.yml` | No distributed artifacts |
| `.github/workflows/security.yml` | No distributed artifacts |
| `.github/workflows/docs.yml` | No distributed artifacts |
| `scripts/coverage-*.mjs` | Dev tooling |
| `scripts/gen-linux-icons.mjs` | Dev tooling |
| `scripts/rebuild-native.mjs` | Dev tooling |
| `extension/src/fonts/**` | Popup cosmetics, never touch the captured page |
| `extension/src/popup/popup.css` | Popup cosmetics, never touch the captured page |
| `extension/src/popup/popup.html` | Popup shell, never touches the captured page |
| `src/renderer/components/export/ExportMenu.tsx` | Launch and confirmation UI. It opens the dialog and reports the result; it shapes no package. Split out of `src/renderer/components/export/**` on 2026-08-23 |
| `src/renderer/components/export/ExportComplete.tsx` | Same rationale as `src/renderer/components/export/ExportMenu.tsx` |
| `src/renderer/components/export/ExportProgress.tsx` | Same rationale as `src/renderer/components/export/ExportMenu.tsx` |
| `src/main/services/db/diagnosticsRepo.ts` | Read-only database facts for the Diagnostics panel. Swept in by `src/main/services/db/**` and named as an accepted false positive by judgment call 8; made explicit on 2026-08-23 |
| `src/renderer/components/settings/db/ConfirmDialog.tsx` | Generic confirmation dialog. Swept in by `src/renderer/components/settings/db/**`, same judgment call 8 rationale |

## Judgment calls needing confirmation in review

1. **`src/main/ipcHandlers.ts` and `src/shared/ipc.ts` wholesale.** Both also carry pure-UI
   channels, so the gate fires on many non-evidence PRs. The backstop cannot distinguish a
   payload-type change to an evidence channel from a new UI list query. Accept the noise, or
   split the files later. **Resolved 2026-08-23:** both are advisory. The
   files are not split; the tier absorbs the noise instead.
2. **`src/renderer/lib/api/**` excluded while `src/preload/index.ts` is included.** Both are
   typed passthroughs. As excluded, a hostile change like hardcoding `overrideTamper: true` in the
   import mutation (`src/renderer/lib/api/cases.ts`) would not trip the backstop. Including it
   gates most renderer PRs. Current call: excluded — the label-at-triage trigger and human review
   are expected to catch that class.
3. **`pnpm-lock.yaml`.** Included by the same logic as `package.json` (the lockfile is the actual
   pin that determines shipped code), but it gates every dependency-bump PR. Current call:
   include; drop it if dep-bump noise proves unacceptable during the pilot.
   **Resolved 2026-08-23:** it did. `pnpm-lock.yaml` is advisory, still listed.
4. **`src/main/services/session.ts` / `src/main/services/serverToken.ts`.** Included on
   misattribution/spoofed-ingest rationales; arguably workflow state and authn rather than
   evidence processing.
5. **`src/main/services/csvEscape.ts`.** CSV exports are convenience exports, not signed packages;
   kept because they are still disclosed case data.
6. **Notes cluster (`src/main/services/noteAnchorResolver.ts`, `src/shared/noteDoc.ts`,
   `src/shared/noteAnchor.ts`).** Notes never enter evidence packages; inclusion leans entirely on
   the "interpretation" clause (what evidence a note points at, and note text in exported
   reports/archives).
7. **Selector cluster (`src/main/services/selectorLifecycle.ts`,
   `src/main/services/safeRegex.ts`, `src/main/services/selectorMatch.ts`).** Originally excluded
   as "matches never enter the evidence package" — the challenge pass found that factually wrong
   (`src/main/services/caseArchive.ts` exports and re-imports `selectors` and `selectorMatches`).
   Included on that basis; if selector matches are ruled non-evidentiary despite riding in
   archives, drop all three.
8. **Accepted glob false positives.** `src/main/services/db/**` sweeps in the read-only
   `src/main/services/db/diagnosticsRepo.ts`; `src/renderer/components/settings/db/**` sweeps in
   the generic `src/renderer/components/settings/db/ConfirmDialog.tsx`. Accepted: a per-file list
   would silently miss future files added to these directories.
   **Resolved 2026-08-23:** the globs stay, and both named files are now explicit exclusions.
   The precedence rule in "List format" makes the specific exclusion win over the directory
   glob, so future files in those directories are still swept in.
9. **`extension/src/toast.ts` / `extension/src/popup/popup.tsx`.** One step removed from captured
   bytes (toast markup can be captured; the popup routes evidence to a case). A stricter list
   could drop `extension/src/popup/popup.tsx`.
10. **Distribution block (`src/main/services/updater.ts`, the build configs,
    `.github/workflows/release.yml`, `pnpm-lock.yaml`).** Included under the definition's
    "software distribution" clause. If release PRs get their own review channel instead, this
    whole section could move out of the backstop.
    **Resolved 2026-08-23:** the section is advisory rather than moved out, except
    `scripts/build-verifier.mjs` and `sea-config.json`, which define the binary a receiving
    party runs and stay blocking.
