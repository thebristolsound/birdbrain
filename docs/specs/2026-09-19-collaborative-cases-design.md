# Shared Cases: peer-to-peer collaboration design

Date: 2026-09-19
Status: design, not implemented. Nothing below ships today.
Companion: [Shared Case members UI design brief](2026-09-19-shared-case-members-ui-brief.md)
holds the designer-facing surface list. This document is the engineering contract.
Decisions come from a grilling session with the maintainer on 2026-09-19; every
recommendation was accepted. On 2026-10-10 the maintainer approved an amendment that adds the
investigation records to the working layer ("Working-layer rows").

## Problem

Birdbrain is single-user. One installation owns one signing key, one Manifest per Case, and one
SQLite database. Two investigators working one Case today exchange Case Archives by hand, and
the import path (`src/main/services/caseArchive.ts`) rebuilds the Case under the importer's key
with an `import` boundary entry. That works for a handoff and fails for ongoing work: every
exchange is a full package, nothing merges, and the second investigator's later Captures never
reach the first.

The target user is 2–5 trusted peers (civil-society investigators, ADR-0029) who will not run
a server, will not create accounts, and may be behind carrier-grade NAT. The maintainer's hard
constraint: joining a Shared Case is one paste and one click, with nothing installed beyond
Birdbrain.

## Constraints

- **Evidence semantics are unchanged.** Every mechanism in `CONTEXT.md` "Provenance and
  integrity" (Manifest, Entry Hash, Content Hash, Trusted Time, Integrity Status) applies to a
  Shared Case exactly as to a single-user Case. A member's Manifest is append-only, signed by
  that member's installation key, and never rewritten by anyone.
- **Privacy: no third party holds Case content.** Peers connect to each other. A relay may carry
  encrypted bytes when hole-punching fails; it learns which nodes connected, when, and how much,
  never Case content.
- **Painless setup.** No account, no terminal, no port forwarding, no VPN. Tailscale is neither
  required nor detected in v1.
- **Blocking-tier paths.** Manifest schemas (`src/shared/schemas.ts`), verify-core
  (`src/shared/verify/`), export, and the standalone verifier (`src/verifier/`) are on the
  evidence path. The verifier must learn every new entry type and ship in a release before any
  build writes one (ADR-0023, same rule).

## Decisions

| #   | Decision                              | Chosen                                                                                                                                      |
| --- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Data model                            | Each member keeps its own signed chain. A Shared Case is the set of member chains plus `merge` entries that reference other members' heads. |
| 2   | Transport                             | Iroh (`@number0/iroh`, new dependency, approved) behind a transport interface. n0 public relays by default; `relayUrl` setting for self-host. |
| 3   | Team size                             | 2–5 peers. Every peer holds a full replica: all member chains, all Exhibit bytes.                                                            |
| 4   | Roles                                 | One Owner (creator) who invites and revokes. Every other member writes. No read-only role in v1.                                             |
| 5   | Invite                                | One-way invite string from the Owner; joiner pastes; Owner approves in-app. Single use, 24-hour expiry, Owner must be online.                |
| 6   | Member identity                       | Member = installation (existing RSA signing key, `src/main/services/signingKey.ts`). Display name from `operatorName`.                       |
| 7   | Exhibit Number                        | `<Member Code>-<sequence>`. Sequence is per member. Prefix hidden in the app when the Case has one member; always shown in exports.           |
| 8   | Member Code                           | Assigned by the Owner at approval, defaults to `operatorName` initials, one to three characters from `[A-Z0-9]`, unique within the Case, recorded in the `member-add` entry. |
| 9   | Working layer (notes, tags, annotations) | Per-author rows, synced append-only with tombstones. No CRDT. Tags merge by name for display.                                            |
| 10  | Deletion and exclusion                | Only the author writes `deletion` for their Exhibit. The Owner writes `exclude`, which exports honor and list.                              |
| 11  | Revocation                            | `member-revoke` entry. Peers stop syncing with the member. The member keeps its replica; the UI says so.                                    |
| 12  | At-rest encryption                    | None added. Full-disk encryption stays the documented prerequisite. Transport encryption only.                                              |
| 13  | Sync trigger                          | Automatic while the app is open and a peer is reachable, plus **Sync now**. Pull-only.                                                       |
| 14  | `merge` granularity                   | One entry per sync session that leaves new remote work unmerged. Receipts alone get none (Sync session, step 6; amended 2026-12-29, #2769). |
| 15  | Trusted Time on receipt               | The receiver submits the `merge` entry's Entry Hash to its TSA. On by default when a TSA is configured.                                      |
| 16  | Share granularity                     | Whole Case. Partial sharing is an Evidence Package export, which exists.                                                                     |
| 17  | Local-only state                      | Staging Pool, Selectors, to-do items, and TSA settings do not sync.                                                                          |
| 18  | Owner loss                            | Any member can create a new Case from their replica (import path, lineage entry). `owner-transfer` is phase 2.                              |

Rejected: a shared mutable database with a coordinator (one party can rewrite history; needs a
server); CRDT for the evidence layer (evidence is append-only facts, conflicts cannot occur);
last-writer-wins for notes (silent loss); Tailscale as a requirement (three steps and an account
outside the app); Elasticsearch as a sync backbone (plaintext leaves the device; with full
replicas any peer's FTS5 index already covers the Case).

## Architecture

Three layers, each with its own consistency model.

**Evidence layer.** Member chains and Exhibit bytes. Append-only, signed, content-addressed.
Conflict-free by construction: two members capturing at the same instant produce two entries in
two chains, each with its own Member Code and sequence. Nothing coordinates.

**Working layer.** Notes, tags, tag applications, annotations. Each row belongs to one author
installation and only that installation edits it. Sync ships the author's rows newer than the
peer's last-seen version, with tombstones for deletes. Two authors never write one row, so
"last write wins" is a statement about one author's own devices and loses nothing.

**Transport layer.** Iroh QUIC connections between installations, authenticated at two levels:
Iroh's node key encrypts and authenticates the connection, and a challenge signed with the
Birdbrain signing key proves the peer is the member the `member-add` entry named. The Iroh node
id is recorded in `member-add` so a stolen invite cannot be replayed from another node without
also holding the signing key.

### Case directory

Today `<storageRoot>/<caseId>/` holds Exhibit files and `manifest.jsonl`. A Shared Case adds:

- `manifest.<installationId>.jsonl` for each remote member, byte-for-byte as received. The local
  chain stays `manifest.jsonl`.
- `members.json`, a cache of the member roster derived from `member-add` and `member-revoke`
  entries in the Owner's chain. Derived, never authoritative; rebuilt from the chain.
- `sync-state.json`: per-peer last-seen chain heads and working-layer versions. Local, not
  evidence.

Remote Exhibit bytes land at the storage-root-relative `path` their entry names, under the same
`caseId` (the joiner adopts the Owner's `caseId`). The receiver hashes every file on arrival and
refuses a mismatch against the entry's `contentHash` before the file is visible.

### Manifest entries

`MANIFEST_SCHEMA_VERSION` becomes 4. Four new entry types, each carrying the standard chain
fields (`caseId`, `timestamp`, `operatorId`, `operatorName`, `toolVersion`, `index`,
`prevHash`, `schemaVersion` pinned to 4, `signature`, `entryHash`) and `.strict()` like every
schema-3 entry:

- `member-add`: `memberInstallationId`, `memberPublicKeyPem`, `memberCode`,
  `memberOperatorName`, `nodeId`, `role` (`owner` | `member`). Only the Owner writes it. The
  first one, written when the Case becomes shared, names the Owner itself and fixes the
  Owner's Member Code.
- `member-revoke`: `memberInstallationId`. Only the Owner writes it.
- `merge`: `heads`, an array of `{ installationId, index, entryHash, entriesReceived }`, one
  per remote member whose chain moved past the head the writer last named. Any member writes it.
- `exclude`: `exhibitId`, `authorInstallationId`, optional `reason`. Only the Owner writes it.
  Exports keep the Exhibit's entry and list the exclusion; they do not omit it.

Two existing entries change:

- `exhibit` gains optional `memberCode`. Absent means "the chain's own writer," which keeps
  every schema-3 entry valid and gives single-member Cases the same rule as shared ones. The
  `exhibitNumber` integer stays and becomes the per-member sequence.
- `timestamp` gains a second subject form. Today it binds a Content Hash; the `merge` stamp
  binds an Entry Hash. The schema carries `subject: 'content' | 'entry'`, defaulting to
  `content` when absent so schema-2 and schema-3 tokens parse unchanged.

The "verifier too old" outcome ADR-0023 introduced covers the release gap: a schema-3 verifier
meeting a schema-4 entry reports that, not a broken chain.

### Verification

`verifyManifestChainText` (`src/shared/verify/manifestChain.ts`) is unchanged for a single
chain: it verifies one chain against one key, switching at `import` boundaries. Shared-Case
verification is a layer above it, `verifySharedCase`, in the same module tree:

1. Verify the Owner's chain. Collect the member roster from `member-add` and `member-revoke`
   entries in chain order.
2. Verify each remote member's chain with the public key its `member-add` entry carries. An
   entry written after that member's `member-revoke` is reported, not accepted.
3. For every `merge` entry in every chain, check that each referenced `(installationId,
   index, entryHash)` exists in that member's chain. A `merge` naming a head that is absent or
   differs is a distinct non-pass outcome, `merge-head-mismatch`.
4. Resolve every `exhibit` entry's citation as `<memberCode>-<exhibitNumber>`, taking the code
   from the entry or, when absent, from the chain writer's `member-add`. A Case with no
   `member-add` entries has one member and no prefix.

What this proves: each member's chain was not edited without that member's key; each member's
`merge` entries name chain states that exist; an Exhibit citation resolves to exactly one entry.
What it does not prove: that a member's key was not misused by whoever holds that machine, or
that a member's TSA is honest. The `SECURITY.md` statement about the Operator holding the key
applies per member.

The standalone verifier (`src/verifier/cli.ts`) learns the same walk. Evidence Package export
(`src/main/services/export.ts`) ships every member chain and every `member-add` public key, and
the Certification is signed by the exporting member.

### Invite and join

The invite string is `bbinvite1` followed by base32 without padding (RFC 4648, section 6
alphabet) of a CBOR map: the Owner's transport ticket, which names the Owner's node id and relay
URL and never a direct address, `caseId`, Owner `operatorName`, a 16-byte one-time secret, and an
expiry timestamp. Ruling 74 of 2026-10-10 removed the direct addresses: a ticket built from the
endpoint's own address list gives every interface address to anyone who reads the string
([anonymous-team sync spike](2026-10-10-anonymous-team-sync-spike.md)). It is shown as text and as
a QR code.

1. The joiner pastes the string. Its app dials the Owner's node over Iroh.
2. The joiner sends `join`: the secret, its public key PEM, `installationId`, `operatorName`,
   its own ticket, and a signature over `secret || ownerNodeId` made with its signing key, taken
   over a SHA-256 digest that also binds a purpose string, the `caseId`, and the joiner's
   `installationId`, as the sync `hello` proof is.
3. The Owner checks the secret (unused, unexpired), verifies the signature against the offered
   key, and shows the approval dialog with the key fingerprint (SHA-256 over the DER public key,
   first 32 hex characters in groups of four) and a Member Code field.
4. On approve, the Owner writes `member-add`, then sends `welcome`: the Owner's public key, the
   `caseId`, Case name, and the current roster. The joiner creates the Case locally under that
   `caseId` and starts a sync session.

The secret is single use and expires after 24 hours; the Owner discards it on either. A declined
join writes nothing.

### Sync session

Pull-only, over one Iroh bidirectional stream per session, messages CBOR-encoded:

1. `hello`: `caseId`, `installationId`, a 32-byte challenge. Each side signs the other's
   challenge with its signing key and verifies against the roster. The signed digest names the
   Case, the signer and the side it signs as, so an answer one member gave as a listener cannot be
   passed off as that member's dialer proof in another session. A peer not in the roster, or
   revoked, gets `bye` and the connection closes. Each side also sends its current transport
   ticket. The other side keeps it only after the sender's proof verifies, and only when the
   ticket, and the connection the transport authenticated, name the node the member's signed
   `member-add` records. A ticket names the relay its node started on, so a member whose relay
   changed is reachable again after its next session with each peer (#1809, maintainer ruling
   2026-10-19).
2. `heads`: for each member chain the sender holds, `{ installationId, index, entryHash }`.
3. `entries`: the requester asks for `(installationId, fromIndex)` and receives the entries as
   raw lines. The receiver parses each with `ManifestEntrySchema`, verifies the chain segment
   against the member's key, and appends to `manifest.<installationId>.jsonl` only when the
   segment continues its stored head.
4. `blobs`: the requester lists Content Hashes it lacks for entries it now holds; the sender
   streams each file. The receiver hashes on arrival and rejects a mismatch.
5. `rows`: working-layer rows for `(authorInstallationId, sinceVersion)`, applied only when
   `authorInstallationId` matches the connected peer's installation or a member the peer holds
   rows for (transitive sync lets two peers exchange a third's rows; each row still carries
   its author's signature over its canonical JSON, checked on apply).
6. When a stored chain holds an entry past the head the receiver last named, the receiver writes
   `merge` to its own chain and, when a TSA is configured, queues the `merge` Entry Hash for a
   `timestamp` entry with `subject: 'entry'`. Entries that only record a receipt, a `merge` or the
   stamp over one, do not make a `merge` due, or the members would answer each other's receipts
   for as long as two copies are open (#2769). The next `merge` names them. Before `member-revoke`,
   the Owner writes a `merge` for whatever it stores of that member's chain and has not named,
   because verification accepts a revoked member's chain only to the head the Owner named.

Every peer runs the session against every member in good standing at app start, every 60 seconds
while the app is open, and on **Sync now**. A member that does not answer is dialed again at the
next tick, a transport that failed to start is started again then, and one Case's sessions run one
after another. Because nothing is pushed, a malicious peer can only offer entries; the receiver's
signature and hash checks decide what is stored.

### Working-layer rows

`notes`, `annotations`, `tags`, and tag applications gain `author_installation_id` (null means
local, treated as the local installation), `version` (monotonic per author), `deleted_at`, and
`row_signature`. The local installation signs its own rows on write. Remote rows are inserted
only with a valid signature from a roster member and a version above the stored one.

Tag display merges by `name`; the merged chip lists each author on hover. Tag color is the
earliest-created author's, by `created_at`, with ties broken by `installationId`.

**Rows on a deleted Capture** (ruling of 21 October 2026, #1877). A copy never changes or removes
another member's signed row. When a Capture of a Shared Case is deleted, by its author or by a copy
applying the author's `deletion`, the copy tombstones its own annotation layer, pins and tag
applications on that Capture. It leaves every other member's row, and every note's link to the
Capture, as signed. That includes this copy's own notes: before schema version 41 the delete
cleared their link, and since then they keep it, shown as a deleted Capture. The copy records the
deleted Capture's id and Case in a local table that never syncs. Through that record the kept rows
still name their Case: the copy hides them with the Capture, still serves them onward under their
authors' signatures, and changes them only when each author's later write arrives. A copy that
never held the Capture records the deletion from the author's chain before it asks for rows.
The id stays dead: no other chain's `capture` or `exhibit`
entry removes the record or lands a row under the id, so the kept rows never show on another page.
Entry acceptance has no rule across chains, so a copy cannot tell an author's entries from a
member's copy of the author's id. A member who signs a `capture` and a `deletion` of another
author's live id therefore keeps that Capture off every copy that has not landed it yet, in this
Case or in another Shared Case that copy belongs to. That window is the one in which a member can
already claim the id first, with the Capture's own files. Since schema version 41 no foreign key
checks the Capture or Exhibit that a note, annotation layer, pin or tag application names. The
receiver checks it as each row is applied instead, so a received row on a Capture the copy neither
holds nor records still rolls back the session's rows, and the next session retries. A legacy html
Capture has no chain entry, and a Capture this copy imported has its entry before the chain's
`import`, where members do not read. Neither reaches another member, so deleting one removes this
copy's own rows on it instead of tombstoning them: no peer could place a tombstone on it. This copy
still records the deletion, which never leaves it, so the id stays dead here, in every Case of this
copy. An imported Capture usually keeps its id from the copy that exported the archive, so if this
copy later receives that Capture through a Shared Case, it refuses the Capture and every row that
names it until this Case is deleted. A row that names such
a Capture still travels, among them a note that keeps its link, and a member that never held the
Capture rolls back that session's rows, as above. A Case Archive
carries neither the deleted Capture nor a note's link to it: the export writes that link empty, as
every archive before schema version 41 did, so a release at schema version 40 still imports the
archive. The import clears any link to a Capture the archive does not carry, so no
imported note's link names a Capture of another Case or one that no copy holds or records. The
note's anchor and Mentions keep a target the archive does not carry, under a new id the import gives
it, so they show it as missing and never name a row of another Case (#690). The exception is a
Capture whose row was deleted in Settings > Database: the archive still carries its Exhibit, so the
anchor and Mentions take the id the import gives that Exhibit. A Withheld from analysis flag takes
the same id as the notes in both cases, so it still covers them (#1827). The Exhibit's id is one no
other Case holds at the import. While this copy holds that Exhibit, no later import brings a Capture
under its id: the import looks for a Capture's id among the Exhibits as well as the Captures, so an
archive of the same Case from before Birdbrain recorded Exhibits brings the Capture under a new id.
In a Case nobody shared, deleting a Capture removes the rows on it and clears the links of that
Case's notes, as before; a note of a Shared Case that links to it from another Case keeps its link.

**Rows written before signing** (rulings of 21 and 22 October 2026, #1910). A row this copy wrote
before it signed rows on write has no signature, so no session offers it, and nothing records who
wrote it. A Case Archive of any schema carries its exporter's own rows with no author, and with no
signature when the exporter wrote them before signing, so on import they read as this copy's
unsigned rows; the demo Case every installation seeds arrives this way. When the Owner first shares
a Case, the transaction that sets `shared_at` and writes the Owner's roster row from its
`member-add` also signs under the Owner's key each such row of the Case that is provably the
Owner's, by the rules below, the way a new write is signed, each at its own new version above the
high-water mark. A member's first sync then receives them. Rows of other authors, rows already
signed (including one whose signature no longer verifies) and the rows of a Case nobody shared stay
as they are, and a later invite signs nothing. A failure rolls the signatures, the roster row and
the `member-add` back together. The invite that repairs a share whose row write never landed signs
the rows too.

The first share never signs an older tag. Tags are global, so the writer of an unsigned tag cannot
be known, and a tag an archive brought keeps its id on every copy that imported it: the demo Case's
tag "nightjar" has one id on every installation, and a copy signed under one Owner's key would land
beside a member's own row of that id and roll back every session. A tag application is signed at the
first share only when its tag and its note or Exhibit both reach members, so an older application of
an older tag stays local. Older notes, annotation layers and pins are signed only when provably the
Owner's. In a Case whose chain holds no `import`, the share signs those that need a Capture or
Exhibit a member's copy can hold, and notes that link no Capture. In a Case whose chain holds an
`import` at any depth, a row with no author cannot be told from the exporter's, so the share signs
only the rows that need a Capture or Exhibit this copy created after the import, and notes with no
such link stay unsigned. That holds for an archive this installation exported too: the archive
header that names the exporter is unsigned, and the chain does not cover the rows, so nothing the
import records proves the rows are the Owner's. In either Case, a row that needs a Capture or
Exhibit no member can hold stays local: an annotation layer, pin or tag application on a legacy html
Capture or on one whose entry sits before the chain's `import`, a note that links such a Capture,
and a tag application on that note. A tag application whose note or tag does not arrive with it
stays local: one whose note or tag stays unsigned under these rules, or this copy's signed row whose
signature no longer verifies, because an archive import keeps a signature made over the source Case
and deleting a Capture from a Case nobody shared clears a note's link without re-signing it. A
member's copy refuses each of these rows, and an application that lands without its note or tag
fails the deferred key, so signed, any of them would roll back every member's session rows, as
above.

The import itself signs one kind of tag: a tag of this copy's own that it gives a new id, because
the archived signature covers the old id and no other copy holds the new one. A tag with no author
gets a new id when its own is taken on this copy, and always when it is deleted. A live tag of
another member merges into that member's live tag of the same name. When there is none and the
archived id is taken, because that member has since deleted or renamed the tag or because this copy
is that member's, the tag becomes this copy's own: it merges into this copy's live tag of that name,
or takes a new id and this copy's signature. Kept under its author with a new id, it could never
reach another member, because only that author can sign it, and an application of it in a Shared Case
would fail the deferred key at every session. Whoever applied the tag in the archive stays the
author of that application. When one author applied both of two joined tags to the same record and
took one of them off, the live application stays.

A Case whose chain holds an `archive-export` at any depth signs no older row at the first share.
Before sync, a teammate collaborated by importing the Owner's archive, and an import keeps each row
id the importing copy does not already hold, so the teammate may hold any older row of the Case
under its id. A signed copy of that row would reach the teammate beside its own and roll back every
session, new rows included. A chain line that does not parse as an entry may be a damaged `import`
or `archive-export`, so a chain with one signs no older row either.

The rows left local stay local only until the Owner writes on one: an edit, a tombstone, or a new
tag application on such a note signs the row with no such check, and the member's session rolls back
as for any new write on a Capture no member can hold. Later writes on an older tag keep the
behaviour from before #1910. A new application of an older tag in a Shared Case is signed at write
and offered while its tag is not, so a member's copy that holds no tag of that id refuses the rows
of each session at the deferred key until the tag reaches it; a copy that seeded the demo Case holds
"nightjar" under its id and takes such an application. Renaming, recolouring or deleting the tag
signs it, as any write of this copy's own row is signed, and the member's next session receives the
tag and succeeds. Merging it into another tag moves its applications onto that tag; when that tag is
also older and unsigned, the member's sessions keep failing until it is renamed, recoloured or
deleted. The same write on a tag a member holds under its id, "nightjar"
among them, lands beside that member's own row and rolls back that member's sessions. The share
refuses a live own row on a Capture recorded as deleted, a state the app's writers cannot reach
before a first share, and signs a tombstone there, as for a new write. Signing a note changes its
row, so the Case revision counter advances and the change log gains one row per note signed, which
may mark investigation runs stale; leaving the signature columns out of that trigger needs a schema
migration. The share signs the whole backlog in one transaction on the main process, one RSA
signature per row, about a second per thousand rows as measured in review, and the app waits for
it on the first invite.

The investigation records join the working layer under an amendment the maintainer approved on
2026-10-10. It is E23 in the
[Case investigation engine plan](https://github.com/thebristolsound/birdbrain/blob/3732deda582651e2e6f6a7b4ddeb757d9ce83d86/docs/plans/2026-10-10-case-investigation-engine.md), whose E1
defines the tables, whose E2 defines each table's key and the head rule used below, and whose E3
defines the Case revision triggers.

1. **Rows.** Ten tables join the working layer: `subjects`, `joints`, `joint_spans`,
   `subject_spans`, `joint_decisions`, `span_decisions`, `source_class_marks`, `copy_marks`,
   `withheld_flags`, and `own_identifiers`. They carry the same four columns, the same signing over
   canonical JSON, and the same rule that remote rows are inserted only with a roster member's
   valid signature and a version above the stored one. Within one author's rows the `rows` step
   sends Subjects, then Joints, then spans, then decisions. That order holds nothing across
   authors, because the step pulls each author's rows by `(authorInstallationId, sinceVersion)`
   (Sync session, step 5): member B's decision on member A's Joint can arrive before A's Joint
   row, and `joint_decisions.joint_id` would refuse it. The receiver therefore applies every row
   one session receives in one transaction with SQLite's `defer_foreign_keys` pragma on, so each
   foreign key is checked at commit, after the Joint has arrived. A peer that holds B's decision
   also holds A's Joint, because its own insert passed the same check; a session that ends without
   the referenced row rolls back, and the next session retries.
2. **When a Joint syncs.** A Joint, the Subjects it names, and its spans sync once any member's
   head decision on it is `accept`. Until then they stay with the member whose run proposed them.
   A reject of a Joint that has not synced stays local, and syncs once another member accepts a
   Joint with the same `identity_hash`; the Joint then reads as contested. A same-name span syncs
   only with the Joint its choice started; a `none` choice stays local. A held-back row keeps the
   version it took at write time, and each peer's cursor for that author passes that version once
   the author syncs any later row, so the author's installation gives a held-back row a fresh
   per-author version, and signs it again, when it becomes eligible.
3. **Subject identity across members.** A document Subject is bound to its Exhibit and an
   identifier Subject to its kind, platform, and comparison key. Subjects with the same binding
   read as one Subject, and `identity_hash` uses bindings in place of row ids, so two members'
   proposals of one Joint match. Person, pseudonym, and other unbound Subjects never combine.
4. **Decisions** sync attributed to their author, and so do adds and dismisses. Each member's
   current decision on a Joint or span is their own head row, found through `replaces`; members
   who disagree leave the Joint contested, and a dismiss by another member shows beside a span
   this installation counts.
5. **Withheld from analysis** syncs per holder, and a NULL holder means the row's author. An
   installation withholds an Exhibit while any holder's head is `set`. A member clears only their
   own flag, and an Owner clears a revoked member's flag with a row the Owner authors.
6. **Own Identifiers** sync per holder, as flags do: their kind, platform, stored value, holder,
   and the marking member's Member Code. `persona_id`, and with it the Persona's label and notes,
   never syncs. Each installation normalizes the stored value with its own rule version. A member
   removes only their own entries, and an Owner removes a revoked member's entries with a row the
   Owner authors. The 2026-10-10 approval rules #543 for this case.
7. **Source Class and copy marks** sync with their `replaces` lists. Heads with different values
   read as a conflict until a member writes a row replacing them.
8. **Never synced:** investigation run records and their child tables (they list what this
   installation read and, later, what it sent to a provider), `case_revisions`, and
   `case_change_log`, beside the local-only state in decision 17. A synced decision carries its
   basis run's start time and proposal hash, so lineage survives without the run record.
9. **The Case revision.** A received row fires the same triggers as a local one, so it advances the
   counter and invalidates a running investigation run. Received Manifest entries move this
   installation's Manifest head only when the session writes its `merge` entry (Sync session,
   step 6); before then, the Case revision triggers on `exhibits` (plan E3) move the counter when
   a received Exhibit's row lands.
10. **Decisions received on this installation's proposals.** ADR-0042's rule excepts any decision
    on a run's own proposals, so a decision another member makes on them, received by sync, leaves
    the run current.

### Database

One schema migration (`pnpm db:migration:new shared-cases`):

- `case_members` (`case_id`, `installation_id`, `public_key_pem`, `member_code`,
  `operator_name`, `node_id`, `role`, `added_at_index`, `revoked_at_index`). Cache of the chain.
- `exhibits.member_code TEXT NULL`, `exhibits.author_installation_id TEXT NULL`; the unique
  constraint becomes `(case_id, author_installation_id, exhibit_number)`. Existing rows keep
  null in both, meaning "this installation."
- Working-layer columns as above.
- `cases.shared_at TEXT NULL`, `cases.owner_installation_id TEXT NULL`.

No data is rewritten. Prefix display is a read-time rule.

### IPC

New channels under a `sharing:` domain in `src/shared/ipc.ts`: `sharing:createInvite`,
`sharing:cancelInvite`, `sharing:join`, `sharing:approveJoin`, `sharing:declineJoin`,
`sharing:revoke`, `sharing:excludeExhibit`, `sharing:syncNow`, `sharing:getMembers`,
`sharing:getSyncState`, `sharing:setRelayUrl`, `sharing:isAvailable`. Progress and state
events follow the pattern `cases:exportArchive` uses.

### Transport interface

`src/main/services/sharing/transport.ts` defines `Transport` with `listen`, `dial(ticket)`,
`openStream`, and `close`. `IrohTransport` implements it over `@number0/iroh`. Tests use
`MemoryTransport`, an in-process pair, so the sync protocol and verify code run in the unit
suite without native code. Adding Tailscale or LAN later is a second implementation.

### Platform gate

`@number0/iroh` 1.1.0 ships prebuilt binaries as per-platform optional dependencies and no
`darwin-x64` build. `sharing:isAvailable` reports false when the binding fails to load, and the
Members tab shows the unavailable state from the brief. Packaging must `asarUnpack` the
binding's `.node` files, as the Linux build already does for `sharp`; verify on all three
platforms before the feature leaves draft.

## Evidence impact

1. **Investigation need, baseline, and threat.** Small teams need one Case with attributed
   contributions and no server holding the evidence. Baseline: ADR-0004. Threat: a peer or relay
   inserting, altering, or dropping another member's entries; a revoked member continuing to
   write; a citation resolving to two Exhibits.
2. **Supported claim.** For a Shared Case, verification shows that each member's chain was not
   edited without that member's installation key, that every `merge` names chain states that
   exist, and that every `<Member Code>-<n>` citation resolves to one entry. It does not show who
   sat at a member's machine, that any member's TSA is honest, or that a revoked member deleted
   its replica.
3. **Evidence and custody effects.** Originals are unchanged; a remote member's Exhibit bytes
   are stored as received and hash-checked. Actor semantics widen from one Operator to one
   Operator per chain. Custody gains three recorded events: membership changes, receipt
   (`merge`), and exclusion. Deletion stays with the author.
4. **Verification and failure behavior.** New non-pass outcomes: `merge-head-mismatch`, entry
   after revocation, unknown member key. A schema-3 verifier reports "verifier too old" on any
   schema-4 entry. Known-answer fixtures cover a two-member Case, a revoked member's late entry,
   a forged remote entry, a `merge` naming a missing head, and a single-member Case with no
   prefix.

## Build order

Each step is its own PR; steps 1–3 are evidence-affecting and get human review.

1. **Schema 4 and verifier.** Entry schemas, `verifySharedCase`, standalone verifier, "too old"
   coverage, fixtures. Ships before anything writes schema 4.
2. **Database and Exhibit Number display.** Migration, `member_code` resolution, prefix rule in
   list, detail, citations, and exports.
3. **Export and import of Shared Cases.** Evidence Package and Case Archive carry member chains
   and keys; fork-from-replica for Owner loss.
4. **Transport and sync core.** `Transport`, `MemoryTransport`, sync session, working-layer row
   signing. Tested entirely in-process.
5. **Iroh transport, invite, and join.** New dependency, packaging, platform gate, relay setting.
6. **Members UI.** From the designer's mock (see the brief).
7. **Trusted Time on `merge`.** Timestamp worker subject `entry`.

Later phases, not planned here: read-only reviewer role with `attest` entries; cross-member
corroboration when two members capture one URL; `owner-transfer`; an Elasticsearch export sink;
at-rest encryption, which a hosted relay holding ciphertext would require.

## Testing

- Verify-core: known-answer fixtures under `tests/shared/` for every outcome named
  above, plus the existing single-chain suite unchanged.
- Sync: `MemoryTransport` pairs and triples exercising join, first sync, incremental sync,
  revocation mid-session, forged entry, hash mismatch on a blob, transitive rows.
- Migration: schema 33 to 34 fixtures with existing Exhibits keep bare citations.
- Iroh: one smoke test behind an environment flag that dials loopback, skipped in CI on
  platforms without a binding.
- E2E: two app instances with separate user-data directories, the second with its Capture
  Server on another port, joined over a test-only loopback bridge (`loopbackTransport.ts`,
  #1882): one TCP socket per stream on 127.0.0.1, each node's port recorded under its node id
  in a directory both launches are given, so the invite still names a node and no address.
  Both hooks read an environment variable only in a run from source. A real-network E2E is
  manual.

## Open questions

1. Answered 2026-10-18 by #1809: the app persists the node key. It stores the 32-byte secret key
   in `sharing-node-key` in the user-data directory, wrapped with the operating system's credential
   store when one is available, and passes it to `EndpointBuilder.secretKey` at every start. Two
   starts over the same directory report the same node id, so `member-add` needs no rotation path.
2. Answered 2026-09-19 in the [members mock feasibility assessment](2026-09-19-shared-case-members-feasibility-assessment.md):
   an `exclude` entry annotates and does not change the verifier's pass outcome.
3. Relay hosting for testers who cannot reach n0's relays; a self-hosted `iroh-relay` is one
   binary, and whether the project runs one is a maintainer decision.
