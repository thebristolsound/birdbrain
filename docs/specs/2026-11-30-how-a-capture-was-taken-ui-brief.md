# How a Capture was taken UI brief

Date: 2026-11-30
Audience: the designer working in the "Birdbrain UI" design project. Engineering contact: the
maintainer.
Status: not approved. The maintainer ruled on 2026-10-10 that showing these facts gets an issue of
its own. Placement and wording are undecided and no mock covers them. That decision comes first;
these frames are drawn to make it.
Source: [#1816](https://github.com/thebristolsound/birdbrain/issues/1816),
[ADR-0034](../adr/0034-the-app-acquires-and-the-extension-is-a-companion.md) and
[ADR-0035](../adr/0035-one-transaction-record-per-capture.md). Code was read at `4fb2a2ef1`.

## The problem

Birdbrain records, in the signed entry of a Capture, how the Capture was taken: what files it holds,
what is missing and why, how the page was scrolled, which connection carried it, and which network
route Birdbrain asked for. The exported report states most of this. The app shows none of it, so an
Operator learns that a screenshot was cut short, or that 40 responses are missing, only after an
export.

## What exists today

- **Capture details** has a "Captured" row (time, format, and a method label for background Captures
  and Duplicates only) and a collapsible "Chain of custody" section (`CaptureDetailsPanel.tsx`). A
  Capture from a launched browser has no method label, so its row reads like an extension Capture's.
- **Chain of custody** holds Hash chain, Identity, Capture environment (tool, extension and browser
  versions, user agent, HTTP status), Operator, and Headers (`ForensicsTab.tsx`). An absent value
  shows no row.
- **Data screen, Headers & TLS tab** shows the response headers and the TLS certificate chain with
  the note "Corroboration only: re-fetched from ‹address› at ‹time›, after the capture, and not
  bound to the captured transaction." (`HeadersTlsTab.tsx`).
- **`report.html`** has a block for each of the first four facts below (`reportHtml.ts`). It has
  none for the Egress. The standalone verifier reports the Egress.

The issue says most of these facts do not exist yet. They do now: the app stores the first four
beside the Capture. The Egress is in the signed entry only.

## Facts to show

| Fact | Values |
| --- | --- |
| Artifact inventory | Page archive and screenshot: always present, since the record has no absent form for either (`schemas.ts`). Transaction Record and PDF: present, or the reason it is absent. Screenshot size, and whether it was scaled down, cut short, or trimmed |
| What the Transaction Record lacks | About a dozen counts: served from cache, cancelled, failed, still in flight, body left out, targets not recorded, and more. The credential headers whose values were replaced, by name. The size limits it was kept under |
| Scroll-to-load | Ran or did not. Ended because it found nothing to scroll, reached the height limit, the page stopped growing, or time ran out. The last height. Whether it lifted a scroll lock |
| Bound TLS Details | The browser's summary of the connection that carried the page, or the reason there is none |
| Egress | Proxy or Tor with the Operator's label and the user agent sent, or nothing. Whether the certificate re-fetch was skipped because the Egress was not Direct |

Which Captures carry what:

| Capture | Carries |
| --- | --- |
| Background | All five. Egress only when it was not Direct |
| Launched browser | The same, with no image pinning. Its Transaction Record holds no request bodies |
| Duplicate | Its source's inventory, Scroll-to-load and Egress. No Bound TLS Details, because it observed nothing |
| Extension, and older Captures | None of them, apart from a skipped re-fetch on an extension Capture |

## Fixed

From ADR-0034, ADR-0035, and the issue:

1. Bound TLS Details get their own block, heading and wording. They are never merged with the
   certificate chain, which describes a later connection.
2. The Transaction Record is never called complete beyond what the inventory supports.
3. The app's wording matches the report's.
4. An Egress line says what Birdbrain asked the browser to do, not which address the site saw. The
   verifier already uses those words.

## States to draw

1. Everything present, nothing missing.
2. A background Capture with a long list of gaps: a cut-short screenshot, no PDF, a Transaction
   Record with many counts above zero.
3. Transaction Record absent, for each reason: not taken by this build, failed, page not recorded,
   restored from the browser's back-forward cache.
4. Scroll-to-load: each of the four endings, and did not run.
5. Bound TLS Details beside a certificate chain, on one screen, told apart at a glance.
6. Bound TLS Details absent, for each of the four reasons.
7. Egress through a proxy with a long label, through Tor, and none recorded.
8. Certificate re-fetch skipped.
9. A Duplicate, an extension Capture, and a legacy Capture.
10. A Capture whose chain did not verify. The report withholds these values then.
    [Confirmed by the maintainer](https://github.com/thebristolsound/birdbrain/pull/2325#issuecomment-7319760995):
    the app withholds them too.

Draw each in dark and light, with the details panel at its narrowest.

## Questions for the designer

1. Which facts belong in Chain of custody and which on the Data screen? The issue leaves it open.
2. What one line at rest tells an Operator that this Capture lacks something they would have
   expected? Not every gap is a problem: a cancelled request is ordinary.
3. Which of the dozen counts stay in view, and which wait for a disclosure?
4. "Nothing recorded" and "recorded as none" are different. How do the two read apart?
5. Does the missing method label for a launched Capture belong with this work? The
   [launched Persona brief](2026-11-30-launched-persona-ui-brief.md) and the
   [Companion brief](2026-11-30-companion-ui-brief.md) add words to the same row.
6. Where do the report's long explanations go? The [copy cut
   plan](https://github.com/thebristolsound/birdbrain/blob/3732deda582651e2e6f6a7b4ddeb757d9ce83d86/docs/plans/2026-11-16-ui-copy-cut.md) keeps a statement of what a thing shows once, and moves
   how it works to the docs.

## Out of scope

The report's own layout, adding the Egress to the report, viewing a Transaction Record's contents,
and Persona wording.

## Deliverable

Frames for each state on a proposed placement, plus one alternative for question 1, and exact
wording for every absence. The maintainer rules on placement and wording with the frames in hand.
