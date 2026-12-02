# Sixteen briefs, one sheet each: 2026-12-01

Answers the sixteen design briefs dated 2026-11-30 in `docs/specs/` (pull request #2325), one sheet per brief. Nine sheets draw work whose behavior is ruled; three of those still wait on open choices or a release, as `HANDOFF.md` says. Seven sheets draw the options for a decision that comes first. Suggested repo path: `docs/design-handoff/2026-12-01-sixteen-briefs/`.

- `Main.dc.html`: the index. Each row opens its sheet.
- Sixteen sheets, `<Name>.dc.html`, one per brief. `HANDOFF.md` maps each sheet's numbered frames to its brief's states, lists the proposed answers to the brief's questions, and names the decisions that wait for the maintainer.
- `screenshots/`: each sheet in the light theme and the dark one, `<Name>-light.png` and `<Name>-dark.png`, at 1x.
- `assets/`: the two icon files the store listing sheet shows, copied from `extension/icons/icon-128.png` and `resources/icons/512x512.png`.
- `ENGINEERING_REVIEW.md`: one row per sheet for the feasibility pass. Verdict, Size and Constraint are blank for engineering.

## Rendering

The sheets load `support.js` and the Birdbrain fonts from the 2026-11-01 bundle beside this folder, as the 2026-11-08 bundle does, so keep that folder in place. `support.js` fetches React 18.3.1 and Babel from unpkg.com, so a sheet needs that host. Serve `docs/design-handoff/` over HTTP rather than opening a sheet from disk: `support.js` reads the page over `fetch`, which a `file://` page refuses.

Each sheet has one tweak, `dark`. In the screenshots the dark theme is the same sheet with the `dark` class on its root.

## Source

The sheets were drawn on a claude.ai Design canvas owned by the maintainer, with the Birdbrain design system's tokens. The files here are that canvas's files with three paths changed for the repository: `support.js`, the font stylesheet in place of a Google Fonts link, and the two icons in place of uploaded copies. The canvas's index, not copied here, holds only frame positions and two section titles.

## Conventions on every sheet

- Invented data only: Case "Ferry Line", Persona "Harbor Desk", site `ferrylog.example`, Member "Dana Kerr".
- A numbered caption above each frame names the brief's state it draws. Where one frame covers several states, its caption names each.
- Quoted strings are the proposed wording. Strings the app ships today keep their text.
- Status follows the palette spec's three tiers: a filled dot with muted words, a hollow amber ring with secondary words, and red words with the triangle.
- Each sheet ends with "Proposed answers" to its brief's questions. None is ruled.
