# Archiving a page's media files as part of a Capture: research

**Date:** 2026-11-30

**Status:** Research. Nothing here is decided or implemented. This document proposes no
implementation plan and changes no code.

**Question:** The maintainer wants a Capture to collect the page's videos, images, and other
media (audio, posters, thumbnails, and similar), not only a screenshot and a saved page. What do
the standards, the browser interfaces, the existing tools, and the published evidence guidance
say about doing that, and which approach fits Birdbrain?

**Frame of reference:** a point-in-time reading.

- Birdbrain paths are at `origin/main` `763a883ef`.
- Web sources were read on 2026-11-30. Numbers in square brackets point to
  [References](#references). Where a claim depends on a version, the reference gives it.
- "Sources say" sections report what a source states. Sections and bullets marked **Inference**
  are this research's reasoning about Birdbrain and are not statements from a source.
- Claims that no primary source confirmed are marked "not confirmed" in place and collected
  under [Not verified](#not-verified).

## Summary

- No single mechanism collects all media. A page delivers media in three ways that need
  different handling: plain files (an image, a poster, an MP3, an MP4 behind a `src`), adaptive
  streams that a script feeds to the player in segments, and streams protected by digital
  rights management (DRM).
- The Berkeley Protocol lists embedded media files among the items to collect with a page, and
  asks that content be collected "in its native format or in a state as close to its original
  format as possible", with every conversion documented [36]. SWGDE gives the same order of
  preference: native files first, a screen recording as the last resort [37][38].
- Birdbrain already records the browser's account of a page's network exchanges as a WARC, the
  Transaction Record. Its per-resource budget is 10 MB and its total budget is 50 MB
  (`src/shared/constants.ts`), so a small image fits and a video does not.
- Browser-based archivers solve the large-body problem by intercepting the response and reading
  it as a stream, and they refuse to keep partial byte ranges [24]. Dedicated downloaders
  (yt-dlp) solve the adaptive-stream problem and produce a playable file, at the cost of a
  second retrieval and a file that the tool assembled [27].
- DRM-protected media cannot be archived in a usable form by any tool read here. yt-dlp marks
  such a format as one that "cannot be downloaded" [28].

## Ranked recommendation

All four rows are **Inference**. The reasons cite the findings that support them.

1. **Keep the media the page loaded during the recorded observation, and store each media file
   as its own hashed file linked to the Capture.** Top choice. It is the only option whose bytes
   come from the observation the Capture records, so it needs no new claim about a second
   request. It follows the Berkeley Protocol's item (d) and its native-format rule [36]. It
   extends a path Birdbrain already has (the Transaction Record), needs no new runtime
   dependency, and fits the Exhibit and Derived File model in
   `docs/adr/0023-exhibits-are-the-unit-of-evidence.md`. It covers images, the displayed
   `srcset` candidate, posters, thumbnails, and audio or video served as one file. For an
   adaptive stream it yields the manifests and the segments the player requested, which is a
   true record and not a playable file. Its cost is a streaming read for large bodies (the
   current 10 MB per-resource budget excludes almost every video) and a rule for byte ranges.
2. **Fetch a plain media URL again through the same browser session when the recorded copy is
   absent or over budget.** A second request, made with the session's cookies and Egress, gets
   the whole file where the page asked only for byte ranges. It must be recorded as a separate
   retrieval with its own time and headers, never as part of the observed navigation, in the
   way `CONTEXT.md` separates Corroboration from the Capture.
3. **Offer an Operator-requested download through yt-dlp for adaptive streams, as a separate
   Exhibit linked to the Capture.** It is the only route read here that turns an HLS or DASH
   stream into a playable file with the platform's metadata beside it [27]. It ranks third
   because it adds two external programs (yt-dlp and `ffmpeg`) with license terms that depend on
   the build [27][30], it retrieves the media in a second session outside the browser, and its
   output is a file the tool assembled, so Birdbrain must record the tool, its version, and the
   transformation [36].
4. **Record the tab's picture and sound only when nothing else works.** SWGDE names screen
   recording the last resort [38]. It is a re-encoding of what played, and it is the only
   option left for DRM-protected media and for some live streams.

Not recommended: embedding Browsertrix Crawler or ArchiveWeb.page. Both are AGPL-3.0, and
Birdbrain is MIT (`LICENSE`). Both also duplicate the capture engine Birdbrain already has.
Their documented behaviors and recorder source are the best public reference for row 1.

## What Birdbrain stores today

- **A Capture holds MHTML and, as available, a screenshot, a Transaction Record, and a PDF.**
  `CONTEXT.md` defines this under **Capture**. The features page states that "Birdbrain does not
  save video" (`website/content/docs/features.mdx`, Limits).
- **The Transaction Record is one WARC per Capture.**
  `docs/adr/0035-one-transaction-record-per-capture.md` decides it, and
  `docs/specs/2026-09-30-capture-engine-design.md` designs it: the engine enables the Chrome
  Devtools Protocol (CDP) `Network` domain, then reads each body with `Network.getResponseBody`
  after `Network.loadingFinished`. The code is `src/main/services/transactionRecorder.ts` for a
  background render and `src/main/services/launchedBrowser/tabRecording.ts` for a launched
  browser. The WARC writer is `src/packages/transaction-record/`, built on `warcio` 2.4.12
  (`package.json`).
- **The record states what the browser reported.** Bodies arrive decoded, headers arrive parsed,
  and the payload digest covers the decoded body (ADR-0035; capture engine spec, "What the
  record is and is not").
- **Budgets.** `TRANSACTION_RECORD_RESOURCE_BYTES` is 10,000,000 and
  `TRANSACTION_RECORD_TOTAL_BYTES` is 50,000,000 (`src/shared/constants.ts`). The inventory in
  the Manifest Entry accounts for each exchange over budget, cached, failed, cancelled, or still
  in flight (`CONTEXT.md`, **Transaction Record**).
- **A launched browser's record leaves out some bodies.** It holds no request body
  (`docs/adr/0051-a-launched-browser-records-no-request-body.md`) and no response body the
  browser returns as text (`CONTEXT.md`, **Transaction Record**).
- **Credential headers.** The values of `Cookie`, `Set-Cookie`, `Authorization`, and
  `Proxy-Authorization` never enter a record. A token in a URL or a response body stays
  (`docs/adr/0036-credential-header-values-never-enter-a-transaction-record.md`).
- **Images.** A background render pins each displayed `srcset` image to the source it displayed
  and counts them. It leaves alone an image shown from a `blob:` address, one still loading,
  and any image in a frame or a shadow root
  (`docs/adr/0055-a-background-render-pins-image-sources.md`).
- **Exhibits and Derived Files.** ADR-0023 names `image` as an Exhibit kind, to arrive by
  right-click save with EXIF as a Derived File (issue #47, open), and says "scraping every image
  out of an MHTML is a later per-Case opt-in derivation". It names no `video` or `audio` kind.
  `detectKind` in `src/main/services/staging.ts` returns `document`, `image`, or `attachment`.
- **WARC and WACZ.** `docs/adr/0004-adopt-osint-assurance-baseline.md` and
  `docs/agents/osint-investigation-standards.md` commit to WARC beside MHTML and to WACZ as an
  export mapping. The WACZ spike is issue #799, open; ADR-0035 says no WACZ export is built
  until Transaction Records exist.
- **No streaming read exists.** A search of `src/` finds no use of the CDP `Fetch` domain,
  `IO.read`, or `Network.streamResourceContent`. The only `will-download` handler is on the
  guest session in `src/main/index.ts`.
- **Not found.** No ADR or spec decides anything about video, audio, HLS, DASH, yt-dlp, or
  `ffmpeg`. The searches covered `docs/adr/` and `docs/specs/`.

## Archive formats and standards

### WARC (ISO 28500:2017; the IIPC publishes version 1.1)

Sources say [1]:

- A `response` record holds the full HTTP response. Its payload is the HTTP entity body, and a
  truncated block truncates the payload at the same position.
- `WARC-Block-Digest` covers the whole record block. `WARC-Payload-Digest` covers the payload.
  Both are optional, and the standard recommends no algorithm.
- `WARC-Truncated` records that a writer cut a resource short, with a reason of `length`,
  `time`, `disconnect`, or `unspecified`.
- A `revisit` record with the identical-payload-digest profile records a later sighting of the
  same payload without storing it again. The two sightings need not share a URL.
- A `resource` record holds a file without protocol information. A `conversion` record holds an
  alternative version of another record's content. A `metadata` record describes another record.
- A record too large for one file can be split into `continuation` segments, whose payload
  digest is the digest of the reassembled record.
- The standard says nothing specific about byte ranges. A `206` response is a response like any
  other.

The Library of Congress prefers WARC with record-at-a-time `gzip` compression for web archives
and accepts WACZ. It also warns that capture tools "cannot capture all web content" and lists
"Multi-media rich content" and "Streaming media" among the types that may not be preservable
through web capture [39].

### WACZ 1.1.1 and its signing extension

Sources say:

- A WACZ is a ZIP that holds WARC files under `archive/`, a CDXJ index, a `pages.jsonl` page
  list, and a `datapackage.json` that lists every file with its size and SHA-256 hash. A
  `datapackage-digest.json` hashes that list [2].
- Replay software reads only the byte ranges it needs from the ZIP, so a large media file inside
  a WACZ does not need to load whole [2].
- The signing extension is version 0.1.0 and calls itself a working draft. It puts one
  `signedData` object in `datapackage-digest.json`: an anonymous signature with a public key,
  or a signature by a domain's TLS key with an RFC 3161 timestamp [3].
- The extension states its own limit: it authenticates who created the archive and when, and it
  "does not make any guarantees from the perspective of the web server serving the content" [3].

### MHTML

Sources say:

- RFC 2557 (March 1999) defines a `multipart/related` MIME document whose parts carry a
  `Content-Location` header naming the URL each part came from [4].
- Chrome's `chrome.pageCapture.saveAsMHTML` and CDP's `Page.captureSnapshot` both produce
  MHTML. CDP describes the content as "iframes, shadow DOM, external resources, and
  element-inline styles", and marks the command experimental [5][6].
- MHTML has no place for request headers, response headers, status codes, or digests [4].
- SWGDE notes that a browser's saved page fits static sites and that dynamic content "may be
  limited to the current user's view at that time." Its example is video that JavaScript serves
  from another site [37].

Whether Chrome writes `video` and `audio` sources into MHTML is not confirmed. Hunchly's
documentation describes the format as holding "text, CSS styles and images" [35].

### HAR

HAR is a JSON log of requests and responses made by browser developer tools. This research did
not read its specification, so its handling of binary bodies and digests is not confirmed.
`CONTEXT.md` lists HAR under the names to avoid for a Transaction Record.

## How media arrives in a browser

| Delivery | What the browser fetches | What an archiver can obtain |
| --- | --- | --- |
| `img`, `video`, or `audio` with a file `src`; a `poster` | One URL. For audio and video the browser may ask for byte ranges | The file, complete when the full range was served |
| `srcset`, `picture` | One candidate, chosen by viewport and pixel density | The displayed candidate. Other candidates only if the archiver requests them |
| Lazy loading | Nothing until the element nears the viewport | The file, after scrolling |
| CSS background image | One URL from a stylesheet | The file |
| `blob:` URL | Nothing. The address names an object in the page's memory | Nothing from the network under that address |
| Media Source Extensions (MSE) | A script fetches segments and appends them to a `SourceBuffer` | The segments and manifests the script requested |
| HLS, MPEG-DASH | A manifest, then segments for the chosen quality, often with audio and video as separate tracks | The requested quality only, as segments |
| Encrypted Media Extensions (EME) | Encrypted segments and a license exchange | Encrypted segments |

Sources say:

- MSE "allows JavaScript to dynamically construct media streams." Applications append data
  segments to `SourceBuffer` objects and "can adapt the quality of appended data" [18].
- An HLS Master Playlist lists variant streams and alternative audio and video renditions.
  Segments may be byte ranges of one file (`EXT-X-BYTERANGE`) and may be encrypted
  (`EXT-X-KEY`). RFC 8216 is Informational, dated August 2017 [20].
- A `206` response carries part of a representation, and its `Content-Range` header says which
  part [21].
- EME "does not define a content protection or Digital Rights Management system." A Content
  Decryption Module (CDM) does the decryption, and the specification notes that many
  implementations decrypt only media supplied through MSE [19].
- Browsertrix's behaviors show what an archiver has to do to load more than the page loaded by
  default: Autofetch requests the other `srcset` resolutions, `data-*` URLs, and lazy-loaded
  resources, and Autoplay starts each video and audio element, muted, or fetches a media
  element's source URL directly when it has one [22][23].

The `srcset`, lazy-loading, and `blob:` rows describe the HTML Standard and the File API. This
research did not re-read those specifications; see [Not verified](#not-verified). MPEG-DASH is
ISO/IEC 23009-1, which this research did not read.

**Inference:**

- A recorded MSE stream is a set of segments for the quality the player chose during the time
  it played. It is a true record of what the browser received and it is not a file a media
  player opens. Turning it into one means concatenating or remuxing, which is a transformation.
- Media the Operator did not play, or a quality the player did not choose, is absent from the
  observation. Collecting it means making requests the page did not make.
- A `blob:` address on a `video` element usually means MSE, so the element's `src` gives an
  archiver nothing to fetch.

## Capture mechanisms

The CDP facts are from the protocol definition at revision r1756183, rolled on 2026-11-27 [7][8][9].

| Mechanism | Reads response bodies | Notes |
| --- | --- | --- |
| CDP `Network.getResponseBody` | Yes, from a buffer | Returns the body as one string, base64 for binary [7] |
| CDP `Network.enable` buffer limits | Sets the buffer | `maxTotalBufferSize` and `maxResourceBufferSize` are experimental parameters [7] |
| CDP `Network.streamResourceContent` | Yes, as chunks | Experimental. Returns what is buffered, then `dataReceived` events carry the data [7] |
| CDP `Fetch.getResponseBody` | Yes | The request must be paused at the response stage [8] |
| CDP `Fetch.takeResponseBodyAsStream` | Yes, as a stream | Read with `IO.read`, sequential only. Afterwards the client must supply the body to the page or cancel the request [8][9] |
| CDP `Page.captureSnapshot` | MHTML only | Experimental [6] |
| CDP `Page.startScreencast` | No | Experimental. Sends frames as images [6] |
| CDP `Media` domain | No | Experimental. Reports player properties, events, messages, and errors (`pdl/domains/Media.pdl` at the same revision) |
| Electron `webContents.debugger` | Same as CDP | The background renderer already sends CDP commands through it (`src/main/services/transactionRecorder.ts`) |
| Electron `session.webRequest` | No | Listeners receive URL, headers, status, and resource type, including `media` [15] |
| Electron `protocol.handle` with `net.fetch` | Yes | The handler answers the request itself, so it can copy the body it forwards [16] |
| Electron `ses.downloadURL`, `will-download` | Writes a file | A new request through the session's network stack [16] |
| `chrome.debugger` | Same as CDP, restricted | The allowed domains include `Network`, `Fetch`, `IO`, and `Page`, and exclude `Media` [11] |
| `chrome.webRequest` | No | Offers the request body and response headers. Manifest V3 keeps blocking handlers for policy-installed extensions only [12] |
| `chrome.declarativeNetRequest` | No | Rules block, redirect, or modify headers without the extension seeing the request [13] |
| `chrome.pageCapture` | MHTML only | [5] |
| `chrome.tabCapture` | No | Gives a `MediaStream` of the tab's picture and sound, only after the user invokes the extension [14] |
| `chrome.downloads` | Writes a file | Not read for this research; not confirmed |

Sources say:

- `Network.takeResponseBodyForInterceptionAsStream` is not in the `Network` domain at this
  revision. The only mention left is a stale comment in the `Fetch` domain.
  `Fetch.takeResponseBodyAsStream` is the current command [7][8].
- Chromium's own defaults, when a client passes no limits, are 200 MB in total and 20 MB for
  each resource on desktop platforms. `Network.getResponseBody` answers "Request content was
  evicted from inspector cache" for a body the buffer dropped and "No data found for resource
  with given identifier" when it holds none [10].
- `chrome.webRequest` documents that one URL request "can be split into several HTTP requests
  (for example, to fetch individual byte ranges from a large file)" and that the interface does
  not show the final headers sent to the network [12].
- Electron registers a Widevine CDM only in builds compiled with Widevine support, calls that
  support experimental, and says an app may need to be signed with a license from Widevine [17].

**Inference:**

- Birdbrain's engine speaks CDP in both the background renderer and a launched browser, so the
  `Fetch` stream is available in both without a new dependency. It changes page timing, because
  the engine pauses each matching response. The capture engine spec already records one risk
  from enabling an event domain ("Risk: enabling an event domain").
- The _Planned_ Companion can reach `Fetch` and `IO` through `chrome.debugger`. No extension
  interface other than `chrome.debugger` reads a response body.
- Whether `Network.getResponseBody` returns a body for a request made by a media element is not
  confirmed. Chromium's media loader may bypass the inspector's buffer. A probe has to measure
  it, as the capture engine probe did for other cases.

## Existing tools

Maintenance columns come from each project's public GitHub repository, read on 2026-11-30.

| Tool | What it captures | Media handling | License | Maintenance | Fit for an Electron app |
| --- | --- | --- | --- | --- | --- |
| Browsertrix Crawler | WARC and WACZ through a browser it drives over CDP | Autoplay, Autofetch, and site behaviors. Streams large bodies. Re-requests a ranged response in full [22][24] | AGPL-3.0 | Release 1.15.4, 2026-11-11 | Poor. License, and a Docker deployment (not confirmed here) |
| ArchiveWeb.page | WACZ from interactive browsing, as an extension and as an Electron app [26] | Shares the Webrecorder behaviors (not confirmed in its own documentation) | AGPL-3.0 | Release 0.17.3, 2026-11-28 | Poor. License. It is itself the closest comparable product |
| ReplayWeb.page and wabac.js | Replay only | Rewrites HLS and DASH manifests for replay, with site fixes over time [25] | AGPL-3.0 | wabac.js 2.28.1, 2026-11-28 | A separate viewer for an exported WACZ. Not embeddable under MIT |
| warcio.js | WARC reading and writing | None of its own | MIT per GitHub. Its npm metadata says Apache-2.0 | Release 2.4.12, 2026-09-04 | Already a dependency |
| yt-dlp | Audio and video from supported sites | Extractors, format selection, merge through `ffmpeg`, metadata files [27] | Unlicense for the source. The bundled executables are GPLv3+ [27] | Release 2026.11.23 | Shell out to a separate executable |
| `ffmpeg` | Conversion; HLS and DASH input [42] | Stream copy or transcode [29] | LGPL 2.1+ or GPL, by build. `--enable-nonfree` builds cannot be redistributed [30] | Not checked | Shell out. The license follows the chosen build |
| gallery-dl | Image galleries from supported sites | Hands HLS and DASH video to yt-dlp [31] | GPL-2.0 | Release 1.32.21, 2026-11-21 | Shell out to a separate executable |
| SingleFile | One HTML file for each page, or a ZIP, or MHTML [32] | Not confirmed for video and audio | AGPL-3.0 | Release 1.43.0, 2026-11-28 | Poor. License |
| ArchiveBox | Many outputs for each URL: WARC by `wget`, SingleFile, PDF, screenshot, media [33] | Calls yt-dlp into a `media` folder. Size setting `YTDLP_MAX_SIZE` [33] | MIT | Release 0.9.77, 2026-10-27 | A server application. A reference for composition, not a component |
| Bellingcat auto-archiver | Per-URL archive from a module pipeline [34] | A generic extractor on yt-dlp, a WACZ module, hash and timestamp enrichers [34] | MIT | Release 1.4.0, 2026-11-27 | A Python pipeline. A reference for composition, not a component |
| Conifer | A hosted recording service | Not read | Apache-2.0 | Last push 2026-07-22. No release | None |
| Hunchly | MHTML for each page, with hashes [35] | Hashes "MHTML files, photos and attachments" with SHA-256. Can pull Chrome downloads into a case [35] | Commercial | Knowledge base updated 2025-10-02 | None. A comparison point |

Sources say, in more detail:

- **Browsertrix Crawler's recorder** [24]. It enables the CDP `Fetch` domain. It reads a body
  with `Fetch.takeResponseBodyAsStream` in 64 KB reads. Its constants set 5,000,000 bytes as the
  size above which it streams a body that is not an essential resource, and 200,000,000 bytes as
  the largest network load. For a `206` response it keeps one that covers the whole file,
  re-requests the URL without the `Range` header when the range starts at byte 0, and skips
  other partial ranges. Its source writes `revisit` records for duplicate payloads.
- **Browsertrix's YouTube behavior** selects "a video format that the crawler will be able to
  replay correctly. Currently, this will be a .mp4 at 360p resolution due to YouTube
  limitations" [22].
- **yt-dlp** [27]. Its default selection is the best video and the best audio, merged, which
  needs `ffmpeg`. `--write-info-json` writes the video's metadata to a file,
  `--write-thumbnail` and `--write-subs` write those files, `-k` keeps the intermediate files
  after a merge, and `--remux-video` and `--recode-video` are separate options. Full YouTube
  support needs a JavaScript runtime as well. Its format metadata has a `has_drm` field: "True
  if the format has DRM and cannot be downloaded" [28].
- **`ffmpeg`** [29]. Stream copy copies packets without decoding, filtering, or encoding them,
  so it loses no quality, and is "useful for changing the elementary stream count,
  container format, or modifying container-level metadata". Transcoding "in most cases degrades
  the stream quality".
- **Hunchly** states the limit of a hash: it shows the file did not change after it was hashed,
  and it does not stop the person who holds the file from changing it and hashing it again [35].

## Evidence and preservation practice

Sources say:

- **Berkeley Protocol** (OHCHR and UC Berkeley, 2022) [36].
  - Paragraph 154: collect content "in its native format or in a state as close to its original
    format as possible. Any alterations, transformations or conversions caused by the collection
    process should be documented."
  - Paragraph 155 lists what to collect: (a) the target web address, (b) the HTML source code,
    (c) a full-page capture, (d) embedded media files ("if downloading a web page with videos or
    images, for example, those specific items should also be extracted and collected from the
    web page"), (e) embedded metadata, (f) contextual data, (g) collection data, including the
    collector, the IP address used, any virtual identity, and a time stamp, and (h) a hash
    value. It calls the first three a minimum standard.
  - Paragraphs 168 and 169: keep an evidentiary copy "in its original form" in every format in
    which it was collected, and do analysis on working copies.
  - Paragraph 170 names fixity checking as part of storage. Paragraph 197 advises processing
    only working copies, including reformatting.
  - Paragraph 31 sets data minimization against paragraph 32's warning about under-collection:
    collect what is relevant, and collect it before it disappears.
- **SWGDE 21-F-001, Best Practices for Acquiring Online Content** [37].
  - Section 7.2: raw media, pages, and scripts "should be acquired in its native form, file
    formats, and language".
  - Section 7.3: hash the whole collection and each file with a NIST-approved algorithm.
  - Section 7.1: a video recording of the screen gives context and is preferred over stills for
    that purpose.
- **SWGDE Guidelines for Video Evidence Canvassing and Collection, version 1.0** [38]. Download
  the embedded video directly when feasible, use a download tool when no direct download exists,
  and "as a last resort" record the screen. Document the source, account name, URL, a snapshot
  of the site, and the date and time. The same section says the investigator should obtain
  proper legal authority before collecting video from online sources. That is SWGDE's position
  for its audience and is not advice from this research.
- **Library of Congress Recommended Formats Statement** [39][40]. For video it prefers the
  version "delivered to the content distributor" at its original resolution and frame rate, and
  it requires files to "contain no measures (such as digital rights management [DRM]
  technologies or encryption)".
- **Embedded metadata.** The IPTC tested how platforms treat embedded photo metadata in 2013,
  2016, and 2019. In 2019, Twitter, Pexels, Pixabay, and Unsplash stripped it from saved files,
  Facebook removed all XMP and kept a few rights fields, and Flickr, Google Photos, and Dropbox
  passed the original file through on download [41]. The results are from 2019 and platforms
  change.
- **C2PA.** The standards register lists C2PA 2.4 as "cryptographically bound media provenance
  assertions" and plans to "preserve and validate incoming Content Credentials"
  (`docs/agents/osint-investigation-standards.md`). This research did not read the C2PA
  specification, so how a manifest binds to a file and what happens when a platform removes it
  are not confirmed.

Not read: the NDSA Levels of Digital Preservation and IIPC guidance beyond the WARC
specification.

**Inference:**

- The hash that matters is the one over the bytes Birdbrain received, taken before any tool
  touches them. A merged or remuxed file is a new file. In Birdbrain's model it is a Derived
  File with a Derivation that names the tool and version, and the received files are the
  Exhibit. yt-dlp's `-k` option exists to keep those files.
- Because a platform has usually re-encoded an upload and often removed its embedded metadata,
  a downloaded media file is evidence of what the platform served. It is not the uploader's
  original, and a report must not describe it as one.
- A Transaction Record body is the decoded body the browser handed over (ADR-0035). For media,
  which servers rarely compress again, the decoded body and the served body are probably the
  same bytes. That is not confirmed and a known-answer test has to show it.
- Berkeley item (g) matches what a Manifest Entry already records for a Capture. A media
  download made outside the browser needs the same fields: Operator, time, Egress, Persona, tool
  and version, source URL, and the request and response headers when the tool exposes them.

## Limits and risks

Sources say:

- **Size.** ArchiveBox reports roughly 1 GB for each 1,000 snapshots without media and up to
  50 GB with it, and names `YTDLP_MAX_SIZE=750m` as the setting to lower [33]. Browsertrix caps
  a network load at 200 MB [24]. Birdbrain's MHTML cap is 200 MB (`MAX_MHTML_SIZE`).
- **Deduplication.** WARC's `revisit` record avoids storing an identical payload twice [1].
  ADR-0035 accepted overlapping records between Captures so that each Capture stays complete
  without another.
- **Byte ranges.** A partial response is not the file. Browsertrix re-requests it whole or
  skips it [24].
- **Replay.** Replaying an archived adaptive stream needs software that rewrites the manifest
  and matches requests whose URLs differ on replay. The ReplayWeb.page change log lists repeated
  fixes for DASH, HLS, and single platforms [25].
- **Terms of service.** This research did not read any platform's terms from the platform's own
  page. A university page quotes YouTube's terms as forbidding download except as the service
  authorizes; treat that as not confirmed.

**Inference:**

- **Expiring and signed URLs.** Media URLs often carry a signature and an expiry time in the
  query string. A second fetch (rows 2 and 3 of the recommendation) can fail minutes after the
  page loaded, and the stored URL holds a token. ADR-0036 already accepts tokens in URLs inside
  a Transaction Record.
- **Authenticated media.** yt-dlp runs outside the browser and needs the session's cookies to
  fetch what the Operator can see. ADR-0030 keeps Persona cookie values inside Chromium's own
  store, so handing them to an external program conflicts with it unless the ADR is amended.
- **Egress.** An external downloader makes its own connections. While the Egress is not Direct,
  `CONTEXT.md` says nothing Birdbrain sends leaves directly, so the tool must be forced through
  the same proxy or refused.
- **Rate limits and blocking.** A burst of segment or image requests from one address looks like
  scraping. Row 1 adds no requests. Rows 2 and 3 do.
- **Data minimization.** Collecting every media file on every page conflicts with the Berkeley
  Protocol's paragraph 31. A per-Capture or per-Case choice fits ADR-0023's "per-Case opt-in"
  wording.
- **Old verifiers.** Any new signed field or Exhibit kind has to reach the standalone verifier
  in a release before a build writes it, as ADR-0023 and ADR-0035 both require. Media handling
  touches acquisition, storage, hashing, manifests, and export, so it is an Evidence-Affecting
  Change (`CONTEXT.md`).
- **DRM.** A launched Chrome can play protected media, and the network then carries encrypted
  segments. The record can state that the media was protected. It cannot hold a playable copy.

## Open questions for the maintainer

1. **What counts as media.** Should a Capture collect only the media the page loaded while the
   Operator watched, or should Birdbrain make extra requests to get what the page did not load,
   such as the other `srcset` sizes, a video the Operator did not play, or a higher quality than
   the player chose? The first adds no requests and matches what was observed. The second
   collects more and changes what the Capture claims.
2. **Default or opt-in.** Should media collection run on every Capture, or only when the
   Operator asks for it on a Capture or turns it on for a Case? Video can multiply a Case's
   size, and the Berkeley Protocol asks investigators to collect only what is relevant.
3. **Where a media file lives.** Should each collected media file be its own Exhibit with its
   own Exhibit Number, linked to the Capture it came from, or a file inside the Capture, or a
   Derived File extracted from the Transaction Record? ADR-0023 names an `image` kind and names
   no kind for video or audio.
4. **Size limits.** What is the largest single media file, and the largest total for one
   Capture, that Birdbrain should keep? Today the limits are 10 MB for one resource and 50 MB
   for one record.
5. **External tools.** Is shelling out to yt-dlp and `ffmpeg` acceptable? It means distributing
   or locating two executables whose license depends on the build, keeping yt-dlp current
   because sites change often, and running a program outside the browser session.
6. **Cookies for an external downloader.** If yt-dlp is allowed, may Birdbrain hand it a
   Persona's cookies so it can fetch media that needs a sign-in? ADR-0030 currently keeps
   cookie values inside Chromium's store.
7. **Adaptive streams without yt-dlp.** When a page plays an HLS or DASH stream and no external
   tool is allowed, is a record of manifests and segments that no ordinary player opens worth
   keeping, or should the Capture only state that the page played a stream?
8. **Screen recording.** Should Birdbrain offer a recording of the tab's picture and sound as a
   last resort for live and DRM-protected media, labelled as a recording and not as the media
   file?
9. **Replay.** Does the maintainer expect to play collected media back inside Birdbrain, in an
   exported Evidence Package, or only to hold the files for a third party to open? Replay of an
   archived stream is the hardest part and decides whether the WACZ spike (issue #799) has to
   come first.
10. **A probe first.** Should a spike measure, on fixture pages, which media bodies the current
    recording path already receives, including whether `Network.getResponseBody` returns a body
    for a `video` element, before any design is written?

## Not verified

- Whether Chrome's MHTML includes `video` and `audio` sources.
- Whether `Network.getResponseBody` returns bodies for requests made by media elements.
- Whether a decoded media body from CDP is byte-identical to the served body.
- HAR's representation of binary bodies, and the `chrome.downloads` interface.
- The HTML Standard's `srcset` and lazy-loading rules, the File API's `blob:` URLs, and
  MPEG-DASH (ISO/IEC 23009-1): stated from general knowledge, not re-read.
- The C2PA specification's binding and recovery rules.
- The NDSA Levels of Digital Preservation.
- Any platform's terms of service, and any law on downloading media. This research cannot verify
  either.
- Whether yt-dlp's file for one HLS format is the served segments joined unchanged.
- SingleFile's handling of video and audio, ArchiveWeb.page's behaviors, Browsertrix Crawler's
  deployment, and Conifer's current service.
- warcio.js's license: GitHub reports MIT, and the capture engine spec records that the npm
  metadata says Apache-2.0.

## References

1. [The WARC Format 1.1](https://iipc.github.io/warc-specifications/specifications/warc-format/warc-1.1/),
   IIPC; published as ISO 28500:2017.
2. [WACZ 1.1.1](https://specs.webrecorder.net/wacz/1.1.1/), Webrecorder.
3. [WACZ Signing and Verification 0.1.0](https://specs.webrecorder.net/wacz-auth/0.1.0/),
   Webrecorder, working draft.
4. [RFC 2557](https://www.rfc-editor.org/rfc/rfc2557), MIME Encapsulation of Aggregate
   Documents, March 1999.
5. [chrome.pageCapture](https://developer.chrome.com/docs/extensions/reference/api/pageCapture),
   Chrome for Developers.
6. [CDP Page domain](https://chromedevtools.github.io/devtools-protocol/tot/Page/); definition
   file `pdl/domains/Page.pdl` in
   [ChromeDevTools/devtools-protocol](https://github.com/ChromeDevTools/devtools-protocol) at
   r1756183.
7. [CDP Network domain](https://chromedevtools.github.io/devtools-protocol/tot/Network/);
   `pdl/domains/Network.pdl` at r1756183.
8. [CDP Fetch domain](https://chromedevtools.github.io/devtools-protocol/tot/Fetch/);
   `pdl/domains/Fetch.pdl` at r1756183.
9. [CDP IO domain](https://chromedevtools.github.io/devtools-protocol/tot/IO/);
   `pdl/domains/IO.pdl` at r1756183.
10. [`inspector_network_agent.cc`](https://github.com/chromium/chromium/blob/main/third_party/blink/renderer/core/inspector/inspector_network_agent.cc),
    Chromium `main`, read 2026-11-30.
11. [chrome.debugger](https://developer.chrome.com/docs/extensions/reference/api/debugger),
    Chrome for Developers.
12. [chrome.webRequest](https://developer.chrome.com/docs/extensions/reference/api/webRequest),
    Chrome for Developers.
13. [Replace blocking web request listeners](https://developer.chrome.com/docs/extensions/develop/migrate/blocking-web-requests),
    Chrome for Developers.
14. [chrome.tabCapture](https://developer.chrome.com/docs/extensions/reference/api/tabCapture),
    Chrome for Developers.
15. [WebRequest](https://github.com/electron/electron/blob/main/docs/api/web-request.md),
    Electron documentation.
16. [session](https://www.electronjs.org/docs/latest/api/session), Electron documentation.
17. [Testing Widevine CDM](https://github.com/electron/electron/blob/main/docs/tutorial/testing-widevine-cdm.md),
    Electron documentation.
18. [Media Source Extensions](https://www.w3.org/TR/media-source-2/), W3C.
19. [Encrypted Media Extensions](https://www.w3.org/TR/encrypted-media-2/), W3C.
20. [RFC 8216](https://www.rfc-editor.org/rfc/rfc8216), HTTP Live Streaming, August 2017.
21. [RFC 9110](https://www.rfc-editor.org/rfc/rfc9110), HTTP Semantics, sections 14 and 15.3.7.
22. [Browser Behaviors](https://crawler.docs.browsertrix.com/user-guide/behaviors/), Browsertrix
    Crawler documentation.
23. [`webrecorder/browsertrix-behaviors`](https://github.com/webrecorder/browsertrix-behaviors),
    README and `src/autoplay.ts`.
24. [`src/util/recorder.ts`](https://github.com/webrecorder/browsertrix-crawler/blob/main/src/util/recorder.ts),
    `webrecorder/browsertrix-crawler` at commit `9654d25c76` (2026-11-26).
25. [CHANGES.md](https://github.com/webrecorder/replayweb.page/blob/main/CHANGES.md),
    `webrecorder/replayweb.page`.
26. [`webrecorder/archiveweb.page`](https://github.com/webrecorder/archiveweb.page), README.
27. [yt-dlp README](https://github.com/yt-dlp/yt-dlp/blob/master/README.md), read at release
    2026.11.23.
28. [`yt_dlp/extractor/common.py`](https://github.com/yt-dlp/yt-dlp/blob/master/yt_dlp/extractor/common.py),
    yt-dlp `master`, read 2026-11-30.
29. [ffmpeg documentation](https://ffmpeg.org/ffmpeg.html), sections 3.1 and 3.2.
30. [FFmpeg LICENSE.md](https://github.com/FFmpeg/FFmpeg/blob/master/LICENSE.md).
31. [gallery-dl README](https://github.com/mikf/gallery-dl/blob/master/README.rst).
32. [SingleFile README](https://github.com/gildas-lormeau/SingleFile/blob/master/README.MD).
33. [ArchiveBox documentation](https://docs.archivebox.io/latest/README.html).
34. [Auto Archiver documentation](https://auto-archiver.readthedocs.io/en/latest/), Bellingcat.
35. Hunchly Knowledge Base:
    [The MHTML File Format](https://support.hunch.ly/article/51-1-the-mhtml-file-format),
    [Content, Photo and Attachment Hashing](https://support.hunch.ly/article/52-2-content-photo-and-attachment-hashing),
    and [Working With Attachments](https://support.hunch.ly/article/25-7-working-with-attachments).
36. [Berkeley Protocol on Digital Open Source Investigations](https://www.ohchr.org/sites/default/files/2024-01/OHCHR_BerkeleyProtocol.pdf),
    OHCHR and the Human Rights Center, UC Berkeley, 2022.
37. [SWGDE 21-F-001, Best Practices for Acquiring Online Content](https://www.swgde.org/documents/published-complete-listing/21-f-001-best-practices-for-acquiring-online-content/).
    The standards register cites version 1.1.
38. [SWGDE Guidelines for Video Evidence Canvassing and Collection, version 1.0](https://www.swgde.org/wp-content/uploads/2023/11/2021-01-14-SWGDE-Guidelines-for-Video-Evidence-Canvassing-and-Collection_v1.0.pdf),
    2021-01-14, section 11.
39. [Recommended Formats Statement: Web Archives](https://www.loc.gov/preservation/resources/rfs/webarchives.html),
    Library of Congress.
40. [Recommended Formats Statement: Moving Image Works](https://www.loc.gov/preservation/resources/rfs/moving.html),
    Library of Congress.
41. [Social Media Sites Photo Metadata Test Results 2019](https://iptc.org/standards/photo-metadata/social-media-sites-photo-metadata-test-results-2019/),
    IPTC.
42. [FFmpeg demuxers](https://github.com/FFmpeg/FFmpeg/blob/master/doc/demuxers.texi), sections
    `dash` and `hls`.
