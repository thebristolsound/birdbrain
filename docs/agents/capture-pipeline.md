# Capture pipeline

The core ingestion path, from the Chrome extension through the local Hono server to disk, SQLite, and the renderer.

## 1. Overview

The capture pipeline is the core data ingestion path in Birdbrain. The Chrome extension collects
a page as MHTML plus a screenshot, extracted text, and response headers, and posts it over HTTP
to a Hono server bound to `127.0.0.1:19845` inside the Electron main process. The Capture
Lifecycle then hashes the content while streaming it to disk, appends a signed entry to the
per-case manifest, records the capture in SQLite, schedules post-capture work, and pushes
real-time events to the renderer.

MHTML is the only format the extension produces. Captures with `format: 'html'` exist only as
read-only legacy rows from before the MHTML migration; they have no manifest entry and no ingest
path.

**Current build status.** The wire protocol defines three capture sources (`auto`, `manual`,
`selector`), and the server validates all three. In the shipped extension, session auto-capture
and selector-triggered auto-capture are disabled by a hotfix in `extension/src/background.ts`
(the code paths exist but are commented out); the README states the same limitation. Manual
capture — the popup capture button and the right-click context menu — is the live extension
path. The desktop app's background recapture is a separate acquisition path that renders a URL
in a hidden window and feeds the same lifecycle ingest.

### Key components

| Component                   | Location                                                                                        | Role                                                                                                                                    |
| --------------------------- | ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Extension background worker | `extension/src/background.ts`                                                                   | Capture orchestration, suppression boundary, connection state                                                                           |
| Content script              | `extension/src/content.ts`                                                                      | Text extraction, selector matching, full-page screenshot stitching                                                                      |
| Capture-UI suppression      | `extension/src/captureSuppression.ts`, `captureHygiene.ts`                                      | Keeps Birdbrain's injected UI out of evidence                                                                                           |
| Toast system                | `extension/src/toast.ts`                                                                        | In-page feedback via Shadow DOM                                                                                                         |
| Extension HTTP client       | `extension/src/utils/api.ts`                                                                    | Typed client for the loopback server                                                                                                    |
| Companion relay             | `extension/src/relay.ts`, `src/main/services/companionRelay.ts`, `src/shared/companionRelay.ts` | Drives a tab through `chrome.debugger`, one signed request for each turn. Takes no Capture yet; see the note under the middleware stack |
| Companion capture engine    | `src/main/services/companionCapture.ts`                                                         | Takes the artifacts of a Capture over a relay session. Only its tests call it; see the note under the middleware stack                  |
| Capture server              | `src/main/services/captureServer.ts`                                                            | Hono server: capture, selector, attach, self-test and relay routes                                                                      |
| Capture Lifecycle           | `src/main/services/captureLifecycle.ts`                                                         | Ingest, verify, delete — the forensic-bearing path                                                                                      |
| Capture Store               | `src/main/services/captureStore.ts`                                                             | On-disk artifact layout, streaming hash-on-write                                                                                        |
| Manifest service            | `src/main/services/manifest.ts`                                                                 | Hash-chained, signed `manifest.jsonl` with write-ahead rollback                                                                         |
| Exclusion policy            | `src/main/services/exclusionPolicy.ts`, `src/shared/urlPatterns.ts`                             | Global and per-case ignored-URL matching                                                                                                |
| IPC channels / preload      | `src/shared/ipc.ts`, `src/preload/index.ts`                                                     | Typed events to the renderer                                                                                                            |
| Zustand store               | `src/renderer/stores/appStore.ts`                                                               | Capture-event ring buffer and stats                                                                                                     |
| Capture log                 | `src/renderer/components/status/CaptureHealth.tsx`                                              | Pipeline observability UI, opened from the top bar's status popover                                                                     |

## 2. Capture sources

### Manual capture

Manual capture is the extension's live path. Triggers:

- The capture button in the extension popup (`MANUAL_CAPTURE` message to the background worker).
- The right-click menu: **Birdbrain -> Capture Full Page** and **Capture Full Page (Scrolling)**.

Behavior:

- Requires an explicit `caseId`; the server validates that the case exists and is not archived.
- The background worker re-reads the tab's URL at capture time (the tab may have navigated since
  the popup rendered) and refuses to start until the ignore rules have loaded from the server —
  with no rules it cannot know whether the operator excluded the page.
- When the app's status says that no Operator name is saved, the extension stops before it archives
  the page and shows `NO_OPERATOR_NAME`. This covers the popup, the right-click menu, the capture
  card's **Capture again**, and a Tag or Quote on a page the case does not hold. Each one asks for the
  status again when it is used. The popup shows **Set Operator name** in place of **Capture now**.
  The button opens `birdbrain://settings?section=operator`.
- An in-flight guard keyed by tab prevents double submission.
- A toast on the page reports the outcome: success, degraded (screenshot dropped), or error.

### Auto and selector capture (disabled)

When enabled, auto capture fires on page-load completion during an active session (case inferred
from the server's active case), and selector capture fires when page text matches a case's
Selectors, in `auto` or `notify` mode. Both paths are currently commented out in the background
worker. Selector _matching_ still runs: matches highlight on the page, update the toolbar badge,
and are reported in the popup — they just do not trigger captures.

The server-side validation for all three sources remains live, so re-enabling the paths is an
extension-side change.

### Recapture

Recapture is app-initiated: a fresh background capture of an existing capture's URL, rendered in
a hidden window and stored as a linked sibling that supersedes the original (`method:
'background'`, `supersedesCaptureId`). It reuses the same lifecycle ingest described below and is
otherwise out of scope for this page.

## 3. The capture endpoint

### `POST /api/captures`

One multipart/form-data endpoint for all sources, validated by `CaptureUploadSchema`
(`src/shared/schemas.ts`). Principal fields:

| Field                                             | Notes                                                                                                   |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `source`                                          | `auto`, `manual`, or `selector` — the wire union; `recapture` never arrives here                        |
| `caseId`                                          | Required for `manual` and `selector`; inferred from the active case for `auto`                          |
| `url`, `title`, `timestamp`                       | Page identity as the extension observed it                                                              |
| `mhtml`                                           | The MHTML file part — required                                                                          |
| `screenshot`                                      | Optional PNG file part                                                                                  |
| `textContent`                                     | `document.body.innerText` at capture time                                                               |
| `headers`                                         | Main-frame response headers, when the cached set still matches the URL                                  |
| `httpStatus`                                      | The status `webRequest` reported for that main-frame response; omitted when the extension observed none |
| `browserVersion`, `userAgent`, `extensionVersion` | Provenance fields                                                                                       |

The record has no final-URL field. The extension reads `url` from the tab after the navigation has
settled, so it is already the post-redirect URL and the extension holds no requested URL to
compare it against. Sending one would restate `url` under a name that claims a redirect was
observed, so the field stays absent on this path and is written only by the background renderer,
which knows both URLs.

### Middleware stack, in order

1. **Host-header guard.** Any request whose `Host` is not a loopback literal is rejected before
   the body is read — the DNS-rebinding defense. The same step refuses any `chrome-extension://`
   origin but `COMPANION_EXTENSION_ID`, the ID the `key` in `extension/manifest.json` fixes.
2. **Body limit.** 250 MB across the request.
3. **CORS.** Only the pinned extension's origin and localhost origins are granted.
4. **Token auth.** Every request but OPTIONS requires `X-Birdbrain-Token`, reads included. The
   value is either the app's own token, new at each launch and written to `server-token`, or the
   token of a session a paired browser opened (`src/main/services/companionPairing.ts`).
   `TOKENLESS_REQUESTS` lists the exceptions: `/api/status`, which answers a caller with no token only that the app is
   running, its protocol number and the theme, and the three pairing routes. Hono applies the guard
   only to routes registered after it, so register every route below it. SECURITY.md states what
   pairing does and does not stop.

The relay routes (`/api/relay/open`, `step` and `close`) sit behind the same stack, and each message
also carries a proof in `X-Birdbrain-Proof`. The Companion opens a session, and each answer carries
the app's next commands or the outcome. Both sides hold every command to the list in
`src/shared/companionRelay.ts`, so a new command, parameter or script has to be added there. A
session asks for the tab's back and forward history, keeps the current page's address and title, and
stores nothing. To run one, call `relayCheck()` in the console of the extension's service worker.
`captureThroughCompanion` is a session task that takes a whole Capture and returns its artifacts, but
nothing passes it to the relay yet. It sends `Page.getFrameTree` in the same turn as every command and
abandons the Capture when the tab no longer holds the document it began on. A script it runs is
matched by the hash of its text, so an edit to one has to change `RELAY_SCRIPTS`.
The app and the extension each state `COMPANION_PROTOCOL`. Raise it with any change to these
messages, or to the pairing's, that an older copy cannot read: a mismatch refuses every session, and
the popup asks for a reload.

### Validation order inside the handler

1. **Operator-name gate.** If no operator name is configured in Settings, the capture is refused
   (400) and a `failed` event is emitted. Nothing is stored without an attributable operator. The
   extension's earlier stop (section 2) does not replace this gate: an app that does not send
   `operatorNameSaved` gets the capture and decides here.
2. **Case resolution.** For `auto`: an active session and active case must exist. For `manual`
   and `selector`: the named case must exist and not be archived. Case resolution runs _before_
   the exclusion check because exclusions are per-case — the case's policy cannot be known until
   the case is.
3. **Exclusion check.** The URL is matched against the case's effective ignored-URL patterns
   (global list plus the case's exclusions, or the case's alone in `override` mode). A match
   answers 403 naming the pattern and emits a `skipped` event.
4. **Manual dedup.** A manual capture of the same case and URL within the dedup window (5
   seconds, `MANUAL_DEDUPE_WINDOW_MS`) answers 409 and emits a `skipped` event.
5. **Screenshot size policy.** A screenshot part over 100 MB (`MAX_SCREENSHOT_SIZE`) is dropped
   rather than failing the capture; the response and the `stored` event carry the warning, and
   the extension shows a degraded toast. A silently missing artifact would let a clean-looking
   capture lose one.
6. **Ingest.** The MHTML stream is handed to the Capture Lifecycle (section 5).

### Response

```typescript
{
  captureId: string
  hash: string             // SHA-256 of the stored MHTML bytes
  manifestIndex: number
  status: 'ok'
  source: string
  screenshotStatus: 'saved' | 'dropped' | 'none'
  screenshotWarning?: string
}
```

On any ingest exception the server logs, emits a `failed` event, and answers 500.

## 4. What the extension collects

Inside the suppression boundary (below), a manual capture collects these. The screenshot starts
once the archive is in, because it repositions fixed elements while it runs. The rest is read in
parallel:

- **MHTML** via `chrome.pageCapture.saveAsMHTML` — the browser-rendered page with its
  subresources in one file. The first archive after the browser starts can come back unreadable,
  so the extension reads one byte of it and, if that fails, archives the page once more.
- **Tab metadata** (title) via `chrome.tabs.get`.
- **Plain text** — `document.body.innerText`, executed in the page via `chrome.scripting`.
- **A screenshot**, when the `captureScreenshots` setting allows: the full-page path stitches
  viewport slices on an `OffscreenCanvas` in the content script; the scrolling variant first
  scrolls to trigger lazy-loaded content (with a 120-second budget); each falls back to the next
  simpler path, ending at a single viewport shot. A hard byte budget bounds the bitmap. A page that
  runs past it keeps the slices already taken, and the outcome card calls the screenshot partial.

**Response headers** are cached per tab from `chrome.webRequest.onHeadersReceived` (main frame
only) and attached only when the cached URL still matches the captured URL — no headers rather
than the wrong page's headers. The cache is cleared on navigation start and tab close.

### Pages without a content script

Chrome runs `content.js` when a page loads, so a page that was open before the extension was
installed, updated or reloaded has none that the background can reach. The background starts it
there with `chrome.scripting.executeScript` when a capture or a toast needs it, after it strips
the elements an earlier copy added to the page. It does not put back a fixed page element that a
capture cut off by a reload left moved (#2895). `content.js` listens only once in each page, because Chrome
can run it in the same page as well. An earlier copy that a reload cut off in the middle of a capture
can still be scrolling the page, so a copy the background started takes a slice again when the page
moved under it, and gives up on the full page when that goes on. Where the script cannot run, how the capture ended shows on
the toolbar icon of that tab, as a badge and a tooltip.

### Capture-UI suppression

Birdbrain injects UI into the page it captures: the progress toast (`extension/src/toast.ts`) and
selector highlights (`extension/src/content.ts`). Both would otherwise be rendered into
screenshot frames and serialised into the archived MHTML, putting tool chrome inside evidence.

The suppression protocol (`extension/src/captureSuppression.ts`) is one suppress/restore boundary
around every capture:

- Each piece of in-page UI registers a teardown (`registerCaptureUiTeardown`). One
  `suppressCaptureUi()` call removes all of it; new in-page UI registers there rather than being
  added to each capture path. It must also be added to `removeInjectedBirdbrainUi()`
  (`extension/src/captureHygiene.ts`), the background's strip before it starts a content script, and
  its fallback for a tab where none can start or the one there cannot clear itself: that function is serialised into the page by
  `chrome.scripting.executeScript` and cannot reach the registry, so the two lists are kept in
  step by hand.
- The background wraps a capture in `withSuppression()`: it strips the UI before any frame or DOM
  snapshot is taken, refuses to inject UI into the tab while any capture on it is still
  collecting frames, holding toasts for delivery once the tab is idle rather than dropping them,
  and restores the highlights when the capture settles, including when it fails, so a failed
  capture never leaves the page stripped.
- Every screenshot path re-runs suppression immediately before each frame it takes: viewport,
  full-page, scrolling, and the fallbacks between them. The full-page path re-suppresses before
  every viewport slice, not once per capture.
- A path that cannot clear the page aborts the whole capture rather than the screenshot alone.
  The MHTML is collected inside the same bracket and is a snapshot of that same uncleaned page,
  so storing it as an ordinary screenshot-less capture would keep evidence that cannot be shown
  clean while telling the operator nothing.

What this establishes and what it does not: a screenshot produced by these paths is of a page
from which Birdbrain's own injected nodes had been removed immediately before each frame was
taken. The archived MHTML carries a slightly weaker claim of the same kind. It is a snapshot of a
page that was stripped when the capture bracket opened, and into which Birdbrain injected nothing
while the capture was collecting; there is no strip at the instant `pageCapture.saveAsMHTML`
serialises, because that API gives the extension no such hook. Neither is a statement about page
content the site itself renders, about anything injected by other extensions, or about the page's
state before or after the capture window.

### Toast feedback

| Status      | Message                                                                               | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------- | ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `capturing` | "Capturing page..."                                                                   | Shown once frames are collected; held while any capture on the tab is still collecting                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `success`   | "Page captured"                                                                       |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `degraded`  | "Captured (screenshot too large)"                                                     | The capture stored; the oversized screenshot was dropped                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `degraded`  | "Captured (partial screenshot: cut at the size limit, N pixels down an M-pixel page)" | The capture stored; its screenshot stopped at the byte budget before the end of the page. The upload does not record the cut                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `error`     | Mapped from the failure                                                               | 400 -> "Capture rejected: (detail)", 403 -> "Not captured: the app refused the page. Check your ignore rules." (the notice never names the rule, because the visited page can read it), 404 -> "Case not found", 409 -> "Not captured: Birdbrain received this page less than 5 seconds ago. Check the Case, then try again.", 500 -> "Not captured: the app could not store the page.", network -> "Can't reach the Birdbrain app. Is it running?", suppression failure -> "Not captured: Birdbrain could not clear its own controls from the page." |

Outcome toasts are held, not dropped, while another capture on the tab is collecting frames — how
a capture ended is the operator's only signal that it succeeded.

## 5. Ingest: the Capture Lifecycle

`ingestMhtmlCapture` (`src/main/services/captureLifecycle.ts`) is the forensic-bearing path.

1. **Stream-write and hash.** `writeMhtmlStream` (Capture Store) writes the MHTML to disk in a
   single pass while feeding a SHA-256 hasher, enforcing the 200 MB cap (`MAX_MHTML_SIZE`) and
   unlinking partial files on overflow or error. The hash covers exactly the bytes on disk.
2. **Content-address the sidecars.** The screenshot and extracted-text digests are computed
   _before_ the manifest entry is appended, so the same hex binds the signed manifest body and
   the database mirror. Absent artifacts are omitted (`undefined`, never `null` or empty) so
   legacy entry bodies stay byte-stable.
3. **Anchor the transaction facts.** Captured response headers are embedded in the signed entry
   when present, and so are the HTTP status and — for a path that resolved one differing from the
   URL it requested, which today is the background renderer — the final post-redirect URL. Each is
   omitted when unknown, never written as `0` or an empty string, so entries that predate them
   keep their canonical body and their chain hash. For a capture made by this build or later, the
   status the entry anchors is the status `report.html` and the PDF print: one derivation
   (`recordedHttpStatus`) feeds all three. Captures made before this are **not** covered by that
   equivalence — the extension sent a hard-coded `200` regardless of what the origin returned, so
   their reports print a status their manifest entry never anchored and the chain never attested.
4. **TLS corroboration re-fetch.** For HTTPS URLs, the main process re-connects to the origin
   after storage and records the certificate chain served _at that moment_. This is corroboration
   only — it binds nothing about the captured transaction (ADR-0002) — and it is fail-soft: a
   re-fetch problem can never fail the capture.
5. **The write-ahead manifest seam.** `withCaptureEntry` appends the signed entry, then runs the
   side effects — write the `.txt` and `.png` sidecars, insert the database row. Any failure
   re-throws: the seam truncates the manifest back to its pre-append offset and the store deletes
   the written artifacts. If the app is killed between the append and the database row, the entry
   can stay with no row in the database.
6. **The database row** duplicates the chain-linkage fields (`manifestIndex`, `prevHash`,
   `entryHash`) so the database and manifest can be cross-checked against each other during
   verification.

After ingest returns, two things happen off the request path:

- The capture id is handed to the **RFC 3161 timestamp worker** without blocking; the capture's
  trusted time stays `pending` until a token lands.
- `setImmediate` schedules **post-capture work**: selector matching
  (`selectorLifecycle.runActiveSelectorsForCapture`) against the extracted text, then **data
  extraction** into `extracted_data` (the indicator categories behind the Data Explorer).
  Extraction runs synchronously on the main process and is timed as a slow operation for
  Settings -> Diagnostics; a failure in either task is logged and never fails the capture.

### Storage layout

```
{storageRoot}/
  {caseId}/
    manifest.jsonl            -- signed, hash-chained audit log (one per case)
    {captureId}.mhtml         -- the captured page
    {captureId}.png           -- screenshot (when taken)
    {captureId}.txt           -- extracted plain text (when present)
    {captureId}_thumb.jpg     -- derived thumbnail
```

The database stores relative paths; the Capture Store (`captureStore.ts`) owns the layout, and
everything — ingest, verify, delete, extraction, thumbnailing, orphan scanning — goes through it.

## 6. Verification

`verifyCapture` re-establishes a capture's standing from primary material:

1. Stream the MHTML from disk and recompute SHA-256.
2. Verify the whole manifest chain for the case.
3. **Anchoring check.** A valid chain can still be truncated — removing trailing entries leaves a
   shorter, internally valid chain — so verification confirms this capture's content hash is
   anchored at its recorded manifest index before trusting the stored-hash comparison.
4. **Sidecar binding.** Screenshot and text digests are recomputed against the hashes recorded in
   the _signed manifest entry_, never against the database mirror, which is a cache an attacker
   could edit alongside the file.
5. Status is one of `verified`, `tampered`, `missing`, `chain-broken`, or `legacy` (pre-MHTML
   rows, which have no manifest entry and are grandfathered rather than judged).

Trusted time is resolved separately and attached to every result: `rfc3161`, `pending`, or
`none`. It is orthogonal to integrity — a byte-perfect capture is integrity-verified whether or
not a timestamp token exists. The result is persisted so the UI shows the _last_ verification
run; the displayed state is not a live check, and **Re-verify** produces a current one.

## 7. Deletion

### Deletion is not redaction

Each case directory carries a hash-chained, append-only manifest (`manifest.jsonl`). Deleting a
capture removes its database row and its files, and appends a `deletion` entry recording the
capture id, the time, the content hash and the operator. It does **not** remove the original
`capture` entry. That is what append-only means. A check of the chain detects an entry that was
edited, reordered or removed from the middle. It misses entries removed from the end, a chain
rewritten whole with no signatures, and any change made by whoever holds the signing key.

The consequence is that **the deleted capture's URL survives deletion**, along with its capture
time and hashes, because those fields live on the `capture` entry rather than the `deletion` one.
Any export that includes the audit trail (the default) ships that manifest, so a URL captured in
error is still in the evidence package handed to a third party.

Deletion is therefore a storage operation, not a redaction mechanism. A case is contaminated by
everything ever captured into it, and the remedy for a sensitive URL is a new case rather than a
delete. Redaction proper, a URL commitment scheme that lets an entry be verified without
disclosing what it points at, is tracked separately.

Deletion is write-ahead like ingest: the signed `deletion` entry is appended first, then files
are unlinked and the row removed, with the manifest rolled back if the side effects fail. Deletes
within one case are serialised through a per-case queue, because a rollback is a truncation and
two interleaved deletes could truncate each other's entries. Batch deletion commits a prefix: one
ordinary entry per capture, in order, halting at the first failure. A deletion entry can also
carry a `reason`, so that a deletion Birdbrain performed on its own account is distinguishable
from an operator deleting evidence. Nothing in the app records one today — the only route into
deletion is the operator's, and the pipeline self-test no longer deletes anything from a case.
Only chains written while it did — between #580 and #614 — carry that reason; older ones hold
the self-test's capture entry with no deletion beside it, which the Self-tests section below
sets out.

### Unreconciled deletions

The write-ahead ordering leaves a narrow window: if the app is killed between the manifest flush
and the row delete, the manifest holds a valid deletion entry while `captures` still holds the
row. Nothing about the chain is wrong in that state, so chain verification reports it as valid —
which is why **Settings -> Diagnostics -> Unreconciled deletions** exists. It re-verifies the
chain of every case it can read and joins the deletion entries against live capture rows, listing
any entry the database has not caught up with. Cases it could not read are named separately, and
nothing is claimed about them. Archived cases are scanned too.

What a finding establishes is bounded, and the panel says so: the chain verifies, and the row is
still present. Whether the capture's files are still on disk is **not** part of the claim — the
check never reads them.

Birdbrain performs no automatic repair, because the manifest holds the claim rather than the data:
truncating the entry would be a lie if the files are in fact already gone. The recovery action is
to **delete the capture again from its case**. That appends a fresh signed deletion entry and
removes the row; it succeeds whether or not the files survived, because each unlink is guarded by
an existence check. The stale entry stays in the chain, as append-only requires.

An evidence package exported from an unreconciled case already fails verification:
`evidence.json` lists a capture the signed manifest records as deleted, which the standalone
verifier reports as an `evidence.json coverage` failure naming the capture and saying the chain
records it as deleted.

The verifier stops there and does not call it an interrupted delete, because it cannot tell one
from the other. An `evidence.json` edited to re-add a capture that was legitimately deleted
produces the same failure on the same branch, and naming a crash would hand that edit an innocent
explanation.

## 8. URL filtering

Both sides consult the same pattern grammar (`src/shared/urlPatterns.ts`): regex literals in
`/slashes/`, globs with `*`/`?`, and plain substrings.

- **The server enforces.** The effective list for a case is the operator's global
  `ignoredUrlPatterns` combined with the case's own exclusions, or the case's alone in
  `override` mode (`exclusionPolicy.ts`). Operator-supplied regexes are evaluated inside a
  `node:vm` sandbox with a 200 ms budget, so a pathological pattern cannot stall the app. It fails
  open for a clicked or background capture: a pattern that runs out of time counts as no match
  and the capture goes ahead. Passive capture refuses the page instead. The exclusion list
  applies to every capture route into a case, manual included.
- **The extension pre-filters.** It mirrors the effective list from the status poll and skips
  blocked URLs client-side — advisory only; the server remains the enforcement point. Until the
  first successful poll loads the rules, manual capture refuses to start rather than guessing.
- **A hardcoded default list** in the extension skips browser-internal schemes (`chrome://`,
  `about:`, `data:`, `file:`, and the capture server itself) before anything is sent.

The pipeline self-test route is the one producer the exclusion list deliberately does not cover:
its URL is a fixed sentinel and its body a literal, so no operator-supplied content reaches it,
it writes into a throwaway sandbox rather than an investigation, and a broad pattern like `/./`
must not be able to break the operator's only proof that the pipeline works.

## 9. Observability

### Capture events

```typescript
interface CaptureEvent {
  type: 'received' | 'stored' | 'failed' | 'skipped'
  captureId?: string
  source: CaptureSource
  url: string
  timestamp: string
  error?: string // 'failed'
  skipReason?: string // 'skipped'
  durationMs?: number // 'stored'
  screenshotWarning?: string // 'stored' with a dropped screenshot
  warning?: string // General warning for any event type
  supersedesCaptureId?: string // Capture being superseded by a recapture job
}
```

| Event      | Emitted when                                                       |
| ---------- | ------------------------------------------------------------------ |
| `received` | The request passed validation and ingest is starting               |
| `stored`   | The lifecycle completed: manifest entry, files, and row all landed |
| `failed`   | Any exception in the pipeline, or the operator-name gate refused   |
| `skipped`  | An exclusion pattern matched, or manual dedup caught a duplicate   |

Events flow over the `CAPTURE_ACTIVITY` IPC channel through the preload bridge into the Zustand
store, which keeps a ring buffer of the 50 most recent events (aggregate success/fail/skip
counters accumulate independently). A full buffer drops the rows of waiting background jobs first,
so a large batch does not push out the rows the log shows. The top bar's status control (`StatusGroup`) reads the
counters and the connection state, and its popover's **Capture log** button opens the
`CaptureLog` component from `CaptureHealth.tsx`: the counters, connection and session state, the
last error, the activity list, and the two self-test buttons. The list leaves out a background job
that waits or runs, which the popover's Background Jobs list shows. A separate `NEW_CAPTURE` event carries the full capture row so the renderer prepends it
to the list without a refetch.

### Self-tests

- **Test Pipeline** (`POST /api/captures/test`): ingests a fixed literal body under the sentinel
  URL `birdbrain://pipeline-test` through the production ingest — manifest entry, files, row —
  into a throwaway sandbox, which is a temporary storage root carrying its own manifest plus a
  case row created for that one request. No investigation's chain gains an entry and no
  investigation gains a capture row, whatever happens next. The sandbox itself is torn down when
  the request ends, best-effort: the case row first, then the temporary directory, which is
  attempted whether or not the row went. A failure is reported to the operator rather than
  swallowed, so a failed teardown — or a process killed mid-run — can leave the case row, the
  temporary directory, or both. Teardown also keeps both on purpose, in the cases the Teardown
  entry below lists. A leftover case is named `Birdbrain pipeline self-test (temporary)` and
  stays until an operator deletes it; until then its sentinel capture verifies as missing,
  because a capture row's files are resolved against the configured storage root and the
  sandbox's files were never written there. Because the sandbox root is a temporary directory,
  a green result does not prove the configured storage volume is writable. The storage folder
  check in Settings, Diagnostics (`src/main/services/storageProbe.ts`) tests that: it writes,
  fsyncs, reads back and removes one small file in the storage root in use.
- **Sandbox residue** (`isPipelineSelfTestResidue` in `src/main/services/pipelineSelfTest.ts`): the
  check teardown runs before it deletes the sandbox case. A case counts as residue only when all
  of these hold. Its row is as the self-test created it: the sandbox name, and no description,
  case number, other case type, exclusion policy, archive, demo or sharing mark. Every capture
  row in it has the sentinel URL, and every exhibit row belongs to one of those captures. No
  table holds a row for the case, its captures or its exhibits, other than eight: `captures`,
  `capture_texts`, `exhibits`, `case_revisions` and `case_change_log`, which creating the case
  and ingesting the sentinel capture fill, and `exhibit_search_builds`, `exhibit_search_fields`
  and `extracted_data`, which the app derives from a capture without being asked. A table is
  read when a foreign key leads from it to the case, through any number of tables, or when it
  has a `case_id`, `capture_id` or `exhibit_id` column; a table that names a case by neither is
  not read. Because `case_revisions` and `case_change_log` are among the eight, a row that was
  added and then deleted does not by itself keep the case. The storage root in use can be
  listed and has no directory for the case, because the sandbox never writes there.
- **Teardown** checks the case first, because while the self-test runs the sandbox is an ordinary
  case that the capture server's routes accept, so a client holding the token can upload into
  it. When the case holds something else, teardown keeps the case and its temporary directory and
  logs `captureServer.self_test_sandbox_kept` at warn, rather than deleting that write with the
  case. When the storage root cannot be listed, teardown keeps both and logs
  `captureServer.self_test_storage_unavailable` at warn. When the case is already gone, teardown
  removes the temporary directory and logs nothing.
- **Startup sweep** (`sweepPipelineSelfTestResidue`): at startup, before the capture server, the
  app removes every `birdbrain-pipeline-test-*` directory in the temporary directory that holds
  a folder named for a case in the database, and logs each as
  `captureServer.self_test_temp_root_removed` at info. That includes the directory teardown kept
  beside a case something else wrote to. It removes no case and changes no case row, whatever
  the case is named and whatever it holds, and it writes nothing under the storage root
  ([decision](https://github.com/thebristolsound/birdbrain/pull/2181#issuecomment-6799450693)).
  A leftover case from a killed run therefore stays listed until an operator deletes it: on the
  dashboard, open the actions menu on its card, choose Delete and confirm. Two kinds of
  temporary directory are left: one that holds no case folder, from a run killed before its
  first store write; and one whose case folder names no case in this database, because the case
  is gone or another installation made it. A directory that cannot be removed is logged as
  `captureServer.self_test_cleanup_failed` at error. No route hides the sandbox from any listing.
- **Test HTTP** (`captures:testHttp` IPC): a `fetch` of `GET /api/status` from the main process,
  proving the listener independently of the extension.

Chains written before the sandbox landed hold what the self-test of the day put in the first case
in the list, and there are two eras of it. The earlier of the two deleted the capture row and its
artifacts directly and recorded no deletion at all, so those chains hold a bare `capture` entry as
part of normal operation rather than through any failure — these are the entries the export's
unreconciled-entry disclosure was written to explain. A later self-test routed its cleanup through
the deletion path with the reason `pipeline-test`, so those chains hold a matching `capture` and
`deletion` pair, or a bare `capture` entry where that cleanup failed.

## 10. Connection management

- The extension polls `GET /api/status` on a `chrome.alarms` schedule of 30 seconds — the MV3
  minimum for a repeating alarm — plus once at worker startup, and immediately after the popup
  switches the active case (so highlights and cached counts never lag a case switch by a poll
  interval).
- The server counts a poll with a paired browser's token as a heartbeat, because Chrome sends no
  `Origin` on that request, and reports the extension connected or disconnected to the renderer as that heartbeat appears and lapses.
- The status response carries what the extension mirrors: active case, session state, capture
  count, the effective ignored-URL patterns, the screenshot toggle, and whether an Operator name is
  saved (`operatorNameSaved`, a yes or no that never carries the name). No answer carries a token,
  and a caller without one gets the short answer that the middleware section describes.

### Badge states

| State                    | Badge                |
| ------------------------ | -------------------- |
| Disconnected             | `!` on gray          |
| Connected, idle          | empty                |
| Session active           | capture count on red |
| Selector matches on page | match count on blue  |

## 11. Extension attach routes

Three further POST routes serve the extension's annotate-from-the-browser features. All follow
the same active-case discipline as selector creation: the request's `caseId` must match the
server's active case.

- `POST /api/captures/lookup` — whether the case already holds a capture of a URL (canonicalized
  comparison). A read carried as a POST on purpose: the token guard lets a GET through, and a GET
  would answer any local process without a token.
- `POST /api/tags/apply` and `POST /api/notes` — apply a tag or create a note against the capture
  of a URL, _auto-capturing first_ when the case holds none (the request carries an MHTML payload
  for that path). The resolve-or-ingest step is serialised per case and URL so two concurrent
  attaches cannot each observe "no capture" and ingest duplicates. The attach runs strictly after
  a successful resolve, so a failed ingest attaches nothing.

## 12. Design decisions

### One endpoint, discriminated by source

An earlier design had three near-identical capture endpoints duplicating most of their logic. The
unified endpoint keeps the shared pipeline (hash, storage, manifest, events) in one place, makes
the per-source validation rules one explicit decision tree, and cannot drift between sources.

### Dedup on both sides, for different reasons

The server enforces a short manual-capture dedup window (5 seconds per case and URL, answering 409) because double-clicks and repeated context-menu hits are operator slips the server should
absorb. The disabled auto-capture path carries its own client-side dedup map so that, when
enabled, the extension avoids the HTTP round trip entirely for recently captured URLs.

### Fire-and-forget post-capture work

Selector matching and data extraction run via `setImmediate` after the response is sent: the
extension should not wait on them, and a failure in either must not make a stored capture look
failed. Each task is independently guarded and logged.

### A ring buffer for activity

The renderer keeps the 50 most recent capture events — enough recent history to debug a session
without unbounded growth — while aggregate counters accumulate independently, so rotation never
under-reports totals.
