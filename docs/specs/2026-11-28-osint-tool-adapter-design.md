# OSINT tool adapter

**Status:** Draft for maintainer review. Nothing is built and nothing is queued.

**Revised:** 2026-11-28, three times in one design session. This revision restores the adapter
interface the first request asked for, designs it as modules, and records what a tool reported
in the Manifest. "Decisions taken" lists what changed. Repository facts were read at
`6fb240894`.

Investigators run open source intelligence (OSINT) tools outside Birdbrain. Each tool writes a
report file in its own format. This design gives Birdbrain one module that reads those files
through one adapter per format. An Operator can list what a tool reported, capture the
addresses worth keeping, and have the list recorded in the Manifest once the file is an
Exhibit.

Birdbrain stays TypeScript. An OSINT tool can be written in any language, because Birdbrain
reads a file the tool wrote and never starts the tool.

## What an Operator can do today

- **Upload the report.** Any file can go to the Staging Pool (`uploadToStaging()` in
  `src/main/services/staging.ts`). The pool hashes it on arrival and labels it "not anchored."
- **Paste addresses.** **Capture -> Paste URLs to capture** queues one Background Job per
  line. Maigret and Sherlock each write a text report of one profile address per line and a
  final total line, so that report pastes as it is and the total line is the one rejection.

Today's path lacks four things:

- The site and the identifier are not shown beside each address.
- Nothing marks an address the Case already holds, and the queue captures it again.
- A tool whose report holds no addresses, such as `holehe`, has no path at all.
- Nothing records what the tool reported. A Capture queued from a pasted list has no tie to
  the report it came from.

## How Maltego does it, and what Birdbrain already decided

The repository holds two research notes on Maltego:
[graph and node research](2026-08-12-maltego-graph-node-research.md) and
[features and workflows](2026-08-18-maltego-features-and-workflows-research.md). Three of their
findings shape this design:

- **A Transform is a module with a declared contract.** It names its input type and its
  output types, and Maltego uses that declaration to offer the Transform where it applies.
- **A Local Transform is a command on the analyst's machine.** It can be written in any
  language and writes its result to standard output.
- **Maltego documents no record of what produced a result.** The notes found no stored record
  that ties a returned item to the provider, the parameters, the time, and the tool version.

Birdbrain decided its answer to the third finding in August.
[ADR-0023](../adr/0023-exhibits-are-the-unit-of-evidence.md) says an enrichment transform's
output is a Derived File whose Derivation is named `transform:<name>`. The `derivation` Manifest
Entry (`ManifestDerivationEntrySchema` in `src/shared/schemas.ts`) already carries the parent
Exhibit and its Content Hash, a tool version, parameters, and the output's hash. The same
record ruled out Entity and Link tables. No transform writes a `derivation` entry today, and
the only Derivation the code writes is `thumbnail`. This design is the first transform.

| Maltego | Birdbrain |
| --- | --- |
| Transform | A Derivation named `transform:<name>`. Decided, and first used here |
| Record of what produced a result | The `derivation` Manifest Entry. Exists |
| Transform metadata | What each adapter declares. New |
| Entities and links | None, by ruling. Selector, Extracted Datum, and Subject carry typed values |
| Local Transform | Running a tool from the app. Not in this design |
| Data Hub items and seed servers | A plugin surface. Not in this design |

## Design

### The modules

Two modules are new, and the first holds the adapters. Everything they hand on to exists.

- **The tool report module** is a package at `src/packages/tool-report/`, following
  [Packages](../../src/packages/README.md). It has one entry point. A caller passes a file's
  bytes and gets back records or a refusal, and no caller names a tool.
- **Adapters** sit inside that package, one per report format. An adapter declares its tool
  and the kind of identifier the tool takes, and turns bytes into records. Three adapters
  differ across this seam on the first day, which is what makes the seam real.
- **The recorder** is a new service in the main process. It writes a tool report's records as
  a Derived File and appends the `derivation` entry.

The modules call the Staging Pool, the Manifest writer (`withManifestEntry()` in
`src/main/services/manifest.ts`), the Derived File store
(`src/main/services/db/derivedFileRepo.ts`), and the background Capture queue.

### The interface

This is a sketch of the package's entry point. Nothing is built.

```ts
export interface AdapterDescription {
  id: string // 'maigret-ndjson'
  version: number
  tool: string // 'Maigret'
  identifierKind: 'handle' | 'email'
}

export interface ToolReportRecord {
  site: string
  address: string | null
  identifier: string | null
  line: number
}

export type ToolReport =
  | { ok: true; adapter: AdapterDescription; records: ToolReportRecord[] }
  | { ok: false; refusal: ToolReportRefusal }

export function readToolReport(bytes: Uint8Array): ToolReport
export function encodeRecords(report: ToolReport): Uint8Array
export function decodeRecords(bytes: Uint8Array): ToolReport
export function listAdapters(): AdapterDescription[]
```

`readToolReport()` tries every adapter. Exactly one must read the whole file. If none can, or
more than one can, the result is a refusal. `encodeRecords()` and `decodeRecords()` keep the
stored form of a record list inside the package, so the recorder never learns it.

The package takes bytes and returns data. A rule in `.dependency-cruiser.cjs`, added with the
package, forbids its files from importing Node's network, file, and process modules. That
keeps an adapter a function, which is also what a later plugin surface would need.

### What a record is

A record is one line a tool wrote. It holds a site. Where the tool gave them, it also holds an
address and an identifier. `line` is the line of the source file the record came from.

- **The address can be absent.** `holehe` reports that an email is registered at a site and
  gives no profile address. A record without an address is listed and cannot be captured.
- **The identifier can be absent.** `holehe`'s file does not hold the email it was run for. The
  email appears only in the file name, and Birdbrain does not read an identifier out of a file
  name.

### Three adapters

| Adapter | Tool | Identifier | Recognizes | Keeps |
| --- | --- | --- | --- | --- |
| `maigret-ndjson` | Maigret, `--json ndjson` | handle | Every line is a JSON object with `sitename`, `username`, and `url_user` | Every line |
| `sherlock-csv` | Sherlock, `--csv` | handle | The header `username,name,url_main,url_user,exists,http_status,response_time_s` | Rows whose `exists` column says the account is claimed |
| `holehe-csv` | `holehe`, `--csv` | email | A header holding `name`, `domain`, `rateLimit`, `exists`, `emailrecovery`, `phoneNumber`, and `others` | Rows whose `exists` column is true |

Any other file is refused, including Maigret's `simple` JSON report and Maigret's CSV report,
whose header differs from Sherlock's in its last column. A line that lacks a field its adapter
needs refuses the whole file, so a changed format fails loudly and never yields a shorter
list. An empty file is refused with its own message, because no adapter can tell which tool
wrote it.

### A pooled file gets a preview

A pooled file gains one action, **Read as tool report**. Birdbrain re-hashes the file,
compares the result with the hash the pool recorded on arrival, and passes the bytes to the
module. The view lists the records, shows the adapter that read the file, and marks each
address the Case already holds, using `resolveCaptureForUrl()` in
`src/shared/urlCanonicalize.ts`.

The preview stores nothing. It follows
[ADR-0024](../adr/0024-a-staging-pool-outside-the-chain.md): pooled content is shown in the
pool's view alone and nothing is recorded for it. The view labels the list "not anchored."

The pool exports no function that reads a pooled file today, so this step adds one read-only
export to `staging.ts` that returns the bytes after the hash check.

### Committing the file anchors its records

The Operator commits the file through the existing commit, which writes its `exhibit` entry.
Birdbrain then reads the committed bytes through the module. If one adapter reads them, the
recorder does two things:

- It writes the records as a Derived File beside the Exhibit, in the form `encodeRecords()`
  gives. The same input bytes and adapter version always give the same output bytes.
- It appends a `derivation` entry named `transform:<adapter id>`. The entry carries the parent
  Exhibit's id and Content Hash, the output's hash and path, the time, and the Operator. Its
  parameters hold the adapter version and the record count.

After that, the list on the Exhibit is read from the Derived File and checked against the hash
in the entry. Birdbrain never recomputes it from the Exhibit.

Four limits apply:

- **A file no adapter reads gets no Derivation.** The commit stands either way.
- **One Derivation per Exhibit and adapter.** A second read writes nothing (`hasDerivation()`
  in `derivedFileRepo.ts`). An attachment Exhibit committed before this feature gets the same
  **Read as tool report** action.
- **The tool's own version is not recorded.** None of the three files states it. The entry's
  tool version is the Birdbrain build, because the reading runs in the app.
- **The Derived File holds records alone.** Profile fields a tool scraped, such as a full
  name, stay in the Exhibit.

An Evidence Package encloses a non-Capture Exhibit and its Derived Files
(`src/packages/evidence-package-contents/`). Committing a tool report therefore makes the whole
report, scraped profile fields included, part of what an export can ship.

### Capturing addresses

The Operator selects records and chooses **Capture**. The view calls
`useRecaptureMutations(caseId).enqueue`, the hook **Paste URLs to capture** uses. The hook
raises the VPN warning that
[ADR-0032](../adr/0032-route-app-egress-but-do-not-disguise-the-browser.md) requires before a
contact, then sends the addresses to `recapture:enqueue`. Each address becomes a Background Job
under the current Egress.

A Capture's entry does not name the report. Once the records are anchored, a reader can match
a Capture's address against the Derived File, and the chain shows the report came first.

### What this design leaves out

- **Running a tool.** Birdbrain starts no process. The adapter's declaration names the tool
  and its identifier kind, which is what a later run step would start from.
- **Adapters from outside the repository.** Adapters are files in the package. Nothing loads
  code at run time.
- **Selectors, search, Subjects, and Joints.** A record creates none of them and is not
  indexed in Case search.

## What a record shows

A record shows that a tool's report contains a line reporting an account at a site. It does
not show that the account exists, that it belongs to the person the Operator is investigating,
or that the tool wrote the file. Username and email checks return false matches, and anyone
can edit a report before uploading it.

An anchored record list shows more, and only this: the Case held a file with these bytes at
the time of its entry, and Birdbrain read these records from it with this adapter. The Capture
is still the evidence that a page existed at an address at a stated time.

### Terms a record is not

"Record" and "tool report" are plain descriptions and not glossary terms. Do not call a record
a lead, hit, match, result, or finding. Those words point a reader at terms `CONTEXT.md`
already defines:

- **Not a Persisted Match or a Finding.** A Finding is something Birdbrain found in a Capture's
  text. An Operator who holds the same handle as a Selector sees its Persisted Matches on the
  Signals screen. Capturing an address stores a Capture, and Birdbrain matches that Capture's
  text against the Case's enabled Selectors as it does for any Capture with text.
- **Not a Subject.** An account is a kind of Subject. Reading a report creates no Subject and
  proposes no Joint
  ([ADR-0039](../adr/0039-ai-analysis-is-an-opt-in-layer-over-a-model-free-base.md)).
- **Not a Tag.** Maigret labels each site with its own `tags`, which
  [its documentation](https://maigret.readthedocs.io/en/latest/command-line-options.html)
  describes as site categories and two-letter country codes and warns are not stable. The
  adapter drops them. They never become Tags.

## Guarantees and what enforces them

Nothing below is built. Each row names the code that must refuse and the test that tries to
get past it.

| Guarantee | What refuses | Counterexample the tests try |
| --- | --- | --- |
| Reading a report makes no network request and opens no file | The package takes bytes, and the dependency rule forbids it Node's network, file, and process modules | Add such an import to an adapter; `pnpm lint:boundaries` fails |
| An address reaches the network only through the background Capture queue | The view's one outbound action is the `enqueue` hook. It renders an address as text, and it does not reuse the Links tab's menu, which offers a Wayback lookup | Addresses `file:///etc/passwd`, `javascript:alert(1)`, and `http://127.0.0.1:19845/`; assert no Wayback channel is called |
| A refused address is never fetched | `validateUrl()` in `src/main/services/recapture.ts` admits `http` and `https` alone and asks `refusedAddressClass()` in `src/main/services/localAddressPolicy.ts`. `screenBackground` in `src/main/services/captureLifecycle.ts` applies the Case's exclusion policy as a job is queued, as it starts, and on the address the render ends on | The three addresses above, and one the Case's exclusion policy names |
| Text from a report is never run or rendered as markup | The view renders every field as text | A site name holding an HTML tag |
| A report is read whole or refused | One bad line refuses the file | A fixture with one line missing its address field |
| A pooled preview writes nothing | The preview path has no write | Read a pooled file; the Manifest head and every table are unchanged |
| A pooled file is read only if its bytes still match | The new read function in `staging.ts` re-hashes before it returns bytes | Change one byte of a pooled file |
| An anchored list is the one the chain names | The list on an Exhibit is decoded from the Derived File after its hash matches the entry's `outputHash` | Change one byte of the Derived File |
| A report is anchored once | `hasDerivation()` is checked before the entry is appended | Read the same Exhibit twice; one entry exists |

## Evidence impact

This design is evidence-affecting. Its pull requests carry the `evidence-affecting` label and
need the maintainer's approving review.

- **What it adds to the chain.** `derivation` entries named `transform:<adapter id>`. The entry
  type and its shape are unchanged, and the name is an open string at Manifest schema 3, so
  `MANIFEST_SCHEMA_VERSION` does not change.
- **Blocking-tier files it edits.** `staging.ts` gains one read-only export.
- **Files that join the blocking list.** The package and the recorder decide the bytes a
  `derivation` entry anchors, so the
  [evidence-affecting paths assessment](2026-07-31-evidence-affecting-paths-assessment.md) lists
  both in the pull request that adds them.
- **Advisory-tier files it edits.** `src/shared/ipc.ts`, `src/main/ipcHandlers.ts`, and the
  preload gain the channels the view calls.
- **Files it calls and does not edit.** `manifest.ts`, `recapture.ts`, `captureLifecycle.ts`,
  `localAddressPolicy.ts`, `urlCanonicalize.ts`, and `exhibitBackfill.ts`.
- **Earlier packages.** No entry shape changes, so a package an earlier version exported keeps
  verifying. An acceptance check below confirms it.

## The formats Birdbrain depends on

Each format belongs to its tool's maintainers and can change. Birdbrain read each one from the
tool's source. No report file has been examined.

- **Maigret, v0.6.7, released 2026-11-21.** `generate_json_report()` in `maigret/report.py`
  writes one JSON object per line for each site where the account was reported claimed, and
  adds `sitename` to each. `username`, `url_user`, and `url_main` come from the check result.
  No field carries Maigret's version.
- **Sherlock, `master` on 2026-11-28.** `sherlock_project/sherlock.py` writes the CSV header
  above and, by default, one row per claimed site. Sherlock has no JSON report: its `--json`
  flag loads site data. The text its `exists` column holds for a claimed account is not
  verified.
- **`holehe`, v1.61.** `export_csv()` in `holehe/core.py` takes its header from the first
  result's keys, so the header's columns can vary with which site answered first. It writes a
  row for every site it checked, whether or not the account is claimed. The email is in the
  file name alone.

## Acceptance checks

The thresholds are fixed here, before any code exists. The maintainer owns each measure and
grades the hand check. Tests live in the package's `tests/` folder and beside the recorder.
Automated tests use local fixtures alone, so a failing test cannot send a real identifier off
the machine.

- **Known-answer read.** One fixture per adapter. Every kept line becomes exactly one record
  with the same site, address, and identifier, and the module returns no other record.
- **Recognition.** Each fixture is read by exactly one adapter. Maigret's `simple` report and
  Maigret's CSV report are refused as unknown.
- **Refusals.** An empty file, an unknown format, a line missing a field, changed pooled bytes,
  a pooled row whose file is gone, and a changed Derived File. Each refuses with a distinct
  message and returns no records.
- **Hostile content.** The counterexamples in the guarantees table. None causes a network
  request, and each refused address reports why.
- **Held mark.** A fixture holding one address the Case already holds. Exactly that record is
  marked.
- **Known-answer Derivation.** Committing the Maigret fixture appends exactly one `derivation`
  entry. Its name, parent Content Hash, and output hash equal values pinned in the test. A
  second read appends none.
- **Verification.** An Evidence Package exported from that Case passes the existing verifier,
  and a package exported by the previous release still passes.
- **Hand check.** The maintainer runs each tool against an identifier they own, uploads the
  file, and compares the record count with the count of kept lines. They then queue 10 records
  and confirm 10 Background Jobs. The counts must match exactly.

## Build order, rollout, and removal

The work ships in ordinary beta releases, in three pull requests:

1. **The package, two adapters, and the preview.** Maigret and Sherlock, the pooled preview,
   and Capture. It writes nothing to the chain. Reverting the pull request undoes it.
2. **Anchoring.** The recorder, the `derivation` entry at commit, and the list read from the
   Derived File. Reverting removes the code. Entries already written stay in their Cases and
   keep verifying, because the verifier reads a Derivation by its name and needs no adapter.
3. **The `holehe` adapter.**

Remove the work on any of these conditions:

- **No Maigret and Sherlock fixtures by 2027-01-31.** Move this spec to `docs/archive/`. Any
  session that opens this spec after that date with the first gate still open does so.
- **An adapter with no fixture by that date** leaves the design. If fewer than two remain, the
  seam has no reason to exist, and the condition above applies.
- **No use within 60 days of the first release.** That release sets a review date 60 days
  later. If the maintainer has not used the view on a real Case by then, one pull request
  removes the package and the view, and a how-to page for the text report and the paste box
  takes their place. If nobody holds the review, treat the view as unused.

## Timeline

Build time is an estimate with no measurement behind it: three days each for the first two
pull requests and one day for the third.

Calendar time comes from the one recorded comparable. The Staging Pool took 16 days from its
decision record (#1145, merged 2026-08-30) to the merged feature (#1469, merged 2026-09-16
UTC). It was one evidence-affecting change, as the first two pull requests here each are. Plan
on that for each of them, and on less for the third, which nothing measures.

On 2026-11-28 the dispatch queue held four open issues (#2270, #2070, #2019, #932), and
`CONTEXT.md` still marks app-side acquisition and Batch as planned. This work waits behind
those unless the maintainer reorders it.

## Earlier decisions this design relies on

It reverses none.

- [ADR-0023](../adr/0023-exhibits-are-the-unit-of-evidence.md): a transform's output is a
  Derived File named `transform:<name>`, and there are no Entity or Link tables. This design is
  the first to use the first rule, and it keeps the second.
- [ADR-0024](../adr/0024-a-staging-pool-outside-the-chain.md): the report is a pooled file
  until the Operator commits it, and nothing is recorded for pooled content.
- [ADR-0032](../adr/0032-route-app-egress-but-do-not-disguise-the-browser.md): Birdbrain's only
  traffic is the Captures, which follow the Egress and pass the VPN warning. Birdbrain starts
  no external tool, so no process can bypass either.
- [ADR-0039](../adr/0039-ai-analysis-is-an-opt-in-layer-over-a-model-free-base.md): the base
  layer proposes Joints from Exhibit spans. This design proposes none.
- [ADR-0040](../adr/0040-a-link-capture-records-the-capture-it-came-from.md): not used. See the
  alternatives.

## Alternatives considered

- **Not now: a how-to page alone.** Document each tool's text report and the paste box. Cost:
  one docs page. It covers addresses from Maigret and Sherlock and nothing else. It wins if no
  investigator needs a record of what a tool reported.
- **Mark held addresses in the paste box.** Every pasted list gains the mark, with no adapter.
  It gives no interface, no path for a tool without addresses, and no record. It can ship
  beside this design, and it wins alone if the fixtures never arrive.
- **One adapter the Operator configures,** as Maltego's tabular import does with a saved column
  mapping. It reads any CSV without new code. Cost: a mapping screen, stored mappings, and no
  recognition, so a wrong mapping anchors wrong records. It wins once CSV tools outnumber the
  adapters the repository can maintain.
- **Preview alone, with nothing anchored,** the previous revision. It edits less of the
  evidence path and records nothing about what a tool reported. It wins only if tool reports
  should never be evidence.
- **Adapters outside parties install,** as Maltego's Data Hub items are. It needs a sandbox and
  a rule for whose code a Case trusts. It wins once outside contributors ask and the
  bytes-in, records-out contract has held for several adapters.
- **Run the tool from the app,** as a Maltego Local Transform does. Birdbrain would have to
  stop a tool's whole process tree and prevent direct connections while the Egress is Proxy or
  Tor. It needs its own design and a platform proof.
- **A signed link from each Capture to the report,** as link Captures carry under ADR-0040.
  Cost: new signed fields, a Manifest schema change, and a verifier change. It wins once
  someone needs that link stated in an Evidence Package instead of matched by address.

## Gates before implementation

1. **A real fixture per adapter.** The maintainer runs each tool against an identifier they
   own and replaces every value with a synthetic one. `holehe` can try password recovery at some
   sites unless it is run with `--no-password-recovery`. Scan each fixture for secrets and
   personal data before its first push.
2. **Limits.** Set the largest file and the most records the module reads from the fixtures'
   sizes. Until then the pool's 200 MB upload ceiling is the only limit.
3. **A decision record.** Decisions 5 to 7 and 12 below extend ADR-0023 with its first
   transform. They go into a decision record when the first pull request is queued.
4. **The maintainer calls the spec ready.** Only then is an issue filed for the first pull
   request.

## Decisions taken

The maintainer made decisions 1 to 8 in a T3 Code design session on 2026-11-28. Decisions 9 to
15 were taken by the agent under the repository's standing approvals, and each is open to
veto.

1. The maintainer alone decides, and the design is settled now with nothing queued.
2. The first job is username enumeration.
3. The external tool's output file lives in the Staging Pool. The first draft's local run
   record is dropped.
4. Running external tools from the app is cut from this spec.
5. The purpose is an interface that supports adapters for third-party tools, designed as
   modules. The maintainer turned down a recommendation to replace it with a change to the
   paste box.
6. A tool report's records are anchored in the Manifest as a `transform:<name>` Derivation
   once the file is an Exhibit.
7. Adapters live in this repository first, behind one entry point. A plugin surface is later
   work.
8. The rows get no glossary term. An earlier revision added *Lead* to `CONTEXT.md`, and the
   maintainer dropped it as confusing beside the Signals screen's Selectors and Tags.
9. The first three adapters are Maigret's `ndjson` report, Sherlock's CSV, and `holehe`'s CSV.
10. The Derivation is named `transform:<adapter id>`, and its tool version is the Birdbrain
    build.
11. The module is a package at `src/packages/tool-report/`.
12. The Derivation is written at commit whenever exactly one adapter reads the file.
13. Birdbrain never reads an identifier out of a file name.
14. An empty file is refused.
15. The three pull requests, the removal dates, and the acceptance thresholds above.
