# OSINT tool adapter

**Status:** Draft for maintainer review. Nothing is built and nothing is queued.

**Revised:** 2026-11-28, after a pressure test against `CONTEXT.md` and the decision records,
and again the same day to drop a planned glossary term. "Decisions taken" lists what changed
from the first draft. Repository facts were read at `6fb240894`.

Investigators run open source intelligence (OSINT) tools outside Birdbrain. A username
enumeration tool takes a handle and reports the profile addresses it found on many sites. This
design lets an Operator read one such tool's output inside a Case, pick the addresses worth
keeping, and capture them through the existing path.

Birdbrain stays TypeScript. An OSINT tool can be written in any language, because Birdbrain
reads a file it wrote and never starts it.

## What an Operator can do today

Both halves of the workflow exist without this design:

- Upload Maigret's output file to the Staging Pool (`uploadToStaging()` in
  `src/main/services/staging.ts`). The pool hashes the file on arrival and labels it "not
  anchored".
- Copy the addresses out of the file and paste them into **Capture -> Paste URLs to capture**,
  which queues one Background Job per address.

The design adds the step between them. Birdbrain reads the pooled file, lists each address
with its site and handle, marks the addresses the Case already holds, and queues the ones the
Operator picks. That removes the copying out of a JSON file. It adds no new kind of record.

## Design

### Maigret runs outside Birdbrain

The Operator installs and runs Maigret, the first supported tool. Birdbrain starts no process
and sends nothing. It reads the file `maigret <handle> --json ndjson` writes.

Birdbrain cannot say how Maigret ran: which version, when, or which network address the
checked sites saw. The Egress setting describes Birdbrain's own traffic alone
([ADR-0032](../adr/0032-route-app-egress-but-do-not-disguise-the-browser.md)). An Operator who
needs Maigret's requests routed sets that in Maigret.

### The output file lands in the Staging Pool

The Operator uploads the file through the existing Staging Pool route. Birdbrain adds no store,
no table, and no new origin value.
[ADR-0024](../adr/0024-a-staging-pool-outside-the-chain.md) already settles how the file
behaves:

- It is hashed on arrival and stays outside the Manifest until the Operator commits it.
- It travels in a Case Archive as a staged entry and never in an Evidence Package.
- It does not sync in a Shared Case (`UNSYNCED_SUBDIRECTORIES` in
  `src/main/services/sharing/blobAcceptance.ts`).
- Discarding it writes nothing.

A Maigret file holds more than addresses. Each line carries the site's definition and whatever
profile fields Maigret scraped, which can include a full name or location. That data sits in
the pool with the file.
[ADR-0049](../adr/0049-the-live-store-is-encrypted-at-rest.md) lists the Staging Pool among the
files it encrypts, but `package.json` does not yet hold the dependency that record names, so a
pooled file is plaintext on disk today.

The Operator can commit the file as an Exhibit through the existing commit. It then gets an
Exhibit Number, a Manifest Entry, and a Trusted Time request like any committed file. The
fitting Source Class is "commercial or aggregator report."

### Birdbrain lists the addresses the file reports

A pooled file gains one action, **List reported addresses**. The adapter takes the file's bytes
and returns a list of rows or a reason it refused the file. A row is one reported address. It
has three fields, each copied from one line of the file: the site name (`sitename`), the handle
(`username`), and the profile address (`url_user`). The view shows which line each row came
from.

Before parsing, Birdbrain hashes the bytes and compares the result with the hash the pool
recorded on arrival. A mismatch, a missing file, or a missing row is a refusal with its own
message. An empty file that parses is a valid reading with zero rows, shown as "Maigret
reported no accounts." The two are never shown the same way.

Birdbrain computes the list each time the view opens and stores none of it. Reported addresses
appear only in the pool's view of that file. They never enter Case search, Extracted Data,
selector matches, or the investigation view, which follows the pool's own rule that unanchored
material never sits beside anchored material.

The view marks a reported address the Case already holds, using `resolveCaptureForUrl()` in
`src/shared/urlCanonicalize.ts`. Birdbrain remembers nothing else about a reported address.
The record of what the Operator did with one is the Capture it led to.

### The Operator picks addresses to capture

The Operator selects reported addresses and chooses **Capture**. The view sends the selected
addresses to the existing `recapture:enqueue` channel, the same call **Paste URLs to capture**
makes. Each address becomes a Background Job under the current Egress, and each stored Capture
writes the Manifest Entry a pasted address would write. The entry does not name the Maigret file.

## What a reported address shows

A reported address shows that a Maigret output file contains a line reporting an account for a
handle at an address. It does not show that the account exists, that it belongs to the person the
Operator is investigating, or that Maigret wrote the file. Username checks return false
matches, and anyone can edit a JSON file before uploading it.

The Capture is the evidence that a page existed at an address at a stated time. A reported
address is how the Operator found it. A reported address proposes no Joint and supports none
([ADR-0039](../adr/0039-ai-analysis-is-an-opt-in-layer-over-a-model-free-base.md)).

### Terms a reported address is not

"Reported address" is a plain description and not a glossary term, as "link" is for a row in
a Capture's Links tab. Do not call a row a lead, hit, match, result, or finding. Those words
point a reader at terms `CONTEXT.md` already defines:

- **Not a Persisted Match or a Finding.** A Finding is something Birdbrain found in a Capture's
  text. A reported address comes from a file outside the Manifest. An Operator who holds the
  same handle as a Selector sees its Persisted Matches on the Signals screen. Capturing a
  reported address stores a Capture, and Birdbrain matches that Capture's text against the
  Case's enabled Selectors as it does for any Capture with text. The pool's view shows none of
  those matches.
- **Not a Subject.** An account is a kind of Subject. Listing a file creates no Subject.
- **Not a Tag.** Maigret labels each site with its own `tags`, which
  [its documentation](https://maigret.readthedocs.io/en/latest/command-line-options.html)
  describes as site categories and two-letter country codes and warns are not stable. The
  adapter drops them. They never become Tags.

## Guarantees and what enforces them

Nothing below is built. Each row names the code that must refuse and the test that tries to
get past it.

| Guarantee | What refuses | Counterexample the tests try |
| --- | --- | --- |
| Listing a file's reported addresses makes no network request | The adapter is a function from bytes to rows and receives no network or file handle | Run the adapter with every network call replaced by one that throws |
| An address from a file reaches the network only through the background Capture queue | The view's one outbound action is `recapture:enqueue`. The view renders an address as text and never as a link | A file whose address is `file:///etc/passwd`, `javascript:alert(1)`, or `http://127.0.0.1:19845/` |
| A refused address is never fetched | `validateUrl()` in `src/main/services/recapture.ts` admits `http` and `https` alone and asks `refusedAddressClass()` in `src/main/services/localAddressPolicy.ts`. `screenBackground` in `src/main/services/captureLifecycle.ts` applies the Case's exclusion policy as a job is queued, as it starts, and on the address the render ends on | The three addresses above, and one the Case's exclusion policy names |
| Text from a file is never run or rendered as markup | The view renders site names and handles as text | A site name holding an HTML tag |
| Listing and picking write no Manifest Entry | The design adds no write to the chain | List a file and queue nothing; the Manifest head is unchanged |

The design changes no file on the blocking list of the
[evidence-affecting paths assessment](2026-07-31-evidence-affecting-paths-assessment.md).
`staging.ts`, `recapture.ts`, `captureLifecycle.ts`, and `localAddressPolicy.ts` are all on it,
so the adapter and its view call them and edit none of them. If the build finds it must edit
one, it stops and the pull request carries an Evidence impact section.

## The format Birdbrain depends on

The format belongs to Maigret's maintainers and they can change it. Birdbrain read it at
Maigret v0.6.7, released 2026-11-21, in `generate_json_report()` in `maigret/report.py`:

- The `ndjson` report writes one JSON object per line, one per site where the account was
  reported claimed. Sites with no account are left out.
- Each object carries `sitename`, `username`, `url_user`, and `url_main`, with the site's
  definition under `site` and the check result under `status`.
- No field carries Maigret's version.

The adapter recognizes that shape and refuses anything else, including Maigret's `simple`
report. A line that lacks one of the three fields a row needs refuses the whole file, so a
changed format fails loudly and never yields a shorter list. Birdbrain shows no Maigret version
because the file holds none.

## Acceptance checks

The thresholds are fixed here, before any code exists. The maintainer owns each measure and
grades the hand check.

- **Known-answer parse.** One fixture in the supported format. Every line becomes exactly one
  row with the same site, handle, and address, and the adapter returns no other row.
  Deterministic, one run.
- **Refusals.** Six files: empty, not JSON, the `simple` report, a line missing `url_user`,
  bytes that no longer match the pooled hash, and a pooled row whose file is gone. The empty
  file reads as zero rows. The other five each refuse with a distinct message and return no
  rows.
- **Hostile content.** The counterexamples in the table above. None causes a network request,
  and each refused address reports why.
- **Hand check.** The maintainer runs Maigret against a handle they own, uploads the file,
  and compares the row count with the file's line count. They then queue 10 reported addresses
  and confirm 10 Background Jobs. The counts must match exactly.

Automated tests use local fixtures alone, so a failing test cannot send a real handle off the
machine.

## Rollout and removal

The work ships in an ordinary beta release. It adds no schema migration, no Manifest Entry
type, and no stored data, so reverting the pull request undoes it completely. Files already in
the pool stay ordinary pooled files.

Remove it on either condition:

- **No fixture by 2027-01-31.** If the first gate below is still open on that date, move this
  spec to `docs/archive/`.
- **No use within 60 days of release.** The release that ships the view sets a review date 60
  days later. If the maintainer has not used the view on a real Case by then, one pull request
  removes the adapter and the view action, and a how-to page for upload-and-paste takes its
  place. If nobody holds the review, treat the view as unused.

## Timeline

Build time is an estimate with no measurement behind it: two to three days for the adapter,
the view, and their tests.

Calendar time comes from the nearest comparable work. The Staging Pool took 16 days from its
decision record (#1145, merged 2026-08-30) to the merged feature (#1469, merged 2026-09-15).
This work is smaller and edits no evidence path, so plan on two weeks from queue to merge.

On 2026-11-28 the dispatch queue held four open issues (#2270, #2070, #2019, #932), and
`CONTEXT.md` still marks app-side acquisition and Batch as planned. This work waits behind
those unless the maintainer reorders it.

## Earlier decisions this design relies on

It reverses none.

- [ADR-0024](../adr/0024-a-staging-pool-outside-the-chain.md): the Maigret file is a pooled
  file, with the pool's travel, commit, and discard rules.
- [ADR-0032](../adr/0032-route-app-egress-but-do-not-disguise-the-browser.md): Birdbrain's only
  traffic is the Captures, which follow the Egress. Birdbrain starts no external tool, so no
  process can bypass it.
- [ADR-0039](../adr/0039-ai-analysis-is-an-opt-in-layer-over-a-model-free-base.md): the base
  layer proposes Joints from Exhibit spans. A reported address is neither an Exhibit nor a span.
- [ADR-0042](../adr/0042-investigation-records-are-case-data-outside-the-manifest.md) and
  [ADR-0044](../adr/0044-case-search-indexes-are-rebuildable-caches-outside-the-manifest.md):
  Reported addresses are neither Case data nor a cache. Birdbrain recomputes them from the
  pooled file.
- [ADR-0040](../adr/0040-a-link-capture-records-the-capture-it-came-from.md): not used. See the
  second alternative.

## Alternatives considered

- **Not now: a how-to page alone.** Document upload-and-paste and build nothing. Cost: one
  docs page. It wins if no investigator asks for the view, and it is what remains if either
  removal condition fires.
- **A signed link from each Capture to the Maigret file,** as link Captures carry under
  ADR-0040. It lets the chain show that a Capture came from a Maigret file. Cost: new signed
  fields, a Manifest schema change, and a verifier change. It wins once someone needs that link
  in an
  Evidence Package.
- **A separate local store for OSINT tool runs,** the first draft's design. It duplicated the
  Staging Pool, and its files did not travel with the Case. It wins only if a tool's output
  must stay off a Case Archive.
- **Run Maigret from the app.** Birdbrain would have to stop Maigret's whole process tree and
  prevent direct connections and local DNS lookups while the Egress is Proxy or Tor. Proxy
  environment variables request routing and cannot enforce it. This needs its own design and
  a platform proof. It wins once investigators use the import and ask for one fewer step.
- **Sherlock first.** Sherlock writes text, CSV, and XLSX and has no JSON report. It wins if
  investigators turn out to use Sherlock more than Maigret.
- **Embed a Python runtime, or ship a generic command runner.** The first ties Birdbrain
  releases to another ecosystem's dependencies and platform builds. The second accepts
  free-form arguments, so Birdbrain cannot describe what leaves the Case.

## Gates before implementation

1. **A real fixture.** The maintainer runs Maigret v0.6.7 or later against a handle they own
   and replaces every value with a synthetic one. The format facts above come from reading
   Maigret's source, and no Maigret output file has been examined. Scan the fixture for
   secrets and personal data before its first push.
2. **Limits.** Set the largest file and the most rows the view reads from the fixture's size.
   Until then the pool's own upload ceiling is the only limit.
3. **The maintainer calls the spec ready.** Only then is one issue filed.

## Decisions taken

The maintainer made these in a T3 Code design session on 2026-11-28. The maintainer accepted
items 1 to 4 as each recommendation was put. For items 5, 6, 8, and 9 the maintainer asked for
every remaining recommendation to be applied without further questions, so each is open to
veto. The maintainer decided item 7 later in the same session.

1. The maintainer alone decides, and the design is settled now with nothing queued.
2. The first job is username enumeration.
3. The external tool's output file lives in the Staging Pool. The first draft's local run
   record is dropped.
4. Running external tools from the app is cut from this spec.
5. The import adds a list and a pick step, and changes nothing a Capture records.
6. The first tool is Maigret, read from its `ndjson` report alone.
7. The rows the view lists get no glossary term. An earlier revision added *Lead* to
   `CONTEXT.md` as a planned term. The maintainer found it confusing beside the Signals screen's
   Selectors and Tags and dropped it. "Terms a reported address is not" records the overlaps.
8. Birdbrain stores no reported address and no state about one.
9. The removal dates, the acceptance thresholds, and the two-week calendar estimate above.
