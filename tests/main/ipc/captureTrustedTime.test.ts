import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash, createSign, generateKeyPairSync } from 'crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { Readable } from 'stream'
import type { IpcCaller } from '@main/ipc/handlers'
import { captureHandlers } from '@main/ipc/captureHandlers'
import { ingestMhtmlCapture } from '@main/services/captureLifecycle'
import { closeDatabase, getDb, initDatabase } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { getCapture, setCaptureTrustedTime } from '@main/services/db/captureRepo'
import { appendManifestEntry, readCaseChains, readManifestSnapshot } from '@main/services/manifest'
import { initSettings } from '@main/services/settings'
import { getPublicKeyPem } from '@main/services/signingKey'
import { getStorageRoot, initStorage } from '@main/services/storage'
import { MANIFEST_FILENAME } from '@shared/constants'
import type { TrustedTime } from '@shared/types'
import { canonicalStringify } from '@shared/verify'
import { memberChainPath } from '../../../src/packages/evidence-package-layout/index'
import { buildSyntheticToken } from '../../helpers/timestampFixtures'
import { chainText } from '../../helpers/unsignedChain'

// `captures:trustedTime` against a real database, storage root and manifest (#457): the known
// answers for what the Chain of custody section shows. The mirror column disagrees with the
// manifest in every case, and `afterEach` checks that no read changed it.

const failure = (message: string, code: string) => expect.objectContaining({ message, code })
const NOT_IN_MANIFEST = failure('No Manifest Entry names this Capture', 'CAPTURE_NOT_IN_MANIFEST')

const rsaKeyPair = () =>
  generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  })

describe('captures:trustedTime known answers', () => {
  let tempDir: string
  let ingested: { id: string; mirror: TrustedTime }
  const caller: IpcCaller = { send: vi.fn() }
  const handlers = captureHandlers({
    dialog: { showSaveDialog: vi.fn() },
    shell: { openExternal: vi.fn() },
    captureLifecycle: {} as never,
    mhtmlParts: { read: vi.fn() }
  })

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'bb-capture-trusted-time-'))
    initStorage(join(tempDir, 'captures'))
    await initDatabase(':memory:')
    initSettings(tempDir)
  })

  afterEach(() => {
    const mirror = getCapture(ingested.id)?.trustedTimeStatus
    closeDatabase()
    rmSync(tempDir, { recursive: true, force: true })
    expect(mirror).toBe(ingested.mirror)
  })

  async function ingestWithMirror(mirror: TrustedTime) {
    const { id: caseId } = createCase({ name: 'Harbor' })
    const { capture } = await ingestMhtmlCapture(
      {
        caseId,
        url: 'https://example.com/harbor',
        title: 'Harbor',
        timestamp: '2026-04-05T12:00:00.000Z',
        stream: Readable.from([
          Buffer.from('MHTML bytes')
        ]) as unknown as ReadableStream<Uint8Array>,
        textContent: 'harbor text',
        screenshot: Buffer.from('PNG bytes'),
        headers: { 'content-type': 'text/html' },
        httpStatus: 200,
        browserVersion: 'Chrome/120',
        userAgent: 'Mozilla/5.0',
        operatorId: 'op-1',
        operatorName: 'Smith',
        toolVersion: '0.1.0'
      },
      async () => null
    )
    setCaptureTrustedTime(capture.id, mirror)
    ingested = { id: capture.id, mirror }
    return { ...capture, caseDir: join(getStorageRoot(), caseId) }
  }

  // Records a token over `imprint` in an entry that names the Capture's own Content Hash.
  function recordToken(
    { caseId, caseDir, hash }: { caseId: string; caseDir: string; hash: string },
    imprint: string
  ) {
    appendManifestEntry(caseDir, {
      type: 'timestamp',
      caseId,
      captureContentHash: hash,
      timestamp: '2026-04-05T12:00:05.000Z',
      tsaToken: buildSyntheticToken({
        contentHash: imprint,
        genTime: new Date('2026-04-05T12:00:04.000Z'),
        tsaDnsName: 'tsa.example.net'
      }).toString('base64'),
      operatorId: 'op-1',
      operatorName: 'Smith',
      toolVersion: '0.1.0'
    })
  }

  it('answers the retained token when the mirror says none', async () => {
    const capture = await ingestWithMirror('none')
    recordToken(capture, capture.hash)

    expect(handlers['captures:trustedTime'](caller, capture.id)).toStrictEqual({
      trustedTime: 'rfc3161',
      tsaName: 'tsa.example.net',
      stampedAt: '2026-04-05T12:00:04.000Z'
    })
  })

  it('answers pending when the mirror claims a token the manifest lacks', async () => {
    const capture = await ingestWithMirror('rfc3161')
    const manifest = join(capture.caseDir, MANIFEST_FILENAME)
    const before = readFileSync(manifest, 'utf-8')

    expect(handlers['captures:trustedTime'](caller, capture.id)).toStrictEqual({
      trustedTime: 'pending'
    })
    expect(readFileSync(manifest, 'utf-8')).toBe(before)
  })

  it('answers pending when the retained token attests other bytes', async () => {
    const capture = await ingestWithMirror('rfc3161')
    recordToken(capture, 'b'.repeat(64))

    expect(handlers['captures:trustedTime'](caller, capture.id)).toStrictEqual({
      trustedTime: 'pending'
    })
  })

  it('answers the retained token when the entry that records the Capture is damaged', async () => {
    const capture = await ingestWithMirror('none')
    recordToken(capture, capture.hash)
    const manifest = join(capture.caseDir, MANIFEST_FILENAME)
    const [, stamp] = readFileSync(manifest, 'utf-8').split('\n')
    writeFileSync(manifest, `{"type":"capture","conte\n${stamp}\n`)

    expect(handlers['captures:trustedTime'](caller, capture.id)).toStrictEqual({
      trustedTime: 'rfc3161',
      tsaName: 'tsa.example.net',
      stampedAt: '2026-04-05T12:00:04.000Z'
    })
  })

  // Missing evidence is its own failure, never an answer about a timestamp.
  it('fails when the Case manifest is absent', async () => {
    const capture = await ingestWithMirror('pending')
    rmSync(join(capture.caseDir, MANIFEST_FILENAME))

    expect(() => handlers['captures:trustedTime'](caller, capture.id)).toThrow(
      failure('The Case manifest is missing or holds no entry', 'MANIFEST_EMPTY')
    )
  })

  it.each([
    ['is an empty file', ''],
    ['holds only blank lines', '\n \n']
  ])('fails when the Case manifest %s', async (_title, text) => {
    const capture = await ingestWithMirror('pending')
    writeFileSync(join(capture.caseDir, MANIFEST_FILENAME), text)

    expect(() => handlers['captures:trustedTime'](caller, capture.id)).toThrow(
      failure('The Case manifest is missing or holds no entry', 'MANIFEST_EMPTY')
    )
  })

  it('fails when no entry of the manifest names the Capture', async () => {
    const capture = await ingestWithMirror('pending')
    const [entry] = readManifestSnapshot(capture.caseDir).entries
    writeFileSync(
      join(capture.caseDir, MANIFEST_FILENAME),
      chainText([{ ...entry, contentHash: 'b'.repeat(64) }], () => true)
    )

    expect(() => handlers['captures:trustedTime'](caller, capture.id)).toThrow(NOT_IN_MANIFEST)
  })

  it("fails when only an imported file's entry holds the Capture's hash", async () => {
    const capture = await ingestWithMirror('pending')
    const [entry] = readManifestSnapshot(capture.caseDir).entries
    writeFileSync(
      join(capture.caseDir, MANIFEST_FILENAME),
      chainText([{ ...entry, type: 'exhibit' }], () => true)
    )

    expect(() => handlers['captures:trustedTime'](caller, capture.id)).toThrow(NOT_IN_MANIFEST)
  })

  it('answers none for a Capture whose row records no manifest index', async () => {
    const capture = await ingestWithMirror('pending')
    const [entry] = readManifestSnapshot(capture.caseDir).entries
    writeFileSync(
      join(capture.caseDir, MANIFEST_FILENAME),
      chainText([{ ...entry, contentHash: 'b'.repeat(64) }], () => true)
    )
    getDb().prepare('UPDATE captures SET manifest_index = NULL WHERE id = ?').run(capture.id)

    expect(handlers['captures:trustedTime'](caller, capture.id)).toStrictEqual({
      trustedTime: 'none'
    })
  })

  it('answers none for an entry from before Captures were timestamped', async () => {
    const capture = await ingestWithMirror('pending')
    const [entry] = readManifestSnapshot(capture.caseDir).entries
    writeFileSync(
      join(capture.caseDir, MANIFEST_FILENAME),
      chainText([{ ...entry, schemaVersion: 1 }])
    )

    expect(handlers['captures:trustedTime'](caller, capture.id)).toStrictEqual({
      trustedTime: 'none'
    })
  })

  // Moves the Capture's entry to a teammate's chain, which the Owner's chain merges. The roster
  // names the key that signed the teammate's chain only when `signedByRosterKey` is true.
  function moveToTeammateChain(
    capture: Awaited<ReturnType<typeof ingestWithMirror>>,
    signedByRosterKey: boolean
  ) {
    const peerId = 'installation-peer-0001'
    const peerKey = rsaKeyPair()
    const [own] = readManifestSnapshot(capture.caseDir).entries
    const peerEntry: Record<string, unknown> = { ...own, operatorId: peerId }
    delete peerEntry.entryHash
    delete peerEntry.signature
    const entryHash = createHash('sha256').update(canonicalStringify(peerEntry)).digest('hex')
    const signingKey = signedByRosterKey ? peerKey : rsaKeyPair()
    const signature = createSign('sha256').update(entryHash).sign(signingKey.privateKey, 'base64')
    writeFileSync(
      join(capture.caseDir, memberChainPath(peerId)),
      JSON.stringify({ ...peerEntry, entryHash, signature }) + '\n'
    )

    const owner = {
      caseId: capture.caseId,
      timestamp: capture.timestamp,
      operatorId: 'installation-owner-0001',
      operatorName: 'Owner',
      toolVersion: '0.1.0',
      schemaVersion: 4
    }
    const memberAdd = (id: string, pem: string, code: string, role: string) => ({
      ...owner,
      type: 'member-add',
      memberInstallationId: id,
      memberPublicKeyPem: pem,
      memberCode: code,
      memberOperatorName: id,
      nodeId: `node-${id}`,
      role
    })
    writeFileSync(
      join(capture.caseDir, MANIFEST_FILENAME),
      chainText(
        [
          memberAdd(owner.operatorId, getPublicKeyPem(), 'CO', 'owner'),
          memberAdd(peerId, peerKey.publicKey, 'RP', 'member'),
          {
            ...owner,
            type: 'merge',
            heads: [{ installationId: peerId, index: 0, entryHash, entriesReceived: 1 }]
          }
        ],
        () => true
      )
    )
    getDb()
      .prepare('UPDATE exhibits SET author_installation_id = ?, member_code = ? WHERE id = ?')
      .run(peerId, 'RP', capture.id)
  }

  it("answers none for a teammate's Capture that only their chain names", async () => {
    const capture = await ingestWithMirror('pending')
    moveToTeammateChain(capture, true)
    expect(readCaseChains(capture.caseDir).shared().verification?.valid).toBe(true)

    expect(handlers['captures:trustedTime'](caller, capture.id)).toStrictEqual({
      trustedTime: 'none'
    })
  })

  it("fails when the teammate's chain that names the Capture is not accepted", async () => {
    const capture = await ingestWithMirror('pending')
    moveToTeammateChain(capture, false)
    // The Owner's own chain is accepted, so the check has a chain to look through.
    const accepted = readCaseChains(capture.caseDir).shared().verification?.entries
    expect([...(accepted?.keys() ?? [])]).toEqual(['installation-owner-0001'])

    expect(() => handlers['captures:trustedTime'](caller, capture.id)).toThrow(NOT_IN_MANIFEST)
  })
})
