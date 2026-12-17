# Persona profiles in the launched browser UI brief

Date: 2026-11-30
Audience: the designer working in the "Birdbrain UI" design project. Engineering contact: the
maintainer.
Status: draft for the designer. A supplement to the 2026-11-01 launched browser mock, for the parts
of the Persona step it does not draw.
Source: [#1833](https://github.com/thebristolsound/birdbrain/issues/1833), the
[launched browser design](2026-10-10-capture-engine-launched-browser-design.md), and rulings 6 and 7
of 2026-11-05 in the [stage 2 plan](https://github.com/thebristolsound/birdbrain/blob/3732deda582651e2e6f6a7b4ddeb757d9ce83d86/docs/plans/2026-10-31-capture-engine-stage-2.md). Code was read at
`4fb2a2ef1`.

## The problem

Each Persona gets a browser profile of its own in the browser Birdbrain starts, filled by the same
cookie import that fills its in-app session. One import now has several results, and each store can
hold something different from the others afterwards. Settings has to say so on one row.

## Already drawn: do not redraw

The 2026-11-01 bundle ([`docs/design-handoff/2026-11-01-launched-browser-revision/`](https://github.com/thebristolsound/birdbrain/tree/3732deda582651e2e6f6a7b4ddeb757d9ce83d86/docs/design-handoff/2026-11-01-launched-browser-revision)) draws the Persona
picker in the start dialog, the Persona's name in the Capture Session panel, and the refusal to
delete a Persona whose browser is open (`1q`, state 15). Keep its names: Persona "Harbor Desk", and
the form "Launched Chrome · Harbor Desk".

## What exists today

`PersonasSection.tsx` shows a warning that cookies sit on disk unencrypted, then one row for each
Persona: label field, **Import cookies**, **Delete**, and one line. After an import the line reads
like "Imported 12 cookies just now, 2 skipped (1 expired, 1 malformed)."

## Fixed decisions

1. One import fills the in-app session and the profile of each supported browser set up on this
   machine. The result reports accepted and rejected counts for each store.
2. With no supported browser set up, the result says the browser profile was not filled. A later
   import fills it.
3. While another launched browser runs, the import fills the in-app session only and says the
   browser profile was not filled.
4. An import or a delete for a Persona whose own launched browser is running is refused with the
   reason, and neither store changes.
5. The fill runs a browser with no window and no page.
6. If a launch reports that a profile fell back to the fixed-key store on this machine, the
   Persona's row shows one warning line. Nothing shows otherwise.
7. The Persona screen states two limits. A cookie with no expiry may be gone after the launched
   browser closes. Signing in by hand in the launched browser changes that profile only, and is not
   copied to the in-app session.
8. Capture details and the report say "captured in the Persona's launched browser", with the label,
   for a launched Capture with a Persona. One without a Persona carries no Persona wording.

## Surfaces to draw

**Persona row, after an import**

- Every store filled, with one browser set up and with several.
- Some cookies refused by one store only.
- No supported browser set up.
- Browser profile not filled because another launched browser is running.
- A browser that failed to fill while the others succeeded.
- Import refused because this Persona's browser is running.
- Import in progress. It can take longer than today's, because it starts each browser that is set up.

**Persona row, at rest**

- Last import's results, read again after a restart. Whether per-store counts are stored is open, so
  draw the row both with them and with the last import line alone.
- The fixed-key store warning, alone and beside the expiry hint from the
  [background Capture brief](2026-11-30-persona-background-capture-ui-brief.md).

**Personas screen.** The two limits, once for the screen, beside the warning already there.

**Capture details.** A launched Capture with a Persona, and one without.

**Report.** The same line in the Exhibit block of `report.html`. Match the existing method line.

Draw each in dark and light.

## Questions for the designer

1. How does a row show the in-app session and each browser set up, without a table in each row?
   No source says how many browsers that is, and Settings holds one chosen browser today. Is one
   line with detail on demand enough?
2. What wording does the fixed-key store warning take? The
   [stage 2 plan](https://github.com/thebristolsound/birdbrain/blob/3732deda582651e2e6f6a7b4ddeb757d9ce83d86/docs/plans/2026-10-31-capture-engine-stage-2.md) gives the measured fact. Propose one sentence that names this machine and this profile,
   and keeps it apart from the screen's existing warning.
3. Where do the two limits go so that an Operator meets them before signing in by hand?
4. Background Captures report "persona session used" and launched ones "captured in the Persona's
   launched browser". Do the two read as one family in Capture details?

## Order

The background Capture work (#1499) builds first and changes the same row. Draw the row once, for
both. Ruling 6 allows one new warning, the fixed-key store line. This step adds no other warning
about unprotected cookies without the maintainer.

## Out of scope

Importing cookies from installed browsers, passive Capture wording, export disclosure, and the
start dialog and panel already drawn.

## Deliverable

Frames for each state and proposed wording for questions 2 and 3.
