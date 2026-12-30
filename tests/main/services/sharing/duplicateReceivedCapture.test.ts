import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { tmpdir } from 'os'
import { closeDatabase, getDb } from '@main/services/db/core'
import { getCapture, listCaptures } from '@main/services/db/captureRepo'
import { getExhibit } from '@main/services/db/exhibitRepo'
import { resetInstallationId } from '@main/services/installationId'
import { resetSigningKey } from '@main/services/signingKey'
import * as manifest from '@main/services/manifest'
import { createCaptureLifecycle, verifyCapture } from '@main/services/captureLifecycle'
import { createSelectorLifecycle } from '@main/services/selectorLifecycle'
import { createTimestampWorker } from '@main/services/timestampWorker'
import { reconcileCaseMirrors } from '@main/services/trustedTime'
import { generateReport } from '@main/services/export'
import { resetSyncStateMemory } from '@main/services/sharing/syncState'
import { readStoredZip } from '@main/services/zipRead'
import type { DuplicateCaptureResult } from '@shared/ipc'
import type { ManifestEntry } from '@shared/schemas'
import { verifyEvidencePackage } from '@shared/verify/evidencePackage'
import { memberChainPath } from '../../../../src/packages/evidence-package-layout/index'
import {
  activate,
  addCapture,
  appendOwnChainLine,
  caseDirOf,
  createPeer,
  memberAddBody,
  ownChainText,
  parsedChain,
  pull,
  recordSource,
  seedSharedCase,
  TIME,
  type IngestedCapture,
  type Peer
} from '../../../helpers/syncPeers'
import { buildSyntheticToken } from '../../../helpers/timestampFixtures'

// Duplicating a Capture another member took. Its Manifest Entry is on that member's chain, at an
// index of that chain, while the copy is signed on the chain of the member who asked for it.

const CASE_ID = '0196f7a2-aaaa-bbbb-cccc-0000000000d0'

type CaptureEntry = Extract<ManifestEntry, { type: 'capture' }>

describe("duplicating another member's Capture", () => {
  let root: string
  let A: Peer
  let B: Peer
  let source: IngestedCapture

  const lifecycle = createCaptureLifecycle({
    selectorLifecycle: createSelectorLifecycle({ emitRematched: () => {} })
  })

  const captureEntries = (): CaptureEntry[] =>
    parsedChain(ownChainText(CASE_ID)).filter((e): e is CaptureEntry => e.type === 'capture')

  const aliceChainFile = (): string => join(caseDirOf(CASE_ID), memberChainPath(A.installationId))

  // Rewrites the address in Alice's Capture entry, in her chain file on the active peer's disk, and
  // re-hashes nothing.
  function rewriteAliceEntry(): void {
    const text = readFileSync(aliceChainFile(), 'utf-8')
    const rewritten = text.replace('https://example.com/alice/1', 'https://example.com/other/1')
    expect(rewritten).not.toBe(text)
    writeFileSync(aliceChainFile(), rewritten)
  }

  function expectDuplicated(result: DuplicateCaptureResult): string {
    expect(result).toMatchObject({ status: 'duplicated' })
    if (result.status !== 'duplicated') throw new Error('expected a duplicate')
    return result.capture.id
  }

  // The source is refused with `detail`, and nothing is written.
  async function expectRefused(detail: string): Promise<void> {
    const chain = ownChainText(CASE_ID)
    const ids = listCaptures(CASE_ID).map(({ id }) => id)

    expect(await lifecycle.duplicate(source.captureId)).toEqual({
      status: 'rejected',
      reason: 'not_verified',
      detail
    })
    expect(ownChainText(CASE_ID)).toBe(chain)
    expect(listCaptures(CASE_ID).map(({ id }) => id)).toEqual(ids)
  }

  async function exportPackage(): Promise<string> {
    const out = join(root, 'package.zip')
    await generateReport(
      CASE_ID,
      {
        format: 'zip',
        include: {
          captures: true,
          screenshots: true,
          auditTrail: true,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath: out
      },
      lifecycle
    )
    const dir = join(root, 'package')
    for (const [name, bytes] of readStoredZip(readFileSync(out))) {
      mkdirSync(dirname(join(dir, name)), { recursive: true })
      writeFileSync(join(dir, name), bytes)
    }
    return dir
  }

  // Alice's Capture, synced to Bob, who is left active.
  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'bb-duplicate-received-'))
    A = await createPeer(root, 'alice', 'Alice Owner', 'AL')
    B = await createPeer(root, 'bob', 'Bob Member', 'BO')
    for (const peer of [A, B]) {
      await activate(peer)
      seedSharedCase(CASE_ID, A, [B])
    }
    await activate(A)
    appendOwnChainLine(CASE_ID, memberAddBody(CASE_ID, A, 'owner', A))
    appendOwnChainLine(CASE_ID, memberAddBody(CASE_ID, B, 'member', A))
    source = await addCapture(CASE_ID, A, 1)
    await syncToBob()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    closeDatabase()
    resetInstallationId()
    resetSigningKey()
    resetSyncStateMemory()
    rmSync(root, { recursive: true, force: true })
  })

  async function syncToBob(): Promise<void> {
    const recorded = recordSource(CASE_ID, A)
    await activate(B)
    expect((await pull(CASE_ID, recorded)).errors).toEqual([])
  }

  // Bob's chain is shorter than the index of Alice's entry in the first state, and holds a Capture
  // of his own at that index in the second.
  it.each([0, 4])(
    "signs the copy on the member's own chain from the author's entry, after %i Captures of the member's own",
    async (own) => {
      for (let n = 1; n <= own; n++) await addCapture(CASE_ID, B, n)
      // The row mirrors the entry and can be edited, so it must not reach the new entry.
      getDb()
        .prepare('UPDATE captures SET url = ?, timestamp = ? WHERE id = ?')
        .run('https://edited.example.com/', '2020-01-01T00:00:00.000Z', source.captureId)

      const id = expectDuplicated(await lifecycle.duplicate(source.captureId))

      const entry = captureEntries().find((e) => e.captureId === id)
      expect(entry).toMatchObject({
        method: 'duplicate',
        duplicateOfCaptureId: source.captureId,
        url: 'https://example.com/alice/1',
        timestamp: TIME,
        contentHash: source.contentHash,
        screenshotHash: source.screenshotHash,
        textHash: source.textHash,
        operatorId: B.installationId,
        operatorName: 'Bob Member'
      })
      expect(getExhibit(id)?.authorInstallationId).toBeNull()
      expect((await verifyCapture(id)).status).toBe('verified')
      expect((await verifyCapture(source.captureId)).status).toBe('verified')
    }
  )

  it("refuses a Capture whose author's chain does not verify", async () => {
    rewriteAliceEntry()
    await expectRefused('chain-broken')
  })

  it("refuses when the author's chain is rewritten between the check and the read of its entry", async () => {
    const read = manifest.readCaseChains
    let reads = 0
    vi.spyOn(manifest, 'readCaseChains').mockImplementation((dir) => {
      if (++reads === 2) rewriteAliceEntry()
      return read(dir)
    })
    await expectRefused('entry-unreadable')
  })

  it("refuses an index that points at the author's own copy of the same bytes", async () => {
    await activate(A)
    const copy = await lifecycle.duplicate(source.captureId)
    if (copy.status !== 'duplicated') throw new Error('expected a duplicate')
    await syncToBob()
    getDb()
      .prepare('UPDATE captures SET manifest_index = ? WHERE id = ?')
      .run(copy.capture.manifestIndex, source.captureId)
    await expectRefused('entry-mismatch')
  })

  it("reaches the author, whose replica verifies it against the copying member's chain", async () => {
    const id = expectDuplicated(await lifecycle.duplicate(source.captureId))
    const recorded = recordSource(CASE_ID, B)

    await activate(A)
    expect((await pull(CASE_ID, recorded)).errors).toEqual([])
    expect(getCapture(id)).toMatchObject({
      method: 'duplicate',
      duplicateOfCaptureId: source.captureId
    })
    expect(getExhibit(id)?.authorInstallationId).toBe(B.installationId)
    expect((await verifyCapture(id)).status).toBe('verified')
  })

  it('exports in an Evidence Package that the package verifier passes', async () => {
    const id = expectDuplicated(await lifecycle.duplicate(source.captureId))

    const dir = await exportPackage()

    const result = verifyEvidencePackage(dir)
    expect(result.checks.filter(({ status }) => status === 'fail')).toEqual([])
    expect(result.pass).toBe(true)
    const evidence = JSON.parse(readFileSync(join(dir, 'evidence.json'), 'utf-8')) as {
      exhibits: Array<{ id: string }>
    }
    expect(evidence.exhibits.map((row) => row.id).sort()).toEqual([id, source.captureId].sort())
  })

  // The author's stamp over these bytes is on the author's chain. The copy observed nothing, so it
  // must neither hide that stamp nor ask a TSA to date the same bytes again.
  it("reads the author's stamp for the Capture and for its copy, and requests no second one", async () => {
    const requested: string[] = []
    const stamper = createTimestampWorker({
      requestToken: async (contentHash) => {
        requested.push(contentHash)
        return buildSyntheticToken({ contentHash, genTime: new Date(TIME) })
      }
    })
    await activate(A)
    expect(await stamper.stampCapture(source.captureId)).toBe(true)
    await syncToBob()

    const id = expectDuplicated(await lifecycle.duplicate(source.captureId))

    expect(getCapture(id)?.trustedTimeStatus).toBe('rfc3161')
    expect((await verifyCapture(source.captureId)).trustedTime).toBe('rfc3161')
    reconcileCaseMirrors(CASE_ID)
    expect(getCapture(id)?.trustedTimeStatus).toBe('rfc3161')
    expect(getCapture(source.captureId)?.trustedTimeStatus).toBe('rfc3161')
    requested.length = 0
    await stamper.processPending()
    expect(requested).not.toContain(source.contentHash)
  })

  it('queues the copy for a stamp while the author has none, and the stamp serves both', async () => {
    const id = expectDuplicated(await lifecycle.duplicate(source.captureId))
    expect(getCapture(id)?.trustedTimeStatus).toBe('pending')

    await createTimestampWorker({
      requestToken: async (contentHash) =>
        buildSyntheticToken({ contentHash, genTime: new Date(TIME) })
    }).processPending()

    expect(getCapture(id)?.trustedTimeStatus).toBe('rfc3161')
    expect((await verifyCapture(source.captureId)).trustedTime).toBe('rfc3161')
  })
})
