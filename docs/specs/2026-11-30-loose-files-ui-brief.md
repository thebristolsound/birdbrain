# Loose files in the export dialog UI brief

Date: 2026-11-30
Audience: the designer working in the "Birdbrain UI" design project. Engineering contact: the
maintainer.
Status: not approved. First the maintainer answers question 1 of the plan: do loose files join the
export dialog, or stay as quick controls beside the thing they export? This "Files" choice exists
only under the first answer. The plan's recommendation keeps the viewer's **Download** menu and
routes the rest through the dialog.
Source: slice L3 of the [loose-file export plan](https://github.com/thebristolsound/birdbrain/blob/3732deda582651e2e6f6a7b4ddeb757d9ce83d86/docs/plans/2026-11-15-loose-file-export.md) and
[#830](https://github.com/thebristolsound/birdbrain/issues/830). Code was read at `4fb2a2ef1`.

## The problem

A loose file is a single file or a CSV that leaves Birdbrain with no Manifest and no Certification.
Today each one has its own control, and nothing on it says that it is not an Evidence Package. The
CSV of matches has three labels.

## What exists today

| Scope | Control | Output |
| --- | --- | --- |
| One Capture | **Download** in the viewer: MHTML archive or HTML page, PDF report, Screenshot (PNG) | A stored file, or a rendered PDF |
| One Selector | Menu: "Export matches to CSV". Detail rail: "Export CSV" | The same CSV |
| All Selectors | Signals: "Export all matches (CSV)" | Every match in the Case |
| One Tag | Menu, "Export…": "Evidence Package…", "Copy as markdown" | Opens the dialog, or copies text |

A Note has none. A background or launched Capture also holds a page PDF and a Transaction Record,
and no loose control offers either.

## Already drawn: do not redraw

Frame G of [`docs/design-handoff/2026-11-17-one-row-chrome/`](https://github.com/thebristolsound/birdbrain/tree/3732deda582651e2e6f6a7b4ddeb757d9ce83d86/docs/design-handoff/2026-11-17-one-row-chrome) is the export dialog. The
[plan it was drawn from](https://github.com/thebristolsound/birdbrain/blob/3732deda582651e2e6f6a7b4ddeb757d9ce83d86/docs/plans/2026-11-15-consolidation-phase-0-design-bundle.md) asks for a scope
line, three choices and a footer, and keeps loose files out.

## Fixed decisions

1. The dialog's three choices and their words stay as they are.
2. The maintainer ruled that loose files do not join the export dialog now. The quick controls stay
   where they are, and #830 decides the rest
   ([decision 6](https://github.com/thebristolsound/birdbrain/blob/3732deda582651e2e6f6a7b4ddeb757d9ce83d86/docs/plans/2026-11-15-chrome-capture-export-consolidation.md)).
3. Per-item export of a Note, Selector or Tag makes an Evidence Package from the Captures it points
   to. A Capture needs none of its own, because selecting one already exports it
   ([ruling](https://github.com/thebristolsound/birdbrain/issues/830#issuecomment-5430493504)).
4. The same intake rejected an unsigned file for each item that looks like an export, because a
   recipient can mistake it for evidence, and kept the CSV as it is
   ([ruling](https://github.com/thebristolsound/birdbrain/issues/830#issuecomment-5419966218)). A
   "Files" choice in the export dialog sits close to what that rejected. Say how the design keeps
   them apart.
5. A Working Copy's label has to carry weight, so that no one takes it for evidence
   ([ADR-0010](../adr/0010-evidence-package-vs-working-copy.md)). A Files choice is held to the same
   test here, as the maintainer [confirmed](https://github.com/thebristolsound/birdbrain/pull/2325#issuecomment-7319760995).

## What the "Files" choice would do

The plan says that it lists the loose outputs available for the scope, each with its file type.
Nothing more is ruled. Draw it as a proposal.

## States to draw

1. Files chosen, scope one Capture with all three outputs; with no screenshot; a legacy HTML
   Capture.
2. Scope one Selector with matches, and with none.
3. Scope one Tag, one Note, the whole Case, and a selection of Captures. Say what is listed for
   each.
4. A scope with nothing to list: is the choice absent, or held with a reason, as Case Archive is for
   a selection?
5. One output picked, several picked.
6. Writing, written, cancelled at the save box, failed.
7. The rows that go if this choice exists, and where the Operator who used them is sent.

Draw each in dark and light.

## Other open questions in the plan, which the frames can inform

- Does each loose file say that it is not an Evidence Package? The plan recommends a first line or a
  note beside it. Show where the dialog says so in either case.
- Is "PDF report" the right name, when the report inside an Evidence Package is a different
  document? Propose a name. A background Capture's stored page PDF is a third.

The plan also asks which items ship for each kind. That is settled for #830: each kind exports the
signed package for its Captures, and a later
[correction](https://github.com/thebristolsound/birdbrain/issues/830#issuecomment-5474221815) puts the
PDF report, the CSV and copy as markdown outside it. Listing them under Files needs a ruling of its
own.

## Questions for the designer

1. How is Files told from Working Copy, which is also unsigned and for the Operator's own use?
2. Customise contents, purpose or authority, and the trusted-time notice do not apply. What replaces
   them?
3. Does one press write several files, and where do they go?
4. How does a one-click path stay one click for the screenshot of the Capture on screen?

## Out of scope

Database table and log exports in Settings, what a file contains, and the other three choices.

## Deliverable

Frames for each state, with the dialog both with and without the fourth choice, so that question 1
can be answered from them, and wording for the choice's one-line description.
