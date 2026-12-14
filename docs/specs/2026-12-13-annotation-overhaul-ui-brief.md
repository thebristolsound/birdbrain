# Annotation overhaul UI brief

Date: 2026-12-13
Audience: the designer working in the "Birdbrain UI" design project. Engineering contact: the
maintainer.
Status: not approved. The maintainer asked in chat on 2026-12-13 for a design request covering a
full overhaul of the annotation feature and its tools. No scope has been set beyond that ask. The
questions under "For the maintainer" come first, and frames drawn before they are answered can
change.
Source: the [capture annotation design][annotation], the [zoom and pan design][zoom], and the code
read at `38bebed6c`.

## The problem

An Operator marks up a Capture's screenshot to show a reader where something is and what it means.
The editor shipped in April 2026 as a first version with a deliberately small set of tools, and the
original design deferred free-draw, text labels, crop, blur redaction and pin search to a later
version. Since then, Shared Cases gave each member their own drawing on a Capture, and the editor
shows only one of them. The toolbar, the pin popover and the pin legend each grew on their own.

This brief asks for a single design for how an Operator draws, explains, redacts, reviews and
exports marks on a Capture.

## What exists today

- **Where it lives.** The editor is the Screenshot view of a Capture (`CaptureViewer.tsx`). The
  HTML and MHTML views, and other Exhibit kinds, take no marks.
- **The toolbar.** A floating bar at the bottom of the screenshot holds Hand, Select, Rectangle,
  Arrow, Highlight, Redact and Pin, plus zoom, fit, 1:1, undo, redo, delete and a show or hide
  toggle (`CaptureViewerToolbar.tsx`). The hide toggle is disabled while a drawing tool is active.
- **Style.** A Style panel opens above the toolbar while a drawing tool is active. It offers seven
  fixed colors and a stroke slider from 1 to 10. Highlight draws its color at 40% opacity.
- **Keys.** V, R, A, H, X and P pick tools; Space holds the Hand tool; plus, minus, 0 and 1 zoom;
  Delete removes the selection; Ctrl+Z and Ctrl+Shift+Z undo and redo (`keyboardShortcuts.ts`).
- **Pins.** Dropping a Pin numbers it and opens a popover for its note. Numbers are never reused
  after a delete, so a report that cites "pin 3" stays correct. A Pins legend floats in the top
  right corner of the screenshot, and opening a row rings its pin (`PinLegend.tsx`).
- **Redaction.** Redact draws a solid black rectangle. The app shows it as an overlay. The stored
  screenshot and the copy inside an Evidence Package are never changed; the export burns marks
  only into the image reproduced in `report.html`.
- **Saving.** Changes save on their own 800 ms after the last edit, with no control to save.
- **Export.** The export dialog has one checkbox, "Burn annotations into screenshots". When marks
  are burned in, the report says the image differs from the digest-anchored original on purpose
  and prints an annotation legend.
- **Shared Cases.** Each member has their own drawing and their own pin numbers on a Capture. The
  viewer shows this installation's drawing, or when it has none, one other member's drawing chosen
  by installation id (`annotations.ts`). No screen shows two drawings together or names whose
  drawing is shown.
- **Burned style.** The export draws every pin red with white text, whatever color the Operator
  picked (`renderAnnotationsSvg.ts`).
- **Notes.** A Pin's note is not a Note and does not appear in the Notes list. The Note schema
  already has a region anchor in the same pixel space as annotations, and no screen creates one
  (`noteAnchor.ts`).

## Fixed by the domain

These hold whatever the design does. Source: `CONTEXT.md` and the evidence-affecting paths
assessment.

1. Marks never change the stored screenshot or its hash. They are a separate layer.
2. A **Redaction** hides a region only in the reproduced report image. The design must not
   suggest it removes anything from the Case or the Evidence Package.
3. Coordinates are in the screenshot's own pixels, so a mark stays put at any zoom.
4. In a Shared Case, a member's drawing and pins stay as that member signed them. Another member
   cannot edit them.
5. Pin numbers are stable within one author's drawing.
6. The terms are **Annotation**, **Pin** and **Redaction**. Avoid markup, drawing (as a term),
   callout, blackout and mask on screen. A Capture list bookmark is a **Favorite**, never a pin.
7. Every editor and export file the design touches is on the evidence path, so the build will
   ship with known-answer tests for anything that changes burned pixels.

## For the maintainer

Answer these before frames are final. Each changes what the designer draws.

1. **Which new tools are in scope?** The original design deferred free-draw, text labels, crop,
   blur redaction and pin search. Blur was cut because a weak blur can leak what it claims to
   hide. Name the tools the overhaul adds, and whether blur stays out.
2. **Should a Pin's note become a Note?** Today it lives only in the pin popover and the legend.
   Making it a Note with a region anchor would put it in the Notes list and in Mentions.
3. **How do members' drawings show in a Shared Case?** Options include one drawing at a time with
   a picker, all drawings with author colors, or this installation's drawing with the others
   dimmed.
4. **Do marks extend past the screenshot?** Candidates are image Exhibits and the HTML view. The
   HTML view is a sandboxed page and costs far more to build.
5. **Should export choose per Capture or per kind?** Today one checkbox burns every mark into
   every image, Redactions included.

## Surfaces and states

**Entering and leaving.** Viewing a Capture with no marks, with this installation's marks, with
only another member's marks, and with several members' marks. Starting to draw and stopping.

**The tools.** Each tool's idle, hover, active and disabled states. The style controls for each
tool, including which tools take color and stroke and which do not. Keyboard hints.

**Drawing and editing.** A shape being drawn, selected, moved, resized and deleted. Several shapes
selected. A shape partly off screen at high zoom. A very tall full-page screenshot at fit width.

**Pins.** Dropping a pin; writing its note; a pin with no note; a long note; a pin from another
member; the legend with 1, 12 and 40 pins; a pin whose number has gaps before it.

**Redaction.** Drawing one; how the editor shows that it hides the region only in the report;
a Redaction over a pin; a Redaction on another member's drawing that this Operator cannot remove.

**Saving.** Saving, saved, and a save that failed with the reason.

**Shared Cases.** Whose drawing is shown, switching between drawings, and a drawing whose author
left the Case.

**Export.** The annotation choices in the export dialog, and the report page for a Capture with
burned marks, its legend, and the note that the image differs from the original.

## Questions for the designer

1. How does a Redaction read as "hidden in the report" and not "deleted from the evidence"?
2. How does the toolbar stay out of the way on a tall screenshot without hiding the bottom of the
   page?
3. How does the Operator tell their own marks from another member's at a glance?
4. Where do pin notes live so that reading 30 of them is practical: a side panel, the legend, or
   the Notes list?
5. How does the editor show that it saves on its own, and what does a failed save look like?

## Out of scope

Real-time presence in a Shared Case, revision history for a drawing, changing what the Evidence
Package stores, and any change to the stored screenshot.

## Deliverable

Frames for each state in dark and light with invented data (Persona "Harbor Desk", Case "Ferry
Line", site `ferrylog.example`, members "R. Vance" and "J. Lind"), a tool and keyboard reference
sheet, and wording for every tooltip, empty state and error.

[annotation]: 2026-04-25-capture-annotation-design.md
[zoom]: 2026-04-25-annotation-editor-zoom-pan-design.md
