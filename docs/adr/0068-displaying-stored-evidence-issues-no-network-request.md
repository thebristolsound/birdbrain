# Displaying stored evidence issues no network request

**Status:** Accepted

**Date:** 2026-12-28

The maintainer asked in
[#906](https://github.com/thebristolsound/birdbrain/issues/906) for this rule to be stated once
and for every display path to be checked against it.
[#937](https://github.com/thebristolsound/birdbrain/issues/937) carries that request. This record
adds no enforcement. Its code references are to `main` at `4b4609e`, plus the comment changes
that ship with it.

## Context

Five issues record one defect: a pane or a window that shows a page had no sound control of its own
on which hosts the page could contact. Four name a path of their own, and #904 is a hole in the
filter written for the first two. Each was found by reading one part of the code, and no written
rule said to look at the others.

- [#810](https://github.com/thebristolsound/birdbrain/issues/810): the MHTML viewer's session had no
  request filter. Its navigation guard does not see an image or a stylesheet, so one that the
  archive did not hold could be fetched while the app showed the Capture.
- [#886](https://github.com/thebristolsound/birdbrain/issues/886): the Wayback replay pane had the
  same gap with scripts on, so an archived page could contact any host from the Operator's
  computer.
- [#904](https://github.com/thebristolsound/birdbrain/issues/904): the filter written for those two
  let `file://host/share` through as a local file. On Windows that is a connection to a file
  server, which can receive the Operator's account name and a password response that can be
  attacked offline.
- [#906](https://github.com/thebristolsound/birdbrain/issues/906): a pre-v11 HTML Capture was shown
  in an inline frame, which no guest filter covers. Shipped builds fetched nothing, because the app
  page's Content Security Policy (CSP) happened to stop it. Without that policy the same document
  made nine requests (`src/renderer/components/captures/LegacyHtmlViewer.tsx:12-21`).
- [#2340](https://github.com/thebristolsound/birdbrain/issues/2340): the hidden window that prints a
  PDF had no filter and no proxy, so a pre-v11 HTML Capture could fetch its images over the
  Operator's own connection. It was found after #937 was filed.

## Decision

**Displaying stored evidence issues no network request.** A display path shows only bytes the Case
already holds. When a stored page refers to something the Case does not hold, the reference is
refused before it leaves the computer and the gap stays visible as a gap. A path that renders stored
markup refuses with a control that it owns and that denies by default, not through a policy written
for something else. A path that draws stored images or text puts only inline images and plain text
on its page. Content fetched now, such as an archive.org replay, is never presented as
stored evidence, and loads only after the Operator asks for it.

A display path that breaks the rule does two kinds of harm:

- **It changes what the evidence appears to say.** A resource fetched today is drawn inside the
  pane that presents the stored record, and nothing tells the two apart.
- **It tells someone that the Operator is looking.** The host behind the reference learns the
  Operator's address and the time. The person who wrote the page chose that host.

A new display path names the control that meets the rule, and the file that holds the control
carries a one-line pointer to this record.

## The display paths checked

| Display path                                                                                                           | What meets the rule                                                                                                                                                                                                                                                                                | What pins it                                                                                                                               |
| ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| MHTML Captures: the Page tab and the stored pane of the Wayback compare (`MhtmlViewer.tsx:57`)                         | A guest on `mhtml-sandbox`. Its policy lists no request host and turns scripts off (`src/main/webviewPolicy.ts:76-90`). `decideWebviewRequest` (`:361`) admits the guest's own file and the `data:`, `blob:`, and `about:` schemes, and `src/main/index.ts:344` asks it about each request.        | `tests/main/webviewPolicy.test.ts:253` for the decision; `e2e/mhtml-link-interactivity.spec.ts:368` and `:436` for clicks in a real window |
| Pre-v11 HTML Captures: the same two panes (`LegacyHtmlViewer.tsx:26`)                                                  | A guest on `legacy-html-sandbox`, with the same policy (`src/main/webviewPolicy.ts:92-120`) and the same filter                                                                                                                                                                                    | The same unit test; `e2e/legacy-html-guard.spec.ts:255` shows the filter refusing two images from disk in a real window                    |
| PDF export of a Capture (`src/main/services/pdfExport.ts:342`)                                                         | A session of its own, whose filter admits the stored file and `data:` URLs (`:237-251`), in a window with scripts and `dns-prefetch` hints off (`:321-325`)                                                                                                                                        | `tests/main/services/pdfExport.test.ts:309` and `:373`; `e2e/pdf-export-network.spec.ts:185` and `:247`                                    |
| The Screenshot tab, the annotation editor, and image Exhibits (`CaptureViewer.tsx:443`, `ImageTab.tsx:325` and `:460`) | The main process reads the stored file and the app draws it from a `data:` URL. The app page's CSP allows images only from the app itself and `data:` (`src/renderer/index.html:12`).                                                                                                              | `tests/rendererCsp.test.ts:118` for the CSP                                                                                                |
| Thumbnails in the Captures list, the Overview, and the Notes list (`useCaptureThumbnail.ts:7`, `NoteListRow.tsx:63`)   | The same two                                                                                                                                                                                                                                                                                       | The same test                                                                                                                              |
| The Text and Links tabs, and the Data screen's text views (`CaptureTextPanel.tsx:65`)                                  | React renders the values as text. `src/renderer` renders no `<iframe>` and sets no `srcDoc` or `dangerouslySetInnerHTML`.                                                                                                                                                                          | The same test, for the CSP behind them. No test pins the absence.                                                                          |
| `report.html` and `certification.html`, which the Operator's browser opens                                             | Each file carries its styles inline and refers to no link, script, web font, or remote image. The one `<img>` is a `data:` URL (`src/main/services/reportHtml.ts:1927`), and each file has its own `esc` (`:3074`, and `src/main/services/certification.ts:824`) that escapes text from a Capture. | `tests/main/services/export.test.ts:3087` for the escaping in `report.html` only. No test asserts the absence of remote references.        |

The fourth, fifth, and sixth rows rest on how the screen is built, with the CSP as the second
control. #906 is the reason not to rest on the CSP alone: a screen that hands stored markup to the
app's own page breaks the rule even while the CSP hides it.

The Wayback replay pane is the deliberate exception, and it shows no stored evidence. Its filter
allows one host, `web.archive.org` (`src/main/webviewPolicy.ts:144`). The lookup never runs on its
own (`src/renderer/lib/api/wayback.ts:21`), and closing the panel or changing the Capture clears the
selected snapshot (`src/renderer/components/captures/WaybackPanel.tsx:147-159`), so opening the
Wayback tab contacts nobody.

## What the rule does not cover

- **Network hints.** The request filters do not see `<link rel="dns-prefetch">` or
  `<link rel="preconnect">`. `disableDnsPrefetch` (`src/main/services/egress.ts:92`) turns the first
  off for the whole app. Electron opens no connection for the second by itself. That was measured on
  Electron 45.8.2 on Linux only, by `e2e/app-background-network.spec.ts`, and an Electron upgrade
  must measure it again ([#935](https://github.com/thebristolsound/birdbrain/issues/935)).
- **A storage folder on a network share.** Reading a stored file then crosses the network to the
  share the Operator chose. The two evidence viewers admit that one address
  (`src/main/webviewPolicy.ts:82` and `:111`). The PDF export admits no `file:` URL that names a
  host, the stored file included (`src/main/services/pdfExport.ts:220-242`).
- **Other local files.** A stored page that names a file on the Operator's disk makes no network
  request. A separate control refuses it: an evidence viewer reads only the file it was opened on
  ([#896](https://github.com/thebristolsound/birdbrain/issues/896), into which
  [#934](https://github.com/thebristolsound/birdbrain/issues/934) was folded as a duplicate), and so
  does the PDF export.
- **Scripts in the replay pane.** The pane runs archive.org's scripts, and a request filter does not
  see WebRTC or WebTransport, which only a script can start
  (`src/main/services/pdfExport.ts:317-321`). The one-host list is therefore not a complete limit
  there. The evidence viewers run no scripts.
- **Stored files opened outside the app.** An MHTML file in an Evidence Package, a downloaded
  Capture, or a file opened from the storage folder follows the rules of the program that opens it.
  Birdbrain controls none of its requests.
- **Stored content read through the MCP server.** `src/mcp` gives page text and screenshots to the
  client the Operator connected. What that client sends on is outside this rule.
- **Actions the Operator takes.** Looking up a snapshot, recapturing, and opening a link in the
  browser contact a site on purpose.
- **The app's own traffic.** Update checks, timestamp requests, and Shared Case sync can run while
  evidence is on screen. [`SECURITY.md`](../../SECURITY.md#network-egress) lists them.

## Consequences

- A review of a new display path has one question to ask, and a guest partition policy is not the
  only place to look for the answer: #906 and #2340 were a frame and a window that no partition
  policy reached.
- A page that was stored without its images shows gaps, and the viewer does not fill them from the
  live site.
- The table is a check made on one date. A later change to a listed path does not update it.
- Two rows have no test for the absence they rely on. This record does not add one.
