# OSINT tool adapter

**Status:** Draft for maintainer review

Investigators can run open source intelligence (OSINT) tools outside Birdbrain. The proposed
adapter brings their structured results into the relevant Case as leads. An Operator can see
which tool produced a lead, inspect the original response, and decide whether to acquire the
underlying source through the normal Capture or Exhibit workflow.

Keep the adapter and Case integration in TypeScript. A tool can use Python, Rust, or any other
runtime that can produce a supported output format. Start with file import. Add an explicit
**Run tool** action only for integrations that meet the execution and Egress rules below.
Birdbrain distributes the adapters. The Operator manages tool and runtime installation.

## First release

Support one reviewed tool and one documented JSON output format. The Operator chooses the
adapter and a local file from an open Case. Birdbrain reads a regular file up to a byte limit,
validates its contents, and previews the leads and the data it would retain. Saving creates a
local run record and preserves the same bytes the Operator previewed. Canceling the preview
keeps the Case as it was. Import works under Direct, Proxy, and Tor because Birdbrain reads a
local file and makes no network request during import.

The first release needs no launcher, plugin installer, generic command field, model, or MCP
changes. Choose a tool that produces useful leads from public sources and supplies source
references in stable, machine-readable output. Keep the tool choice open until a real output
fixture shows that the workflow can preserve those references. The existing MCP interface
continues to expose Case reads under its own rules. See
[ADR-0038](../adr/0038-a-read-only-mcp-server-reads-a-case-from-a-separate-process.md).

## Adapter interface

A reviewed adapter declares its ID and revision, the tool and output versions it supports, and
the input and output shapes it accepts. Its parser takes the bounded output bytes and returns
normalized leads or a reason it could not interpret them. If the format contains no tool
version, the import records it as unknown or as supplied by the Operator. The parser uses the
selected, documented format and rejects ambiguous input. It performs no network access or
Case writes.

Each lead contains a short description, the value the tool returned, a source reference if the
tool supplied one, and a pointer into the saved response, such as a JSON array index and field
path. Birdbrain validates the normalized result. It shows returned text as text. Source
references appear as text until the Operator explicitly chooses to open or capture an allowed
HTTP or HTTPS address. Missing source references stay missing. A valid empty result says the
tool returned zero leads for that input. A failed import or run has a separate outcome.

The desktop main process owns the Case binding, validation limits, persistence, and cancellation.
The renderer requests an import or run by adapter ID and receives a preview or an outcome. For
app-launched runs, it supplies only adapter-defined input fields. The adapter translates them
to a fixed invocation. The launcher owns executable selection, environment, process lifetime,
and Egress checks. Start with a single adapter module and extract a shared adapter interface
when a second tool demonstrates where the implementations vary.

## Provenance and Case storage

Birdbrain stores a local run record associated with the originating Case and installation.
For an import, Birdbrain records when it received the file, the adapter revision, and the tool
version and its source. It labels any query, execution time, or Egress supplied by the
Operator as reported. Omitted fields remain unknown. The current Egress setting describes
Birdbrain's activity alone.

For app-launched tools, the record also stores the start and end times from the local clock,
the execution outcome, the supported tool version observed at launch, the input fields approved
for retention, and the Egress setting under which Birdbrain authorized the run. The record omits
full command lines, executable paths, environment variables, credentials, and proxy addresses.
The confirmation shows what goes to the tool and what stays on disk. An adapter is eligible
only if its input and output contract lets Birdbrain explain what will be retained.

Birdbrain keeps the exact JSON bytes it reads from the file or standard output in app-managed
local storage, under an app-assigned run ID. The review view lets the Operator inspect that
response as plain text and shows that it may contain sensitive values. Birdbrain keeps the
response and query out of diagnostic logs. The record stores the response byte count and
SHA-256 digest. Birdbrain can compare the saved bytes to that digest. A person who can edit
both can replace them together. The record shows what Birdbrain received and how it parsed those
bytes. Claims about the source and the collection process still need corroboration. The local
run times carry no Trusted Time.

The run record and response stay on this installation. The first release excludes them from
Shared Case sync, Case Archives, Evidence Packages, and MCP reads. The Operator can delete a
run and its stored response. Case deletion also removes its local runs. A restore or Case
replacement invalidates pending work and must never attach an old run to the replacement. The
UI discloses that a Case Archive cannot restore the run history.

Birdbrain publishes a successful run and its leads only after it has saved the response and
record. Before a launch, it records the attempt locally. An interrupted attempt becomes a
failed run on recovery and exposes no leads. A failed or canceled run keeps only a short
reason and its permitted record fields. Birdbrain cleans up incomplete response files and
never shows a partial result as a successful run. A retry creates a new run.

## Evidence and Operator review

A lead is a suggestion for the Operator to follow. It creates no Joint because Joints need
support grounded in Exhibit spans. If the Operator acquires a source, the existing Capture or
Exhibit workflow records that acquisition and attributes it to the Operator. A review or
acceptance of a lead alone cannot promote it into the evidence chain. The model-free
investigation flow keeps its existing source requirements. See
[Birdbrain's domain glossary](../../CONTEXT.md) and
[ADR-0039](../adr/0039-ai-analysis-is-an-opt-in-layer-over-a-model-free-base.md).

Use the local run record for provenance in this design. A new signed Manifest Entry would
require a separate decision on what Birdbrain attests, verifier compatibility, and release
order. The first release changes none of those contracts. See
[the evidence-affecting paths assessment](2026-07-31-evidence-affecting-paths-assessment.md).

## App-launched tools

Before Birdbrain runs a tool, the Operator selects a local executable or interpreter and
entry point supported by the reviewed adapter. The Operator authorizes each run from the Case
after seeing the selected values and the expected sites or providers that could receive them.
Restrict the first launcher to explicitly selected public sources or plain identifiers as
defined per adapter. Birdbrain passes only those inputs. It never hands the tool a Case
directory, stored Capture, Persona session, or signing key. The adapter cannot start a
follow-up run from a result.

Launch the approved executable without a shell, with fixed adapter-owned flags, validated
arguments, a private temporary working directory, and a reduced environment. The same Egress
and process controls apply to version checks if they execute tool code. Apply limits to run
time, output bytes, and lead count. Treat a timeout, cancellation, nonzero exit, oversized
response, or unsupported output as a failure with no leads. Keep standard error out of the
record and surface a bounded, safe message for the Operator. A separate process handles tool
crashes, but a process running under the Operator's account can still have that account's
access. Ship execution only on platforms where Birdbrain can end the whole run, including
child processes, and give the Operator a clear description of the tool's access.

### Egress

Offer networked execution in Direct only for the first launcher. Show Direct before the
Operator confirms and reuse the existing VPN warning before first contact where it applies.
The record captures the authorized Egress setting alone. Birdbrain serializes tool starts
and Egress changes. It checks Egress immediately before any invocation. When the Operator
requests a change away from Direct, Birdbrain refuses new starts, cancels active runs, and
finishes cleanup before applying the setting. If Birdbrain cannot establish that the processes
exited, it reports the failure and leaves the setting at Direct. See
[ADR-0032](../adr/0032-route-app-egress-but-do-not-disguise-the-browser.md).

Under Proxy or Tor, Birdbrain refuses to start the executable, even for a version probe.
Operators can still import a file they obtained separately. Enable a networked launcher under
Proxy or Tor only after a platform-specific implementation can prevent direct connections and
local DNS leaks for the whole process tree, including when the proxy is down. Proxy environment
variables can request routing. They cannot enforce it.

## Alternatives considered

- Embed a Python runtime or link tools into the desktop process. This ties Birdbrain releases
  to external dependencies and platform builds. The file and process interfaces let the
  Operator update a tool independently.
- Ship a generic command runner. Free-form arguments make it hard to describe tool behavior,
  validate what leaves the Case, or maintain an output parser. Review each supported adapter
  against a known format.
- Start with a networked tool launcher. That makes process cleanup and Egress enforcement
  prerequisites for trying the Case workflow. Import exercises parsing, review, and provenance
  before those platform dependencies enter the release.

## Acceptance checks

- Import a representative fixture from the supported tool. Confirm every displayed lead
  resolves to the saved response and the stored digest matches the exact bytes.
- Exercise a valid empty response, an unknown format, an oversized input, and output containing
  markup or a disallowed URL. Confirm each yields the expected result with zero network
  requests. A rejected import saves no leads.
- Cancel a preview and interrupt a save. Confirm no partial record is visible, temporary bytes
  are cleaned up, and the run cannot move to another Case during a switch or restore.
- Confirm deleting a run or its Case removes its local copy. Confirm Shared Case sync, Case
  Archives, Evidence Packages, and MCP reads omit it.
- Before enabling the launcher on a platform, exercise timeout, cancellation, shutdown,
  a child that outlives its parent, and changing Egress during a run. Under Proxy and Tor,
  assert that neither a version probe nor the run creates a process. Use local fixtures in
  automated tests so failures cannot send real Case inputs off the machine.

## Open decisions

- Which tool and output format give investigators a useful first import? Select one with a
  representative fixture and stable source references before implementation.
- What byte and lead limits fit typical output, and how much local history should Birdbrain
  retain per Case? Measure with the selected fixture before setting defaults.
- Does an in-app Direct runner justify its platform-specific lifecycle work after investigators
  try file import? Proxy and Tor support require a separate design and proof.
