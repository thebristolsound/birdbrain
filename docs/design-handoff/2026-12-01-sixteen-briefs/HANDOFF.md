# Handoff: sixteen briefs, 2026-12-01

One section per brief. Each gives the sheet, what each frame draws against the brief's states,
the answers the sheet proposes to the brief's questions, and what waits for the maintainer
before an implementer starts. The sheet is the source for exact wording and layout; this file
does not repeat the strings.

Nothing here is ruled. For the nine "behavior ruled" sheets, the maintainer accepts or changes
the proposed answers and wording. Three of the nine wait on more than that: database recovery
has three open choices, encryption has six unruled choices and the spike in #2319 first, and
the store listing waits for the first release that is not a beta. For the seven "decision comes first" sheets, the maintainer
rules on the decision first; the frames for the chosen option are then the spec.

## Behavior ruled

### 01. Persona for background Captures

[Brief](../../specs/2026-11-30-persona-background-capture-ui-brief.md), #1499. Sheet
`PersonaBackground.dc.html`.

| Frame | Draws | Brief state |
| --- | --- | --- |
| 1 | Paste dialog, picker at "No Persona"; a note says the row is absent with no Persona | Paste dialog: no Personas; picker at none |
| 2 | Paste dialog, Harbor Desk chosen, the consequence line, 1 rejected | Persona chosen; some rejected while a Persona is chosen |
| 3 | Paste dialog refused because the Persona was deleted | Whole call refused |
| 4 | "Recapture with Persona..." in the details menu and context menu, and as a badged icon in the selection bar with its tooltip | Second action in its three places |
| 5 | Recapture dialog with nothing chosen; the send button unavailable | Recapture dialog: several Captures; nothing chosen |
| 6 | Recapture dialog with Harbor Desk chosen, then sending, then 1 rejected | Persona chosen; sending; some rejected |
| 7 | Capture details: a Persona row; no Persona; a long label | Capture details, all three |
| 8 | Settings Persona row in six states | Persona row, all six |
| 9 | Capture log: a job whose Persona was deleted; the sign-in page warning with a Persona, beside today's | Background job, both |

Proposed answers: the second action is "Recapture with Persona..."; it cannot send at "No
Persona"; the consequence sentence sits under the picker once a Persona is chosen; the Persona
takes a row of its own in Capture details; the sign-in warning names the Persona's cookies.

Waits for: acceptance of the six answers and the wording. The Recapture dialog for one Capture
is described in frame 5's note, not drawn.

### 02. Persona profiles in the launched browser

[Brief](../../specs/2026-11-30-launched-persona-ui-brief.md), #1833. Sheet
`LaunchedPersona.dc.html`. Builds on sheet 01's Persona row.

| Frame | Draws | Brief state |
| --- | --- | --- |
| A | The Persona row after an import, in eight states, one with the per-store details open | Persona row after an import, all seven, plus details |
| B | The Persona row at rest: per-store counts after a restart, the last import line only, the fixed-key warning alone and beside the expiry hint | Persona row at rest, all four |
| C | The Personas screen header with today's warning and the two limits | Personas screen |
| D | Capture details for a launched Capture with and without a Persona | Capture details |
| E | The Exhibit block of `report.html` | Report |

Proposed answers: one summary line for the stores with per-store counts behind Details; the
fixed-key warning's wording; the two limits once on the Personas screen and once in the launch
dialog's Persona step; one Persona row for both families of Capture.

Waits for: acceptance of the answers and wording, and the open question the brief names: whether
per-store counts are stored (frame B draws both).

### 03. Database recovery and a copy before each restore

[Brief](../../specs/2026-11-30-database-recovery-ui-brief.md), #1739 and #1740. Sheet
`DatabaseRecovery.dc.html`. Part 1 is a window that opens before the database.
Following the operating system's theme is proposed, not required: settings can load before it.

| Frame | Draws | Brief state |
| --- | --- | --- |
| 1 | Startup window, several snapshots, with the file picker as a link | Unreadable, several snapshots; open choice: file picker |
| 2 | Startup window, one snapshot, with the copies folder link and no picker | Unreadable, one snapshot; open choices: no picker, folder |
| 3 | Startup window, no snapshot, with the data folder link | Unreadable, none |
| 4 | Confirmation before the restore | Snapshot chosen, awaiting confirmation |
| 5 | Restoring, then restored and starting | Restoring; restored and starting |
| 6 | One copy refused with the others offered; the damaged file could not be copied; restore failed | The three failure states |
| 7 | Restore from File confirmation | Part 2 |
| 8 | Restore snapshot confirmation, 34 words | Part 2 |
| 9 | "Database copies" card with both kinds, and the empty card | Part 2: the list; empty list |
| 10 | Five results, the last a dialog; one is a restore refused while another program has the database open | Part 2: results |

Proposed answers: each row names why the copy exists; Undo restore in the result and the copy
kept at the top of the list; one row design for both lists; the title names the problem and the
first sentence says nothing changed.

Waits for: rulings on the three open choices (file picker, folder link, empty database) and the
slot arrangement, then acceptance of the wording.

Corrected 2026-12-02: frame 8 compares with today's 134-word confirmation, not 129; frame 10
adds the restore refused because another program has the database open, in the app's own
wording; and following the operating system's theme is marked as proposed.

### 04. Live store encryption

[Brief](../../specs/2026-11-30-live-store-encryption-ui-brief.md), #2319, ADR-0049. Sheet
`Encryption.dc.html`. Frames marked Proposed follow the design's proposals, which a ruling can
move. Times are `[TIME]` placeholders until measured.

| Frame | Draws | Brief state |
| --- | --- | --- |
| 1 | Setup step 1: what is encrypted and what is not | 1 |
| 2 | Setup step 2: the recovery code, with Print, Save to file and Copy | 2 |
| 3 | Typing the code back: partly typed, wrong, right | 3 |
| 4 | Linux passphrase setup with a mismatch | 4 |
| 5, 6 | Quit before confirming; storage folder unavailable | 5, 6 |
| 7 | Existing installation prompt: deferrals left, last, none | 7, 8 |
| 9 | Converting, and resumed at the next launch | 9, 10 |
| 11 | A file that failed its check, and the conversion stopped | 11, 12 |
| 13 | Finished and starting | 13 |
| 14 | Linux passphrase at launch: wrong, then checking | 14 |
| 15 | Credential store unreadable: code, wrong code, recovery file | 15 |
| 16 | The saved key does not open this data; nothing left | 16, 17 |
| 18 | Diagnostics row in five states | 18 |
| 19 | Members strip, theirs and yours, with the sync pill | 19 |
| 20, 21 | Restore needing the recovery code; Create Backup's result | 20, 21 |

Proposed answers: eight, from how the code is kept to the Members strip's wording.

Waits for: the spike in #2319 first, then rulings on the design's six choices (three of them shape
these frames: where setup happens, where the recovery file lives, and when files convert) and on
the other rows marked proposed, the measured time, and acceptance of the wording. State 14's "at rest" form is not drawn on its own; frame 14 draws the wrong passphrase
and the check in progress.

Corrected 2026-12-02: setup step 1 now says the recovery code always works and that on Linux
with no credential store Birdbrain also asks for a passphrase; answer 7 marks following the
operating system's theme as proposed.

### 05. Tool report tab

[Brief](../../specs/2026-11-30-tool-report-ui-brief.md), #2299, ADR-0061. Sheet
`ToolReport.dc.html`. The brief builds the preview first.

| Frame | Draws | Brief state |
| --- | --- | --- |
| 1 | Preview of a pooled file: captured and new addresses, no address, 3 selected | Preview: list with a mix; no address; some selected |
| 2, 3, 4 | Reading; empty report; refused | Preview: reading; empty; refused |
| 5 | The tab at the narrowest window | Narrowest window |
| 6 | Committed file: anchored list, an earlier reading, a newer adapter | Committed: anchored; earlier reading; newer adapter |
| 7 | No reading yet: Read as tool report in Properties | Committed: no reading yet |
| 8 | Another member's Exhibit, as a preview | Committed: another member's |
| 9 | The stored list fails its check | Committed: check fails |
| 10 | Wording for the eight refusals | Refusals |
| 11 | Commit results, one file and many | Commit result |

Proposed answers: the columns and filters; how "already in this Case" shows; select all skips
held addresses; Read as tool report lives in Properties; one summary notice for many commits; one
tab with two pill styles.

Waits for: acceptance. "All selected" is described by the select-all link in frame 1, not drawn
as its own frame.

Corrected 2026-12-02: frame 6 keeps the suggested Source Class and drops "Set in Properties": no
release has a Source Class control.

### 06. VPN warning in the extension popup

[Brief](../../specs/2026-11-30-popup-vpn-warning-ui-brief.md), #2060, ADR-0032. Sheet
`PopupVpnWarning.dc.html`. The popup at its real 320-pixel width.

| Frame | Draws | Brief state |
| --- | --- | --- |
| 7 | The popup today, no warning due | 7 |
| 1 | Asking the app after Capture now | 1 |
| 2 | The warning with all three choices | 2 |
| 3 | A network that cannot be muted | 3 |
| 4 | Stopped, nothing sent | 4 |
| 5 | Sending, then captured | 5 |
| 6 | The app did not answer | 6 |
| 8 | Reopened after the popup closed | Closing counts as Stop |

Proposed answers: the warning takes the action row's place; Continue is primary and focused, as
in the app; the stop choice reads "Don't capture"; no proxy link; two buttons and a link at 320.

Waits for: acceptance. The warning's two sentences are the app's, ADR-0032 wording.

### 07. Out-of-date extension

[Brief](../../specs/2026-11-30-extension-out-of-date-ui-brief.md), #631. Sheet
`ExtensionOutOfDate.dc.html`. Advisory tier, as the maintainer confirmed.

| Frame | Draws | Brief state |
| --- | --- | --- |
| 1 | Dashboard card, connected and current | 1 |
| 2, 2b | Card, version differs; card, no version reported | 2 |
| 3, 3b | Status popover row alone, and beside an Egress warning | 3 |
| 4 | The capture control's menu at 300 pixels | 4 |
| 5 | Not connected: no version warning | 5 |

Proposed answers: "does not match this app" in place of "out of date", true in both
directions; versions on the card only; Connected stays; Open extension folder as a link.

Waits for: acceptance. The status button in frames 3 and 3b is a stand-in with a count; the
status control's own drawing is in the 2026-11-17 bundle.

### 08. Blocked requests in the Wayback pane

[Brief](../../specs/2026-11-30-wayback-blocked-count-ui-brief.md), #898. Sheet
`WaybackBlocked.dc.html`.

| Frame | Draws | Brief state |
| --- | --- | --- |
| 1 | No snapshot selected | 1 |
| 2 | Loaded, nothing blocked | 2 |
| 3, 3b | A few blocked at full width and at 300 pixels | 3 |
| 4 | Hundreds blocked at 300 pixels beside a long difference | 4 |
| 5 | The count rising while the page loads | 5 |

Proposed answers: the difference gives way first and the count takes a second line below 420
pixels; "Birdbrain blocked 3 requests"; plain muted text, not an advisory mark.

Waits for: acceptance. Dark and light are the sheet's tweak.

### 09. Chrome Web Store listing

[Brief](../../specs/2026-11-30-chrome-web-store-listing-brief.md), #1248. Sheet
`StoreListing.dc.html`. Waits for the first release that is not a beta.

| Frame | Draws | Brief item |
| --- | --- | --- |
| 1 | Today's 128-pixel icon against the store's padding rule, and the same art at 96 pixels with 16 pixels of padding, on light and dark | Icon |
| 2 | Name, summary, overview and features | Copy |
| 3 | Five screenshot compositions with captions, at 72 percent of 640 x 400 | Screenshots |
| 4 | Small promo tile, 440 x 280 | Small tile |
| 5 | Marquee tile at half size | Marquee |

Proposed answers: popup screenshots captured at 2x; screenshot A's caption names the desktop
app; the name stays "Birdbrain Capture"; the marquee is drawn; light theme only.

Waits for: acceptance of the copy, and real screenshots of the shipping build to replace the
compositions. Today's icon file breaks the store's padding rule (frame 1); the padded version
is a new export of the same artwork.

## A decision comes first

### 10. Collect media

[Brief](../../specs/2026-11-30-collect-media-ui-brief.md), #2309. The design, merged in #2312, is
`docs/specs/2026-11-30-capture-media-design.md`. Sheet `CollectMedia.dc.html`. Part 2 only.

| Frame | Draws | Brief surface |
| --- | --- | --- |
| 1 | "Collect media..." in the Capture's actions menu, and three unavailable forms | Where it starts |
| 2 | The picker: rows held in the Capture, rows missing from it, the tool group not yet listed, a Persona line, the terms line | The picker; before sending: chosen; a Persona recorded |
| 3 | The tool's listing: running, listed with a protected format, refused with the tool's message, no tool set | The picker's tool states |
| 4 | Over 200 MB, over 2 GB, Egress unreadable, proxy not answering | Before sending |
| 5 | Collecting with and without a size, stored, and three failures | Collecting and after |
| 6 | Data screen kinds and properties; Capture details; Settings tool row | Data screen; Capture details; Settings |

Proposed answers: separate menus for Collect media and Download; rows grouped by whether they
send; the Persona line above the footer; the small result stated as served; "Retrieved" as the
Exhibit's first date; a Cancel while collecting.

Waits for: the maintainer's veto window on answers 6 to 13 of #2309.
Build order is Birdbrain's own request, then the tool, then taking a file out of the Capture.

### 11. How a Capture was taken

[Brief](../../specs/2026-11-30-how-a-capture-was-taken-ui-brief.md), #1816. Sheet
`CaptureMethod.dc.html`.

| Frame | Draws | Brief state |
| --- | --- | --- |
| 1 | Capture details with the new section at rest, everything present | 1 |
| 2 | The section open on a background Capture with many gaps | 2 |
| 3 | Transaction Record absent, each of four reasons | 3 |
| 4 | Scroll-to-load, each ending and not run | 4 |
| 5 | Bound TLS Details beside the certificate chain | 5 |
| 6 | Bound TLS Details absent, each of four reasons | 6 |
| 7 | Egress: a long proxy label, Tor, none recorded; the re-fetch skipped | 7, 8 |
| 9 | A Duplicate, an extension Capture, a legacy Capture | 9 |
| 10 | The chain did not verify: values withheld | 10 |
| Alt | The facts as a Data screen tab | Question 1's alternative |

Waits for: the ruling on placement (frames 1 and 2 against Alt) and on wording. The absence
reasons use the enumerations in `src/shared/types.ts`.

### 12. Batch view

[Brief](../../specs/2026-11-30-batch-view-ui-brief.md), #2124. Sheet `BatchView.dc.html`.

| Frame | Draws | Brief state |
| --- | --- | --- |
| A, B, C | The same Batch in the dialog, in the status control's popover, and as pending rows in the Captures list | The third question, three ways |
| 1 | The dialog with a parsed list: count, repeats, an unreadable line, the Persona picker | Dialog: 25 clean, repeats, unreadable lines |
| 2 | After the press: excluded, no Operator name, no answer, several hundred lines | The dialog's remaining states |
| 3 | Option B in full: a held Batch, two running, waiting behind one site, every ending, two Cases | Batch list |
| 4 | The status control running, ended with failures, all stored; the once-only notice | Elsewhere |
| 5 | Wording for each state's reasons | Reasons |

Waits for: the maintainer's answers to the brief's three questions (the sheet recommends a parsed
list, a visible Batch with cancel and retry, and option B). The "count only" option for the
first question is described in frame 1's note.

Corrected 2026-12-02: frame 5's Skipped row adds "Case is archived" and "Case not found", and lists
every link source refusal the queue makes under one reason, with the detail beneath.

### 13. Companion

[Brief](../../specs/2026-11-30-companion-ui-brief.md), #1500, ADR-0034. Sheet
`Companion.dc.html`. Frames marked "Option b" apply only if pairing is chosen.

| Frame | Draws | Brief state |
| --- | --- | --- |
| 1 | Popup Persona selector, one declared, long list open | 1 |
| 2, 3 | Declared Persona deleted; versions differ | 2, 3 |
| 4 | Capturing; Stop capture before and after saving starts | 4 |
| 5 | Not paired (option b) | 5 |
| 6, 7 | Progress and stored toasts on a light page | 6, 7 |
| 8 | The eight ways of storing nothing, on a dark page | 8 |
| 9, 10 | Options page: Screenshots text; pairing (option b) | 9, 10 |
| 11 | Pairing code in Settings (option b) | 11 |
| 12, 13 | Capture details; the report's method sentence | 12, 13 |
| 14 | The one-time step that shows Chrome's debugging bar | 14 |

Waits for: approval of the design under ADR-0034, the ruling on pairing, and the proposed items
the brief lists. `[LIMIT]` and `[DURATION]` are placeholders.

### 14. Deleted Captures in the export

[Brief](../../specs/2026-11-30-deleted-captures-in-export-ui-brief.md), #608. Sheet
`DeletedCaptures.dc.html`. Adds to the export dialog of the 2026-11-17 bundle, frame G.

| Frame | Draws | Brief state |
| --- | --- | --- |
| 1 | No deletions: the dialog as built | 1 |
| 2, 2b | Decision 1: a count alone; a count and one sentence | 2 |
| 3 | Several, with a selection | 3 |
| 4 | Decision 4: Working Copy, saying it | 4 |
| 5 | Beside both other notices, in a short window | 5 |
| 6, 6b | Decision 2: sites only; full addresses behind one more press, a hundred, one long; decision 3's line | 6 |
| 7 | Still counting; could not be counted | 7 |

Waits for: the four decisions. The sheet recommends a count and one sentence, sites only, saying
plainly that nothing removes the entries, and saying it for a Working Copy.

### 15. Loose files

[Brief](../../specs/2026-11-30-loose-files-ui-brief.md), #830. Sheet `LooseFiles.dc.html`.

| Frame | Draws | Brief state |
| --- | --- | --- |
| 0 | The export dialog without a fourth choice | The dialog as built |
| 1, 1b | Files chosen for one Capture; no screenshot; a legacy HTML Capture; three names for three PDFs | 1 |
| 2 | One Selector with matches, and one with none, held with a reason | 2, 4 |
| 3 | What Files lists for each scope | 3 |
| 5, 6 | Several picked; writing, written, cancelled, partly failed | 5, 6 |
| 7 | The rows that go if Files exists | 7 |

Waits for: question 1 of the plan, whether loose files join the export dialog. The frames show
the dialog both ways.

### 16. Remove a Note's tag

[Brief](../../specs/2026-11-30-remove-note-tag-ui-brief.md), #2284, building on #859. Sheet
`RemoveNoteTag.dc.html`.

| Frame | Draws | Brief state |
| --- | --- | --- |
| 1, 1b | No tags, one, a long name; many wrapping at the narrowest header | 1 |
| 2 | The control three ways: on the pill (rest, hover, keyboard), in a popover, in a context menu | 2 |
| 3, 4 | Removed with no Capture; with a Capture under "No" and "Yes"; the Capture deleted | 3, 4 |
| 4b | The answer "Ask" as a dialog | 4 |
| 5, 6 | Write failed; a Shared Case where another member applied the tag | 5, 6 |

Waits for: triage of the issue, then the two decisions. The sheet recommends the control on the
pill and leaving the Capture's tag in place.
