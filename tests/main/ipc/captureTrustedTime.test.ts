import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { Readable } from 'stream'
import type { IpcCaller } from '@main/ipc/handlers'
import { captureHandlers } from '@main/ipc/captureHandlers'
import { ingestMhtmlCapture } from '@main/services/captureLifecycle'
import { closeDatabase, initDatabase } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { getCapture, setCaptureTrustedTime } from '@main/services/db/captureRepo'
import { appendManifestEntry } from '@main/services/manifest'
import { initSettings } from '@main/services/settings'
import { getStorageRoot, initStorage } from '@main/services/storage'
import { MANIFEST_FILENAME } from '@shared/constants'
import type { TrustedTime } from '@shared/types'
import { buildSyntheticToken } from '../../helpers/timestampFixtures'

// `captures:trustedTime` against a real database, storage root and manifest (#457): the known
// answers for what the Chain of custody section shows. The mirror column disagrees with the
// manifest in every case, and must not change.

describe('captures:trustedTime known answers', () => {
  let tempDir: string
  const caller: IpcCaller = { send: vi.fn() }
  const handlers = captureHandlers({
    dialog: { showSaveDialog: vi.fn() },
    shell: { openExternal: vi.fn() },
    captureLifecycle: {} as never
  })

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'bb-capture-trusted-time-'))
    initStorage(join(tempDir, 'captures'))
    await initDatabase(':memory:')
    initSettings(tempDir)
  })

  afterEach(() => {
    closeDatabase()
    rmSync(tempDir, { recursive: true, force: true })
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
    expect(getCapture(capture.id)?.trustedTimeStatus).toBe('none')
  })

  it('answers pending when the mirror claims a token the manifest lacks', async () => {
    const capture = await ingestWithMirror('rfc3161')
    const manifest = join(capture.caseDir, MANIFEST_FILENAME)
    const before = readFileSync(manifest, 'utf-8')

    expect(handlers['captures:trustedTime'](caller, capture.id)).toStrictEqual({
      trustedTime: 'pending'
    })
    expect(getCapture(capture.id)?.trustedTimeStatus).toBe('rfc3161')
    expect(readFileSync(manifest, 'utf-8')).toBe(before)
  })

  it('answers pending when the retained token attests other bytes', async () => {
    const capture = await ingestWithMirror('rfc3161')
    recordToken(capture, 'b'.repeat(64))

    expect(handlers['captures:trustedTime'](caller, capture.id)).toStrictEqual({
      trustedTime: 'pending'
    })
    expect(getCapture(capture.id)?.trustedTimeStatus).toBe('rfc3161')
  })
})
