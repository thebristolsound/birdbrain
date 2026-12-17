# Persona for background Captures UI brief

Date: 2026-11-30
Audience: the designer working in the "Birdbrain UI" design project. Engineering contact: the
maintainer.
Status: draft for the designer. The behavior is ruled and ready to build; no mock exists.
Source: [#1499](https://github.com/thebristolsound/birdbrain/issues/1499). Code was read at
`4fb2a2ef1`.

## The problem

A Persona is a signed-in browser identity. An Operator can import a Persona's cookies today, and no
Capture uses them. This change lets the Operator choose a Persona when recapturing a page or pasting
addresses. Birdbrain then renders the page in the background with that Persona's cookies, and the
signed record of the Capture names the Persona.

Choosing the wrong Persona sends one identity's cookies to a site that should never see them, and
the request cannot be taken back. The picker is where that mistake is prevented.

## What exists today

- **Paste dialog.** A 440-pixel dialog titled "Paste URLs to capture", with a text box and a
  **Capture** button (`PasteUrlsDialog.tsx`, `AddUrlsBox.tsx`). Rejected addresses list under it.
- **Recapture.** One click with no dialog, in three places: the Capture details menu ("Recapture
  current page"), the selection bar (an icon in a row of 26-pixel icons), and the Capture context
  menu.
- **Capture details.** The "Captured" row reads time, format and method, such as "2 hours ago ·
  MHTML Archive · Background" (`CaptureDetailsPanel.tsx`).
- **Settings, Personas.** Each row has a label field, **Import cookies** and **Delete**, with one
  line below: "No cookies imported yet." or the last import's count and time
  (`PersonasSection.tsx`).

## Fixed decisions

1. The one-click Recapture stays and uses no Persona, even when the Capture it repeats has one.
2. Each of the three places gains a second action that opens a small dialog with the picker. One
   choice covers the whole selection.
3. Every picker defaults to no Persona and lists live Personas by label.
4. While no Persona exists, the paste dialog shows no picker and the second action is absent.
5. Capture details says "persona session used" with the label the Persona had when the job started.
   A later rename does not change it.
6. The Persona row shows the number of cookies held and the earliest expiry. A hint points at
   **Import cookies** when the count is zero or the earliest expiry is within seven days. A cookie
   with no expiry is counted and is left out of the earliest expiry.
7. No screen shows a cookie's name or value.
8. A job whose Persona is deleted before it starts ends without rendering. It never falls back to
   no Persona.
9. The cookie import is the only way to sign a Persona in. Draw no sign-in window.

## Surfaces to draw

| Surface | States |
| --- | --- |
| Paste dialog | No Personas; picker at none; Persona chosen; some addresses rejected while a Persona is chosen; whole call refused because the Persona was deleted |
| Second Recapture action | In the details menu, the selection bar and the context menu; with one Capture and with several |
| Recapture dialog | One Capture; several Captures; nothing chosen yet; Persona chosen; sending; some Captures rejected |
| Capture details | Background Capture with a Persona; with none; a long label |
| Persona row | Never imported; cookies held with a later expiry; expiry within seven days; cookies held with no expiry date; counts still loading; counts unreadable |
| Background job | Failed because its Persona was deleted; stored with the login-wall warning |

Draw each in dark and light themes. Use invented names only, such as Persona "Harbor Desk", Case
"Ferry Line" and site `ferrylog.example` from the launched browser mock.

## Questions for the designer

1. What is the second action called, and how do the two read apart in an icon-only selection bar?
2. Can the Operator start the Recapture dialog without choosing a Persona? If so it repeats the
   one-click action.
3. Where does the dialog say what choosing a Persona does, in one sentence, before the send?
4. Does the Persona join the "Captured" row or take a row of its own in Capture details?
5. How do the count, the expiry, the last-import line and the hint share one Persona row? The
   launched browser adds a second set of results to it, in the
   [launched Persona brief](2026-11-30-launched-persona-ui-brief.md). Draw the two together.
6. What replaces the login-wall warning for a Persona job? Today it says "the clean background
   session is not signed in", which would be false.

## Out of scope

The launched browser, reports and exports, the extension's popup, a Persona on a link Capture or a
Wayback snapshot, and the Recapture action in Capture Health.

## Deliverable

Frames for every state in the table, plus proposed wording for questions 1, 3, and 6. The maintainer
accepts the wording at review. Follow the test each string takes in the
[copy cut plan](https://github.com/thebristolsound/birdbrain/blob/3732deda582651e2e6f6a7b4ddeb757d9ce83d86/docs/plans/2026-11-16-ui-copy-cut.md) and the tiers in the
[palette spec](2026-11-17-palette-contrast-overhaul-design.md).
