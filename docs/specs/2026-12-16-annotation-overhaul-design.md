# Annotation overhaul design

Status: the maintainer signed off this design on December 16, 2026. None of it is built.

This spec records what the annotation overhaul decided and what to build, including the wording and
the timings. It comes from the design canvas and from a read of the tree at `fce25185b`. No
implementer has tested the file names it cites.

## Problem

The annotation overhaul UI brief asks for one design for how an Operator draws on a Capture's
screenshot, explains what they drew, hides parts of the image in a report, reviews other members'
annotations in a Shared Case, and exports the result. The brief adds text labels, free-draw and pin
search to the editor in the tree. It makes a pin's note a Note, and it brings image Exhibits into
the same editor.

## Where the design lives

The design canvas is "Annotation overhaul": <https://claude.ai/artifact/HxnxmQ8GBwmXTp4TmSdApP>. The
link opens for the maintainer only. It has four pages.

- **Interactions.** Three working editors (dark, light, and tools docked to the side) and the motion
  sheet. The working editor is the reference for behavior and motion. It is a design prototype, not
  code to copy into the app.
- **Screens · Dark** and **Screens · Light.** The same 26 states in the app's shell. These are the
  reference for layout in each theme.
- **Overview and reference.** Tools and keyboard, wording, the report page, the signed-off decisions,
  and the engineering spec.

Everything on the reference page is reproduced below, so the build does not depend on the canvas
being reachable. The canvas uses invented data: Persona Harbor Desk, Case Ferry Line, site
`ferrylog.example`, members R. Vance and J. Lind.

The 26 states, by frame name:

- **Viewing:** `V2-Viewer` (with annotations), `R-ViewEmpty`, `R-ViewOthers` (another member's
  annotations), `R-HtmlView` (the Page view, which takes none).
- **Editing:** `V2-Edit`, `R-EditDraw`, `R-EditMulti`, `R-HighZoom`, `R-TallPage`, `R-TextLabel`,
  `R-FreeDraw`, `R-ToolBar` (tools docked to the side rail), `R-SaveFailed`.
- **Pins:** `R-PinDrop`, `R-PinsTab`, `R-NotesPin`, `R-NotesMention`, `R-PinSearch`,
  `R-PinSearchEmpty`, `R-PinSearchOpen`.
- **Redaction:** `V2-Redaction`, `R-RedactionPreview`.
- **Shared Cases:** `R-SharedLayers`, `R-SharedOff`.
- **Other:** `R-ImageExhibit`, `V2-Export`.

## Rules the brief fixed

| Rule from the brief | How the design keeps it |
| --- | --- |
| Annotations never change the stored screenshot or its hash | Annotations are separate records laid over the image. The report page prints the original digest and says the image differs on purpose. |
| A Redaction hides a region only in the report image | Hatched and readable in the editor, solid black only in Preview report and report.html. No screen says removed or deleted for a Redaction. |
| Coordinates are in screenshot pixels | Every readout, size, and position is in image pixels at any zoom. Handles, pins and readouts draw at screen size and do not scale with the image, as on the high-zoom screen. |
| A member's annotations cannot be edited by others | Other members' annotations cannot be selected, moved, resized, or deleted. Their pins open the note read-only. |
| Pin numbers are stable per author and never reused | A new pin takes the next number after the highest that author has ever used. Deleting leaves a gap, shown in the Pins tab. |
| Terms on screen | Annotation, Pin, Redaction. The Capture list bookmark stays a Favorite. |

## Decisions, signed off

The brief left these ten open. The maintainer decided them on December 16, 2026.

| Decision | Status | What was decided | Note for the build |
| --- | --- | --- | --- |
| 01 Toolbar position | Changed | A centered bar by default. The Operator can dock the tools to a side rail from the toolbar. | Was: rail by default. The bar floats over the bottom edge of the image; docking the tools to the rail avoids that. |
| 02 Pin color | Approved | A pin takes its author's member color on screen and in the report. Pins have no color choice. | Changes how pins look in every report. |
| 03 Redactions and pins | Approved | A Redaction draws over everything, pins included. A pin under one gets a warning; its note still prints in the legend. | A printed pin note can describe what the Redaction hides; the warning is the guard. |
| 04 Whose annotations export | Approved | Every member's. Each legend names the author. | No per-member choice in the export dialog. |
| 05 Layers and export | Approved | Hiding a member's annotations in Layers changes only what you see. Export ignores it. | The Layers panel says so in its footer. |
| 06 Tools while hidden | Approved | Drawing tools are disabled while annotations are hidden. Hand and Select stay. Shift+A shows them again. |   |
| 07 New keys | Approved | E, T, D, Shift+A, [ and ], /, Ctrl+Shift+F, Ctrl+A and the arrow keys to nudge. | None of the new keys is taken in the editor today, which has V R A H X P, Esc, Delete, Ctrl+Z, Space and + − 0 1 (keyboardShortcuts.ts). Two overlaps at app level, seen in the prototype: while annotating, Ctrl+A must go to the editor, and Esc must close an open menu before it leaves the editor. App-level handlers in the tree were not read. |
| 08 Toolbar choice is remembered | Approved | Per Operator on this installation, for every Case. | Needs somewhere to be stored. |
| 09 Failed-save wording | Approved | The banner gives the reason and the retry. Done reads **Waiting to save**. |   |
| 10 Deleted-pin wording | Approved | "Pin {n} deleted. Numbers are never reused." |   |

## Alternatives rejected

- **A side rail as the default toolbar.** The design first put the tools on a rail, so nothing
  covered the image. The maintainer chose the centered bar as the default and kept the rail as an
  option.
- **Every pin red.** Two authors' pins with the same number looked alike.
- **Pins drawn above Redactions,** or no pin allowed under one. A Redaction that a pin can sit on
  hides less than it shows in the editor.
- **A choice of members in the export dialog,** or exporting only the Operator's own annotations.
  The brief chooses by kind of annotation.
- **Leaving members hidden in Layers out of the report.** Layers is a view setting.
- **Showing annotations again when the Operator picks a drawing tool.** The design disables the
  drawing tools instead.
- **Remembering the toolbar position for each Case.** The design remembers it for the Operator.
- **Crop and blur.** The brief rules both out.

## What changes from the editor in the tree

Found by reading `src/renderer/components/captures/annotation/` at `fce25185b`.

| Today | After the overhaul |
| --- | --- |
| Tools: select, rect, arrow, highlight, redact, pin, hand (`AnnotationTool` in `useAnnotationEditor.ts`). | Adds text label and free-draw. `AnnotationShape` in `src/shared/types.ts` needs two new kinds. |
| Keys: V R A H X P, Esc, Delete, Ctrl+Z, Space, + − 0 1 (`keyboardShortcuts.ts`). | Adds T, D, E, Shift+A, [ and ], /, Ctrl+Shift+F, Ctrl+A and the arrow keys. The listener is on `window`, so Ctrl+A and Esc need checking against app-level handlers. |
| Esc deselects. | Esc closes an open popover or pin note, or clears the selection. With nothing to clear, it leaves the editor. |
| One selection (`selectedId`). | Several: Shift-click, a dragged box, Ctrl+A. They move and delete together. |
| One color and one stroke for every tool, kept in `localStorage` (`birdbrain.annotation.color`, `birdbrain.annotation.strokeWidth`). | Each drawing tool remembers its own color. The toolbar position is remembered too. |
| A deleted pin leaves the undo history (`discardShape`), because its backing record is gone. | The design shows an Undo toast after any delete. See open question 1. |
| `PinLegend.tsx` lists the pins. `PinCommentPopover.tsx` holds a pin's comment. | A Pins tab in the details rail, grouped by author. A pin's note is a Note anchored to the pin. |
| Pins are one color. | A pin takes its author's member color on screen and in the report. |
| A toolbar over the viewer. | While annotating, the viewer header carries undo, zoom, saving, and Done. Tools are a centered bar on the bottom edge, or a rail when docked. |

## Tools

| Tool | Key | Color | Stroke or size | Behavior |
| --- | --- | --- | --- | --- |
| Hand | `Space` hold | — | — | Pans. Works from inside every other tool while held, and returns to that tool on release. |
| Select | `V` | — | — | Click to select, Shift-click to add, or drag a box round several. Drag to move, arrow keys to nudge, Delete to remove. Only your own annotations can be changed. |
| Rectangle | `R` | 7 colors | Stroke 1–10 pixels | Shift draws a square. A size readout follows the corner. Resizes from eight handles. |
| Arrow | `A` | 7 colors | Stroke 1–10 pixels | Drag from the tail to the point. Shift keeps to 45° steps. Readout shows length and angle. Either end drags to a new place. |
| Highlight | `H` | 7 colors at 40% | — | A see-through band drawn across words. No stroke. Resizes from eight handles. |
| Text label | `T` | 7 colors, as the fill | S, M, L | Click to place, type, Enter to finish, Shift+Enter for a new line. Double-click a label to edit its text in place. Drag a side handle to set the wrap width. The text turns black or white to stay readable on its fill. **New.** |
| Free-draw | `D` | 7 colors | Stroke 1–10 pixels | Records the stroke as drawn, lightly smoothed. Eight handles scale it. **New.** |
| Pin | `P` | The author's member color | — | Takes the next number among its author's pins; numbers are never reused. Opens a Note anchored to the pin. Prints in the same color in the report. |
| Redaction | `X` | Hatched in the editor, solid black in the report | — | Hides the area in report.html images only. Draws over everything, pins included. Resizes from eight handles. Preview report shows the printed result. |

Tool buttons have five states. Idle shows the icon alone. Hover fills with the ink tint and shows a
tooltip with the key after 350 ms. Pressed dips to 92%. Active takes the accent tint, which slides
between tools. Disabled drops to 35% and applies to drawing tools while annotations are hidden; Hand
and Select stay enabled.

## Keyboard

Single keys work only while annotating and when no text field has focus.

| Action | Keys | Action | Keys |
| --- | --- | --- | --- |
| Start or stop annotating | `E` / `Esc` | Show or hide annotations | `Shift A` |
| Undo | `Ctrl Z` | Redo | `Ctrl Shift Z` |
| Delete selected | `Delete` `Backspace` | Pan from any tool | `Space` hold |
| Zoom in / out | `+` / `−` | Fit width / actual size | `0` / `1` |
| Next pin / previous pin | `]` / `[` | Search pin notes in the Case | `Ctrl Shift F` |
| Finish a text label or pin note | `Enter` | New line | `Shift Enter` |
| Mention in a pin note | `@` then `↑` `↓` `Enter` | Search pins on this Capture | `/` |
| Select all of yours | `Ctrl A` | Nudge the selection 1 pixel / 10 pixels | `←↑↓→` / `Shift` + arrow |

## Behavior

| Action | Behavior |
| --- | --- |
| Start and stop | E or the Annotate button starts; Esc or Done leaves. Esc first closes an open popover or pin note, or clears the selection. Done waits while a save has failed. |
| Search pins | / filters the pins on this Capture. Ctrl+Shift+F searches pin notes across the Case, grouped by Capture; arrow keys move, Enter opens. |
| Select | Click one. Shift-click adds or removes. Dragging from empty space draws a box and selects every one of your annotations it touches. Ctrl+A selects all of yours. |
| Move | Drag any selected annotation and the whole selection moves. Arrow keys move 1 pixel, with Shift 10 pixels. |
| Resize | One annotation at a time. Eight handles on rectangle, highlight, Redaction and free-draw; two ends on an arrow; left and right handles on a text label. Pins do not resize. |
| Edit a text label | Double-click it with Select, or click it with the Text label tool. The text is selected, ready to replace. Enter keeps the change as one undo step; Esc puts the old text back; clearing the text deletes the label. |
| Delete | Delete or Backspace. A toast offers Undo for 6 seconds. Deleting a pin retires its number. |
| Undo and redo | Every draw, move, resize, recolor and delete is one step. The live editor keeps 50 steps. |
| Saving | On its own, about 0.8 s after the last change. On failure it retries every 30 s, the header shows "Not saved" with Retry, and Done waits. |
| Hidden | Shift+A hides every annotation. Drawing tools are disabled until they are shown again. |
| Reduced motion | Every animation and transition is switched off under prefers-reduced-motion. |

## What each annotation stores

What the design needs, not a storage format. All positions are screenshot pixels.

| Kind | What it needs stored | Limits used in the live editor |
| --- | --- | --- |
| Rectangle | `x, y, w, h` · color · stroke 1–10 pixels | Smaller than 4 × 4 pixels is discarded. |
| Arrow | `x1, y1, x2, y2` (tail, then point) · color · stroke 1–10 pixels | Shorter than 10 pixels is discarded. |
| Highlight | `x, y, w, h` · color, drawn at 40% | At least 12 pixels tall. |
| Text label | `x, y` · text · fill color · size S, M or L · wrap width, if set | Wrap width at least 60 pixels. An empty label is discarded. |
| Free-draw | the points as drawn · color · stroke 1–10 pixels | Needs more than two points. Smoothing is a drawing detail, not stored. |
| Pin | `x, y` · number · its Note | No color: drawn in the author's member color. |
| Redaction | `x, y, w, h` | Smaller than 4 × 4 pixels is discarded. |
| Every kind | author · created time · the Capture or image Exhibit it belongs to | Drawn in the order created. In the report, Redactions draw last. |

The tree's `AnnotationShape` already has `rect`, `redact` (with `mode: 'solid'`) and `pin` (with
`number` and `pinId`). The overhaul adds text labels and free-draw strokes, and needs an author on
every shape for Shared Cases.

## Remembered settings

| Setting | Value |
| --- | --- |
| Toolbar position | bar or rail. Default bar. |
| Color for each drawing tool | One of the seven. Each tool remembers its own. |
| Stroke width | 1–10 pixels, shared by rectangle, arrow and free-draw. |
| Each member's Layers switch | On or off. Affects only this Operator's view. |

## Sizes and tokens

From the Birdbrain design system. Colors drawn on the image keep their light-theme values, because
the image does not change with the theme.

| Part | Size | Tokens |
| --- | --- | --- |
| Tool button | 32 × 32 pixels, 4 pixels radius, 16 pixels icon, 2 pixels between buttons | Active: `--color-accent-subtle` fill, `--color-accent` icon. Hover: `--color-hover` |
| Rail, when docked | 44 pixels wide, full height of the viewer | `--color-surface`, right border `--color-border` |
| Bar | 46 pixels tall, 6 pixels radius, centered, 16 pixels above the bottom edge | `--color-elevated`, border `--color-border-strong`, `--shadow-menu` |
| Header controls | 28 pixels tall, 4 pixels radius, 12 pixels text: the one control size | `--color-control`, `--color-card` |
| Hint and toast | Hint 30 pixels pill, toast 6 pixels radius; 74 pixels above the bottom edge to clear the bar, 22 pixels when the tools are docked | `--color-elevated`, `--shadow-menu` |
| Selection | 1.5 pixels outline 4 pixels outside the shape, 9 pixels square handles, 11 pixels round ends on arrows | #4f52e0 in both themes |
| Pins | 26 × 32 pixels teardrop, tip on the point | `--color-member-1` to -4 , light-theme values in both themes |
| Other members' annotations | 45% opacity, 100% on hover, name tag above | Tag dot in the member color |

## Motion

Springs and curves are the design system's. Every animation and transition is off under
`prefers-reduced-motion`.

| Tool | Trigger | What moves | Timing |
| --- | --- | --- | --- |
| Toolbar | Hover, press, pick a tool, or press its key | Hover fills with the ink tint. Press dips to 92%. The selected-tool highlight slides to the new tool with a slight overshoot. The tooltip waits 350 ms, then fades in and slides 4 pixels. | Fill 150 ms · press 120 ms · slide 320 ms (.22, 1.2, .36, 1) · tooltip 180 ms |
| Hint | Tool changes | A pill at the foot of the canvas names the tool's gesture and key, rising 6 pixels. It hides while you draw and while a toast shows. | 220 ms (.16, .84, .32, 1) |
| Rectangle | Drag, release | While dragging, the outline draws in its final color and stroke, and a mono size readout tracks the corner. Shift keeps it square. On release the shape settles from 97% and the eight handles pop in one after another. | Settle 220 ms spring (.34, 1.56, .64, 1) · handles 200 ms, 20 ms apart |
| Arrow | Drag, release | The shaft and head follow the cursor with a readout of length and angle. Shift snaps to 45°. On release the head pops 40% → 118% → 100%. | Head 300 ms spring |
| Highlight | Drag across words | The band shows at 80% while dragging, then dries to 42% over the words. A multiply blend keeps the text sharp. | Dry 450 ms ease-out |
| Text label | Click, type, Enter | Clicking places a label with a live caret, and the field grows as you type. Enter commits; Escape or clicking away commits too, and an empty label vanishes. The ink switches to black or white to stay readable on its color. | Settle 220 ms spring |
| Free-draw | Draw, release | The stroke follows the cursor through a smoothed curve, so it never looks jagged. On release it settles from 2 pixels heavier to its set width. | Settle 220 ms ease-out |
| Pin | Click, write, Enter | The pin drops from 18 pixels above, overshoots and settles; a ring ripples once from its tip. Its note pops open 100 ms later with the cursor already in it. Enter saves, and the new row in Pins flashes the accent tint and fades. | Drop 460 ms · ripple 620 ms from 160 ms · note 170 ms from 100 ms · row 1.8 s |
| Redaction | Drag, release, preview | The draft is a dashed outline with a size readout. On release the hatching wipes in from left to right, then "Hidden in report" rises beneath it. Preview report fades the hatching to solid black, as the report will print it. | Wipe 280 ms · tag 200 ms from 180 ms · preview 220 ms |
| Select and move | Hover, drag | Your own annotations show a faint accent outline on hover; other members' come up from 45% to full. Dragging lifts the shape on a soft shadow, which settles on release. | Outline instant · lift 200 ms |
| Delete and undo | Delete key or Delete button | The shape shrinks to 94% and fades, then a toast rises from the foot with Undo and a draining progress line. Undo puts the shape back in place. | Leave 170 ms · toast 260 ms with a 2 pixels overshoot · drain 6 s linear |
| Color and stroke | Swatch at the rail foot | The panel rises from the swatch. Swatches grow to 115% on hover, and the chosen ring moves to the new color. Each tool remembers its own color: highlight starts yellow, arrow orange. | Panel 150 ms · swatch 140 ms spring |
| Saving | Any change | "Saving…" fades in with a small spinner. After 900 ms of quiet a check draws itself and "Saved" settles in muted text. | Fade 200 ms · check 320 ms |
| Show or hide | Eye button or Shift A | The whole annotation layer fades out and back. | 250 ms ease-out |
| Zoom | Plus, minus, or the percentage to fit | The screenshot scales from its top-left corner, so what you were looking at stays put. | 280 ms ease-out |
| Resize | Drag a handle on a selected rectangle, highlight, or Redaction | Handles fill with the accent on hover and show the resize cursor for their edge. The shape follows the cursor with a live size readout, and never collapses below 6 pixels. | Hover instant · no easing while dragging |
| Pins and Layers tabs | Click a tab | The underline slides and stretches to the chosen tab; the panel content cross-fades in. | Underline 280 ms · content 200 ms |
| Layers | Switch a member's annotations | The switch knob springs across and the track fills. That member's annotations fade out or in on the screenshot, and the row says hidden. | Knob 200 ms spring · fade 250 ms |
| Mention | Type @ in a pin note | A list of pin notes, members and Captures rises under the text and filters as you type. Arrow keys move the highlight; Enter or Tab inserts the mention. | List 150 ms · highlight 120 ms |
| Failed save | A save that cannot be written | **Saved** gives way to a red **Not saved** chip that nudges once sideways, a banner with the reason slides down over the canvas, and Done dims. Retry returns to **Saving…**, then the check draws. | Chip nudge 320 ms · banner 240 ms · Done 200 ms |
| Select several | Drag from empty space, or Shift-click | A thin accent box follows the pointer; on release every annotation it touches takes a selection outline, without handles, and the hint counts them. Dragging one moves them all, lifted together. | Outlines 160 ms |
| Tools while hidden | Shift+A, or the eye button | Annotations fade out, drawing tools dim to 35% and the hint reads **Annotations hidden**. Picking a dimmed tool does nothing but nudge the eye button, tinted in the accent, to show where to turn them back on. | Fade 250 ms · nudge 320 ms |
| Start and stop | E or Annotate; Esc or Done | The viewer and the editor cross-fade in place: the captures list folds away, the header swaps its tabs for the annotation controls and the bar rises from the bottom edge. Leaving reverses it. | Fade 220 ms · bar 320 ms |
| Tools: rail or bar | The last button in the toolbar | Switching to the bar: it rises 12 pixels into place at the bottom center while the screenshot re-centres in the freed width, and the hint lifts to sit above it. Docking back: the rail slides in 8 pixels from the left. The active-tool tint keeps sliding between tools in both: along the bar or down the rail. | Bar 320 ms · rail 240 ms · screenshot and hint 280 ms |

## Wording

Every string in the editor. Words in braces are filled in. On screen the terms are Annotation, Pin
and Redaction; the Capture list bookmark stays a Favorite.

### Tooltips and hints

A tooltip is the tool name and its key. The hint shows above the toolbar while the tool is active.

| Tool | Tooltip | Hint while the tool is active | Key |
| --- | --- | --- | --- |
| Annotate button | Annotate |   | `E` |
| Hand | Hand | Drag to pan | `Space` |
| Select | Select | Click to select. Drag to move. | `V` |
| Rectangle | Rectangle | Drag to draw. Shift for a square. | `R` |
| Arrow | Arrow | Drag from tail to point. Shift snaps to 45°. | `A` |
| Highlight | Highlight | Drag across text | `H` |
| Text label | Text label | Click to place. Enter to finish. | `T` |
| Free-draw | Free-draw | Drag to draw | `D` |
| Pin | Pin | Click to drop a pin | `P` |
| Redaction | Redaction: hidden in the report only | Drag over what the report should hide. The Capture keeps the original. | `X` |

### Labels and messages

| Element | Wording | Key |
| --- | --- | --- |
| Redaction tag | Hidden in report |   |
| Drawing tool, while annotations are hidden | Tooltip: Show annotations to draw · Hint: Annotations hidden | `Shift A` |
| Several selected | {n} selected. Drag to move. Delete removes. |   |
| Swatch | Color and stroke · For labels: Label text adapts to stay readable. |   |
| Text label, while typing | Enter to finish. Shift+Enter for a new line. |   |
| Text label, selected | Double-click to edit the text |   |
| Text label, editing again | Enter to finish · Esc cancels | `Esc` |
| Show or hide | Hide annotations · Show annotations | `Shift A` |
| Preview report | Preview report · Tooltip: As report.html will show it |   |
| Saving | Saving… · Saved · Not saved |   |
| Done | Done · Tooltip while a save has failed: Waiting to save | `Esc` |
| Pin note field | Add a note. @ to mention. · Footer: Saves as a Note in {Case} | `Enter` |
| Delete toast | Annotation deleted · {n} annotations deleted · Pin {n} deleted. Its number is retired. · Action: Undo | `Ctrl Z` |
| Another member's annotation | {Member} · {kind} · {when} |   |
| Another member's Redaction | {Member}'s Redaction. Read-only. |   |
| Pin under a Redaction | Under a Redaction. The report hides the pin and keeps its note. |   |
| Deleted pin, in the Pins tab | Pin {n} deleted. Numbers are never reused. |   |
| Layers | Yours at full strength. Others dimmed, with a name. · Hiding changes only your view, not the report. |   |
| Annotations panel footer | Pin notes are Notes in {Case}. · Open Notes |   |
| Search pins | Search pin notes | `Ctrl Shift F` |
| Toolbar position | Show tools as a bar · Dock tools to the side |   |

### Empty states

| Where | Heading | Body | Action |
| --- | --- | --- | --- |
| Details rail, no annotations | No annotations yet | The stored screenshot never changes. | Annotate |
| Pins tab, no pins | No pins yet | Drop a pin (P) to add a note. |   |
| Pins tab, filter finds nothing | No pins match "{query}" here |   | Search the Case · Clear search |
| Pin search, no results | No pin notes match "{query}" | Only pin notes are searched. | Search the whole case |
| Layers, member with none | {Member} | No annotations here |   |
| Layers, member who left | {Member} | {n} annotations · left {date} |   |
| Pin with no note | No note | Report legend: (no note) |   |
| Notes, Pin notes filter empty | No pin notes yet | Drop a pin on a Capture to add one. |   |
| Page view |   | Annotations are drawn on the Screenshot view. | Open Screenshot |

### Errors

What failed, then what to do. Annotations stay on screen in every case.

| When | Message | Action |
| --- | --- | --- |
| Save fails: folder read-only | Not saved. The Case folder is read-only. Retrying every 30 seconds. | Retry now · Copy details |
| Save fails: disk full | Not saved. The disk is full. Free some space, then retry. | Retry now |
| Save fails: Capture deleted by a member | Not saved. {Member} deleted this Capture. Your pin notes are kept in Notes. | Open Notes |
| Changing another member's annotation | Only {Member} can change this. You can hide it in Layers. | Open Layers |
| Mention of a pin whose Capture was deleted | {Member} deleted this Capture on {date}. The note is kept. |   |
| Search result whose Capture was deleted | Capture deleted. The note is kept. | Open note |
| Export cannot draw annotations | Couldn't draw annotations on {n} Captures. Export without them? | Export without · Cancel |

### Export and report

| Element | Wording |
| --- | --- |
| Section | Annotations in the report · {n} of {m} Captures |
| Switches | Rectangles and arrows · Highlights · Text labels · Free-draw · Pins and notes |
| Redactions switch | Redactions · Solid black in the report only. The Evidence Package keeps every original. |
| Footnote | Includes every member's annotations. Legends name each author. |
| Report note | This image differs from the original on purpose: {n} annotations and {r} Redactions were drawn for this report. The original is in the Evidence Package. |

## The report page

`report.html` reproduces the screenshot with the chosen kinds of annotation drawn in. Every member's
annotations print at full strength. Redactions print solid black and draw last, over pins too. Under
the image, a legend table lists each pin in its author's color with the author's name and the note.
A pin with no note prints **(no note)**. A pin under a Redaction is covered in the image and still
listed in the legend. Above the image, a note says the image differs from the original on purpose and
that the original is in the Evidence Package with its digest.

## What the working editor leaves out

The screens cover these; the working editor does not.

| Not in the live editor | Where it stands |
| --- | --- |
| Image Exhibits | A screen shows the same editor on an image Exhibit. The live editor only shows the Screenshot view. |
| Opening a search result on another Capture | Pin search lists pins from four Captures, but the live editor holds one. Choosing a result elsewhere shows a line saying so. |
| Details while not annotating | The viewer the live editor returns to shows fixed annotation counts and pin notes. They do not follow edits made in the editor. |
| Another member's pin note | The Pins tab screen shows it opening read-only with Open in Notes. In the live editor the pin is only selected. |

## Out of scope

Crop. Blur. Annotating the Page (HTML) view. Choosing what to export per Capture. Real-time presence.
Revision history. Any change to the Evidence Package or to the stored screenshot.

## Open questions for the build

1. **Undo after deleting a pin.** The tree drops a deleted pin from the undo history because its
   backing record no longer exists. The design offers Undo for six seconds after any delete, pins
   included, and says the pin's number is retired. Either the Note record is kept until the toast
   expires, or pins get no Undo and the toast says so. This is for the maintainer to decide.
2. **Where an annotation's author is stored.** Shared Cases need an author on every shape. Whether
   that is a field on the shape or comes from the record the shapes are saved in depends on the
   collaborative cases design (`docs/specs/2026-09-19-collaborative-cases-design.md`).
3. **Whether the new shape kinds need a schema migration.** If shapes are stored as validated JSON,
   the change is to `src/shared/schemas.ts`. If not, it needs `pnpm db:migration:new`.
4. **Where pin notes live today.** The design makes a pin's note a Note anchored to the pin
   (`src/shared/noteAnchor.ts`). Existing pin comments need a path into Notes.
5. **Export and the evidence path.** Check `src/main/services/export.ts` against the include list in
   `docs/specs/2026-07-31-evidence-affecting-paths-assessment.md`. If it is a blocking file, the
   export slice needs a known-answer test or a written justification.
6. **Shortcuts in the shipped app.** The new keys were checked against the design prototype and
   against `keyboardShortcuts.ts`. App-level handlers for Ctrl+A, Ctrl+F and Esc were not read.

## Build plan

The build plan belongs in a tracking issue, as `docs/agents/issue-tracker.md` describes. No plan
issue exists yet. A first read of the tree suggests thirteen slices: the shape model, the editor
chrome, selecting and editing, color and saving, text labels, free-draw, pins, hiding annotations,
Redaction, Shared Cases, pin search, export and the report, and image Exhibits.
