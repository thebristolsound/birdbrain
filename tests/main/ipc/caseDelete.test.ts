import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { Readable } from 'stream'
import type { IpcCaller } from '@main/ipc/handlers'
import { caseHandlers } from '@main/ipc/caseHandlers'
import { IpcFailure } from '@main/ipcWrap'
import { ingestMhtmlCapture } from '@main/services/captureLifecycle'
import { defaultCaptureStore, type CaptureStore } from '@main/services/captureStore'
import { closeDatabase, getDb, initDatabase } from '@main/services/db/core'
import { createCase, getCase } from '@main/services/db/caseRepo'
import { getCapture } from '@main/services/db/captureRepo'
import * as manifest from '@main/services/manifest'
import { withManifestSlot } from '@main/services/manifest'
import { initSettings } from '@main/services/settings'
import { ensureCaseDir, getStorageRoot, initStorage } from '@main/services/storage'
import { MANIFEST_FILENAME } from '@shared/constants'

// `cases:delete` against a real database and storage root (#816): what is left of a Case on
// disk after the operator deletes it. caseHandlers.test.ts covers the handler with fakes.

type FetchTls = Parameters<typeof ingestMhtmlCapture>[1]
const noTls: FetchTls = async () => null

function ingest(
  caseId: string,
  {
    body = Readable.from([Buffer.from('MHTML bytes')]),
    fetchTls = noTls,
    store
  }: { body?: Readable; fetchTls?: FetchTls; store?: CaptureStore } = {}
) {
  return ingestMhtmlCapture(
    {
      caseId,
      url: 'https://example.com/harbor',
      title: 'Harbor',
      timestamp: '2026-04-05T12:00:00.000Z',
      stream: body as unknown as ReadableStream<Uint8Array>,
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
    fetchTls,
    store
  )
}

describe('cases:delete on disk', () => {
  let tempDir: string
  const caller: IpcCaller = { send: vi.fn() }
  const deactivateCase = vi.fn()

  function handlersFor(activeCaseId: string | null = null) {
    return caseHandlers({
      dialog: { showSaveDialog: vi.fn(), showOpenDialog: vi.fn() },
      sessionService: { snapshot: () => ({ activeCaseId }), deactivateCase } as never,
      remember: vi.fn()
    })
  }
  const deleteCase = async (id: string, activeCaseId: string | null = null) =>
    handlersFor(activeCaseId)['cases:delete'](caller, id)

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'bb-case-delete-'))
    initStorage(join(tempDir, 'captures'))
    await initDatabase(':memory:')
    initSettings(tempDir)
    deactivateCase.mockReset()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    closeDatabase()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('removes the case directory with its artifacts and manifest when a case is deleted', async () => {
    const { id } = createCase({ name: 'Harbor' })
    const { capture } = await ingest(id)
    const caseDir = join(getStorageRoot(), id)
    mkdirSync(join(caseDir, 'attachments'))
    writeFileSync(join(caseDir, 'attachments', 'ledger.pdf'), 'attached')
    expect(readdirSync(caseDir).sort()).toEqual(
      [
        `${capture.id}.mhtml`,
        `${capture.id}.png`,
        `${capture.id}.txt`,
        'attachments',
        MANIFEST_FILENAME
      ].sort()
    )

    await expect(deleteCase(id)).resolves.toBe(true)

    expect(getCase(id)).toBeUndefined()
    expect(existsSync(caseDir)).toBe(false)
    expect(existsSync(getStorageRoot())).toBe(true)
  })

  it('writes no manifest entry and leaves another Case as it was (ADR-0001)', async () => {
    const { id } = createCase({ name: 'Harbor' })
    const other = createCase({ name: 'North' })
    await ingest(id)
    const { capture: kept } = await ingest(other.id)
    const otherDir = join(getStorageRoot(), other.id)
    const filesOf = () =>
      readdirSync(otherDir).map((name) => [name, readFileSync(join(otherDir, name), 'utf-8')])
    const before = filesOf()
    const append = vi.spyOn(manifest, 'appendManifestEntry')

    await expect(deleteCase(id)).resolves.toBe(true)

    expect(append).not.toHaveBeenCalled()
    expect(readdirSync(getStorageRoot())).toEqual([other.id])
    expect(filesOf()).toEqual(before)
    expect(getCapture(kept.id)).toBeDefined()
  })

  it('deletes a Case whose directory was never created', async () => {
    const { id } = createCase({ name: 'Empty' })
    expect(existsSync(join(getStorageRoot(), id))).toBe(false)

    await expect(deleteCase(id)).resolves.toBe(true)
    expect(getCase(id)).toBeUndefined()
  })

  it('touches no file when there is no such Case, or when the database refuses', async () => {
    const orphan = join(ensureCaseDir('no-such-case'), 'kept.txt')
    writeFileSync(orphan, 'kept')
    await expect(deleteCase('no-such-case')).resolves.toBe(false)
    expect(existsSync(orphan)).toBe(true)

    const { id } = createCase({ name: 'Harbor' })
    const { capture } = await ingest(id)
    getDb().exec(
      "CREATE TRIGGER refuse BEFORE DELETE ON cases BEGIN SELECT RAISE(ABORT, 'refused'); END"
    )
    await expect(deleteCase(id, id)).rejects.toThrow('refused')
    expect(existsSync(join(getStorageRoot(), id, `${capture.id}.mhtml`))).toBe(true)
    expect(getCase(id)).toBeDefined()
    expect(deactivateCase).not.toHaveBeenCalled()
  })

  it('refuses an id that names no Case directory before any row goes', async () => {
    // Only the database tool in Settings can make such a row; written directly, it shows the order.
    getDb()
      .prepare(
        "INSERT INTO cases (id, name, type, created_at, updated_at) VALUES ('..', 'Odd', 'custom', '', '')"
      )
      .run()
    const beside = join(tempDir, 'beside.txt')
    writeFileSync(beside, 'kept')

    await expect(deleteCase('..')).rejects.toThrow('does not name a directory')
    expect(getCase('..')).toBeDefined()
    expect(existsSync(beside)).toBe(true)
  })

  // A read-only directory refuses the unlinks, but not on Windows and not for root.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'names the folder it could not remove, with the row gone and the session ended',
    async () => {
      const { id } = createCase({ name: 'Harbor' })
      const { capture } = await ingest(id)
      const caseDir = join(getStorageRoot(), id)
      const manifestPath = join(caseDir, MANIFEST_FILENAME)
      const chain = readFileSync(manifestPath, 'utf-8')
      // The manifest itself stays writable, so an entry the delete appended would show below.
      chmodSync(caseDir, 0o555)
      try {
        const err = await deleteCase(id, id).catch((e: unknown) => e)

        expect(err).toBeInstanceOf(IpcFailure)
        expect(err).toMatchObject({
          code: 'CASE_FILES_LEFT',
          message:
            'The case was deleted, but its files were not fully removed (EACCES). ' +
            `Some may be left in this folder: ${caseDir}`
        })
        expect(existsSync(join(caseDir, `${capture.id}.mhtml`))).toBe(true)
        expect(readFileSync(manifestPath, 'utf-8')).toBe(chain)
        expect(getCase(id)).toBeUndefined()
        expect(deactivateCase).toHaveBeenCalledOnce()
      } finally {
        chmodSync(caseDir, 0o755)
      }
    }
  )

  it('reports a Case directory that is a link, and leaves the files it points at', async () => {
    const { id } = createCase({ name: 'Moved' })
    const elsewhere = join(tempDir, 'elsewhere')
    mkdirSync(elsewhere)
    writeFileSync(join(elsewhere, 'page.mhtml'), 'kept')
    symlinkSync(elsewhere, join(getStorageRoot(), id), 'junction')

    await expect(deleteCase(id)).rejects.toMatchObject({
      code: 'CASE_FILES_LEFT',
      message: expect.stringContaining('(the folder is a symbolic link)')
    })
    expect(getCase(id)).toBeUndefined()
    expect(readFileSync(join(elsewhere, 'page.mhtml'), 'utf-8')).toBe('kept')
  })

  it('waits for the manifest slot before it deletes a row or a file', async () => {
    const { id } = createCase({ name: 'Harbor' })
    const caseDir = ensureCaseDir(id)
    let release = (): void => {}
    const held = withManifestSlot(caseDir, () => new Promise<void>((done) => (release = done)))

    const deletion = deleteCase(id)
    await new Promise((done) => setImmediate(done))
    expect(getCase(id)).toBeDefined()
    expect(existsSync(caseDir)).toBe(true)

    release()
    await held
    await expect(deletion).resolves.toBe(true)
    expect(existsSync(caseDir)).toBe(false)
  })

  it('lets an ingest that holds the slot finish, then deletes its files', async () => {
    const { id } = createCase({ name: 'Harbor' })
    let deletion: Promise<boolean> | undefined
    // The text file is written on the slot, before the Capture row.
    const store: CaptureStore = {
      ...defaultCaptureStore,
      writeText: (...args) => {
        deletion = deleteCase(id)
        return defaultCaptureStore.writeText(...args)
      }
    }

    const { capture } = await ingest(id, { store })
    expect(capture.caseId).toBe(id)
    await expect(deletion).resolves.toBe(true)
    expect(getCapture(capture.id)).toBeUndefined()
    expect(readdirSync(getStorageRoot())).toEqual([])
  })

  it('does not wait for an ingest re-fetching TLS, which then fails and leaves nothing', async () => {
    const { id } = createCase({ name: 'Harbor' })
    let deleted: boolean | undefined
    const fetchTls: FetchTls = async () => {
      expect(readdirSync(join(getStorageRoot(), id))).toHaveLength(1)
      deleted = await deleteCase(id)
      return null
    }

    await expect(ingest(id, { fetchTls })).rejects.toThrow()
    expect(deleted).toBe(true)
    expect(readdirSync(getStorageRoot())).toEqual([])
  })

  it('does not wait for an ingest still streaming, which then fails and leaves nothing', async () => {
    const { id } = createCase({ name: 'Harbor' })
    let deleted: boolean | undefined
    async function* body() {
      yield Buffer.from('first half')
      await vi.waitFor(() => expect(readdirSync(join(getStorageRoot(), id))).toHaveLength(1))
      deleted = await deleteCase(id)
      yield Buffer.from('second half')
    }

    await expect(ingest(id, { body: Readable.from(body()) })).rejects.toThrow()
    expect(deleted).toBe(true)
    expect(readdirSync(getStorageRoot())).toEqual([])
  })
})
