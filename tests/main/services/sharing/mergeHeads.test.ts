import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { appendFileSync, mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { closeDatabase } from '@main/services/db/core'
import { listCaseMembers } from '@main/services/db/caseMemberRepo'
import { resetInstallationId } from '@main/services/installationId'
import { resetSigningKey } from '@main/services/signingKey'
import { resetSyncStateMemory } from '@main/services/sharing/syncState'
import {
  appendMemberChainLines,
  readManifestSnapshot,
  readSharedCaseSnapshot
} from '@main/services/manifest'
import { createTimestampWorker } from '@main/services/timestampWorker'
import { revokeMember } from '@main/services/sharing/membership'
import { owedMergeHeads, unmergedHead, type HeldChain } from '@main/services/sharing/mergeHeads'
import type { ManifestEntry } from '@shared/schemas'
import type { SharedCaseVerifyResult } from '@shared/verify'
import { memberChainPath } from '../../../../src/packages/evidence-package-layout/index'
import { buildSyntheticToken } from '../../../helpers/timestampFixtures'
import {
  TIME,
  activate,
  addDocument,
  appendOwnChainLine,
  caseDirOf,
  createPeer,
  memberAddBody,
  memberChainText,
  memberRevokeBody,
  mergeEntries,
  ownChainText,
  parsedChain,
  pull,
  recordSource,
  seedSharedCase,
  type Peer,
  type RecordedSource
} from '../../../helpers/syncPeers'

// When a sync session signs a `merge`, and what it names (#2769). Every session used to answer the
// other members' `merge` entries and receipt stamps with a `merge` of its own, so a Case with two
// copies open grew for as long as they stayed open.

const CASE_ID = '0196f7a2-aaaa-bbbb-cccc-000000002769'

describe('merges between real replicas (#2769)', () => {
  let root: string
  let A: Peer
  let B: Peer
  let C: Peer

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'bb-merge-heads-'))
    A = await createPeer(root, 'alice', 'Alice Owner', 'AL')
    B = await createPeer(root, 'bob', 'Bob Member', 'BO')
    C = await createPeer(root, 'carol', 'Carol Member', 'CA')
    for (const peer of [A, B, C]) {
      await activate(peer)
      seedSharedCase(CASE_ID, A, [B, C])
    }
    await activate(A)
    appendOwnChainLine(CASE_ID, memberAddBody(CASE_ID, A, 'owner', A))
    appendOwnChainLine(CASE_ID, memberAddBody(CASE_ID, B, 'member', A))
    appendOwnChainLine(CASE_ID, memberAddBody(CASE_ID, C, 'member', A))
  })

  afterEach(() => {
    closeDatabase()
    resetInstallationId()
    resetSigningKey()
    resetSyncStateMemory()
    rmSync(root, { recursive: true, force: true })
  })

  // `to` pulls from `from`, and stamps the `merge` it signs, if any, as the app does.
  async function sync(to: Peer, from: Peer): Promise<number | null> {
    await activate(from)
    const source = recordSource(CASE_ID, from)
    await activate(to)
    const result = await pull(CASE_ID, source)
    expect(result.errors).toEqual([])
    if (result.mergeIndex !== null) {
      const worker = createTimestampWorker({
        requestToken: async (hash) =>
          buildSyntheticToken({
            contentHash: hash,
            genTime: new Date(TIME),
            tsaDnsName: 'tsa.test'
          })
      })
      expect(await worker.processPending()).toEqual({ stamped: 1, failed: 0 })
    }
    return result.mergeIndex
  }

  async function round(peers: Peer[]): Promise<number> {
    let merges = 0
    for (const to of peers) {
      for (const from of peers) {
        if (from !== to && (await sync(to, from)) !== null) merges += 1
      }
    }
    return merges
  }

  async function chainOf(peer: Peer): Promise<ManifestEntry[]> {
    await activate(peer)
    return parsedChain(ownChainText(CASE_ID))
  }

  function walk(): SharedCaseVerifyResult {
    const caseDir = caseDirOf(CASE_ID)
    return readSharedCaseSnapshot(caseDir, readManifestSnapshot(caseDir)).verification!
  }

  it('stops signing once every copy holds the work, and every copy still verifies', async () => {
    await activate(B)
    addDocument(CASE_ID, B, 1)
    const peers = [A, B, C]
    expect(await round(peers)).toBeGreaterThan(0)
    await round(peers)

    const before: ManifestEntry[][] = []
    for (const peer of peers) before.push(await chainOf(peer))
    expect(await round(peers)).toBe(0)
    expect(await round(peers)).toBe(0)
    for (const [at, peer] of peers.entries()) {
      expect(await chainOf(peer)).toEqual(before[at])
      // Each copy still received the others' last receipts, and accepts them.
      expect(walk().findings).toEqual([])
      expect(walk().outcome).toBe('pass')
    }
  })

  it('settles and verifies a Case that already holds the merges an older build answered', async () => {
    await activate(B)
    addDocument(CASE_ID, B, 1)
    const peers = [A, B, C]
    await round(peers)
    // What the older build signed: a merge for the last receipt of another member, three times over.
    for (const [to, from] of [
      [A, B],
      [B, A],
      [A, B]
    ]) {
      const { index, entryHash } = (await chainOf(from)).at(-1)!
      await activate(to)
      appendOwnChainLine(CASE_ID, {
        type: 'merge',
        caseId: CASE_ID,
        heads: [{ installationId: from.installationId, index, entryHash, entriesReceived: 1 }],
        timestamp: TIME,
        operatorId: to.installationId,
        operatorName: to.operatorName,
        toolVersion: '0.0.0',
        schemaVersion: 4
      })
    }
    expect(await round(peers)).toBe(0)
    for (const peer of peers) {
      await activate(peer)
      expect(walk().findings).toEqual([])
      expect(walk().outcome).toBe('pass')
    }
  })

  it('names the receipts it left unmerged in the merge for the next new work', async () => {
    await activate(A)
    addDocument(CASE_ID, A, 1)
    await sync(B, A)
    await sync(C, A)
    // Alice receives a merge and its stamp from each, and signs nothing for them.
    expect(await sync(A, B)).toBeNull()
    expect(await sync(A, C)).toBeNull()
    expect(mergeEntries(CASE_ID)).toEqual([])

    await activate(C)
    const doc = addDocument(CASE_ID, C, 1)
    const carol = parsedChain(ownChainText(CASE_ID))
    const mergeIndex = await sync(A, C)
    const [merge] = mergeEntries(CASE_ID)
    expect(merge.index).toBe(mergeIndex)
    const bob = parsedChain(memberChainText(CASE_ID, B))
    expect(bob.map((e) => e.type)).toEqual(['merge', 'timestamp'])
    // Carol's chain made it due, so it comes first although Bob joined before her.
    expect(merge.heads).toEqual([
      {
        installationId: C.installationId,
        index: doc.index,
        entryHash: carol[doc.index].entryHash,
        entriesReceived: 3
      },
      {
        installationId: B.installationId,
        index: 1,
        entryHash: bob[1].entryHash,
        entriesReceived: 2
      }
    ])
    expect(walk().outcome).toBe('pass')
  })

  it('merges what a killed session stored, in a session that receives nothing', async () => {
    await activate(A)
    const doc = addDocument(CASE_ID, A, 1)
    const source = recordSource(CASE_ID, A)
    await activate(B)
    // The state a kill leaves between the last page and the merge.
    appendMemberChainLines(
      caseDirOf(CASE_ID),
      A.installationId,
      source.chains.get(A.installationId)!
    )
    const result = await pull(CASE_ID, source)
    expect(result.errors).toEqual([])
    expect(result.entriesReceived).toBe(0)
    const [merge] = mergeEntries(CASE_ID)
    expect(result.mergeIndex).toBe(merge.index)
    expect(merge.heads.map((h) => [h.installationId, h.index, h.entriesReceived])).toEqual([
      [A.installationId, doc.index, 4]
    ])
    expect((await pull(CASE_ID, source)).mergeIndex).toBeNull()
  })

  it('names nothing of a revoked member past what the Owner merged', async () => {
    // Bob holds two of Carol's documents and the Owner merged one, then revoked her.
    await activate(C)
    addDocument(CASE_ID, C, 1)
    await sync(A, C)
    await activate(C)
    addDocument(CASE_ID, C, 2)
    const fromCarol = recordSource(CASE_ID, C)
    await activate(A)
    await revokeMember(CASE_ID, C.installationId)
    const fromAlice = recordSource(CASE_ID, A)

    await activate(B)
    appendMemberChainLines(
      caseDirOf(CASE_ID),
      C.installationId,
      fromCarol.chains.get(C.installationId)!
    )
    expect((await pull(CASE_ID, fromAlice)).errors).toEqual([])
    const heads = mergeEntries(CASE_ID).flatMap((m) => m.heads)
    expect(heads.map((h) => [h.installationId, h.index])).toEqual([
      [A.installationId, parsedChain(memberChainText(CASE_ID, A)).at(-1)!.index],
      [C.installationId, 0]
    ])
    expect(walk().findings.map((f) => f.outcome)).not.toContain('merge-head-mismatch')
  })

  // A fork's chain opens with the source Case's history, whose merges may name the same members.
  it('bounds a revoked member of a fork by the merges of the fork alone', async () => {
    await activate(C)
    for (const n of [1, 2]) addDocument(CASE_ID, C, n)
    const fromCarol = recordSource(CASE_ID, C)
    await activate(A)
    const merge = (index: number, entryHash: string): void => {
      appendOwnChainLine(CASE_ID, {
        type: 'merge',
        caseId: CASE_ID,
        heads: [{ installationId: C.installationId, index, entryHash, entriesReceived: 1 }],
        timestamp: TIME,
        operatorId: A.installationId,
        operatorName: A.operatorName,
        toolVersion: '0.0.0',
        schemaVersion: 4
      })
    }
    merge(50, 'a'.repeat(64))
    appendOwnChainLine(CASE_ID, {
      type: 'import',
      caseId: CASE_ID,
      sourceCaseId: CASE_ID,
      sourceInstallationId: A.installationId,
      sourcePublicKeyPem: A.publicKeyPem,
      packageHash: 'd'.repeat(64),
      idMapSha256: 'e'.repeat(64),
      verificationResult: {
        overallValid: true,
        chainValid: true,
        artifactCount: 0,
        artifactFailureCount: 0,
        captureCount: 0,
        captureHashFailureCount: 0
      },
      timestamp: TIME,
      operatorId: A.installationId,
      operatorName: A.operatorName,
      toolVersion: '0.0.0',
      schemaVersion: 2
    })
    for (const [peer, role] of [
      [A, 'owner'],
      [B, 'member'],
      [C, 'member']
    ] as const) {
      appendOwnChainLine(CASE_ID, memberAddBody(CASE_ID, peer, role, A))
    }
    const [first] = fromCarol.chains.get(C.installationId)!
    merge(0, (JSON.parse(first) as { entryHash: string }).entryHash)
    appendOwnChainLine(CASE_ID, memberRevokeBody(CASE_ID, C, A))
    const source = recordSource(CASE_ID, A)
    source.chains.set(C.installationId, fromCarol.chains.get(C.installationId)!)

    await activate(B)
    await pull(CASE_ID, source)
    expect(parsedChain(memberChainText(CASE_ID, C)).map((e) => e.index)).toEqual([0])
    const heads = mergeEntries(CASE_ID).flatMap((m) => m.heads)
    expect(heads.find((h) => h.installationId === C.installationId)?.index).toBe(0)
  })

  describe('revoking a member', () => {
    it('first merges the receipts the Owner stored, so its own copy still verifies', async () => {
      await activate(B)
      addDocument(CASE_ID, B, 1)
      await sync(A, B)
      await activate(A)
      addDocument(CASE_ID, A, 1)
      await sync(B, A)
      expect(await sync(A, B)).toBeNull()
      // Carol wrote no work at all: the Owner holds two receipts and has merged nothing of hers.
      await sync(C, A)
      expect(await sync(A, C)).toBeNull()
      const held = [B, C].map((peer) => parsedChain(memberChainText(CASE_ID, peer)))

      for (const [at, peer] of [B, C].entries()) {
        const { index, entryHash } = held[at].at(-1)!
        await revokeMember(CASE_ID, peer.installationId)
        const [merge, revoke] = parsedChain(ownChainText(CASE_ID)).slice(-2)
        expect(merge).toMatchObject({
          type: 'merge',
          schemaVersion: 4,
          operatorId: A.installationId,
          operatorName: 'Alice Owner',
          heads: [{ installationId: peer.installationId, index, entryHash, entriesReceived: 2 }]
        })
        expect(revoke).toMatchObject({
          type: 'member-revoke',
          memberInstallationId: peer.installationId
        })
        expect(
          listCaseMembers(CASE_ID).find((m) => m.installationId === peer.installationId)
            ?.revokedAtIndex
        ).toBe(revoke.index)
        expect(walk().findings).toEqual([])
        expect(walk().outcome).toBe('pass')
      }
    })

    it('signs no merge when the Owner already named the whole chain', async () => {
      await activate(B)
      addDocument(CASE_ID, B, 1)
      await sync(A, B)
      const merges = mergeEntries(CASE_ID)
      await revokeMember(CASE_ID, B.installationId)
      expect(mergeEntries(CASE_ID)).toEqual(merges)
      expect(parsedChain(ownChainText(CASE_ID)).at(-1)?.type).toBe('member-revoke')
    })

    // Alice revokes Carol while Carol's page from `fromIndex` on is on its way to her.
    async function revokedAtPage(source: RecordedSource, fromIndex: number): Promise<void> {
      const { chainLines } = source
      let revoking: Promise<unknown> | undefined
      source.chainLines = (installationId, from, maxBytes) => {
        if (installationId === C.installationId && from === fromIndex) {
          revoking ??= revokeMember(CASE_ID, C.installationId)
        }
        return chainLines(installationId, from, maxBytes)
      }
      await pull(CASE_ID, source, {}, { pageBytes: 1 })
      expect(revoking).toBeDefined()
      await revoking
    }

    const carolHeads = (): number[] =>
      mergeEntries(CASE_ID)
        .flatMap((m) => m.heads)
        .filter((h) => h.installationId === C.installationId)
        .map((h) => h.index)

    it('stores nothing of a page that was on its way when the member was revoked', async () => {
      await activate(C)
      for (const n of [1, 2, 3]) addDocument(CASE_ID, C, n)
      const source = recordSource(CASE_ID, C)
      await activate(A)
      await revokedAtPage(source, 2)
      expect(parsedChain(memberChainText(CASE_ID, C)).map((e) => e.index)).toEqual([0, 1])
      expect(carolHeads()).toEqual([1])
      expect(walk().findings).toEqual([])
    })

    it('keeps the chain it named when a later page would have it cut back', async () => {
      await activate(C)
      addDocument(CASE_ID, C, 1)
      appendOwnChainLine(
        CASE_ID,
        memberAddBody('0196f7a2-aaaa-bbbb-cccc-00000000ffff', C, 'owner', C)
      )
      const source = recordSource(CASE_ID, C)
      await activate(A)
      await revokedAtPage(source, 1)
      expect(parsedChain(memberChainText(CASE_ID, C)).map((e) => e.index)).toEqual([0])
      expect(carolHeads()).toEqual([0])
      expect(walk().findings).toEqual([])
    })

    it('signs for no entry of a stored chain that does not verify', async () => {
      await activate(B)
      addDocument(CASE_ID, B, 1)
      await sync(A, B)
      await activate(B)
      const source = recordSource(CASE_ID, B)
      await activate(A)
      const path = join(caseDirOf(CASE_ID), memberChainPath(B.installationId))
      const [line] = memberChainText(CASE_ID, B).trim().split('\n')
      const { entryHash, ...rest } = JSON.parse(line) as Record<string, unknown>
      appendFileSync(
        path,
        JSON.stringify({ ...rest, index: 1, prevHash: entryHash, entryHash: 'f'.repeat(64) }) + '\n'
      )
      const merges = mergeEntries(CASE_ID)
      expect(parsedChain(memberChainText(CASE_ID, B))).toHaveLength(2)
      expect((await pull(CASE_ID, source)).mergeIndex).toBeNull()
      await revokeMember(CASE_ID, B.installationId)
      expect(mergeEntries(CASE_ID)).toEqual(merges)
    })

    it('names no chain that holds an entry of another Case', async () => {
      await activate(B)
      appendOwnChainLine(CASE_ID, {
        ...memberAddBody('0196f7a2-aaaa-bbbb-cccc-00000000ffff', B, 'owner', B)
      })
      const lines = [ownChainText(CASE_ID).trim()]
      await activate(A)
      appendMemberChainLines(caseDirOf(CASE_ID), B.installationId, lines)
      await revokeMember(CASE_ID, B.installationId)
      expect(mergeEntries(CASE_ID)).toEqual([])
      expect(parsedChain(ownChainText(CASE_ID)).at(-1)?.type).toBe('member-revoke')
    })
  })
})

describe('mergeHeads (#2769)', () => {
  const entry = (index: number, body: Record<string, unknown>): ManifestEntry =>
    ({ index, entryHash: `hash-${index}`, ...body }) as unknown as ManifestEntry
  const work = (index: number): ManifestEntry => entry(index, { type: 'exhibit' })
  const receipt = (index: number): ManifestEntry =>
    entry(index, { type: 'timestamp', subject: 'entry' })
  const merge = (index: number, heads: Array<[string, number]> = []): ManifestEntry =>
    entry(index, {
      type: 'merge',
      heads: heads.map(([installationId, at]) => ({ installationId, index: at }))
    })

  const bob = (entries: ManifestEntry[], more: Partial<HeldChain> = {}): HeldChain => ({
    installationId: 'bob',
    entries,
    verifies: () => true,
    ...more
  })

  it('owes nothing for merges and receipt stamps alone', () => {
    const entries = [merge(0), receipt(1)]
    expect(owedMergeHeads([], [bob(entries)])).toEqual([])
    expect(unmergedHead([], bob(entries))).toMatchObject({
      index: 1,
      entriesReceived: 2
    })
  })

  // A stamp over an Exhibit's content is evidence: it dates the Exhibit.
  it.each([
    ['with no subject', {}],
    ['with the content subject', { subject: 'content' }]
  ])('owes a merge for a timestamp %s', (_label, subject) => {
    const entries = [entry(0, { type: 'timestamp', ...subject })]
    expect(owedMergeHeads([], [bob(entries)])).toHaveLength(1)
  })

  it('owes nothing for work a merge already names', () => {
    const chain = bob([work(0), merge(1), receipt(2)])
    expect(owedMergeHeads([merge(0, [['bob', 0]])], [chain])).toEqual([])
    // Named by the chain's own head only: another member's head at that index says nothing.
    expect(owedMergeHeads([merge(0, [['carol', 0]])], [chain])).toHaveLength(1)
  })

  it('reads no merge of the source Case a fork came from', () => {
    const chain = bob([work(0)])
    const own = [merge(0, [['bob', 5]]), entry(1, { type: 'import' })]
    expect(owedMergeHeads(own, [chain]).map((h) => h.index)).toEqual([0])
  })

  it('leaves out a chain that does not verify, and asks only when it would sign', () => {
    const verifies = vi.fn(() => false)
    const broken = bob([work(0)], { verifies })
    const carol = (entries: ManifestEntry[]): HeldChain => bob(entries, { installationId: 'carol' })
    expect(unmergedHead([], broken)).toBeUndefined()
    expect(owedMergeHeads([], [broken, carol([receipt(0)])])).toEqual([])
    expect(owedMergeHeads([], [broken, carol([work(0)])]).map((h) => h.installationId)).toEqual([
      'carol'
    ])
    verifies.mockClear()
    const receipts = bob([receipt(0)], { verifies })
    expect(owedMergeHeads([], [receipts])).toEqual([])
    expect(verifies).not.toHaveBeenCalled()
    expect(owedMergeHeads([], [receipts, carol([work(0)])])).toHaveLength(1)
  })

  it('stops at the bound of a revoked member', () => {
    const entries = [work(0), work(1)]
    expect(owedMergeHeads([], [bob(entries, { bound: 0 })])).toEqual([
      { installationId: 'bob', index: 0, entryHash: 'hash-0', entriesReceived: 1 }
    ])
    const own = [merge(0, [['bob', 0]])]
    expect(owedMergeHeads(own, [bob(entries, { bound: 0 })])).toEqual([])
  })
})
