# Companion UI brief

Date: 2026-11-30
Audience: the designer working in the "Birdbrain UI" design project. Engineering contact: the
maintainer.
Status: approved on 2026-12-05, after this brief was written. The maintainer approved the stage 3
design's 17 decisions and answered its four questions with the design's recommendations, as
[#1500](https://github.com/thebristolsound/birdbrain/issues/1500) records. Question 1 is answered with
pairing, so the pairing screens exist. The text below is the brief as written, when
[ADR-0034](../adr/0034-the-app-acquires-and-the-extension-is-a-companion.md) decided the direction
and the design awaited approval. The Persona selector is on hold until this stage.
Source: the [Companion design](2026-10-17-capture-engine-companion-design.md) and
[#1500](https://github.com/thebristolsound/birdbrain/issues/1500). Code was read at `4fb2a2ef1`.

## The problem

Today the extension takes the page and its screenshot and sends both to the app. Under ADR-0034 the
app takes them, through a pipe the extension opens to one tab for the length of one Capture. The
extension becomes the Companion. Captures get whole-page screenshots with no stitching, and the
record says plainly what each one lacks. The Operator sees a new browser bar, some new refusals, and
possibly one pairing step.

## What exists today

- **Popup** (`PopupApp.tsx`), 320 pixels wide: "Logging to" with the Active Case and a menu, the
  page status, one line of refusal text, and **Stop session** beside **Capture now**.
- **Right-click menu**: "Capture Full Page" and "Capture Full Page (Scrolling)".
- **Toast and capture card** on the page (`toast.ts`): "Capturing page...", then a card headed
  "Captured to ‹Case›" with a facts line. Some refusals, sent from `background.ts`: "Capture stopped
  — nothing saved", "Page navigated during capture — nothing saved".
- **Options page** (`OptionsApp.tsx`), 520 pixels: Connection, an access token, Screenshots.
- **Capture details**: an extension Capture has no method label.

## Already drawn: do not redraw

The 2026-11-01 launched browser bundle draws the notice after a Capture taken through the extension
while a launched browser is open (`1h`): "came through the extension, not the launched browser. It
has no Transaction Record, and its Persona is your declaration." Its word for the extension changes
with this stage.

## Decided

1. No extension code decides which bytes become evidence. The app takes the page.
2. A Companion Capture never carries a Transaction Record or Bound TLS Details, because the page
   loaded before the pipe opened.
3. The Companion keeps the Active Case, Tags, Selectors and highlights.
4. While a Capture runs, Chrome shows a bar of its own with the extension's name, saying it started
   debugging this browser, and a **Cancel** button. The maintainer accepted that. Birdbrain cannot
   restyle it.
5. A Persona on a Companion Capture is the Operator's declaration. Birdbrain cannot check it.

## Proposed, not ruled

- Chrome's source shows the bar in every window until about five seconds after the Capture. ADR-0034
  says for the length of one Capture.
- The app and the Companion each state a protocol version. A mismatch is refused before anything
  starts, and the popup asks for a reload at `chrome://extensions`.
- One screenshot or a recorded absence. Nothing falls back to a lesser one. A very tall page is cut
  short and the record says so.
- A Companion Capture records no HTTP status or response headers.
- Notes stay too. ADR-0034 does not name them. The design keeps the route that
  creates one from a Quote (D10).
- Capture details label "Companion". Old Captures keep no label.
- A declared Persona reads "persona declared by operator".
- Chrome's install warning gains a line about the page debugger. It cannot be asked for later.

## Surfaces and states

**Popup**

1. Persona selector beside the Active Case: no Personas; none chosen; one chosen; a long label; a
   long list. The choice lasts per Chrome profile and survives closing the popup.
2. The chosen Persona was deleted. A Capture sent with it is refused and nothing is stored.
3. Versions do not match: reload the extension.
4. Capturing, and **Stop capture** before and after the app has begun to store.
5. Not paired, only under option (b) of question 1.

**Page toast and card**

6. Progress, including a scrolling Capture of up to two minutes.
7. Stored with everything. Stored with the screenshot absent: failed, too large, or turned off in
   settings. Stored with the PDF absent. Screenshot cut short.
8. Nothing stored: the Operator pressed **Cancel** on Chrome's bar; the tab closed; DevTools opened;
   the page moved to another address; Birdbrain's own marks were still on the page; scrolling
   failed; the app stopped answering; Chrome refuses this page.

**Options page**

9. Pairing, only under option (b): enter the code, wrong code, paired, pair again.
10. Screenshots text. Today's describes stitching and a fallback to the visible area, which both go.

**App**

11. Pairing code, only under option (b): shown, used, shown again. Say where in Settings it lives.
12. Capture details: "Companion" with and without a declared Persona, beside an older extension
    Capture.
13. The report's sentence about the method, whose draft text is in the design's Wording section.
14. A tip or a step that tells the Operator about Chrome's bar before they first meet it.

Draw the app and the popup in dark and light. Draw the toast on a light and a dark page.

## Questions for the designer

1. Chrome's bar sits above the page and changes its height. How does the Operator learn it is
   Birdbrain, and that **Cancel** stops the Capture and stores nothing?
2. Does the Persona selector show when no Persona exists? The background picker does not
   ([brief](2026-11-30-persona-background-capture-ui-brief.md)).
3. How does the popup say that choosing a Persona declares one, and changes nothing in the browser?
   In a background Capture the same word means Birdbrain used that Persona's cookies.
4. How do eight ways of storing nothing share one shape, with the reason first?
5. The [popup VPN warning](2026-11-30-popup-vpn-warning-ui-brief.md) and the [out-of-date extension
   warning](2026-11-30-extension-out-of-date-ui-brief.md) cover nearby ground. Do a version mismatch
   and an out-of-date extension read as one message or two?
6. If pairing is chosen, what does an Operator do on the second machine or after reinstalling
   Chrome?

## Out of scope

Firefox, the [store listing](2026-11-30-chrome-web-store-listing-brief.md), passive capture, saving
an image from the page, and how the pipe works.

## Deliverable

Frames for each state, in two sets: those that stand whatever question 1's answer is, and the
pairing set. Exact wording for states 2, 3, 7, 8 and 14. The wording follows the
[copy cut plan](https://github.com/thebristolsound/birdbrain/blob/3732deda582651e2e6f6a7b4ddeb757d9ce83d86/docs/plans/2026-11-16-ui-copy-cut.md), and new text uses no em dash.
