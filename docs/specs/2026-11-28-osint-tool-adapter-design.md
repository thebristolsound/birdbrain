# OSINT tool adapter

**Status:** Accepted by the maintainer on 2026-11-28. On 2026-12-30 the readings it describes were
built, without the line about the Source Class.
[#2299](https://github.com/thebristolsound/birdbrain/issues/2299) tracks the work and records the
decisions.

**Revised:** 2026-11-29 to answer the reviews of #2300. Earlier revisions checked both report
formats against files the tools wrote and recorded the maintainer's acceptance. "Corrections
to the accepted 2026-11-28 revision" lists the corrections. The durable decisions are in
[ADR-0061](../adr/0061-tool-reports-are-read-by-adapters-and-anchored-as-transforms.md), which is
accepted. "Decisions taken" lists the rest. Repository facts were read at `6fb240894`.

**Approved revision:** 2026-11-29. The maintainer approved the author-only anchoring rule
after the second review. The
[approval record](https://github.com/thebristolsound/birdbrain/issues/2299#issuecomment-7261730702)
records that ruling and the corrections listed in that comment. Later review corrections
appear under "Corrections to the accepted 2026-11-28 revision" as agent changes, not
additional maintainer approvals.

On 2026-11-29 the maintainer also chose quiet handling of ordinary files and acceptance of
recognized zero-record reports. The
[product rulings](https://github.com/thebristolsound/birdbrain/issues/2299#issuecomment-7263596197)
record those two choices.
The maintainer later chose an inspection-failure notice for an attachment that cannot be
verified before its format is known. The
[notice ruling](https://github.com/thebristolsound/birdbrain/issues/2299#issuecomment-7264219866)
records that choice.
The later
[size-skip ruling](https://github.com/thebristolsound/birdbrain/issues/2299#issuecomment-7265114356)
records the choice to show a notice when an attachment exceeds the report-reading limit.

Investigators run open source intelligence (OSINT) tools outside Birdbrain. Each tool writes a
report file in its own format. This design gives Birdbrain one module that reads those files
through one adapter per format. An Operator can list what a tool reported, capture the
addresses worth keeping, and have the list recorded in the Manifest once the file is an
Exhibit.

Birdbrain stays TypeScript. An OSINT tool can be written in any language, because Birdbrain
reads a file the tool wrote and never starts the tool.

## What an Operator can do today

- **Upload the report.** The Staging Pool accepts files within its current 200 MiB upload
  ceiling (`uploadToStaging()` in `src/main/services/staging.ts`). The pool hashes a file on
  arrival and labels it "not anchored."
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

The published [architecture page](../../website/content/docs/architecture.mdx) says the same of
plugins: Birdbrain does not discover or run third-party code at run time, and its extension
points are source-level adapters. This design adds one of those.

## Design

### The modules

Two modules are new, and the first holds the adapters. Everything they hand on to exists.

- **The tool report module** is a package at `src/packages/tool-report/`, following
  [Packages](../../src/packages/README.md). It has one entry point. A caller passes a file's
  bytes and gets back records or a refusal, and no caller names a tool.
- **Adapters** sit inside that package, one per report format. An adapter declares its tool
  and the kind of identifier the tool takes, and turns bytes into records. Two adapters differ
  across this seam on the first day, which is what makes the seam real.
- **The recorder** is a new service in the main process. It writes a tool report's records as
  a Derived File and appends the `derivation` entry.

The modules call the Staging Pool, the Manifest writer (`withManifestEntry()` in
`src/main/services/manifest.ts`), the Derived File store
(`src/main/services/db/derivedFileRepo.ts`), and the background Capture queue.

### The interface

This is the sketch the package was built from. Its entry point as built is
[`src/packages/tool-report/index.ts`](../../src/packages/tool-report/index.ts). As built, a record
also holds `similar`, which "What a record is" describes.

```ts
export interface AdapterDescription {
  id: string // 'maigret-ndjson'
  version: number
  tool: string // 'Maigret'
  identifierKind: 'handle' | 'mail-address'
}

export interface ToolReportRecord {
  site: string
  address: string | null
  identifier: string | null
  line: number
}

export interface ToolReportRefusal {
  kind:
    | 'empty-file'
    | 'unknown-format'
    | 'ambiguous-format'
    | 'invalid-record'
    | 'size-limit'
    | 'record-limit'
  message: string
  line?: number
}

export interface ToolReportSuccess {
  ok: true
  adapter: AdapterDescription
  records: ToolReportRecord[]
}

export type ToolReport =
  | ToolReportSuccess
  | { ok: false; refusal: ToolReportRefusal }

export type DecodedRecords =
  | ToolReportSuccess
  | { ok: false; error: { kind: 'invalid-stored-records'; message: string } }

export interface Adapter {
  description: AdapterDescription
  // null: the file is not this adapter's format.
  // A refusal: the file is this adapter's format and a line is bad.
  read(bytes: Uint8Array): ToolReportRecord[] | ToolReportRefusal | null
}

export const MAX_REPORT_BYTES: number
export function readToolReport(
  bytes: Uint8Array,
  adapters?: readonly Adapter[]
): ToolReport
export function encodeRecords(report: ToolReportSuccess): Uint8Array
export function decodeRecords(bytes: Uint8Array): DecodedRecords
export function listAdapters(): AdapterDescription[]
```

An `invalid-record` refusal must carry `line`, the first physical source line of the offending
record. File-level refusals do not require a source line.

`readToolReport()` asks every adapter. An adapter answers in one of three ways: the file is
not its format, the file is its format and a line is bad, or the file reads whole. Exactly one
adapter must claim the file. If none does, or more than one does, the result is a refusal.
The optional second argument replaces the built-in adapters, which is how a test supplies two
adapters that claim one file. `encodeRecords()` and `decodeRecords()` keep the
stored form of a record list inside the package, so the recorder never learns it.
The encoder accepts successful readings only. The decoder validates the stored format and returns
`invalid-stored-records` for malformed saved data. That error is never an input-format refusal
and never follows automatic inspection's quiet-skip policy.
The identifier kinds use the names the
[investigation engine design](2026-10-02-case-investigation-engine-design.md) gives its
identifiers.

The package takes bytes and returns data. A rule in `.dependency-cruiser.cjs` allows its
production modules to import only production files inside the same package. It refuses
Node built-ins, Electron, third-party packages, and other application modules. Test modules
follow the existing package testing conventions.

A `no-restricted-globals` rule in `eslint.config.js` forbids production modules `fetch`,
`XMLHttpRequest`, `WebSocket`, `EventSource`, and `process`. Its `checkGlobalObject` option
covers direct access through `globalThis`. These checks catch imports and known global-call
forms. Code review must reject computed global access, dynamic code execution, and other
side effects. Adapters are reviewed repository code, and their bytes-in contract requires
parsing without network or file access.

The package parses CSV itself, with a strict parser that refuses anything outside the CSV
standard. Both tools end every CSV row with a carriage return and a line feed, which is the
row ending the standard names, and the parser accepts a bare line feed as well.
The package refuses a file over 32 MB or with more than 25,000 records. The gates section
says where those numbers come from. The package exports the size limit as
`MAX_REPORT_BYTES`, so a caller checks a file's size before it reads the file into memory.
Here 32 MB means exactly 33,554,432 bytes (`32 * 1024 * 1024`), following the file-size caps
in `src/shared/constants.ts`. The record limit counts kept output records, not every input
row. Exactly 33,554,432 bytes and exactly 25,000 kept records are allowed.
`package.json` holds no CSV parser today, and this design adds no dependency.

### What a record is

A record is one row a tool wrote. It holds a site. Where the tool gave them, it also holds an
address and an identifier. `line` is the first physical source line of that row, starting at
1. A CSV header counts as a line. A quoted field can span physical lines, and each embedded
line break advances the next row's line number. CRLF counts as one line break.
One final LF or CRLF terminates the last record; it does not create an extra empty record.
After format recognition, an empty physical line outside a quoted CSV field is an
`invalid-record` at that line, including an extra blank line at the end. Line breaks inside
a quoted CSV field remain part of that field. Omitting the final terminator does not change
a valid reading.

`similar` says whether the tool marked the row as a page of accounts with similar names, and not
as the account of the identifier. Maigret writes that mark, and `true` and `false` are its own
statements. The value is null where the tool states nothing, as for every Sherlock record. It is
never read as `false`. The **Tool report** tab writes "similar to" before the identifier of a
marked record and counts the marked records in its notice.

Both first adapters fill the site, the address and the identifier. The last two can still be
absent, because a real tool's report lacks them: `holehe` reports that an email is registered at a
site, gives no profile address, and puts the email in the file name alone. Birdbrain does not
read an identifier out of a file name. A record without an address is listed and cannot be
captured.

For these first adapters, a kept record's mapped site, address and identifier must be strings
with at least one non-whitespace character. A missing, null, wrong-type, empty or whitespace-only
value refuses the whole report as `invalid-record` at that line; accepted strings retain
their original text. Sherlock's non-kept rows still need seven fields and a known status,
but they need no mapped output values. Nullable output fields support later adapters whose
formats omit those values, not missing values in a Maigret or Claimed Sherlock record.

### The first adapters

| Adapter | Tool | Identifier | Claims a file when | Needs on every line | Keeps |
| --- | --- | --- | --- | --- | --- |
| `maigret-ndjson` | Maigret, `--json ndjson` | handle | The first line is a JSON object with a `sitename` field | `sitename`, `username`, `url_user`, `is_similar` as `true` or `false`, and nested `status.status` equal to `Claimed` | Every validated line |
| `sherlock-csv` | Sherlock, `--csv` | handle | The first row is the header `username,name,url_main,url_user,exists,http_status,response_time_s` | Seven fields, and a known status in `exists` | Rows whose `exists` column reads `Claimed` |

Maigret maps `sitename` to `site`, `url_user` to `address`, `username` to `identifier`, and
`is_similar` to `similar`.
Sherlock maps `name` to `site`, `url_user` to `address`, and `username` to `identifier`.
Neither adapter uses `url_main` as the reported address: it is the site's home page.
Maigret's nested `status.status` must be the exact string `Claimed` on every line. A missing,
malformed, non-Claimed, or unknown status refuses the whole file as `invalid-record` at that
line, including line 1 after recognition. It never silently filters an unexpected status.

A Maigret line with `is_similar` set to `true` stays in the list with its mark. A shorter list
would not be what the report says, and Maigret searches such sites by default, so refusing the
report would refuse ordinary ones. A line without `is_similar` refuses the whole file, as any
missing field does. Every release that writes this format states it on every line, so its absence
means a changed format or an edited file, and says nothing about the page.

Claiming a file and reading it are separate steps. Once the first line claims Maigret's
format, a bad record is refused as `invalid-record` at its physical source line. A first
line that cannot be parsed as JSON or lacks `sitename` does not claim the format and returns
`unknown-format`. A parseable first line with `sitename` but missing another required field
is recognized and refused as `invalid-record` at line 1.

Any other file is refused, including Maigret's `simple` JSON report and Maigret's CSV report,
whose header differs from Sherlock's in its last column. A line that lacks a field its adapter
needs refuses the whole file, so a changed format fails loudly and never yields a shorter
list. The same holds for a Sherlock row whose `exists` value is not one of the five statuses
Sherlock writes: it refuses the whole file, so a renamed status never yields an empty list.
An empty file is refused with its own message, because no adapter can tell which tool wrote
it.

A recognized report with zero kept records is a successful reading. Sherlock's header-only
CSV, or a valid CSV whose known statuses include no `Claimed` row, yields an empty record
list with its adapter metadata. Encoding, decoding, preview, and anchoring preserve that
success and report a count of zero. Capture is unavailable for an empty list. Maigret's
zero-byte output remains `empty-file`, because it carries no format marker.

A third adapter waits for a tool the maintainer names. `holehe` showed what the record must
allow, and it is not built: its repository was last pushed on 2024-09-10.

### A pooled file gets a preview

The Data screen's detail area gains one tab, **Tool report**. For a pooled file, Birdbrain
re-hashes the file, compares the result with the hash the pool recorded on arrival, and passes
the bytes to the module. The tab lists the records, shows the adapter that read the file, and
marks each address the Case already holds, using `resolveCaptureForUrl()` in
`src/shared/urlCanonicalize.ts`.

The preview stores nothing, and that is this design's choice.
[ADR-0024](../adr/0024-a-staging-pool-outside-the-chain.md) lets a Derivation run on a pooled
file and keeps Selector matches and Extracted Data off pooled content until commit. Nothing
here needs a stored list before commit, so the preview reads the file each time it opens.
The tab labels the list "not anchored."

The Operator can capture from a preview. The tab says that a Capture queued from a preview
carries no record of the report, and that committing the file keeps one.

The pool exports no function that reads a pooled file today, so this step adds one read-only
export to `staging.ts`. It compares the file's size with the package's limit and refuses a
larger file unread. It then reads the file once, hashes the bytes it read, and returns those
same bytes only if the hash equals the one recorded on arrival.

Every report-file reader uses one injectable bounded I/O operation for all file bytes.
It opens one handle, checks that handle's size, and reads from that handle through a buffer
bounded to `MAX_REPORT_BYTES + 1`. A known oversize file causes no byte read. A file that grows
or is replaced after the initial check cannot trigger an unbounded read: the extra byte
detects excess and returns `size-limit`. No parser receives excess bytes. A permitted file
is consumed once to EOF and the same buffer is hashed and parsed. The injected operation
covers handle reads and streams as well as convenience reads. Each report-reading function
must obtain all its file bytes through that injected operation. This is a function-call
requirement, not a module-wide import ban: unrelated upload and commit hashing in `staging.ts`
may keep their existing file reads. Source review checks the report-reading call paths for
bypasses. One invocation of the injected operation may make several bounded handle reads.

### Committing the file anchors its records

The Operator commits the file through the existing commit, which writes its `exhibit` entry.
For every reading, including **Read as tool report** and a corrected adapter's reading, the
recorder resolves the active `exhibit` entry from the verified Manifest chain. It takes the
confirmed parent id, Content Hash, and `sizeBytes` from that entry. Its Exhibit-specific reader
compares the opened handle's size with the signed size before any byte read. A mismatch refuses
as changed bytes. For a permitted size, it reads once and requires the returned buffer's length
and SHA-256 to match the signed size and Content Hash. The module parses those same bytes.
An absent or invalid chain entry, a missing file, or a size/hash mismatch refuses
the reading and writes no Derived File or `derivation` entry.

If one adapter reads the matching bytes, the recorder does two things without being asked:

- It writes the records as a Derived File beside the Exhibit, in the form `encodeRecords()`
  gives. The same input bytes and adapter version always give the same output bytes.
  Each Exhibit, adapter id, and adapter version gets a distinct output file name as well as
  a distinct storage path. The file name must be unique across every Exhibit and Derived
  File in the output's package directory. All attachment Exhibits and their Derived Files
  share `attachments/`. The name is `tool-report-<digest>.records.json`, where `digest` is
  the lowercase SHA-256 of the UTF-8 JSON array
  `[parentChainInstallationId, signedParentId, adapterId, adapterVersion]`, with no whitespace.
  The first value identifies the installation whose verified chain signed the parent entry.
  For an entry this installation signed, it is `getInstallationId()`. Resolve an inherited
  entry through its verified import provenance. An unresolved signer identity refuses the
  reading. Never use `Exhibit.authorInstallationId` for this value: that row column is null
  for local Exhibits. The second value is the confirmed signed parent id, and the last two
  identify the adapter.
  This makes allocation independent of which members' files have arrived. A local collision
  check remains a backstop and refuses an occupied path belonging to another output.
  `derivedFilePackagePath()` in `src/packages/evidence-package-layout/lib/paths.ts` flattens
  Derived Files to their file names. Once an entry anchors an output, a later version never
  overwrites it.
- It appends a `derivation` entry named `transform:<adapter id>.v<version>`, for example
  `transform:maigret-ndjson.v1`. The entry carries the parent Exhibit's id and Content Hash,
  the output's hash and path, the time, and the Operator. The adapter id and version fix the
  parsing behavior. This reading has no configurable inputs, so `derivationParameters`
  is `{}`. The record count comes from the saved list. This preserves the schema rule that
  an absent parameters field identifies older entries.

The `STAGING_COMMIT` handler in `src/main/ipcHandlers.ts` first awaits `commitStagedFiles()`.
Automatic report inspection considers successfully committed `attachment` Exhibits only.
It skips `document` and `image` kinds without a report read or report-chain check. For an
attachment, it first resolves the parent entry from the verified chain. An absent or invalid
entry is an inspection failure. Only that entry's signed `sizeBytes` decides the automatic
size skip, never a database mirror or current file size. If the signed size exceeds
`MAX_REPORT_BYTES`, it skips the file unread and shows
"File committed; too large for automatic report reading" in the successful commit result.
It preserves the Exhibit, writes no Derived File or Derivation, and records the size-skip
reason in the diagnostic log. This skip checks no current file bytes and never counts as a
checked format. Within the signed limit, the recorder
uses the verified-parent read above and asks the module to classify the bytes. A handle-size
mismatch or a bounded-read `size-limit` on this path is a changed-bytes inspection failure
and shows the inspection-failure notice. This includes a file that grows past the limit
during reading.

An `unknown-format` or `empty-file` result silently skips automatic anchoring. It shows no
tool-report warning. A recognized report that cannot be parsed or recorded returns its
reason alongside the successful commit outcome. This includes a damaged recognized report,
an ambiguous format, and a failed output write. A failure before recognition, including an
invalid chain, missing file, or hash mismatch, records its failure reason and shows
"File committed; automatic report reading could not be checked" in the commit result.
It leaves the Exhibit committed and writes no Derived File or Derivation. The result is
an inspection failure with unknown format, never a pass or an ordinary-file classification.
The diagnostic log retains the cause, and **Read as tool report** remains available for
retry. An explicit
preview or **Read as tool report** request always returns its refusal reason, including
unknown format, an empty file, and the size limit.

The recorder call sits outside `commitStagedFiles()` and its rollback catch. A recording
failure leaves the Exhibit and its file committed. The handler's test must exercise these
outcomes through the normal IPC entry point.

The result of the commit names the adapter and the record count. After that, the **Tool report**
tab on the Exhibit reads the list from the Derived File and checks it against the hash in the
entry. Birdbrain never recomputes an anchored list from the Exhibit.

The private helpers in `exhibitBackfill.ts` explain the existing thumbnail behavior.
`verifiedParent()` reads Capture screenshots, and `priorDerivations()` reads entries
leniently. Thumbnail recovery can record changed output as an unanchored row. The new
recorder owns Exhibit-specific checked reads and verified-chain recovery, with refusal on
changed output. These are proposed recorder requirements. The private thumbnail helpers
remain reference material for the implementation.

These limits apply:

- **A file no adapter reads gets no Derivation.** The commit stands either way.
- **A recognized empty result is anchored.** A successful read with no kept records still
  writes the encoded list and one Derivation, and the commit result reports zero.
- **A failed recording does not undo the commit.** The Operator is told why, and the Exhibit
  offers the action **Read as tool report**. An attachment Exhibit committed before this
  feature offers the same action.
- **One Derivation per Exhibit, adapter, and adapter version.** The recorder checks the
  verified chain as well as `hasDerivation()` in `derivedFileRepo.ts`. Prior-output identity
  includes the signed parent id, Derivation name, and resolved in-Case output path. The
  parent hash must match the active signed parent. Resolve imported output paths against
  the current file using recorded import metadata where available. An unconfirmed or
  ambiguous mapping refuses recovery and a new append. This prevents an inherited entry
  under the same parent id from being bound to a different file after a renamed import.
  A signed entry with a missing database row remains a prior reading. If its output bytes
  match its signed hash, the recorder restores the row against that entry without appending
  another. Missing or changed output refuses recovery and preserves the entry and bytes.
  Recovery binds the parent and Derivation to the same verified owning chain and its import
  lineage, not necessarily the same historical signing key. The owning chain is the local
  Case chain for a local or Case Archive-imported Exhibit, or the received member chain for
  a shared Exhibit. Resolve that ownership from verified entries and import mappings.
  `planDerivation()` in `receivedEvidence.ts` supplies the received-member precedent, not a
  universal comparison of entry signers. If X's parent was imported into Y's local Case,
  Y may sign and recover its own later reading; a carried X reading also remains recoverable.
  The naming tuple still uses X's original parent signer. That naming identity does not
  decide recording authority. A B-chain Derivation of A's received Exhibit fails ownership
  binding even with matching bytes. Missing or ambiguous ownership refuses recovery.
- **Export finishes asynchronous work before its final snapshot.** `generateReport()` in
  `src/main/services/export.ts` completes capture/Exhibit verification, screenshot burn-in,
  and unsigned missing-row recovery before its final local and Shared Case snapshots.
  Recovery may use preliminary chains to find readings, but those chains are not the bundled
  snapshots. After the final snapshot, row selection, tool-report binding and output checks,
  package construction, and the signed `export` append stay synchronous, as in today's export.
  The slot also serves
  capture ingest, deletion, duplication and Trusted Time stamps, so keeping it through the
  earlier preparation would pause those operations for the whole export. It must not do so.
  Sharing sync and staging do not take this slot; thumbnail backfill has its own queue.
- **Recovery precedes the synchronous export section.** Before the final snapshot,
  it must await unsigned recovery of included parents' readings from verified chains.
  Each recovery uses the recorder's normal slot for its checked file and row work, not for
  the earlier export preparation. It validates owning-chain bindings, paths and output hashes,
  and restores valid missing rows. Then a synchronous section collects final Derived File
  rows and takes the local/Shared Case snapshots, with no event-loop yield between them.
  Tool-report binding and hash checks use those final snapshots and the same synchronous
  byte source that supplies package contents. They must not reuse stale preliminary results.
  A complete reading that arrives during recovery is therefore included in the final state.
  The section continues without yielding through package construction and the existing signed
  export append. Its entry must have `prevHash` equal to the bundled Manifest head and the
  next index. No signed field or verifier rule changes. Other Derived Files retain their
  existing export path. The Case slot may cover this synchronous section, never the earlier
  Capture verification or burn-in. It is not the only protection: staging and sync can append
  without it, so a slot alone cannot replace the no-yield requirement.
  Recovery never re-parses a report, signs another reading, or requires a separate read action.
  It covers Evidence Packages and Working Copies; excluded parents do not enter its set.
  Invalid chains, missing/altered output, an ownership mismatch, or an ambiguous mapping
  restore no row for that reading and report the cause. No substituted bytes or successful
  recovery is reported. Export then follows its existing form-specific policy. In
  `decidePackageContents()` an Evidence Package refuses an unreadable anchored file with an
  existing row; Working Copy may omit it and report the failure. A missing row is not replaced
  with a fabricated row to force that refusal. An invalid chain adds no blanket refusal.
  As built, an Evidence Package also stops when a signed file with no row is missing or altered,
  because the package would lack a file that its own chain requires and would fail verification.
  A Working Copy is written without the file and counts it as missing.
  This preserves existing refusal and failure reporting, rather than promising every failed
  recovery produces a package. Any package written retains its captured chain for verification.
  A snapshot taken while sync has received an entry but not its file reports a missing
  output, so an Evidence Package stops until a sync brings the file. That is incomplete received
  evidence at the captured state, not permission
  to import a later chain into the export or to mark the reading valid.
- **Orphan cleanup preserves signed outputs without database rows.** The second pull request
  changes `findOrphans()` and `cleanOrphans()` in `src/main/services/db/dbAdmin.ts`.
  Discovery must protect resolved in-Case output paths named by verified Derivation entries,
  even when no Derived File row exists. Cleanup must recheck current chain and database
  references before unlinking, because its report comes back from the renderer and may be
  stale or edited. It uses the recorder's verified path resolution, including import mappings.
  An unreadable or invalid chain, or an unresolved output mapping, refuses file cleanup in
  that Case with the cause; an absent protection list is never permission to delete.
  Serialize this check and deletion with the recorder through `withManifestSlot()`, so cleanup
  cannot delete an output while recording holds the slot across its write and append.
  Existing Shared Case exclusions remain. A genuinely unreferenced file can still be removed.
- **A kill before append leaves a recoverable output.** Under the same slot, verify the
  chains and check all Exhibit and Derived File references before reusing an occupied path.
  If no signed entry or database row references the reading's reserved path, a file there
  is an orphan from an interrupted write. Recompute the expected bytes from the checked
  parent. Reuse an exact match, or replace an incomplete or different orphan before append.
  A path referenced by another output refuses and its bytes remain unchanged. An invalid
  chain refuses before any orphan is replaced. A signed prior output follows the recovery
  rule above and is never treated as an orphan.
- **Recorder requests share the Manifest slot.** The recorder acquires `withManifestSlot()`
  before its chain and database checks and holds it through recording. `withManifestEntry()`
  supplies append and rollback inside that slot. These requests serialize with other callers
  that take the same slot. Staging currently appends through `withManifestEntry()` without
  that slot, and thumbnail backfill uses its own queue. Complete asynchronous file work,
  including writing the output, before calling `withManifestEntry()`. Before append, the
  recorder must complete the platform persistence sequence below, including for a reused
  pre-append orphan. A required operation that fails returns a recording failure before
  signing and preserves the committed Exhibit. Windows does not attempt a directory flush.
  The append callback only
  inserts the Derived File row synchronously. It must not await, return a Promise, or start
  asynchronous work. A failed insert therefore rolls back before another event-loop task
  can append. Cleanup after a failed append or insert may remove only the new unanchored
  output. It must never truncate the Manifest again after the helper returns.

  | Platform | Required before append |
  | --- | --- |
  | Linux and macOS | Write the final output, synchronize its file handle, then synchronize the containing directory handle |
  | Windows | Finish writes and any rename to the final path, then synchronize a writable handle to that final file; close it before append. No directory handle is opened or synchronized |

  Node's [`FileHandle.sync()`](https://nodejs.org/docs/latest-v24.x/api/fs.html#filehandlesync)
  is the file operation. Its
  [Windows implementation](https://raw.githubusercontent.com/nodejs/node/v24.22.3/deps/uv/src/win/fs.c)
  calls `FlushFileBuffers`. Microsoft's
  [file-cache guidance](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-createfilew#caching-behavior)
  describes flushing cached file metadata. The Windows sequence is an agent implementation
  choice based on those APIs, not a claim that a directory fsync works there or that NTFS
  journaling alone proves durability. The tests below check the required OS requests and
  real platform support; a simulated storage model cannot prove physical power-loss behavior.
- **A new signed reading requires an Operator name.** Every path that would append a
  Derivation, including **Read as tool report** and a corrected adapter version, checks
  `trimmedOperatorName()` from `src/main/services/operatorName.ts`. A blank or whitespace-only
  name refuses before writing a new output or entry, using the existing
  `operator_name_required` reason. This follows staging's X47 gate and the thumbnail signing
  branch. Read-only preview and recovery of an existing signed entry do not sign new entries.

- **Only the installation that authored an Exhibit anchors a reading of it.** In a Shared
  Case the recorder refuses an Exhibit another member authored, and **Read as tool report**
  is not offered on one. The thumbnail backfill already follows this rule (#1811). A
  `derivation` entry signed by another member would reach every member with its file and
  with no Derived File row, and an Evidence Package those members export would then fail
  verification for a missing file. On a received Exhibit with no anchored reading, the tab
  shows an unanchored preview. The recorder's read-only preview operation resolves the
  report's active entry from its author's verified chain, checks size before reading,
  reads once, and hashes the exact buffer passed to the module. Missing or changed bytes
  refuse. Preview allows another member's Exhibit and writes no row, file, or entry.
- **A corrected adapter can add a reading.** When an adapter's version rises, the Operator can
  ask for a new reading of one Exhibit. Birdbrain never sweeps a Case to re-read its reports.
  The tab shows the newest reading and says an earlier one exists.
- **The Exhibit is named by a confirmed id.**
  [ADR-0059](../adr/0059-a-signed-entry-names-an-exhibit-only-by-a-confirmed-id.md) binds every
  writer of a signed entry. A fresh commit has a confirmed id, because the local Manifest
  holds the `exhibit` entry that acquired it. Where the recorder has none, as for an Exhibit
  whose rename by an archive import cannot be confirmed, it writes nothing and says why.
- **The tool's own version is not recorded.** Neither report states it, and Birdbrain does not
  ask the Operator for it. The entry's tool version is the Birdbrain build, because the
  reading runs in the app. An Operator who needs the tool's version writes a Note on the
  Exhibit.
- **The Derived File holds records alone.** Profile fields a tool scraped, such as a full
  name, stay in the Exhibit.

### Capturing addresses

The Operator selects records and chooses **Capture**. The tab calls
`useRecaptureMutations(caseId).enqueue`, the hook **Paste URLs to capture** uses. The hook
raises the VPN warning that
[ADR-0032](../adr/0032-route-app-egress-but-do-not-disguise-the-browser.md) requires before a
contact, then sends the addresses to `recapture:enqueue`. Each address becomes a Background Job
under the current Egress.

A Capture's entry does not name the report. Once the records are anchored, a reader can match
a Capture's address against the Derived File. For a Capture queued after the commit, the
chain shows the report came first. A Capture queued from a preview comes before the report in
the chain.

### What committing a report exposes

A pooled report never enters an Evidence Package and does not sync to the members of a Shared
Case. It does travel in a Case Archive and, by opt-in, in a Working Copy, as ADR-0024 states.
A committed report reaches further:

- **Exports.** An Evidence Package encloses a non-Capture Exhibit and its Derived Files
  (`src/packages/evidence-package-contents/`). The whole report, scraped profile fields
  included, becomes part of what an export can ship. Each line of a Maigret report also
  carries the site's entry from Maigret's own database, request headers included. The stored
  record list holds none of that. The report file holds all of it.
- **Shared Cases.** Exhibits, `derivation` entries, and Derived Files sync to every member
  (`src/main/services/sharing/receivedEvidence.ts`). The installation that commits the file
  anchors its records without being asked, and that reading reaches every member. No other
  installation anchors a reading of that Exhibit. Birdbrain never reads a received Exhibit on
  its own, and it offers **Read as tool report** to the Exhibit's author alone.
- **The MCP server.** The read-only server exposes Exhibits and their stored files
  ([ADR-0038](../adr/0038-a-read-only-mcp-server-reads-a-case-from-a-separate-process.md)), so a
  committed report can be read there.
- **Analysis.** A committed report is an ordinary Exhibit, so the investigation engine can
  read it. The next section says what that means.

Every file under the storage root, pooled or committed, is plaintext on disk today.
[ADR-0049](../adr/0049-the-live-store-is-encrypted-at-rest.md) covers them all, but
`package.json` does not yet hold the dependency that record names.

### What this design leaves out

- **Running a tool.** Birdbrain starts no process. The adapter's declaration names the tool
  and its identifier kind, which is what a later run step would start from.
- **Adapters from outside the repository.** Adapters are files in the package. Nothing loads
  code at run time.
- **Selectors, search, and Subjects.** A record creates none of them and is not indexed in
  Case search.

## What a record shows

A record shows that a tool's report contains a line reporting an account at a site. A record
whose `similar` is `true` shows less: the tool got a positive answer from a site it marks as one
that finds similar names, not the exact account. No record shows that an account exists, that it
belongs to the person the Operator is investigating, or that the tool wrote the file. Username
checks return false matches, and anyone can edit a report before uploading it.

An anchored record list shows more, and only this: the Case held a file with these bytes at
the time of its entry, and Birdbrain read these records from it with this adapter. The Capture
is still the evidence that a page existed at an address at a stated time.

### A committed report and the investigation engine

Reading a report creates no Subject and proposes no Joint. A committed report is still an
Exhibit, and the engine design reads account handles from profile addresses in any Exhibit it
may analyze. This design gives a report no special rule:

- **It can support a Joint, weakly.** The engine design marks a Joint weak when all its
  reviewed support is unclassified or commercial.
- **The fitting Source Class is "commercial or aggregator report."** The **Tool report** tab
  says so and points to the existing control that sets a Source Class
  (`investigation:setSourceClass`). The Operator sets it. Birdbrain does not.
- **The Operator can keep it out.** Marking the Exhibit Withheld from analysis stops every
  analysis from reading it.

### Terms a record is not

"Record" and "tool report" are plain descriptions and not glossary terms. Do not call a record
a lead, hit, match, result, or finding. Those words point a reader at terms `CONTEXT.md`
already defines:

- **Not a Persisted Match or a Finding.** A Finding is something Birdbrain found in a Capture's
  text. An Operator who holds the same handle as a Selector sees its Persisted Matches on the
  Signals screen. Capturing an address stores a Capture, and Birdbrain matches that Capture's
  text against the Case's enabled Selectors as it does for any Capture with text.
- **Not a Subject.** An account is a kind of Subject. Reading a report creates none.
- **Not a Tag.** Maigret labels each site with its own `tags`, which
  [its documentation](https://maigret.readthedocs.io/en/latest/command-line-options.html)
  describes as site categories and two-letter country codes and warns are not stable. The
  adapter drops them. They never become Tags.

## Guarantees and what enforces them

Each row names the code that must refuse and the test that tries to get past it. The rows were
written before any of it was built, and the readings were built on 2026-12-30. Orphan cleanup
differs from its row: it does not wait for the recorder's slot. It runs in one turn, and the
recorder reads its file again before it signs.

| Guarantee | What refuses | Counterexample the tests try |
| --- | --- | --- |
| Reading a report makes no network request and opens no file | Reviewed adapters obey the bytes-in contract. Production imports stay inside the package, lint checks known global network functions, and review rejects computed global access and side effects | Node, Electron, and `hono` imports fail boundaries; `fetch` and `globalThis.fetch` fail lint; review rejects computed global calls |
| An address reaches the network only through the background Capture queue | The tab's one outbound action is the `enqueue` hook. It renders an address as text, and it does not reuse the Links tab's menu, which offers a Wayback lookup | Addresses `file:///etc/passwd`, `javascript:alert(1)`, and `http://127.0.0.1:19845/`; assert no Wayback channel is called |
| A refused address is never fetched | `validateUrl()` in `src/main/services/recapture.ts` admits `http` and `https` alone and asks `refusedAddressClass()` in `src/main/services/localAddressPolicy.ts`. `screenBackground` in `src/main/services/captureLifecycle.ts` applies the Case's exclusion policy as a job is queued, as it starts, and on the address the render ends on | The three addresses above, and one the Case's exclusion policy names |
| Text from a report is never run or rendered as markup | The tab renders every field as text | A site name holding an HTML tag |
| A report is read whole or refused | One bad line refuses the file, the CSV parser refuses a row outside the standard, and a file two adapters can read is refused | A line missing its address field; a CSV row with an unclosed quote; a Sherlock row with an unknown `exists` value; a second adapter that reads the same file |
| A pooled preview writes nothing | The preview path has no write | Read a pooled file; the Manifest head and every table are unchanged |
| Known non-reports commit quietly, while failed inspections remain visible | Successful unknown/empty results skip quietly; verification failures before recognition show the approved inspection notice | Ordinary attachments within the report limit on a valid chain stay quiet; a genuine fixture and an ordinary attachment on an invalid chain show inspection failure with no derived output |
| A recognized report may have no kept records | A successful report preserves its adapter metadata and an empty list | Header-only Sherlock CSV and all-known non-Claimed rows preview and anchor with count zero; blank Maigret remains refused |
| A pooled file is read only if its bytes still match | The new read function in `staging.ts` invokes the injected bounded I/O operation once and hashes its returned buffer | Changed bytes refuse; for an unchanged file one operation invocation supplies the buffer used for hashing and parsing, even if the operation makes several handle reads |
| A received-report preview reads the signed bytes and writes nothing | The recorder's read-only preview checks the author's verified chain, size, and exact parsed buffer | Oversized, missing, or altered received files refuse; a valid preview changes no table or Manifest |
| A known oversized file is not read, and growth cannot cause unbounded memory use | One injected I/O operation checks the opened handle's size and bounds input to limit plus one byte | A known oversized file causes zero byte reads; a growing file returns size-limit within the allocation bound |
| A committed attachment over the report limit shows a size-skip notice | The verified parent's signed size selects an unread skip that preserves the committed file | A signed size over the limit returns the approved size-skip notice with zero file-byte reads, no derived output, and no claim of recognition |
| Changed committed bytes show an inspection-failure notice | Automatic skips use the verified entry's signed size; handle-size mismatch and excess read bytes within that signed limit are inspection failures | Grow or replace a within-limit report beyond the limit, also with the database size edited to match; the commit result shows the inspection-failure notice with no derived output. Editing only the database size over unchanged matching bytes does not block the reading |
| A reading comes from the bytes its parent entry names | The recorder resolves the parent from the verified chain and hashes the same buffer the module parses | Edit the committed file, or edit the database mirror's hash to match substituted bytes; the recorder refuses both |
| A corrected adapter preserves earlier readings | Output names hash `parentChainInstallationId`, the confirmed signed parent id, adapter id, and version; a local collision check refuses another output's path | Read reports independently on two members before sync, seed cross-Exhibit collisions, add v2, and verify all readings |
| An anchored list is the one the chain names | The list on an Exhibit is decoded from the Derived File after its hash matches the entry's `outputHash` | Change one byte of the Derived File |
| A reading is anchored once | Chain and database checks run inside `withManifestSlot()`, and recovery reuses a signed entry | Sequential and concurrent reads, and a signed entry with a lost database row, each leave one entry |
| A new signed reading follows its platform persistence sequence | POSIX synchronizes the file and directory; Windows synchronizes the final file without a directory operation | Cut-point and reordered-operation checks fail when append precedes the required persistence; real Linux, macOS and Windows checks must anchor before the second step merges |
| A missing row does not silently omit a valid signed reading from export | Export recovers verified bytes bound to the parent's owning chain, including valid post-import readings | Kill after append and before insert, restart, then export directly; recovery restores the row without signing. Failures retain existing form-specific refusal and reporting |
| Export's signed entry continues the bundled chain | All asynchronous recovery ends before the final synchronous rows/snapshots-to-export-append section | Append a timestamp and a corrected reading during recovery; the final package includes them and its export entry has the bundled head as prevHash and the next index |
| Orphan cleanup preserves a signed reading's output | Discovery and deletion protect verified output paths even without a row; deletion rechecks under the recorder's slot | A post-append crash leaves a signed output with no row; discovery excludes it and an edited or stale cleanup report cannot delete it; recovery and export still succeed |
| A failed reading preserves another commit's entry | Output I/O precedes append, and the append callback inserts the row synchronously | The callback returns no Promise on success and throws synchronously on insert failure; an asynchronous replacement fails the check |
| A signed entry names the Exhibit by a confirmed id | The recorder checks for a confirmed id and writes nothing without one | An Exhibit whose row id no chain holds |
| Only an Exhibit's author anchors a reading of it | Only the commit path calls the recorder without an Operator action, and the recorder refuses an Exhibit another installation authored | Receive a committed report from another member, then ask the recorder to read it; no entry is appended |

## Evidence impact

This design is evidence-affecting. Both pull requests carry the `evidence-affecting` label and
need the maintainer's approving review.

- **What it adds to the chain.** `derivation` entries named `transform:<adapter id>.v<version>`.
  The entry type was introduced in schema 3 and its name remains an open string. The current
  `MANIFEST_SCHEMA_VERSION` is 7 in `src/shared/constants.ts` and stays at 7.
- **Blocking-tier files it edits.** `staging.ts` gains one read-only export. The **Tool
  report** tab is added in `src/renderer/components/dashboard/cases/DataExplorer.tsx` and
  `src/renderer/components/data/**`. The assessment lists both at blocking tier, because they
  decide what the Data screen says about anchoring.
  In the second pull request, `src/main/services/db/dbAdmin.ts` protects signed Derivation
  outputs during orphan discovery and cleanup, including outputs whose database row is missing.
  `src/main/services/export.ts` finishes asynchronous recovery before its final synchronous
  rows/snapshots-to-export-append section. Tool-report verification uses that final state.
  It must not hold
  the shared Manifest slot across all Capture verification or screenshot burn-in, which would
  stall capture ingest, deletion, duplication and Trusted Time stamps. Per-reading recovery
  can still delay other slot users while it checks that output. Unrecoverable readings retain
  the existing form-specific refusal and failure-reporting policies.
- **Files that join the blocking list.** The package and the recorder decide the bytes a
  `derivation` entry anchors, so the
  [evidence-affecting paths assessment](2026-07-31-evidence-affecting-paths-assessment.md) lists
  both in the pull request that adds them.
- **Advisory-tier files it edits.** `src/shared/ipc.ts`, `src/main/ipcHandlers.ts`, and the
  preload gain the channels the tab calls. In the second pull request, `src/shared/types.ts`
  extends `StagingCommitOutcome` so successful commits can carry report metadata or a reading
  failure notice or size-skip notice without changing their committed status.
- **Files it calls and does not edit.** `manifest.ts`, `recapture.ts`, `captureLifecycle.ts`,
  `localAddressPolicy.ts`, `urlCanonicalize.ts`, `receivedEvidence.ts`, `operatorName.ts`,
  `db/derivedFileRepo.ts`, and `installationId.ts`. All nine are blocking-tier paths under the
  evidence-affecting paths assessment. The list describes files this work does not edit;
  the recorder still writes through services such as the Manifest writer and Derived File store.
- **Reference only.** The private, Capture-specific helpers in `exhibitBackfill.ts` explain
  existing checks. The new recorder implements the Exhibit reader and prior-output lookup.
- **Package compatibility.** Entry shapes stay compatible with the existing verifier. The
  export checks below exercise packages containing the new readings.
- **An open defect it sits beside.** #2283 tracks writers that sign an unconfirmed Exhibit id.
  The recorder is written to ADR-0059 from its first day and does not wait for that fix.

## The formats Birdbrain depends on

Each format belongs to its tool's maintainers and can change. Each one was read from the
tool's source and then checked against files the tool wrote.

- **Maigret, v0.6.7, released 2026-11-21.** `generate_json_report()` in `maigret/report.py`
  writes one JSON object per line for each site where the account was reported claimed, and
  adds `sitename` to each. `username`, `url_user`, and `url_main` come from the check result.
  `is_similar` comes from the site's entry in Maigret's database (`similar_search` in
  `maigret/sites.py`). Its comment there says that a positive result then "indicates accounts with
  similar usernames rather than exact matches." 16 of the 11,071 sites carry it, StackOverflow and
  Google Scholar among them, and most of their addresses are searches. Both JSON reports write it
  with every site. The HTML, PDF, Markdown and graph reports leave such a site out, and the
  terminal prints `[?]` for it in place of `[+]`. The CSV, text and XMind reports of this version
  list it unmarked, and a later change of 2026-12-26 leaves it out of those too. All 28 releases
  with this format, from v0.1.14 on, write the field.
  No field carries Maigret's version. Maigret names the file
  `report_<handle>_ndjson.json`, so the extension does not tell the two JSON reports apart.
- **Sherlock, 0.16.2 from PyPI.** `sherlock_project/sherlock.py` writes the CSV header above
  and, by default, one row per claimed site. With `--print-all` it writes a row for every
  site. The `exists` column holds the text of Sherlock's `QueryStatus`: `Claimed`,
  `Available`, `Unknown`, `Illegal`, or `WAF`. Sherlock has no JSON report: its `--json` flag
  loads site data. `master` on 2026-11-28 writes the same header.

### What the check ran

On 2026-11-28 both tools ran on the maintainer's machine inside a network namespace whose
only interface was loopback. A local server stood in for five sites under the reserved
`.example` domain. Three answered 200 for the handle `fixture_handle_01` and two answered
404. Neither tool could reach a real site, and no real handle was used.

On 2026-12-30 Maigret ran again inside such a namespace on two sites, one of them marked as a
search for similar names. Its own dossier counted one account, and its NDJSON report held both
lines.

The files the tools wrote are in
[`src/packages/tool-report/tests/fixtures/`](../../src/packages/tool-report/tests/fixtures/README.md).
They confirm what the source said:

- Maigret's `ndjson` report held three lines, one for each claimed site, and each line held
  `sitename`, `username`, and `url_user`.
- Sherlock's CSV held the header above and three rows, each with `Claimed` in `exists`.
  The `--print-all` file held five rows, two of them `Available`.
- Maigret's CSV header ends in `error_reason` where Sherlock's ends in `response_time_s`.
- Neither tool's file states the tool's version.

The run also showed three things the source reading missed:

- **Row endings.** Both tools end CSV rows with a carriage return and a line feed.
- **Line order.** Maigret writes lines in the order its checks finish, which is not the
  order of its database.
- **Site entries.** Each Maigret line carries the site's whole entry from Maigret's database.
  A second run with a header added to one stub site showed that the entry's request headers
  are copied into the report. Maigret's bundled database holds 11,071 entries. Of those, 63
  carry request headers and 2 carry an `Authorization` header. A report from a real run can
  hold that text, and the repository's secret scan may flag a fixture made from one.

The check did not cover a run against real sites. Blocked requests, redirects, and Maigret's
extracted profile fields appear only there, and the hand check below is what covers them.

Nobody is named to watch either tool for a format change. A refusal in the app is the signal.

## Acceptance checks

The thresholds are fixed here, before any code exists. The maintainer owns each measure and
grades the hand check. Tests live in the package's `tests/` folder and beside the recorder.
Automated tests use local fixtures alone, so a failing test cannot send a real identifier off
the machine.

- **Known-answer read.** One fixture per adapter, from the fixtures folder. Every kept line
  becomes exactly one record with the same site, address, identifier, and source line.
  Line numbers start at 1 and include the CSV header. The Maigret fixture maps Forum, Code,
  and Photos to lines 1, 2, and 3. Both Sherlock fixtures map Forum, Photos, and Code to
  lines 2, 3, and 4. Sherlock's `--print-all` fixture yields three records from five rows.
  Pin these literal expected records rather than deriving their addresses with the adapter's
  mapping. Every row below has `identifier: 'fixture_handle_01'`, with `similar: false` from
  Maigret and `similar: null` from Sherlock. A sixth fixture holds a Maigret line marked as a page
  of similar names, which must keep `similar: true`. In particular, substituting
  any site's `url_main` for `url_user` must fail the test.
  Mutate copies of the Maigret fixture so `url_probe`, `status.url`, `status.site_name`,
  `status.username`, and `site.usernameClaimed` each contain distinct decoy values while
  the mapped fields remain unchanged. Expected records must still use `sitename`, `url_user`,
  and `username`. Requiring one field but reading a decoy must fail the check. In Sherlock,
  use a Claimed row with `http_status` 404 and an Available row with `http_status` 200;
  keep only the Claimed row. Stored genuine fixture bytes remain unchanged.

  | Adapter fixture | `site` | `address` | `line` |
  | --- | --- | --- | --- |
  | Maigret | `ExampleForum` | `https://forum.example/members/fixture_handle_01` | 1 |
  | Maigret | `ExampleCode` | `https://code.example/fixture_handle_01` | 2 |
  | Maigret | `ExamplePhotos` | `https://photos.example/u/fixture_handle_01` | 3 |
  | Both Sherlock fixtures | `ExampleForum` | `https://forum.example/members/fixture_handle_01` | 2 |
  | Both Sherlock fixtures | `ExamplePhotos` | `https://photos.example/u/fixture_handle_01` | 3 |
  | Both Sherlock fixtures | `ExampleCode` | `https://code.example/fixture_handle_01` | 4 |

  A test input with an `Available` row between kept rows preserves the resulting gaps in
  source line numbers.
  The package tests pin each fixture's stored-byte SHA-256. A repository integration test
  also requires `git check-attr text` to report `unset` for all six fixtures and compares
  their checkout bytes under `core.autocrlf=true` with their committed bytes. Removing either
  fixture attribute rule in a temporary checkout must fail the attribute assertion. That
  assertion guards rule removal, including the CSV rule. The byte comparison separately
  checks the observed checkout bytes. These tests ship with #2299.
- **Recognition.** Each of the three fixtures the adapters read is claimed by exactly one
  adapter. The fixtures of Maigret's `simple` report and Maigret's CSV report are refused
  with `kind: 'unknown-format'`. Remove `url_user` from physical line 2 of the Maigret fixture.
  Assert `kind: 'invalid-record'`, `line: 2`, a message naming the missing field, and no
  records. A different kind or a missing/wrong source line must fail the test.
  Repeat with a recognized first line missing `url_user`; require `invalid-record` at line 1.
  A first line with truncated JSON or no `sitename` returns `unknown-format`, with no automatic
  report warning because no adapter claimed it. An explicit read returns that refusal.
- **Zero records.** A header-only Sherlock CSV and a valid CSV with only known non-Claimed
  statuses return success with the Sherlock adapter and zero records. The result survives
  encoding and decoding, previews without a Capture action, and commits one Derived File
  and one Derivation with count zero. A zero-byte Maigret input remains `empty-file`.
  Pin all five Sherlock statuses separately: `Claimed` succeeds with one record; `Available`,
  `Unknown`, `Illegal`, and `WAF` each succeed with zero. Repeat with all five in one file and
  require one kept record. Lowercase `claimed` and mixed-case `Waf` each refuse as
  `invalid-record` on their physical source line, with no partial records.
- **Ambiguity.** Two test adapters have distinct ids and each returns records when supplied
  alone to `readToolReport()`. Supplying both returns `kind: 'ambiguous-format'` and no
  records. This asserts the ambiguity branch rather than an unrelated refusal.
- **CSV forms.** A copy of the Sherlock fixture with bare line feeds reads as the same three
  records. A row whose site name is quoted and holds a comma reads as one field. The test
  builds both inputs, because no file a tool wrote holds them. A quoted field with an
  embedded line break starts its record at physical line 2, and the next record starts at
  line 4. Run that check with CRLF and LF line breaks.
- **Line endings and blank records.** Both adapters accept their valid input with and without
  one final line terminator. Repeat with LF and CRLF. A blank line between records or a second
  terminator at EOF returns `invalid-record` at that blank line and no records. A newline inside
  a quoted CSV field remains valid and preserves the source-line numbering above. A header-only
  Sherlock CSV with or without a final terminator remains a zero-record success.
- **Bounded read.** Inject the sole file-byte I/O operation in pooled, committed, and received
  preview readers. A handle whose initial size exceeds the limit causes zero byte reads.
  Grow the opened file after the initial size check: the reader consumes at most limit
  plus one byte, refuses as `size-limit`, and never parses it. Replace the path after open
  and assert that the reader stays on its original handle and never reopens an unbounded
  read path. Replacement before open is covered by that handle's size check. Assert the
  allocation/request bounds across every read path. A permitted file is consumed once, and
  its hashed buffer is the parser's buffer. Assert one invocation of the injected operation,
  not one low-level read call. A spy on just `readFile` does not satisfy this check. The
  function-call requirement leaves staging's unrelated upload and commit reads unchanged.
- **Refusals.** Assert `empty-file` for zero bytes, `unknown-format` for unsupported formats,
  `size-limit` for a file over the byte limit, and `record-limit` for too many kept records.
  In the Maigret fixture, remove nested `status.status`, replace its containing object with
  a string, and replace the value with `Available` or an unknown string. Each mutation on
  physical line 1 and then line 2 returns `invalid-record` at that line with no records.
  Keeping the other required fields must not make a non-claimed site an accepted account.
  Remove `sitename`, `username` and `is_similar` separately from Maigret line 2. Each must refuse
  that recognized report at line 2, as an `is_similar` other than `true` or `false` must.
  Replace each mapped Maigret text with null, a non-string, an empty string and whitespace only,
  and each Claimed Sherlock mapped cell with empty or whitespace text; each refuses at its
  physical line with no records. A CSV cell containing the literal text `null` is a string, not JSON null. Give Sherlock rows six and eight fields
  under the valid header; both refuse as `invalid-record` rather than ignoring missing/excess
  cells. Preserve the header and known status while testing each damaged mapped value.
  A CSV row with an unclosed quote starting on line 2 and a first Sherlock data row with an
  unknown `exists` value each return `invalid-record` with `line: 2`. Each case returns no
  records and a message describing its cause. The assertions use the kind and source line
  as well as the message. Changed pooled bytes, a missing pooled file, and a changed Derived
  File remain explicit caller-side integrity or I/O failures and return no records.
- **Literal limits.** Assert `MAX_REPORT_BYTES === 33_554_432` independently of the generated
  inputs. Valid reports of 33,554,431 and 33,554,432 bytes read successfully; 33,554,433 bytes
  return `size-limit`. A reader may use generated valid padding to reach those literal byte
  counts. At commit, the exact-limit signed size reaches classification; one byte more gives
  the size-skip notice without reading. Read 24,999 and 25,000 kept records successfully and
  refuse 25,001 with `record-limit`. A Sherlock input with 25,000 Claimed rows and 25,000
  Available rows still succeeds with 25,000 records; adding one Claimed row refuses, while
  adding an Available row does not change the count. Keep these inputs below the byte limit.
- **Absent fields.** A stored list holding one record with no address and no identifier
  decodes, shows in the tab, and offers no Capture for that record.
- **Stored-list failures.** A refusal cannot be passed to `encodeRecords()` in a typecheck
  fixture. Invalid JSON and a saved list with invalid fields return
  `error.kind: 'invalid-stored-records'` from `decodeRecords()`. The anchored tab surfaces the
  failure and never treats the file as an unrecognized tool report or a successful empty list.
- **Hostile content.** The counterexamples in the guarantees table. None causes a network
  request, and each refused address reports why.
- **Held mark.** A fixture holding one address the Case already holds. Exactly that record is
  marked.
- **Known-answer Derivation.** Committing the Maigret fixture appends exactly one `derivation`
  entry. Its name, parent Content Hash, output hash, and empty parameters map equal values
  pinned in the test. Its `derivationToolVersion` equals the test's Birdbrain build, and its
  `outputPath` names the actual saved output. The commit result names the expected adapter
  and record count. A second read appends none. Read two attachment Exhibits with the same
  adapter version and seed name collisions with other Exhibits and Derived Files in their
  shared export directory. Pin the digest-based name for a known identity tuple. A name
  occupied by another output refuses without overwriting it. Create reports independently
  on installations A and B before either receives the other's files. After sync, their output
  names differ and both readings verify in exports from both members. A raised adapter version
  adds one more reading, preserves the first output's bytes and hash, and all readings
  verify in packages from the author and a synced member.
- **Concurrent readings and recovery.** Start two requests for the same Exhibit and adapter
  version together, synchronizing them before the slot. Exactly one entry, output, and row
  result. Seed a valid signed entry and output with no database row, as after a process kill
  between append and insert. A retry restores the row against that entry and appends none.
  Missing or changed prior output refuses without appending or replacing bytes. An invalid
  chain refuses before a new reading can be signed. A renamed-import fixture with inherited
  entries sharing a parent id must resolve the correct output path or refuse without a
  new entry. Matching the parent id alone must never restore the wrong row.
  Also seed a complete output and then a partial output at the reserved path with no entry
  or row, as after a kill before append. Each retry produces one reading and its expected
  bytes. Seed another output's reference to that path and require refusal with its bytes
  unchanged. A signed prior output with changed bytes still refuses.
- **Output persistence before signing.** Inject storage that distinguishes volatile writes
  from completed persistence requests. POSIX requires both file and directory synchronization;
  Windows requires final-file synchronization and makes no directory call. Force each required
  operation to fail: no entry or Derived File row is added, and the successful Exhibit commit
  remains with a recording-failure reason. Removing a required operation fails its platform's
  check. Run a real write/sync/anchor/restart/export integration check under the shipped
  Electron runtime on Linux before the second step merges, and on macOS and Windows before the
  next release, as the maintainer decided on 2026-12-30. Each must
  successfully anchor a genuine fixture; a Windows run that refuses every reading fails.
  A signed prior output that is missing or truncated still refuses recovery without changing
  its entry or bytes. These checks do not authorize rewriting an altered signed output or
  claim a simulated storage model reproduces physical power loss.
  In the storage model, cut execution after each write, rename, synchronization, close, and
  append stage, then discard volatile state. Every surviving new signed entry must have
  the complete expected output at its final path with its signed hash. Assert the operation
  order as well as presence: moving file synchronization before the last write must fail;
  moving a rename after POSIX directory synchronization or Windows final-file synchronization
  must fail. The Windows model requires no directory operation. These checks model completed
  persistence requests, not a guarantee about a physical disk's response to power loss.
- **Automatic export recovery.** Kill after a valid signed reading is appended but before
  its row is inserted. Restart and export an Evidence Package directly through `generateReport()`
  without requesting a reading. The row is restored from the existing signed entry and
  matching output, the entry count is unchanged, and the normal verifier passes. Repeat for
  an imported path mapping. Working Copy must carry the restored output and its existing
  unverifiable marking. Missing/changed outputs, invalid chains, ownership mismatches and
  ambiguous mappings restore no row and report recovery failure. An existing anchored row
  with missing bytes still refuses Evidence Package export under the current contents policy;
  Working Copy reports the omitted file. An invalid-chain Case with no tool reports adds no
  new refusal. An excluded parent does not affect a selected export. Recovery requires no
  installed parser for the old adapter version.
- **Imported-parent recovery.** Import X's report into Y through a Case Archive, with no
  prior reading. Y signs a reading, then is killed before row insertion. Both retry and
  direct export must restore Y's reading without appending, despite the different historical
  parent signer X. Repeat for an X-signed reading carried by the import, and for an imported
  Case later shared with a third member. A missing or ambiguous owning-chain binding refuses.
- **Export while recording or syncing.** Pause during capture verification or screenshot
  burn-in. Capture ingest, deletion, duplication, a Trusted Time append and a report reading
  must not wait on an export-held slot. Pause asynchronous recovery, append a Trusted Time
  entry and a corrected local reading, then resume. The final snapshot and contents must
  include both, and `export-entry.json` must continue the bundled head with the next index.
  Repeat with a completed received reading during preparation and recovery. A reading queued
  after the final synchronous section starts runs only after its export append and is absent
  from that export. Evidence Packages pass the normal verifier; Working Copies retain their
  marking and matching contents.
  Assert that the complete final helper, including row collection, snapshots, report-output
  checks, construction and export append, returns synchronously with no Promise or deferred
  work. Scheduling an append at either the row/snapshot or snapshot/export-append boundary
  must not run it until that helper returns. Replacing either boundary with an await must
  fail the check. Holding the Manifest slot alone does not satisfy it, since sync bypasses it.
  Also start recovery after a received entry but before its output arrives. It reports the
  missing file and adds no row unless matching bytes become available; the existing export
  policy governs. It must never count that incomplete reading as verified.
- **Orphan cleanup and recovery.** Seed a valid signed reading and its file without a
  `derived_files` row, as after a kill between append and insert. `findOrphans()` must not list
  that file. Pass it to `cleanOrphans()` anyway in an edited or stale report; the bytes remain.
  Recover the row and export an Evidence Package through the normal path; verification passes.
  Also scan an unreferenced reserved path, let recording acquire the slot and pause during
  output I/O, then start cleanup from that report. Cleanup must wait for the recorder's slot;
  after recording appends, it rechecks and leaves the now-signed file alone. Invalid chains
  and unresolved imported paths refuse file cleanup with a cause, never a successful empty
  protection list. A genuinely unreferenced file remains removable.
- **Naming identity.** A local Exhibit's row has `authorInstallationId: null`. Its name still
  uses the nonempty installation id of its verified signing chain. Pin that name. An import
  fixture resolves the original parent signer, and an unresolved signer refuses. Two parent
  entries with the same signed id but different signing installations produce different names.
- **Commit integration.** Commit a report through `STAGING_COMMIT`, then force recording to
  fail. The outcome remains committed, the Exhibit entry and file remain present, and the
  recording error reaches the caller. This guards placement outside staging's rollback.
  At the append seam, assert that the callback returns no Promise on a successful insert
  and throws synchronously when the insert fails. Replacing it with an asynchronous callback
  must fail that check even when the output file was written before append. This is the
  guard against another task appending between the recorder's append and rollback.
  Also force the insert to fail and let the helper roll back. Pause output cleanup, then
  commit an ordinary photo through a second handler call. Resume cleanup and require that
  the photo's entry, row, and file remain and its chain verifies. A cleanup mutation that
  truncates the Manifest a second time must fail this check.
  A PDF and a photo cause no report read or report-chain check. Unrelated JSON and an empty
  attachment commit without a tool-report warning or Derived File. An attachment whose
  verified signed size is over the limit is skipped with zero file-byte reads, no claim of
  format recognition, no derived output, and the exact notice
  "File committed; too large for automatic report reading". The outcome remains committed.
  Commit both an unrelated attachment and each genuine report fixture on a chain that fails
  verification. Each shows the approved inspection-failure notice, preserves the committed
  Exhibit, and produces no Derived File or Derivation. Repeat with missing and changed bytes.
  For a fixture signed within the limit, grow or replace the file past the limit before open,
  then repeat by growing the opened file during its bounded read. Both show the inspection-failure
  notice and create no derived output. A pre-read size mismatch causes zero byte reads; growth
  consumes at most limit plus one. Editing the database size to match the larger file still
  returns the inspection-failure notice. An invalid chain remains an inspection failure even
  when the database claims an oversized attachment.
  Separately, edit only the database size while the file still matches its within-limit signed
  size and hash. The reading succeeds; that mirror edit alone must not trigger a notice.
  A failed-inspection result must not claim a recognized format or a valid check, and offers
  explicit retry.
  The explicit read request returns
  the integrity failure to its caller. A recognized malformed
  report and a forced recording failure each show their reason while preserving the commit.
  Explicit preview/read requests return refusal reasons even for unrecognized files.
- **Received preview.** On a report another member authored, an oversized file causes zero
  reads. A permitted file is read once and the parsed buffer hashes to the author's signed
  Content Hash. Missing files, changed bytes, and a database hash edited to match changed
  bytes refuse. A valid preview changes no row, file, or Manifest entry.
- **Operator name.** Commit a report, clear the name in Settings, and request a new reading
  through **Read as tool report** and through a corrected adapter version. Both refuse with
  `operator_name_required` and create no new file, row, or entry. A whitespace-only name also
  refuses. Setting a name and retrying records one reading. Preview still works without a
  name because it signs nothing.
- **Parent bytes.** Alter a committed report's bytes before **Read as tool report** or a
  corrected adapter's reading. Each attempt refuses and writes no Derived File or entry.
  Repeat after changing the database mirror's Content Hash to match the altered bytes.
  The verified chain's hash still governs. An invalid or absent parent entry also refuses.
  The injected operation supplies the same buffer the recorder hashes and the parser receives.
- **Confirmed id.** The recorder writes nothing for an Exhibit whose id no chain holds, and
  the refusal names the cause.
- **Shared Case.** Installation A holds a committed report with no anchored reading, as for
  a report committed before the feature. B receives it and requests a reading. The recorder
  refuses, B appends no entry, and B creates no Derived File. Sync B back to A and export an
  Evidence Package on A. It passes the existing verifier. This exercises the author's
  export. Separately inject a B-signed tool-report Derivation of A's Exhibit and matching
  output, with no row, as the defective-recorder case. Recovery on A must reject the
  owning-chain mismatch and restore no row; any written package must expose the defect
  through its existing verifier.
  Assert B's original refusal, zero entries, and zero Derived Files independently, so recovery
  cannot hide a recorder that wrongly accepts another member's report.
- **Verification.** Export the Case containing the new readings through the normal export
  entry point and verify the package with the existing verifier. The output paths, file
  hashes, signed parent bindings, and included Derived Files must agree.
- **Hand check.** The maintainer runs each tool against a handle they own, uploads the file,
  and compares the record count with the count of kept lines. They then queue 10 records and
  confirm 10 Background Jobs. The counts must match exactly.

## Build order, rollout, and removal

The work ships in ordinary beta releases, in two pull requests:

1. **The package and the preview.** The Maigret and Sherlock adapters, the CSV parser, the
   **Tool report** tab on a pooled file, and Capture. It writes nothing to the chain.
   Reverting the pull request undoes it.
2. **Anchoring.** The recorder, the `derivation` entry at commit, **Read as tool report**, the
   tab on an Exhibit, the Shared Case rule, output persistence before append, signed-output
   protection in Database Admin orphan cleanup, unsigned recovery before export, and the
   extended commit-result contract. Rollback removes new recording and its UI but must retain
   cleanup protection, unsigned export recovery, and their path resolution for Cases holding
   signed readings, including those with missing rows.
   Removing that protection would let cleanup delete their outputs.
   Entries already written stay in their Cases and keep
   verifying while their output files remain, because the verifier needs no adapter.

A third adapter is its own pull request when the maintainer names the tool.

An earlier revision also removed the work if no fixtures existed by 2027-01-31. The
maintainer accepted the fixtures on 2026-11-28, so that condition is closed. One remains:

- **No use within 60 days of the first release.** That release sets a review date 60 days
  later. If the maintainer has not used the tab on a real Case by then, one pull request
  removes the package and the tab, and a how-to page for the text report and the paste box
  takes their place. It retains cleanup protection, unsigned export recovery, and their
  path resolution for existing signed readings. If nobody holds the review, treat the tab
  as unused.

## Timeline

Build time is an estimate with no measurement behind it: three days for each pull request.

Calendar time has no measured estimate here. The Staging Pool's decisions (#1145) and
implementation (#1469) were separate pull requests. Both implementation steps here must pass
the evidence-affecting review gates.

On 2026-11-28 the dispatch queue held four open issues (#2270, #2070, #2019, #932), and
`CONTEXT.md` still marks app-side acquisition and Batch as planned. This work waits behind
those unless the maintainer reorders it.

## Earlier decisions this design relies on

It reverses none.

- [ADR-0023](../adr/0023-exhibits-are-the-unit-of-evidence.md): a transform's output is a
  Derived File named `transform:<name>`, and there are no Entity or Link tables. This design is
  the first to use the first rule, and it keeps the second.
- [ADR-0024](../adr/0024-a-staging-pool-outside-the-chain.md): the report is a pooled file
  until the Operator commits it. Selector matches and Extracted Data are recorded at commit
  and never for pooled content.
- [ADR-0032](../adr/0032-route-app-egress-but-do-not-disguise-the-browser.md): Birdbrain's only
  traffic is the Captures, which follow the Egress and pass the VPN warning. Birdbrain starts
  no external tool, so no process can bypass either.
- [ADR-0038](../adr/0038-a-read-only-mcp-server-reads-a-case-from-a-separate-process.md): the
  server reads Exhibits and their files, a committed report included.
- [ADR-0039](../adr/0039-ai-analysis-is-an-opt-in-layer-over-a-model-free-base.md): the base
  layer proposes Joints from Exhibit spans. A committed report is an Exhibit it can read.
- [ADR-0044](../adr/0044-case-search-indexes-are-rebuildable-caches-outside-the-manifest.md):
  search turned down a Derived File per Exhibit for each extractor version, because every
  reprocess would write entries. A corrected adapter here reads again only when the Operator
  asks, for the same reason.
- [ADR-0049](../adr/0049-the-live-store-is-encrypted-at-rest.md): covers pooled files,
  Exhibits, and Derived Files once it is built.
- [ADR-0059](../adr/0059-a-signed-entry-names-an-exhibit-only-by-a-confirmed-id.md): the
  recorder is a new writer of signed entries and follows its first rule.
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
- **Anchor on request.** The Operator chooses when the entry is written. An Operator who never
  asks leaves no record, which is what anchoring is for. It wins if automatic entries on
  ordinary CSV files prove a nuisance.
- **Require a commit before Capture.** Every Capture then has a recorded report. It forces
  every report, scraped profile fields included, into exportable evidence before the Operator
  can act.
- **Withhold a report from analysis by default.** It keeps tool guesses out of every Joint. It
  adds a rule for one kind of file where the engine's weak-support rule already applies.
- **A CSV parser dependency.** Less code to own. It adds a dependency to a package on the
  evidence path, for two formats.
- **Record the tool's version as the Operator states it,** as ADR-0023 records a Drive file's
  revision as a claim from Google. It adds a signed field nobody can check. It can be added
  later without changing an entry already written.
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

All four gates closed on 2026-11-28. One step remains before work starts: this spec,
ADR-0061, and the fixtures must be on `main`, because an implementer starts from there.

1. **A real fixture per adapter. Closed.** The maintainer accepted the fixtures on this
   branch. Each tool wrote them in a run against a local stand-in, so they hold no real
   handle or site. A later fixture from a real run can hold header text from Maigret's
   database, so scan it for secrets and personal data before its first push.
2. **Limits. Closed.** The module refuses a file over 32 MB or with more than 25,000 records.
   Each tool writes one report per handle with at most one line per site. Maigret 0.6.7
   bundles 11,071 site entries and Sherlock 0.16.2 bundles 481. Maigret's entries total
   2.4 MB of text, and a fixture line held 586 bytes beyond its site entry, which puts a
   report where every site is claimed near 9 MB.
3. **The decision record. Closed.** The maintainer accepted ADR-0061.
4. **The maintainer calls the spec ready. Closed.** [#2299](https://github.com/thebristolsound/birdbrain/issues/2299)
   is the issue for the first pull request. It carries no `queued` label, which is the
   maintainer's to apply.

## Decisions taken

The maintainer made the initial decisions in a T3 Code design session on 2026-11-28, either
by choosing them or by accepting the recommended answer. The revised Shared Case rule in
item 12 was approved on 2026-11-29. ADR-0061 holds the decisions marked with its number, and
[#2299](https://github.com/thebristolsound/birdbrain/issues/2299) records them.

1. The maintainer alone decides, and the design is settled now with nothing queued.
2. The first job is username enumeration, so the first adapters are Maigret's `ndjson` report
   and Sherlock's CSV. A third adapter waits for a tool the maintainer names.
3. The external tool's output file lives in the Staging Pool. The first draft's local run
   record is dropped.
4. Running external tools from the app is cut from this spec (ADR-0061).
5. The purpose is an interface that supports adapters for third-party tools, designed as
   modules. The maintainer turned down a recommendation to replace it with a change to the
   paste box.
6. A tool report's records are anchored in the Manifest as a transform Derivation once the
   file is an Exhibit, and Birdbrain writes it at commit without being asked (ADR-0061).
7. Adapters live in this repository first, behind one entry point. A plugin surface is later
   work (ADR-0061).
8. The rows get no glossary term. An earlier revision added *Lead* to `CONTEXT.md`, and the
   maintainer dropped it as confusing beside the Signals screen's Selectors and Tags.
9. The Derivation is named `transform:<adapter id>.v<version>` (ADR-0061).
10. A corrected adapter adds a reading only when the Operator asks (ADR-0061).
11. A committed report is an ordinary Exhibit for analysis (ADR-0061).
12. In a Shared Case, only the installation that authored the Exhibit may anchor a reading.
    It anchors at commit without being asked. The maintainer approved this revision on
    2026-11-29 (ADR-0061).
13. The Operator can capture from an unanchored preview, and the tab says no record is kept.
14. The list shows in one **Tool report** tab on the Data screen, and the result of the
    commit names the adapter and the record count.
15. The package parses CSV itself and adds no dependency.
16. The tool's own version is not recorded (ADR-0061).
17. The work is two pull requests.
18. The fixtures made by running both tools against a local stand-in satisfy the first gate.
19. The package refuses a file over 32 MB or with more than 25,000 records.
20. ADR-0061 is accepted, and the spec is ready for an issue.
21. Automatic report reading quietly skips known non-reports. It warns for a recognized report
    that cannot be recorded. The maintainer chose this on 2026-11-29 (ADR-0061). Decision 24
    governs attachments over the limit before their format is known, including ordinary files.
22. Recognized reports with zero kept records are valid and anchor an empty reading.
    Maigret's blank output remains refused. The maintainer chose this on 2026-11-29 (ADR-0061).
23. If verification fails before a committed attachment's format is known, the commit result
    shows an inspection-failure notice and the file stays committed. The maintainer chose
    this on 2026-11-29 (ADR-0061).
24. An attachment over the 32 MB report-reading limit stays committed and shows the size-skip
    notice. The maintainer chose this on 2026-11-29 (ADR-0061).

The agent proposed the four choices below. The first is a placement, which the repository's
standing approvals cover. The other three are product choices, which those approvals do not
cover. All four were in the spec when the maintainer called it ready, #2299 lists them, and
each stays open to veto:

- The module is a package at `src/packages/tool-report/`.
- Birdbrain never reads an identifier out of a file name.
- An empty file is refused.
- The 60-day removal condition and the acceptance thresholds above.

### Corrections to the accepted 2026-11-28 revision

The changes below compare against the accepted 2026-11-28 revision at `2ae57c295`.
They state the current requirements rather than attributing them to particular review passes.
The maintainer approved the revised author-only anchoring rule on 2026-11-29, as the
approval record above records.

- **Only the installation that authored an Exhibit anchors a reading of it.** The accepted
  text let any member of a Shared Case ask for a reading of a received Exhibit. Such a reading
  can make other members' Evidence Packages fail verification.
  The other answer is to change the sync and export code in the second pull request, so a
  reading by any member is recorded on every installation.
- **A lint rule forbids the package the global network functions,** by name or through
  `globalThis`. The import rule alone cannot stop a call to `fetch`.
- **The entry point takes an optional list of adapters,** and the adapter type is exported.
  The check for a file that two adapters claim needs a way to supply them.
- **An adapter claims a file by its first line and then reads every line.** After recognition,
  a damaged record returns `invalid-record` at its physical source line. An unrecognizable
  first line remains `unknown-format`.
- **A Sherlock row with an unknown `exists` value refuses the file.**
- **A caller checks a file's size before reading it, and the pool's read function reads the
  file once and hashes the bytes it returns.**
- **Acceptance checks cover** a file two adapters claim, bare line feeds, a quoted CSV field,
  the size check, and the single read.

The same revisions corrected statements of fact. A pooled report travels in a Case Archive.
ADR-0024 does not require a preview to store nothing. The rule that marks a Joint weak is in
the engine's design and not yet in code. A Capture queued from a preview comes before the
report in the chain. The Data screen files the tab edits are blocking-tier. #2299 records
the decisions.

The recorder's integrity requirements are explicit. It must hash
the parsed buffer against the verified parent entry and preserve each adapter version at a
distinct output path. Acceptance checks cover changed parent bytes and database mirrors,
preservation of earlier outputs, source line numbers, and export on the report author's
installation. The record count comes from the saved list, and the text now distinguishes the
entry type's introduction in schema 3 from the current Manifest version 7.

The design specifies the export file name requirement, chain-backed duplicate recovery,
slot ownership, received-report previews, and physical line numbers for CSV rows that span
multiple lines. Production imports stay inside the package, while code review enforces pure
parsing beyond the static checks. The parameter map is empty for an unconfigured reader.
Acceptance checks now distinguish ambiguity, overlap two reading requests, and exercise
fixture attribute removal. The approval link now points to the record posted under the
maintainer account.

The recorder combines existing primitives in a new design. Its
strict, path-aware recovery and Exhibit reader are owned by the new module. The thumbnail
helpers are private references. Commit-time recording follows successful staging outcomes
outside the staging rollback path. File names are unique across every file in the shared
export directory, and tests cover two reports, imported path mappings, and commit failures.

Output names are deterministic from the verified parent identity and adapter
version, so members can create readings before sync without allocating the same name for
different reports. Output I/O precedes append and uses a synchronous row-insert
callback, so a failed reading cannot truncate another commit's entry. Approval statements
now name only the rulings and corrections that the linked approval comment contains.

Recovery covers an orphan written before append, and the
name uses the verified parent chain's installation identity. The nullable attribution column
on the Exhibit row is not that identity. Acceptance checks cover a kill before append, a
partial output, a referenced-path refusal, and local and imported signer identities.

The guarantees table uses the signing-chain identity, and the rollback check includes direct
checks of synchronous return and throw behavior. The
timeline no longer infers calendar duration from merge timestamps absent from the supplied
source contracts.

The maintainer settled two product questions: known non-reports
commit quietly, and a recognized report may anchor zero records. The later size-skip ruling
governs attachments over the limit before classification, including ordinary files.
The selection rules and acceptance checks distinguish automatic inspection from explicit
reading requests.

The draft specified diagnostic-only automatic size skips and pre-recognition failures.
The maintainer then chose a visible inspection-failure notice for the latter and later chose
a visible size-skip notice for the former. Automatic size skips use the verified parent's
signed size without checking the file's current bytes or claiming a checked format. A
within-limit signed report whose file grows beyond the limit shows the inspection-failure
notice.
Decision references and approval wording are aligned. Refusal checks assert the typed kind
and physical source line.

The design also requires bounded injected I/O, the existing Operator-name signing gate,
success-only encoding, a separate stored-list decode error, first-line recognition cases,
and an interleaving check for cleanup after the helper's rollback.

Later agent implementation choices remain open to veto; the approval records do not claim
the maintainer separately approved these technical requirements:

- Output persistence uses the platform table above. It replaces the earlier universal
  directory-flush requirement. Real anchoring must pass on Linux, macOS and Windows before
  the second step merges. Cut-point and reordered-operation checks retain the modeled
  persistence-before-signing requirement without claiming physical power-loss proof.
- The second step edits Database Admin orphan cleanup and export orchestration. Cleanup
  protects signed paths; export automatically restores missing rows from verified entries
  and matching output bytes only when parent and Derivation bind to the same verified owning
  chain and import lineage. A historical parent signer remains the naming identity, not the
  authority check. Export completes asynchronous recovery before its final synchronous
  row collection, snapshots, report-output checks and signed export append. The export entry
  must continue the bundled head at the next index, even when another write occurred during
  recovery. It does not lock out capture ingest, deletion,
  duplication or Trusted Time stamps for the whole preparation. Per-reading recovery still
  shares their slot. Failed recovery preserves existing form-specific refusals and reporting.
  Rollback and the 60-day removal retain both guards and their path resolution for existing
  readings.
- A record holds `similar`, added on 2026-12-30 before any list was signed. The accepted revision
  dropped Maigret's `is_similar`, so the list held a page of similar names as an account that was
  found. An agent made this change, and the maintainer approved the field on 2026-12-30.
- The 32 MB byte limit is 33,554,432 bytes, following the repository's file-size convention.
  The 25,000 limit counts kept records. Literal boundary checks pin both interpretations.
- Maigret requires nested `status.status` to equal `Claimed` on every recognized line;
  unexpected statuses refuse the whole report rather than becoming reported accounts.
  Decoy-field checks distinguish the mapped fields. Sherlock checks pin every known status
  and make its keep rule independent of HTTP response codes.
