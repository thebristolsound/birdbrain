# Capture media: keep what a page loads, and collect a chosen video afterwards

**Date:** 2026-11-30

**Status:** Draft. The maintainer accepted the recommendations on its open questions on
2026-11-30 and has not yet reviewed the text. Nothing here is implemented.

**Frame of reference:** `origin/main` at `763a883ef`. This spec cites code by symbol, per
[`docs/README.md`](../README.md).

**Related:** issue #2309, which tracks this work and holds the maintainer's decisions. The
[media archiving research](2026-11-30-capture-media-archiving-research.md), which surveys the
formats, tools, and evidence guidance. The
[media probe](2026-11-30-capture-media-probe-spike.md), which measured the claims this design
rests on.

**Terms:** Capture, Transaction Record, Exhibit, Derived File, Derivation, Persona, Egress, and
Staging Pool are defined in [`CONTEXT.md`](../../CONTEXT.md). _Rich capture_ is the maintainer's
working name for the second step this spec designs. It is not in the glossary yet, and it needs
an entry there before any build uses the name on screen.

## Problem

A Capture holds MHTML, a screenshot, a Transaction Record, and a PDF. It holds no video, and the
features page says so (`website/content/docs/features.mdx`, Limits). The Berkeley Protocol lists
embedded media files among the items to collect with a page (research, reference 36).

Two separate gaps produce this:

- **A budget drops media that already arrived.** `fetchBody` in
  `src/main/services/transactionRecorder.ts` does not ask for a body over
  `TRANSACTION_RECORD_RESOURCE_BYTES`, which is 10 MB. The probe found that the browser hands
  back a finished video or audio body unchanged at 19 MB and at 35 MB.
- **A long video never arrives whole.** The probe played 15 seconds of a 226 MB video. The
  player cancelled and reopened its requests, and the browser returned no body for any of them.
  A site such as YouTube also feeds its player in segments through a script, so no single
  request holds the video.

## Decisions already made

The maintainer gave these in a chat session on 2026-11-30. Issue #2309 records them, in its
body, its
[first follow-up comment](https://github.com/thebristolsound/birdbrain/issues/2309#issuecomment-7291062693),
and its
[second follow-up comment](https://github.com/thebristolsound/birdbrain/issues/2309#issuecomment-7292451739).

- Video, images, audio, and similar files are in scope.
- A video on a page such as a YouTube watch page is collected in a second step that the Operator
  starts after the first Capture, by picking the video.
- Every Capture keeps the media that finished loading while the page was open, up to 200 MB of
  media for one Capture. The Operator does not have to ask.
- A media file the Operator picks becomes its own Exhibit, linked to the Capture. A file a tool
  assembled is a Derived File. Media the page loaded stays inside the Capture.
- External tools are allowed, yt-dlp and `ffmpeg` included.
- An external downloader receives no Persona cookies in the first version. It fetches public
  video only, through the Egress, and Birdbrain refuses video that needs a sign-in.
- A file the Operator picks commits to the chain as an Exhibit when it arrives. It does not wait
  in the Staging Pool, which amends
  [ADR-0024](../adr/0024-a-staging-pool-outside-the-chain.md).
- The first release of the downloader route collects only formats that arrive as one file with
  both picture and sound. Two-track formats come in a later release.
- The picker shows a file's size, asks the Operator to confirm above 200 MB, and refuses above
  2 GB.

## Goals

- A Capture's Transaction Record holds the images, posters, audio, and short video the page
  finished loading, within 200 MB.
- The Operator can pick a video on a stored Capture and collect it as an Exhibit whose hash
  covers the bytes Birdbrain received.
- The record of that Exhibit says how the file was retrieved, when, by which tool and version,
  and through which Egress, and never presents the retrieval as part of the Capture's
  observation.
- Nothing Birdbrain or a tool it runs sends leaves outside the Egress.

## Non-goals

- Video that needs a sign-in, through an external downloader.
- Media protected by digital rights management. Birdbrain says the media is protected and
  collects nothing.
- Live streams, playlists, and channels.
- A recording of the tab's picture and sound.
- Requests for media the page did not load during the Capture, such as other `srcset` sizes.
- Replay of an archived stream, and a WACZ export (issue #799).
- Bundling yt-dlp or `ffmpeg` in the installer.

## Design

### Part 1: every Capture keeps the media that finished loading

The recorder gets a second budget for media bodies.

- **What counts as media.** An exchange whose CDP resource type is `Media` or `Image`, or whose
  response `Content-Type` starts with `video/`, `audio/`, or `image/`. The second test catches
  segments a script fetched, which CDP reports as `Fetch` or `XHR`.
- **The media budget.** 200,000,000 bytes for one Capture, with no smaller limit for one file.
  Every other body keeps today's limits of 10 MB for one resource and 50 MB in total.
- **Both engines.** The budget applies to a `background` record
  (`createTransactionRecorder`) and to a `launched` record
  (`src/main/services/launchedBrowser/tabRecording.ts`).
- **No new request.** The recorder asks the browser for bodies it already holds. Part 1 changes
  nothing a page or a server can observe.
- **Byte ranges.** A `206` response is stored as the `206` it was, with its headers. The
  recorder keeps a body only when the browser reported the exchange finished. It never joins
  ranges and never labels a part as the whole file. The probe showed that a `Content-Range`
  header claims the rest of the file even when the browser cancelled after a few megabytes, so
  nothing may read that header as the amount received.
- **The inventory.** A media exchange the record lacks is counted the way any other exchange is
  today: cancelled, still in flight, or over the budget.

What Part 1 does not give: a video longer than the player buffers, a video the Operator did not
play, and a playable file for a segmented stream. The record holds the segments the player
asked for, as separate exchanges.

### Part 2: Rich capture

Rich capture is an action on a stored Capture. It opens a picker that lists the media Birdbrain
can find for that Capture, and the Operator chooses one item to collect.

#### What the picker lists

| Source of the row                                                                           | What it shows                                                    | What collecting it does                         |
| ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ----------------------------------------------- |
| The Capture's Transaction Record: a media exchange with a complete body                     | URL, type, size, "held in this Capture"                          | Extracts the body as a Derived File. No request |
| The Transaction Record: a media exchange without a body (cancelled, in flight, over budget) | URL, type, the reason the body is absent                         | The session route                               |
| yt-dlp's listing for the page URL                                                           | Title, duration, the formats on offer, whether each is protected | The downloader route                            |

The picker shows the expected size before the Operator confirms. A row for a protected format is
shown and cannot be collected.

#### The session route

For a plain media file whose URL the page requested.

- Birdbrain requests the URL with `fetch` on an Electron session (`Session.fetch`), with the
  Egress applied by `applyEgressToSession`. When the Capture records a Persona, the request uses
  that Persona's Electron session, so the cookies stay inside Chromium's store as
  [ADR-0030](../adr/0030-persona-is-a-provenance-axis-beside-operator.md) requires.
- Birdbrain writes the body to disk as it arrives and hashes it in the same pass. It holds no
  whole file in memory.
- The request carries no `Range` header. A response other than `200` with a complete body fails
  the collection, and Birdbrain keeps nothing.
- Media URLs often carry a signature that expires. An expired URL fails with the server's
  status, and the Operator takes a new Capture.

#### The downloader route

For a segmented stream, where no single request holds the video.

- Birdbrain runs yt-dlp as a separate program, with an argument list and no shell.
- Fixed arguments: `--ignore-config`, so a configuration file on the Operator's machine cannot
  add cookies or a different proxy. `--fixup never`, so the output is not remuxed. The probe
  showed that this flag makes the output of an HLS stream equal to the served segments joined in
  order. `--no-playlist`, `--no-cache-dir`, and `--max-filesize`.
- Listing uses `--dump-single-json`, which downloads no media.
- **Egress.** While the Egress is not Direct, Birdbrain passes `--proxy` with the Egress proxy.
  When the Egress setting cannot be read, Birdbrain refuses to start the tool, as `knownEgress`
  does for Birdbrain's own requests.
- **No cookies.** Birdbrain passes no cookie option. A video that needs a sign-in fails, and
  the picker says why.
- **Formats.** The first version offers formats that arrive as one file holding both picture
  and sound. A later slice adds a video track and an audio track collected as two files, with
  the merged file as a Derived File made by `ffmpeg` in stream-copy mode.

A limit to state on screen: for YouTube, the research found that Browsertrix selects "a .mp4 at
360p resolution due to YouTube limitations" (research, reference 22). The one-file formats of
the first version may be that small. This design did not test yt-dlp against any real site.

#### How the file is stored

- **The Exhibit.** The collected file is an Exhibit of kind `video`, `audio`, or `image`. Its
  origin is `media-session` or `media-downloader`. Its Content Hash covers the file as Birdbrain
  received it from the session or from the tool.
- **Commit on arrival.** A collected file commits as an Exhibit when the collection succeeds,
  with no stop in the Staging Pool. ADR-0024 pools every new file except a Capture, because a
  Capture's value is that it was taken at a stated moment. A Rich capture file is also a
  retrieval at a stated moment, and the Operator picked it by hand.
- **Size.** The picker asks the Operator to confirm a file over 200 MB and refuses one over
  2 GB. The downloader route passes the ceiling to yt-dlp as `--max-filesize`, and the session
  route stops reading at it. A collection that hits the ceiling keeps nothing.
- **Companion files.** Each collection writes one retrieval record beside the media file. For
  the session route Birdbrain writes it: the URL, the request headers, the response status and
  headers, and the times. For the downloader route it is yt-dlp's own metadata file, which the
  probe showed holds the URL, the request headers, the retrieval time, and the tool's version.
  The four credential headers of
  [ADR-0036](../adr/0036-credential-header-values-never-enter-a-transaction-record.md) are
  replaced in a record Birdbrain writes.
- **The Manifest Entry.** The `exhibit` entry gains a retrieval block: the Capture the pick came
  from and its Content Hash, the route, the tool's name, version, and the SHA-256 of its
  executable, the Egress kind and label, and the path, hash, and size of each companion file.
  `ManifestExhibitEntrySchema` is strict and has no field for any of this today.
- **Derived Files.** A body extracted from the Transaction Record, a merged file, and a remux
  for playback are each a Derived File with a `derivation` entry that names the tool and its
  version.

#### What the record claims

A Rich capture Exhibit records that Birdbrain, or a named tool, requested a URL at a stated time
and received these bytes. It is a second retrieval, made after the Capture and often by a
different client. It does not show that the page played those bytes during the Capture. A
platform has usually re-encoded an upload, so the file is what the platform served and is not
the uploader's original. The on-screen text, the report, and the Certification wording follow
the rule `CONTEXT.md` sets for Corroboration: never phrase the retrieval as a property of the
Capture.

For a downloader file there is a further limit. Birdbrain does not see the individual responses,
so the hash covers the file the tool wrote. The claim that this file is the served segments
joined unchanged rests on the tool and on the probe's one HLS measurement.

#### External tools

- Birdbrain does not ship yt-dlp or `ffmpeg`. It looks for each on the Operator's machine and
  shows the path and version it found in Settings. Without yt-dlp the downloader route is
  absent, and the picker says what to install.
- Before each run Birdbrain hashes the executable and records the hash with the version, so a
  later reader can tell which build produced a file.
- yt-dlp needs frequent updates because sites change. A stale copy fails with the tool's own
  message, which Birdbrain shows.

## Evidence-path impact

Both parts are Evidence-Affecting Changes.

- **Part 1** changes `src/main/services/transactionRecorder.ts`,
  `src/main/services/launchedBrowser/tabRecording.ts`, and possibly
  `src/packages/transaction-record/**`, all at blocking tier in the
  [evidence-affecting paths assessment](2026-07-31-evidence-affecting-paths-assessment.md). It
  needs a known-answer test for each engine: a served video of known bytes must appear in the
  record with a matching payload digest, and a cancelled range must appear with no body.
- **Part 1 writes no new Manifest field.** A Capture written before the change still verifies,
  and so does a new one on an old verifier, as long as the plan adds no inventory field.
- **Part 2** adds a field to the `exhibit` entry. The entry schema is strict, so a verifier
  released before the field rejects an entry that carries it.
  [ADR-0023](../adr/0023-exhibits-are-the-unit-of-evidence.md) sets the order: the verifier
  learns the field in a release before any build writes it. The field takes the reader-gate
  pattern the entry's `memberCode` and Persona fields use (`EXHIBIT_RULES`).
- **New kinds need no verifier change.** `kind` and `origin` are open strings in the entry
  schema, by design.
- **Exports.** A media Exhibit and its companion files ship in an Evidence Package like any
  other Exhibit. A package's size grows by the size of each collected video.
- **Missing input fails.** A tool that exits without a file, a file of zero bytes, a companion
  file that is absent, or an executable that cannot be hashed fails the collection. None of
  them stores an Exhibit.

## What the plan must measure before building

The probe ran one window configuration against local fixtures. These are unmeasured, and each
can change the design:

- **Memory.** `Network.getResponseBody` returns a body as one base64 string. A 200 MB body is a
  string of about 267 MB in the main process, and background renders can run in parallel
  (`src/main/services/backgroundJobPool.ts`).
  If that fails, Part 1 takes a smaller limit for one file.
- **The launched browser.** The probe did not run it.
- **yt-dlp and the proxy.** A test must show that with the proxy unreachable yt-dlp makes no
  connection, including when it hands a download to `ffmpeg`.
- **yt-dlp on a segmented DASH stream.** The probe measured HLS only.
- **A real site.** TLS, HTTP/2, and signed URLs were not in the probe.

## Alternatives rejected

- **Read each media response as a stream during the Capture** (the CDP `Fetch` domain). The
  probe showed it returns a whole plain file from the page's own request. It also downloaded
  417 MB for 15 seconds of viewing, pauses every media response of a page the Operator is
  watching, and gives nothing for a segmented stream. Part 1 adds no request. It stays a
  candidate if the memory measurement rules out `Network.getResponseBody` for large bodies.
- **One Exhibit for each image a page loaded.** It fills the chain with files the Operator did
  not choose, which is the case ADR-0023 defers to a later opt-in derivation.
- **Embedding the Webrecorder tools.** They are AGPL-3.0 and Birdbrain is MIT (research,
  ranked recommendation).
- **Handing Persona cookies to yt-dlp.** The maintainer ruled it out for the first version.
- **Storing yt-dlp's default output.** The probe showed the default remuxes an HLS stream, so
  the stored file would not be the served bytes.
- **Bundling the tools.** The executables' license depends on the build (research, references
  27 and 30), and a bundled yt-dlp ages with each Birdbrain release while sites change.

## Slice plan

1. **Media budget in the recorder.** Part 1 for both engines, with the known-answer tests and
   the memory measurement. Updates the Limits text on the features page.
2. **Decision records.** Amend ADR-0023 with the `video` and `audio` kinds, the two origins, and
   the retrieval block. Amend ADR-0024 so that a Rich capture file commits on arrival. Add the
   Rich capture term to `CONTEXT.md`.
3. **Verifier first.** The standalone verifier learns the retrieval block, in a release before
   slice 4.
4. **Rich capture, session route.** The picker, built from the Transaction Record alone, and
   collection of a plain file. No external tool.
5. **Tool detection and the downloader route.** Settings rows, the yt-dlp listing, one-file
   formats, and the Egress test.
6. **Extraction and playback.** A body held in the record as a Derived File, and playing a
   collected file inside Birdbrain.
7. **Two-track formats.** A video track and an audio track as companion files, merged by
   `ffmpeg` into a Derived File.

Slices 1 and 4 to 7 each ship with screenshots where they change the screen.

## Open questions

1. **The name.** "Rich capture" is a working name. `CONTEXT.md` reserves Capture for an
   observation of a page, and this step observes nothing, so the glossary entry may need a
   different word.

## Decisions the agent took

Each is a recommendation the maintainer asked the agent to take, or a choice with a precedent
in the repository. Any of them can be overturned in review.

- The session route uses `Session.fetch` and not a second render of the page, because it needs
  no page behavior to start the request and it streams to disk.
- The media budget has no per-file limit below 200 MB, subject to the memory measurement.
- Retrieval details live in a companion file and a retrieval block on the `exhibit` entry, not
  in a new entry type, because the `exhibit` entry already anchors the file.
- The tools are found on the Operator's machine and are not bundled.
