# Tool reports are read by adapters in the repository and anchored as transforms

**Status:** Accepted

**Date:** 2026-11-28

This record states rulings the maintainer made in an interactive design session on 2026-11-28,
while the [OSINT tool adapter design](../specs/2026-11-28-osint-tool-adapter-design.md) was
tested against the decision records. The maintainer chose some directly and accepted the
recommended answer on the rest. The design's "Decisions taken" lists them. The maintainer
accepted this record in the same session, and
[#2299](https://github.com/thebristolsound/birdbrain/issues/2299) records the decisions.
Rulings 1 and 7 were clarified during the reviews of #2300. The maintainer approved the
no-network contract and author-only anchoring rule on 2026-11-29. Later reviews refined the
static checks and code-review requirements, recorded separately below as implementation
guidance. Ruling 1 retains its approved wording. The
[approval record](https://github.com/thebristolsound/birdbrain/issues/2299#issuecomment-7261730702)
names the author-only anchoring rule and the corrections listed in that comment. Later
recorder requirements in the design are agent review corrections, not additional approvals
recorded by that comment.
The maintainer approved rulings 9 and 10 on 2026-11-29 in the
[product-ruling record](https://github.com/thebristolsound/birdbrain/issues/2299#issuecomment-7263596197).
Ruling 11 is recorded in the later
[inspection-failure choice](https://github.com/thebristolsound/birdbrain/issues/2299#issuecomment-7264219866).
Ruling 12 is recorded in the
[size-skip choice](https://github.com/thebristolsound/birdbrain/issues/2299#issuecomment-7265114356).
The reviews also corrected the account of ADR-0024 in ruling 3, the unbuilt analysis rule in
the considered options, and the Case Archive exposure in the consequences. These corrections
describe the existing decisions and code the design relies on.
On 2026-12-30 the rulings on reading and anchoring a report were built under #2299. A Capture made
from a report's list does not record the report yet. These readings are the first use of the `transform:<name>`
Derivation that [ADR-0023](0023-exhibits-are-the-unit-of-evidence.md) admits.

## Context

Investigators run OSINT tools such as Maigret and Sherlock outside Birdbrain. Each writes a
report file in its own format. The Operator can pool that file and paste its addresses today,
but nothing records what the tool reported, and a Capture queued from a pasted list has no tie
to the report.

The repository's Maltego research found that a Maltego Transform is a module with a declared
input and output, and that Maltego documents no stored record of what produced a result.
ADR-0023 answered the second finding in August: a transform's output is a Derived File with its
own `derivation` Manifest Entry. No transform has used that entry.

Three drafts of the design came before this record. The first kept reports in a store of their
own. The second read one tool's file and anchored nothing. A review then recommended replacing
the reader with a change to the paste box, and the maintainer turned that down: the purpose is
an interface that supports adapters for third-party tools.

## Decision

1. **An adapter in this repository reads a tool report.** Adapters live in one package behind
   one entry point. A caller passes a file's bytes and gets records or a refusal. The package
   may not import Node's network, file, or process modules, or call the global network
   functions.
   Birdbrain loads no adapter at run time and starts no tool.
2. **A report is read whole or refused.** Exactly one adapter must read every line. A file
   that fits none, fits more than one, or holds one bad line yields no records.
3. **The records are anchored when the report becomes an Exhibit.** At commit, if one adapter
   reads the file, Birdbrain writes the records as a Derived File and appends a `derivation`
   entry, without being asked. A pooled report gets a preview that stores nothing.
   [ADR-0024](0024-a-staging-pool-outside-the-chain.md) would allow a pooled Derived File, and
   this design does not use one.
4. **The Derivation is named `transform:<adapter id>.v<version>`.** A corrected adapter can
   add a reading of one Exhibit under its new version, and only when the Operator asks.
   Birdbrain never sweeps a Case to re-read its reports.
5. **The writer names the Exhibit by a confirmed id.** It follows
   [ADR-0059](0059-a-signed-entry-names-an-exhibit-only-by-a-confirmed-id.md) and writes nothing
   where it has none.
6. **A committed report is an ordinary Exhibit.** Analysis may read it. The fitting Source
   Class is "commercial or aggregator report," and the Operator sets it.
7. **In a Shared Case, only the installation that authored an Exhibit anchors a reading of
   it.** The committing installation anchors without being asked, and that reading syncs to
   every member. Birdbrain never reads a received Exhibit on its own, and no other member can
   anchor a reading of it. A `derivation` entry signed by a member who did not author the
   Exhibit reaches every member with its file and with no Derived File row, and an Evidence
   Package those members export then fails verification. The thumbnail backfill already
   follows this rule. A member can still preview a received report, which stores nothing.
8. **The tool's own version is not recorded.** The reports do not state it, and Birdbrain does
   not ask the Operator for it. The entry's tool version is the Birdbrain build.
9. **Known non-reports commit quietly, subject to ruling 12.** Automatic reading skips
   non-reports, including PDFs and photos. It warns when it recognizes a report but cannot
   record it. Ruling 12 governs attachment Exhibits over the limit before format recognition,
   including ordinary large files. It does not change the kind-based skip for PDFs and photos.
10. **A recognized report may have zero kept records.** A valid Sherlock CSV with no claimed
    accounts anchors a zero-record reading. Maigret's blank output remains refused under
    the existing empty-file rule.
11. **A failure before attachment report classification is visible.** When automatic report
    inspection of a committed attachment fails because of a missing file, changed bytes,
    or invalid Case records, the commit result shows "File committed; automatic report reading
    could not be checked". The file remains committed.
12. **An attachment over the report limit shows a size-skip notice.** If a committed attachment
    exceeds the 32 MB report-reading limit, its successful commit shows "File committed; too
    large for automatic report reading". The attachment remains committed.

## Implementation guidance from later reviews

The agent proposed a narrower import allowlist for the implementation: production files
import only their own package's production files. Static checks constrain imports and known
global network functions. Code review rejects computed global access, dynamic code execution,
and other parsing side effects. This guidance is separate from the accepted rulings above
and remains open to the maintainer's veto.

Unsigned row recovery must preserve ruling 7's owning-chain boundary. Parent and Derivation
must bind to the same verified owning chain and import lineage. A local Case Archive import
allows this installation to sign and recover a reading of a historical parent's entry.
The original signer remains the output-name identity, not the authority check. Matching
bytes cannot restore another member's rejected reading across that ownership boundary.
Export finishes asynchronous recovery before its final synchronous row collection, chain
snapshots, tool-report checks, package construction and signed export append. The export entry
must continue the bundled head at the next index. It must not hold the shared write slot
through all Capture verification
or screenshot burn-in. Recovery failures retain existing form-specific refusals and failure
reporting; an Evidence Package can still refuse an unreadable anchored file.

## Considered options

- **Adapters that outside parties install.** The published architecture page already says
  Birdbrain runs no third-party code at run time, and that a plugin surface raises signing,
  sandbox, and evidence questions to settle first. The package's bytes-in contract is shaped
  so that surface can open later.
- **Running the tool from the app,** as a Maltego Local Transform does. Nothing enforces the
  Egress on a child process, so it needs its own design.
- **A preview with nothing anchored.** It edits less of the evidence path and leaves no record
  of what a tool reported.
- **Anchoring on request.** An Operator who never asks leaves no record, which is what
  anchoring is for.
- **Withholding a report from analysis by default.** The
  [investigation engine design](../specs/2026-10-02-case-investigation-engine-design.md) marks
  a Joint weak when it rests on commercial or unclassified support alone. No code applies
  that rule yet.
- **Reading every report again when an adapter changes.**
  [ADR-0044](0044-case-search-indexes-are-rebuildable-caches-outside-the-manifest.md) turned
  down the same cost for search: every reprocess would write Manifest Entries.

## Consequences

- The work is evidence-affecting. The package and the writer join the blocking list of the
  evidence-affecting paths assessment in the pull request that adds them.
- A `derivation` entry is permanent. Removing the feature later leaves its entries in their
  Cases. Their packages keep verifying while the signed output files remain available.
  Rollback or removal must retain signed-output cleanup protection, unsigned missing-row
  recovery before export, and their path resolution. These preserve existing readings without
  needing an adapter or signing a new entry.
- Committing a report widens who can read it. It can ship in an Evidence Package, it syncs to
  every member of a Shared Case, and the read-only MCP server exposes it. A pooled report
  travels only in a Case Archive and, by opt-in, in a Working Copy.
- A received report that its author's installation never read, such as one committed before
  this feature, has no anchored reading until its author asks for one.
- An adapter's defect cannot be corrected in place. The first reading stays in the chain
  beside the corrected one.
- `CONTEXT.md` gains no term. When the work ships, the Derived File entry's examples gain a
  tool report's records, and the architecture page names the package among its extension
  points.
