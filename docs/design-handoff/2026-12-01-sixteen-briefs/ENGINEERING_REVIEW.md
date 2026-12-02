# Engineering review: sixteen briefs

Bundle date: 2026-12-01. Answers the sixteen briefs dated 2026-11-30 in `docs/specs/`. One row
per sheet; `HANDOFF.md` maps each sheet's frames to its brief's states. Fill **Verdict**
(Accept / Modify / Reject), **Size** (S/M/L), and **Constraint** per row, and add a row for any
frame that needs its own verdict.

## Behavior ruled

| # | Sheet | Brief | Design call | Verdict | Size | Constraint |
|---|---|---|---|---|---|---|
| 01 | `PersonaBackground.dc.html` | #1499 | A second Recapture action, "Recapture with Persona...", opens a dialog whose send stays unavailable at "No Persona"; the paste dialog gains a "Capture as" row only while a Persona exists; Capture details takes a Persona row; the Persona row shows count, earliest expiry and a hint | | | |
| 02 | `LaunchedPersona.dc.html` | #1833 | One summary line for the stores with per-store counts behind Details; one fixed-key warning line; the two limits once on the Personas screen | | | |
| 03 | `DatabaseRecovery.dc.html` | #1739, #1740 | A startup window before the database opens; "Database copies" replaces "Pre-Migration Snapshots" with two kinds of copy and an Undo after a restore. Corrected 2026-12-02: frame 8 compares with today's 134-word confirmation; frame 10 adds the restore refused while another program has the database open; following the operating system's theme is proposed, not required | | | |
| 04 | `Encryption.dc.html` | #2319 | A setup window in three steps, the existing-installation prompt with deferrals, conversion with resume, launch prompts for passphrase and recovery code, and the in-app rows. Corrected 2026-12-02: step 1 says the recovery code always works and that on Linux with no credential store Birdbrain also asks for a passphrase | | | |
| 05 | `ToolReport.dc.html` | #2299 | One Tool report tab with a dashed "not anchored" pill for a preview and a filled "anchored" pill after commit; Read as tool report in Properties. Corrected 2026-12-02: the suggested Source Class stays and "Set in Properties" is dropped, since no release has the control | | | |
| 06 | `PopupVpnWarning.dc.html` | #2060 | The warning takes the popup's action row, in the app's words, with "Don't capture", Continue, and a mute link | | | |
| 07 | `ExtensionOutOfDate.dc.html` | #631 | One advisory line on the dashboard card and the status rows when versions differ or none is reported | | | |
| 08 | `WaybackBlocked.dc.html` | #898 | "Birdbrain blocked N requests" in the pane line, on a second line below 420 pixels | | | |
| 09 | `StoreListing.dc.html` | #1248 | A padded 128-pixel icon, listing copy, five screenshot compositions, two tiles | | | |

## A decision comes first

| # | Sheet | Brief | Recommended option | Verdict | Size | Constraint |
|---|---|---|---|---|---|---|
| 10 | `CollectMedia.dc.html` | #2309 | Collect media in the Capture's actions menu; a picker grouped by whether a row sends a request | | | |
| 11 | `CaptureMethod.dc.html` | #1816 | A "How it was taken" section in Capture details above Chain of custody | | | |
| 12 | `BatchView.dc.html` | #2124 | The Batch list in the status control's popover (option B). Corrected 2026-12-02: frame 5's Skipped row adds the two Case refusals and every link source refusal | | | |
| 13 | `Companion.dc.html` | #1500 | A "Declared as" selector in the popup; one shape for the eight ways of storing nothing | | | |
| 14 | `DeletedCaptures.dc.html` | #608 | A count and one sentence, sites behind a link, above the export dialog's footer | | | |
| 15 | `LooseFiles.dc.html` | #830 | A "Single files, not an Evidence Package" choice below the three packages | | | |
| 16 | `RemoveNoteTag.dc.html` | #2284 | A remove control on the pill; the Capture keeps its tag | | | |

## Cross-cutting

| # | Item | Design call | Verdict | Size | Constraint |
|---|---|---|---|---|---|
| C1 | Tokens and type | Colors are the Birdbrain design system's tokens, inlined per sheet as CSS variables with a `dark` class; Inter and JetBrains Mono at the app's sizes; radii 2, 4 and 6 | | | |
| C2 | Status tiers | Nominal dot, advisory hollow ring, problem triangle, as the palette spec rules | | | |
| C3 | Wording | Every quoted string is proposed; strings the app ships keep their text | | | |
