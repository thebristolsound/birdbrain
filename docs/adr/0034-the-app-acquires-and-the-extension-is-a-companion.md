# The app acquires over the browser's remote protocol, and the extension is a Companion

**Status:** Accepted

**Date:** 2026-09-30

**Amended 2026-10-11:** two of the maintainer's rulings of 2026-10-10, listed in
[the stage-2 spec's Decisions and rulings](../specs/2026-10-10-capture-engine-launched-browser-design.md#decisions-and-rulings),
change the Decision below. Under ruling 37 (decision D1), "with a remote-debugging port" reads
"with a remote-debugging connection": the maintainer chose a debugging pipe, and Birdbrain builds
a port fallback only if the pipe proves problematic. Ruling 53 (decision D20) narrows "Recording
is scoped to a Capture Session in a launched browser": a launched browser runs only inside a
Capture Session. Launching one starts a Capture Session if none is running and joins the running
one otherwise. Ending the Capture Session closes the browser. Closing the browser's last window
closes the browser and leaves the Capture Session running. A ruling of 2026-10-11, recorded on
[#1833](https://github.com/thebristolsound/birdbrain/issues/1833), makes one exception: the
windowless seeding launch during a Persona cookie import, which opens no window, loads no page,
follows the Egress, and is refused while another launched browser is running.

**Amended 2026-10-17 by
[ADR-0052](0052-import-persona-cookies-from-installed-browsers.md):** the cookie import that seeds
both of a Persona's browser sessions reads a cookie file or a browser installed on the Operator's
machine. "Background Captures stay in Electron's hidden window" names both sources.

**Amended 2026-12-01:** the pipe proved problematic, so Birdbrain builds the port fallback that
ruling 37 allows. In a Claude Code session on 2026-12-01, the maintainer reported that Google
refused a passkey sign-in in a browser Birdbrain launched, with the page "Couldn't sign you in.
This browser or app may not be secure." The same Chrome 158 on Windows, started by hand on a
fixed `--remote-debugging-port`, signed in. A probe on that machine read `navigator.webdriver` as
`true` over the pipe and `false` on a fixed port, as
[the stage-2 spec's browser connection table](../specs/2026-10-10-capture-engine-launched-browser-design.md#the-browser-connection)
predicts. In the same session the maintainer chose the fallback as ruling 37 describes it: the
pipe stays the default, and the Operator opts in to port mode for one Capture Session, behind a
warning that another program could take over the browser. In a Capture Session in port mode,
Birdbrain is no longer the only program that can drive the browser. Edge 158 and Brave on
Chromium 158 measured the same as Chrome. The maintainer ruled the following in the same
session. The count of bot-challenge refusals is no longer a condition for building the fallback,
because the report already answers what the count was meant to measure. The Operator chooses
port mode at the first launch of a Capture Session, and the mode holds for the whole session: a
later launch in it uses port mode too, and returning to the pipe means ending the session. Port
mode is allowed with a Persona once a Persona can be used in a launched browser. A Capture taken
in port mode stays a `launched` Capture, witnessed by the Operator, and its signed Manifest Entry
states the browser connection; a verifier release learns that field before any build writes it.
The field is `browserConnection`, with the values `pipe` and `port`, and every `launched`
Capture written once port mode ships states it, `pipe` included.
The warning says that a program under any user account on the machine could take over the
browser and read its cookies, including any account the Operator signs in to.

**Amended 2026-12-05:** two answers the maintainer gave to
[the stage-3 spec's open questions](../specs/2026-10-17-capture-engine-companion-design.md#open-questions)
in a T3 Code chat on 2026-12-05, recorded in
[#1500](https://github.com/thebristolsound/birdbrain/issues/1500). Under the answer to Q3, "shows Chrome's
debugging infobar for the length of one Capture" reads "shows Chrome's debugging infobar in every
Chrome window, from the attach until about five seconds after the detach". The decision does not
change. Under the answer to Q4, the Consequences gain one: a `companion` Capture records no HTTP
status and no response headers, which an `extension` Capture anchored from `webRequest`.

**Amended 2026-12-31:** the maintainer ruled on
[#2951](https://github.com/thebristolsound/birdbrain/issues/2951) that a browser Birdbrain launches
loads Birdbrain's own extension, for the right-click menu, Quote, Tag, the selection bar and the
Selector highlights. A launched browser had none of them. The rule above, that no extension code
decides which bytes become evidence, does not change. The app takes every Capture in a launched
browser, a click in the extension included, and the Capture Server refuses a Capture that the
extension there took itself. Before each Capture, passive ones included, the app has the extension
take what it drew off the page. The app then reads the page itself, right before the first artifact,
after the page's text and again after the PDF, and abandons the Capture when it finds anything of
Birdbrain's. A page can therefore stop its own Capture with an element marked as Birdbrain's. The
Transaction Record's `warcinfo` says that the extension was in the browser. The
app loads it with the command `Extensions.loadUnpacked` and no switch, and pairs it without a code
for that one launch. The cost is that a site can tell: a page can read the highlights while they
are shown, and see the bar and the messages in its DOM.

Amends [ADR-0002](0002-tls-capture-corroboration-only.md) (binding is no longer deferred where
the engine attaches before the request) and
[ADR-0030](0030-persona-is-a-provenance-axis-beside-operator.md) (the `persona-window` method and
the single Electron session per Persona). Grilled and confirmed by the maintainer on 2026-09-29
and 2026-09-30. Nothing in this record is implemented. The first slice is designed in
[the capture engine spec](../specs/2026-09-30-capture-engine-design.md).

## Context

The Chrome extension acquires every operator-witnessed Capture today. `extension/src/background.ts`
calls `chrome.pageCapture.saveAsMHTML`, stitches a screenshot from `chrome.tabs.captureVisibleTab`
slices, and reads response headers from `chrome.webRequest`. Three problems follow:

- Evidence depends on extension APIs that change with each manifest revision.
- Firefox is out of reach. Firefox implements neither `pageCapture`
  ([Bugzilla 1745596](https://bugzilla.mozilla.org/show_bug.cgi?id=1745596)) nor the extension
  `debugger` API
  ([Chrome incompatibilities](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/Chrome_incompatibilities)).
- The extension cannot produce a transaction-level record, which
  [the standards register](../agents/osint-investigation-standards.md) asks for
  beside MHTML.

The background renderer (`src/main/services/backgroundRenderer.ts`) already acquires from the
main process over the Chrome Devtools Protocol (CDP): it saves MHTML and takes one screenshot of
the whole document with no stitching.

One browser fact constrains every option. A browser hands over response bodies, and the TLS
details of a response, only to a collector that was in place before the request was sent. `Network.enable` in CDP,
`network.addDataCollector` in WebDriver BiDi, and `webRequest.filterResponseData` in a Firefox
extension all share that rule; the
[TLS spike](../specs/2026-05-17-chrome-debugger-tls-spike.md) measured the CDP case. A page the
Operator is already looking at cannot yield a Transaction Record without a reload, and a reload
is a second observation.

## Decision

**The app's capture engine is the only acquirer.** It runs in the main process and drives a
browser over that browser's remote protocol. No extension code decides which bytes become
evidence.

**The extension becomes the Companion.** It carries the Active Case, Tags, Selectors, and
highlights into the Operator's everyday browser, and it opens a pipe for the engine. Those
features use extension APIs that Firefox also implements, so the Companion can be ported. A
Firefox Companion carries those features only: Firefox has no extension `debugger` API, so it
opens no pipe and offers no `companion` Capture. Capturing in Firefox means a launched Firefox.

**Full-artifact witnessed Captures happen in a browser Birdbrain launched** (method `launched`).
Birdbrain starts Chrome, Edge, Brave, Chromium, or Firefox with a remote-debugging port and a
profile directory of its own, one per Persona. Chromium browsers are driven over CDP. Firefox is
driven over WebDriver BiDi, because Firefox removed CDP in version 141
([CDP retirement](https://fxdx.dev/cdp-retirement-in-firefox/)). Chrome 136 and later ignore the
remote-debugging switches on the default profile directory
([Chrome for Developers, 2025-03-17](https://developer.chrome.com/blog/remote-debugging-port)),
so a Birdbrain-owned profile is the only arrangement that works on current Chrome.

**Ad-hoc Captures in an everyday Chromium browser go through the Companion's pipe** (method
`companion`).
On request the Companion attaches `chrome.debugger` to the tab, the engine takes MHTML, one
screenshot of the whole document, and a PDF, and the Companion detaches. A `companion` Capture
never carries a Transaction Record or Bound TLS Details, because the page loaded before the
attach.

**Recording is scoped to a Capture Session in a launched browser.** There the engine attaches at
launch, before any request, so every Capture taken during the session carries a Transaction
Record. A session-long attach in the everyday browser is not built: the TLS spike estimated 70 to
85 percent coverage in a multi-origin session, and the record most likely to be missing is the
main document.

**Background Captures stay in Electron's hidden window.** A Persona may therefore hold one
browser session per engine, an Electron partition and a launched-browser profile, both seeded
from the same cookie import. That import reads a cookie file or, under ADR-0052, a browser
installed on the Operator's machine.

**Capture Methods** are `companion`, `launched`, `background`, and `duplicate`. `extension` stays
as a legacy value for rows already written. `persona-window`, which never shipped, is withdrawn.

**Order of work.** The engine gains its new artifacts in the background renderer first, then
launched Chromium browsers, then the Companion pipe and the removal of the extension's
acquisition code, then Firefox.

## What this amends

**ADR-0002.** Bound TLS Details are recorded on `launched` Captures in a Chromium browser and on
`background` Captures, where the engine is attached before the request. The corroboration
re-fetch stays the floor wherever it runs, and the Manifest Entry says which of the two it
holds. ADR-0032 still skips the re-fetch while the Egress is not Direct, and nothing here
restores a direct connection.
ADR-0002's warning stands for the case it was written about: a session-long `chrome.debugger`
attach in the everyday browser is still not built. The per-Capture attach the Companion makes
shows Chrome's debugging infobar for the length of one Capture, and the maintainer accepted
that. [ADR-0032](0032-route-app-egress-but-do-not-disguise-the-browser.md) skips the TLS Cert
Chain while the Egress is not Direct and left "recording the certificate the render itself
received" as a separate decision; this is that decision.

**ADR-0030.** A witnessed Capture under a Persona is a `launched` Capture in that Persona's
profile, not an Electron window. "One persistent Electron session" becomes one session per
engine. Persona stays an axis beside the method, and the label rules are unchanged.

## Considered options

- **Keep the extension as one acquirer among several.** Rejected: two evidence pipelines to
  validate under [ADR-0004](0004-adopt-osint-assurance-baseline.md), and the manifest dependency
  stays on the evidence path.
- **A Firefox extension using `webRequest.filterResponseData`.** It reads response bodies in the
  Operator's everyday Firefox, which no Chrome extension API can. Rejected for now: it puts a
  second browser's extension APIs on the evidence path. It remains the known route if recording
  without a launched window is wanted in Firefox.
- **An Electron-hosted persona window for witnessed Captures.** Rejected: the
  [persona spike](../specs/2026-09-19-persona-bot-detection-spike.md) measured a fingerprint that
  differs from Chrome, and it can never be Firefox.
- **Moving background renders to a launched headless browser.** Rejected: Birdbrain would need a
  browser on the machine or would have to bundle one, and a headless instance cannot share a
  profile with a running windowed one.

## Consequences

- "Capture what I am looking at" with a Transaction Record works only in a browser Birdbrain
  launched. The everyday browser gets the snapshot tier.
- The Companion requests the `debugger` permission. Chrome shows an infobar during each
  `companion` Capture, the install warning is stronger, and the Chrome Web Store review process
  says "dangerous permission requests" draw closer review
  ([review process](https://developer.chrome.com/docs/webstore/review-process)).
- An Operator whose everyday browser is Firefox has no ad-hoc Capture. A Firefox extension
  could take a whole-page screenshot itself, but that would put extension code back on the
  evidence path, so it is left as a later decision.
- A Transaction Record of a signed-in page would hold the `Cookie`, `Authorization`, and
  `Set-Cookie` values the browser reported.
  [ADR-0030](0030-persona-is-a-provenance-axis-beside-operator.md) keeps cookie values inside
  the browser session. [ADR-0036](0036-credential-header-values-never-enter-a-transaction-record.md)
  replaces those values with a marker before the record is written.
- Firefox Captures have no MHTML and no Bound TLS Details: BiDi offers neither. Response bodies
  need Firefox 143 or later, and responses served from the memory cache are not collectable
  ([Bugzilla 1971780](https://bugzilla.mozilla.org/show_bug.cgi?id=1971780),
  [Bugzilla 1992210](https://bugzilla.mozilla.org/show_bug.cgi?id=1992210)).
- A launched Firefox shows a robot icon in the address bar
  ([Bugzilla 1709035](https://bugzilla.mozilla.org/show_bug.cgi?id=1709035)), and the WebDriver
  specification has a BiDi session report itself to the page through `navigator.webdriver`. A
  site can tell. Whether a launched Chromium browser shows the same to a page is not measured.
- A launched browser has to follow the Egress of ADR-0032 and fail closed. The everyday browser
  is outside Birdbrain's Egress, as extension Captures are today.
- Each pairing of engine and browser is a separate method to validate under ADR-0004.
- A Persona's two sessions can drift apart, for example when a site signs one of them out.
- Open issue #635, which proposed the single-shot screenshot through `chrome.debugger` with the
  stitcher kept as a fallback, is answered by this record: the stitcher goes.
