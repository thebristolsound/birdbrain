# Capture media: keep what a page loads, and collect a chosen video afterwards

**Date:** 2026-11-30

**Status:** Draft. On 2026-11-30 the maintainer accepted the recommendations on its open
questions, then asked the agent to review it against the glossary and the decision records and
to take the recommended answer on every question. The maintainer has not yet reviewed the text
or the answers from that review. Nothing here is implemented.

**Frame of reference:** `origin/main` at `763a883ef`. This spec cites code by symbol, per
[`docs/README.md`](../README.md).

**Related:** issue #2309, which tracks this work and holds the maintainer's decisions.
[ADR-0063](../adr/0063-a-media-retrieval-is-an-exhibit-and-may-use-an-external-downloader.md),
which records the rulings. The
[media archiving research](2026-11-30-capture-media-archiving-research.md), which surveys the
formats, tools, and evidence guidance. The
[media probe](2026-11-30-capture-media-probe-spike.md), which measured the claims this design
rests on.

**Terms:** Capture, Transaction Record, Exhibit, Derived File, Derivation, Persona, Egress,
Staging Pool, and Media Retrieval are defined in [`CONTEXT.md`](../../CONTEXT.md). Media
Retrieval is the second step this spec designs. Earlier drafts and the first two comments on
#2309 call it "Rich capture", a name the glossary now avoids.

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

### Answers from the review of 2026-11-30

The maintainer asked the agent to review this design against the glossary and the decision
records, and to take the recommended answer on every question without stopping. The
[third follow-up comment](https://github.com/thebristolsound/birdbrain/issues/2309#issuecomment-7295063893)
on #2309 records the answers, and ADR-0063 states them as rulings. The maintainer has not read
them one by one, so each stays open to a veto.

1. The second step is a Media Retrieval. The on-screen action reads "Collect media".
2. A retrieved file is an Exhibit, and a body taken out of the Transaction Record is a Derived
   File of the Capture.
3. Birdbrain starts yt-dlp itself, under the rules of ADR-0063.
4. The media budget applies to every `background` and `launched` Capture, one made in a Batch
   included, with no setting.
5. The downloader gets the Egress in a form that resolves site names at the proxy, and
   Birdbrain refuses to start it when the proxy accepts no connection. It runs with no plugins,
   no remote components, no update, and no `ffmpeg` in the first release.
6. Opening the picker contacts no site. The yt-dlp listing runs only when the Operator asks.
7. The session route uses the Persona the Capture records, for every Capture Method.
8. The new Exhibit names its source Capture by a Confirmed Chain Id and Content Hash. Without
   a confirmed id Birdbrain retrieves nothing.
9. The Exhibit's kind comes from the file's first bytes.
10. In a Shared Case the first release offers Media Retrieval only on a Capture the
    installation authored.
11. A failed retrieval writes no Manifest Entry.
12. The Timestamp Token on a retrieved Exhibit dates the retrieval.
13. The docs and the picker say that a site's terms may forbid downloading and that the
    Operator decides. Birdbrain asks for no click-through.
14. Birdbrain runs each tool only from the absolute path shown in Settings, hashes it before
    each run, and records a changed hash without refusing. A JavaScript runtime yt-dlp needs is
    treated the same way.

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
- Media Retrieval on a Capture another member of a Shared Case authored.

## Design

### Part 1: every Capture keeps the media that finished loading

The recorder gets a second budget for media bodies.

- **What counts as media.** An exchange whose CDP resource type is `Media` or `Image`, or whose
  response `Content-Type` starts with `video/`, `audio/`, or `image/`. The second test catches
  segments a script fetched, which CDP reports as `Fetch` or `XHR`.
- **The media budget.** 200,000,000 bytes for one Capture, with no smaller limit for one file.
  Every other body keeps today's limits of 10 MB for one resource and 50 MB in total.
- **Which Captures.** The budget applies to a `background` record
  (`createTransactionRecorder`) and to a `launched` record
  (`src/main/services/launchedBrowser/tabRecording.ts`), and to every Background Job, one in a
  Batch included. Birdbrain offers no setting for it. An `extension` Capture has no Transaction
  Record and gains nothing. A `duplicate` copies its source's record, media included.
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

### Part 2: Media Retrieval

Media Retrieval is an action on a stored Capture, labelled "Collect media". It opens a picker
that lists the media Birdbrain can find for that Capture, and the Operator chooses one item to
collect.

#### What the picker lists

| Source of the row                                                                           | What it shows                                                    | What collecting it does                         |
| ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ----------------------------------------------- |
| The Capture's Transaction Record: a media exchange with a complete body                     | URL, type, size, "held in this Capture"                          | Extracts the body as a Derived File. No request |
| The Transaction Record: a media exchange without a body (cancelled, in flight, over budget) | URL, type, the reason the body is absent                         | The session route                               |
| yt-dlp's listing for the page URL                                                           | Title, duration, the formats on offer, whether each is protected | The downloader route                            |

- **Opening the picker contacts no site.** The first two kinds of row come from the stored
  Transaction Record. The yt-dlp listing is a request to the site by a second program, so it
  runs only when the Operator presses a button in the picker.
- **A Capture with no Transaction Record** shows no rows of the first two kinds. An `extension`
  Capture is one.
- The picker shows the expected size before the Operator confirms. A row for a protected format
  is shown and cannot be collected.
- A row for the downloader route carries one line saying that a site's terms may forbid
  downloading and that the Operator decides.

#### The session route

For a plain media file whose URL the page requested.

- Birdbrain requests the URL with `fetch` on an Electron session (`Session.fetch`), with the
  Egress applied by `applyEgressToSession`.
- **Persona.** When the Capture records a Persona, the request uses that Persona's Electron
  session (`partitionForPersona`), so the cookies stay inside Chromium's store as
  [ADR-0030](../adr/0030-persona-is-a-provenance-axis-beside-operator.md) requires. This holds
  for every Capture Method. A `launched` Capture's browser keeps its cookies in a separate
  profile folder (`personaProfileDir`), which the session route does not read. A sign-in that
  exists only in that folder fails the request with the server's status. The `exhibit` entry
  carries the Persona fields it already has.
- Birdbrain writes the body to disk as it arrives and hashes it in the same pass. It holds no
  whole file in memory.
- The request carries no `Range` header. A response other than `200` with a complete body fails
  the collection, and Birdbrain keeps nothing.
- Media URLs often carry a signature that expires. An expired URL fails with the server's
  status, and the Operator takes a new Capture.

#### The downloader route

For a segmented stream, where no single request holds the video.

- Birdbrain runs yt-dlp as a separate program, with an argument list and no shell.
- **Fixed arguments.** `--ignore-config`, so a configuration file on the Operator's machine
  cannot add cookies or a different proxy. `--no-plugin-dirs`, so no plugin on the machine
  runs. `--no-remote-components`, so the tool fetches no code. `--fixup never`, so the output
  is not remuxed. The probe showed that this flag makes the output of an HLS stream equal to
  the served segments joined in order. `--no-playlist`, `--no-cache-dir`, and `--max-filesize`.
  Birdbrain never passes an update option or `--exec`.
- Listing uses `--dump-single-json`, which downloads no media.
- **Egress.** While the Egress is not Direct, Birdbrain passes `--proxy` with the Egress
  proxy. It rewrites a `socks5:` address to `socks5h:`, because yt-dlp resolves site names on
  the Operator's machine for `socks5` (`make_socks_proxy_opts`, version 2026.10.26), and
  `parseProxyUrl` stores `socks5:` or `http:` only. When the Egress setting cannot be read,
  Birdbrain refuses to start the tool, as `knownEgress` does for Birdbrain's own requests.
  Before each run it checks that the proxy accepts a connection, the check a launched browser
  gets before launch (`src/main/services/launchedBrowser/egressChecks.ts`).
- **No `ffmpeg` in the first release.** yt-dlp can hand a download to `ffmpeg`, which warns
  that it supports no SOCKS proxy and takes the proxy from an environment variable. The first
  release needs no `ffmpeg`, because one-file formats need no merge, so yt-dlp runs without
  one. The plan measures how to withhold it.
- **No cookies.** Birdbrain passes no cookie option. A video that needs a sign-in fails, and
  the picker says why.
- **Formats.** The first version offers formats that arrive as one file holding both picture
  and sound. A later slice adds a video track and an audio track collected as two files, with
  the merged file as a Derived File made by `ffmpeg` in stream-copy mode.

A limit to state on screen: for YouTube, the research found that Browsertrix selects "a .mp4 at
360p resolution due to YouTube limitations" (research, reference 22). The one-file formats of
the first version may be that small. This design did not test yt-dlp against any real site.
YouTube is the example the maintainer named, so the plan tests it before the downloader slice
ships.

#### How the file is stored

- **The Exhibit.** The collected file is an Exhibit. Its kind is `video`, `audio`, or `image`,
  read from the file's first bytes the way `detectExhibitKind` reads a pooled upload, and
  `attachment` when Birdbrain does not recognize them. The URL's extension and the server's
  `Content-Type` never set the kind. Its origin is `media-session` or `media-downloader`. Its
  Content Hash covers the file as Birdbrain received it from the session or from the tool.
- **Not a Derived File.** A Derived File is computed from an Exhibit. A retrieved file is
  computed from nothing the Case holds, so it gets an `exhibit` entry and its own Exhibit
  Number.
- **Commit on arrival.** A collected file commits as an Exhibit when the collection succeeds,
  with no stop in the Staging Pool. ADR-0024 pools every new file except a Capture, because a
  Capture's value is that it was taken at a stated moment. A Media Retrieval is also a
  retrieval at a stated moment, and the Operator picked it by hand.
- **Trusted Time.** Committing requests an RFC 3161 stamp as for any Exhibit. The Timestamp
  Token dates the retrieval, and no screen shows it as the time of the Capture.
- **Size.** The picker asks the Operator to confirm a file over 200 MB and refuses one over
  2 GB. The downloader route passes the ceiling to yt-dlp as `--max-filesize`, and the session
  route stops reading at it. A collection that hits the ceiling keeps nothing.
- **The retrieval record.** Each collection writes one file beside the media file. For the
  session route Birdbrain writes it: the URL, the request headers, the response status and
  headers, and the times. For the downloader route it is yt-dlp's own metadata file, which the
  probe showed holds the URL, the request headers, the retrieval time, and the tool's version.
  The probe's copy holds no path on the machine that ran it. The four credential headers of
  [ADR-0036](../adr/0036-credential-header-values-never-enter-a-transaction-record.md) are
  replaced in a record Birdbrain writes. Earlier drafts called this a companion file. The
  glossary keeps Companion for the browser extension.
- **The Manifest Entry.** The `exhibit` entry gains a retrieval block: the source Capture's
  Confirmed Chain Id and Content Hash, the route, the tool's name, version, and the SHA-256 of
  its executable, the Egress kind and label, and the path, hash, and size of the retrieval
  record. `ManifestExhibitEntrySchema` is strict and has no field for any of this today. The
  writer follows
  [ADR-0059](../adr/0059-a-signed-entry-names-an-exhibit-only-by-a-confirmed-id.md): where it
  has no confirmed id for the source Capture, Birdbrain retrieves nothing.
- **Derived Files.** A body extracted from the Transaction Record, a merged file, and a remux
  for playback are each a Derived File with a `derivation` entry that names the tool and its
  version.
- **A failure stores nothing.** A failed collection writes no Manifest Entry, as a failed
  Background Job writes none. The app's log holds the tool's message.
- **Shared Cases.** The first release offers Media Retrieval, and extraction from the record,
  only on a Capture this installation authored. Ruling 7 of
  [ADR-0061](../adr/0061-tool-reports-are-read-by-adapters-and-anchored-as-transforms.md)
  sets that boundary for a reading of an Exhibit.

#### What the record claims

A Media Retrieval records that Birdbrain, or a named tool, requested a URL at a stated time and
received these bytes. It is a second retrieval, made after the Capture and often by a different
client. It does not show that the page played those bytes during the Capture. A platform has
usually re-encoded an upload, so the file is what the platform served and is not the uploader's
original. The on-screen text, the report, and the Certification follow the rule `CONTEXT.md`
sets for Corroboration: never phrase the retrieval as a property of the Capture.

For a downloader file the record claims less, in two ways:

- Birdbrain does not see the individual responses, so the hash covers the file the tool wrote.
  The claim that this file is the served segments joined unchanged rests on the tool and on the
  probe's one HLS measurement.
- The entry's Egress fields state what Birdbrain asked the tool to use, as rule 5 of
  [ADR-0032](../adr/0032-route-app-egress-but-do-not-disguise-the-browser.md) says of
  Chromium. Birdbrain checks every recorded response of a launched browser against the proxy's
  address. It has no such view of a downloader's connections.

#### External tools

- Birdbrain does not ship yt-dlp or `ffmpeg`. It looks for each on the Operator's machine and
  shows the absolute path and version it found in Settings. It runs a tool only from that
  path. Without yt-dlp the downloader route is absent, and the picker says what to install.
- Before each run Birdbrain hashes the executable and records the hash with the version, so a
  later reader can tell which build produced a file. A hash that changed since the last run is
  recorded and does not stop the run.
- yt-dlp enables a JavaScript runtime, `deno`, by default, and may need one for YouTube. A
  runtime yt-dlp starts is treated as yt-dlp is: found on the machine, shown in Settings,
  hashed, and recorded.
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
  schema, by design. `detectExhibitKind` in `src/main/services/staging.ts` learns the video and
  audio signatures.
- **Exports.** A media Exhibit and its retrieval record ship in an Evidence Package like any
  other Exhibit. A package's size grows by the size of each collected video.
- **Missing input fails.** A tool that exits without a file, a file of zero bytes, a retrieval
  record that is absent, or an executable that cannot be hashed fails the collection. None of
  them stores an Exhibit.
- **A published claim changes.** The architecture page says Birdbrain does not discover or
  execute third-party plugins, scripts, hooks, or custom extractors at runtime
  (`website/content/docs/architecture.mdx`, Extensibility and customization). The pull request
  that ships the downloader route rewrites that paragraph.

## What the plan must measure before building

The probe ran one window configuration against local fixtures. These are unmeasured, and each
can change the design:

- **Memory.** `Network.getResponseBody` returns a body as one base64 string. A 200 MB body is a
  string of about 267 MB in the main process, and background renders can run in parallel
  (`src/main/services/backgroundJobPool.ts`).
  If that fails, Part 1 takes a smaller limit for one file.
- **Disk use of a Batch.** A Batch of media-heavy pages can store 200 MB for each Capture.
- **The launched browser.** The probe did not run it.
- **yt-dlp and the proxy.** A test must show that with the proxy unreachable yt-dlp makes no
  connection, and that with a `socks5h:` proxy it resolves no site name on the machine.
- **yt-dlp without `ffmpeg`.** How Birdbrain withholds `ffmpeg` from yt-dlp, and that a one-file
  format still downloads.
- **yt-dlp on YouTube.** Which formats arrive as one file, which helper programs yt-dlp starts,
  and whether any of them opens a connection.
- **yt-dlp on a segmented DASH stream.** The probe measured HLS only.
- **A real site for the session route.** TLS, HTTP/2, and signed URLs were not in the probe,
  nor was a media host that refuses a request without the page's `Referer`.
- **Shared Case sync of a large file.** The sync code reads a file whole into memory
  (`readFile` in `src/main/services/sharing/receivedEvidence.ts`). The plan measures a 200 MB
  Transaction Record and a 2 GB Exhibit through it.

## Alternatives rejected

- **Read each media response as a stream during the Capture** (the CDP `Fetch` domain). The
  probe showed it returns a whole plain file from the page's own request. It also downloaded
  417 MB for 15 seconds of viewing, pauses every media response of a page the Operator is
  watching, and gives nothing for a segmented stream. Part 1 adds no request. It stays a
  candidate if the memory measurement rules out `Network.getResponseBody` for large bodies.
- **One Exhibit for each image a page loaded.** It fills the chain with files the Operator did
  not choose, which is the case ADR-0023 defers to a later opt-in derivation.
- **A retrieved file as a Derived File of the Capture.** It needs no new Manifest field, so no
  verifier release has to come first. The `derivation` entry would say the Capture produced the
  file, and a download is computed from nothing the Case holds.
- **The retrieval record as a Derived File.** It has the same fault: Birdbrain writes the
  record during the acquisition and computes it from no Exhibit.
- **Confining the downloader's network access through the operating system.** It would enforce
  the Egress where this design only requests it. Each platform does it differently, and
  nothing in the repository does it today.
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
2. **Decision records.** Written with this revision: ADR-0063, the amendment lines on ADR-0023
   and ADR-0024, and the Media Retrieval term in `CONTEXT.md`. They merge with this spec.
3. **Verifier first.** The standalone verifier learns the retrieval block, in a release before
   slice 4.
4. **Media Retrieval, session route.** The picker, built from the Transaction Record alone, and
   collection of a plain file. No external tool.
5. **Tool detection and the downloader route.** Settings rows, the yt-dlp listing, one-file
   formats, the Egress and YouTube measurements, and the rewrite of the architecture page's
   paragraph.
6. **Extraction and playback.** A body held in the record as a Derived File, and playing a
   collected file inside Birdbrain.
7. **Two-track formats.** A video track and an audio track as two files, merged by `ffmpeg`
   into a Derived File.

Slices 1 and 4 to 7 each ship with screenshots where they change the screen.

## Open questions

None. The fourteen answers from the review stay open to the maintainer's veto.

## Decisions the agent took

Each is a recommendation the maintainer asked the agent to take, or a choice with a precedent
in the repository. Any of them can be overturned in review.

- The session route uses `Session.fetch` and not a second render of the page, because it needs
  no page behavior to start the request and it streams to disk.
- The media budget has no per-file limit below 200 MB, subject to the memory measurement.
- Retrieval details live in a retrieval record and a retrieval block on the `exhibit` entry,
  not in a new entry type, because the `exhibit` entry already anchors the file.
- The tools are found on the Operator's machine and are not bundled.
- The file beside the media file is named a retrieval record and not a companion file, because
  the glossary keeps Companion for the browser extension.
- The yt-dlp listing is not stored. The metadata file yt-dlp writes at download is the
  retrieval record.
- Deleting the source Capture leaves a retrieved Exhibit in place. Its entry already holds the
  Capture's id and Content Hash.
- The session route replays no recorded request header. Whether a media host needs the page's
  `Referer` is a measurement for the plan.
