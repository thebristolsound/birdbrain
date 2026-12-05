# Deleted Captures in the export dialog UI brief

Date: 2026-11-30
Audience: the designer working in the "Birdbrain UI" design project. Engineering contact: the
maintainer.
Status: not approved. Four presentation decisions wait for the maintainer, with none ruled on,
and two facts in the issue no longer hold (see "Settle first" and the fourth decision). These come
before any build. Draw the options so that they can be decided.
Source: [#608](https://github.com/thebristolsound/birdbrain/issues/608), its
[brief of 2026-08-23](https://github.com/thebristolsound/birdbrain/issues/608#issuecomment-5385316933)
and [ADR-0009](../adr/0009-selection-exports-ship-the-full-manifest.md). Code was read at `4fb2a2ef1`.

## The problem

Deleting a Capture removes its files. Its address, time and hashes stay in the Manifest, which only
grows, and go out with every Evidence Package. The delete dialog says so. The Operator meets the
consequence months later, at the export, where nothing says it. The export dialog is the last place
to notice.

## What exists today

- **Delete dialog**: "Deleting is not redacting." and a sentence that the address, time and hashes
  stay and ship "in every export that includes the audit trail".
- **Export dialog** (`ExportDialog.tsx`), 480 pixels wide: three choices, Evidence Package, Working
  Copy and Case Archive. Under **Customise contents**, "Manifest (always the full chain)" is locked
  on. Two notices can show: the demonstration Case, and Captures without trusted time.
- **The preflight** behind it counts Captures and their trusted time. It reads no deletions.
- A selection export says "The full Manifest chain is included."

## Already drawn: do not redraw

Frame G of [`docs/design-handoff/2026-11-17-one-row-chrome/`](https://github.com/thebristolsound/birdbrain/tree/3732deda582651e2e6f6a7b4ddeb757d9ce83d86/docs/design-handoff/2026-11-17-one-row-chrome) is the export dialog. The
dialog is built. Add to what is there.

## Settle first

The issue requires the count to match a number the export already computes, the Captures the chain
holds and the Case does not. That number leaves out every Capture with a recorded deletion, so it
does not count the Captures this feature is about (`resolveUnreconciledChainCaptures`).
[Confirmed by the maintainer](https://github.com/thebristolsound/birdbrain/pull/2325#issuecomment-7319760995):
the dialog counts recorded deletions, and the existing number stays separate.

## The four decisions, each with options to draw

| Decision | Options |
| --- | --- |
| What shows by default | A count alone. A count and one sentence of consequence |
| How the addresses are revealed | Nowhere. Origins only, such as `ferrylog.example`. Full addresses behind one more press |
| What the Operator can do | Nothing, said plainly. Cancel. Nothing in the app removes an address today; [#583](https://github.com/thebristolsound/birdbrain/issues/583) proposes it |
| Whether it shows when the Manifest is not going out | For a Working Copy, which holds no Manifest: say nothing, or say that this choice leaves them out |

On the second: the triage brief says that origins only may be the better trade, because the Operator
may be sharing a screen.

On the fourth: the issue was written when the audit trail could be left out. An Evidence Package now
always holds the full Manifest, and **Integrity verification** only decides whether the export
checks the files. A Case Archive holds the Manifest too, and the issue does not mention it.
[Confirmed by the maintainer](https://github.com/thebristolsound/birdbrain/pull/2325#issuecomment-7319760995):
the notice covers the Case Archive.

## Fixed

From the issue's criteria:

1. Before anything is written, the dialog says that the Manifest holds entries for Captures that no
   longer exist, and how many.
2. The addresses are reachable and are not in view when the dialog opens.
3. Leaving something out of the package is never offered as the remedy.

Constraint: the Operator may be sharing a screen, and these are addresses they already tried to
remove. A list must not read as an accusation.

## States to draw

1. No deletions: the dialog as it is.
2. One, and several, with Evidence Package chosen.
3. Several, with a selection.
4. Working Copy chosen, and Case Archive chosen.
5. Beside the trusted-time notice and the demonstration notice, at 85 percent of a short window.
6. Addresses revealed, in each option; a hundred of them; one very long.
7. Still counting. Could not be counted. A failed read must not look like a count of zero.

Draw each in dark and light.

## Questions for the designer

1. Is it an advisory or plain information under the
   [palette spec](2026-11-17-palette-contrast-overhaul-design.md)? Nothing has failed.
2. Where does it sit so that an Operator reads it before pressing **Export**, without a press to
   dismiss?
3. How does one sentence say what will ship without blame, with no remedy to offer?
4. Does hiding the addresses again need its own control?

## Out of scope

Removing addresses from the Manifest, the delete dialog's words, the report, and any change to what
ships.

## Deliverable

Frames for each option, with exact wording. The maintainer rules on the four with the frames in
hand.
