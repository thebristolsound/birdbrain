# A Media Retrieval is an Exhibit that commits on arrival, and an external downloader may make it

**Status:** Accepted, with every ruling open to the maintainer's veto

**Date:** 2026-11-30

This record states rulings the maintainer made in a chat session on 2026-11-30 about the
[capture media design](../specs/2026-11-30-capture-media-design.md). The maintainer chose
some directly and accepted the agent's recommended answer on the rest.
[#2309](https://github.com/thebristolsound/birdbrain/issues/2309) records them: its body and
its [first](https://github.com/thebristolsound/birdbrain/issues/2309#issuecomment-7291062693)
and [second](https://github.com/thebristolsound/birdbrain/issues/2309#issuecomment-7292451739)
comments hold the answers the maintainer gave one at a time. Its
[third comment](https://github.com/thebristolsound/birdbrain/issues/2309#issuecomment-7295063893)
holds the answers from a review of the design against the glossary and the decision records.
For that review the maintainer asked the agent to take its recommended answer on every question
without stopping, and has not read those answers one by one. Rulings 2, 7 and 12 come from the
first two comments. The rest come from the third.

Nothing this record describes is built.

## Context

A Capture holds no video. The [media probe](../specs/2026-11-30-capture-media-probe-spike.md)
showed that the browser returns no body for a long video the Operator played in part, and a
site such as YouTube feeds its player in segments, so no single request holds the video.
Collecting such a video takes a second request after the Capture, and for a segmented stream it
takes a program that knows the site.

Three earlier decisions stand in the way of doing that without a ruling:

- [ADR-0023](0023-exhibits-are-the-unit-of-evidence.md) names no `video` or `audio` kind, and
  its `exhibit` Manifest Entry has no field for where a file was retrieved from or by what.
- [ADR-0024](0024-a-staging-pool-outside-the-chain.md) pools every new file except a Capture.
- [ADR-0061](0061-tool-reports-are-read-by-adapters-and-anchored-as-transforms.md) turned
  down running a tool from the app, because nothing enforces the Egress on a child process, and
  said it needs its own design. The published architecture page says Birdbrain does not
  discover or execute third-party plugins or scripts at runtime.

## Decision

1. **The step is a Media Retrieval.** `CONTEXT.md` keeps Capture for an observation of a page,
   and this step observes none. The maintainer's working name, "Rich capture", is not used.
2. **A retrieved file is an Exhibit of its own.** It is a new acquisition from the network.
   Birdbrain computes nothing from the Capture to get it, so it is not a Derived File. Its kind
   is `video`, `audio`, or `image`, read from the file's first bytes, and `attachment` when
   Birdbrain does not recognize them. Its origin is `media-session` when Birdbrain requested
   the file, and `media-downloader` when a tool did. A body taken out of a Capture's
   Transaction Record is a Derived File of that Capture.
3. **It commits on arrival.** This amends ADR-0024. That record sends a Capture straight to the
   chain because its value is the moment it was taken. A Media Retrieval is one file the
   Operator picked by hand, and its value also includes the moment it was retrieved.
4. **Its entry names the Capture by a confirmed id.** The `exhibit` entry gains a retrieval
   block: the source Capture's Confirmed Chain Id and Content Hash, the route, the tool's name,
   version and executable hash, the Egress kind and label, and the retrieval record's path,
   hash and size. The writer follows
   [ADR-0059](0059-a-signed-entry-names-an-exhibit-only-by-a-confirmed-id.md) and retrieves
   nothing where it has no confirmed id. The verifier learns the block in a release before any
   build writes it, as ADR-0023 requires.
5. **Birdbrain may start a downloader the Operator installed.** The first is yt-dlp. Birdbrain
   bundles no downloader. It runs one only from the absolute path shown in Settings, hashes the
   executable before each run, and records the version and hash. A changed hash is recorded
   and never refused, because a downloader needs frequent updates. A helper program the
   downloader starts, such as a JavaScript runtime, is treated the same way.
6. **A downloader follows the Egress or does not start.** Birdbrain passes it the proxy in a
   form that resolves site names at the proxy. It refuses to start the tool when the Egress
   setting cannot be read or the proxy accepts no connection. It loads no configuration file
   and no plugin, fetches no remote component, and does not update itself. In the first
   release it gets no `ffmpeg`. The signed entry states what Birdbrain asked the tool to use,
   as rule 5 of [ADR-0032](0032-route-app-egress-but-do-not-disguise-the-browser.md) says of
   Chromium, and never which address the site saw.
7. **A downloader receives no Persona cookies.** It retrieves public media only. Birdbrain's
   own request for a plain media file uses the Persona the Capture records, through that
   Persona's Electron session, for every Capture Method, so the cookies stay inside Chromium's
   store as [ADR-0030](0030-persona-is-a-provenance-axis-beside-operator.md) requires.
8. **Nothing contacts a site until the Operator asks.** Opening the picker reads the stored
   Capture only. The downloader's listing of a page's formats is a request to the site, so it
   runs on a click.
9. **A retrieval is never phrased as a property of the Capture.** The screen, the report and
   the Certification say that a named program requested an address at a stated time and
   received these bytes. The Timestamp Token on the Exhibit dates the retrieval.
10. **In a Shared Case the first release retrieves only for a Capture the installation
    authored.** This is the boundary ruling 7 of ADR-0061 sets for a reading of an Exhibit.
11. **A failed retrieval writes no Manifest Entry.** A tool that exits without a file, an
    empty file, a missing retrieval record, or an executable that cannot be hashed stores
    nothing. A Background Job that fails leaves no entry either.
12. **Size has two limits.** The picker asks the Operator to confirm above 200 MB and refuses
    above 2 GB.
13. **The Operator decides whether a site's terms allow it.** The docs and the picker say that
    a site's terms may forbid downloading. Birdbrain asks for no click-through.

## Considered options

- **A Derived File of the Capture, with a `derivation` entry.** It needs no new field, so no
  verifier release has to come first. ADR-0023 defines a Derived File as computed from an
  Exhibit, and a download is computed from nothing the Case holds. The entry would also say
  the Capture produced the file.
- **Pooling the file first.** ADR-0024 pools files the Operator has not judged. The Operator
  judged this one by picking it, and a wait would put the entry's time after the retrieval.
- **Confining the downloader's network access through the operating system.** That would
  enforce the Egress. Each of the three platforms does it differently, and nothing in the
  repository does it today. Birdbrain passes a launched browser the proxy and checks the
  effect (`src/main/services/launchedBrowser/egressChecks.ts`), and this decision follows that
  precedent as far as a tool with no event stream allows.
- **Handing the Persona's cookies to the downloader.** The cookie values would leave
  Chromium's store, which ADR-0030 forbids.
- **Bundling the downloader.** A bundled copy ages with each Birdbrain release while sites
  change, and the license of an `ffmpeg` executable depends on how it was built.
- **Refusing all media that needs a downloader.** It leaves out the case the maintainer named,
  a video on a YouTube page.

## Consequences

- The work is evidence-affecting. The retrieval writer and the code that starts a tool join
  the blocking list of the evidence-affecting paths assessment in the pull request that adds
  them.
- The Egress claim for a downloader is weaker than for a render. Birdbrain cannot see the
  tool's connections, so a tool defect that ignores the proxy would go unrecorded. The docs
  say so. The plan must show, with the proxy unreachable, that the tool makes no connection.
- yt-dlp reads `socks5` as "resolve names on this machine" and `socks5h` as "resolve at the
  proxy" (`make_socks_proxy_opts`, version 2026.10.26), and the Egress setting stores
  `socks5`. A writer that passes the stored address unchanged leaks every site name to the
  Operator's resolver.
- A downloader's hash covers the file the tool wrote. Birdbrain does not see the individual
  responses.
- The architecture page's statement about third-party code changes when the downloader
  ships: Birdbrain then runs a program the Operator installed, with arguments Birdbrain fixes.
- A retrieved Exhibit can be 2 GB. It ships in an Evidence Package and syncs to every member
  of a Shared Case, and the sync code reads a file whole into memory today
  (`src/main/services/sharing/receivedEvidence.ts`). The plan measures that before the
  feature ships.
- Nothing here was tested against YouTube. The plan tests it before the downloader ships,
  including which helper programs yt-dlp starts.
- `CONTEXT.md` gains Media Retrieval, marked planned.
