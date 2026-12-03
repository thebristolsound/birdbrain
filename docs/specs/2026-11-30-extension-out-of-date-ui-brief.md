# Out-of-date extension UI brief

Date: 2026-11-30
Audience: the designer working in the "Birdbrain UI" design project. Engineering contact: the
maintainer.
Status: draft for the designer. The behavior is ruled and ready to build; no mock exists.
Source: [#631](https://github.com/thebristolsound/birdbrain/issues/631) and its
[ruling of 2026-11-27](https://github.com/thebristolsound/birdbrain/issues/631#issuecomment-7226008293).
Code was read at `4fb2a2ef1`.

## The problem

Chrome keeps running the copy of the extension it loaded until the Operator reloads it. After an app
update, the two can be different versions, and the app says only that the extension is connected.
One Operator met a screenshot bug that the installed release had already fixed.

## What exists today

- **Dashboard card** (`ExtensionBanner.tsx`). Connected: a green check, "Browser Extension
  Connected" and a **Connected** pill. Not connected: "Install the Browser Extension", with **Setup
  Guide** and **Open extension folder**.
- **Status control** (`statusGroupModel.ts`). Its popover has an **Extension** row that reads
  "Connected" or "Not connected". The row is always nominal. A disconnected extension raises no
  warning, because launching a browser needs no extension. The capture control's menu reads the same
  row.

## Fixed decisions

1. The extension reports its version when it connects. The warning does not wait for a Capture.
2. A version that differs from the app's bundled copy shows the warning. A match shows nothing.
3. An extension that connects without reporting a version gets the warning too.
4. Both surfaces stay as they are; the warning is added to them. Keep it minimal.
5. The message says the extension is out of date and to reload it at `chrome://extensions`.

## States to draw

1. Dashboard card: connected and current, for comparison.
2. Dashboard card: connected and out of date.
3. Extension row in the status popover: out of date, alone and beside an Egress warning.
4. The same row in the capture control's menu, at its 300-pixel width.
5. Extension not connected, which shows no version warning.

Draw each in dark and light.

[Confirmed by the maintainer](https://github.com/thebristolsound/birdbrain/pull/2325#issuecomment-7319760995):
this is an advisory, since the extension still connects and nothing has failed. In the
[palette spec](2026-11-17-palette-contrast-overhaul-design.md) that is a hollow ring, an icon or a
bar in the warning mark color, with words in secondary text. The spec names a word in the bar only
for the problem tier; whether an advisory shows one there is open.

## Questions for the designer

1. The rule is that the versions differ, so an extension newer than the app also gets the warning.
   What wording is true in both directions?
2. Does the card show the two versions? One can be unknown.
3. Does **Connected** stay on the card beside the warning?
4. Reloading helps only when Chrome loaded the folder the app refreshes. Does **Open extension
   folder** earn a place on this state?

## Out of scope

The extension's own popup, the notice the app already shows when it could not refresh its copy of
the extension, and a redesign of either surface.

## Deliverable

One frame per state, with exact wording for the card and the row.
