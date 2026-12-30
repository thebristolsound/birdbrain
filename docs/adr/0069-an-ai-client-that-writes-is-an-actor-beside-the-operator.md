# An AI client that writes is an actor beside the Operator

**Status:** Accepted

**Date:** 2026-12-29

Ruled by the maintainer on 2026-12-29 in
[#548](https://github.com/thebristolsound/birdbrain/issues/548). Answers the question that
[ADR-0038](0038-a-read-only-mcp-server-reads-a-case-from-a-separate-process.md) left open. This
record settles a rule for a write that nobody has proposed. It changes no code, no Manifest field,
and no verification tool.

## Context

Every Manifest Entry carries an `operatorId` and an `operatorName`, and `CONTEXT.md` defines the
Operator as the human investigator. If an AI client created or deleted a Capture today, the entry
would say that a person did it. [#358](https://github.com/thebristolsound/birdbrain/issues/358)
calls that a false attestation.

The question has no effect yet. An AI client reaches a Case through the MCP server, which opens the
database read-only, loads only the public key, and so cannot sign an entry (ADR-0038).

## Decision

**If an AI client ever writes to a Case, the signed entry names it as a separate actor beside the
human Operator, who stays the person who connected it.** The client never takes the Operator's
place, and the Operator is never left out.

**AI clients stay read-only until a write is proposed and approved.** This record approves none.

## Considered options

The issue names the two options that follow. The ruling chose the second and gives no reasons, so
the reasoning here is the author's, drawn from the code and earlier records.

- **A further Capture Method.** Not chosen. The Operator would stay human and the Capture Method
  would show that an agent acted. Only a `capture` entry has a method, so a deletion or an export by
  a client would still name the Operator alone. The method also says how a Capture was produced,
  which is a different question from who asked for it. The issue calls this a fourth method, but the
  code now lists six.
- **A separate actor, with the human recorded.** Chosen. It can apply to any type of entry. It
  has the same shape as [ADR-0030](0030-persona-is-a-provenance-axis-beside-operator.md), which
  records a Persona beside the Operator and never in its place.

## Before the first write

A ticket that proposes a write by an AI client has to bring all of these:

1. **Its own ruling from the maintainer,** naming the write. An export counts as a write, because
   it appends an `export` entry.
2. **The actor inside what the entry's signature covers.** That ticket designs the field and answers
   the [ADR-0004](0004-adopt-osint-assurance-baseline.md) decision gate. Entries already written
   must keep their hashes.
3. **The verification tools first.** The app, the standalone verifier, and the `verify.sh` and
   `VERIFY.md` in an Evidence Package have to handle the new entry before any build writes one. The
   entry takes a new schema number, so that an older verifier reports it as too new to read, not as
   a broken chain. ADR-0030 set the same order for the Persona fields.
4. **Corrected public claims.** Two docs site pages say that the server only reads and cannot sign:
   `website/content/docs/mcp.mdx`, and "Integrations and APIs" in
   `website/content/docs/architecture.mdx`. Both change together with the behavior.

## Not decided here

- What identifies a client. A name that the client reports about itself is a claim, not a check.
- Whether a Capture that a client asks for counts as operator-witnessed, and which Capture Method it
  carries.
- How to record a client's change to something that has no Manifest Entry, such as a Note. The
  ruling covers the signed entry only.

## Consequences

- `CONTEXT.md` needs no correction. Its Operator is already the human, and it gains no term for an
  actor that does not exist yet.
- A future entry that names a client will show what Birdbrain recorded when it signed. It will not
  constrain the Operator, who holds the signing key.
- The rule reaches only a client that Birdbrain knows is acting. An agent that operates the app's
  own screens looks like the Operator, and an agent with its own file tools can change stored files
  without any entry.
