import { createHash, randomBytes } from 'crypto'
import { existsSync, readFileSync, statSync } from 'fs'
import { join } from 'path'
import type { ManifestEntry } from '@shared/schemas'
import type { CaseMember, SyncErrorKind } from '@shared/types'
import { acceptedHeadBefore, canonicalStringify, verifyEntrySignature } from '@shared/verify'
import { listCaseMembers } from '@main/services/db/caseMemberRepo'
import { getCase } from '@main/services/db/caseRepo'
import { getInstallationId } from '@main/services/installationId'
import { signEntryHash } from '@main/services/signingKey'
import {
  appendManifestEntry,
  head,
  idsReachingMembers,
  readChainFileSnapshots,
  readEntries,
  readManifestSnapshot,
  readMemberChainText,
  truncateMemberChainLines
} from '@main/services/manifest'
import { OperatorNameRequiredError, trimmedOperatorName } from '@main/services/operatorName'
import { getStorageRoot } from '@main/services/storage'
import { resolveToolVersion } from '@main/services/toolVersion'
import { defaultCaptureStore } from '@main/services/captureStore'
import {
  acceptEntrySegment,
  linesWithinBytes,
  nonEmptyLines,
  storedEntries,
  unstorableEntry
} from '@main/services/sharing/entryAcceptance'
import {
  applyReceivedEvidence,
  type ReceivedCaptures
} from '@main/services/sharing/receivedEvidence'
import { reconcileCaseMirrors } from '@main/services/trustedTime'
import { logger } from '@main/services/logger'
import { ident } from '@main/services/logSafe'
import {
  acceptBlob,
  anchoredFiles,
  missingAnchoredFiles,
  safeCasePath
} from '@main/services/sharing/blobAcceptance'
import {
  applyVerifiedRows,
  applyVerifiedTableRows,
  cursorAfter,
  offerPage,
  toWireRows,
  verifyRemoteRows,
  verifyTableRows,
  type RowPage
} from '@main/services/sharing/workingRows'
import {
  abandonSession,
  beginSession,
  finishSession,
  memberTickets,
  rememberMemberTickets,
  writeMembersFile
} from '@main/services/sharing/syncState'
import { currentSegment, rebuildRosterCache } from '@main/services/sharing/rosterCache'
import { heldChain, owedMergeHeads } from '@main/services/sharing/mergeHeads'
import { isChainInstallationId } from '../../../packages/evidence-package-layout/index'
import {
  TABLE_SYNCED_TABLES,
  isTableSyncedTable,
  maxAuthorVersionInCase,
  maxAuthorVersionInTable,
  rowsOfAuthorByTable,
  rowsOfAuthorInTable,
  type RemoteRow,
  type TableOffer,
  type TableSyncedTable
} from '@main/services/db/workingRowRepo'
import {
  CHALLENGE_BYTES,
  MAX_BLOB_BYTES,
  MAX_FRAME_BYTES,
  MAX_HANDSHAKE_FRAME_BYTES,
  MessageReader,
  PeerByeError,
  ProtocolError,
  expectMessage,
  writeMessage,
  type ChainHead,
  type WireRow
} from '@main/services/sharing/messages'
import type { ByteStream } from '@main/services/sharing/transport'

// The sync session (docs/specs/2026-09-19-collaborative-cases-design.md,
// "Sync session"): pull-only, over one bidirectional stream. The dialer runs
// `pullFromPeer` and is the only side that writes anything to its replica; the
// listener runs `serveSyncSession` and answers requests from a `SyncSource`.
// Both sides prove who they are in `hello`: each signs the other's challenge
// with its installation key, and each checks the signature against the key
// the roster holds for that installation. A peer the roster does not name, or
// names as revoked, gets `bye` and nothing else; the listener re-reads its
// roster before every request, so a revocation mid-session ends the session
// at the next request.
//
// Because nothing is pushed, a peer can only offer entries, files and rows:
// what the dialer stores is decided by entryAcceptance, blobAcceptance and
// workingRows, never by anything the peer says.

// What a listening peer serves, read live at request time.
export interface SyncSource {
  installationId: string
  caseId: string
  roster(): CaseMember[]
  heads(): ChainHead[]
  // One page of the raw lines of a chain this peer holds, from `fromIndex`
  // on and under `maxBytes` (linesWithinBytes); [] for a chain it does not
  // hold.
  chainLines(installationId: string, fromIndex: number, maxBytes: number): string[]
  // The bytes at a storage-root-relative path inside the Case directory, or
  // null when this peer does not hold the file, the path is not one it
  // serves, or the file is larger than a frame carries (MAX_BLOB_BYTES).
  blob(path: string): Uint8Array | null
  // One page of the signed working-layer rows of `author` in the Case above
  // `sinceVersion` (offerPage), this peer's own rows included under its own
  // id.
  rowsSince(author: string, sinceVersion: number, maxBytes: number): RowPage
  // The same for one table asked for by name (#2552), or null for a table this release does not
  // sync that way.
  tableRowsSince(
    table: string,
    author: string,
    sinceVersion: number,
    maxBytes: number
  ): RowPage | null
  sign(hex: string): string
}

// The budget one answer is cut to. Well under MAX_FRAME_BYTES, so a page and
// its envelope always fit one frame; a member with more than this to send
// is answered in as many pages as it takes.
export const PAGE_BYTES = 4 * 1024 * 1024

// The most pages of one author's rows a session asks for. A listener that
// keeps answering `more` with rows that verify is bounded here; one whose
// rows do not verify moves no cursor and is stopped by the progress check.
export const MAX_ROW_PAGES = 1000

export interface ServeOptions {
  pageBytes?: number
  // This node's current transport ticket, sent in `hello` (#1809).
  ticket?: string
  // The node the transport authenticated as the dialer, and how to read the
  // node a ticket names: a dialer's ticket is kept only when both name the
  // node its member's signed `member-add` records (keptTicket).
  peerNodeId?: string
  ticketNodeId?: (ticket: string) => string | null
  // Called with the dialer's ticket once it is kept, so the listener dials it
  // there next time.
  rememberTicket?: (caseId: string, installationId: string, ticket: string) => void
}

export type SyncPhase = 'hello' | 'heads' | 'entries' | 'blobs' | 'apply' | 'rows' | 'merge'

export interface SyncError {
  kind: SyncErrorKind
  detail: string
  installationId?: string
  index?: number
}

export interface SyncSessionResult {
  // Set once the peer proved it is the roster member it claims to be.
  peerInstallationId: string | null
  entriesReceived: number
  blobsReceived: number
  bytesReceived: number
  rowsApplied: number
  // Rows the apply step wrote for other members' Captures and other Exhibits, and the received
  // Captures it removed on their author's deletion (receivedEvidence.ts).
  capturesApplied: number
  exhibitsApplied: number
  removed: number
  // Index of the `merge` entry this session wrote, or null on a session that
  // owed none (mergeHeads.ts).
  mergeIndex: number | null
  errors: SyncError[]
}

export interface SyncSessionOptions {
  onPhase?: (phase: SyncPhase) => void
  // Required, so no caller can skip applying an author's deletion by leaving it out.
  receivedCaptures: ReceivedCaptures
  // The timestamp worker's hand-off for the `merge` this session writes
  // (#1515, design decision 15): a receipt stamp over its Entry Hash. Optional,
  // as the Capture Lifecycle's `enqueueTimestamp` is: a caller that leaves it
  // out still gets the stamp from the worker's retry loop within one
  // interval, for as long as that `merge` is the Case's newest unstamped one
  // (`pendingReceiptStamp` stamps only the newest).
  enqueueReceiptStamp?: (caseId: string, mergeIndex: number) => void
  // This node's current transport ticket, sent in `hello` (#1809). The
  // listener's, once kept (keptTicket), replaces the one this replica dials
  // it at; `peerNodeId` is the node the transport reached.
  ticket?: string
  peerNodeId?: string
  ticketNodeId?: (ticket: string) => string | null
}

// Whether a peer's ticket is kept. Its proof has verified by now; the ticket
// must also name the node the member's signed `member-add` records, and so
// must the connection when the transport says which node it reached, so a
// member cannot point teammates at another node and a ticket from any other
// node is not taken as the member's.
function keptTicket(
  member: CaseMember,
  ticket: string | undefined,
  peerNodeId: string | undefined,
  ticketNodeId: ((ticket: string) => string | null) | undefined
): ticket is string {
  if (ticket === undefined || ticketNodeId === undefined) return false
  if (peerNodeId !== undefined && peerNodeId !== member.nodeId) return false
  return ticketNodeId(ticket) === member.nodeId
}

// Records a kept peer ticket in this replica's sync state when it differs
// from the one held: a node's ticket names the relay it started on, and only
// a session tells the other side it moved.
export function rememberPeerTicket(caseId: string, installationId: string, ticket: string): void {
  if (memberTickets(caseId)[installationId] === ticket) return
  rememberMemberTickets(caseId, { [installationId]: ticket })
}

// Why a listener ends a session before serving it; sent in `bye`.
export const BYE_REASONS = {
  notMember: 'not-a-member',
  revoked: 'revoked',
  unknownCase: 'unknown-case',
  ownInstallation: 'own-installation',
  badProof: 'bad-proof',
  protocol: 'protocol-error',
  done: 'done'
} as const

export type HelloRole = 'dialer' | 'listener'

// The string a side signs to prove it holds the key the roster names: bound
// to the Case, to the signer and to the side it signs as, so a proof cannot
// be replayed into another Case, claimed by another member, or relayed from
// one session into another with the roles swapped (#1809 review: a stranger
// who dialed member A as B could otherwise hand A's challenge to B as a
// dialer and pass B's listener proof back to A as B's own).
export function helloDigest(
  caseId: string,
  challenge: Uint8Array,
  signer: string,
  role: HelloRole
): string {
  const body = {
    purpose: 'birdbrain-sync-hello',
    caseId,
    challenge: Buffer.from(challenge).toString('hex'),
    signer,
    role
  }
  return createHash('sha256').update(canonicalStringify(body)).digest('hex')
}

// The roster's reason to refuse an installation, or null when it is a member
// in good standing.
export function membershipRefusal(
  roster: CaseMember[],
  installationId: string
): typeof BYE_REASONS.notMember | typeof BYE_REASONS.revoked | null {
  const member = roster.find((m) => m.installationId === installationId)
  if (!member) return BYE_REASONS.notMember
  if (member.revokedAtIndex !== null) return BYE_REASONS.revoked
  return null
}

// Every chain head a Case directory holds: the local chain under this
// installation's id, and each other member's chain file. A lineage chain is
// a forked Case's history and is not synced.
export function caseChainHeads(caseDir: string, localInstallationId: string): ChainHead[] {
  const heads: ChainHead[] = []
  const own = readManifestSnapshot(caseDir).head
  if (own) heads.push({ installationId: localInstallationId, ...own })
  for (const chain of readChainFileSnapshots(caseDir)) {
    if (chain.sourceCaseId !== undefined) continue
    const ref = head(readEntries(chain.jsonl.toString('utf-8')))
    if (ref) heads.push({ installationId: chain.installationId, ...ref })
  }
  return heads
}

// The source a listening installation serves a Case from. Null for a Case
// nobody shared: it has no roster, so no peer could prove membership.
export function liveSyncSource(caseId: string): SyncSource | null {
  if (listCaseMembers(caseId).length === 0) return null
  const installationId = getInstallationId()
  const caseDir = join(getStorageRoot(), caseId)
  return {
    installationId,
    caseId,
    roster: () => listCaseMembers(caseId),
    heads: () => caseChainHeads(caseDir, installationId),
    chainLines: (member, fromIndex, maxBytes) => {
      if (member === installationId) {
        const own = nonEmptyLines(readManifestSnapshot(caseDir).jsonl.toString('utf-8'))
        return linesWithinBytes(own.slice(fromIndex), maxBytes)
      }
      // Only a roster member's chain is served, and only when its id can
      // name a chain file: the id arrived on the wire, and a file name built
      // from an unchecked one reaches outside the Case directory.
      const held = listCaseMembers(caseId).some((m) => m.installationId === member)
      if (!held || !isChainInstallationId(member)) return []
      const lines = nonEmptyLines(readMemberChainText(caseDir, member))
      return linesWithinBytes(lines.slice(fromIndex), maxBytes)
    },
    blob: (path) => {
      const abs = safeCasePath(getStorageRoot(), caseId, path)
      if (abs === null || !existsSync(abs)) return null
      // Sized before it is read: a file no frame can carry is not held as
      // far as a peer is concerned, and costs this side no read.
      if (statSync(abs).size > MAX_BLOB_BYTES) return null
      return Uint8Array.from(readFileSync(abs))
    },
    rowsSince: (author, sinceVersion, maxBytes) => {
      const membersHold = membersHoldIn(caseDir)
      const byTable = new Map<string, TableOffer<WireRow>>()
      const offered = rowsOfAuthorByTable(
        caseId,
        author === installationId ? null : author,
        sinceVersion,
        undefined,
        membersHold
      )
      for (const [table, { rows, complete }] of offered) {
        byTable.set(table, { rows: toWireRows(rows, installationId), complete })
      }
      return offerPage(byTable, maxBytes)
    },
    // The rows of an image Exhibit no member's copy can hold are not offered, as `rowsSince`
    // holds back rows on a Capture none can hold: one would roll back these rows every session.
    tableRowsSince: (table, author, sinceVersion, maxBytes) => {
      if (!isTableSyncedTable(table)) return null
      const { rows, complete } = rowsOfAuthorInTable(
        table,
        caseId,
        author === installationId ? null : author,
        sinceVersion,
        undefined,
        membersHoldIn(caseDir)
      )
      return offerPage(
        new Map([[table, { rows: toWireRows(rows, installationId), complete }]]),
        maxBytes
      )
    },
    sign: signEntryHash
  }
}

// The ids of every Capture and Exhibit a member's copy can hold, read from the chains as stored
// now: caching this set can skip a newly written Capture's rows while a later loose note
// advances the peer's cursor past them.
function membersHoldIn(caseDir: string): Set<string> {
  const manifests = [
    readManifestSnapshot(caseDir).jsonl,
    ...readChainFileSnapshots(caseDir)
      .filter((chain) => chain.sourceCaseId === undefined)
      .map((chain) => chain.jsonl)
  ]
  return new Set(manifests.flatMap((jsonl) => [...idsReachingMembers(storedEntries(jsonl))]))
}

async function sayBye(stream: ByteStream, reason: string): Promise<void> {
  try {
    await writeMessage(stream, { t: 'bye', reason })
  } catch {
    // The peer may already be gone; the session is over either way.
  }
}

// The listening side. `sourceFor` resolves the Case the dialer names, or null
// when this installation does not share it.
export async function serveSyncSession(
  stream: ByteStream,
  sourceFor: (caseId: string) => SyncSource | null,
  serveOptions: ServeOptions = {}
): Promise<void> {
  const pageBytes = serveOptions.pageBytes ?? PAGE_BYTES
  // Bounded until the dialer has named a roster member and proved its key.
  const reader = new MessageReader(stream, MAX_HANDSHAKE_FRAME_BYTES)
  try {
    const hello = await expectMessage(reader, 'hello')
    const source = sourceFor(hello.caseId)
    if (!source) return await sayBye(stream, BYE_REASONS.unknownCase)
    const peerId = hello.installationId
    if (peerId === source.installationId) return await sayBye(stream, BYE_REASONS.ownInstallation)
    const refusal = membershipRefusal(source.roster(), peerId)
    if (refusal) return await sayBye(stream, refusal)

    const challenge = randomBytes(CHALLENGE_BYTES)
    await writeMessage(stream, {
      t: 'hello',
      caseId: source.caseId,
      installationId: source.installationId,
      challenge,
      proof: source.sign(
        helloDigest(source.caseId, hello.challenge, source.installationId, 'listener')
      ),
      ...(serveOptions.ticket === undefined ? {} : { ticket: serveOptions.ticket })
    })
    const { signature } = await expectMessage(reader, 'proof')
    const member = source.roster().find((m) => m.installationId === peerId)
    const expected = helloDigest(source.caseId, challenge, peerId, 'dialer')
    if (!member || !verifyEntrySignature(expected, signature, member.publicKeyPem)) {
      return await sayBye(stream, BYE_REASONS.badProof)
    }
    const { peerNodeId, ticketNodeId } = serveOptions
    if (keptTicket(member, hello.ticket, peerNodeId, ticketNodeId)) {
      serveOptions.rememberTicket?.(source.caseId, peerId, hello.ticket)
    }
    reader.allowFrames(MAX_FRAME_BYTES)

    for (let message = await reader.next(); message !== null; message = await reader.next()) {
      if (message.t === 'bye') return
      // Re-read before every request: a `member-revoke` written during the
      // session ends it here, before another entry, file or row goes out.
      const refusedNow = membershipRefusal(source.roster(), peerId)
      if (refusedNow) return await sayBye(stream, refusedNow)
      switch (message.t) {
        case 'heads':
          await writeMessage(stream, { t: 'heads', heads: source.heads() })
          break
        case 'entries-request': {
          const { installationId, fromIndex } = message
          const lines = source.chainLines(installationId, fromIndex, pageBytes)
          await writeMessage(stream, { t: 'entries', installationId, fromIndex, lines })
          break
        }
        case 'blobs-request':
          for (const path of message.paths) {
            await writeMessage(stream, { t: 'blobs', path, bytes: source.blob(path) })
          }
          break
        case 'rows-request': {
          const { installationId, sinceVersion } = message
          const { rows, more } = source.rowsSince(installationId, sinceVersion, pageBytes)
          await writeMessage(stream, { t: 'rows', installationId, sinceVersion, rows, more })
          break
        }
        case 'table-rows-request': {
          const { table, installationId, sinceVersion } = message
          const page = source.tableRowsSince(table, installationId, sinceVersion, pageBytes)
          await writeMessage(stream, {
            t: 'table-rows',
            table,
            installationId,
            sinceVersion,
            known: page !== null,
            rows: page?.rows ?? [],
            more: page?.more ?? false
          })
          break
        }
        default:
          return await sayBye(stream, BYE_REASONS.protocol)
      }
    }
  } catch (err) {
    if (err instanceof PeerByeError) return
    if (err instanceof ProtocolError) return await sayBye(stream, BYE_REASONS.protocol)
    throw err
  } finally {
    stream.close()
  }
}

// Ends a session whose Case was deleted while it waited. `cases:delete` removes the row and the
// folder in one synchronous step, so the session asks after every await, with nothing awaited
// between the answer and the write it covers. A write made without asking brings the folder back
// with files no Case lists (#2653).
class CaseDeletedError extends Error {}

const caseDeleted = (caseId: string): boolean => getCase(caseId) === undefined

function stopIfCaseDeleted(caseId: string): void {
  if (caseDeleted(caseId)) throw new CaseDeletedError(`Case ${caseId} was deleted`)
}

// The dialing side: pulls everything the peer holds that this replica lacks.
export async function pullFromPeer(
  caseId: string,
  stream: ByteStream,
  options: SyncSessionOptions
): Promise<SyncSessionResult> {
  let roster = listCaseMembers(caseId)
  const self = getInstallationId()
  const caseDir = join(getStorageRoot(), caseId)
  const reader = new MessageReader(stream)
  const result: SyncSessionResult = {
    peerInstallationId: null,
    entriesReceived: 0,
    blobsReceived: 0,
    bytesReceived: 0,
    rowsApplied: 0,
    capturesApplied: 0,
    exhibitsApplied: 0,
    removed: 0,
    mergeIndex: null,
    errors: []
  }
  if (roster.length === 0) {
    if (!caseDeleted(caseId)) throw new Error(`Case ${caseId} is not a Shared Case`)
    // Deleted while the caller was dialing.
    stream.close()
    return result
  }
  const fail = (kind: SyncErrorKind, detail: string): void => {
    result.errors.push({ kind, detail })
  }
  const ownerId = roster.find((m) => m.role === 'owner')?.installationId
  const refusedMembers = new Set<string>()
  // The roster rebuilt from the Owner's chain as this replica stores it
  // (rosterCache.ts); on the Owner's own replica the roster is the one its
  // own membership writes keep (membership.ts).
  const rebuildRoster = (): void => {
    if (ownerId === undefined || ownerId === self) return
    const stored = storedEntries(Buffer.from(readMemberChainText(caseDir, ownerId)))
    for (const detail of rebuildRosterCache({ caseId, caseDir, ownerEntries: stored, self })) {
      if (refusedMembers.has(detail)) continue
      refusedMembers.add(detail)
      result.errors.push({ kind: 'rejected-entry', detail, installationId: ownerId })
    }
    roster = listCaseMembers(caseId)
  }
  beginSession(caseId)
  try {
    const operatorName = trimmedOperatorName()
    if (!operatorName) throw new OperatorNameRequiredError()
    // Every stored member chain is judged before anything reads it, whether
    // or not this session will append to it: one stored whole by an older
    // build, or by a session killed before its judgement, that holds an entry
    // this replica does not store is removed whole (unstorableEntry).
    for (const chain of readChainFileSnapshots(caseDir)) {
      if (chain.sourceCaseId !== undefined) continue
      const refused = unstorableEntry(storedEntries(chain.jsonl), caseId)
      if (!refused) continue
      truncateMemberChainLines(caseDir, chain.installationId, 0)
      result.errors.push({
        kind: 'rejected-entry',
        detail: `entry ${refused.index} of ${chain.installationId} ${refused.reason}`,
        installationId: chain.installationId,
        index: refused.index
      })
    }
    // Before hello, so a revocation an earlier session stored but could not
    // record refuses the revoked member in this one.
    rebuildRoster()
    options.onPhase?.('hello')
    const challenge = randomBytes(CHALLENGE_BYTES)
    await writeMessage(stream, {
      t: 'hello',
      caseId,
      installationId: self,
      challenge,
      proof: null,
      ...(options.ticket === undefined ? {} : { ticket: options.ticket })
    })
    const hello = await expectMessage(reader, 'hello')
    stopIfCaseDeleted(caseId)
    const peer = roster.find((m) => m.installationId === hello.installationId)
    const refusal = hello.caseId === caseId ? membershipRefusal(roster, hello.installationId) : null
    if (hello.caseId !== caseId) {
      fail('peer', `peer answered for Case ${hello.caseId}`)
      await sayBye(stream, BYE_REASONS.unknownCase)
      return result
    }
    if (!peer || refusal) {
      fail('peer', `peer ${hello.installationId} is ${refusal}`)
      await sayBye(stream, refusal ?? BYE_REASONS.notMember)
      return result
    }
    const expected = helloDigest(caseId, challenge, peer.installationId, 'listener')
    if (hello.proof === null || !verifyEntrySignature(expected, hello.proof, peer.publicKeyPem)) {
      fail('peer', `peer ${peer.installationId} failed to prove its key`)
      await sayBye(stream, BYE_REASONS.badProof)
      return result
    }
    result.peerInstallationId = peer.installationId
    if (keptTicket(peer, hello.ticket, options.peerNodeId, options.ticketNodeId)) {
      rememberPeerTicket(caseId, peer.installationId, hello.ticket)
    }
    await writeMessage(stream, {
      t: 'proof',
      signature: signEntryHash(helloDigest(caseId, hello.challenge, self, 'dialer'))
    })

    options.onPhase?.('heads')
    await writeMessage(stream, { t: 'heads', heads: caseChainHeads(caseDir, self) })
    const { heads } = await expectMessage(reader, 'heads')
    stopIfCaseDeleted(caseId)

    // 3. Entries: every chain the peer holds past what this replica stores,
    // one request per member, accepted segment by segment. A chain of an
    // installation the roster does not name has no key to verify it under
    // and is not asked for; the verify walk reports it as unknown-member.
    options.onPhase?.('entries')
    // The Owner's chain as this replica holds it: the roster and every
    // revocation bound are read from it, so it is accepted before any other.
    const ownerEntries = (): ManifestEntry[] =>
      ownerId === undefined
        ? []
        : storedEntries(
            ownerId === self
              ? readManifestSnapshot(caseDir).jsonl
              : Buffer.from(readMemberChainText(caseDir, ownerId))
          )
    // A revoked member's chain is accepted only to the head the Owner merged
    // before revoking it, the bound the Shared Case walk accepts to
    // (sharedCase.ts); its later entries are reported by verification, not
    // stored (decision 11). Undefined for a member the Owner never merged, of
    // which nothing is accepted. Read from the current segment, as the walk
    // reads it: a fork's history may name the same member's chain in the
    // source Case.
    const acceptedBound = (member: CaseMember): number | undefined =>
      member.revokedAtIndex === null
        ? Number.POSITIVE_INFINITY
        : acceptedHeadBefore(
            currentSegment(ownerEntries()),
            member.revokedAtIndex,
            member.installationId
          )
    const ownerFirst = [...heads].sort(
      (a, b) => Number(b.installationId === ownerId) - Number(a.installationId === ownerId)
    )
    for (const remote of ownerFirst) {
      const member = roster.find((m) => m.installationId === remote.installationId)
      if (!member || member.installationId === self) continue
      let bound = acceptedBound(member)
      if (bound === undefined) continue
      if (!isChainInstallationId(member.installationId)) {
        result.errors.push({
          kind: 'rejected-entry',
          detail: `installation id ${JSON.stringify(member.installationId)} cannot name a chain file`,
          installationId: member.installationId
        })
        continue
      }
      const { installationId } = member
      let storedCount = nonEmptyLines(readMemberChainText(caseDir, installationId)).length
      const storedBefore = storedCount
      let received = 0
      // One request per page, from the stored head, until the peer's head or
      // the bound is reached. A page that is refused, or that stops the
      // chain, ends this member's loop; the next session asks again.
      try {
        while (storedCount <= remote.index && storedCount <= bound) {
          await writeMessage(stream, {
            t: 'entries-request',
            installationId,
            fromIndex: storedCount
          })
          const entries = await expectMessage(reader, 'entries')
          stopIfCaseDeleted(caseId)
          // The Owner may have revoked the member while the page was on its
          // way, which fixed the head accepted from it: storing past that head
          // would leave this replica invalid, and so would cutting the chain
          // back below it on a later page.
          const current = listCaseMembers(caseId).find((m) => m.installationId === installationId)
          bound = current && acceptedBound(current)
          if (bound === undefined || storedCount > bound) break
          if (entries.installationId !== installationId || entries.fromIndex !== storedCount) {
            throw new ProtocolError(
              `entries answered for ${entries.installationId}@${entries.fromIndex}`
            )
          }
          // Chain lines, one entry each, whatever the peer packed into a wire
          // line: the bound and every count below are in entries.
          const offered = entries.lines.flatMap((line) => nonEmptyLines(line))
          if (offered.length === 0) break
          const acceptance = acceptEntrySegment({
            caseDir,
            caseId,
            member,
            fromIndex: storedCount,
            lines: offered.slice(0, bound - storedCount + 1)
          })
          if (acceptance.outcome === 'rejected') {
            result.errors.push({
              kind: 'rejected-entry',
              detail: `entry ${acceptance.index} of ${installationId} refused: ${acceptance.reason}`,
              installationId,
              index: acceptance.index
            })
            break
          }
          if (acceptance.outcome === 'not-contiguous') {
            fail('peer', `chain of ${installationId} did not continue the stored head`)
            break
          }
          if (acceptance.outcome === 'newer-version') {
            result.errors.push({
              kind: 'newer-version',
              detail: `entry ${acceptance.index} of ${installationId}: ${acceptance.reason}`,
              installationId,
              index: acceptance.index
            })
          }
          if (acceptance.appended > 0) {
            received += acceptance.appended
            storedCount += acceptance.appended
          }
          if (acceptance.outcome === 'newer-version' || acceptance.appended === 0) break
        }
      } finally {
        // A chain names its Case, and the ids its files are found under, in
        // the entries after its last `import`; the ones before are a source
        // Case's history (sharedCase.ts). That is judged over the chain as
        // stored on every way out of the loop, the exceptional ones included,
        // because the `import` may arrive on a later page and a session may
        // end before it: a chain holding an entry this replica does not store
        // (unstorableEntry) is cut back to what this session found and is
        // never counted as received, so neither the file step nor the apply
        // step reads it. When what was stored before already holds one (an
        // older build, or a session killed between a page and this check),
        // the chain is removed whole. A deleted Case has no chain to judge.
        const deleted = caseDeleted(caseId)
        if (received > 0 && !deleted) {
          const stored = (): ManifestEntry[] =>
            storedEntries(Buffer.from(readMemberChainText(caseDir, installationId)))
          const refused = unstorableEntry(stored(), caseId)
          if (refused) {
            truncateMemberChainLines(caseDir, installationId, storedBefore)
            if (unstorableEntry(stored(), caseId)) {
              truncateMemberChainLines(caseDir, installationId, 0)
            }
            result.errors.push({
              kind: 'rejected-entry',
              detail: `entry ${refused.index} of ${installationId} ${refused.reason}`,
              installationId,
              index: refused.index
            })
            received = 0
          }
        }
        // The roster follows the Owner's chain as stored once it is judged,
        // on every way out: a chain cut back changes no membership.
        if (installationId === ownerId && !deleted) rebuildRoster()
      }
      result.entriesReceived += received
    }

    // 6. One `merge` when the stored chains hold an entry past the heads this
    // chain already names, unless every such entry only records a receipt
    // (decision 14, mergeHeads.ts). The roster is read again: a revocation
    // written while a page was on its way bounds what may be named.
    const mergeHeads = owedMergeHeads(
      storedEntries(readManifestSnapshot(caseDir).jsonl),
      listCaseMembers(caseId).flatMap((member) => {
        const { installationId } = member
        if (installationId === self || !isChainInstallationId(installationId)) return []
        const bound = acceptedBound(member)
        if (bound === undefined) return []
        return [heldChain(caseDir, member, bound)]
      })
    )
    if (mergeHeads.length > 0) {
      options.onPhase?.('merge')
      const merge = appendManifestEntry(caseDir, {
        type: 'merge',
        caseId,
        heads: mergeHeads,
        timestamp: new Date().toISOString(),
        operatorId: self,
        operatorName,
        toolVersion: resolveToolVersion()
      })
      result.mergeIndex = merge.index
      options.enqueueReceiptStamp?.(caseId, merge.index)
    }

    // 4. Blobs: every file the stored chains of the other members anchor and
    // this replica lacks, one request per file, hash-checked on arrival. A
    // file the peer does not hold is left for a peer that does.
    options.onPhase?.('blobs')
    const storageRoot = getStorageRoot()
    const wanted = missingAnchoredFiles(
      readChainFileSnapshots(caseDir)
        .filter((chain) => chain.sourceCaseId === undefined)
        .flatMap((chain) => anchoredFiles(storedEntries(chain.jsonl), caseId, defaultCaptureStore)),
      storageRoot
    )
    for (const { path, hash } of wanted) {
      await writeMessage(stream, { t: 'blobs-request', paths: [path] })
      const blob = await expectMessage(reader, 'blobs')
      stopIfCaseDeleted(caseId)
      if (blob.path !== path) throw new ProtocolError(`blob answered for ${blob.path}`)
      if (blob.bytes === null) continue
      const acceptance = acceptBlob({
        storageRoot,
        caseId,
        path,
        expectedHash: hash,
        bytes: blob.bytes
      })
      if (acceptance.outcome === 'accepted') {
        result.blobsReceived += 1
        result.bytesReceived += acceptance.bytes
      } else if (acceptance.outcome === 'hash-mismatch') {
        fail(
          'hash-mismatch',
          `${path}: expected ${acceptance.expected}, received ${acceptance.actual}`
        )
      } else {
        fail('rejected-entry', `${path}: not a path inside this Case directory`)
      }
    }

    // Received evidence (#1811): rows for the other members' Captures and Exhibits whose files
    // are now on disk, and their deletions, in a transaction of its own that commits before any
    // working-layer row is asked for, so those rows can reference them.
    options.onPhase?.('apply')
    let inserted = 0
    try {
      const applied = await applyReceivedEvidence({
        caseId,
        storageRoot,
        self,
        roster,
        store: defaultCaptureStore,
        receivedCaptures: options.receivedCaptures
      })
      stopIfCaseDeleted(caseId)
      result.capturesApplied = applied.capturesInserted.length
      result.exhibitsApplied = applied.exhibitsInserted.length
      result.removed = applied.removed.length
      result.errors.push(...applied.errors)
      inserted = applied.capturesInserted.length + applied.exhibitsInserted.length
    } catch (err) {
      // Its rows name the Case, so a delete while it read the files fails its transaction.
      stopIfCaseDeleted(caseId)
      fail('local', `received evidence could not be applied: ${(err as Error).message}`)
    }
    // A stamp can arrive in a later session than the Capture it stamps, and only with new entries.
    if (result.entriesReceived > 0 || inserted > 0) reconcileCaseMirrors(caseId)

    // 5. Rows: every other member's working-layer rows above the version this
    // replica holds or explicitly refused, applied only under that member's signature and
    // only above the stored version (workingRows.ts). The cursor lives in the database,
    // so a restore moves it back with the rows it describes. A
    // revoked member's rows are not asked for: peers stop syncing with the
    // member (decision 11), and a row has no index to bound it by.
    options.onPhase?.('rows')
    const received: RemoteRow[] = []
    const refusedDependencies: RemoteRow[] = []
    for (const member of roster) {
      if (member.installationId === self || member.revokedAtIndex !== null) continue
      const { installationId } = member
      let since = maxAuthorVersionInCase(caseId, installationId)
      // One request per page until the peer says nothing above the page
      // remains, at most MAX_ROW_PAGES. Each page is verified as it lands and
      // kept for the one apply below; the cursor moves on the verified rows
      // alone, so a peer answering with rows that do not verify moves
      // nothing and the loop ends.
      for (let pages = 0; pages < MAX_ROW_PAGES; pages++) {
        await writeMessage(stream, { t: 'rows-request', installationId, sinceVersion: since })
        const page = await expectMessage(reader, 'rows')
        stopIfCaseDeleted(caseId)
        if (page.installationId !== installationId || page.sinceVersion !== since) {
          throw new ProtocolError(`rows answered for ${page.installationId}@${page.sinceVersion}`)
        }
        const {
          accepted,
          refused,
          refusedDependencies: dependencies
        } = verifyRemoteRows(page.rows, roster, new Set([installationId]), caseId)
        result.errors.push(...refused)
        received.push(...accepted)
        refusedDependencies.push(...dependencies)
        const top = cursorAfter([...accepted, ...dependencies], since)
        if (!page.more || top <= since) break
        since = top
      }
    }
    // Every row this session received lands in one transaction with foreign
    // keys deferred to its commit (the design's "Working-layer rows" rule,
    // ruling of 2026-10-15): a row may reference one from a later page or
    // another author. The apply step above has written the rows of every
    // received Capture whose files arrived; a row that references one this
    // replica still lacks rolls back the session's rows as a whole, and the
    // next session asks from the same cursors.
    if (received.length > 0 || refusedDependencies.length > 0) {
      try {
        const applied = applyVerifiedRows(received, caseId, refusedDependencies)
        result.rowsApplied += applied.applied
        result.errors.push(...applied.refused)
      } catch (err) {
        fail('peer', `rows received this session could not be applied: ${(err as Error).message}`)
      }
    }

    // 7. The tables asked for by name (#2552), last, once everything above has landed: an
    // older listener ends the session at the first request it does not know.
    const olderPeer = await pullTableRows(caseId, stream, reader, roster, self, result)
    if (olderPeer) {
      logger.info('sharing', 'sharing.older_member', {
        caseId: ident(caseId),
        installationId: ident(peer.installationId)
      })
      return result
    }

    await sayBye(stream, BYE_REASONS.done)
  } catch (err) {
    if (caseDeleted(caseId)) {
      // Whatever ended the session, there is no Case left to fail, so the result is returned and
      // nothing is thrown, as at the older-member return above. That return sends no `bye`, since
      // the peer sent one, and its session is recorded as a success; this one says `bye`, and the
      // `finally` below records nothing.
      await sayBye(stream, BYE_REASONS.done)
    } else if (err instanceof PeerByeError) {
      fail('peer', `peer ended the session: ${err.reason}`)
    } else if (err instanceof ProtocolError) {
      fail('peer', err.message)
      await sayBye(stream, BYE_REASONS.protocol)
    } else {
      // This replica's failure, not the peer's: recorded before it
      // propagates, or the state file would read the session as a success.
      fail('local', `session failed: ${err instanceof Error ? err.message : String(err)}`)
      throw err
    }
  } finally {
    stream.close()
    if (caseDeleted(caseId)) {
      // A failure met before the delete would raise a notice about a Case that is gone.
      result.errors = []
      abandonSession(caseId)
    } else {
      // What the session leaves in sync-state.json: its transfer, its error
      // (a failure on this replica when there is one, since the session ended
      // on it, otherwise the first), the heads now held, and the peer's last
      // session. members.json follows the roster, which the entries step may
      // have changed.
      const first = result.errors.find((e) => e.kind === 'local') ?? result.errors[0]
      const heads: Record<string, { index: number; entryHash: string }> = {}
      for (const { installationId, index, entryHash } of caseChainHeads(caseDir, self)) {
        heads[installationId] = { index, entryHash }
      }
      finishSession(caseId, {
        peerInstallationId: result.peerInstallationId,
        transfer: {
          entries: result.entriesReceived,
          blobs: result.blobsReceived,
          bytes: result.bytesReceived
        },
        error: first ?? null,
        errors: result.errors,
        heads
      })
      writeMembersFile(caseId)
    }
  }
  return result
}

// Asks the listener for every other member's rows of each table in TABLE_SYNCED_TABLES, page by
// page from that table's own cursor, and applies each table's rows in a transaction of its own.
// True when the listener answered the first request with `bye` and `protocol-error`: an older
// release does not know the request, and its answer is the session's end, not a failure. A
// listener that knows the request and not the table answers `known: false`, and that table's
// cursors stay where they are.
async function pullTableRows(
  caseId: string,
  stream: ByteStream,
  reader: MessageReader,
  roster: CaseMember[],
  self: string,
  result: SyncSessionResult
): Promise<boolean> {
  let first = true
  const received = new Map<TableSyncedTable, { rows: RemoteRow[]; refusedByRule: RemoteRow[] }>()
  for (const table of TABLE_SYNCED_TABLES) {
    const into = { rows: [] as RemoteRow[], refusedByRule: [] as RemoteRow[] }
    received.set(table, into)
    members: for (const member of roster) {
      if (member.installationId === self || member.revokedAtIndex !== null) continue
      const { installationId } = member
      let since = maxAuthorVersionInTable(caseId, installationId, table)
      for (let pages = 0; pages < MAX_ROW_PAGES; pages++) {
        await writeMessage(stream, {
          t: 'table-rows-request',
          table,
          installationId,
          sinceVersion: since
        })
        let page
        try {
          page = await expectMessage(reader, 'table-rows')
        } catch (err) {
          if (first && err instanceof PeerByeError && err.reason === BYE_REASONS.protocol) {
            return true
          }
          throw err
        }
        stopIfCaseDeleted(caseId)
        first = false
        if (
          page.table !== table ||
          page.installationId !== installationId ||
          page.sinceVersion !== since
        ) {
          throw new ProtocolError(
            `table-rows answered for ${page.table} ${page.installationId}@${page.sinceVersion}`
          )
        }
        if (!page.known) break members
        const { accepted, refused, refusedByRule } = verifyTableRows(
          page.rows,
          table,
          roster,
          installationId,
          caseId
        )
        result.errors.push(...refused)
        into.rows.push(...accepted)
        into.refusedByRule.push(...refusedByRule)
        const top = cursorAfter([...accepted, ...refusedByRule], since)
        if (!page.more || top <= since) break
        since = top
      }
    }
  }
  for (const [table, { rows, refusedByRule }] of received) {
    if (rows.length === 0 && refusedByRule.length === 0) continue
    try {
      const applied = applyVerifiedTableRows(table, rows, caseId, refusedByRule)
      result.rowsApplied += applied.applied
      result.errors.push(...applied.refused)
    } catch (err) {
      result.errors.push({
        kind: 'peer',
        detail: `${table} rows received this session could not be applied: ${(err as Error).message}`
      })
    }
  }
  return false
}
