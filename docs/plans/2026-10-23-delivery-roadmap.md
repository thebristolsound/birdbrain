# Delivery roadmap: finish one programme at a time

**Status:** active

Written 2026-10-23 after an audit of every plan in `docs/plans/` against `main` at ab27340b. The
audit found about 25 plans with unbuilt slices. Nothing unfinished is reachable in a packaged
build: the Investigate route has no navigation entry, the Transaction Record collector is not
wired into a capture, and no renderer code calls the sharing API. The cost is dormant code on
`main` and plans with no end. This roadmap gives every one of them an end.

## Rules

1. **One programme at a time.** Dispatch slot 1 works the current programme and slot 2 works the
   defect lane. A programme starts only when the one before it is done.
2. **A programme ends Done or Parked.** Done means an Operator can reach it in a packaged build,
   its docs are published, and its tracking issue is closed. Parked means the plan's Status line
   reads `parked` with a date, what was built and what picking it up again starts with, and its
   code stays unreachable. Nothing stays in between.
3. **Unreachable until finished.** Screens a programme adds stay unlinked until its last PR adds
   the entry points, the way the Investigate route is registered today.
4. **A plan closes with its programme.** When a programme is done, each plan it covers gets
   `**Status:** done` with the PR that finished it.
5. **One tooling effort at a time.** Work on the repository's own tooling, dispatch, gates and
   skills has one lane beside the two slots. Dispatch never takes it (ADR-0028's `process` freeze).
6. **Work outside the roadmap is the maintainer's exception.** The maintainer makes one by starting
   the work. It takes a place in a lane, and when that lane is full, the maintainer chooses which
   effort to park.

Rules 5 and 6 are the maintainer's, of 2026-12-01 ([record](https://github.com/thebristolsound/birdbrain/pull/2332#issuecomment-7325348701)).

## Current programme: Capture engine stage 2

The launched browser, passive capture (#600) and a profile per Persona (#1833), with Persona
phases 2, 3, 5 and 6 rewritten around it; phase 4 moves to the stage 3 Companion pipe. It is done
when passive capture and Personas ship and the Persona plan is done. The maintainer confirmed on
2026-12-01 that it is still current ([record](https://github.com/thebristolsound/birdbrain/pull/2332#issuecomment-7325348701)). The
[stage 2 plan](2026-10-31-capture-engine-stage-2.md) orders the work and lists its gates, and the
[orchestration handoff](2026-11-05-stage-2-orchestration-handoff.md) holds its log.

Merged so far, as the stage 2 plan and the handoff record: the schema 7 verifier (#2031), clicked Captures in
the launched browser (#2068, fixed in #2140), five of the designer's verdicts (#2069), the Persona on
Duplicate and received rows (#2091), and #1824's remainder (#2093). What is left is the handoff's
slice table: #1833, #600, #1499, #1831's hand checks, the rest of the designer's review and its CI
job, and the Persona disclosure (#543).

The handoff also records answers the maintainer owes:

- Does #1833 merge before #600, as #600's brief orders the three report files?
- Should a Capture of a tab hidden behind another bring that tab to the front (#1832)?
- Does the duplicate window for manual Captures leave out the launched browser (#1832)?
- Is the cookie import button's hover text accepted (#1824)?
- When are the acceptance criteria for the Persona disclosure written (#543)?

## Shipped programmes

- **Capture engine first slice**, shipped in the `v1.0.1-beta.25` release on 2026-10-31.
  `v1.0.1-beta.24` carries the schema-6 verifier
  ([#1978](https://github.com/thebristolsound/birdbrain/pull/1978),
  [#1981](https://github.com/thebristolsound/birdbrain/pull/1981)) and the steps that carry the two
  new files through the Case, packages and report
  ([#1980](https://github.com/thebristolsound/birdbrain/pull/1980),
  [#1982](https://github.com/thebristolsound/birdbrain/pull/1982),
  [#1984](https://github.com/thebristolsound/birdbrain/pull/1984),
  [#1985](https://github.com/thebristolsound/birdbrain/pull/1985)). `v1.0.1-beta.25` carries the
  writers: Scroll-to-load and the screenshot record
  ([#1996](https://github.com/thebristolsound/birdbrain/pull/1996)), the Transaction Record and
  Bound TLS Details ([#1999](https://github.com/thebristolsound/birdbrain/pull/1999)), the PDF
  ([#2000](https://github.com/thebristolsound/birdbrain/pull/2000)), image pinning
  ([#2002](https://github.com/thebristolsound/birdbrain/pull/2002)) and the ADR-0040 link writer
  ([#1997](https://github.com/thebristolsound/birdbrain/pull/1997)). The three MHTML viewer slices
  finished in [#1709](https://github.com/thebristolsound/birdbrain/pull/1709),
  [#1987](https://github.com/thebristolsound/birdbrain/pull/1987),
  [#1997](https://github.com/thebristolsound/birdbrain/pull/1997) and
  [#1998](https://github.com/thebristolsound/birdbrain/pull/1998), and `features.mdx` describes
  them. Each of the four plans reads `**Status:** done`. Still open from the programme: whether
  schema 6 refuses an unsorted or repeated `replacedHeaders` list, and #1816, which shows the new
  fields in the app and waits on a human.
- **Shared Cases**, shipped in the `v1.0.1-beta.24` release. The members screens became
  reachable in [#1972](https://github.com/thebristolsound/birdbrain/pull/1972), after the two
  sync defects #1951 and #1955 merged
  ([#1966](https://github.com/thebristolsound/birdbrain/pull/1966),
  [#1967](https://github.com/thebristolsound/birdbrain/pull/1967)), and the docs were published
  in [#1973](https://github.com/thebristolsound/birdbrain/pull/1973).
  [#2007](https://github.com/thebristolsound/birdbrain/pull/2007) dropped the placeholder tabs
  from Case settings, and [#2009](https://github.com/thebristolsound/birdbrain/pull/2009) to
  [#2011](https://github.com/thebristolsound/birdbrain/pull/2011) gave every Case a Share pill
  in the top bar and a palette row, the dashboard a role line, a Shared badge and an Older Cases
  list, and the pill a one-time Share card.
  [#2014](https://github.com/thebristolsound/birdbrain/pull/2014) marked sharing as early
  access in the Share pill's hover text and with a badge on the Members panel. The close-out
  sync between two networks is still owed; the maintainer records it on #1508 and closes the
  issue, which makes the programme Done under rule 2. Nine Shared Cases plans read
  `**Status:** done` with the PR that finished each; the close-out handoff
  (`2026-10-26-shared-cases-closeout-handoff.md`) keeps the sync steps, the release notes and
  two open questions.

## Defect lane

Slot 2 works defects in this order, one at a time, beside whichever programme is current. The
fixed list comes first, and every other defect follows by its severity label (maintainer,
2026-12-01, [record](https://github.com/thebristolsound/birdbrain/pull/2333#issuecomment-7331419989)):

1. The verifier defects, because every package any programme ships depends on them: #1453,
   #1472 then #1278, #1674, #1725, #1517 and #1172.
2. The selection-bar security defect, #992.
3. The other evidence-affecting defects the stale-agent-issues workflow closed without a fix,
   reopened as the maintainer picks them (ADR-0053).
4. Every other defect, by its severity label.
5. Small unfinished plans, between programmes: database restore slices 2 to 5, renderer query
   layer PRs 5 and 6 (after its call-site list is updated), the three open tasks of the UI bug
   audit, the open design-gap tickets, and the copy cut slices left in
   `2026-11-16-consolidation-and-copy-handoff.md` (C0 to C4, C6 and C7).

A closed item is skipped.

## Tooling lane

The local dispatch host (#2331) holds the lane. Beside it run two of the maintainer's exceptions
under rule 6: the guard on the dispatch list label (#2332, ruling 1 of the
[record](https://github.com/thebristolsound/birdbrain/pull/2332#issuecomment-7325348701)) and the request for Codex's rulings in inline comments (#2342,
[record](https://github.com/thebristolsound/birdbrain/pull/2333#issuecomment-7331419989)).

## Next programmes, in order

| Order | Programme | Done when | Gate the maintainer owes |
|---|---|---|---|
| 4 | Case investigation engine | The Investigate section gets its navigation entry in a packaged build | An ADR choosing the local model and runtime; the evaluation bar (#1892, CI-B) |
| 5 | Media in a Capture (#2309) | Proposed here: a Media Retrieval ships in a packaged build | The order, by merging this row; a review of the draft design (ADR-0063 is accepted) |
| 6 | Tool reports, Maigret and Sherlock (#2299) | Proposed here: both reports import in a packaged build | The order, by merging this row |

**Ruling, 2026-10-26.** The maintainer accepted ADR-0040 at schema 6 and moved #586's schema
step out of the schema-6 release: chain head anchoring takes a later schema number once its
design is approved, so it does not hold back the capture engine's writer steps.

## Parked on 2026-10-23

Each carries a `parked` Status line: anchored notes phase 2, the Manifest chain reader, the
Hunchly import, the review-quality benchmark, the Doc curator, and slop audit phases 2 to 10.

## Done but still open

These issues describe work that is on `main` and can be closed: #1535, #803, #922, #481, #698,
#271, #268, #269 and #1449.
