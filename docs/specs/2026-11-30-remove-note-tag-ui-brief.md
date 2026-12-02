# Removing a note's tag UI brief

Date: 2026-11-30
Audience: the designer working in the "Birdbrain UI" design project. Engineering contact: the
maintainer.
Status: not approved. The issue waits for triage. First the maintainer decides what removing does to
the Capture the note belongs to.
Source: [#2284](https://github.com/thebristolsound/birdbrain/issues/2284) and the display of tags in
[#859](https://github.com/thebristolsound/birdbrain/issues/859), which builds first. Code was read at
`4fb2a2ef1`.

## The problem

An Operator tags a Note from selected text. Nothing in the app removes that tag from the Note.

## What exists today

- **Note header** (`NoteWorkspaceDetail.tsx`): title, age, the linked Capture's chip, two icon
  buttons. It shows no tags. #859 adds them there, and not in the list rows, as ruled on 2026-11-27.
- **Capture tags** (`CaptureDetailsPanel.tsx`, `TagEditorPopover.tsx`): **Add** in the details panel
  opens a popover that lists the applied tags as
  badges with a small cross, then the tags to add. Clicking a badge removes it, with no
  confirmation.
- Tagging a Note also tags its Capture when it has one, as ruled. The toast then says
  "Tag applied — ‹tag›, and to its capture".

## Already drawn: do not redraw

The 2026-09-14 export draws the header's tag pills and a dashed **Tag** button that adds one. No
bundle draws a way to remove one.

## Open, with options to draw

| Question | Options |
| --- | --- |
| Does removing a Note's tag remove it from its Capture? | No. Yes. Ask |
| Where is the control? | On the pill. In a popover, as for a Capture. In the pill's context menu |

The app does not record whether a Capture's tag came from the Note or was put there by hand.

## States to draw

1. No tags. One. Many, wrapping, at the narrowest header. A long name.
2. The control at rest, on hover, and reached by keyboard.
3. Removed, on a Note with no Capture.
4. Removed, on a Note with a Capture, under each answer. The linked Capture deleted.
5. Not removed, because the write failed.
6. A Shared Case, where another member applied the tag. The app removes only its own application, so
   the tag can stay. Say how that reads.

Draw each in dark and light.

## Questions for the designer

1. A click on a pill could mean open the tag or remove it. Which?
2. Does removal need undo? Nothing asks first today.

## Out of scope

Deleting a Tag everywhere, the Notes list, and adding a tag.

## Deliverable

Frames for each state, and the toast's words for each answer to the first question.
