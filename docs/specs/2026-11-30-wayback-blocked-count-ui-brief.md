# Blocked requests in the Wayback pane UI brief

Date: 2026-11-30
Audience: the designer working in the "Birdbrain UI" design project. Engineering contact: the
maintainer.
Status: draft for the designer. The behavior is ruled and ready to build; no mock exists.
Source: [#898](https://github.com/thebristolsound/birdbrain/issues/898), ruled 2026-08-29. Code was
read at `4fb2a2ef1`.

## The problem

The Wayback tab shows the Operator's Capture beside an archive.org snapshot, loaded live. Birdbrain
blocks every request in the snapshot that goes anywhere but `web.archive.org`. A snapshot missing
images because Birdbrain blocked them looks the same as one whose archive never held them.

## What exists today

Each pane has one line above it (`WaybackCompare.tsx`). The right one reads "archive.org snapshot",
then the snapshot's date, its time in UTC and its distance from the Capture, then an **Open**
button. The middle part truncates. Each pane can be as narrow as 300 pixels. The label has a tip
saying the pane is not captured or stored.

## Fixed decisions

1. The right pane's line shows a count of blocked requests when the count is above zero. At zero it
   says nothing new.
2. The wording attributes the blocking to Birdbrain, not to the archive.
3. The number describes the snapshot on screen, not every snapshot since launch.
4. It is a count only. No blocked address, host, path, or query appears anywhere.
5. The count is in view, never behind a disclosure.

## States to draw

1. No snapshot selected.
2. Snapshot loaded, nothing blocked: the line as it is today.
3. A few blocked, at full width and at 300 pixels.
4. Hundreds blocked, at 300 pixels, beside a long date difference.
5. The count rising while the page loads.
   [Confirmed by the maintainer](https://github.com/thebristolsound/birdbrain/pull/2325#issuecomment-7319760995):
   it updates in place.

Draw each in dark and light.

## Questions for the designer

1. Which part of the line gives way at 300 pixels: the date, the difference, or the count's words?
2. Birdbrain also blocks archive.org's own banner and analytics hosts, so a snapshot can show a
   count and lack nothing of the archived page. What wording avoids saying that the page is
   incomplete?
3. Is the count plain muted text or an advisory mark under the
   [palette spec](2026-11-17-palette-contrast-overhaul-design.md)?

## Out of scope

The left pane, the other Capture viewers, the log line the same change adds, and a way to allow a
blocked host.

## Deliverable

One frame per state and the exact words for one and for several.
