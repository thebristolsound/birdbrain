# UI copy, second tranche: assessment

**Date:** 2026-12-01

**Status:** Open. This assessment proposes verdicts for the copy that the first tranche of
[the UI copy cut](https://github.com/thebristolsound/birdbrain/blob/3732deda582651e2e6f6a7b4ddeb757d9ce83d86/docs/plans/2026-11-16-ui-copy-cut.md) left, and for two kinds of copy that plan
never measured: the main process's messages and the documents Birdbrain writes into an export. It
changes nothing. Decision 6 of the plan says a later tranche's verdicts wait for a ruling of their
own, so every verdict below is a proposal.

**Read at:** `97bf36c0d`. This is a point-in-time reading: each `file:line` citation refers to
that commit, as `docs/README.md` allows under "The one exception".

## Summary

The audit read 2,120 strings of four words or more and judged the 1,255 that an Operator or a
recipient can see, outside the ten screens the first tranche already ruled on. It proposes 57
cuts, 230 shortenings, 4 tips, 8 moves to the docs and 130 fixes, and keeps 826 strings as they
are.

The fixes matter more than the cuts. 130 strings say something the code does not do, use a term
`CONTEXT.md` rules out, or state what a mechanism proves without what it does not. Some describe
behavior that is itself a defect, listed under "Behavior, not only wording".

On screens, the words in view fall from about 7,700 to about 6,300, 19 percent. The first tranche
removed 59 percent; this one removes less because most of what it reads is outcomes, refusals and
consequences, which stay. The documents Birdbrain writes grow by about 510 words, nearly all of it
the "what this does not show" half that the writing guide's claim discipline asks for.

## How it was measured

A script read every `.ts` and `.tsx` file under `src/renderer/`, `extension/src/`, `src/main/` and
`src/shared/` with the TypeScript parser, as the plan's measurement did, and listed each string,
template and run of JSX text of four words or more. It left out test files, imports, class names,
style and test-id attributes, logging calls, and text that reads as code. It found 2,120 strings,
35,812 words, more than the plan's 905 because the plan read only the renderer and the extension.

- **Set aside:** 319 strings on the ten screens of the first tranche.
- **Split into six areas,** each audited separately against the plan's nine tests, the writing
  guide and `CONTEXT.md`, with one verdict added to the plan's five: **Fix**, for a false
  statement, a term `CONTEXT.md` rules out, an assurance word with no property named, or a
  missing statement of where data goes.
- **Not shown:** 488 strings never reach a screen or a document: class lists, logs that slipped
  past the filter, internal errors that do not cross IPC, and fixtures. 58 more were already
  judged by the first tranche or belong to another area.
- **Missed by the filter:** a check after the audit found four shown strings the filter dropped
  because they contain a semicolon. They are not judged here: `dataTableModel.ts:359`,
  `CommandPalette.tsx:265`, `notify.ts:249` and a fragment of the verifier's merge-entry message
  in `evidencePackage.ts:1154`. The semicolon alone did not drop a string: `dataTableModel.ts:355`
  and `:357` and `notify.ts:268` and `:269` have one too, passed the check and are Keeps. The script
  that measured the strings is not in the repository, so these counts cannot be re-run from it.
- **Keep strings are mostly counted, not listed.** Each area's Counts table counts its Keeps, and
  its tables list only some of them.

## Totals

| Area | Worklist | Not shown | Judged elsewhere | Keep | Cut | Shorten | Tip | Docs | Fix |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A. Settings, Diagnostics, app chrome | 232 | 54 | 7 | 95 | 13 | 38 | 1 | 0 | 24 |
| B. Sharing | 206 | 71 | 0 | 44 | 20 | 30 | 2 | 0 | 39 |
| C. Data, launched browser, Investigate | 191 | 22 | 26 | 99 | 10 | 22 | 1 | 6 | 5 |
| D. Extension and notices | 229 | 18 | 0 | 139 | 5 | 45 | 0 | 2 | 20 |
| E. Main process and shared code | 576 | 300 | 25 | 157 | 8 | 78 | 0 | 0 | 8 |
| F. Documents Birdbrain writes | 367 | 23 | 0 | 292 | 1 | 17 | 0 | 0 | 34 |
| **Total** | **1,801** | **488** | **58** | **826** | **57** | **230** | **4** | **8** | **130** |

| Area | Words in view today | After |
| --- | --- | --- |
| A | 1,657 | 1,228 |
| B | 1,298 | 844, and 24 in a tip |
| C | 950, and 241 in tips | 794, and 98 in tips |
| D | 1,690 | 1,515 |
| E | 2,141 | 1,883 |
| Screens in all | 7,736 | 6,264 |
| F, documents | 18,448 | about 18,960 |

## Findings checked against the code

The six area audits reported their findings with evidence. The ones below were then read again
against the code at `97bf36c0d`. "Checked" names what was confirmed; "Reported" is the area
audit's evidence, not read again.

| # | Finding | Area | Checked |
| --- | --- | --- | --- |
| 1 | When a snapshot restore leaves the database unreadable, the message ends "Restart Birdbrain." The code's comment beside the file restore says startup would migrate a damaged file, and that path tells the Operator "Do not restart Birdbrain: restore a backup now." The snapshot path's own comment gives its reason for "restart": that path returns without reopening the database, so every later call in the session fails with "Database not initialized", and the word ties that failure to the restore. Both reasons hold, so the message has to choose between them. | E | Checked: both messages and both comments, `ipcHandlers.ts:1704-1711` and `:1764-1772`. |
| 2 | `report.html` still says an unsigned entry "is covered by chain linkage and by any timestamp appended later". #1460 (`9850b59e`) took that claim out of the Certification. | F | Checked: `reportHtml.ts:948`. Reported: the same claim in `VERIFY.md` and `verify.sh`. |
| 3 | The signing key ships inside the package. `VERIFY.md` says the key is not an independent trust anchor (`verifyRunbook.ts:139-140`). `report.html` and the Certification say signatures bind entries to the installation without that half, and `verify.sh` prints the key's fingerprint without saying to compare it with one obtained outside the package. | F | Checked: the `VERIFY.md` wording. Reported: the other three. The area audit overstated this finding; `VERIFY.md` already states the limit. |
| 4 | The Certification says a timestamp asserts "the time at which" the content existed. A token shows only that the content existed no later than that time. | F | Checked: `certification.ts:475`. |
| 5 | `verify.sh` refers to "the Birdbrain verifier enclosed beside this script". The audit found no package that holds a verifier. | F | Checked: the wording, `verifyScript.ts:1322` and `:1347`. Reported: no verifier is enclosed. |
| 6 | The popup's Stop capture button also ends the Capture Session, which closes a launched browser. | D | Checked: `handleStopSession()` in `PopupApp.tsx` calls `stopSession()` after `STOP_CAPTURE`, and the launched browser service's `sessionEnded()` calls `closeBrowser()`. |
| 7 | The popup says "Nothing you capture or select leaves Birdbrain." The app sends each Capture's hash to the timestamp authority, re-fetches certificate chains from the site, and syncs Shared Cases to Members. | D | Checked: the wording, `PopupApp.tsx:491`. |
| 8 | The extension's scrolling screenshot stops when it reaches a byte budget and records nothing about the stop. | D | Checked: the loop in `content.ts:340-356`, and the card's "Full page" label in `toast.ts:294`. |
| 9 | Four strings say an invite lasts 24 hours or stays valid until a time. An invite also ends when the Owner's app quits. | B | Checked: `memberModel.ts:233`, `:406`, `:1171`, `:1190` against the comment in `inviteRegistry.ts`. |
| 10 | The recovery card says it "Makes a separate Case from the copy on this machine." Nothing does that yet; the button is drawn disabled. | B | Checked: `memberModel.ts:210` and the comment in `RecoveryCard.tsx`. |
| 11 | "No headers were recorded for this capture." shows when a Capture's `headers` field is empty. Background and launched Captures keep their response headers in the Transaction Record. | C | Checked: the condition, `HeadersTlsTab.tsx:110`. Reported: where those Captures keep headers. |
| 12 | Changing the storage location says only "Restart required for storage location change to take effect." Existing Case folders are not moved, so every Capture then reads as missing. | A | Checked: the notice, `StorageConfig.tsx:88`; the setting is only saved, `index.ts:690-696` starts storage at the new path, and `captureStore.ts` joins stored relative paths onto it. |
| 13 | The Purge Archived Cases confirmation says it deletes the Cases' tags. Tags apply across Cases and stay. | A | Checked: the wording, `DbUtilities.tsx:319`. Reported: Tags stay. |

## Behavior, not only wording

These findings describe what the app does, so a wording change alone does not resolve them. Each
is user-visible or evidence-affecting, the bar ADR-0028 sets for filing a defect. ADR-0028 allows
at most two per pull request; the maintainer asked for all six to be filed, and each was read
against the code before filing.

- **Stop capture ends the Capture Session** and closes a launched browser (finding 6). Filed as
  #2335.
- **A cut screenshot reads as a full one** (finding 8). The record cannot say the screenshot was
  cut until the content script reports it. Filed as #2336.
- **A Case picked in the popup during a pinned session files Captures outside the app's Active
  Case.** The app refuses the switch without saying so and the route answers with the picked
  Case (`session.ts:129-133`, `captureServer.ts:278-286`); the capture route files a page
  Capture in the Case the extension names (`resolveAdmittedCase()` in `captureLifecycle.ts`).
  Filed as #2337.
- **A storage location change leaves existing Captures missing** (finding 12). Filed as #2338.
- **A snapshot restore failure advises a restart** that would migrate the damaged file
  (finding 1). Filed as #2339.
- **A PDF of a legacy HTML Capture fetches its subresources outside the Egress.** The PDF window's
  `pdf-export` session gets no proxy and no request filter (`getExportWindow()` in
  `pdfExport.ts`). Filed as #2340.

## Across the areas

- **One wording per event.** A missing Operator name has ten wordings across the main process,
  the renderer and a backfill notice. The refusal for an ignore rule has five, one of them
  `URL is blacklisted`, a term the writing guide rules out. Each event should read one way
  everywhere.
- **Electron's prefix on the screen.** Plain `Error`s thrown in the export, Case Archive and table
  editor handlers reach the Operator as "Error invoking remote method …: Error: …". Throwing
  `IpcFailure` on those routes removes the prefix for all of them at once.
- **Terms.** "Peer" for Member (area B, eight strings), "route" for the Egress (areas A and E),
  "Recapture" for every Background Job and for the capture card's button (areas D and E),
  "indicator", "Keyword Hits" and "Artifacts" on the Data screen (area C), and the passive capture
  words "Recording" and "Logging to" in the popup (area D).
- **Unshipped behavior in the present tense.** The recovery card, a QR code to "scan from the Join
  screen" with no scanner, and to-do items that do not exist (area B).
- **Copy that a shipped design will make false.** The restore confirmations say no copy of the
  current database is kept; ruling 2 of the restore plan makes that false when slice 4 ships. The
  relay text says Case files are not encrypted by Birdbrain; the live store encryption design
  makes that false. Each should change in the pull request that changes the behavior.

## Proposed slices

Each slice follows the plan's shape: one pull request, ten files or fewer, before and after
screenshots, and the tests and docs it breaks. A slice that touches a `blocking` file carries the
`evidence-affecting` label and an Evidence impact section.

- **Corrections first.** The Fix rows in files that are not `blocking`: the options page, the app
  notices in `notify.ts`, the Sharing renderer strings, and Settings outside `settings/db/` and
  `OperatorConfig.tsx`. The popup's Fix rows (`PopupApp.tsx`, `pageStatus.ts`) and one wording per
  event, which also changes extension and main-process files (area D, section 9), touch `blocking`
  files and carry the `evidence-affecting` label wherever they land.
- **The IPC prefix.** `IpcFailure` on the routes area E names. A code change with no new wording.
- **Settings and Diagnostics.** The Shorten and Cut rows of area A. `OperatorConfig.tsx` and
  `settings/db/` are `blocking`.
- **Sharing.** The rest of area B. No renderer file here is `blocking`.
- **Data screen.** Area C. `DataExplorer.tsx` is `blocking`.
- **The documents.** Area F, in the maintainer's wording. Every file is `blocking`, and every
  wording change moves the export known answers; area F lists the tests that pin each document.

The area findings follow, as each area audit wrote them. Citations are to `97bf36c0d`.

## Area A: Settings, Diagnostics and the app chrome

Area: Settings (Database, Network, Operator, Personas, Diagnostics, Capture, Storage,
Appearance, Updates, About), the report dialog, the status control and launch control, context
menus, search, layout, shared UI primitives, the extension install steps, Selector origins, the
error boundary and the not-found page. Worklist: 232 strings, 2,170 words. Code read at
`97bf36c0`. Verdicts are proposals, as in [`docs/plans/2026-11-16-ui-copy-cut.md`](https://github.com/thebristolsound/birdbrain/blob/3732deda582651e2e6f6a7b4ddeb757d9ce83d86/docs/plans/2026-11-16-ui-copy-cut.md).

Two notes that apply across sections:

- **Restores and the copy kept before them.** Ruling 2 of
  [`docs/plans/2026-10-02-database-restore-path.md`](https://github.com/thebristolsound/birdbrain/blob/3732deda582651e2e6f6a7b4ddeb757d9ce83d86/docs/plans/2026-10-02-database-restore-path.md) (slice 4, not shipped) has every restore save a
  copy of the current database first. The database recovery brief repeats it ("The restore
  confirmations and the published guides stop saying that no copy is kept"). That brief,
  [`docs/specs/2026-11-30-database-recovery-ui-brief.md`](2026-11-30-database-recovery-ui-brief.md),
  merged in pull request #2325 with that line unchanged. Neither restore keeps a
  copy today, so the proposed confirmations below say so. Slice 4 makes that clause false, and
  the slice must rewrite it in the same pull request.
- **"Device" and "computer".** The Network and Operator tabs say "this device"; the VPN warning
  and the launch dialog, shipped in C5, say "this computer". The proposals use "computer".

### Settings → Database

`settings/db/`: the Stats, Tables and Utilities sub-tabs of the Database tab. Every file with a
string here is `blocking` (`src/renderer/components/settings/db/**`; only `ConfirmDialog.tsx` is
excluded, and it has no string in this list). A pull request that changes one of these strings
takes the `evidence-affecting` label and an Evidence impact section. Two points are about layout,
not wording. The Stats tab repeats the Utilities tab's Vacuum and Rebuild buttons and their result
lines (`DbMaintenance.tsx:57-61`, `DbUtilities.tsx:291-305`, shown together by
`DatabaseAdmin.tsx:41-45`). Rule 3 would keep one copy, and which one stays is the maintainer's
decision. Also, no control in this build archives a Case: no renderer code writes `archived`, and
`listCases` reads only `archived = 0` (`caseRepo.ts:30`). So **Purge Archived Cases** acts only
on Cases that an earlier build or the Tables tab archived.

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "This will permanently delete ALL archived cases, their captures, tags, selectors, and notes. This cannot be undone." (`DbUtilities.tsx:319`) | 17 | Fix | "Deletes every archived Case from the database with all its records: Captures, Exhibits, Selectors, Notes, pooled files and the rest. Tags and the files on disk stay. This cannot be undone." Tags are installation-wide (`CONTEXT.md`), and the purge removes only their applications (`removeCaseDependents`, `workingRowRepo.ts:352`; `tags` has no `case_id`). The Case's other tables cascade from `cases`, `exhibits` and `staging_files` included (`migrations.ts:964`, `:846`), so imported Exhibits and pooled files go too. `purgeArchived` (`dbAdmin.ts:618`) deletes no file. An Operator who purges to get rid of material would think the files are gone. |
| "Permanently delete all archived cases and their captures from the database." (`DbUtilities.tsx:310`) | 11 | Cut | Restates the card title. The confirmation carries the consequence. |
| "This will replace your current database with the selected backup file. All current data will be lost. The app will…" (`DbUtilities.tsx:380`) | 24 | Fix | "Replaces the database with the file you choose next, and keeps no copy of the current one. Records not in that file leave the app; capture files stay on disk." Two parts are false. No file is selected yet: the picker opens after this dialog (`ipcHandlers.ts:1666-1667`). "All current data" overstates the loss, because `restoreDatabase` replaces `birdbrain.db` alone (`dbRestore.ts:97`). The restart moves to the result line. The "keeps no copy" clause becomes false once slice 4 ships (see the note at the top). |
| "Replace the current database with a backup file. Requires app restart." (`DbUtilities.tsx:371`) | 11 | Cut | Restates the title and the button, "Restore from File". The result line asks for the restart. |
| "This will replace your current database with the copy taken before the upgrade to schema v‹…›. It cannot be undone…" (`DbUtilities.tsx:423-434`, 12 strings) | 134 | Shorten | "Replaces the database with the copy taken before the upgrade to schema v‹to›. Records made since then leave the app; their capture files stay on disk. Birdbrain keeps no copy of the current database, so this cannot be undone. Use Backup Database first if you might want it back." That is 49 words, and they keep the three consequences the recovery brief asks this dialog to keep. The re-applied upgrade and the warning about a failed restore go to Docs: `tester-guide.mdx` already says both ("It does not take you back to the old schema"; "A failed restore is not a guarantee either"). The warning is most useful in the failure notice, "The snapshot could not be restored. See the log for details." (`ipcHandlers.ts:1811`), which is outside this list. "Keeps no copy" becomes false once slice 4 ships. |
| "Copies taken automatically before Birdbrain upgrades the database schema. Restoring one brings back the records that copy…" (`DbUtilities.tsx:394`) | 33 | Shorten | "Copies taken automatically before Birdbrain upgrades the database." The second sentence explains how a restore works and is already in `tester-guide.mdx`. |
| "No snapshots yet — one is written the next time an upgrade changes the schema." (`DbUtilities.tsx:399`) | 14 | Shorten | "No snapshots yet." The card's description says when a snapshot is taken. |
| "Database restored. Please restart the app for full effect." (`DbUtilities.tsx:196`) | 9 | Shorten | "Database restored. Restart Birdbrain." The restart is needed: the Exhibit backfill, the timestamp mirror rebuild and the persona sweep run only at launch (restore plan, "Risks"). |
| "Restored ‹…›. The database was re-opened and brought back up to the current schema. Please restart the app for full effect." (`DbUtilities.tsx:220-221`, 2 strings) | 20 | Shorten | "Restored ‹file›. Restart Birdbrain." The schema clause explains how the restore works. |
| "Copy the database file to a location of your choice." (`DbUtilities.tsx:361`) | 10 | Fix | "Copies the database file alone, without capture files or Manifests." The save dialog shows where the file goes. Nothing on screen says what the backup leaves out. `backupDatabase` copies `birdbrain.db` only (`dbAdmin.ts:839`), and `features.mdx` says "Export is the only backup that includes capture files". The writing guide puts a limitation next to the capability. |
| "Drop and rebuild full-text search indexes for captures and notes." (`DbUtilities.tsx:300`) | 11 | Shorten | "Rebuilds search for Captures and Notes." In plain words, under a title that says "FTS Indexes". |
| "Scan for DB records with missing files and files with no DB record." (`DbUtilities.tsx:333`) | 13 | Tooltip | "Finds Captures whose files are missing, and files no record names." Goes on the **Scan** button. Only Capture rows are checked, and Shared Cases are skipped (`findOrphans`, `dbAdmin.ts:640`). |
| "Export a table's contents to CSV or JSON." (`DbUtilities.tsx:451`) | 8 | Cut | Restates the title and the two menus beside the button. |
| "This will remove ‹…› orphaned DB record(s) and ‹…› orphaned file(s). This cannot be undone." (`DbUtilities.tsx:346`) | 13 | Keep | A consequence. Unlike deleting a Capture, the cleanup writes no deletion entry to the Manifest (`cleanOrphans`, `dbAdmin.ts:757`). Whether the dialog says so is the maintainer's decision. |
| "Integrity check inspects database structure and foreign keys. It does not verify capture files, manifests or timestamps…" (`DbMaintenance.tsx:68`) | 21 | Keep | Says what the check does not prove (rule 5). It also keeps this check apart from a Capture's Integrity Status. |
| "SQLite integrity and foreign-key checks passed." (`DbMaintenance.tsx:41`) | 6 | Keep | Names the check that passed instead of saying a bare "verified". |
| "Permanently delete this row from "‹…›"? This cannot be undone." (`DbTables.tsx:281`) | 9 | Keep | A consequence. A `captures` row deleted here leaves its files and its Manifest Entry in place (`deleteRow`, `dbAdmin.ts:503`). |

### Settings → Network

`NetworkConfig.tsx`: the Egress choice, the proxy address and label, and the dialog that ends a
running Capture Session before the Egress changes. This file is not `blocking`: it matches no
entry, and the Egress is enforced in the `blocking` `src/main/services/egress.ts`. ADR-0032 is
the source of three lines here: rule 2 (no login), rule 5 (what a Capture records) and rule 6
(Tor hides the IP address only).

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "Where these routes leave from: background captures, the Wayback pane, timestamp requests, filter lists and update checks…" (`NetworkConfig.tsx:198`) | 71 | Fix | "Everything Birdbrain sends follows it, except Shared Case sync and the PDF of an older HTML Capture, which can load that page's images directly. Under a proxy or Tor, a request fails rather than leave from this computer, and no TLS Cert Chain is re-fetched." That is 45 words. "Route" is the Capture Server's word, and `CONTEXT.md` says never to call the Egress one. The list leaves out the launched browser and the Wayback lookup, which follow the Egress. It also does not say that Shared Case sync ignores the Egress (`egress.ts:9-10`, ADR-0032 rule 1). A single rule with its exceptions replaces the list, because ADR-0032 chose "nothing leaves directly" as a rule the Operator can check. |
| "The saved Egress could not be read, so Birdbrain sends nothing on these routes until you choose one." (`NetworkConfig.tsx:206`) | 18 | Fix | "The saved Egress could not be read. Nothing but Shared Case sync is sent until you choose one." Uses "routes" again. Sync keeps running whatever the Egress setting is (`egress.ts:9-10`). |
| "This device's own connection. A VPN on this device or its network still carries it." (`NetworkConfig.tsx:49`) | 15 | Shorten | "This computer's own connection, through any VPN on it or its network." It tells an Operator with a VPN to choose Direct (`CONTEXT.md`, Egress). |
| "A SOCKS5 or HTTP proxy that needs no login, such as an SSH tunnel or a VPN client's local SOCKS port." (`NetworkConfig.tsx:54`) | 21 | Shorten | "A SOCKS5 or HTTP proxy that needs no login." The no-login limit comes from ADR-0032 rule 2. The examples go to `features.mdx`, which does not have them yet. |
| "Your own Tor Browser or Tor service. Tor hides this device's IP address only: a background capture still names Birdbrain…" (`NetworkConfig.tsx:59`) | 23 | Shorten | "Your own Tor. It hides this computer's IP address only: a background Capture still names Birdbrain to the site." "Hides the IP address only" comes from ADR-0032 rule 6 and stays. The two preset buttons under the address field already name Tor Browser and the Tor service. |
| "Enter the proxy address. The saved Egress stays in effect until then." (`NetworkConfig.tsx:191`) | 12 | Shorten | "The saved Egress stays until you enter an address." The address field is on screen. |
| "Optional. Each capture Birdbrain renders through this Egress records the label and the kind, never the proxy address." (`NetworkConfig.tsx:279`) | 18 | Keep | Says what a Capture records (ADR-0032 rule 5). |
| "This ends the Capture Session and closes ‹…›." (`NetworkConfig.tsx:300`) | 7 | Keep | A consequence. The first tranche cut the launch dialog's "Changing it ends the Capture Session." because this dialog says it. |

### Settings → Operator

`OperatorConfig.tsx`: the Operator's name, role and organization, the trusted timestamping
switch, the TSA address and the installation ID. This file is `blocking`, because the Certification
embeds the Operator's identity word for word. Every change below is `evidence-affecting`.

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "Required. Recorded in every capture's audit manifest and export report." (`OperatorConfig.tsx:110`) | 10 | Fix | "Written into every Manifest Entry, so exports and Shared Cases carry it." The Manifest belongs to the Case, not to a Capture, and `CONTEXT.md` calls it Manifest. Every entry type carries `operatorName` (`schemas.ts:756` and the others). The join request sends it to another installation (`joinHandshake.ts:158`). "Required" repeats the asterisk on the label. |
| "Optional. Included in the export report." (`OperatorConfig.tsx:129`, `:149`, 2 strings) | 12 | Fix | "Goes into exports and Case Archives." The line is missing where the data goes. Role and organization also go into the Certification (`certification.ts:686-690`), into `evidence.json` (`export.ts:1616-1620`) and into the Case Archive header (`caseArchive.ts:452-454`). The two fields can share one line. |
| "e.g. Independent Research Group" (`OperatorConfig.tsx:145`) | 4 | Shorten | "Independent Research Group" The writing guide rules out "e.g.", and a placeholder is already an example. |
| "With this off, nothing is sent to a timestamp authority and captures made while it is off assert no trusted time; they are…" (`OperatorConfig.tsx:162`) | 35 | Fix | "With this off, nothing is sent to the timestamp authority. Captures made meanwhile are stamped once it is back on, with that later time. Existing trusted timestamps are kept." Stamping does resume: pending Captures go through the retry tick (`timestampWorker.ts:288-299`, `:313-322`). The token then dates the Content Hash when it is issued, not at capture time. Claim discipline asks the line to say both what is stamped and when. Rule 5 makes the wording the maintainer's. |
| "RFC 3161 timestamp server. Defaults to DigiCert. Each request discloses the capture content hash, this device's IP address…" (`OperatorConfig.tsx:215`) | 26 | Fix | "Each request sends this authority a hash, never content, and it sees the address your Egress sends from. Defaults to DigiCert." The request goes through `egressFetch` (`timestamp.ts:12`, `:54`), so under a proxy or Tor the authority sees the proxy's address, not this computer's. "Timestamp server" is close to the TSA terms that `CONTEXT.md` lists to avoid ("time server, timestamp service"), and the label already names it. A receipt stamp in a Shared Case sends an Entry Hash, so the line says "a hash" rather than "the capture content hash". |
| "Not in use while trusted timestamping is off. Nothing is sent to this endpoint." (`OperatorConfig.tsx:216`) | 14 | Shorten | "Not in use while trusted timestamping is off." The switch above already says that nothing is sent. |
| "Stable device identifier - stamped on every capture and export. Cannot be changed." (`OperatorConfig.tsx:234`) | 12 | Fix | "Written into every Manifest Entry, so exports and Shared Cases carry it. Cannot be changed." The ID identifies the installation, not the device (`CONTEXT.md`: one person on two machines is two members). `CONTEXT.md` reserves "stamped" for a trusted timestamp. Entries carry this ID as `operatorId` (`captureLifecycle.ts:1562` and others). |

### Settings → Personas

`PersonasSection.tsx`: the Persona list, the warning about cookies at rest, cookie import and the
delete dialog. This file is not `blocking`. ADR-0030 frames a Persona as "a signed-in browser
identity, yours or a pseudonym", and ruling 10 of 2026-11-05 (#1824) shows the unencrypted-cookie
warning on every machine. No Capture in this build uses a Persona. No capture path passes one to
ingest, and no Persona picker exists: `StartDialog.tsx:65` leaves the picker to #1833, and
`features.mdx` says "captures do not use a persona yet".

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "A persona is a signed-in browser identity, yours or a pseudonym. Cookie files are read, loaded into the persona's browser…" (`PersonasSection.tsx:81`) | 27 | Shorten | "A persona is a signed-in browser identity, yours or a pseudonym. Captures do not use one yet." The first sentence is ADR-0030's and stays. The second is the limitation `features.mdx` states, placed next to the capability as the writing guide asks. Without it, an Operator imports cookies expecting Captures to use them. How an import handles the cookie file and passwords goes to `features.mdx` (ADR-0030, "No secrets beyond the browser session"). |
| "Imported cookies sit on disk unencrypted, readable by anything that can read this user's files. This build of Birdbrain…" (`PersonasSection.tsx:98`) | 25 | Shorten | "Imported cookies are stored unencrypted on disk, readable by anything that can read this user's files." A consequence, required by ADR-0030 and #1824. The second sentence repeats the first. |
| "Every cookie and any other browser data held for '‹…›' is cleared from this machine, and the persona leaves every picker…" (`PersonasSection.tsx:344`, 2 strings) | 34 | Fix | "Its cookies and other browser data are cleared from this machine. This cannot be undone." The title already names the Persona. "Leaves every picker" and "Captures already made with it keep its name" describe, in the present tense, a picker and Persona Captures that this build does not have. ADR-0030's soft delete keeps the row, so the Capture clause can come back with the first capture path that records a Persona. |
| "Checking whether import needs your acknowledgement" (`PersonasSection.tsx:251`) | 6 | Cut | A `title` on a disabled button, shown only while the storage state is read. |
| "Acknowledge the warning above to import" (`PersonasSection.tsx:253`) | 6 | Cut | A `title` on a disabled button. The checkbox it points to is beside it, and keyboard focus never reaches a disabled button. |
| "Load a cookie file into this persona" (`PersonasSection.tsx:254`) | 7 | Cut | A `title` that restates the button, "Import cookies". |

### Settings → Diagnostics and the report dialog

`DiagnosticsPanel.tsx` and `diagnostics/`: the environment snapshot, key protection,
timestamping state, the unreconciled-deletions check, the log, the crash prompt and the problem
report. None of these files is `blocking`. The lines of the deletion check state what a scan
establishes (#622), so under rule 5 their wording is the maintainer's.

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "None found across ‹n› verified cases. Every capture those manifests record as deleted is gone from the database." (`DiagnosticsPanel.tsx:159-161`) | 12 | Fix | "None found in ‹n› Cases whose Manifest chain verifies, archived ones included. Every Capture those Manifests record as deleted is gone from the database." "Verified cases" is the unqualified "verified" that `CONTEXT.md` rules out. What verified is each Case's Manifest chain (`deletionReconciliation.ts:121-137`). The same phrase is at `:168`. |
| "The scan reads archived cases as well as active ones." (`DiagnosticsPanel.tsx:135`) | 10 | Cut | Merged into the line above as "archived ones included". |
| ". This says nothing about the cases listed below." (`DiagnosticsPanel.tsx:169`) | 8 | Cut | The line under the "Not scanned" list says this whenever the list shows. |
| "Not run — the database, storage folder or signing key was not available. Nothing is claimed about this installation's deletions." (`DiagnosticsPanel.tsx:149`) | 19 | Shorten | "Not run: the database, storage folder or signing key was not available." A check that did not run makes no claim, so the second sentence adds nothing. |
| "This case is archived; it may need unarchiving before the capture can be deleted again." (`DiagnosticsPanel.tsx:195`) | 15 | Fix | "This Case is archived, and nothing in the app unarchives it." The advice names a step that has no control. No renderer code sets `archived`, and the Case list leaves archived Cases out (`caseRepo.ts:30`). What the Operator does instead (the Tables tab, or a new control to unarchive) is the maintainer's decision. |
| "What this establishes: the case manifest chain verifies, and it carries a deletion entry for … What it does not: …" (`DiagnosticsPanel.tsx:203-206`, 2 strings) | 39 | Keep | Says what the finding proves and what it does not (rule 5). |
| "To reconcile, delete the capture again from its case. That appends a fresh signed deletion entry and removes the row…" (`DiagnosticsPanel.tsx:209`) | 51 | Shorten | "To reconcile, delete the Capture again from its Case. That signs a new deletion entry and removes the row; the first entry stays in the Manifest." The reason no repair is possible goes to the docs. `features.mdx` already says the Manifest is append-only. |
| ": the finding asserts a valid chain, and these chains did not verify." (`DiagnosticsPanel.tsx:232`) | 12 | Fix | Remove the clause, so the line reads "Nothing is claimed about deletions in that Case." A Case also lands on this list when its Manifest is missing or unreadable (`deletionReconciliation.ts:114`, `:125`), and each row already gives its own reason. |
| "No OS credential store (Keychain, DPAPI, or a Linux Secret Service) was available when this installation's signing key was…" (`DiagnosticsPanel.tsx:404`) | 27 | Shorten | "Stored unencrypted: no OS credential store was available when it was made. Anything that can read this user's files can sign with it." The consequence that matters is what a readable key does to the Manifest's assurance (writing guide, claim discipline), so the wording is the maintainer's. The names of the credential stores go to `features.mdx`. |
| "No capture is sent to a timestamp authority, and captures made while it is off assert no trusted time; timestamps already…" (`DiagnosticsPanel.tsx:427`) | 29 | Fix | "Nothing is sent to the timestamp authority. New Captures stay unstamped until you turn it on under Settings → Operator." No Capture is ever sent, only a hash. The current line also leaves out that Captures made while timestamping is off are stamped once it is back on (`timestampWorker.ts:288-299`, `:313-322`). |
| "None recorded. Data extraction runs are logged here with their duration." (`DiagnosticsPanel.tsx:464`) | 11 | Shorten | "None recorded." Field-index builds are logged here too (`captureLifecycle.ts:1166`). The second sentence is therefore incomplete, and it explains how the log works. |
| "Describe what happened, then save a bundle to attach to your issue." (`ReportProblemDialog.tsx:92`) | 12 | Cut | The title and the fields already say this. Where the file goes is stated once, further down the dialog. |
| "your description below, when you made it, your app version, platform, and installation identifier, and the log entry ID…" (`ReportProblemDialog.tsx:33`) | 27 | Shorten | "your description, the date, app version, platform, installation ID, and the error's log entry ID if any" |
| "app and system versions, performance stats, database size and schema version, how many cases, captures, and other records…" (`ReportProblemDialog.tsx:38`) | 31 | Shorten | "versions, performance figures, database size and schema version, record counts, and whether the signing key is encrypted and timestamping is on" |
| "the diagnostic log, plus the previous log file if it has rotated" (`ReportProblemDialog.tsx:43`) | 12 | Fix | "the app's log and the one before it: ids and error codes, no URLs, Case names or paths" The disclosure did not say what the log holds. `logSafe.ts:13-17` keeps URLs, Case names and paths out of it, and `LOG_CONTEXT_KEYS` allows Case and Capture ids in (`types.ts:1298-1301`). |
| "a record of your last 20 app launches (for crash detection)" (`ReportProblemDialog.tsx:40`) | 10 | Keep | A disclosure item, and accurate (`MAX_SESSIONS = 20`, `sessionLog.ts:15`). |
| "No captures, no case database, and no settings file are included. Birdbrain saves this file on your computer and never…" (`ReportProblemDialog.tsx:135`) | 30 | Shorten | "No captures, database or settings file. Saved on your computer and never sent: you attach it yourself." Where the file goes stays on screen. |
| "Your installation identifier is also recorded on every capture you take, so attaching this file to a public issue links…" (`ReportProblemDialog.tsx:140`) | 26 | Fix | "Exports carry your installation ID and the Case and Capture ids in the log, so a public issue with this file can be linked to them." The log's ids can link a public issue to exported evidence just as the installation ID can. The log records them (for example `exhibitBackfill.ts:436`, `thumbnails.ts:127`), and `evidence.json` and every Manifest Entry carry them. The current line is missing where data goes. |

### Settings → Capture, Storage, Appearance, Updates and About

`CapturePreferences.tsx`, `StorageConfig.tsx`, `AppearanceConfig.tsx`, `UpdatesConfig.tsx` and
`About.tsx`. None of these is `blocking`: `CapturePreferences.tsx` is an explicit exclusion, and
the others match no entry. "Passive capture is off in this build." is decision 3's wording and
stays. `FoundBrowsers.tsx` also shows on the Capture tab, but it belongs to the launch area's list.

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "Restart required for storage location change to take effect." (`StorageConfig.tsx:88`) | 9 | Fix | "Restart to use it. Existing Cases are not moved, so Birdbrain will not find their files." Nothing moves the Case folders (`index.ts:688-697`), and every Capture path resolves against the current root (`captureStore.ts:217-255`). After the restart, every existing Capture reads as missing, and **Find & Clean Orphans** then offers to delete the row of each one outside a Shared Case (`findOrphans`, `dbAdmin.ts:640`, `:667-671`). |
| "Locked: auto-capture is set to capture every page." (`CapturePreferences.tsx:174`) | 8 | Fix | "Locked by a setting from an earlier build." Nothing captures every page in this build, as the line above it says. Only an earlier build could store the `auto` mode: this switch writes only `notify` or `per-case` (`CapturePreferences.tsx:154`). `CONTEXT.md` lists "auto-capture" among its flagged ambiguities and gives other words for each meaning. The switch's own label, "Auto-capture", has the same problem, and renaming it is the maintainer's decision. |
| "e.g. *.google.com or facebook.com" (`CapturePreferences.tsx:91`) | 4 | Cut | The line under the field already gives the three pattern forms, each with an example. |
| "Disable animations throughout the app" (`AppearanceConfig.tsx:99`) | 5 | Cut | Restates "Reduce motion". |
| "Only tagged, production releases." (`UpdatesConfig.tsx:13`) | 4 | Cut | Restates "Stable". |
| "Early access — includes alpha/beta prereleases alongside stable." (`UpdatesConfig.tsx:14`) | 7 | Shorten | "Also offers alpha and beta prereleases." |
| "Switching to Stable won't downgrade — you'll stay on your current build until a newer stable release ships." (`UpdatesConfig.tsx:182`) | 17 | Shorten | "Switching to Stable keeps this version until a newer stable release." A consequence: `allowDowngrade` is pinned false (`updater.ts:201`). |
| "Check for new releases shortly after launch and periodically while running." (`UpdatesConfig.tsx:192`) | 11 | Fix | "Checks GitHub shortly after launch and every four hours, and downloads any new release this install can apply itself." The line names no host, and it leaves out that the switch also starts the download (`updater.ts:163-167`). The four hours are `CHECK_INTERVAL_MS` (`updater.ts:27`). |

### Status control and launch control

`status/`: the status popover (Egress, extension, Capture Health), the launch control and its
menu, the recording mark and the note on held jobs. None of these files is `blocking`
(`src/renderer/components/status/**` is excluded). `VpnWarningDialog.tsx` is the first tranche's
VPN warning, shipped in C5 (#2239). Its seven strings are in this worklist but were not judged.
The launch control's reasons for a held or disabled control are `title` tips and stay as they
are.

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "Egress unknown · nothing sent" (`egressText.ts:27`) | 4 | Fix | "Egress unknown · nothing sent but sync" Shared Case sync does not read the Egress (`egress.ts:9-10`). |
| "Direct · VPN not seen" (`egressText.ts:20`) | 4 | Keep | From ADR-0032 rule 2. The check cannot see a VPN on the router, so the text says "not seen" and never "none". |
| "Nothing is sent until you resume them." (`StatusGroup.tsx:208`) | 7 | Keep | Says where data goes for held Background Jobs. |
| "‹…› OK, verified in ‹…›ms" (`CaptureHealth.tsx:241`) | 4 | Fix | "‹check› passed in ‹n›ms" This is the result of a self-test, not a verification of a Capture. `CONTEXT.md` rules out "verified" unless the text names what was verified. |
| "No capture activity yet" (`CaptureHealth.tsx:200`) | 4 | Shorten | "No capture activity" The list empties on **Clear** and on restart, so "yet" can be untrue. `statusGroupModel.ts:107` avoids the word for the same counters. |

### Menus, search, layout, shared UI and the rest

Context menus (`contextmenu/`), search, layout, the shared primitives (`ui/`), the extension
install steps (`extension/installSteps.tsx`), Selector origins, the error boundary, the query
client's fallback notice and the not-found page. None of these is `blocking`: `layout/**`,
`search/**`, `ui/**` and `selectors/**` are explicit exclusions. The strings from `ui/`,
`layout/`, `LogTab.tsx` and the class lists elsewhere are class names. `menu.tsx:32` is a
developer error. All of them are counted as not shown.

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "Done — hidden actions can be restored here" (`EntityContextMenu.tsx:226`) | 7 | Shorten | "Done" While the menu is being edited, hidden actions stay in it as empty checkboxes, so the way to restore them is on screen. Its partner label, "Customise this menu…", uses British spelling, and the writing guide asks for American. |
| "Use Open extension folder on the dashboard to reveal the Birdbrain extension in your file manager. Pick that folder…" (`installSteps.tsx:32`) | 20 | Shorten | "Use **Open extension folder** on the dashboard, then pick the folder holding `manifest.json`." The writing guide asks for one action per step. |
| "The page you're looking for doesn't exist." (`__root.tsx:182`) | 7 | Cut | Restates "Page Not Found". |
| "This part of Birdbrain failed to render. Your captures are unaffected." (`ErrorBoundary.tsx:58`) | 11 | Keep | The reassurance is narrow and true: a failed render in the window writes nothing to a Capture. |
| "Copy SHA-256 (not anchored)" (`entityMenu.ts:806`) | 4 | Keep | Says what a pooled file's hash is not (`CONTEXT.md`, Staging Pool). |
| "Only the first ‹…› link and header matches are listed." (`SearchBar.tsx:208`) | 6 | Keep | Says what the list leaves out. |

### Fix list

Most serious first.

1. **Changing the storage location strands every existing Case.** "Restart required for storage
   location change to take effect." (`StorageConfig.tsx:88`) does not say that existing Cases stay
   in the old folder. `index.ts:688-697` starts storage at the new path and moves nothing.
   `captureStore.ts:217-255` resolves every Capture path against the new root. After the restart,
   every Capture reads as missing, and `findOrphans` (`dbAdmin.ts:640`) reports each one outside a
   Shared Case as an orphan that **Clean** deletes; it skips Shared Cases (`dbAdmin.ts:667-671`).
2. **The Egress lines leave out that Shared Case sync ignores the Egress, and they use "route".**
   This affects the 71-word paragraph (`NetworkConfig.tsx:198`), the line shown when the Egress
   cannot be read (`NetworkConfig.tsx:206`) and the status row "Egress unknown · nothing sent"
   (`egressText.ts:27`). Evidence: `egress.ts:9-10` and ADR-0032 rule 1 (sync is the one
   exception), and the `CONTEXT.md` note on "route". The paragraph also leaves out the launched
   browser and the Wayback lookup, both of which follow the Egress (`features.mdx`;
   `ipcHandlers.ts:901`, `:923`).
3. **The problem report can link a public issue to exported evidence in more ways than it says.**
   `ReportProblemDialog.tsx:140` names only the installation ID. The bundled log also carries Case
   and Capture ids (`types.ts:1298-1301`, for example `thumbnails.ts:127`), and exports carry the
   same ids. The log's disclosure item (`:43`) does not say what the log holds.
4. **The purge confirmation names the wrong data.** `DbUtilities.tsx:319` says Tags are deleted.
   Tags are installation-wide, and `removeCaseDependents` (`workingRowRepo.ts:352`) removes only
   their applications. The confirmation also does not say that the Case's files stay on disk,
   which they do because `purgeArchived` (`dbAdmin.ts:618`) deletes rows only. It leaves out the
   Case's other Exhibits and its pooled files, whose rows cascade from `cases`
   (`migrations.ts:964`, `:846`).
5. **The file-restore confirmation states two things that are false.** `DbUtilities.tsx:380`
   refers to "the selected backup file" before any file is chosen (`ipcHandlers.ts:1666-1667`),
   and it says "All current data will be lost" although only `birdbrain.db` is replaced
   (`dbRestore.ts:97`).
6. **The TSA line misstates what the authority sees.** `OperatorConfig.tsx:215` says each request
   discloses "this device's IP address". The request goes through `egressFetch` (`timestamp.ts:54`),
   so under a proxy or Tor the authority sees the proxy's address. "Timestamp server" is close to
   the TSA terms `CONTEXT.md` lists to avoid. The file is `blocking`.
7. **A late stamp is not dated at capture time.** `OperatorConfig.tsx:162` says Captures made
   while timestamping is off "are timestamped if you turn it back on" but not that the token
   then dates the hash at that later time. `DiagnosticsPanel.tsx:427` says "No capture is sent",
   although only a hash is ever sent, and it leaves out that stamping resumes
   (`timestampWorker.ts:288-299`, `:313-322`).
8. **Checking for updates automatically also downloads them.** `UpdatesConfig.tsx:192` describes
   only the check. `updater.ts:163-167` downloads any available update while the switch is on,
   and the line names no host.
9. **Backup Database does not say what it leaves out.** `DbUtilities.tsx:361`: `backupDatabase`
   copies `birdbrain.db` alone (`dbAdmin.ts:839`). `features.mdx` says so, but the screen does
   not.
10. **The Persona delete dialog describes behaviour this build does not have, in the present
    tense.** `PersonasSection.tsx:344` mentions "every picker" and "Captures already made with
    it". No picker exists (`StartDialog.tsx:65`), and no capture path records a Persona
    (`features.mdx`: "captures do not use a persona yet").
11. **The Operator identity lines use the wrong terms or omit destinations.** "every capture's
    audit manifest" (`OperatorConfig.tsx:110`): the Manifest is the Case's, and the term is
    Manifest. "Included in the export report" (`:129`, `:149`) leaves out the Certification and
    the Case Archive header (`certification.ts:686-690`, `caseArchive.ts:452-454`). "Device
    identifier … stamped" (`:234`) calls an installation a device and uses `CONTEXT.md`'s word
    for a trusted timestamp.
12. **"Verified" appears without saying what was verified.** "‹n› verified cases"
    (`DiagnosticsPanel.tsx:159`, `:168`), where it is the Manifest chain that verified, and
    "OK, verified in ‹n›ms" (`CaptureHealth.tsx:241`), where a self-test passed.
13. **The unscanned-Case line gives the wrong reason.** `DiagnosticsPanel.tsx:232` says "these
    chains did not verify". A missing or unreadable Manifest also puts a Case on that list
    (`deletionReconciliation.ts:114`, `:125`).
14. **The archived-Case advice names a step with no control.** `DiagnosticsPanel.tsx:195` tells
    the Operator to unarchive. No renderer code sets `archived`, and archived Cases are not listed
    (`caseRepo.ts:30`).
15. **A locked switch describes withdrawn behaviour in the present tense.** "Locked: auto-capture
    is set to capture every page." (`CapturePreferences.tsx:174`): passive capture is off in this
    build, and this build cannot write the `auto` mode (`CapturePreferences.tsx:154`).
    "Auto-capture" is a term `CONTEXT.md` resolves into other words.

Not a Fix today: both restore confirmations say, correctly for now, that no copy of the current
database is kept (`DbUtilities.tsx:425`, and in the proposed wording for `:380`). Ruling 2 of the
restore plan (slice 4) and the database recovery brief make every restore save a copy first.
That slice has to rewrite both sentences, and the tester guide's "Restoring a snapshot cannot be
undone" paragraph, in the same pull request.

### Counts

| | Strings |
| --- | --- |
| In the worklist | 232 |
| Not shown (53 class lists, 1 developer error) | 54 |
| First tranche, not judged (`VpnWarningDialog.tsx`) | 7 |
| Keep | 95 |
| Cut | 13 |
| Shorten | 38 |
| Tooltip | 1 |
| Docs | 0 |
| Fix | 24 |

No string moves to the docs whole. Parts of six Shorten rows go to `features.mdx` or are
already in `tester-guide.mdx`: the snapshot confirmation and the card's description, the proxy
examples, the Persona import details, the reason no repair is possible, and the names of the
credential stores.

Words. The 171 judged strings hold 1,721 words. Of those, 1,657 show on screen today and 64 are
in a `title` or an accessible name. The rest of the 2,170 are 386 words not shown and 63 first
tranche words.

| Group | Strings | In view today | In view after | In a tip today | In a tip after |
| --- | --- | --- | --- | --- | --- |
| Database | 43 | 439 | 263 | 0 | 11 |
| Network | 14 | 237 | 189 | 0 | 0 |
| Operator | 11 | 139 | 125 | 0 | 0 |
| Personas | 12 | 108 | 69 | 19 | 0 |
| Diagnostics and report | 26 | 414 | 288 | 0 | 0 |
| Capture, Storage, Appearance, Updates, About | 18 | 114 | 108 | 4 | 4 |
| Status and launch control | 20 | 49 | 50 | 41 | 41 |
| Menus, search, layout and the rest | 27 | 157 | 136 | 0 | 0 |
| **Total** | **171** | **1,657** | **1,228** | **64** | **56** |

1,657 words in view become 1,228, a cut of 26 percent. The cut is smaller than the first
tranche's because most of what stays here is errors, results and consequences. Two of the
longest strings carry a quarter of it: the snapshot confirmation goes from 134 words (129 in the
plan's count) to 49, and the Egress paragraph from 71 to 45. Nine Fix rows add words, because
each adds the missing destination or consequence.

## Area B: Sharing

Area: `src/renderer/components/sharing/` and the `src/main/services/sharing/` messages that reach
an Operator. Worklist: 206 strings, 1,705 words. Code read at `97bf36c0`. These verdicts are
proposals; the first tranche's tests, verdicts and constraints apply.

Most of the area's prose sits in `memberModel.ts` and shows on five surfaces: the Members tab of
Case settings, the invite dialog, the join card on the dashboard, the Capture and revoke dialogs,
and the Manifest ledger on the Data screen. No file under `src/renderer/components/sharing/` is
in the evidence-affecting include list. In `src/main/services/sharing/`, `session.ts`,
`entryAcceptance.ts`, `blobAcceptance.ts`, `workingRows.ts`, `receivedEvidence.ts`,
`membership.ts`, `rosterCache.ts` and `joinHandshake.ts` are `blocking`. No verdict below edits
a `blocking` file: the main-process messages that reach the join card are replaced by rows the
renderer chooses by refusal code, and the messages stay as they are, in the log.

Three groups of strings say what an export or a verification holds (the exclusion lines, the
ledger notes and the ledger footer). `memberModel.ts` is not `blocking`, but by rule 5 their
wording is the maintainer's, and the slice that changes them is best given an Evidence impact
section.

### Members tab

`MembersTab.tsx` and its cards (`NetworkNotice.tsx`, `IdentityCard.tsx`, `MembersList.tsx`,
`SyncCard.tsx`, `NewerVersionStrip.tsx`, `RelayCard.tsx`, `RelayUnreachableBanner.tsx`,
`RecoveryCard.tsx`, `NotSharedCard.tsx`, `UnavailableCard.tsx`), strings in `memberModel.ts`.
The tab under Case settings, in one of three states: not shared, shared, or unavailable. None of
these files is `blocking`.

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "Teammates and the relay can see this computer's network addresses" (`memberModel.ts:186`) | 10 | Keep | A consequence: what members and a third party can see. Stays in view. "Teammates" is not on an _Avoid_ list, but `CONTEXT.md`'s term is Member; a slice that touches the line can say "Members". |
| "Egress is set to ‹…›. That covers captures, not sync: connections to members leave this computer …" (`memberModel.ts:342`) | 77 | Shorten | "Sync does not use the Egress: it connects from this computer directly. Members receive every network address this computer has, a system VPN's included, and the relay sees the one you reach it from. No setting changes this. If these addresses must stay private, do not share or join a Case on this computer." A consequence, so it stays in view. The notice also shows on the join card (`JoinCaseCard.tsx:72`), where "do not share this Case" does not fit. An unreadable Egress prints today as "Egress is set to Unavailable" (`memberModel.ts:132`), so the new line does not name the Egress. |
| "A fingerprint identifies this installation's signing key, not a person. Read it aloud to a peer …" (`memberModel.ts:190`) | 31 | Tooltip | "Identifies this installation's signing key, not a person. To show it is you, read it to a member over a channel you already trust." On the "Key fingerprint" label. Nobody acts on it on this card; the join request carries the step when it matters. "Peer" is on Member's _Avoid_ list. |
| "A member is an installation. One person on two machines appears twice, with two Member Codes. …" (`memberModel.ts:198`) | 32 | Fix | "One person on two computers is two members, with two Member Codes. Selectors, the Staging Pool and TSA settings are not synced." The app has no to-do items: nothing in `src/` stores or shows one. The list comes from decision 17 of the Shared Cases design (`docs/specs/2026-09-19-collaborative-cases-design.md:61`). What syncs is the six tables in `workingRowRepo.ts:15-22`. |
| "Peers connect to each other directly. When a direct connection fails, this relay carries the …" (`memberModel.ts:203`) | 53 | Fix | "Carries the connection when members cannot connect directly. It sees which installations connect, when, and how much data passes, but not Case content, which is encrypted between members. Case files on this disk are not encrypted by Birdbrain." The field's placeholder, "default relays", becomes "n0's public relays". Nothing on the card names who runs the default relays (`irohTransport.ts:205-206`); `features.mdx:348` does. The first sentence's mechanism is in `features.mdx` already. The last sentence is true today and kept word for word. It becomes false when live-store encryption ships, and the live-store encryption UI brief ([`docs/specs/2026-11-30-live-store-encryption-ui-brief.md`](2026-11-30-live-store-encryption-ui-brief.md)) already lists it for rewording. "Case files" is close to "case file", which `CONTEXT.md` lists to avoid for a Case Archive, so that rewording can say "this Case's files". |
| "Restart Birdbrain to use a changed relay address." (`RelayCard.tsx:53`) | 8 | Fix | "Applies to every Shared Case on this computer, after a restart." The field sits in one Case's settings and writes the installation-wide `sharingRelayUrl` (`irohTransport.ts:78-84`), so a change moves every Shared Case's connections to that relay. `tester-guide.mdx:177-178` says so; the screen does not. |
| "Try syncing again after the relay answers." (`memberModel.ts:219`) | 7 | Cut | The relay banner's Retry button is beside it. |
| "Create a new Case from my copy" (`memberModel.ts:208`) | 7 | Cut | Goes with the Recovery card; see the next row. |
| "For when the Owner's machine is lost. Makes a separate Case from the copy on this machine, …" (`memberModel.ts:210`) | 35 | Fix | Nothing: the card leaves the tab until a channel makes a Case from a copy. It describes, in the present tense, an action no build has. No `sharing:*` channel does it (`ipc.ts:296-312`), and the button is drawn disabled (`RecoveryCard.tsx:4-6`). An Operator can read it as a recovery path and rely on one that does not exist. The Owner sees it too, for whom "with you as Owner" is meaningless. |
| "Not available in this build" (`RecoveryCard.tsx:20`) | 5 | Cut | The disabled button's title. Goes with the card. |
| "Share it with up to four peers who run Birdbrain. Each keeps a full copy. Every Capture, note, …" (`memberModel.ts:366`) | 39 | Fix | "Each member keeps a full copy and signs what it adds, and Exhibit Numbers gain your Member Code (‹code›-7). Your first invite makes this a Shared Case, which cannot be undone, and connects this computer to a relay, n0's public relays by default." "Every Capture, note, and tag stays signed by the installation that made it" overclaims: the first share never signs an older tag, and rows on a legacy html or imported Capture stay unsigned and local (`workingRows.ts:226-237`, `CONTEXT.md:390`). "Up to four" is a limit nothing enforces (`membership.ts:222-240` counts no members). "Peers" is an avoided term. The Invite button beside it shares the Case at once (`sharingService.ts:331-337`), with no way back, and starts sync's connections; neither was on the card. |
| "Peers connect to each other; no server holds the Case." (`memberModel.ts:215`) | 10 | Fix | "No server stores the Case." "Peers" is an avoided term, and the body above now names the relay. |
| "Members who leave keep the copy they already hold." (`memberModel.ts:217`) | 9 | Fix | "A revoked member keeps the copy it holds." A member cannot leave: no channel does it (`ipc.ts:296-312`); the Owner revokes. A consequence, so it stays. |
| "Sharing is not available on this Mac" (`memberModel.ts:222`) | 7 | Fix | "Sharing is not available on this computer" The card shows whenever the peer-to-peer binding fails to load, and a packaged build missing its native file fails on any platform (`irohTransport.ts:49-53`, `:74`). The same title is the Case menu's sharing line (`CaseMenu.tsx:226`). |
| "The peer-to-peer library Birdbrain uses has no build for Intel Macs yet. Everything else in this …" (`memberModel.ts:224`) | 32 | Fix | "Birdbrain's peer-to-peer library did not load here. It has no build for Intel Macs yet. Everything else in this Case works." The third sentence, about the platforms where this Case could be shared, changes nothing the Operator can do here. |
| "To work with a peer today, export a Case Archive and import it on their machine. That is a …" (`memberModel.ts:228`) | 24 | Shorten | "A Case Archive is a one-time copy, not a sync." The Export Case Archive button is under it. Drops "peer". |
| "Set an Operator name in Settings first; invites carry it." (`memberModel.ts:319`) | 10 | Keep | Says where the name goes. |
| "That is not a URL this build can use as a relay." (`memberModel.ts:321`) | 12 | Shorten | "The relay URL is not one this build can use." Sync now and Invite return the same code when the stored URL no longer parses (`irohTransport.ts:361`), and there "That" points at nothing the Operator typed. |
| "No peers were available for this sync attempt." (`memberModel.ts:440`) | 8 | Fix | "No other member to sync with." An empty result also comes back when this installation's own row is revoked (`sharingService.ts:491-496`, `:506-510`); the roster tells the renderer which, and for that case the line is "This installation was revoked from this Case." "Peers" is an avoided term. |
| "Sync incomplete · ‹…› of ‹…› peers completed without errors" (`memberModel.ts:446`) | 7 | Fix | "Sync incomplete · ‹n› of ‹m› members synced without errors" The term only. |
| "Their Birdbrain is newer than this one and wrote an entry this version cannot read." (`memberModel.ts:578`) | 15 | Shorten | "Their Birdbrain wrote an entry this version cannot read." The row above it already reads "Paused · newer Birdbrain". The strip's lead and its "Received up to ‹…›" clause stay. |
| "Sync with them resumes after this computer updates. Other members are not affected." (`memberModel.ts:586`) | 13 | Shorten | "Updating this computer resumes it." Beside Check for updates. |
| "Revoked‹…› · keeps their copy" (`memberModel.ts:677`) | 4 | Keep | A consequence, on the revoked member's row. |

### Invite dialog and join request

`InviteDialog.tsx`, `InviteQr.tsx`, `MemberCodeField.tsx`, strings in `memberModel.ts`. The
Owner's dialog: the invite string and its QR code, the wait, then the join request to approve.
Not `blocking`.

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "Send this to one person over a channel you already use, such as Signal or email. It works …" (`memberModel.ts:232`) | 32 | Fix | "Send it to one person over a channel you trust. It carries your Operator name, works once, and stops working after 24 hours or when you quit Birdbrain." Open invites are held in memory only and end when the Owner's app quits (`inviteRegistry.ts:5-7`); "You need to be online when they use it" does not tell the Owner that a restart ends the invite. The string carries the Operator name (`invite.ts:46-58`), which whatever carries the message can read. |
| "Same invite as the text. Useful when the peer is in the room: they scan it from the Join …" (`memberModel.ts:239`) | 33 | Fix | "Anyone who can see this code can use the invite." The Join screen has a text box and no scanner (`JoinCaseCard.tsx:95`), and nothing in `src/renderer/` reads a QR code. The consequence stays. Whether the QR code stays at all is the maintainer's. |
| "You can close this. The invite stays valid until ‹…› or until it is used. A join request will …" (`memberModel.ts:406`) | 21 | Fix | "Closing this keeps the invite open until ‹time›, until it is used, or until you quit Birdbrain." Same evidence as the row above. A join request takes this dialog over when it arrives (`InviteDialog.tsx:92`) and shows in Members, so the last sentence goes. |
| "An installation used your invite from ‹…›." (`memberModel.ts:412`) | 6 | Shorten | "Received ‹time›." Under the title "Join request". "From 14:02" reads as where the request came from. |
| "The name is what they typed into their own settings. The fingerprint identifies their …" (`memberModel.ts:421`) | 36 | Shorten | "They typed this name themselves. To be sure it is ‹name›, ask them to read their fingerprint to you over a channel you already trust." The check that guards an approval. Stays in view. |
| "Manifest entry member-add #‹…› written to your chain." (`memberModel.ts:428`) | 7 | Keep | Names the signed entry the approval wrote. |

### Joining a Shared Case

`JoinCaseCard.tsx` (under `dashboard/cases/`), with its strings and its five failure rows in
`memberModel.ts`. Main-process messages also reach this card: a refusal code the card has no row
for shows main's message as the row's title (`memberModel.ts:1214-1215`), and an error that is
not a refusal arrives behind Electron's "Error invoking remote method" prefix
(`ipcWrap.ts:119-129`). Those come from `invite.ts`, `base32.ts` and `messages.ts` (advisory) and
`joinHandshake.ts` (`blocking`). The rows below are the renderer's own; no main file changes.

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "Paste the invite the Owner sent you." (`memberModel.ts:253`) | 7 | Cut | The Invite box is under it (rule 7). |
| "The name comes from the invite, so it is what the sender typed. If it is not who you …" (`memberModel.ts:257`) | 19 | Shorten | "The sender typed this name. If it is not who you expected, stop here." |
| "Connected to their installation. They see your name and fingerprint and pick your Member Code." (`memberModel.ts:262`) | 14 | Shorten | "They see your name and key fingerprint, and choose your Member Code." The title above says whose approval it waits for. |
| "Invites last 24 hours. Ask ‹…› for a new one." (`memberModel.ts:1171`) | 8 | Shorten | "Ask ‹owner› for a new one." The title says the invite expired. |
| "Each invite works once. If that was not you, tell ‹…› before asking for another." (`memberModel.ts:1179`) | 14 | Shorten | "If that was not you, tell ‹owner› before asking for another." A consequence; the first sentence restates the title. |
| "The invite is still valid until ‹…›." (`memberModel.ts:1190`) | 6 | Fix | "If they quit Birdbrain since sending it, the invite no longer works." An Owner who is unreachable because they quit has already ended the invite (`inviteRegistry.ts:5-7`). |
| "Cannot reach ‹…› or the relay" (`memberModel.ts:1198`) | 5 | Fix | "Cannot reach the relay" `relay-unreachable` comes only from the transport's start, when this computer finds no home relay (`irohTransport.ts:211-214`), before the Owner is dialled. `sharing-unavailable` shares this row (`memberModel.ts:1196`) but means the binding did not load (`sharingService.ts:291-294`). Join is offered without checking (`CaseStartStep.tsx:32`, `CommandPalette.tsx:113-121`), so on an Intel Mac every join ends on this row. `sharing-unavailable` takes the title "Sharing is not available on this computer", with Close. |
| "No direct connection and the relay did not answer. Check your network; the relay URL is in …" (`memberModel.ts:1199`) | 15 | Fix | "‹owner› was not contacted. Check your network." No direct connection was tried, and the relay URL is not in Settings: its only field is on a Shared Case's Members tab (`MembersTab.tsx:222`), which a joiner does not have yet. |
| "Nothing was created on either machine. Contact them outside Birdbrain if this is unexpected." (`memberModel.ts:1208`) | 13 | Shorten | "Nothing was created on either computer." |
| "Not a Birdbrain invite" (`invite.ts:76`) | 4 | Shorten | "Not a complete Birdbrain invite" A row of the card's own for `invite-malformed`, which has none today. |
| "padded base32 length ‹…› is not a multiple of 8", and five more base32 messages (`base32.ts:53`, `:57`, `:62`, `:68`, `:76`, `:87`) | 40 | Cut | Each reaches the card as its title through `invite-malformed` (`invite.ts:79-83`), while an invite is pasted or typed: the preview runs on every change. The row above replaces them; they stay in the log. |
| "welcome names another Case" (`joinHandshake.ts:310`) | 4 | Shorten | "‹owner›'s answer failed Birdbrain's checks. Nothing was saved on this computer." A row for `welcome-invalid` (`joinHandshake.ts:378`). The answer is checked before anything is adopted (`sharingService.ts:385-388`). |
| "the Owner's roster key is not the key the welcome offers", and three more (`joinHandshake.ts:314`, `:318`, `:321`, `:324`) | 43 | Cut | The same row. They stay as the check's log messages. |
| "Stream ended during the join" (`joinHandshake.ts:331`) | 5 | Shorten | "The connection to ‹owner› closed before the join finished. Nothing was saved on this computer." Not a refusal, so it shows behind Electron's prefix. A row matched by the error, or a refusal code main adds for it. |
| "Stream ended inside a frame header", "Frame of ‹…› bytes exceeds ‹…›", "Stream ended inside a frame", "Peer ended the session: ‹…›" (`messages.ts:300`, `:305`, `:308`, `:351`) | 19 | Cut | Each reaches the card the same way while the joiner waits for the answer (`joinHandshake.ts:329-334`). The row above. |

### Revoke and exclude

`RevokeDialog.tsx`, `CaptureSharingDetails.tsx` (the Shared Case lines in a Capture's details,
and the exclude dialog), strings in `memberModel.ts`. Not `blocking`. The exclusion lines say
what an export holds, so their wording is the maintainer's.

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "‹…› will stop receiving updates. They keep the copy of this Case they already have." (`memberModel.ts:468`) | 14 | Shorten | "‹name› stops receiving updates and keeps the copy they hold." A consequence. |
| "Their notes, and tags" (`memberModel.ts:466`) | 4 | Shorten | "Their Notes and Tags" The comma is a slip; the form with Exhibits keeps its list commas. |
| "Recorded in your Manifest as member-revoke. Cannot be undone; their installation cannot rejoin …" (`memberModel.ts:272`) | 15 | Keep | Cannot be undone, and true: `addMember` refuses an installation already on the roster, revoked or not (`membership.ts:225-231`). |
| "At the last verification, the entry, bytes, and hash verified." (`memberModel.ts:266`) | 10 | Keep | What a check found (rule 5). It shows only when the Capture's last check passed and the chain verdict is valid (`CaptureSharingDetails.tsx:72-80`); the dated form at `CaptureSharingDetails.tsx:77` is the same line. |
| "The Exhibit stays in the Case and in every member's copy; exports list it as excluded." (`memberModel.ts:268`) | 16 | Fix | "It stays in every member's copy. Exports list it as excluded and still enclose it unless a selection leaves it out." The banner's line; see the next row. |
| "The Exhibit stays in the Case and in every member's copy. Exports will list it as excluded, …" (`memberModel.ts:276`) | 29 | Fix | "Exports list it as excluded, with your name and the time, and still enclose it unless a selection leaves it out. It stays in every member's copy." An excluded Exhibit ships with its bytes: the Certification titles its list "Exclusions (enclosed, not omitted)" (`certification.ts:772`), and `reportHtml.ts:263-264` and `verifyRunbook.ts:689-691` say the same. A selection export can leave it out like any other Exhibit and still lists the exclusion (`reportHtml.ts:279-283`, `certification.ts:773`). Under the action "Exclude from export", today's "rather than leave it out silently" lets an Operator believe the Exhibit stays out of the package. The confirm's "Only ‹author› can delete it." stays: only the author writes `deletion` (`captureLifecycle.ts:1254`). |
| "· received by you ‹…› in merge #‹…›" (`CaptureSharingDetails.tsx:62`) | 5 | Keep | Names the `merge` entry that brought this Capture here. |

### Manifest ledger on the Data screen

`ManifestLedger.tsx` is under `src/renderer/components/data/`, which is `blocking`; its Shared
Case strings live in `memberModel.ts`. The chain selector and the footer show for a Case whose
citations carry a Member Code.

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "Cross-chain order is by asserted time, not verified" (`memberModel.ts:285`) | 8 | Fix | "Ordered by asserted time, which verification does not check" The ledger holds this installation's chain only: it says so (`ManifestLedger.tsx:247`), and its snapshot reads only the local manifest (`exhibits.ts:259`). The screen shows no cross-chain order. |
| "Each member's chain is its own sequence and is verified on its own; Seq is the index in that …" (`memberModel.ts:287`) | 84 | Fix | "The verdict above covers this installation's chain only. It does not check other members' chain files or the states merge entries name, and it does not show who sat at a member's machine." "The Timeline view interleaves chains" is false, for the reason in the row above. The verdict's limits are what verification does not prove (rule 5) and stay. Seq and the `merge` entry's fields are how-it-works, and go to `features.mdx` (decision 2), which says nothing about the ledger today. |

### Case menu, top bar and Share mark

`CaseMenu.tsx` (the Case name's menu and the top bar's network glyph) and `ShareCoachMark.tsx`,
strings in `memberModel.ts`. Not `blocking`.

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "Egress is set to ‹…›; sync does not use it. During connection setup a member's installation …" (`memberModel.ts:354`) | 36 | Shorten | "Sync does not use the Egress. Members and the relay can see this computer's network addresses." The tip on the top bar's warning glyph (`CaseMenu.tsx:403-420`). The full notice is in Members, and the tip's last line, "Details in Members", says so. The glyph is a warning that shows a state, not an "i", so the consequence keeps a mark in view. |
| "Click to open Members." (`memberModel.ts:295`) | 4 | Cut | Ends the sharing item's title, on an item that reads "Members…" (`CaseMenu.tsx:372`). |
| "Share this Case with teammates. Opens Members." (`memberModel.ts:298`) | 7 | Cut | The item reads "Share this Case…". The title keeps "Early access". |
| "Other people who run Birdbrain, each with a full copy that stays in sync. You approve every …" (`memberModel.ts:307`) | 29 | Shorten | "Each member keeps a full copy, synced while Birdbrain is open on both computers. You approve every join." "Stays in sync" overstates: sync runs only while both apps are open (`features.mdx:317`). The pointer to the menu goes: the mark rings the Case name and has Show me. |

### Main-process messages that stay

Shown and kept, by the first tranche's rule for outcomes and errors. `nodeKey.ts:28`, `:63`,
`:69` and `:74` reach the Members tab and the join card, behind Electron's prefix, when the
transport's key cannot be read. `syncState.ts:117` reaches the Sync card through Sync now,
which reads the file before it dials anyone (`sharingService.ts:512`). Each names a file and why
it failed, which is what a report needs. One consequence is missing from the second: an
unreadable sync state file blocks every Note, Tag and Annotation write in every Case
(`syncState.ts:123-126`), and those failures toast without the reason (`queryClient.ts:34-39`).
That is a defect of the notices, not of this copy.

### Not shown

71 strings, 407 words.

- 13 Tailwind class strings: `CaseRoleLine.tsx:25`, `CaseSettingsView.tsx:17`, six in
  `MemberCodeChip.tsx`, `MemberCodeField.tsx:34`, three in `MembersList.tsx`,
  `NetworkNotice.tsx:34`.
- 2 constants nothing under `src/` reads: `chainNoteVerified`, "Verified chain · Seq is the entry
  index" (`memberModel.ts:283`), and `joinFingerprintLead` (`memberModel.ts:264`). Only tests name
  the first: `ManifestLedgerSharing.test.tsx:54` asserts it is absent, on a broken chain only, and
  `memberModel.test.ts:980` pins its text, so deleting it changes that test. It holds a bare
  "Verified"; deleting both keeps them off every screen.
- 56 main-process messages that end in the log or in a sync outcome's `detail`, which no screen
  reads (`sharingService.ts:415`, `:549`): `session.ts` (9), `receivedEvidence.ts` (9),
  `workingRows.ts` (11; one shows only as "Referenced record does not exist",
  `workingRowRepo.ts:303-309`), `entryAcceptance.ts` (4), `rosterCache.ts` (1), the session
  idle timeouts in `sharingService.ts` (2), `transport.ts` (6: `PeerUnreachableError` is
  caught and mapped by the join and the round, the rest are programming errors),
  `irohTransport.ts` (2), `loopbackTransport.ts` (3, a test transport), `invite.ts` (3, folded
  into "Malformed invite"), `messages.ts` (5: three folded into "Malformed ‹t› message", one
  that a join message is too small to raise, one read only on the Owner's side and in
  sessions), and `membership.ts:224`, a backstop the message codec refuses first
  (`messages.ts:43`).

### Fix list

Most serious first.

1. **The exclusion copy says the opposite of what an export does.** An excluded Exhibit ships
   with its bytes unless a selection leaves it out, and is listed as excluded either way
   (`certification.ts:772`, `:773`, `reportHtml.ts:263-264`, `verifyRunbook.ts:689-691`; design
   `docs/specs/2026-09-19-collaborative-cases-design.md:119`).
   The action reads "Exclude from export", and the confirm ends "rather than leave it out
   silently" (`memberModel.ts:276-277`, `:268`). Corrected wording is in "Revoke and exclude".
   Two more say the same thing and are the maintainer's: the label "Exclude from export" and
   the pill "Excluded from export" (`memberModel.ts:265`, `:280`), and `CONTEXT.md:444`, whose
   flagged ambiguity says an `exclude` entry "keeps an Exhibit out of exports".
2. **The Recovery card describes a recovery that does not exist.** "Makes a separate Case from
   the copy on this machine" (`memberModel.ts:210-211`), with no channel behind it
   (`ipc.ts:296-312`, `RecoveryCard.tsx:4-6`). An Operator facing a lost Owner machine can
   count on it. Cut the card until it ships.
3. **Every join on an Intel Mac ends in a false network failure.** `sharing-unavailable` shares
   the relay row (`memberModel.ts:1195-1196`), Join is offered with no availability check
   (`CaseStartStep.tsx:32`, `CommandPalette.tsx:113-121`), and the row says "No direct
   connection and the relay did not answer" and "the relay URL is in Settings". No dial was
   tried (`irohTransport.ts:211-214`, `sharingService.ts:291-294`), and the relay field is only
   on a Shared Case's Members tab (`MembersTab.tsx:222`).
4. **Invites end when the Owner quits Birdbrain, and four strings say they last 24 hours or stay
   valid until a time.** `inviteRegistry.ts:5-7` holds them in memory only.
   `memberModel.ts:232-233`, `:406-407`, `:1171` and `:1190` say otherwise or leave it out.
5. **"They scan it from the Join screen":** the Join screen has no scanner
   (`memberModel.ts:239`, `JoinCaseCard.tsx:95`).
6. **The not-shared card overclaims signing and states a limit nothing enforces.** "Every
   Capture, note, and tag stays signed" (`memberModel.ts:366-368`) against
   `workingRows.ts:226-237` and `CONTEXT.md:390`; "up to four" against `membership.ts:222-240`.
   It also leaves out that the first invite makes the Case a Shared Case for which there is no
   undo (`sharingService.ts:331-337`).
7. **The ledger describes a cross-chain Timeline it does not have** (`memberModel.ts:285`,
   `:287-289`; `ManifestLedger.tsx:247`, `exhibits.ts:259`). A statement about what
   verification checks, on a `blocking` screen.
8. **Codec and handshake internals reach the join card as its title**, and refusals with no
   message show their bare code. `SharingError` falls back to the code as its message
   (`errors.ts:11`), and the card and `refusalMessage` show main's message for any code they
   do not name (`memberModel.ts:1214-1215`, `:334-335`). On the join card that is the base32
   and handshake messages above and the codes `invite-unknown` (an Owner who restarted,
   `inviteRegistry.ts:67`), `invite-cancelled` (`:69`), `join-signature-invalid` and
   `case-exists` (an Owner pasting their own invite, `sharingService.ts:379`). In the exclude
   dialog it is `already-excluded`, `exhibit-not-found` and `exhibit-ambiguous`
   (`membership.ts:293-298`). Each needs a row of its own.
9. **Where data goes: the relay card names no default operator, and the relay field's scope
   is missing.** n0 runs the default relays (`irohTransport.ts:205-206`, `features.mdx:348`).
   The field is installation-wide (`irohTransport.ts:78-84`) but sits in one Case's settings
   (`RelayCard.tsx:53`).
10. **"Sharing is not available on this Mac"** shows for any failure to load the binding, on any
    platform (`memberModel.ts:222`, `irohTransport.ts:49-53`).
11. **The Members footnote names to-do items, which the app does not have**
    (`memberModel.ts:199`; synced tables at `workingRowRepo.ts:15-22`).
12. **"Members who leave":** no member can leave; the Owner revokes (`memberModel.ts:217`).
13. **An empty sync result hides a revocation.** "No peers were available" is also what a
    revoked installation sees (`memberModel.ts:440`, `sharingService.ts:491-510`).
14. **"Peer" for a Member**, which `CONTEXT.md` lists to avoid: `memberModel.ts:190-191`,
    `:203-206`, `:215`, `:228`, `:239`, `:366`, `:440`, `:446`. Three labels too short for the
    worklist use it as well: the sync pill's "‹n› peers" and "‹n› of ‹m› peers"
    (`memberModel.ts:787-789`, `:806`), which the Case menu shows as its sync line
    (`CaseMenu.tsx:228`), and the Sync card's "‹n› of ‹m› peers connected" (`SyncCard.tsx:26`).
    New wording says "member". "Peer-to-peer library" is the library's description and stays.

### Counts

| | Strings | Words |
| --- | --- | --- |
| In the worklist | 206 | 1,705 |
| Not shown | 71 | 407 |
| Shown | 135 | 1,298 |
| Keep | 44 | 292 |
| Cut | 20 | 139 |
| Shorten | 30 | 347 |
| Tooltip | 2 | 31 |
| Docs | 0 | 0 |
| Fix | 39 | 489 |

Of the 1,298 words in view today, 844 stay in view after these verdicts and 24 move into one
tip: 454 words leave view, 35 percent. The share is smaller than the first tranche's 59 percent
because 39 strings are corrections, most of them consequences that stay in view, and because
seven rows grow: the relay field's scope, the invite that ends with the Owner's app, the
not-shared card (39 words to about 42), the ledger's order line (8 to 9), and the three join-card
rows that replace 14 internal messages (102 words) with 30 words of their own.
How-it-works text in two Fix rows (the ledger footer's Seq and `merge` sentences, and the relay
card's first two sentences) leaves the screen for `features.mdx`; the second is there already.
Counts per string assign every worklist line of a multi-line string its row's verdict. The Keep
count includes lines not listed above because their reason does not matter.

## Area C: Data screen, launched browser, Investigate

Second-tranche proposals for `src/renderer/components/data/`,
`src/renderer/components/launchedBrowser/` and `src/renderer/components/investigate/`, judged
against the nine tests in [`docs/plans/2026-11-16-ui-copy-cut.md`](https://github.com/thebristolsound/birdbrain/blob/3732deda582651e2e6f6a7b4ddeb757d9ce83d86/docs/plans/2026-11-16-ui-copy-cut.md). Code references are to
`97bf36c0`. Strings the plan's "Launch dialog" and "Capture Session panel and its dialogs" tables
already list (26 worklist entries, 268 words) are skipped, and so are their shipped results
("New profile, deleted on close", "Sites can tell that software drives this browser.", "Choose an
Egress in Settings → Network."). A sentence that spans several source lines is several worklist
entries; a row below joins them and gives the line range.

### Data screen

The Case's Data screen: every Exhibit, Derived File and pooled file with its hash and anchoring,
the Manifest ledger, Indicators and Unreviewed Captures. Everything under
`src/renderer/components/data/` is `blocking`, and so is `DataExplorer.tsx`, so each row here is
`evidence-affecting` and a line that says what is anchored or proven is the maintainer's wording.

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "The file is deleted from the Staging Pool. It was never anchored, so nothing in the case …" (`DiscardStagedDialog.tsx:49`) | 32 | Shorten | "Never anchored, so the Manifest keeps no record of it. This cannot be undone." The title, "Discard ‹name› from the pool?", already says it leaves the pool. Both consequences stay in view. |
| "No headers were recorded for this capture." (`HeadersTlsTab.tsx:110`) | 7 | Fix | "Not recorded here. A Transaction Record, when present, holds them." Untrue for background and launched Captures: see the Fix list. |
| "Corroboration only: re-fetched from ‹url› at ‹time›, after the capture, and not bound to …" (`HeadersTlsTab.tsx:130`) | 14 | Keep | ADR-0002: what the TLS Cert Chain does not prove. |
| "No extracted data yet" (`IndicatorsView.tsx:104`) | 4 | Cut | The header says it while the empty state under it says "No data extracted yet" (`IndicatorsView.tsx:212`), which stays. A screen states a fact once. |
| "Create selector from this indicator" (`IndicatorsView.tsx:170`) | 5 | Fix | "Create a Selector from this value" A title on "To selector". "Indicator" is on the Extracted Datum `_Avoid_` list. |
| ": changed since capture, missing, chain broken or repeated number" (`IntegrityStrip.tsx:29`) | 9 | Keep | Says what the exception count holds, so a row counted for a repeated Exhibit Number alone is not read as changed bytes (X48, `IntegrityStrip.tsx:13-18`). "Repeated Exhibit Number" would use the term. |
| "Only this installation's chain is available in this view." (`ManifestLedger.tsx:247`) | 9 | Shorten | "Shows this installation's chain only." A limit of the view in a Shared Case, so it stays in view. |
| "Signers not attributed on this chain." (`ManifestLedger.tsx:281`) | 6 | Fix | "Signers are listed only for an intact chain." and no line on a chain with no entries, where the chip reads "No entries yet". See the Fix list. |
| "No Manifest Entry (unanchored)" (`PropertiesTab.tsx:47`, `:61`) | 4, 4 | Keep | The row's anchoring statement. |
| "Size (recorded at ingest)" (`PropertiesTab.tsx:78`) | 4 | Keep | Says the size is the recorded value, not a fresh read of the file. |
| "‹n› have no current link and header records, so they are not in the From, Reply-To or …" (`UnreviewedView.tsx:62`, `:63`) | 19, 19 | Keep | What the groups leave out (rule 5). |
| "‹n› have link and header records that a size limit cut short, so those groups may leave …" (`UnreviewedView.tsx:69`, `:70`) | 21, 21 | Keep | What the groups may leave out (rule 5). |
| "This case has no captures yet." (`UnreviewedView.tsx:145`) | 6 | Shorten | "No Captures yet." |
| "Every capture in this case has a note or a selector match." (`UnreviewedView.tsx:147`) | 12 | Cut | The header above reads "0 unreviewed captures" with the line that defines it. |
| "No note names it and no selector matched it." (`UnreviewedView.tsx:163`, `:164`) | 9, 9 | Keep | Defines "unreviewed", which would otherwise read as a claim about what the Operator has looked at. True to `unreviewedRepo.ts:15-19`. |
| "‹type› from a newer schema at seq ‹n›; verifier too old (‹…›, this build reads up to ‹…›)" (`ledgerModel.ts:202`) | 14 | Keep | X25: a chain this build cannot read never reads as tampered. |
| "Chain intact through seq ‹n›" (`ledgerModel.ts:210`) | 4 | Keep | What the chain check found, read off the verdict and never computed in the renderer (X36). |
| "The byte offset in the file where the hashed span starts. To check a part outside Birdbrain, run …" (`mhtmlPartsModel.ts:24-27`) | 28 | Tooltip, Docs | The title on the Offset header becomes "Byte offset of the hashed span in the file". The `tail … \| sha256sum` recipe is how-to, and `features.mdx:229` already carries it. |
| "Only the whole MHTML file is anchored in the manifest, and Verify checks it against its Content …" (`mhtmlPartsModel.ts:29-32`) | 37 | Shorten | "Only the whole file is anchored in the Manifest. Part hashes are computed now, over each body before transfer decoding." What a part hash does not prove stays, once. How Verify works goes. "Body" is the span hashed (`mhtmlParts.ts:73-75`); "the part's bytes" could be read as headers too. |
| "This MHTML file has no Manifest Entry (unanchored), so neither the file nor its parts are …" (`mhtmlPartsModel.ts:35-38`) | 30 | Shorten | "This file has no Manifest Entry, so neither it nor its parts are anchored. Part hashes are computed now, over each body before transfer decoding." |
| "This row has no stored MHTML to read." (`mhtmlPartsModel.ts:40`) | 8 | Shorten | "No stored MHTML" An empty state. |
| "SHA-256 (computed now, not anchored)" (`mhtmlPartsModel.ts:43`) | 5 | Keep | The label the copy notice uses. Ruling R6 keeps a part hash from reading as checked. |
| "The stored file is not a multipart MHTML archive: it has no header block naming a boundary, …" (`mhtmlPartsModel.ts:77`) | 24 | Shorten | "The stored file is not a multipart MHTML archive, so it has no parts to list." How the reader decided goes. |
| "The file ends without its closing boundary. The last part runs to the end of the file and …" (`mhtmlPartsModel.ts:100`) | 28 | Shorten | "The file has no closing boundary, so its last part may be cut short and this list may be incomplete." |
| "1 part has no blank line ending its headers. Its type and encoding cannot be read, and the …" (`mhtmlPartsModel.ts:113`) | 21 | Shorten | "1 part has unterminated headers, so search, the Links tab and data extraction skip it." The row's type cell already reads "(headers unterminated)". "The HTML readers" names code nobody sees; the readers that skip the part (`mhtmlDecoder.ts:56`) are the search fields, Links and extraction (`htmlParts.ts`, `extractionSource.ts`). |
| "‹n› parts have no blank line ending their headers. Their type and encoding cannot be read, …" (`mhtmlPartsModel.ts:118`) | 21 | Shorten | "‹n› parts have unterminated headers, so search, the Links tab and data extraction skip them." |
| "Some header values are too long to show in full and are cut short. A row with a cut value …" (`mhtmlPartsModel.ts:124`) | 24 | Shorten | "Some header values are too long and are cut short." The missing Location button needs no sentence. |
| Labels of three words or fewer with an avoided term (see the Fix list for each) | – | Fix | "Indicators" → "Extracted Data"; "Search indicators..." → "Search Extracted Data…"; "‹n› indicators extracted" → "‹n› values extracted"; "‹n› pages" → "‹n› Captures"; "Keyword Hits" and "Keyword hit(s)" → "Selector matches"; "Manifest Ledger" → "Manifest"; the table's accessible name "Artifacts" → "Files". |

Not in the worklist: `DataExplorer.tsx`, the screen's shell, was in no area's list. Its titles
"Keyword hits" and "Manifest ledger" (`DataExplorer.tsx:83`, `:85`) take the same corrections, and
its empty state "No exceptions among the verified rows." (`DataExplorer.tsx:765`) uses
"verified" for rows that were checked; "No exceptions among the rows checked so far." says it.
Also not judged: `capturedTitle`'s last case, "Created ‹…›; its parent Exhibit is not in this
case's inventory" (`dataTableModel.ts:359`), which the filter dropped. The two cases before it
(`:355`, `:357`) are Keeps.

### Found browsers (Settings → Capture)

`FoundBrowsers.tsx`, which lives under `launchedBrowser/` and shows in Settings → Capture
(`CapturePreferences.tsx:179`). Not `blocking`. It holds three tips on free-standing "i" icons,
which rule 8 removes; after these rows it has none.

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "Finding a browser launches nothing, and Birdbrain confirms a browser's product and version …" (`FoundBrowsers.tsx:13-17`) | 59 | Docs | All of it is how discovery works (rule 6), on a free-standing "i" beside "Launched browsers". `features.mdx` does not say it yet. A refused browser still reaches the Operator, as the launch refusal "Birdbrain closed ‹browser›" (`startDialogModel.ts:89`). True to `discovery.ts:5-7` and `identify.ts:45`. |
| "Birdbrain has not launched this browser, so it has no version to show. Its first launch …" (`FoundBrowsers.tsx:19-21`) | 21 | Cut | The row already reads "not launched yet". |
| "Browsers Birdbrain can open for a Capture Session." (`FoundBrowsers.tsx:59`) | 8 | Cut | Restates the heading. If "Launched browsers" reads as a list of past launches, the heading can become "Browsers for a Capture Session". |
| "For a browser not listed here." (`FoundBrowsers.tsx:82`) | 6 | Cut | The button it sits beside, "Choose an executable…", under the list, says it. |
| "Birdbrain does not look for a browser installed through Snap or Flatpak." (`FoundBrowsers.tsx:83`) | 12 | Docs | Which folders discovery reads (`discovery.ts:44-80`) is reference. The line in view, "Birdbrain found no supported browser in the usual install folders.", covers an empty list. |
| "The version ‹browser› reported at the last launch that passed its checks." (`FoundBrowsers.tsx:114`) | 11 | Cut | Restates "from its last launch" beside it. |

### Launch dialog: what the first tranche left

`StartDialog.tsx` and `startDialogModel.ts` after slice C5. Neither is `blocking`. The launch
refusals stay as they are, with one correction: each names what failed and one place to act, and
"Choose one in Settings → Capture." points at the tab that holds Found browsers.

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "Every Capture carries an operator name." (`StartDialog.tsx:511`) | 6 | Fix | "Recorded with every Capture, and exports carry it." The line under the name field slice 3.1 added. It leaves out where the name goes: see the Fix list. |
| "‹message› Check the proxy in Settings → Operator." (`startDialogModel.ts:101`) | 6 | Fix | "‹message› Check the proxy in Settings → Network." The plan's "Raised in review" left this one for a later slice. |

### Capture Session panel, its notices and the tab picker: the rest

`CaptureSessionPanel.tsx`, `CaptureControl.tsx`, `TabPicker.tsx`, `StopSessionDialog.tsx`,
`LeftoverBrowserNotice.tsx`, `CaptureSessionDock.tsx` and `captureSessionPanelModel.ts`.
`CaptureControl.tsx`, `TabPicker.tsx` and `captureSessionPanelModel.ts` are `blocking`. The panel's
problem notices (titles, "The Capture Session ended.", the may-still-be-running card) stay: each
appears only after something happened and says what the Operator has lost or must do.

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "The Capture Session ended." (`captureSessionPanelModel.ts:63`) | 4 | Keep | The consequence of the three Egress closes, true to `service.ts:270-273`. The tip each of those notices carries (`tip: message`, `captureSessionPanelModel.ts:69-73`) is main's message, which repeats the title and this line ("…so Birdbrain ended the Capture Session and closed the browser.", `service.ts:298`, `:431`, `:438`) on a free-standing "i". Cut that tip. Main's text is not in this worklist. |
| "Reload it in the browser, then capture." (`captureSessionPanelModel.ts:167`) | 7 | Cut | The tip on "tab crashed". The same sentence shows in view under the tab (`CaptureSessionPanel.tsx:379`), which stays. |
| "This desktop refused the shortcut. Use the Capture button." (`captureSessionPanelModel.ts:220`) | 9 | Shorten | "Refused by this desktop" After the struck-through keys. The Capture button is in the row above. |
| "Try the shortcut while the browser has focus, or use the Capture button." (`captureSessionPanelModel.ts:221`) | 13 | Shorten | "Try it while the browser has focus" After the keys. It still never says the shortcut works (`captureSessionPanelModel.ts:216-217`). |
| "No tab in the launched browser can be captured." (`TabPicker.tsx:114`) | 9 | Shorten | "No tab can be captured." The dialog is the launched browser's. |
| ", then select Check again." (`LeftoverBrowserNotice.tsx:49`) | 4 | Cut | The line becomes "‹names›. Close that browser." The Check again button is under it. |

### Investigate (not reachable in a release)

Investigate is registered with no sidebar or palette entry, and only the fake engine answers its
channels, in unpackaged builds (`routes/__root.tsx:315-316`), so these verdicts land with the
engine work. No file here is `blocking`.

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "Without it, this run matches shared identifiers and identical text only. It cannot find a …" (`RunSetup.tsx:17-20`) | 30 | Shorten | "It matches shared identifiers and identical text only, so an empty result does not mean there is no connection." After "AI analysis is off." Decision 22's line: what an empty result does not prove stays. It describes the planned engine, not the fake one the build runs. |
| "The inquiry, the starting Subjects, the withheld list, the Note passages it uses as they …" (`RunSetup.tsx:22-24`) | 24 | Shorten | "The inquiry, starting Subjects, withheld list, the Note passages used as they read now, and the Case revision." "The Case state as of now" is the Case revision, which the run stores as its basis (`shared/investigation.ts:154`). |
| "Two Subjects with one name are listed separately" (`RunSetup.tsx:72`) | 8 | Cut | The chips already show what tells two such Subjects apart (`subjectMeta`, `investigateModel.ts:108-111`). |
| "What they hold is unknown to this run. They can still hold a Subject's identifiers." (`ViewHeader.tsx:17-18`) | 15 | Shorten | "They may still hold a Subject's identifiers." In view under "This run did not read these Exhibits", not on the free-standing "i" it has now. What a run did not read is a consequence (rules 4, 5 and 8); the first sentence restates the heading. |

### Fix list

1. **"No headers were recorded for this capture." is untrue for most new Captures**
   (`HeadersTlsTab.tsx:110`, `blocking`). Background and launched Captures store an empty header
   map (`recapture.ts:651`, `captureLifecycle.ts:1558`) because their response headers are in the
   Transaction Record. With the Egress Direct, an https Capture of either kind gets a TLS Cert Chain
   (`captureLifecycle.ts:542-546`, `:1701-1705`), so the Headers & TLS tab appears
   (`DataExplorer.tsx:554`) and says no headers were recorded. An Operator can read that as a
   Capture without header evidence. Becomes: "Not recorded here. A Transaction Record, when
   present, holds them."
2. **"Signers not attributed on this chain." gives the wrong reason** (`ManifestLedger.tsx:281`,
   `blocking`). The list is empty because the app lists no signer for a chain that did not verify
   in full, broken or newer-schema alike (`exhibits.ts:268-271`, `manifestChain.ts:275-276`), or
   because the chain has no entries (`exhibits.ts:187`). The line reads as a property of the
   chain's entries. Becomes: "Signers are listed only for an intact chain.", and nothing for an
   empty chain.
3. **A refusal points at the wrong Settings tab** (`startDialogModel.ts:101`). "Check the proxy in
   Settings → Operator." The proxy is on the Network tab (`SettingsView.tsx:46`, `:153-154`;
   `NetworkConfig.tsx:52-54`). The plan's "Raised in review" recorded it; it is still in the code.
   Becomes: "Check the proxy in Settings → Network."
4. **The operator-name line leaves out where the name goes** (`StartDialog.tsx:511`). The name is
   signed into each Capture's Manifest Entry and printed per Capture in `report.html`
   (`reportHtml.ts:1902-1906`) and in the Certification (`certification.ts:683`), so it reaches
   everyone a package is handed to. An Operator deciding what to type, a pseudonym for example,
   needs that before typing. Becomes: "Recorded with every Capture, and exports carry it."
5. **Avoided terms on the Data screen.** "Create selector from this indicator"
   (`IndicatorsView.tsx:170`) and the labels "Indicators" (`dataTreeModel.ts:295`), "Search
   indicators..." (`IndicatorsView.tsx:116`), "‹n› indicators extracted" (`IndicatorsView.tsx:105`)
   use a word on the Extracted Datum `_Avoid_` list. "‹n› pages" (`IndicatorsView.tsx:163`, `:284`) counts
   Captures (`extractedDataRepo.ts:79`), and "page" is on the Capture list. "Keyword Hits"
   (`dataTreeModel.ts:338`, `DataExplorer.tsx:83`) uses "keyword" (Selector) and "hit" (Persisted
   Match, Finding). "Manifest Ledger" (`dataTreeModel.ts:367`, `DataExplorer.tsx:85`) uses
   "ledger" (Manifest). The table's accessible name "Artifacts" (`ArtifactTable.tsx:135`) uses
   "artifact" (Exhibit). Replacements are in the Data table's last row. Every one is in a
   `blocking` file, and `features.mdx:231`, `e2e/data-indicators.spec.ts` and four unit test
   files quote "Indicators".
6. **The signer line can name a key that signed nothing** (not in the worklist: its template is
   under four words). `signerSegments` gives this installation's key to every entry from the last
   import to the head without reading whether an entry carries a signature (`exhibits.ts:182-220`),
   and the chain check accepts unsigned v1 entries (`manifestChain.ts:398`, `:469`). On a legacy Case the
   ledger then shows "seq 0–‹n›: ‹fingerprint› (this installation)" over entries that predate
   signing. Worth a check by the maintainer before the ledger's wording is settled.
7. **Bare "verified".** The Integrity strip's "‹n› verified" (`IntegrityStrip.tsx:26`) and
   `DataExplorer.tsx:765` use the word on its own, which `CONTEXT.md` asks every user-facing text to
   qualify. Captures and Overview show "Verified" for the same Integrity Status
   (`getProvenanceColor.ts:24`, `VerifyBar.tsx:29`), so the display name is one decision for the
   whole app, not a change for this screen alone.

### Counts

Worklist entries, by the verdict each takes. A row that joins several entries counts each of them.
"Already judged" is the first tranche's rows and their shipped results; "not shown" is class
strings and grid templates.

| | Data | Found browsers | Launch dialog | Panel and the rest | Investigate | Total |
| --- | --- | --- | --- | --- | --- | --- |
| Strings in the worklist | 73 | 13 | 25 | 61 | 19 | 191 |
| Not shown | 10 | 0 | 1 | 11 | 0 | 22 |
| Already judged | 0 | 0 | 3 | 23 | 0 | 26 |
| Keep | 42 | 3 | 19 | 22 | 13 | 99 |
| Cut | 2 | 5 | 0 | 2 | 1 | 10 |
| Shorten | 14 | 0 | 0 | 3 | 5 | 22 |
| Tooltip | 1 | 0 | 0 | 0 | 0 | 1 |
| Docs | 1 | 5 | 0 | 0 | 0 | 6 |
| Fix | 3 | 0 | 2 | 0 | 0 | 5 |

Words of the 143 shown strings judged here. "In a tip" is a title, a free-standing "i" or an
accessible name, counted apart as the plan does.

| | Data | Found browsers | Launch dialog | Panel and the rest | Investigate | Total |
| --- | --- | --- | --- | --- | --- | --- |
| In view today | 524 | 37 | 119 | 148 | 122 | 950 |
| In a tip today | 100 | 103 | 0 | 17 | 21 | 241 |
| In view after | 417 | 23 | 121 | 129 | 104 | 794 |
| In a tip after | 82 | 0 | 0 | 10 | 6 | 98 |

1,191 words today, 892 after: 794 at rest and 98 in tips. The plan's "Next tranche" counts hold
roughly for Data (73 strings, 688 words here against 693) and Investigate (19 and 143 against 17
and 142). For "Launch dialog and panel, the rest" the worklist holds 99 entries and 775 words: 26
entries already judged, 12 not shown, and 61 entries (424 words) judged here.

## Area D: The extension and the app notices

Area: the Chrome extension (`extension/src/`: popup, options page, page toast and capture card,
background notices, page status, selection bar, content script), the app's notices
(`src/renderer/lib/notify.ts`) and the API failure strings (`src/renderer/lib/api/`). Code
references are to the working tree read on 2026-12-01. The verdicts are proposals.

How these strings reach the Operator, which decides "shown" below:

- **App notices.** Every label in `CODE_LABELS` shows in the Log tab under Settings →
  Diagnostics (`LogTab.tsx:106`). A main-process entry at `error` or `warn` also raises a toast
  (`mainLogBridge.ts:57-86`), except the seven codes in `LOG_ONLY` (`mainLogBridge.ts:35-43`).
  An `info` entry shows in the Log tab only. A toast from main carries no context, so "this
  capture" in a label points at nothing on screen.
- **API strings.** Each `meta.action` becomes the toast "Couldn't ‹action›."
  (`queryClient.ts:10-17`). The reason the main process gave never reaches that toast.
- **Extension.** Popup lines, options page notes, the page toast and capture card, the
  selection bar's inline result and its `title` tips on disabled buttons, and the native right-click
  menu.

Counting notes. The capture card's template (`toast.ts:245`) is 241 words in the worklist, almost
all CSS. Only "View in Birdbrain" and "Recapture" are in view, so the counts take it as 4 words.
The options page's screenshot note is one constant spread over four worklist rows
(`OptionsApp.tsx:111-114`, 53 words). The worklist misses one notice: `staging.discard_failed`,
"Couldn't delete a pooled file; it stays in the pool" (`notify.ts:249`, 10 words), which the
filter dropped. It is not judged here and is not in the counts.

### 1. Extension popup

`PopupApp.tsx` and `pageStatus.ts`, both `blocking` (the popup routes a Capture to a Case and
says whether a capture would be refused). A pull request that changes these strings takes the
`evidence-affecting` label. The popup has three states: not connected, no Case, and a Case with
the page's status. Four of its lines describe passive capture, which ADR-0013 withdrew. In the
browser where the extension runs, nothing is captured or recorded without a click.

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "Nothing on this page is being captured. Open the desktop app and this reconnects on its own." (`PopupApp.tsx:433`) | 17 | Fix | "Open the desktop app, then retry." The first sentence implies a connected extension captures pages on its own. The second is false for the popup: it checks status once when opened (`PopupApp.tsx:308-310`) and polls only while a capture runs (`PopupApp.tsx:315-321`). The "Retry connection" button is in view. |
| "Nothing on this page is being logged until you pick a case." (`PopupApp.tsx:455`) | 12 | Fix | Cut. Picking a Case logs nothing either: passive capture is commented out (`background.ts:755-757`, `1392-1406`). The heading "No case selected" names the state, and the picker is in view (rule 7). |
| "No cases yet — create one in the Birdbrain app." (`PopupApp.tsx:459`) | 9 | Shorten | "No cases yet. Create one in the Birdbrain app." Em dash in place of a sentence break. |
| "One active case — picking here switches the Birdbrain app too." (`PopupApp.tsx:481`) | 10 | Fix | "Also sets the app's Active Case, except while a launched browser is open." One line for both menus. While a launched browser runs, the app refuses the switch without saying so (`session.ts:129-133`, pinned at `launchedBrowser/service.ts:496`). The route still answers with the Case that was picked (`captureServer.ts:278-286`), and the popup then shows that Case and sends its Captures there (`PopupApp.tsx:350-353`, `388-392`). |
| "Nothing you capture or select leaves Birdbrain. The extension reads your case list so …" (`PopupApp.tsx:491`) | 29 | Fix | "The extension sends what you capture or select only to the Birdbrain app on this computer." The first sentence is false. After each Capture, the app sends its Content Hash to the TSA, which is DigiCert by default with timestamping on (`settings.ts:49-50`, `captureLifecycle.ts:1712`). With the Egress set to Direct, it re-fetches the site's certificate chain from the site itself (`captureLifecycle.ts:1700-1705`, `535-546`). A Shared Case syncs its Captures to its Members. The extension half is true (`BASE_URL`, `api.ts:22`; `connect-src` in `extension/manifest.json`), so that half stays and says where the data goes. |
| "One active case — switching here switches the Birdbrain app too." (`PopupApp.tsx:540`) | 10 | Fix | The same line as row 481, for the same reason. |
| "Right-click the page to capture — full page or scrolling — or right-click selected text to …" (`PopupApp.tsx:568`) | 17 | Shorten | "For a scrolling screenshot, right-click the page." "Capture now" is in view for the full-page Capture. The selection bar appears on any selection, so the Selector half restates it. |
| "Not captured — Birdbrain did not answer. Try again." (`PopupApp.tsx:394`) | 8 | Fix | "Not captured: the extension did not answer. Try again." A null reply comes from the extension's own background worker, not the app (`PopupApp.tsx:20-31`). |
| "Not captured — still loading your ignore rules. Try again in a moment." (`PopupApp.tsx:396`) | 12 | Shorten | "Not captured: your ignore rules are still loading. Try again." |
| "Not captured — ignored by your rule: ‹…›" (`PopupApp.tsx:400`) | 6 | Shorten | "Not captured: ignored by your rule ‹pattern›". The one wording for this refusal (see section 9). |
| "Not captured — this page can't be captured." (`PopupApp.tsx:401`) | 7 | Shorten | "This page can't be captured." Says "captured" twice. |
| "Not captured — a capture of this page is already running." (`PopupApp.tsx:404`) | 10 | Shorten | "Not captured: a capture of this page is already running." |
| "Not captured — this tab has no page to capture." (`PopupApp.tsx:406`) | 9 | Shorten | "Not captured: this tab has no page." |
| "Open a page in this tab first." (`pageStatus.ts:36`) | 7 | Cut | Under "No page to capture", which says it. |
| "Waiting for your ignore rules from Birdbrain." (`pageStatus.ts:45`) | 7 | Shorten | "Loading your ignore rules." Under "Checking this page…". |
| "Browser, extension and local pages are always ignored." (`pageStatus.ts:55`) | 8 | Fix | "Browser pages, extension pages and local files are never captured." The built-in list is `chrome:`, `chrome-extension:`, `about:`, `devtools:`, `data:`, `file:` and Birdbrain's own port (`background.ts:199-207`). A page on `http://localhost:3000` is captured, so "local pages" is wrong. |
| "Serializing page and assets" (`pageStatus.ts:59`) | 4 | Cut | Jargon under "Capturing…", which says it. |
| "Could not check earlier captures. Reopen the popup to retry." (`pageStatus.ts:79`) | 10 | Shorten | "Reopen the popup to retry." Under "Capture status unavailable", which says the first sentence. |
| "Right-click to capture this page." (`pageStatus.ts:81`) | 5 | Cut | Under "Not captured yet", while "Capture now" is in view (rule 7) and the hint below teaches the right-click (rule 3). |
| "Selectors don't run on ignored pages." (`pageStatus.ts:94`) | 6 | Keep | A consequence of the ignore rule: the match line is blank because of the rule, not because nothing matched. |

### 2. Extension options page

`OptionsApp.tsx`, not on the include list (`options.html` and `options.css` are excluded). The
page reads three things from the app (connection, access token, screenshot setting) and writes
nothing. Three of its statements are false.

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "Birdbrain is not running. Open the desktop app and this page reconnects on its own." (`OptionsApp.tsx:81`) | 15 | Shorten | "Open the desktop app. This page checks again every 30 seconds." True here (`REFRESH_MS`, `OptionsApp.tsx:11`, `147`). The "Not connected" pill already says the first sentence. |
| "The desktop app must be running. Status refreshes every 30 seconds." (`OptionsApp.tsx:83`) | 10 | Shorten | "Status refreshes every 30 seconds." Shown beside "Connected", so the first sentence restates it. |
| "Open the desktop app; the token is read back the next time this page reaches it." (`OptionsApp.tsx:95`) | 16 | Cut | Repeats the connection note above it. The value reads "Unavailable while the app is closed". |
| "The app issues one automatically on first contact. Capture a page to trigger it." (`OptionsApp.tsx:98`) | 14 | Fix | "Read from the app when this page connects." No Capture is needed. The app returns the token with every status reply to an extension origin (`captureServer.ts:236-239`), and this page asks for status first (`OptionsApp.tsx:135-139`; `api.ts:124-133`). So the state "connected, no token" does not occur in practice. |
| "Issued by the app automatically on first contact and stored in this browser." (`OptionsApp.tsx:100`) | 13 | Fix | "Read from the app and stored in this browser." The app makes the token when it first starts (`serverToken.ts:22-43`), not on first contact. "Stored in this browser" is true (`chrome.storage.local`, `api.ts:88-97`) and says where the token is. |
| "Follows the capture setting in the app. MHTML and page text are always captured; very tall" (`OptionsApp.tsx:111`) | 16 | Fix | "Set in the app under Settings → Capture. MHTML and page text are captured either way." This row and the next three are one 53-word note. The rest of the note goes to `features.mdx`, corrected. |
| "pages fall back to a viewport shot. Full-page and scrolling captures scroll the page while" (`OptionsApp.tsx:112`) | 15 | Fix | Docs, corrected. A very tall page does not fall back to a viewport shot. The stitch stops at a 100 MB bitmap budget and keeps the slices taken so far (`content.ts:349-352`, `MAX_SCREENSHOT_BITMAP_BYTES` in `constants.ts:38`), and nothing reports the cut (see Fix 3). The viewport fallback happens only when the full-page path fails (`background.ts:146-168`). |
| "frames are taken — Birdbrain hides its own toast, highlights and overlays during the shot" (`OptionsApp.tsx:113`) | 14 | Docs | How it works. The docs page should give the other half: when the toast, highlights or selection bar cannot be removed, the Capture is aborted (`background.ts:73-80`, `965-966`). It should also say that after the first slice the stitch sets the page's own sticky and fixed elements to `position: relative` (`content.ts:355-359`), so the screenshot does not show them as the page did. |
| "so they never appear in the evidence image." (`OptionsApp.tsx:114`) | 8 | Docs | An assurance ("never") that holds only because the Capture aborts. It goes to the docs with that condition. |
| "Open the desktop app to see the setting that is actually in force." (`OptionsApp.tsx:118`) | 13 | Cut | The pill reads "Unknown" and the connection note already says to open the app (rule 3). |
| "Cases, selectors, the ignore list and the dedupe window are managed in the Birdbrain app &mdash; …" (`OptionsApp.tsx:210`) | 26 | Fix | "Cases, Selectors and the ignore list are managed in the Birdbrain app." The app has no dedupe window control: it is hidden, and the manual window is a fixed 5 seconds (`CapturePreferences.tsx:76-80`, `MANUAL_DEDUPE_WINDOW_MS` in `constants.ts:43`). "The extension only ever holds the case you're working in" is false: it holds every Case's id and name (`background.ts:453`, `PopupApp.tsx:298`), plus the Active Case's Selectors and ignore rules. |

### 3. Page toast and capture card

`toast.ts` is `blocking` (its markup can land in captured bytes). The card's outcome lines come
from `background.ts`, also `blocking`. The card shows "Captured to ‹Case›", the page title, a
facts line, a warning line, the Tags, and two buttons.

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| Card template: "View in Birdbrain" · "Recapture" (`toast.ts:245`, buttons at `toast.ts:279`) | 4 in view | Fix | "Capture again". The button runs another extension Capture of the same page (`background.ts:1540-1551` calls `manualCaptureTab`). In `CONTEXT.md`, Recapture is a background Capture stored as a linked sibling that supersedes the original. This button makes neither. `features.mdx:19-20` says "recapture" too. |
| "Birdbrain did not answer. Try again." (`toast.ts:322`) | 6 | Fix | "The extension did not answer. Try again." The card asks the extension's background worker, not the app (`toast.ts:316-322`). The same wording as the popup's line. |
| "visible part of the page only" (`background.ts:128`) | 6 | Shorten | "visible area only". It sits in the warning line under a facts line that already says "Visible-area screenshot only" (`toast.ts:35`). One name for the same screenshot. |
| "Captured (screenshot too large)" (`background.ts:913`) | 4 | Shorten | "Screenshot too large to store." The heading already says "Captured", and the facts line says "No screenshot stored". |

### 4. Background notices and the right-click menu

`background.ts`, `blocking`. These are the one-line page toasts after a right-click capture or a
Selector created from a selection. The toast shape proposed here is "Not captured: ‹reason›."
for a capture refused or abandoned. The colon replaces the em dash, and the "-" and "—" variants
become one.

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "Not captured — a capture of this page is already running" (`background.ts:230`) | 10 | Shorten | "Not captured: a capture of this page is already running" |
| "Can't reach Birdbrain — is it running?" (`background.ts:625`) | 6 | Shorten | "Can't reach the Birdbrain app. Is it running?" One wording for all three (see section 9). |
| "Capture stopped — nothing saved" (`background.ts:953`) | 4 | Shorten | "Capture stopped. Nothing saved." |
| "Page navigated during capture — nothing saved" (`background.ts:959`) | 6 | Shorten | "Not captured: the page navigated during capture." |
| "Capture aborted: Birdbrain UI could not be removed from the page" (`background.ts:966`) | 11 | Shorten | "Not captured: Birdbrain could not clear its own controls from the page." |
| "Server error - check Birdbrain app" (`background.ts:972`) | 5 | Shorten | "Not captured: the app could not store the page." A 500 from the upload route is the Capture Lifecycle's `failed` refusal (`captureServer.ts:134-135`). |
| "Can't reach Birdbrain - is it running?" (`background.ts:974`) | 6 | Shorten | "Can't reach the Birdbrain app. Is it running?" |
| "Can't reach Birdbrain — is it running?" (`background.ts:1024`) | 6 | Shorten | Same. |
| "Capture Full Page (Scrolling)" (`background.ts:578`) | 4 | Keep | The right-click item the popup's hint names. Only its casing is old, which this pass leaves alone. |

### 5. Selection bar

`selectionBar.ts`, `blocking` (its DOM can land in captured bytes). The bar's results come from
`background.ts` (`blocking`). Disabled buttons carry a `title` tip. The proposed shape for a Tag
or Quote that did nothing is "Nothing attached: ‹reason›."

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "Aborted: Birdbrain UI could not be removed from the page" (`background.ts:997`) | 10 | Shorten | "Nothing attached: Birdbrain could not clear its own controls from the page." |
| "the page was captured, but nothing was attached to it" (`background.ts:1016`) | 10 | Shorten | "The page was captured." Joined to the route's own detail ("Failed to apply tag") with ". " instead of " — " (`background.ts:1020`). The detail already says nothing was attached. This line and the next two stay in view: they warn the Operator that the Case changed, so a retry is not needed. |
| "the case already held this page's capture; nothing was attached to it" (`background.ts:1018`) | 12 | Shorten | "The Case already held a Capture of this page." |
| "a capture of this page exists in the case, but nothing was attached to it" (`background.ts:1019`) | 15 | Shorten | "The Case holds a Capture of this page." |
| "A capture of this page was already running; nothing was attached" (`background.ts:1124`) | 11 | Shorten | "Nothing attached: a capture of this page is already running." |
| "URL excluded by pattern: ‹…›" (`background.ts:1198`) | 4 | Shorten | "Nothing attached: ignored by your rule ‹pattern›". The popup's wording for the same refusal. |
| "This URL cannot be captured" (`background.ts:1199`) | 5 | Shorten | "Nothing attached: this page can't be captured." |
| "The page navigated while it was being captured; nothing was attached" (`background.ts:1252`) | 11 | Shorten | "Nothing attached: the page navigated during capture." |
| "Could not read the selected passage; select it again" (`background.ts:1108`) | 9 | Keep | A refusal with the one action that fixes it. |

The two joins in `attachDetail` (`background.ts:1046`, `1048`) also put an em dash between a
result and its screenshot note ("Tagged "x" — screenshot too large"). Use ". " there too.

### 6. Content script and capture suppression

`content.ts` and `captureSuppression.ts`, both `blocking`. All five of their strings are thrown
errors that never reach the Operator. The content script's errors become a console warning and a
fallback (`background.ts:146-168`). The suppression error is replaced with the fixed messages
in sections 4 and 5 (`background.ts:965-966`, `996-997`). `background.ts:1448` and `1452` answer
the content script, which only logs them. All seven count as not shown.

### 7. App notices

`src/renderer/lib/notify.ts` is not on the include list. It holds 125 labels, one line each
(`notify.ts:118-289`). The worklist holds 117 of them: seven are under four words, and the filter
missed `notify.ts:249`.
Most are outcomes and stay as they are. The table lists the labels that are wrong, overstate,
name a term two ways, or use an em dash in place of a sentence break.

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "Couldn't verify the site's certificate" (`notify.ts:170`) | 5 | Fix | "Couldn't re-fetch the site's certificate chain". The code re-fetches the chain from the site after the Capture is stored, as corroboration only (`captureLifecycle.ts:535-551`, ADR-0002). It verifies nothing about the Capture, and `CONTEXT.md` rules out an unqualified "verify". An error-level toast. |
| "Couldn't read saved settings — restored defaults and turned trusted timestamping off" (`notify.ts:229`) | 11 | Fix | "Couldn't read saved settings. Using defaults with timestamping off; nothing but Shared Case sync is sent until an Egress is chosen." The same fallback also sets the Egress to unavailable (`settings.ts:227`, `250`). Then Birdbrain sends nothing on any routed path (`egress.ts:15-29`); Shared Case sync does not read the Egress (`egress.ts:9-10`), as the Network row in area A says. The label leaves out that consequence. |
| "Couldn't match the new selector against existing captures" (`notify.ts:203`) | 8 | Fix | "Couldn't match a Selector against existing Captures". The same code fires for an edited pattern and for a rescan (`selectorLifecycle.ts:142`, `168`), and neither involves a new Selector. |
| "Saved settings were invalid — restored defaults" (`notify.ts:207`) | 6 | Fix | "Saved settings were invalid. Using defaults, except the Egress and timestamping choice." That path keeps a declined timestamping switch and a readable Egress (`settings.ts:232-238`), and it does not rewrite the file. |
| "Couldn't check other members' records in a shared case, so its trusted timestamps come from …" (`notify.ts:213`) | 18 | Fix | "Couldn't read other members' records in a Shared Case. Trusted time shows only timestamps this computer recorded." "Trusted timestamps come from this computer alone" reads as if this computer issued them. A TSA issues them. The fallback reads this installation's own chain (`trustedTime.ts:85-86`, `108-110`). |
| "Couldn't read this computer's route to check for a VPN" (`notify.ts:126`) | 10 | Fix | "Couldn't read this computer's routing table to check for a VPN". `CONTEXT.md` says never to call the path traffic takes a route. The check reads the routing table (`vpnDetection.ts:376-384`). Shown in the Log tab only. |
| "Couldn't open the storage folder — using the default location" (`notify.ts:124`) | 9 | Shorten | "Couldn't open the storage folder. Using the default location." |
| "The extension folder couldn't be fully refreshed for this version — quit Chrome, relaunch …" (`notify.ts:152`) | 24 | Shorten | "The extension folder couldn't be fully refreshed. Quit Chrome, relaunch Birdbrain, then load the folder "Open extension folder" shows." Keeps "fully", which the comment at `notify.ts:143-150` makes load-bearing, and the quit-then-relaunch advice. |
| "Couldn't check this capture against selectors" (`notify.ts:171`) | 6 | Shorten | "Couldn't check a Capture against Selectors". It fires at ingest (`captureLifecycle.ts:1218`), and its toast arrives with no Capture in view. |
| "The capture was stored without its record of the page's network exchanges" (`notify.ts:184`) | 12 | Shorten | "A background Capture was stored without its Transaction Record". The launched-browser label names the same absence with the defined term (`notify.ts:287`). |
| "The capture was stored without its PDF" (`notify.ts:186`) | 7 | Shorten | "A background Capture was stored without its PDF". Matches the line above. |
| "Couldn't get a trusted timestamp for this capture" (`notify.ts:209`) | 8 | Shorten | "Couldn't get a trusted timestamp for a Capture". The timestamp worker runs in the background (`timestampWorker.ts:128-133`, `exhibitBackfill.ts:513-515`). |
| "Restore refused — the database was not changed" (`notify.ts:220`) | 7 | Shorten | "Restore refused. The database was not changed." |
| "Couldn't re-open the database — restart Birdbrain" (`notify.ts:224`) | 6 | Shorten | "Couldn't reopen the database. Restart Birdbrain." |
| "This installation's signing key is not protected at rest — see Settings → Diagnostics" (`notify.ts:226`) | 12 | Shorten | "This installation's signing key is not protected at rest. See Settings → Diagnostics." A consequence that stays in view; only the em dash goes. Diagnostics shows it as "Unprotected" (`DiagnosticsPanel.tsx:84-85`). |
| "Birdbrain quit — the signing key warning was not acknowledged" (`notify.ts:227`) | 9 | Shorten | "Birdbrain quit: the signing key warning was not acknowledged." |
| "Couldn't read saved settings — the change applies until Birdbrain quits but was not saved" (`notify.ts:231`) | 14 | Shorten | "Couldn't read saved settings. The change applies until Birdbrain quits but was not saved." |
| "Saved ignored URL patterns include invalid ones — see Settings → Capture" (`notify.ts:236`) | 10 | Shorten | "Some saved ignored URL patterns are invalid. See Settings → Capture." |
| "Held back a case's exhibit migration until an operator name is set in Settings" (`notify.ts:245`) | 14 | Shorten | "Exhibit migration waits for an Operator name. Set one in Settings → Operator." Part of the operator name family (section 9). |
| "Ended the Capture Session and closed the launched browser because the Egress changed" (`notify.ts:277`) | 13 | Shorten | "Ended the Capture Session: the Egress changed". The same shape as its two siblings (`notify.ts:272`, `275`). Log tab only. |
| "A Capture in the launched browser stored without its Transaction Record or PDF" (`notify.ts:287`) | 13 | Shorten | "A Capture in the launched browser was stored without its Transaction Record or PDF". Adds the missing "was". |
| "Ended the Capture Session: a response in the launched browser did not come through the …" (`notify.ts:272`) | 15 | Keep | ADR-0032: an Egress bypass ends the session and the Operator is told why. It matches the panel's notice (`launchedBrowser/service.ts:433-437`). |
| "Couldn't restore the database snapshot, and the database file is no longer readable" (`notify.ts:219`) | 13 | Keep | A consequence the Operator has to act on. |
| "The duplicate failed, and its copied files couldn't be removed" (`notify.ts:176`) | 10 | Keep | Says what is left on disk after a failure. |

The "background capture" labels (`notify.ts:190-200`) name job events: a job that failed,
was cancelled, or is waiting for memory has no Capture. `CONTEXT.md` calls that unit a Background
Job. The app says "background capture" for it everywhere (`statusGroupModel.ts:146`, `152`,
`CaptureHealth.tsx:182`), and "background capture" is on no `_Avoid_` list. So these labels are
Keep here, and the term belongs to one pass of its own across the app.

### 8. API failure strings

`src/renderer/lib/api/` is on the exclusion list. Each string finishes the toast "Couldn't
‹action›." and reads correctly there. The ten in `investigation.ts` are not shown: Investigate
has a route but no sidebar or palette entry (`__root.tsx:315-321`). The error "Not a
demonstration case" (`cases.ts:123`) is replaced by "Couldn't delete demo case." and is not shown.

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "Set an operator name in Settings before committing a pooled file" (`staging.ts:7`) | 11 | Shorten | "No Operator name. Set one in Settings → Operator." The one wording proposed in section 9. |

### 9. One event, several wordings

**The missing Operator name: one wording, not ten.** The main process words it four ways, plus a
fifth with no tail:

- "Operator name required. Configure your name in Birdbrain settings before capturing."
  (`captureServer.ts:73-74`). The extension shows it after "Capture rejected: " and the
  selection bar shows it verbatim.
- "… before exporting." (`export.ts:513-515` and `caseArchive.ts:350-352`).
- "… before importing." (`caseArchive.ts:1063-1065`).
- "… before launching a browser." (`launchedBrowser/service.ts:457-460`).
- "Operator name required. Configure your name in Birdbrain settings."
  (`launchedBrowser/captures.ts:113`).

The renderer adds four more in another shape: "Set an operator name in Settings before
duplicating a capture" (`useDuplicateCapture.ts:18`), "… before deleting a capture"
(`captures.tsx:131-132`, `140`), "… before committing a pooled file" (`staging.ts:7`) and "Set an
Operator name in Settings first; invites carry it." (`memberModel.ts:319`). The backfill notice
(`notify.ts:245`) is one more.

They should be one: **"No Operator name. Set one in Settings → Operator."** The reasons:

- The tails differ only by the verb of the action the Operator just took, which is on screen.
- "Birdbrain settings" names no tab, while the field is on Settings → Operator (`SECTION_TABS`
  and `SECTION_TARGETS`, `SettingsView.tsx:57-66`).
- Read in the extension, "Settings → Operator" can only mean the app's, because the extension's
  options page has no Operator tab.

One sentence also lets a test find every refusal by one string. The invite's clause ("invites
carry it") is a fact about the invite, so it can stay after the shared sentence. These main-process
strings are outside this worklist, and `captureServer.ts`, `export.ts`, `caseArchive.ts` and
`launchedBrowser/**` are `blocking`. The slice that unifies them is `evidence-affecting` in its
labels only, because no evidence path changes.

**The other events said more than one way.**

| Event | Wordings today | One wording |
| --- | --- | --- |
| A URL matches an ignore rule | "Not captured — ignored by your rule: ‹p›" (`PopupApp.tsx:400`), "Ignored by your rule: ‹p›" (`pageStatus.ts:54`), "URL excluded by pattern: ‹p›" (`background.ts:1198`), "URL is blacklisted" (`background.ts:970`), the server's "URL blocked by ignored pattern" (`captureServer.ts:131`) | "Ignored by your rule ‹pattern›", after "Not captured:" or "Nothing attached:". The server's 403 already carries the pattern (`captureServer.ts:131`). |
| The built-in list refuses a page | "This page can't be captured" (`pageStatus.ts:51`), "Not captured — this page can't be captured." (`PopupApp.tsx:401`), "This URL cannot be captured" (`background.ts:1199`), "This page cannot be captured now." (`background.ts:1543`) | "This page can't be captured." |
| The app does not answer | "Birdbrain isn't running" (`PopupApp.tsx:429`), "Birdbrain is not running." (`OptionsApp.tsx:81`), "Birdbrain is not running" (`selectionBar.ts:358`), "Can't reach Birdbrain — is it running?" (`background.ts:625`, `1024`), "Can't reach Birdbrain - is it running?" (`background.ts:974`) | Headings keep "Birdbrain isn't running". The notices say "Can't reach the Birdbrain app. Is it running?" |
| The extension's own background worker does not answer | "Birdbrain did not answer. Try again." (`toast.ts:322`), "Not captured — Birdbrain did not answer." (`PopupApp.tsx:394`), "No response from the extension" (`selectionBar.ts:381`) | "The extension did not answer. Try again." |
| A capture is already running on the tab | `background.ts:230`, `PopupApp.tsx:404`, `background.ts:1124` | "Not captured: a capture of this page is already running." The bar's version starts "Nothing attached:". |
| The page navigated mid-capture | `background.ts:959`, `background.ts:1252` | "the page navigated during capture", after the prefix. |
| The extension's own on-page controls could not be cleared | `background.ts:966`, `background.ts:997` | "Birdbrain could not clear its own controls from the page", after the prefix. |
| The screenshot fell back to the viewport | "visible part of the page only" (`background.ts:128`), "Visible-area screenshot only" (`toast.ts:35`) | "visible area only" |
| A Capture is stored without its Transaction Record | "record of the page's network exchanges" (`notify.ts:184`), "Transaction Record" (`notify.ts:287`) | "Transaction Record" |
| The server dropped an oversized screenshot | "Captured (screenshot too large)" in the extension (`background.ts:913`), "Screenshot was skipped" in the app (`notify.ts:128`) | "Screenshot too large to store." |

### 10. Labels of three words or fewer, flagged

These are outside the worklist and the counts. Each one uses a wrong term or says something false.

| Today | Verdict | Becomes, or why |
| --- | --- | --- |
| "Stop capture" (`PopupApp.tsx:584`) | Fix | "Stop capture and session". The button also ends the Capture Session (`PopupApp.tsx:362-374` calls `stopSession()` every time). Stopping a session closes any launched browser (`session.ts:98-105`, `index.ts:760`, `launchedBrowser/service.ts:276-284`), whose profile is then deleted. The same is true of "Stop session". Neither asks first, while the app's own stop dialog states this consequence. The better fix is in code: stop only the capture. |
| "Stop session" shown when no session runs (`PopupApp.tsx:578-585`) | Fix | Show it only while `sessionActive`. With a Case and no session, the popup still offers to stop one. |
| "Recording" (`PopupApp.tsx:136`) | Fix | "Session running". The extension's browser records nothing during a Capture Session: passive capture is withdrawn, and only a launched browser keeps a Transaction Record. `CONTEXT.md` lists "recording mode" under Capture Session's `_Avoid_`. |
| "Logging to" (`PopupApp.tsx:520`) | Fix | "Active Case". The defined term. Nothing is logged. |
| "Recapture" (`toast.ts:279`) | Fix | "Capture again". See section 3. |
| "URL is blacklisted" (`background.ts:970`) | Fix | "Not captured: ignored by your rule". The writing guide asks for allowlist and denylist, and the app calls this the ignore list. |
| "Capture failed" after a 409 (`background.ts:964-973`) | Fix | "Not captured: this page was captured seconds ago." A second manual capture of the same URL within 5 seconds is refused as a duplicate (`captureLifecycle.ts:1736-1746`, `captureServer.ts:132-133`). The extension has no 409 branch, so it reports a failure. The card's "Capture again" makes this easy to reach. |
| "Full page" and "Full page (scrolling)" on the card (`toast.ts:294`) | Fix | Overstates on a very tall page: the stitch stops at the 100 MB budget and keeps a partial image (`content.ts:349-352`), and no code reports it. Correct wording needs the content script to report the cut. Until then the card claims a full page it may not hold. |

### Fix list

Most serious first. Each item gives its evidence.

1. **"Stop capture" also ends the Capture Session, and with it any launched browser.**
   `PopupApp.tsx:362-374` calls `stopSession()` after stopping the capture, whatever the button
   says. A stopped session closes the launched browser and deletes its profile
   (`session.ts:98-105`, `index.ts:760`, `launchedBrowser/service.ts:276-284`). The popup asks
   nothing and says nothing of it. "Stop session" also shows when no session runs. This is a
   user-visible defect in a `blocking` file. Filed as #2335.
2. **The popup's "Nothing you capture or select leaves Birdbrain" is false.** After each Capture,
   the app sends the Content Hash to the TSA (DigiCert by default, on by default:
   `settings.ts:49-50`, `captureLifecycle.ts:1712`). It re-fetches the site's certificate chain
   from the site when the Egress is Direct (`captureLifecycle.ts:535-546`, `1700-1705`). A Shared
   Case syncs its Captures to its Members. Keep only the extension's half, with its destination:
   "The extension sends what you capture or select only to the Birdbrain app on this computer."
3. **A very tall page's screenshot is cut short, and two strings say otherwise.** The options
   note says such pages "fall back to a viewport shot" (`OptionsApp.tsx:111-112`). The card
   labels the image "Full page" (`toast.ts:294`). The stitch actually stops at a 100 MB raw
   bitmap budget (`content.ts:349-352`, `constants.ts:38`), about three screens on a 2x display,
   and reports nothing. The note can be corrected now. The card needs `content.ts` to report the
   cut, which makes this evidence-affecting. Filed as #2336.
4. **"Picking here switches the Birdbrain app too" is false while a launched browser is open.**
   The session refuses the switch without saying so (`session.ts:129-133`; pinned at
   `launchedBrowser/service.ts:496`). The route still answers with the picked Case
   (`captureServer.ts:278-286`). The popup then shows that Case and sends its "Capture now"
   Captures there (`PopupApp.tsx:350-353`, `388-392`; admission takes the sent `caseId` at
   `captureLifecycle.ts:1467-1471`), while the app's Active Case stays where it was. The
   corrected line is in section 1. The route should also report the refusal.
5. **"Couldn't verify the site's certificate" misstates a corroboration step.** The failure is in
   the post-capture re-fetch of the certificate chain (`captureLifecycle.ts:535-551`, ADR-0002),
   which verifies nothing. "Verify" also stands unqualified, which `CONTEXT.md` rules out.
   Becomes "Couldn't re-fetch the site's certificate chain".
6. **The popup still describes passive capture.** Four strings do:
   - The "Recording" dot (`PopupApp.tsx:136`).
   - "Logging to" (`PopupApp.tsx:520`).
   - "Nothing on this page is being logged until you pick a case." (`PopupApp.tsx:455`).
   - "Nothing on this page is being captured." (`PopupApp.tsx:433`).

   ADR-0013 withdrew passive capture, and the extension captures nothing without a click
   (`background.ts:755-757`, `1392-1406`). A running session only matches Selectors on page load
   (`background.ts:1402-1404`).
7. **The card's "Recapture" is not a Recapture.** It runs another extension Capture
   (`background.ts:1540-1551`). `CONTEXT.md` defines Recapture as a background Capture that
   supersedes the original. Becomes "Capture again". `features.mdx:19-20` follows.
8. **The settings fail-closed notice leaves out what stops.** When the settings file
   cannot be read, the Egress becomes unavailable as well as timestamping off (`settings.ts:227`,
   `250`; `egress.ts:15-29`), so nothing but Shared Case sync is sent. The notice (`notify.ts:229`)
   names only timestamping.
9. **The options page's token notes are false.** The token is not issued "on first contact". The
   app makes it when it first starts (`serverToken.ts:22-43`) and returns it with every status
   reply (`captureServer.ts:236-239`), so "Capture a page to trigger it" is wrong
   (`OptionsApp.tsx:98`, `100`).
10. **The options footnote names a setting the app does not show and overstates what the
    extension holds.** The app has no dedupe window control (`CapturePreferences.tsx:76-80`). The
    extension holds every Case's name, not only the one in use (`background.ts:453`)
    (`OptionsApp.tsx:210`).
11. **"Local pages are always ignored" is wrong for localhost.** Only `file:` and Birdbrain's own
    port are built in (`background.ts:199-207`) (`pageStatus.ts:55`).
12. **A duplicate inside the 5-second window reports "Capture failed".** The 409 has no branch
    (`background.ts:964-973`; `captureLifecycle.ts:1736-1746`).
13. **"URL is blacklisted"** (`background.ts:970`). This breaks the writing guide's inclusive
    terms rule and is a fifth name for the ignore-rule refusal.
14. **"Couldn't match the new selector"** also fires for edits and rescans
    (`selectorLifecycle.ts:142`, `168`).
15. **"Saved settings were invalid — restored defaults"** keeps the Egress and a declined
    timestamping switch (`settings.ts:232-238`).
16. **"Trusted timestamps come from this computer alone"** reads as self-issued timestamps.
    The fallback reads this installation's own chain (`trustedTime.ts:85-86`)
    (`notify.ts:213`).
17. **"Birdbrain did not answer"** in the popup and on the card (`PopupApp.tsx:394`,
    `toast.ts:322`). The silent party is the extension's background worker, not the app.
18. **"this computer's route"** (`notify.ts:126`). `CONTEXT.md` reserves "route" for the Capture
    Server's HTTP routes.
19. **"This reconnects on its own"** is false for the popup, which does not poll while offline
    (`PopupApp.tsx:308-321`) (`PopupApp.tsx:433`).

Items 1, 3 and 4 need code, not only copy. Each is user-visible, and 3 and 4 are
evidence-affecting, so each would justify its own issue. Per ADR-0028, at most two are filed per
pull request. This audit filed nothing; at the maintainer's instruction, items 1, 3 and 4 were
filed afterwards as #2335, #2336 and #2337.

### Counts

| | Strings |
| --- | --- |
| In the worklist | 229 |
| Not shown | 18 |
| Shown | 211 |
| Keep | 139 |
| Cut | 5 |
| Shorten | 45 |
| Tooltip | 0 |
| Docs | 2 |
| Fix | 20 |

Not shown: the ten Investigate actions and the demo-delete error in `src/renderer/lib/api/`, two
background replies to the content script, three content script errors, and two suppression
errors. The Fix rows include the two whose new wording is to cut (`PopupApp.tsx:455`) or to
move to the docs (`OptionsApp.tsx:112`).

| Shown strings | Words in view today | After |
| --- | --- | --- |
| Extension pages: popup, page status, options | 419 | 252 |
| Page toasts, card, selection bar (`background.ts`, `toast.ts`, `selectionBar.ts`) | 248 | 245 |
| App notices (`notify.ts`) | 949 | 947 |
| API failure strings | 74 | 71 |
| **Total** | **1,690** | **1,515** |

The card template counts as its 4 visible words, not the worklist's 241. Taken at 241, today's
total is 1,927. No strings move into tips. The 37 words of the screenshot note that leave the app
(`OptionsApp.tsx:112-114`) go to `features.mdx`, corrected as section 2 says. The eight short
labels in section 10 are not counted.

## Area E: Main process and shared code

Area: strings in `src/main/` (apart from sharing and the documents Birdbrain writes) and in
`src/shared/`, wherever they reach an Operator. Code references are to `97bf36c` (2026-12-01).
The worklist holds no string from `src/renderer/`; renderer files are cited below only as the
places main's strings land, and their own copy belongs to other auditors. Every verdict here is
a proposal.

### How main's strings reach the screen

Most of the area never shows. The routes, established before any string was judged:

- **A refused IPC call** (`IpcFailure`, `src/main/ipcWrap.ts:37-46`, `:119-122`) reaches the
  renderer as `{ ok: false, error }`. The preload rejects with a plain refusal object
  (`src/preload/index.ts:9-23`), and the renderer's bridge adapter turns it back into an Error
  (`src/shared/bridgeAdapter.ts:8-16`). The message shows only where a call site prints
  `error.message`. A mutation without its own handler toasts "Couldn't ‹action›."
  (`src/renderer/lib/queryClient.ts:10-17`, `:35-38`) and drops the message, so most refusals
  in `ipcHandlers.ts` are not shown.
- **Any other throw in a handler** is rethrown unless it carries a SQLite code (`ipcWrap.ts:123-129`).
  Three codes get a message of their own, and any other `SQLITE_` code is refused with SQLite's own
  message (`ipcWrap.ts:47-61`). Electron rejects the call
  with "Error invoking remote method '‹channel›': Error: ‹message›", and that whole line is what
  the call sites below print. The citation for that prefix is the stub of Electron in
  `tests/preload/refusalSeam.test.ts:36`, which models it; no test checks it against Electron
  itself. See Routes R1.
- **The Capture log** (status group, Capture log popover) prints an event's `error`,
  `skipReason`, `screenshotWarning` and `warning` (`CaptureHealth.tsx:98-103`). Background Job
  failures reach it as `err.message` (`recapture.ts:737-745`); extension and launched-browser
  ingest failures as `String(err)`, which starts "Error: " (`captureLifecycle.ts:1590`, `:1796`).
- **The launch dialog and the Capture Session panel** print main's message as the detail of a
  refusal card (`startDialogModel.ts:82-113`), as the detail under "Not captured"
  (`captureSessionPanelModel.ts:204`), and as the tip of a closed-browser notice
  (`captureSessionPanelModel.ts:66-82`).
- **The Chrome extension** prints the Capture Server's error text after "Capture rejected: "
  or "Selector rejected: " for a 400 only (`extension/src/background.ts:622`, `:969`) and its
  own text for 403, 404 and 500. The in-page selection bar prints every error text verbatim
  (`background.ts:995-1023`). The capture card's two routes show none of their own text: the
  extension ignores a failed card fetch (`background.ts:942-946`) and replaces a failed tag change
  with its own text (`:1565`).
- **Native boxes**: the startup and crash boxes in `src/main/index.ts` and the signing key box in
  `signingKey.ts`. A startup throw other than the three named ones shows only the generic box,
  so its message is not shown.
- **Background Job rows** (`error`, `failureKind`) are read by no screen: nothing in the
  renderer calls `recapture:listJobs` or listens to `event:recaptureJob`.

"Not shown" below counts a string that is logged only, replaced by other text before it reaches
the screen, reachable only through a request the app never sends or a code defect, SQL or a page
script, a build-time check, or the fake investigation engine and its fixture, which a packaged
build does not register (`ipcHandlers.ts:1368-1370`).

### Startup and crash boxes

`src/main/index.ts`, `blocking`. Native boxes with one OK button, shown when Birdbrain cannot
start or the main window's renderer crashes. A pull request that changes them is
`evidence-affecting`.

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "The database upgrade was NOT started, so none of your cases, captures or notes …" (`index.ts:996-1000`) | 59 | Shorten | "The database upgrade did not start, so nothing was changed. Birdbrain could not copy the database first: the disk may be full or the data folder read-only. Free space or make the folder writable, then start Birdbrain again. Log: ‹logs folder›." Today's advice, "Free some space", does not help a read-only folder. ‹logs folder› is the path `sessionLogDir()` already computes (`index.ts:157-159`). |
| "Another program is already using port ‹…›, so the Chrome extension would have no way …" (`index.ts:1014-1016`) | 38 | Shorten | "Another program is using port ‹n›, which the Chrome extension sends Captures to. It may be another Birdbrain with its own data folder. Close it, then start Birdbrain again." |
| "Birdbrain could not listen on port ‹…› (‹…›), so the Chrome extension would have no way …" (`index.ts:1018-1020`) | 35 | Shorten | "Birdbrain could not listen on port ‹n› (‹code›), which the Chrome extension sends Captures to. A security tool or a system setting may be blocking it." "the usual cause" is not something the code knows: it holds only the error code. |
| "A diagnostic log has been saved in the logs folder of your Birdbrain data directory." (`index.ts:1024`) | 15 | Shorten | "A diagnostic log is in ‹logs folder›." The box is the only place a failed start can say where the log is. |
| "A diagnostic log has been saved. You can attach it to a bug report — see the logs folder …" (`index.ts:1029`) | 23 | Shorten | "A diagnostic log is in ‹logs folder›; attach it to a bug report." A start that fails never reaches Settings or the crash prompt, so the folder has to be named. |
| "The app must close. A diagnostic log has been saved — you can attach it to a bug report …" (`index.ts:171`) | 23 | Keep | True as written: Report a problem is in Settings → Diagnostics (`DiagnosticsPanel.tsx:343-347`). |
| "The window crashed. Reloading recovers it — your captures are unaffected." (`index.ts:224`) | 10 | Keep | The assurance holds: Captures are written by the main process, which a window crash leaves running. |

### Signing key box

`src/main/services/signingKey.ts`, `blocking`. A native warning on first run when no OS
credential store is found, with "Continue unprotected" and "Quit Birdbrain". It is the only
statement of this consequence before the key is written.

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "Birdbrain could not find an OS credential store (Keychain, DPAPI, or a Linux Secret …" (`signingKey.ts:99-102`) | 57 | Shorten | "Birdbrain found no OS credential store (Keychain, DPAPI, or a Linux Secret Service such as gnome-keyring). The private key that signs every Manifest Entry will be saved unencrypted in ‹userData›/signing-key.pem. Anyone who can read that file can sign entries as this installation." The key signs every entry, not only capture entries (`manifest.ts:1044`), and the path says where the key goes (`signingKey.ts:7`, `:168`). |
| "This is expected on headless or keyring-less Linux installs (e.g. over SSH). If that is not …" (`signingKey.ts:103-104`) | 27 | Fix | "To protect the key, choose Quit Birdbrain, install and unlock a credential store, and start Birdbrain again. If you continue, this key stays unencrypted." See Fix list, item 2. |
| "Continue only if you accept the signing key will not be protected at rest on this …" (`signingKey.ts:105`) | 16 | Cut | The button reads "Continue unprotected". |
| "installation. This state is shown afterward in Settings → Diagnostics." (`signingKey.ts:106`) | 9 | Shorten | "Settings → Diagnostics shows this later." |
| "Signing key cannot be protected at rest" / "This installation's signing key will not be encrypted at rest." (`signingKey.ts:96-97`) | 17 | Keep | The warning the #289 ruling requires. macOS shows no title on a message box, so the message line has to carry it. |

### Settings → Database: restore, snapshots and the table editor

Messages from `src/main/ipcHandlers.ts` (advisory) and `src/main/services/db/` (`blocking`),
shown inline under the utility the Operator ran (`DbUtilities.tsx:204`, `:226`) or under the row
being edited (`DbTables.tsx:93`, `:103`). A change to a string in `db/` is `evidence-affecting`.

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "The snapshot could not be restored, and the database file it was writing over is no …" (`ipcHandlers.ts:1770-1772`) | 29 | Fix | "The snapshot could not be restored, and the database file is no longer readable. Do not restart Birdbrain: restore a backup now. See Diagnostics → Log." See Fix list, item 1, which also gives the snapshot path's own reason for "Restart"; which reason the message follows is the maintainer's. |
| "The chosen file could not be copied. See the log for details." (`ipcHandlers.ts:1660`) | 12 | Shorten | "The chosen file could not be copied. See Diagnostics → Log." The log is a tab of Settings → Diagnostics (`DiagnosticsPanel.tsx:355`). |
| "The chosen file could not be upgraded to this version of Birdbrain. See the log for details." (`ipcHandlers.ts:1662-1663`) | 17 | Shorten | "The chosen file could not be upgraded to this version of Birdbrain. See Diagnostics → Log." |
| "The restore could not replace the database. Your database is still open, as it was …" (`ipcHandlers.ts:1708-1709`) | 21 | Shorten | "The restore could not replace the database. Your database is still open, as it was before. See Diagnostics → Log." |
| "The snapshot could not be restored. See the log for details." (`ipcHandlers.ts:1811`) | 11 | Shorten | "The snapshot could not be restored. See Diagnostics → Log." |
| "This ‹…› row belongs to a Shared Case. The Settings > Database table editor does not …" (`dbAdmin.ts:74-75`) | 23 | Shorten | "Rows of a Shared Case cannot be created, changed or deleted here." The Operator is in the editor the sentence names. |
| "The restore could not replace the database, and the database file is no longer readable. …" (`ipcHandlers.ts:1710-1711`) | 26 | Keep | A consequence and the one safe action. The snapshot row above takes its wording. |
| Table editor and integrity check messages: `dbAdmin.ts:279-472`, `:543-550`; `noteRepo.ts:55-64`; `noteReferenceRepo.ts:58`; `noteAnchor.ts`; `noteDoc.ts`; `ipcWrap.ts:50-56` (30 strings) | 202 | Keep | The editor shows raw columns, and each message names the column or record that refused. Those from plain Errors arrive with Electron's prefix (Routes R1). |

### Capture log: Background Job and ingest outcomes

`recapture.ts`, `backgroundRenderer.ts`, `captureLifecycle.ts`, `captureStore.ts`,
`consentBlocker.ts`, all `blocking`. One line per event in the Capture log; the same text reaches
the "Link not captured" toast for a Capture link (`useLinkMenuTarget.ts:89`).

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "Recapture timed out after ‹…›ms" (`recapture.ts:117`) | 5 | Fix | "Timed out after ‹n› s" See Fix list, item 3. |
| "Screenshot too large: ‹…›MB exceeds ‹…›MB limit" (`captureLifecycle.ts:1101`) | 7 | Fix | "Screenshot not stored: ‹x› MB is over the ‹y› MB limit" See Fix list, item 6. |
| "Page looks like a login wall — the clean background session is not signed in" (`recapture.ts:629`) | 14 | Shorten | "Looks like a login page: Background Jobs run signed out." Unqualified "session" reads as a Capture Session (`CONTEXT.md`, "session"). |
| "MHTML size ‹…› exceeds cap of ‹…› bytes" (`captureStore.ts:309`) | 6 | Shorten | "The page archive is over the ‹n› MB limit." In megabytes, as the screenshot line is. |
| "Link source does not verify (‹…›)" (`recapture.ts:345`) | 5 | Fix | "Link source does not verify (‹status as displayed›)", with `tampered` shown as "Changed since capture" and `chain-broken` as "Chain broken", as `ProvenanceBadge.tsx:170` does. See Fix list, item 4. |
| "Could not go through the Egress proxy ‹…›: ‹…›" (`backgroundRenderer.ts:881`) | 7 | Keep | Names the proxy, so a stopped Tor is told apart from an unreachable site. |
| Render faults: `backgroundRenderer.ts:384`, `:406`, `:1241`; `consentBlocker.ts:108` (4 strings) | 35 | Keep | Shown only after a fault, as the job's outcome. The log holds the same. |

### Extension refusals from the Capture Server

`src/main/services/captureServer.ts`, `blocking`. Read in Chrome, in the capture toast after
"Capture rejected:" or "Selector rejected:", or whole in the selection bar.

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "Operator name required. Configure your name in Birdbrain settings before capturing." (`captureServer.ts:74`) | 11 | Shorten | "Set an Operator name in Birdbrain first (Settings → Operator)." The name field is on the Operator tab (`SettingsView.tsx:59`). The Sharing screens already say "Set an Operator name in Settings first" (`memberModel.ts:319`). |
| "URL blocked by ignored pattern" (`captureServer.ts:131`) | 5 | Shorten | "This Case excludes this page, so nothing was captured or attached." The selection bar shows it as the whole message, and it did not say what was not done. |
| "No active case selected" (`captureServer.ts:369`, `:452`) | 8 | Shorten | "No Active Case" |
| "caseId does not match active case" (`captureServer.ts:372`, `:454`) | 12 | Shorten | "This is no longer the Active Case in Birdbrain." `caseId` is a field name. |
| "No capture of this URL in the case; retry with an MHTML payload" (`captureServer.ts:469`) | 13 | Shorten | "The Capture of this page was deleted. Try again." The Operator cannot send a payload; a second try finds no Capture and takes one. |
| "Failed to capture page; nothing was attached" (`captureServer.ts:497`) | 7 | Keep | States what was not done. |

### Launch dialog, Capture Session panel and Settings → Capture, main side

`src/main/services/launchedBrowser/**`, `blocking`, and one refusal in `ipcHandlers.ts`. Refusal
cards in the launch dialog, the "Not captured" line in the panel, the closed-browser notice, and
the browser chooser in Settings → Capture. Each card already has a title, so many details repeat
it.

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "Birdbrain no longer finds that browser. Choose it again in Settings." (`ipcHandlers.ts:372`) | 11 | Shorten | "Choose it again in Settings → Capture." Under the title "No supported browser found". The browser list is on the Capture tab (`CapturePreferences.tsx:7`). |
| "The launched browser is not available on macOS yet: Birdbrain has not validated it there." (`service.ts:75`) | 15 | Shorten | "Birdbrain has not validated the launched browser on macOS." Under "Launch not available". "yet" promises a release. |
| "‹…› is Microsoft Edge, which Birdbrain does not support yet." (`discovery.ts:227`) | 9 | Shorten | "‹path› is Microsoft Edge, which Birdbrain does not run." Same reason. |
| "Birdbrain could not find the address of the Egress proxy ‹…› (‹…›), so the browser was not started." (`egressChecks.ts:139-140`) | 16 | Shorten | "Birdbrain could not find the address of the Egress proxy ‹url› (‹reason›)." The card's title, "Can't reach ‹Egress›", says the launch stopped. |
| "The Egress proxy ‹…› did not accept a connection (‹…›), so the browser was not started." (`egressChecks.ts:166-167`) | 14 | Shorten | "The Egress proxy ‹url› did not accept a connection (‹reason›)." |
| "Birdbrain could not check WebRTC in ‹…› (‹…›), so it closed the browser." (`egressChecks.ts:214`) | 11 | Shorten | "Birdbrain could not check WebRTC in ‹browser› (‹reason›)." Under "Browser closed by a connection check". |
| "‹…› is not keeping WebRTC on the Egress proxy: a check on its first tab found ‹…› outside …" (`egressChecks.ts:242-243`) | 22 | Shorten | "‹browser› is not keeping WebRTC on the Egress proxy: a check on its first tab found ‹n candidates› outside the proxy." |
| "A response in ‹…› did not come through the Egress proxy, so Birdbrain closed the browser." (`egressChecks.ts:274-275`) | 15 | Shorten | "A response in ‹browser› did not come through the Egress proxy." |
| "Birdbrain could not watch the responses of a tab in ‹…› (‹…›), so it closed the browser." (`egressChecks.ts:294-295`) | 15 | Shorten | "Birdbrain could not watch the responses of a tab in ‹browser› (‹reason›)." |
| "‹…› did not open its debugging connection within ‹…›, so Birdbrain closed it." (`launcher.ts:303-304`) | 11 | Shorten | "No answer within ‹n› s, so Birdbrain closed it." Under "‹browser› didn't respond". |
| "‹…› did not open its debugging connection: it exited before answering." (`launcher.ts:305`) | 10 | Shorten | "‹browser› quit before it answered Birdbrain." |
| "This tab is in a private window, which Birdbrain never captures." (`captures.ts:99`) | 11 | Shorten | "Private windows are not captured." Under "Not captured". The panel's own line was cut the same way in the first tranche. |
| "Birdbrain captures http and https pages only." (`captures.ts:100`) | 7 | Shorten | "http and https pages only" The first tranche's wording for the same line in the panel. |
| "This Case excludes the page (‹…›), so nothing was captured." (`captures.ts:111`) | 9 | Shorten | "This Case excludes the page (‹pattern›)." |
| "Operator name required. Configure your name in Birdbrain settings." (`captures.ts:113`) | 9 | Shorten | "Set an Operator name in Settings → Operator first." |
| "The Capture could not be stored: ‹…›" (`captures.ts:120`) | 6 | Shorten | "Could not be stored: ‹message›" Pass the error's message: `String(error)` prints "Error: " first today (Routes R2). |
| "The Capture was refused." (`captures.ts:122`) | 4 | Cut | The title "Not captured" says it. |
| "The Egress changed, so Birdbrain ended the Capture Session and closed ‹…›." (`service.ts:298`) | 11 | Cut | Shown only in the notice's tip, under the title "Browser closed: the Egress changed" and the line "The Capture Session ended." A free-standing tip (rule 8) holding a restatement. |
| "Birdbrain could not watch the responses of a tab in ‹…›, so it ended the Capture Session …" (`service.ts:431-432`) | 20 | Cut | The same, under "Browser closed: a tab could not be watched". |
| "A response in ‹…› did not come through the Egress proxy, so Birdbrain ended the Capture …" (`service.ts:437-438`) | 20 | Cut | The same, under "Browser closed: traffic went around the proxy". |
| "This tab is behind another in its window. Bring it to the front, then capture." (`captureTab.ts:59`) | 15 | Keep | The one action that clears the refusal. |
| Engine faults: `captureTab.ts:102`, `:202`; `cdpClient.ts:138-265` (8); `launcher.ts:279`, `:490` (12 strings) | 81 | Keep | Shown only after a fault, under "Not captured" or "The launch failed". |

### Case Archive import and export, and the Export dialog

`caseArchive.ts`, `zipRead.ts`, `export.ts`, `packageFile.ts`, all `blocking`. Shown in the
Case menu's archive failure, the import dialog and the Export dialog, each time behind
Electron's prefix (Routes R1).

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "Operator name required. Configure your name in Birdbrain settings before exporting." (`caseArchive.ts:352`, `export.ts:514`) | 22 | Shorten | "Set an Operator name in Settings → Operator first." |
| "Operator name required. Configure your name in Birdbrain settings before importing." (`caseArchive.ts:1065`) | 11 | Shorten | "Set an Operator name in Settings → Operator first." |
| "Not a valid Birdbrain archive" (`caseArchive.ts:775`, `:825`, `:830`; `zipRead.ts:10`) | 20 | Shorten | "Not a readable Case Archive" "archive" alone means three things (`CONTEXT.md`, "archive"); the file is a Case Archive. |
| "Not a valid Birdbrain archive: missing package.json" (`caseArchive.ts:770`) | 7 | Shorten | "Not a readable Case Archive: package.json is missing" |
| "Not a valid Birdbrain archive: ‹detail›" (`caseArchive.ts:984`, `:1160`, `:1167`, `:1207`) | 42 | Shorten | "Not a readable Case Archive: ‹detail›" The detail stays: it is the only clue to a damaged or crafted file. |
| "‹…› changed on disk after the export first read it; no package was written." (`packageFile.ts:40`) | 13 | Keep | A consequence: nothing was written. |

### Search hit check, the Data screen and Diagnostics

`investigation/claimCheck.ts` (the reasons after "Cannot check." in the viewer's check of a search
hit, `fieldHitCheckModel.ts:43`), `caseHandlers.ts`, `deletionReconciliation.ts`. None of these
files is `blocking`, but each claimCheck line says what a check shows, so rule 5 makes its
wording the maintainer's.

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "‹…› does not match the hash recorded for it, so the capture does not verify." (`claimCheck.ts:49`) | 14 | Shorten | "‹file› has changed since capture." `tampered` displays as "Changed since capture" (`CONTEXT.md`, Integrity Status). |
| "‹…› could not be read, so the capture cannot be verified." (`claimCheck.ts:53`) | 10 | Shorten | "‹file› could not be read." "Cannot check." in front of it gives the consequence. |
| "The Case's signed record does not verify for this capture." (`claimCheck.ts:55`) | 10 | Shorten | "The Manifest chain does not verify for this Capture." |
| "This capture was stored before page archives, and its verification does not hash its stored page." (`claimCheck.ts:57`) | 16 | Shorten | "A legacy HTML Capture: its stored page is not hashed." |
| "The Case's signed record holds entries this version of Birdbrain cannot read." (`claimCheck.ts:59`) | 12 | Shorten | "The Manifest holds entries from a newer version of Birdbrain." |
| "No signed capture record covers this capture." (`claimCheck.ts:174`) | 7 | Shorten | "No Manifest Entry covers this Capture." |
| "The unreviewed captures could not be listed" (`caseHandlers.ts:131`) | 7 | Shorten | "The database read failed." It follows "Failed to load the unreviewed captures:" (`UnreviewedView.tsx:130-131`), which it repeats. |
| "manifest is missing — nothing to reconcile against" (`deletionReconciliation.ts:114`) | 7 | Shorten | "No Manifest found" Beside "Not scanned" in Settings → Diagnostics (`DiagnosticsPanel.tsx:224`). |
| What the check compared: `claimCheck.ts:96-168` (10 strings) | 89 | Keep | Each says why the answer is "Cannot check" (rule 5). |

### Network, updates and Wayback

`egress.ts` (`blocking`), `updater.ts`, `ipcHandlers.ts`, `schemas.ts` (advisory).

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "The Egress setting is not the route you confirmed, so nothing was sent" (`ipcHandlers.ts:969`) | 13 | Fix | "The Egress changed after you confirmed, so nothing was sent." See Fix list, item 5. |
| "The Egress setting could not be read, so nothing is sent until one is chosen in Settings" (`egress.ts:20`) | 17 | Shorten | "The Egress setting could not be read, so nothing was sent. Choose an Egress in Settings → Network." Shown after a failed Wayback lookup. The Egress is on the Network tab (`SettingsView.tsx:58`). |
| "Update checks are off: the Egress setting could not be read" (`updater.ts:211`) | 11 | Shorten | "The Egress setting could not be read. Choose one in Settings → Network." It follows "Couldn't check for updates:" (`UpdatesConfig.tsx:122`), which "Update checks are off" repeats. |
| Proxy address checks: `schemas.ts:1555-1611` (10 strings) | 81 | Keep | Each names the one change that makes the address usable, in Settings → Network. |

### Selector from a selection

`src/shared/selectionKind.ts`. The line under the value in the popover that makes a Selector from
selected text in a Note or a Capture.

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "Long string — stored as an exact text match." (`selectionKind.ts:145`) | 8 | Cut | See Fix list, item 7. |

### Not shown

| Reason | Strings | Words |
| --- | --- | --- |
| Fake investigation engine and its fixture, unpackaged builds only (`fakeEngine.ts`, `investigationFixture.ts`) | 73 | 544 |
| SQL, page scripts, a map key, build-time checks (`migrations.ts`, `backgroundRenderer.ts` scripts, `extensionVersion.ts`, …) | 46 | 867 |
| Logged only: render, Transaction Record, PDF, TSA, extraction, logging and sync failures | 37 | 278 |
| Replaced before the screen: the startup box, the generic "Couldn't ‹action›." toast, the renderer's own copy of the same check, `ipcWrap.ts`'s foreign-key line, a gated button | 57 | 385 |
| Requests the app never sends, and invariants only a code defect reaches (wire-field messages and Manifest Entry refinements in `schemas.ts`, `manifestEntryRules.ts`, payload checks in `ipcHandlers.ts`, …) | 87 | 545 |
| **Total** | **300** | **2,619** |

Document text (the Working Copy statement, the demonstration notice and the notes file header in
`export.ts:1696-1885`, the TSA trust note in `tsaTrust.ts:61-72`, and the Transaction Record's
`warcinfo` lines in `launchedBrowser/captures.ts:89-96`): 25 strings, 276 words, left to the
documents auditor.

### Routes

These are not wording faults, but they decide what an Operator reads.

- **R1. Plain Errors arrive with Electron's prefix.** The export (`exportHandlers.ts:21-47`), the
  Case Archive export and import (`caseHandlers.ts:134-165`) and most table editor writes
  (`ipcHandlers.ts:1576-1581` wraps only the Shared Case row and the two note refusals) let
  plain Errors through. The Export dialog then adds its own "Error: " (`ExportDialog.tsx:217-218`),
  so a missing name reads "Error: Error invoking remote method 'export:generate': Error:
  Operator name required. …". Throwing `IpcFailure` with a code on these routes fixes every
  string in them at once.
- **R2. `String(err)` adds "Error: ".** `captureLifecycle.ts:1590` and `:1796` (Capture log) and
  `launchedBrowser/captures.ts:120` ("The Capture could not be stored: Error: …"). Use
  `err.message`, as `recapture.ts:737` does.
- **R3. A Staging Pool upload drops its own partial outcome.** `staging.ts:149-152` says which
  earlier files were already pooled; the upload mutation has no error handler
  (`src/renderer/lib/api/staging.ts:17-25`), so the Operator reads only "Couldn't add files to
  the staging pool." while some files are in the Staging Pool. A consequence out of view
  (rule 4).
- **R4. Background Job end reasons wait for a screen.** `recapture.ts:215-220` ("Birdbrain closed
  while this job was running" and three more) are written to job rows nothing reads. Judge them
  when a jobs view exists.
- **R5. Closed-browser notices hold main's message in a free-standing "i"**
  (`CaptureSessionPanel.tsx:451`), which rule 8 retires. The three Cut rows above empty it.

### Fix list

1. **Restart advised over an unreadable database.** After a failed snapshot restore leaves a file
   that is no longer a database, the message ends "Restart Birdbrain." (`ipcHandlers.ts:1770-1772`).
   The code's own reasoning says startup has no intact check and would migrate a damaged file
   (`ipcHandlers.ts:1704-1705`), and that `initDatabase` on a truncated or zero-length file builds
   a fresh, empty schema (`ipcHandlers.ts:1754-1761`). The file restore says "Do not restart
   Birdbrain: restore a backup now." for the same state (`ipcHandlers.ts:1710-1711`), and a file
   restore works with no database open (`:1705`). The snapshot path's own comment gives the other
   side (`ipcHandlers.ts:1764-1768`): the path returns without `initDatabase`, so later calls in
   the session fail with "Database not initialized", and "Restart" ties that failure to the
   restore. The file restore leaves the same state (`dbRestore.ts:171`) and its message drops that
   tie. Which reason the message follows is the maintainer's. If it is the migration, the message
   becomes: "The snapshot could not be restored, and the database file is no longer readable. Do
   not restart Birdbrain: restore a backup now. See Diagnostics → Log."
2. **The signing key box implies the key can be protected later.** "If that is not intended,
   install and unlock a Secret Service provider and restart Birdbrain" (`signingKey.ts:103-104`).
   After "Continue unprotected" the key is written in plaintext (`signingKey.ts:224`) and every
   later start loads it as stored (`signingKey.ts:171-189`); the only wrap is at generation
   (`signingKey.ts:206`). The advice works only for "Quit Birdbrain". The box also says the key
   signs "every capture manifest entry"; it signs every Manifest Entry (`manifest.ts:1044`).
   Becomes: "To protect the key, choose Quit Birdbrain, install and unlock a credential store,
   and start Birdbrain again. If you continue, this key stays unencrypted." `blocking`.
3. **"Recapture" for every Background Job.** "Recapture timed out after ‹n›ms"
   (`recapture.ts:117`) ends any job, a pasted URL and a Capture link included, and shows in the
   Capture log and the "Link not captured" toast. `CONTEXT.md` reserves Recapture for a Capture
   that supersedes one and lists "recapture" under Background Job's _Avoid_. Becomes: "Timed out
   after ‹n› s".
4. **"tampered" displayed.** "Link source does not verify (‹status›)" (`recapture.ts:345`)
   prints the stored status, so the toast can read "Link not captured: Link source does not verify
   (tampered)" (`useLinkMenuTarget.ts:89`). `CONTEXT.md` (Integrity Status) avoids "tampered" as a
   displayed name. Becomes: the displayed name, "Changed since capture" or "Chain broken", as
   `ProvenanceBadge.tsx:170` maps it.
5. **The Egress called a route.** "The Egress setting is not the route you confirmed, so nothing
   was sent" (`ipcHandlers.ts:969`), shown when a Wayback batch starts
   (`useWaybackLinkBatch.ts:27`). `CONTEXT.md` lists "route" under Egress's _Avoid_. Becomes: "The
   Egress changed after you confirmed, so nothing was sent."
6. **A dropped screenshot reads as a size note.** "Screenshot too large: ‹x›MB exceeds ‹y›MB
   limit" (`captureLifecycle.ts:1101`) shows beside a stored Capture in the Capture log
   (`CaptureHealth.tsx:100-102`). The screenshot was not stored (`captureLifecycle.ts:1092-1095`),
   and the line does not say so. Becomes: "Screenshot not stored: ‹x› MB is over the ‹y› MB limit".
7. **A note that implies a difference that does not exist.** "Long string — stored as an exact
   text match." (`selectionKind.ts:145`) shows only past 42 characters, but every Selector made
   from a selection is a plain text match (`NoteSelectionOverlay.tsx:93`, `isRegex: false`).
   Becomes: nothing.
8. **An unsupported cause.** "A local firewall or security tool blocking the port is the usual
   cause." (`index.ts:1020`). The code holds only the error code (`index.ts:1018`); nothing
   supports "usual". Becomes the hedged line in the startup table.
9. **"yet" promises unshipped behaviour.** "not available on macOS yet" (`service.ts:75`) and
   "does not support yet" (`discovery.ts:227`). The writing guide asks for no unshipped behaviour
   in the present tense; "yet" implies a plan. Becomes the rows in the launch table.
10. **Terms.** "the clean background session" (`recapture.ts:629`) leaves "session" unqualified
    in effect (`CONTEXT.md`, "session"); "signed record" for the Manifest (`claimCheck.ts:55`,
    `:59`, `:174`); "Birdbrain archive" for a Case Archive (nine strings in `caseArchive.ts` and
    `zipRead.ts`).
11. **Pointers to the wrong or an unnamed Settings tab.** "Choose it again in Settings"
    (`ipcHandlers.ts:372`; the browser list is on Capture), "chosen in Settings" (`egress.ts:20`;
    the Egress is on Network), and "Configure your name in Birdbrain settings" six times (the name
    is on Operator). Each row above names the tab.

### Counts

| | Strings | Words |
| --- | --- | --- |
| In the worklist | 576 | 5,036 |
| Not shown | 300 | 2,619 |
| Document text, left to the documents auditor | 25 | 276 |
| Shown | 251 | 2,141 |
| Keep | 157 | |
| Cut | 8 | |
| Shorten | 78 | |
| Tooltip | 0 | |
| Docs | 0 | |
| Fix | 8 | |

Words in view today, for shown strings: 2,141. After these verdicts: 1,883, which is 258 fewer
(12 percent). The share is small because most shown strings here are outcomes and refusals,
which appear only after something happened and say what was not done. 66 of the 157 Keeps sit
in five group rows: table editor messages, render faults, engine faults, what a check compared,
and proxy address checks. A row that spans several worklist
strings (one sentence split across source lines) counts each of them.

## Area F: Documents Birdbrain writes

Area: the documents Birdbrain writes into an export for a recipient to read. Code references are
to the working tree at `97bf36c0`. These verdicts are proposals; every wording below is the
maintainer's to settle.

How this area was judged. These are reference documents for a recipient who has never used
Birdbrain, so the screen tests (1, 7 and 8 of the plan) do not apply and length is not the target.
Each string was checked, in this order, against the writing guide's claim discipline (each
statement of what a mechanism proves also says what it does not; no unqualified assurance word; no
language about legal proceedings), against the code that produces the fact, against `CONTEXT.md`,
and for readability. No string in the area uses that language. The Certification's "not a legal
declaration" (`certification.ts:603`) is ADR-0043's sentence and says what the document is not.
The other such words are in code comments only (`certification.ts:379`, `:458`), which ship
nowhere.

### Every change here is evidence-affecting

Every file in this area is `blocking` in
`docs/specs/2026-07-31-evidence-affecting-paths-assessment.md` (rows for `reportHtml.ts`,
`certification.ts`, `pdfExport.ts`, `verifyRunbook.ts`, `verifyScript.ts`, `verifyProcedure.ts`,
and `src/shared/verify/**`), except `src/shared/trustedTimeDisclosure.ts`, which is on no list.
That file holds the labels `report.html`, `certification.html` and the PDF cover all print, so a
change to it changes three blocking documents at once. It belongs on the include list at `blocking`
tier, by the precedent of `src/shared/extensionVersion.ts`, which was added because the PDF cover
and `report.html` carry what it decides. A pull request that takes any verdict below carries the
`evidence-affecting` label and an Evidence impact section (ADR-0004, ADR-0014), and the wording in
it is the maintainer's.

### What a change moves: versions, known answers and older packages

- **New packages only.** `report.html`, `certification.html`, `VERIFY.md` and `verify.sh` are
  written once per export and enclosed in the package. A package already exported keeps its own
  copies, bound by its own Package Hash. The verifier (`src/shared/verify/evidencePackage.ts`)
  never reads the text of these documents; it binds them by hash through the artifact index in
  `evidence.json`. No change proposed here stops an older package from verifying.
- **The pre-scope fixture must not be edited.** `tests/shared/verify/fixtures/pre-scope-package/`
  holds an old `certification.html` and `report.html`, including two sentences this audit marks
  Fix ("so that any later alteration of a capture or of the manifest is detectable", "Each page was
  captured as a self-contained MHTML archive"). `tests/shared/verify/preScopeFixture.test.ts`
  verifies that package as shipped. Change the generators, not the fixture.
- **The export known answers move.** `tests/fixtures/export-known-answer/answers.json` pins the
  SHA-256 and size of every member of eleven packages and one standalone report
  (`tests/main/services/exportKnownAnswer.test.ts`). Any wording change to the report, the
  Certification, `VERIFY.md`, `verify.sh` or a step title moves `report.html`,
  `certification.html`, `VERIFY.md` or `verify.sh` in the eight Evidence Package answers, and with
  them `evidence.json`, `export-entry.json`, the Package Hash and the zip hash. A report change also
  moves the `report-html` answer. The three Working Copy answers do not move. Regenerate with
  `BIRDBRAIN_UPDATE_EXPORT_KNOWN_ANSWER=1 pnpm test tests/main/services/exportKnownAnswer.test.ts`
  and account for each moved member in the pull request.
- **Verifier messages move no known answer unless a check name changes.** The answers record each
  check's status and name, not its reason (`answers.json`, `"pass capture … content"`). Every
  verifier change proposed here is to a reason.
- **`VERIFY.md` changes with the package's version.** It prints the schema the package needs, the
  schema the writing build reads, the app version, and `EXPORT_ENTRY_REQUIRED_SCHEMA_VERSION`
  (`verifyRunbook.ts:94-108`, `:182-196`). `tests/main/services/verifyRunbook.test.ts:35-88` pins
  the first three by number. It reads only the "Manifest schema version" section (`:25-30`), not
  the `:182-196` sentences.
- **Step numbers are guarded.** `tests/main/services/verifyProcedure.test.ts` fails on a step
  number written by hand in `verifyScript.ts`, `verifyRunbook.ts` or `reportHtml.ts`. Every
  proposal below that says "step 2" or "step 6" has to be built with `stepRef()`.
- **Older packages keep the false sentences.** The Fix items below that correct a claim (Fix list
  items 1 to 8) cannot reach a package already exported. A short note on the docs site, for
  example under "What the manifest signature defends against" in `threat-model.mdx`, can say what
  the documents of older versions overstated. That is a docs change and outside this audit's
  verdicts.

### report.html

`src/main/services/reportHtml.ts`, `blocking`. The report a recipient reads first: a cover, scope
and limitations, method, the Manifest reference, the exhibit index, one plate per exhibit, the
verification instructions and the operator statement. Every change needs an Evidence impact
section.

Tests that pin this text: `tests/main/services/export.test.ts` (for example `:296` and `:1650`
"Verified", `:1891` "Absent (pre-signing tool version)", `:2672` and `:4815` "Chain of custody",
`:4687` and `:4701` the verification introduction, `:4773` "4 of 4 verified", and the operator
statement in the `packageSentences` list), `tests/main/services/reportCaptureEngine.test.ts`
(`:137` the "rulings of" row, and the inventory, Transaction Record and TLS blocks),
`tests/main/services/reportCitationInvariants.test.ts` (`:95-106` the closed set of companion
files, `:422-432` the step titles, `:459` the Wayback note title),
`tests/main/services/importedCasePackage.test.ts:977` ("Integrity at verification … Verified"),
`tests/main/services/certification.test.ts:146` (reads the report's signature rows),
`tests/main/services/sharedCaseExport.test.ts`, and the known answers.

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "Verified" (integrity label, `reportHtml.ts:821`, `:879`), "Integrity verified" (cover tally, `:1108`), "‹n› of ‹m› verified" (`:1305`), legend "Verified" (`:1513`) | 1 to 5 each, not in the worklist | Fix | "Matches the chain"; tally "Match the chain"; "‹n› of ‹m› match the chain". An unqualified assurance word, and the exhibit head strip (`:1856`) is built to be photocopied out on its own. The app also shows "Verified", so a displayed name for Integrity Status `verified` belongs in `CONTEXT.md` first, as `tampered`'s "Changed since capture" does. |
| "The stored bytes no longer recompute to the digest recorded for this exhibit. It" (`reportHtml.ts:828`) | 14 | Shorten | "The stored bytes no longer match the hash recorded for this exhibit." The tool sees a mismatch, not who caused it (`CONTEXT.md`, Integrity Status). |
| "must not be relied upon." (`reportHtml.ts:829`) | 5 | Cut | A directive the mechanism cannot support. Same cut in the legend (`:1514`). |
| "The manifest chain does not reconcile‹…›, so sequence and custody cannot be" (`reportHtml.ts:835`) | 12 | Fix | "The Manifest chain does not reconcile‹ at entry #n›, so the order of entries from that point cannot be shown." The Manifest records signed actions on one installation; it never recorded custody. |
| "demonstrated for this exhibit." (`reportHtml.ts:836`) | 4 | Fix | Folded into the row above. |
| "The stored bytes no longer recompute to the recorded digest. This capture must not" (`reportHtml.ts:886`) | 14 | Shorten | "The stored bytes no longer match the hash recorded for this capture." |
| "The stored bytes recompute to the recorded digest, but the manifest chain does not" (`reportHtml.ts:894`) | 14 | Fix | Keep this half. |
| "reconcile‹…›. Sequence and custody cannot be demonstrated for this entry." (`reportHtml.ts:895`) | 10 | Fix | "reconcile‹…›. The order of entries from that point cannot be shown." |
| "The manifest entry for this capture carries an RSA signature over its entry" (`reportHtml.ts:940`) | 13 | Fix | "The Manifest Entry for this capture carries an RSA signature over its Entry Hash. ‹VERIFY.md step 2› names the key it verifies under." |
| "hash, verifiable against the enclosed public key." (`reportHtml.ts:941`) | 7 | Fix | False in two cases: a standalone report encloses no key, and `entrySignatureView` (`:934`) takes no flag to tell; and an entry before an `import` entry verifies under the key that entry carries (`verifyRunbook.ts:143-154`). |
| "This entry was written before per-entry signing existed, so it carries no" (`reportHtml.ts:947`) | 12 | Fix | Keep. |
| "signature. It is covered by chain linkage and by any timestamp appended later," (`reportHtml.ts:948`) | 13 | Fix | "signature." Drop the coverage claim. The maintainer's ruling on #1460 (commit `9850b59e`) found this claim false for some capture class and removed it from `certification.html`; `certification.test.ts:736-758` pins its absence there. A timestamp dates a Content Hash, not an entry, and an all-unsigned chain has no signed entry after it. |
| "and by nothing else. This is expected for an older entry, not a sign of alteration." (`reportHtml.ts:949`) | 16 | Fix | "This is expected for an older entry, not a sign of alteration." |
| "‹…› asserts that the capture content digest existed no later than" (`reportHtml.ts:973`) | 10 | Fix | "‹who› asserts that the capture's Content Hash existed no later than" (term: `CONTEXT.md` avoids "capture hash"). |
| "‹…›. The token attests to the" (`reportHtml.ts:974`) | 5 | Fix | "‹when›. This report has not checked the authority's signature; ‹VERIFY.md step 6› does." The axis is resolved by parsing the token and comparing its imprint, never by checking the signature (`src/shared/verify/trustedTime.ts:58-80`). |
| "digest only; it says nothing about what the page contained or who published it." (`reportHtml.ts:975`) | 14 | Fix | "The token dates these bytes only. It does not show that a site served them, or who published them." |
| Cover template (`reportHtml.ts:1025`): "Custody" (`:1062`) and "This report attests to the integrity and timing of stored bytes only — never to…" (`:1120`) | 80 | Fix | Eyebrow "Operator and tool". Sentence: "This report states what the stored bytes, the Manifest and any trusted timestamps show. It does not show that the captured content is true, and the Manifest does not constrain the Operator, who holds its signing key." "Attests to the integrity" states the first half only (writing guide, Claim discipline; `SECURITY.md:22`). |
| Contents (`reportHtml.ts:1156`): "Companion files in this evidence package: evidence.json, manifest.jsonl, certification.html…" (`:1166-1184`) and "Page numbers are supplied by the printing engine…" (`:1161`) | 43 | Fix | The list leaves out `export-entry.json`, `notes.md`, `transaction-records/`, `pdfs/` and the member and lineage chains, all of which a package can hold (`evidence-package-layout/lib/paths.ts:15-56`; `export.ts:1406-1501`). Becomes "evidence.json lists every other file in this package with its SHA-256, except export-entry.json. That file is this export's signed Manifest Entry, written after the index; VERIFY.md checks its signature, its Entry Hash, and that it follows the last line of manifest.jsonl." Neither file is in `artifacts`: `evidence.json` is unshifted after the index is built, and `export-entry.json` after the Package Hash is computed (`export.ts:885-896`, `:1661-1674`; `verifyRunbook.ts:157-166`). The page-number sentence becomes "Page numbers come from the printer. Sections and exhibits are listed in document order." |
| Scope and limitations (`reportHtml.ts:1197`): "Is attested … bound into an append-only hash-chained manifest" (`:1206-1214`), "Is not attested …" (`:1216-1223`) | 287 | Fix | Add to "Is not attested": "That the Operator, who holds this installation's signing key, did not write a new, consistent chain. A trusted timestamp rests on the authority that issued it, not on the Operator." And "append-only" becomes "that Birdbrain only appends to". This is the writing guide's own example of the missing half. |
| Method (`reportHtml.ts:1242`): "…so that the HTML, stylesheets, scripts and images served at capture time are preserved together…" (`:1246-1248`) | 203 | Fix | "…so the page's HTML, stylesheets and images, as the browser held them, are kept in one file." Chromium's MHTML serializer leaves `script` elements out; confirm on a stored Capture before the wording lands. Add: "A Capture Birdbrain rendered, or took in a browser it launched, can also hold a screenshot, a Transaction Record and a PDF. Each exhibit's inventory says which it holds, and why any is missing." Such a Capture is stored when its Transaction Record or PDF fails (`recapture.ts:693-709`, `launchedBrowser/captures.ts:277-286`), and the inventory then reads "not stored" or "not taken" (`reportHtml.ts:1931-1938`). |
| Method, same string: "…altering a capture or removing, reordering or editing a manifest line breaks the chain at that point and is detectable by recomputation." (`:1250-1253`) | (above) | Fix | "Editing, removing or reordering a line breaks the chain at that point. Removing lines from the end leaves a shorter chain that still reconciles, which is why the head is printed below and, in a package, signed into the export entry. Entries are signed with this installation's key, so the Operator, who holds it, could write a new consistent chain." Changing a capture's bytes does not break the chain; step 5 finds it. |
| "Chain of custody and manifest reference" (`reportHtml.ts:1275`) | 6 | Fix | "Manifest reference". The app uses "Chain of custody" for a panel section too (`CaptureDetailsPanel`); rename both or neither, and update the cross-references at `:1117`, `:1594`, `:1675`, `:2338`. |
| "Custody of this evidence is recorded in the manifest, not in this document…" (`reportHtml.ts:1283`, text at `:1287`) | 40 | Fix | "The Manifest records each action on the Case, attributed to the Operator and signed with this installation's key. The values below identify the Manifest state this report was generated against." The Manifest does not record who held the files. |
| "‹n› exhibits without trusted time … The export was not blocked; the gap is recorded rather than concealed." (`reportHtml.ts:1472`) | 41 | Shorten | Cut the last sentence. The banner already discloses the gap. |
| Exhibit index and legend (`reportHtml.ts:1486`, legend `:1511-1519`) | 99 | Fix | Legend: "Verified" as in the first row; "Changed since capture" loses "The capture must not be relied upon."; add rows for "Not verified in this export" and "Not readable by this build", which the state column can show (`:811`, `:848`, `:869`, `:915`) and the legend does not explain. |
| Verification instructions (`reportHtml.ts:1543`): "Nothing in this report needs to be taken on trust. A reviewer holding the evidence package can reproduce every integrity claim it makes using standard tools." (`:1549-1551`, `:1553-1555`) | 406 | Fix | "A reviewer holding the Evidence Package can repeat the checks below with standard tools; VERIFY.md gives the commands. Some things still rest on the Operator: their identity, the capture times of exhibits with no trusted timestamp, and the signing key, which the Operator holds." The same section says the Package Hash check is one "neither VERIFY.md nor verify.sh performs" (`:1631-1635`), and the identity fields are self-asserted (`:1218-1220`). |
| Same string, step 2: "This binds the entries to the installation identified on the cover — not to any named person." (`:1585-1586`, and the `import` variant `:1581-1583`) | (above) | Fix | Plain variant: "This shows that the holder of the key in signing-public-key.pem signed the entries, not who that was." The `import` variant keeps its account of which key verifies which entries (`manifestChain.ts:408-421`): an entry before an `import` entry verifies under the key that entry carries, not under signing-public-key.pem. Its last sentence becomes "This shows that the holder of signing-public-key.pem signed the entries from the last `import` entry on, and that the holder of each carried key signed the entries before it, not who any of them was." Both variants add: "signing-public-key.pem is enclosed in this package, so compare its SHA-256 (certification.html prints it) with one you obtained from the Operator another way: anyone who rewrites the package can enclose a key of their own." |
| Same string, step 5: "…its screenshot…" and "it is covered by ‹steps 3 and 4› and by any timestamp checked in ‹step 6›, not by ‹step 2›." (`:1595-1601`) | (above) | Fix | Name the Transaction Record and the PDF beside the page and screenshot, as `VERIFY.md` step 5 does (`verifyRunbook.ts:297-300`). The coverage clause becomes "carries no signature, so ‹step 2› does not cover it" (#1460, as above). |
| "the captures, the manifest or the packaged artefacts" (`reportHtml.ts:1664`) | 8 | Shorten | "artifacts": the writing guide asks for American spelling. The same applies to every shown "artefact" (about ten), "organisation" (`:1219`), "behaviour" (`:1344`) and "labelled" (`:1225`). The statement itself stays (ADR-0043); see Fix list item 22. |
| Exhibit plate (`reportHtml.ts:1862`): "Capture SHA-256 (full)" (`:1877`), "Stored artefacts" | 40 | Fix | "Content Hash (SHA-256)" (`CONTEXT.md` avoids "capture hash"); "Stored artifacts". |
| "Responses recorded without their body: every body the launched browser returned as text, …(rulings of…" (`reportHtml.ts:2065`) | 42 | Shorten | Drop "(rulings of 2026-10-17 and 2026-10-26 on durable messages and character sets)". It points a recipient at records they cannot read. |
| "Each other member's chain is enclosed beside manifest.jsonl‹…›, and the package is signed by the exporting member's installation key." (`reportHtml.ts:2745`) | 19 | Fix | "…, and the export entry and this member's chain are signed with the exporting member's installation key." The new wording names what the key signs: the export entry, whose Package Hash covers every packaged file except evidence.json and export-entry.json (`export.ts:861`, `:1669-1674`). No signature covers the zip itself. |
| "No RFC 3161 token attesting this capture's content digest is recorded; the manifest does not state whether one was ever requested…" (`reportHtml.ts:990-992`) | 35 | Keep | Wording settled by #1169: it never claims a token was requested. |
| "The manifest holds an entry written by a newer Birdbrain … That is not a finding of alteration." (`reportHtml.ts:850-852`, `:917-919`) | 34 each | Keep | States what the result is not (X25). |
| "Corroboration only — archive.org references, not bound to the capture … It does not establish what the archived page contained…" (`reportHtml.ts:1774`) | 102 | Keep | Says what a Wayback Ref shows and does not. |
| "Image Source Pinning … The counts cover only images…" (`reportHtml.ts:2009`) | 100 | Keep | ADR-0055 content: what the counts cover and leave out. |
| Transaction Record note: "…It is not a packet capture and holds no bytes read from the network…" (`reportHtml.ts:2097`) | 126 | Keep | ADR-0035 and ADR-0036: what the record is and is not. |
| "Headers present with their values replaced … A token in a URL, ‹…›, or any other header stays in the record." (`reportHtml.ts:2089`, `:2093`) | 31, 21 | Keep | ADR-0036 wording. |
| "Bound TLS Details: the browser's summary … They hold no certificate bytes, so they support no independent signature check." (`reportHtml.ts:2185`) | 61 | Keep | What the details are and what they cannot support. |
| "Supplied to the tool, not captured by it … makes no statement about where it came from or what it shows." (`reportHtml.ts:2413`) | 110 | Keep | The limit of a non-Capture Exhibit. |
| "I generated this report … I have not altered ‹…›…" (`reportHtml.ts:1672`, `:1676`) | not in the worklist | Keep | ADR-0043 keeps the first-person operator statement. Raised in Fix list item 22. |

### certification.html

`src/main/services/certification.ts`, `blocking`. The Export statement: tool, process, trusted-time
and signature counts, signing key, and the operator's self-asserted identity. Every change needs an
Evidence impact section. ADR-0043 gives it its heading and its "not a legal declaration" sentence.

Tests that pin this text: `tests/main/services/certification.test.ts` (`:296` "not a legal
declaration", `:304-305` self-asserted, `:344-349`, `:439`, `:480` the trusted-time prose "All 1
exhibit in this export carry an", `:603-695` "Not contacted", `:736-758` no coverage claim,
`:1243-1247` the end of the process statement, and `:1168-1170` and `:1267-1269`, which pin the
whole document's SHA-256, so every wording change here moves them; `:406` asserts only that
"RFC 3161 TSA" is absent from one case) and the known answers.

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "Each web page was captured as a self-contained MHTML archive. The captured bytes / were hashed with SHA-256 and recorded in a hash-chained append-only manifest, so that / any later alteration of a capture or of the manifest is detectable. Where enabled, the / capture content hash was submitted to an RFC 3161 Time-Stamping Authority and the / returned timestamp token was retained alongside the capture." (`certification.ts:332-336`, five strings) | 61 | Fix | "Each web page was saved as an MHTML archive (older Captures as HTML), and every file an exhibit holds was hashed with SHA-256. The hash-chained Manifest records those hashes, except for an older Capture's page archive or screenshot that its entry does not name, which only evidence.json lists. Entries written since per-entry signing began are signed with this installation's key. A change made without that key is detectable; the Operator, who holds it, could write a new consistent chain. Where trusted timestamping was on, each exhibit's Content Hash was sent to the Time-Stamping Authority named above, and the RFC 3161 token it returned was kept." An export encloses an unanchored page archive always and an unanchored screenshot when screenshots are asked for (`evidence-package-contents/lib/contents.ts:234-258`). "Any later alteration … is detectable" is false against the key holder (`SECURITY.md:22`), and "each web page … MHTML" is false for legacy HTML Captures and other Exhibit kinds, which this document also counts. |
| "All ‹n› exhibit‹s› in this export‹…› carry an RFC 3161 trusted timestamp asserting the time at which the exhibit's content digest existed." (`certification.ts:473`) | 20 | Fix | "All ‹n› exhibits in this export‹…› carry an RFC 3161 token asserting that the exhibit's Content Hash existed no later than the time in the token. This document does not check the tokens' signatures; ‹VERIFY.md step 6› does." A token is an upper bound; `report.html` and the PDF already say "no later than" (`reportHtml.ts:973`). The count comes from parsing and imprint matching only (`trustedTime.ts:58-80`). |
| "RFC 3161 TSA" and an empty time for a token that names no issuer (`certification.ts:500-501`) | 3, not in the worklist | Fix | Use `TRUSTED_TIME_UNNAMED_TSA` and `TRUSTED_TIME_UNRECORDED_STAMPED_AT`, as `report.html` and the PDF cover do. `trustedTimeDisclosure.ts:11-16` says all three documents render these from one set of strings; this one does not. |
| "‹label› No trusted timestamp asserted" (unstamped row, `certification.ts:520`, text at `:525`) | 13 | Shorten | Drop "No trusted timestamp asserted". The label beside it already says "Local clock". |
| "report.html states the signature status of every exhibit individually." (`certification.ts:564`) | 9 | Fix | "report.html states the signature status of each exhibit. This document counts signatures; it does not check them (‹VERIFY.md step 2› does)." "A signature is present" reads as checked. This adds no claim about validity, so it keeps the #1460 ruling. |
| Export statement template (`certification.ts:583`): "Signed manifest entries bind to the installation identifier, not to any named person." (`:708-709`), "Organisation (self-asserted)" (`:688`) | 258 | Fix | "The signatures show which key signed each Manifest Entry, as printed above, not who held it. signing-public-key.pem is enclosed in this package, so compare its SHA-256 with one obtained from the Operator another way." For a chain that continues an imported one, the fields above print one key per run of entries (`certification.ts:720-746`), so the sentence cannot name a single key. Each entry's signed body carries the installation identifier as `operatorId` (`manifest.ts:1038-1044`), but nothing shows that the key belongs to the installation it names. "Organization". |
| "Export statement" (`certification.ts:595`) and "It is a factual record of the package, not a legal declaration." (`:603`) | 2, 11 | Keep | ADR-0043. |
| "This export must not be presented as collected evidence." (Demonstration case, `certification.ts:610`) | 8 | Keep | A consequence. |
| "Duplicates copy an earlier capture and observed nothing themselves…" (`certification.ts:256-257`) | 22 | Keep | What a Duplicate is not. |
| "A signature is present on the manifest entry for every exhibit…" and the partial and none variants (`certification.ts:571`, `:574`) | 16, 25 | Keep | Counts only, by the ruling on #1460. |

### VERIFY.md (the Verify Runbook)

`src/main/services/verifyRunbook.ts`, `blocking`. One template of 4,630 words that ships in every
Evidence Package and tells a third party how to check it with standard tools. It is the authority
on the TSA check (`CONTEXT.md`, Verify Runbook). Every change needs an Evidence impact section. The
worklist counts it as one string, verdict Fix; the rows below are the parts that change.

Tests that pin this text: `tests/main/services/verifyRunbook.test.ts:35-132` (schema version
sentences), `tests/main/services/verifyProcedure.test.ts:51-75` (step titles and recipes),
`tests/main/services/verifyRunbookExecution.test.ts` and `tests/helpers/runbookBlocks.ts` (they
run the shell blocks, so prose changes are safe and block changes are not), and the known answers.

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "This package can be re-verified by a third party **without running Birdbrain**, using only stock tools…" (`verifyRunbook.ts:66-67`) | part of 4,630 | Fix | "You can check this package without running Birdbrain, using sha256sum, openssl and jq. The checks show whether the files match a chain signed with the enclosed key, and whether a time-stamping authority signed each token. They do not show that a page was genuine, and they do not constrain the Operator, who holds the signing key (see Trust model). No step here binds report.html, certification.html or notes.md beyond the unsigned index." |
| "They are legitimate, and they are not silently accepted: what covers them is the recomputed entry hashes and chain linkage (‹steps 3 and 4›) and any RFC 3161 timestamp appended later (‹step 6›), not a signature." (`:122-125`) | (above) | Fix | "They are legitimate, and no signature covers them: ‹step 2› does not apply to them." The coverage claim is the one #1460 found false. A precise version is available if the maintainer wants it: a signed entry after them covers them through its `prevHash`; with none after them, anyone can rewrite them and recompute every hash; a timestamp dates a Content Hash, not an entry. |
| "The signing key … is installation-local and is **not** an independent trust anchor; it defeats casual tampering. The independent anchor for *timestamped* captures is the RFC 3161 timestamp, verified in ‹step 6›." (`:138-141`) | (above) | Fix | "The signing key belongs to the installation that wrote the chain, and its public half is enclosed. A signature shows that whoever held the private key signed the entry. The Operator holds that key and can write a new chain that passes every step here, and anyone who rewrites this package can enclose a key of their own, so compare the SHA-256 ‹step 2› prints with one you obtained from the Operator outside this package. A Timestamp Token is the one check that does not rest on the Operator: ‹step 6› shows the authority saw a capture's Content Hash no later than the time in the token. It dates that hash only, not the Manifest Entry or the chain around it." |
| "| manifest.jsonl | Signed, hash-linked audit chain (root of trust) |" (`:213`) | (above) | Fix | "The Manifest: signed, hash-linked entries, the root of trust for every step below". `CONTEXT.md` avoids "audit log" for the Manifest. |
| "| tsa-root.pem | Self-signed TSA root — the trust anchor for ‹step 6› …|" (`:216`) | (above) | Fix | "A copy of the authority's self-signed root. It becomes the anchor for ‹step 6› only once ‹step 6a› checks its fingerprint against a source outside this package." The table contradicts 6a (`:444-449`). |
| Package contents table (`:209-229`) | (above) | Fix | Add one row: "report.html, certification.html, notes.md, VERIFY.md: documents with no signed entry of their own. ‹Step 1› checks them against the unsigned index; only the Package Hash in export-entry.json binds them, which Birdbrain's verifier checks and no step here recomputes." `verify.sh`'s header says so for report.html only (`verifyScript.ts:898-906`), and `report.html` says so (`reportHtml.ts:1631-1635`). |
| "**This is the authenticity step the binary does NOT perform.**" (`:442`) | (above) | Shorten | "**Birdbrain's verifier does not do this step**: it checks each token's imprint, not the authority's signature." "Authenticity" reads as the page's (`CONTEXT.md`, Package Verification). |
| "canonical proof of trusted time" (`:490`), "it is what proves trusted time for this package" (`:575`), "proof of trusted time" (`:90`) | (above) | Shorten | "the check that shows the authority signed the token". |
| "The bytes are exactly as the TSA emitted and signed them." (`:567-568`) | (above) | Fix | "The bytes are as the authority sent them." The next paragraph says the `certificates` set sits outside the data the signature covers (`:571-573`). |
| "**Caveats** — these, not key ordering, are the real edges." (`:276`) | (above) | Shorten | "**Where a hand recompute can differ from Birdbrain's.**" |
| "a thumbnail, extracted text, a metadata sidecar" (`:402`) | (above) | Shorten | "document metadata". `CONTEXT.md` avoids "sidecar" for a Derived File. |
| TSA, CMS and DER used without expansion (first at `:204`, `:204` and `:477`); "SINPE" (`:589`) | (above) | Shorten | Expand each on first use (writing guide, Mechanics). |
| "What the programmatic/binary verifier does vs. this runbook … A binary PASS therefore means *integrity + internal consistency*, **not** timestamp authenticity" (`:198-207`) | (above) | Keep | States what a binary PASS is and is not. |
| 6a, "Confirm the trust anchor before using it" (`:444-462`) | (above) | Keep | The model the signing key paragraph should follow. |
| Receipt stamps: "It is not a trusted time for any Exhibit, it does not say when anything was captured…" (`:492-504`) | (above) | Keep | Both halves stated. |
| "Such a refusal is **not** evidence that this package was altered…" (`:570`) | (above) | Keep | States what a strict parser's refusal is not. |

### verify.sh

`src/main/services/verifyScript.ts`, `blocking`. The runbook's steps as one POSIX script that
ships in the package and is hashed into the Package Hash. A recipient reads its printed output and
can read the script. Every change needs an Evidence impact section. Nine jq programs in the worklist
are code and are counted as not shown; the findings they print mirror `sharedCase.ts` and were
judged there. The Shared Case step (`:306`, 2,503 words) is Keep.

Tests that pin this text: `tests/main/services/verifyRunbookExecution.test.ts` (`:452` the key
note "signed entr(ies) verified under"), `tests/main/services/sharedCaseExport.test.ts:1317`,
`tests/main/services/importedCasePackage.test.ts:436-534`, `tests/helpers/verifyScript.ts`,
`tests/main/services/verifyScriptJqText.test.ts`, `verifyScriptStrictLine.test.ts`,
`verifyScriptTokenFilter.test.ts`, and the known answers.

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "…so the era that would excuse the absence cannot be read, and the Birdbrain verifier enclosed beside this script rejects such an index outright" (`verifyScript.ts:1347`) | part of 5,823 | Fix | "…and Birdbrain's verifier rejects such an index outright". No verifier is enclosed: `PACKAGE_ROOT_FILES` (`evidence-package-layout/lib/paths.ts:44-56`) and the export's `add()` calls (`export.ts:1406-1501`) name none. The shell comment at `:1321-1322` makes the same claim. |
| "‹n› pre-signing entr(ies) carry no signature - covered by ‹steps 3, 4 and 6›" (`:1237`) | (above) | Fix | "‹n› pre-signing entr(ies) carry no signature, so ‹step 2› does not cover them". The #1460 claim again. |
| "entries ‹a› to ‹b›: ‹n› signed entr(ies) verified under ‹key› (SHA-256 ‹…›)" (`:1194`) | (above) | Fix | Keep the line, and after the last run add once: "Compare each SHA-256 above with one obtained from the Operator outside this package: anyone who rewrites the package can enclose a key of their own." Step 6a already does this for the TSA root (`:1725`); nothing does it for the signing key. |
| PASS block: "That is an integrity and internal-consistency result. It becomes a trusted-time claim…" (`:1851-1868`) | (above) | Fix | Add after the first sentence of each branch: "The signatures show which key signed each entry, not who held it. report.html, certification.html and notes.md were checked only against the unsigned index." The header says the second for report.html only (`:898-906`) and does not say the first; the printed verdict, which is what a recipient reads, says neither. The header needs both sentences too. |
| "entry ‹n› is unsigned but follows a signed entry: rewriting a signed entry as an unsigned one needs no private key, so this is tampering" (`:1222`) | (above) | Shorten | "…needs no private key, so the package fails". The tool sees the pattern, not who made it. |
| "…every package at or above version ‹n› was sealed with a signed export entry, so the file was removed rather than never written" (`:1341`) | (above) | Fix | "…so either the file was removed or the index was changed." The index is unsigned, and `VERIFY.md` says its version is a claim, not a date (`verifyRunbook.ts:191-194`). |
| "verify.sh - Birdbrain evidence package, by-hand verification (see VERIFY.md)" (`:1109`) | (above) | Shorten | "verify.sh - checks this Birdbrain Evidence Package with standard tools (VERIFY.md explains each step)". A script is not "by hand". |
| "What exit 0 does NOT mean: …" (`:898-906`) | (above) | Keep | Both halves, in the file. |
| "This is not a pass. Read the INCOMPLETE lines above…" (`:1846`) | (above) | Keep | A skipped check is never a pass. |
| Shared Case step 4a (`verifyScript.ts:306`) | 2,503 | Keep | Terse findings; none overclaims. |

### Verify procedure (step titles)

`src/main/services/verifyProcedure.ts`, `blocking`. The six step titles that `VERIFY.md`,
`verify.sh` and the report all print. A change renames a step in every new package. Every change
needs an Evidence impact section.

Tests that pin this text: `tests/main/services/verifyProcedure.test.ts:51-75` (reads the titles
from the list, so a change flows through), `tests/main/services/reportCitationInvariants.test.ts:422-432`
(pins all six titles literally, "File integrity (index self-consistency)" at `:423` included), and
the known answers.

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "File integrity (index self-consistency)" (`verifyProcedure.ts:26`) | 4 | Shorten | "File hashes against the unsigned index". The step checks files against an unsigned list; "integrity" claims more. |
| "Content bind (load-bearing for the evidence itself)" (`:42`) | 6 | Shorten | "Content bind (the exhibit files themselves)". "Load-bearing" means nothing to a recipient. |
| "timestamp, the canonical TSA verification" (`:46`) | 5 | Shorten | "timestamps, the authority's signature" |
| "Timestamp (canonical TSA verification)" (`:47`) | 4 | Shorten | "Timestamp (the authority's signature)" |

### PDF cover

`src/main/services/pdfExport.ts`, `blocking`. A one-capture PDF the Operator saves anywhere from the
capture's download menu (`CaptureDownloadMenu.tsx:34-44`, `ipcHandlers.ts:493-500`), with a header
block of rows printed above the page. It is not part of an Evidence Package and nothing anchors it.
Every change needs an Evidence impact section.

Tests that pin this text: `tests/main/services/pdfExport.test.ts` (`:99-167` the trusted-time rows,
`:114` and `:125` "asserts the capture digest existed", `:137` the whole pending row, `:187-219` the
"Verification" row), `tests/shared/trustedTimeDisclosure.test.ts`. The PDF is not in the known
answers (`exportKnownAnswer.test.ts:48-49`).

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| No row says what the PDF is (`pdfExport.ts:98-146`) | not in the worklist | Fix | Add a row, "About this PDF": "Printed from the stored archive when this PDF was exported, 1920 pixels wide. This PDF is not in the Manifest; the SHA-256 above is the archive's, not this file's." The render width is `:23`; the `SHA-256` row is `capture.hash` (`:116`); the file is written straight to disk with no entry (`ipcHandlers.ts:498-500`). A recipient who hashes the PDF finds a mismatch with nothing to explain it. |
| "SHA-256" (row label, `pdfExport.ts:116`) | 1, not in the worklist | Fix | "Content Hash (SHA-256)", the term, and so it cannot be read as the PDF's own hash. |
| "Verification" (row label, `pdfExport.ts:137`), with values such as "verified; checked at …" or "verifier-too-old" | 1, not in the worklist | Fix | Label "Integrity check"; values "matches the chain", "changed since capture", "not readable by this build". "Verified" stands alone today, and the raw `verifier-too-old` value is printed as is. |
| "‹label›: ‹who› asserts the capture digest existed no later than ‹when›" (`pdfExport.ts:80`) | 8 | Fix | "‹label›: ‹who› asserts that this Capture's Content Hash existed no later than ‹when›. The token is not in this PDF, and this PDF has not checked its signature." Term, and the missing half: a reader of the PDF alone has nothing to check. |
| "no RFC 3161 token attesting this capture's content digest is recorded, and the manifest / does not state whether one was requested" (`pdfExport.ts:51-52`) | 20 | Shorten | "the Manifest holds none that attests this Capture's Content Hash, and does not record whether one was requested". The label before it already says "no RFC 3161 token". |
| "PDF cover injection failed: ‹…›" (`pdfExport.ts:310`, shown in the app under the download menu) | 4 | Shorten | "Could not add the details header to the PDF: ‹detail›" |
| "Capture Report" (heading, `pdfExport.ts:176`) | 2, not in the worklist | Shorten | "Capture report", sentence case, as `report.html` heads itself. |
| Legacy HTML Captures load remote resources at print time (`pdfExport.ts:13-15`, window at `:245-275`) | behaviour | Fix | Raised in Fix list item 12. |

### Trusted time disclosure

`src/shared/trustedTimeDisclosure.ts`. Not on the include list, but its strings print in three
`blocking` documents; see the opening section. Every change needs an Evidence impact section.

Tests that pin this text: `tests/shared/trustedTimeDisclosure.test.ts:21-76`,
`tests/main/services/certification.test.ts:603-695`, `tests/main/services/export.test.ts:2740`,
`:2837`, `:3044-3046`, `:3227`, `tests/main/services/pdfExport.test.ts`.

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "Not contacted — trusted timestamping is switched off for this installation" (`trustedTimeDisclosure.ts:53`) | 10 | Fix | "Trusted timestamping was switched off for this installation when this was generated". "Not contacted" carries no time, so it reads as true of every token, and the file's own comment says any claim about what was submitted would be false for a package holding older tokens (`:48-51`). The test at `trustedTimeDisclosure.test.ts:58-66` still passes. |
| "Local clock — no RFC 3161 token" (`:25`) | 5 | Keep | #1169 wording: says what the Manifest holds, never that a token is coming. |
| "an RFC 3161 authority whose identity is not recorded in the retained token" (`:36`) | 12 | Keep | Never names this installation's authority for someone else's token. |

### The shared verifier's messages

`src/shared/verify/`, `blocking`. The reasons `birdbrain-verify` prints beside each check, some of
which also reach `report.html` (a Shared Case finding). Every change needs an Evidence impact
section. The DER strictness scanner's six strings and the token parser's two errors reach no reader
(`checkTimestampTokenDerStrictness` is exported but only tests call it; `parseTimestampToken`'s
errors are caught in `trustedTime.ts`), so they are counted as not shown.

Tests that pin this text: `tests/shared/verify/evidencePackage.test.ts` (for example "no
trustworthy timestamp", "for TSA authenticity"), `tests/verifier/binary.test.ts` (`:245-879`),
`tests/shared/verify/evidencePackage.test.ts:394` ("head does not match the verified manifest",
without "(index edited)"),
`tests/shared/verify/manifestSchema3.test.ts`,
`exhibitNumbers.test.ts:178` ("not a tamper verdict"),
`manifestSchema5.test.ts` ("not which address the site saw"), `manifestSchema6.test.ts` ("their
values are not").

| Today | Words | Verdict | Becomes, or why |
| --- | --- | --- | --- |
| "entries (#398) and after, so this verifier cannot tell which this package is: an" (`evidencePackage.ts:854`) | 13 | Shorten | Drop "(#398)". An issue number means nothing to a recipient. |
| "capture ‹…›: timestamp token does not match the signed manifest (swapped token)" (`evidencePackage.ts:995`) | 11 | Shorten | Drop "(swapped token)". The verifier sees different bytes, not who swapped them. |
| "‹…›: timestamp token does not match the signed manifest (swapped token)" (`:1091`) | 10 | Shorten | The same. |
| "evidence.json head does not match the verified manifest (index edited)" (`:1263`) | 10 | Shorten | Drop "(index edited)". |
| "…It records what Birdbrain asked the browser to do, not which address the site saw" (`:161`) | 15 | Keep | The Egress record, both halves. |
| "…the headers are present, / their values are not" (`:190-192`) | 24 | Keep | ADR-0036 wording. |
| `…a non-evidentiary export with no manifest, no signing key and no / certification. There is nothing to verify.` (`:425-427`) | 24 | Keep | ADR-0010. |
| "run `openssl ts -verify` for TSA authenticity" (`:1016`, `:1108`) | 7 each | Keep | Says the row is structural only. |
| "…so a citation of that number does not name one exhibit. / This is not a tamper verdict." (`exhibitNumbers.ts:129-130`) | 17 | Keep | States what the exception is not. |
| "Obtain the verifier from the Birdbrain release named in the package README (or later) and re-run." (`src/verifier/cli.ts:127-129`) | 17, outside the worklist | Fix | The package has no README, and no release workflow builds the binary. `VERIFY.md` says to build it from source (`verifyRunbook.ts:104-108`). Becomes "Build a newer verifier from the Birdbrain source (VERIFY.md, Manifest schema version) and re-run." |

### Fix list

Most serious first. Items 1 to 8 are claim problems that new packages should stop making; older
packages keep them (see "Older packages keep the false sentences").

1. **No document tells a recipient to check the signing key outside the package.** The public key
   is enclosed (`export.ts:1463`), so anyone who rewrites a package can re-sign it with a new key
   and pass steps 1 to 5. `VERIFY.md` says the key "defeats casual tampering"
   (`verifyRunbook.ts:138-141`); `report.html` says step 2 "binds the entries to the installation
   identified on the cover" (`reportHtml.ts:1585-1586`); the Certification says signed entries
   "bind to the installation identifier" (`certification.ts:708-709`); `verify.sh` prints the
   key's SHA-256 and never says to compare it (`verifyScript.ts:1194`, PASS at `:1851-1868`). Step
   6a already does this for the TSA root (`verifyRunbook.ts:444-449`, `verifyScript.ts:1725`); the
   threat model's "casual tampering" (`threat-model.mdx:30-36`) assumes the verifier holds the
   genuine key.
2. **The coverage claim the maintainer ruled false in #1460 still ships in three documents.**
   `report.html` (`reportHtml.ts:947-949`, `:1599-1601`), `VERIFY.md` (`verifyRunbook.ts:122-125`)
   and `verify.sh` (`verifyScript.ts:1237`) say an unsigned entry is covered by chain linkage and
   a later timestamp. Commit `9850b59e` removed the same claims from `certification.html` after
   three review passes falsified them; `certification.test.ts:736-758` pins their absence there
   only.
3. **"Nothing in this report needs to be taken on trust … every integrity claim it makes using
   standard tools"** (`reportHtml.ts:1549-1551`, `:1553-1555`). The same section says the Package
   Hash check is one neither `VERIFY.md` nor `verify.sh` performs (`:1631-1635`), and the identity
   fields, the capture times without a token and the key all rest on the Operator.
4. **The process and method statements omit the Operator half.** "So that any later alteration of
   a capture or of the manifest is detectable" (`certification.ts:332-336`); "breaks the chain …
   and is detectable by recomputation" (`reportHtml.ts:1250-1253`), which is also not true of
   lines removed from the end or of changed capture bytes; "Is attested" and "Is not attested"
   with no word about the key holder (`reportHtml.ts:1206-1223`); "This report attests to the
   integrity and timing of stored bytes" (`reportHtml.ts:1120-1121`). `SECURITY.md:22` and the
   writing guide's Claim discipline state the missing half.
5. **`verify.sh` says a Birdbrain verifier is enclosed beside it** (`verifyScript.ts:1347`, and the
   shell comment at `:1321-1322`). No verifier is in the package (`paths.ts:44-56`,
   `export.ts:1406-1501`).
6. **The Certification misstates what a token asserts, and no document says the token's signature
   was not checked.** "Asserting the time at which the exhibit's content digest existed"
   (`certification.ts:473-476`) turns an upper bound into a date; `report.html` and the PDF say "no
   later than". All three count a capture as stamped after parsing the token and matching its
   imprint, never after checking the authority's signature (`trustedTime.ts:58-80`).
7. **`VERIFY.md` calls the enclosed root "the trust anchor for step 6"** (`verifyRunbook.ts:216`),
   two hundred lines before 6a says it becomes one only after an outside check (`:444-449`).
8. **`VERIFY.md` claims a check "without running Birdbrain" that cannot bind the documents.** Its
   Package contents table leaves out `report.html`, `certification.html`, `notes.md` and itself
   (`verifyRunbook.ts:209-229`), and no hand step recomputes the Package Hash that binds them
   (`verifyScript.ts:898-903`; `reportHtml.ts:1631-1635`).
9. **"Verifiable against the enclosed public key"** (`reportHtml.ts:940-941`) is false in a
   standalone report, which encloses nothing, and for every entry before an `import` entry.
10. **"Scripts … served at capture time are preserved"** (`reportHtml.ts:1246-1248`). Chromium's
    MHTML serializer leaves `script` elements out. Confirm on a stored Capture before the wording
    lands; the repository's MHTML fixtures are synthetic and settle nothing.
11. **The report's list of companion files is stale** (`reportHtml.ts:1166-1184`): no
    `export-entry.json`, `notes.md`, `transaction-records/`, `pdfs/`, member or lineage chains.
12. **The PDF cover says nothing about what the PDF is, and a legacy HTML Capture's PDF can show
    content fetched at export time.** The `SHA-256` row is the archive's hash (`pdfExport.ts:116`),
    not the PDF's, and the PDF is anchored nowhere. The export window loads the stored file with
    no request filter and no Egress proxy (`pdfExport.ts:245-275`; the proxy reaches a session only
    through `createRoutedSession` or `applyEgressToSession` in `egress.ts:67-90`, and `pdfExport.ts`
    imports neither), and the file's own comment says legacy `.html` Captures "still
    fetch remote subresources" (`:13-15`). That is a missing "where data goes" on the cover, and,
    while the Egress is not Direct, traffic that leaves directly (`CONTEXT.md`, Egress). The
    behaviour is outside a copy audit. Filed as #2340.
13. **The Certification names an unnamed issuer "RFC 3161 TSA" and leaves its time blank**
    (`certification.ts:500-501`), where `report.html` and the PDF print the shared fallback
    phrases (`trustedTimeDisclosure.ts:11-16`).
14. **Unqualified "Verified".** The report's integrity label, cover tally, verification-run line
    and legend (`reportHtml.ts:821`, `:879`, `:1108`, `:1305`, `:1513`) and the PDF's
    "Verification" row (`pdfExport.ts:137`). `CONTEXT.md` ("verify" means four operations; name
    which).
15. **"Not contacted"** (`trustedTimeDisclosure.ts:53`) has no time, so it reads as a statement
    about every token the package holds, which its own comment rules out (`:48-51`).
16. **"Custody"** (`reportHtml.ts:835`, `:895`, `:1062`, `:1275`, `:1287`). The Manifest records
    signed actions on one installation, not who held the files.
17. **`verify.sh`: "the file was removed rather than never written"** (`verifyScript.ts:1341`). With
    an unsigned index, an edited version reaches the same branch.
18. **`VERIFY.md` 6c: "exactly as the TSA emitted and signed them"** (`verifyRunbook.ts:567-568`)
    contradicts the next paragraph, which says the `certificates` set is outside what the signature
    covers.
19. **"The package is signed by the exporting member's installation key"** (`reportHtml.ts:2747`).
    The entries and the export entry are signed. The export entry's Package Hash covers every other
    file but evidence.json (`export.ts:861`, `:1669-1674`); no signature covers the zip itself.
20. **Terms.** "Capture digest", "capture content digest" and "Capture SHA-256" (`pdfExport.ts:80`,
    `reportHtml.ts:973`, `:1877`; `CONTEXT.md` avoids "capture hash"); "audit chain"
    (`verifyRunbook.ts:213`; avoid "audit log"); "metadata sidecar" (`verifyRunbook.ts:402`; avoid
    "sidecar").
21. **`birdbrain-verify` points at a README the package does not have** (`src/verifier/cli.ts:127-129`,
    outside the worklist), for a binary no release ships.
22. **For the maintainer, not a Fix.** `report.html` prints "I have not altered the captures, the
    manifest or the packaged artefacts" in the Operator's first person (`reportHtml.ts:1672`,
    `:1676`), and the Export dialog never shows it to the Operator (`ExportDialog.tsx` holds no
    such text). ADR-0043 keeps the statement; whether the Operator should see it before it is
    printed in their name is a product decision with no precedent.
23. **For `CONTEXT.md`, not a document.** Its "exclusion" entry says a Shared Case `exclude` "keeps
    an Exhibit out of exports", but an export encloses an excluded Exhibit and lists the exclusion
    (`reportHtml.ts:2737-2740`, `verifyRunbook.ts:688-692`).

### Counts

| | Strings | Words |
| --- | --- | --- |
| In the worklist | 367 | 20,728 |
| Not shown | 23 | 2,280 |
| Keep | 292 | |
| Cut | 1 | |
| Shorten | 17 | |
| Tooltip | 0 | |
| Docs | 0 | |
| Fix | 34 | |
| Words in view today, shown strings | | 18,448 |
| Words in view after these verdicts, shown strings | | about 18,960 |

Not shown: the report's print stylesheet (1,106 words), nine jq programs in `verify.sh` and one jq
recipe (962), the PDF cover's injection script (147), the DER strictness scanner's six strings and
the token parser's two errors (46), and three internal errors (19).

The three templates `VERIFY.md` (4,630 words) and `verify.sh` (5,823 and 2,503) are 70 percent of
the words in view, and each counts as one string. Their "after" figures are estimates from the edits
above. The area grows by about 510 words, nearly all of it the missing halves in Fix list items 1
to 8; the cuts take out about 60.

Rows outside the worklist (labels of three words or fewer, the operator statement, and
`src/verifier/cli.ts`) appear in the tables marked "not in the worklist" and are not counted: the
"Verified" labels, "SHA-256", "Verification" and "Capture Report" on the PDF cover, the "About this
PDF" row, "RFC 3161 TSA", the operator statement, and the verifier's README line.
