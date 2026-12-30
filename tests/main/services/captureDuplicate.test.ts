import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  existsSync
} from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { Readable } from 'stream'
import { createHash } from 'crypto'
import { initStorage, ensureCaseDir } from '@main/services/storage'
import { initDatabase, closeDatabase, getDb } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { getCapture, insertCapture, listCaptures } from '@main/services/db/captureRepo'
import { getExhibitSearchBuild } from '@main/services/db/searchFieldRepo'
import * as manifest from '@main/services/manifest'
import { appendManifestEntry, initManifest, verifyManifestChain } from '@main/services/manifest'
import { createCaptureStore, defaultCaptureStore } from '@main/services/captureStore'
import type { CaptureStore } from '@main/services/captureStore'
import { createCaptureLifecycle } from '@main/services/captureLifecycle'
import type { CaptureLifecycle, IngestParams } from '@main/services/captureLifecycle'
import { createSelectorLifecycle } from '@main/services/selectorLifecycle'
import type { SelectorLifecycle } from '@main/services/selectorLifecycle'
import { createSelector } from '@main/services/db/selectorRepo'
import { initInstallationId, resetInstallationId } from '@main/services/installationId'
import { initSigningKey, resetSigningKey } from '@main/services/signingKey'
import { exportCaseArchive, importCaseArchive } from '@main/services/caseArchive'
import { logger } from '@main/services/logger'
import { initSettings, updateSettings } from '@main/services/settings'
import { IMPORT_ID_MAP_FILENAME } from '@shared/constants'
import { ManifestEntrySchema } from '@shared/schemas'
import { canonicalStringify } from '@shared/verify'
import type { Capture } from '@shared/types'
import { appendFutureEntry } from '../../helpers/futureManifestEntry'
import { buildSyntheticToken } from '../../helpers/timestampFixtures'
import {
  ENGINE_FILES,
  ENGINE_HASHES,
  ENGINE_INVENTORY,
  ENGINE_SCROLL_TO_LOAD
} from '../../helpers/captureEnginePackage'
import {
  ENGINE_ENTRY_FIELDS,
  seedEngineCapture,
  type EngineEntryFields
} from '../../helpers/captureEngineCapture'

// Duplication is a same-bytes operation, so the corroboration-only TLS re-fetch
// (#123) that ingest performs would otherwise open a real socket while building
// the fixture capture.
vi.mock('@main/services/tlsCertChain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@main/services/tlsCertChain')>()
  return { ...actual, fetchCertChain: vi.fn(async () => null) }
})

// Lets one test fail the post-commit trusted-time mirror write for the
// duplicate row only (the verify path reconciles the source row and must keep
// working). Delegates to the real implementation whenever the flag is off.
const reconcileControl = vi.hoisted(() => ({ failOnDuplicateRows: false }))
vi.mock('@main/services/trustedTime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@main/services/trustedTime')>()
  const reconcileCaptureTrustedTime = (
    capture: {
      id: string
      caseId: string
      hash: string
      method?: string
    },
    store?: CaptureStore
  ) => {
    if (reconcileControl.failOnDuplicateRows && capture.method === 'duplicate') {
      throw new Error('mirror write failed')
    }
    return actual.reconcileCaptureTrustedTime(capture, store)
  }
  return { ...actual, reconcileCaptureTrustedTime }
})

const MHTML_BODY = 'From: <Saved by Chrome>\nContent-Type: multipart/related\n\nduplicate me'
const SCREENSHOT = Buffer.from('PNG-screenshot-bytes')
const TEXT = 'a phrase only this page carries'

describe('createCaptureLifecycle.duplicate (#827)', () => {
  let tempDir: string
  let caseDir: string
  let caseId: string
  let lifecycle: CaptureLifecycle
  let source: Capture

  function manifestLines(): Record<string, unknown>[] {
    return readFileSync(join(caseDir, 'manifest.jsonl'), 'utf-8')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
  }

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-duplicate-'))
    initStorage(join(tempDir, 'captures'))
    await initDatabase(':memory:')
    initSettings(tempDir)
    updateSettings({ operatorName: 'Test Operator' })
    resetInstallationId()
    initInstallationId(tempDir)
    caseId = createCase({ name: 'Duplicate' }).id
    ensureCaseDir(caseId)
    caseDir = join(tempDir, 'captures', caseId)
    initManifest(caseDir)
    lifecycle = createCaptureLifecycle({
      selectorLifecycle: { runActiveSelectorsForCapture: vi.fn() } as unknown as SelectorLifecycle
    })
    const ingested = await lifecycle.ingest({
      caseId,
      url: 'https://example.com/evidence',
      title: 'Evidence',
      timestamp: '2026-04-05T12:00:00.000Z',
      stream: Readable.from([Buffer.from(MHTML_BODY)]) as unknown as ReadableStream<Uint8Array>,
      textContent: TEXT,
      headers: { server: 'nginx' },
      browserVersion: 'Chrome/120',
      userAgent: 'Mozilla/5.0',
      httpStatus: 200,
      extensionVersion: '0.1.0',
      operatorId: 'op-source',
      operatorName: 'Original Operator',
      toolVersion: '0.1.0',
      screenshot: SCREENSHOT
    })
    source = ingested.capture
  })

  afterEach(() => {
    closeDatabase()
    resetInstallationId()
    rmSync(tempDir, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  // The Case's slot is module-wide: an ingest into the Case waits for a duplicate that holds it.
  it('holds an ingest into the Case until a duplicate holding its slot has appended', async () => {
    let releaseCopy: () => void = () => {}
    const copyHeld = new Promise<void>((resolve) => (releaseCopy = resolve))
    let copyStarted = false
    const store: CaptureStore = {
      ...defaultCaptureStore,
      copyArtifacts: async (...args) => {
        copyStarted = true
        await copyHeld
        return defaultCaptureStore.copyArtifacts(...args)
      }
    }
    const fetchTlsCertChain = vi.fn(async () => null)
    const held = createCaptureLifecycle({
      selectorLifecycle: { runActiveSelectorsForCapture: vi.fn() } as unknown as SelectorLifecycle,
      store,
      fetchTlsCertChain,
      egressIsDirect: () => true
    })

    const duplicating = held.duplicate(source.id)
    await vi.waitFor(() => expect(copyStarted).toBe(true))
    const ingesting = held.ingest({
      caseId,
      url: 'https://example.com/later',
      title: 'Later',
      timestamp: '2026-04-05T13:00:00.000Z',
      stream: Readable.from([Buffer.from('later page')]) as unknown as ReadableStream<Uint8Array>,
      textContent: 'later',
      headers: {},
      browserVersion: 'Chrome/120',
      userAgent: 'Mozilla/5.0',
      httpStatus: 200,
      operatorId: 'op-later',
      operatorName: 'Later Operator',
      toolVersion: '0.1.0'
    })
    await vi.waitFor(() => expect(fetchTlsCertChain).toHaveBeenCalledTimes(1))
    // From the re-fetch to the append is microtasks only, so an ingest the slot did not hold
    // would have appended by the next turn.
    await new Promise((resolve) => setImmediate(resolve))
    expect(manifestLines()).toHaveLength(1)

    releaseCopy()
    const duplicated = await duplicating
    const { capture } = await ingesting
    expect(duplicated.status).toBe('duplicated')
    const duplicateId = duplicated.status === 'duplicated' ? duplicated.capture.id : undefined
    expect(manifestLines().map(({ captureId }) => captureId)).toEqual([
      source.id,
      duplicateId,
      capture.id
    ])
    expect(verifyManifestChain(caseDir).valid).toBe(true)
  })

  // Three writers, with the duplicate queued behind the first ingest. A slot dropped as that
  // ingest left it would let the second ingest append beside the duplicate that then holds it.
  it('holds a second ingest behind a duplicate that queued behind the first', async () => {
    let releaseCopy: () => void = () => {}
    const copyHeld = new Promise<void>((resolve) => (releaseCopy = resolve))
    let copyStarted = false
    let duplicating: ReturnType<CaptureLifecycle['duplicate']> | undefined
    const store: CaptureStore = {
      ...defaultCaptureStore,
      // The first ingest writes its text inside the Case's slot, so the duplicate queues there.
      writeText: (...args) => {
        duplicating ??= held.duplicate(source.id)
        return defaultCaptureStore.writeText(...args)
      },
      copyArtifacts: async (...args) => {
        copyStarted = true
        await copyHeld
        return defaultCaptureStore.copyArtifacts(...args)
      }
    }
    const fetchTlsCertChain = vi.fn(async () => null)
    const held: CaptureLifecycle = createCaptureLifecycle({
      selectorLifecycle: { runActiveSelectorsForCapture: vi.fn() } as unknown as SelectorLifecycle,
      store,
      fetchTlsCertChain,
      egressIsDirect: () => true
    })
    const ingest = (name: string) =>
      held.ingest({
        caseId,
        url: `https://example.com/${name}`,
        title: name,
        timestamp: '2026-04-05T13:00:00.000Z',
        stream: Readable.from([
          Buffer.from(`${name} page`)
        ]) as unknown as ReadableStream<Uint8Array>,
        textContent: name,
        headers: {},
        browserVersion: 'Chrome/120',
        userAgent: 'Mozilla/5.0',
        httpStatus: 200,
        operatorId: 'op-later',
        operatorName: 'Later Operator',
        toolVersion: '0.1.0'
      })

    const first = await ingest('first')
    await vi.waitFor(() => expect(copyStarted).toBe(true))
    const second = ingest('second')
    await vi.waitFor(() => expect(fetchTlsCertChain).toHaveBeenCalledTimes(2))
    // As above: an ingest the slot did not hold would have appended by the next turn.
    await new Promise((resolve) => setImmediate(resolve))
    expect(manifestLines().map(({ captureId }) => captureId)).toEqual([source.id, first.capture.id])

    releaseCopy()
    const duplicated = await duplicating
    const { capture } = await second
    expect(duplicated?.status).toBe('duplicated')
    const duplicateId = duplicated?.status === 'duplicated' ? duplicated.capture.id : undefined
    expect(manifestLines().map(({ captureId }) => captureId)).toEqual([
      source.id,
      first.capture.id,
      duplicateId,
      capture.id
    ])
    expect(verifyManifestChain(caseDir).valid).toBe(true)
  })

  it('writes its own artifacts, its own signed entry, and leaves the chain valid', async () => {
    const result = await lifecycle.duplicate(source.id)

    expect(result.status).toBe('duplicated')
    if (result.status !== 'duplicated') return
    const { capture } = result

    // A second ROW, never a second reference to one file: the paths differ and
    // both exist, so deleting either capture cannot take the other's bytes.
    expect(capture.id).not.toBe(source.id)
    expect(capture.mhtmlPath).not.toBe(source.mhtmlPath)
    expect(existsSync(join(tempDir, 'captures', capture.mhtmlPath!))).toBe(true)
    expect(existsSync(join(tempDir, 'captures', source.mhtmlPath!))).toBe(true)
    expect(readFileSync(join(tempDir, 'captures', capture.mhtmlPath!), 'utf-8')).toBe(MHTML_BODY)

    // Same bytes, so the same SHA-256 — which is what lets the copy verify
    // against its own entry.
    expect(capture.hash).toBe(source.hash)
    expect(capture.screenshotHash).toBe(createHash('sha256').update(SCREENSHOT).digest('hex'))
    expect(capture.textHash).toBe(
      createHash('sha256').update(Buffer.from(TEXT, 'utf-8')).digest('hex')
    )

    const entries = manifestLines()
    expect(entries).toHaveLength(2)
    expect(entries[1].captureId).toBe(capture.id)
    expect(capture.manifestIndex).toBe(1)
    expect(verifyManifestChain(caseDir).valid).toBe(true)
    // The duplicate verifies on its own entry, not on the source's.
    await expect(lifecycle.verify(capture.id)).resolves.toMatchObject({ status: 'verified' })
    await expect(lifecycle.verify(source.id)).resolves.toMatchObject({ status: 'verified' })
  })

  it('states on the chain that it is a copy, of what, when, and by whom', async () => {
    const result = await lifecycle.duplicate(source.id)
    if (result.status !== 'duplicated') throw new Error('expected a duplicate')

    const entry = manifestLines()[1]
    // Without these three the entry is indistinguishable from a second capture
    // of the page — the one thing a duplicate must never look like.
    expect(entry.method).toBe('duplicate')
    expect(entry.duplicateOfCaptureId).toBe(source.id)
    expect(typeof entry.duplicatedAt).toBe('string')
    expect(Date.parse(entry.duplicatedAt as string)).not.toBeNaN()

    // The act is attributed to whoever asked for the copy, not to the operator
    // who captured the page.
    expect(entry.operatorName).toBe('Test Operator')
    expect(manifestLines()[0].operatorName).toBe('Original Operator')

    // The observation is still dated to when the page was seen. Dating it to
    // the copy would claim the site was visited again.
    expect(entry.timestamp).toBe('2026-04-05T12:00:00.000Z')
    expect(entry.url).toBe('https://example.com/evidence')
    expect(entry.duplicatedAt).not.toBe(entry.timestamp)

    expect(ManifestEntrySchema.safeParse(entry).success).toBe(true)
    expect(result.capture.method).toBe('duplicate')
    expect(result.capture.duplicateOfCaptureId).toBe(source.id)
  })

  it('re-anchors from the signed entry, so an edited captures row cannot reach the chain', async () => {
    // Settings → Database can hand-edit any row. The mirror is not the record.
    const { getDb } = await import('@main/services/db/core')
    getDb()
      .prepare('UPDATE captures SET url = ?, timestamp = ?, headers = ? WHERE id = ?')
      .run(
        'https://attacker.example/',
        '2020-01-01T00:00:00.000Z',
        '{"server":"forged"}',
        source.id
      )

    const result = await lifecycle.duplicate(source.id)
    if (result.status !== 'duplicated') throw new Error('expected a duplicate')

    const entry = manifestLines()[1]
    expect(entry.url).toBe('https://example.com/evidence')
    expect(entry.timestamp).toBe('2026-04-05T12:00:00.000Z')
    expect(entry.headers).toEqual({ server: 'nginx' })
    expect(result.capture.url).toBe('https://example.com/evidence')
    expect(verifyManifestChain(caseDir).valid).toBe(true)
  })

  it('re-anchors the transaction provenance the source entry holds (#797)', async () => {
    const { getDb } = await import('@main/services/db/core')
    // The status is anchored provenance now, so the copy takes it from the
    // signed entry: an edited mirror must not become the copy's chain claim.
    getDb().prepare('UPDATE captures SET http_status = ? WHERE id = ?').run(503, source.id)

    const result = await lifecycle.duplicate(source.id)
    if (result.status !== 'duplicated') throw new Error('expected a duplicate')

    const entry = manifestLines()[1]
    expect(entry.httpStatus).toBe(200)
    // The source was ingested under the URL it was requested with, so it
    // anchored no final URL and the copy claims none either.
    expect('finalUrl' in entry).toBe(false)
    expect(result.capture.httpStatus).toBe(200)
    expect(ManifestEntrySchema.safeParse(entry).success).toBe(true)
    expect(verifyManifestChain(caseDir).valid).toBe(true)
  })

  it('re-anchors the Egress the source entry records (ADR-0032)', async () => {
    const routed = createCaptureLifecycle({
      selectorLifecycle: { runActiveSelectorsForCapture: vi.fn() } as unknown as SelectorLifecycle,
      egressIsDirect: () => false
    })
    const { capture: proxied } = await routed.ingest({
      caseId,
      url: 'https://example.com/routed',
      title: 'Routed',
      timestamp: '2026-04-05T12:00:00.000Z',
      stream: Readable.from([Buffer.from(MHTML_BODY)]) as unknown as ReadableStream<Uint8Array>,
      textContent: TEXT,
      headers: {},
      browserVersion: 'Chrome/120',
      userAgent: 'birdbrain/1.0.1 Chrome/120 Electron/44',
      httpStatus: 200,
      operatorId: 'op-source',
      operatorName: 'Original Operator',
      toolVersion: '0.1.0',
      method: 'background',
      egress: { kind: 'tor', label: 'Tor Browser' }
    })

    const result = await lifecycle.duplicate(proxied.id)
    if (result.status !== 'duplicated') throw new Error('expected a duplicate')

    const entry = manifestLines().at(-1)!
    expect(entry).toMatchObject({
      method: 'duplicate',
      egressKind: 'tor',
      egressLabel: 'Tor Browser',
      userAgent: 'birdbrain/1.0.1 Chrome/120 Electron/44',
      tlsSkipped: 'egress-not-direct',
      schemaVersion: 5
    })
    expect(ManifestEntrySchema.safeParse(entry).success).toBe(true)
    expect(verifyManifestChain(caseDir).valid).toBe(true)
  })

  // Ruling 4 of 2026-11-05 (docs/plans/2026-10-31-capture-engine-stage-2.md), and the launched
  // browser's three fields beside it.
  describe('a source taken under a Persona or in a launched browser', () => {
    const PERSONA = { id: 'persona-row-id', label: 'Pseudonym A' }
    const BROWSER = {
      product: 'Chrome',
      version: '154.0.8037.97',
      family: 'chromium' as const,
      connection: 'port' as const
    }

    beforeEach(() => {
      getDb()
        .prepare("INSERT INTO personas (id, label, notes, created_at) VALUES (?, ?, '', ?)")
        .run(PERSONA.id, PERSONA.label, '2026-11-01T00:00:00.000Z')
    })

    async function ingestSource(extra: Partial<IngestParams>): Promise<Capture> {
      const { capture } = await lifecycle.ingest({
        caseId,
        url: 'https://example.com/persona',
        title: 'Persona',
        timestamp: '2026-11-05T12:00:00.000Z',
        stream: Readable.from([Buffer.from(MHTML_BODY)]) as unknown as ReadableStream<Uint8Array>,
        textContent: TEXT,
        headers: {},
        browserVersion: 'Chrome/120',
        userAgent: 'Mozilla/5.0',
        httpStatus: 200,
        operatorId: 'op-source',
        operatorName: 'Original Operator',
        toolVersion: '0.1.0',
        method: 'background',
        ...extra
      })
      return capture
    }

    async function duplicateOf(id: string): Promise<Capture> {
      const result = await lifecycle.duplicate(id)
      if (result.status !== 'duplicated') throw new Error('expected a duplicate')
      return result.capture
    }

    function personaColumns(id: string): unknown {
      return getDb().prepare('SELECT persona_id, persona_label FROM captures WHERE id = ?').get(id)
    }

    it("signs the source's Persona id and label on the copy's entry, and the row mirrors them", async () => {
      const persona = await ingestSource({ persona: PERSONA })

      const { id } = await duplicateOf(persona.id)

      const entry = manifestLines().at(-1)!
      expect(entry).toMatchObject({
        captureId: id,
        method: 'duplicate',
        duplicateOfCaptureId: persona.id,
        personaId: PERSONA.id,
        personaLabel: PERSONA.label,
        schemaVersion: 7
      })
      expect(ManifestEntrySchema.safeParse(entry).success).toBe(true)
      expect(personaColumns(id)).toEqual({ persona_id: PERSONA.id, persona_label: PERSONA.label })
      expect(verifyManifestChain(caseDir).valid).toBe(true)
      await expect(lifecycle.verify(id)).resolves.toMatchObject({ status: 'verified' })
    })

    it("takes the Persona from the source's signed entry, never its edited row", async () => {
      const persona = await ingestSource({ persona: PERSONA })
      getDb()
        .prepare('UPDATE captures SET persona_id = ?, persona_label = ? WHERE id = ?')
        .run('edited-id', 'Edited label', persona.id)

      const { id } = await duplicateOf(persona.id)

      expect(manifestLines().at(-1)).toMatchObject({
        personaId: PERSONA.id,
        personaLabel: PERSONA.label
      })
      expect(personaColumns(id)).toEqual({ persona_id: PERSONA.id, persona_label: PERSONA.label })
    })

    it("signs the launched browser's product, version, family and connection on the copy's entry", async () => {
      const launched = await ingestSource({
        method: 'launched',
        browserVersion: BROWSER.version,
        launchedBrowser: BROWSER
      })

      const { id } = await duplicateOf(launched.id)

      const entry = manifestLines().at(-1)!
      expect(entry).toMatchObject({
        method: 'duplicate',
        browserProduct: BROWSER.product,
        browserVersion: BROWSER.version,
        browserFamily: BROWSER.family,
        browserConnection: 'port',
        schemaVersion: 8
      })
      expect('personaId' in entry).toBe(false)
      expect('personaLabel' in entry).toBe(false)
      expect(ManifestEntrySchema.safeParse(entry).success).toBe(true)
      expect(getCapture(id)?.browserVersion).toBe(BROWSER.version)
      expect(personaColumns(id)).toEqual({ persona_id: null, persona_label: null })
      await expect(lifecycle.verify(id)).resolves.toMatchObject({ status: 'verified' })
    })

    // #600: the rule that took a passive source, as the schema admits on a `duplicate`.
    it("signs the rule that took a passive source on the copy's entry, beside its browser", async () => {
      const passive = await ingestSource({
        method: 'launched-passive',
        browserVersion: BROWSER.version,
        launchedBrowser: BROWSER,
        passiveRule: 'selector-match'
      })
      expect(manifestLines().at(-1)).toMatchObject({
        captureId: passive.id,
        method: 'launched-passive',
        passiveRule: 'selector-match'
      })

      const { id } = await duplicateOf(passive.id)

      const entry = manifestLines().at(-1)!
      expect(entry).toMatchObject({
        captureId: id,
        method: 'duplicate',
        duplicateOfCaptureId: passive.id,
        passiveRule: 'selector-match',
        browserProduct: BROWSER.product,
        browserConnection: 'port',
        schemaVersion: 8
      })
      expect(ManifestEntrySchema.safeParse(entry).success).toBe(true)
      expect(verifyManifestChain(caseDir).valid).toBe(true)
      await expect(lifecycle.verify(id)).resolves.toMatchObject({ status: 'verified' })
    })

    it('signs no Persona or browser key for a source with neither, and leaves the columns NULL', async () => {
      const [sourceEntry] = manifestLines().filter((line) => line.type === 'capture')

      const { id } = await duplicateOf(source.id)

      const entry = manifestLines().at(-1)!
      for (const key of [
        'personaId',
        'personaLabel',
        'browserProduct',
        'browserVersion',
        'browserFamily',
        'browserConnection'
      ]) {
        expect(key in entry, key).toBe(false)
      }
      expect(entry.schemaVersion).toBe(sourceEntry.schemaVersion)
      expect(personaColumns(id)).toEqual({ persona_id: null, persona_label: null })
    })
  })

  // D11 of docs/plans/2026-10-10-capture-engine-first-slice.md, on a source
  // built by hand: nothing acquires the two files yet.
  describe('a source whose entry carries the capture engine fields', () => {
    const ENGINE_ID = 'engine-source'
    const storeRoot = (): string => join(tempDir, 'captures')
    const seed = (fields?: EngineEntryFields): Promise<Capture> =>
      seedEngineCapture({
        caseDir,
        caseId,
        captureId: ENGINE_ID,
        store: createCaptureStore({ getRoot: storeRoot }),
        fields
      })

    it.each([
      { name: 'Bound TLS Details', fields: ENGINE_ENTRY_FIELDS },
      {
        name: 'a Bound TLS absence',
        fields: { ...ENGINE_ENTRY_FIELDS, boundTls: undefined, boundTlsAbsent: 'from-cache' }
      }
    ] satisfies Array<{ name: string; fields: EngineEntryFields }>)(
      'copies both files and re-anchors their facts, dropping $name',
      async ({ fields }) => {
        await seed(fields)
        const sourceEntry = manifestLines().at(-1)!
        expect(sourceEntry.boundTls).toEqual(fields.boundTls)
        expect(sourceEntry.boundTlsAbsent).toEqual(fields.boundTlsAbsent)

        const result = await lifecycle.duplicate(ENGINE_ID)
        if (result.status !== 'duplicated') throw new Error('expected a duplicate')

        const { id } = result.capture
        const copied = (type: string): Buffer => readFileSync(join(caseDir, `${id}.${type}`))
        expect(copied('warc.gz')).toEqual(ENGINE_FILES.transactionRecord)
        expect(copied('pdf')).toEqual(ENGINE_FILES.pdf)
        const entry = manifestLines().at(-1)!
        expect(entry).toMatchObject({
          method: 'duplicate',
          inventory: ENGINE_INVENTORY,
          scrollToLoad: ENGINE_SCROLL_TO_LOAD,
          transactionRecordHash: ENGINE_HASHES.transactionRecord,
          pdfHash: ENGINE_HASHES.pdf,
          schemaVersion: 6
        })
        expect('boundTls' in entry).toBe(false)
        expect('boundTlsAbsent' in entry).toBe(false)
        expect(ManifestEntrySchema.safeParse(entry).success).toBe(true)
        // The row mirrors the hashes the entry re-anchors (step 10 fills `pdf_hash`).
        expect(getCapture(id)).toMatchObject({
          inventory: ENGINE_INVENTORY,
          scrollToLoad: ENGINE_SCROLL_TO_LOAD,
          transactionRecordHash: ENGINE_HASHES.transactionRecord,
          pdfHash: ENGINE_HASHES.pdf
        })
        expect(verifyManifestChain(caseDir).valid).toBe(true)
        await expect(lifecycle.verify(id)).resolves.toMatchObject({ status: 'verified' })
      }
    )

    it.each(['warc.gz', 'pdf'] as const)(
      'refuses, and cleans up, when the copied .%s does not hash to its anchored value',
      async (type) => {
        await seed()
        const realStore = createCaptureStore({ getRoot: storeRoot })
        const corrupted = Buffer.from('corrupted copy')
        const corruptStore: CaptureStore = {
          ...realStore,
          copyArtifacts: async (cid, sourceId, targetId) => {
            const copied = await realStore.copyArtifacts(cid, sourceId, targetId)
            const { abs, rel } = realStore.artifactPaths(cid, targetId, type)
            writeFileSync(abs, corrupted)
            const hash = createHash('sha256').update(corrupted).digest('hex')
            return {
              ...copied,
              artifacts: { ...copied.artifacts, [type]: { rel, hash, sizeBytes: corrupted.length } }
            }
          }
        }
        const corruptLifecycle = createCaptureLifecycle({
          selectorLifecycle: {
            runActiveSelectorsForCapture: vi.fn()
          } as unknown as SelectorLifecycle,
          store: corruptStore
        })
        const before = manifestLines().length

        const result = await corruptLifecycle.duplicate(ENGINE_ID)

        expect(result).toEqual({ status: 'rejected', reason: 'copy_mismatch' })
        expect(manifestLines()).toHaveLength(before)
        expect(listCaptures(caseId)).toHaveLength(2)
        const strays = readdirSync(caseDir).filter(
          (f) => !f.startsWith(source.id) && !f.startsWith(ENGINE_ID) && f !== 'manifest.jsonl'
        )
        expect(strays).toEqual([])
      }
    )
  })

  it('copies no tags, notes or extracted data — only the bytes and their provenance', async () => {
    const { getDb } = await import('@main/services/db/core')
    const db = getDb()
    db.prepare('INSERT INTO tags (id, name, color) VALUES (?, ?, ?)').run(
      'tag-1',
      'Relevant',
      '#fff'
    )
    db.prepare('INSERT INTO exhibit_tags (exhibit_id, tag_id) VALUES (?, ?)').run(
      source.id,
      'tag-1'
    )

    const result = await lifecycle.duplicate(source.id)
    if (result.status !== 'duplicated') throw new Error('expected a duplicate')

    const tagRows = db
      .prepare('SELECT exhibit_id FROM exhibit_tags WHERE tag_id = ?')
      .all('tag-1') as Array<{ exhibit_id: string }>
    // An operator's judgement about the original is not a fact about the copy.
    expect(tagRows.map((r) => r.exhibit_id)).toEqual([source.id])
  })

  it('refuses a tampered source, writing neither an entry nor a row', async () => {
    writeFileSync(join(tempDir, 'captures', source.mhtmlPath!), 'tampered bytes')
    const before = manifestLines().length

    const result = await lifecycle.duplicate(source.id)

    expect(result).toEqual({ status: 'rejected', reason: 'not_verified', detail: 'tampered' })
    expect(manifestLines()).toHaveLength(before)
    expect(listCaptures(caseId)).toHaveLength(1)
  })

  it('refuses a source this build is too old to verify, naming that status (X25)', async () => {
    const manifestPath = join(caseDir, 'manifest.jsonl')
    writeFileSync(manifestPath, appendFutureEntry(readFileSync(manifestPath, 'utf-8'), caseId))
    const before = manifestLines().length

    const result = await lifecycle.duplicate(source.id)

    expect(result).toEqual({
      status: 'rejected',
      reason: 'not_verified',
      detail: 'verifier-too-old'
    })
    expect(manifestLines()).toHaveLength(before)
    expect(listCaptures(caseId)).toHaveLength(1)
  })

  it('refuses an MHTML capture that verifies but is anchored by no entry', async () => {
    // A pre-chain MHTML row: `computeVerification` grandfathers a capture with
    // no manifestIndex past the anchoring check, so it reports 'verified' on
    // the file hash alone. Duplicating it would write the first chain entry
    // those bytes ever had, dated and signed now — a stronger record for the
    // copy than the original it came from.
    const orphanId = 'orphan-capture'
    const bytes = 'unanchored bytes'
    writeFileSync(join(tempDir, 'captures', caseId, `${orphanId}.mhtml`), bytes)
    const orphan = insertCapture({
      id: orphanId,
      caseId,
      url: 'https://unanchored.example.com',
      title: 'Unanchored',
      hash: createHash('sha256').update(Buffer.from(bytes)).digest('hex'),
      timestamp: '2026-04-05T12:00:00.000Z',
      format: 'mhtml',
      mhtmlPath: join(caseId, `${orphanId}.mhtml`)
    })
    const before = manifestLines().length

    const result = await lifecycle.duplicate(orphan.id)

    expect(result).toEqual({
      status: 'rejected',
      reason: 'not_verified',
      detail: 'entry-unreadable'
    })
    expect(manifestLines()).toHaveLength(before)
    expect(existsSync(join(tempDir, 'captures', caseId, `${orphanId}.mhtml`))).toBe(true)
  })

  it('refuses when the chain is rewritten between the verify and the read of the entry', async () => {
    // The address changes in place and nothing is re-chained, so the entry still parses. The read
    // must verify the exact snapshot it takes values from: the verify before it read other bytes.
    const read = manifest.readCaseChains
    const path = join(caseDir, 'manifest.jsonl')
    let reads = 0
    let rewritten = ''
    vi.spyOn(manifest, 'readCaseChains').mockImplementation((dir) => {
      if (++reads === 2) {
        const text = readFileSync(path, 'utf-8')
        rewritten = text.replace('https://example.com/evidence', 'https://attacker.example/')
        expect(rewritten).not.toBe(text)
        writeFileSync(path, rewritten)
      }
      return read(dir)
    })

    expect(await lifecycle.duplicate(source.id)).toEqual({
      status: 'rejected',
      reason: 'not_verified',
      detail: 'entry-unreadable'
    })
    expect(rewritten).not.toBe('')
    expect(readFileSync(path, 'utf-8')).toBe(rewritten)
    expect(listCaptures(caseId)).toHaveLength(1)
  })

  it('refuses, and cleans up, when the copy on disk does not hash to the anchored content', async () => {
    // The window between the verify above and the copy: the source file
    // changing mid-copy must not produce a duplicate that verifies against an
    // entry describing bytes it does not have.
    const realStore = createCaptureStore({ getRoot: () => join(tempDir, 'captures') })
    const shortCopyStore: CaptureStore = {
      ...realStore,
      copyArtifacts: async (cid, sourceId, targetId) => {
        const copied = await realStore.copyArtifacts(cid, sourceId, targetId)
        const { abs, rel } = realStore.artifactPaths(cid, targetId, 'mhtml')
        writeFileSync(abs, 'truncated')
        return {
          ...copied,
          artifacts: {
            ...copied.artifacts,
            mhtml: {
              rel,
              hash: createHash('sha256').update(Buffer.from('truncated')).digest('hex'),
              sizeBytes: 'truncated'.length
            }
          }
        }
      }
    }
    const lifecycleWithShortCopy = createCaptureLifecycle({
      selectorLifecycle: { runActiveSelectorsForCapture: vi.fn() } as unknown as SelectorLifecycle,
      store: shortCopyStore
    })
    const before = manifestLines().length

    const result = await lifecycleWithShortCopy.duplicate(source.id)

    expect(result).toEqual({ status: 'rejected', reason: 'copy_mismatch' })
    expect(manifestLines()).toHaveLength(before)
    expect(listCaptures(caseId)).toHaveLength(1)
    // The half-written copy is removed, so no unreferenced bytes are left in
    // the case directory for an orphan scan to find later.
    const { readdirSync } = await import('fs')
    const strays = readdirSync(join(tempDir, 'captures', caseId)).filter(
      (f) => !f.startsWith(source.id) && f !== 'manifest.jsonl'
    )
    expect(strays).toEqual([])
  })

  it.each(['png', 'txt'] as const)(
    'refuses, and cleans up, when the copied %s sidecar does not hash to its anchored value',
    async (type) => {
      // The same window, for each sidecar: the source's entry anchors its hash,
      // so a copy that lands different bytes must not be signed over — the
      // entry would describe a file the duplicate does not have.
      const realStore = createCaptureStore({ getRoot: () => join(tempDir, 'captures') })
      const corruptStore: CaptureStore = {
        ...realStore,
        copyArtifacts: async (cid, sourceId, targetId) => {
          const copied = await realStore.copyArtifacts(cid, sourceId, targetId)
          const { abs, rel } = realStore.artifactPaths(cid, targetId, type)
          writeFileSync(abs, 'corrupted-sidecar')
          return {
            ...copied,
            artifacts: {
              ...copied.artifacts,
              [type]: {
                rel,
                hash: createHash('sha256').update(Buffer.from('corrupted-sidecar')).digest('hex'),
                sizeBytes: 'corrupted-sidecar'.length
              }
            }
          }
        }
      }
      const lifecycleWithCorruptSidecar = createCaptureLifecycle({
        selectorLifecycle: {
          runActiveSelectorsForCapture: vi.fn()
        } as unknown as SelectorLifecycle,
        store: corruptStore
      })
      const before = manifestLines().length

      const result = await lifecycleWithCorruptSidecar.duplicate(source.id)

      expect(result).toEqual({ status: 'rejected', reason: 'copy_mismatch' })
      expect(manifestLines()).toHaveLength(before)
      expect(listCaptures(caseId)).toHaveLength(1)
      const { readdirSync } = await import('fs')
      const strays = readdirSync(join(tempDir, 'captures', caseId)).filter(
        (f) => !f.startsWith(source.id) && f !== 'manifest.jsonl'
      )
      expect(strays).toEqual([])
    }
  )

  it('anchors for the copy only what the source entry anchors — unanchored sidecars gain none', async () => {
    // A chain-era capture from before sidecar anchoring (#118): its signed
    // entry records no screenshotHash/textHash, so verify skips its sidecar
    // files entirely — including a tampered one. Anchoring a freshly computed
    // hash over the copy would hand those unchecked bytes the first chain
    // anchor they ever had; the copy must stay exactly as unanchored as its
    // source.
    const preId = 'pre-sidecar-capture'
    const bytes = 'pre-sidecar-anchoring capture'
    const contentHash = createHash('sha256').update(Buffer.from(bytes)).digest('hex')
    writeFileSync(join(caseDir, `${preId}.mhtml`), bytes)
    writeFileSync(join(caseDir, `${preId}.png`), 'screenshot nobody ever anchored')
    const { withCaptureEntry } = await import('@main/services/manifest')
    const pre = await withCaptureEntry(
      caseDir,
      {
        captureId: preId,
        caseId,
        url: 'https://example.com/pre-118',
        timestamp: '2026-01-01T00:00:00.000Z',
        contentHash,
        sizeBytes: bytes.length,
        operatorId: 'op-old',
        operatorName: 'Old Operator',
        toolVersion: '0.0.9'
      },
      (m) =>
        insertCapture({
          id: preId,
          caseId,
          url: 'https://example.com/pre-118',
          title: 'Pre-sidecar-anchoring',
          hash: contentHash,
          timestamp: '2026-01-01T00:00:00.000Z',
          format: 'mhtml',
          mhtmlPath: join(caseId, `${preId}.mhtml`),
          screenshotPath: join(caseId, `${preId}.png`),
          manifestIndex: m.index,
          prevHash: m.prevHash,
          entryHash: m.entryHash
        })
    )

    const result = await lifecycle.duplicate(pre.id)

    expect(result.status).toBe('duplicated')
    if (result.status !== 'duplicated') return
    const entry = manifestLines().at(-1)!
    // OMITTED, not re-computed: the screenshot file is copied so the duplicate
    // stays usable, but its bytes are anchored by nothing, same as the source.
    expect('screenshotHash' in entry).toBe(false)
    expect('textHash' in entry).toBe(false)
    expect(result.capture.screenshotHash).toBeUndefined()
    expect(result.capture.textHash).toBeUndefined()
    expect(existsSync(join(tempDir, 'captures', result.capture.screenshotPath!))).toBe(true)
    expect(verifyManifestChain(caseDir).valid).toBe(true)
    await expect(lifecycle.verify(result.capture.id)).resolves.toMatchObject({
      status: 'verified'
    })
  })

  it('rolls back the entry and removes the copy when the row insert fails', async () => {
    const captureRepo = await import('@main/services/db/captureRepo')
    const boom = new Error('insert failed')
    vi.spyOn(captureRepo, 'insertCapture').mockImplementation(() => {
      throw boom
    })
    const before = manifestLines().length

    await expect(lifecycle.duplicate(source.id)).rejects.toThrow(boom)

    // The write-ahead seam truncates its own entry; the copied artifacts are
    // namespaced by the new id, so cleaning them up cannot touch the source.
    expect(manifestLines()).toHaveLength(before)
    const { readdirSync } = await import('fs')
    const strays = readdirSync(join(tempDir, 'captures', caseId)).filter(
      (f) => !f.startsWith(source.id) && f !== 'manifest.jsonl'
    )
    expect(strays).toEqual([])
  })

  it('logs, rather than swallows, a cleanup that fails after a pre-commit failure', async () => {
    // The original failure is what the caller must see, so the cleanup error
    // cannot be thrown over it — but the copies it failed to remove are
    // unreferenced bytes in the case directory, and an unlogged one is
    // unattributable when an orphan scan finds it later.
    const captureRepo = await import('@main/services/db/captureRepo')
    const boom = new Error('insert failed')
    const cleanupBoom = new Error('unlink failed')
    vi.spyOn(captureRepo, 'insertCapture').mockImplementation(() => {
      throw boom
    })
    const realStore = createCaptureStore({ getRoot: () => join(tempDir, 'captures') })
    const unremovableStore: CaptureStore = {
      ...realStore,
      deleteArtifacts: () => {
        throw cleanupBoom
      }
    }
    const errorSpy = vi.spyOn(logger, 'error').mockReturnValue('')
    const lifecycleWithFailingCleanup = createCaptureLifecycle({
      selectorLifecycle: { runActiveSelectorsForCapture: vi.fn() } as unknown as SelectorLifecycle,
      store: unremovableStore
    })

    await expect(lifecycleWithFailingCleanup.duplicate(source.id)).rejects.toThrow(boom)

    expect(errorSpy).toHaveBeenCalledWith(
      'captureLifecycle',
      'captureLifecycle.duplicate_cleanup_failed',
      expect.anything(),
      cleanupBoom
    )
  })

  it("refuses when the row's manifestIndex points at another capture's same-hash entry", async () => {
    // Duplicates share content hashes by design, and verification binds
    // manifestIndex by content hash — so a hand-edited index can land on a
    // sibling's entry and still verify. The entry must also name the row it is
    // being read for, or the sibling's url/timestamp/headers would be re-signed
    // as this source's provenance.
    const first = await lifecycle.duplicate(source.id)
    if (first.status !== 'duplicated') throw new Error('expected a duplicate')

    const { getDb } = await import('@main/services/db/core')
    getDb().prepare('UPDATE captures SET manifest_index = ? WHERE id = ?').run(1, source.id)
    const before = manifestLines().length

    const result = await lifecycle.duplicate(source.id)

    expect(result).toEqual({
      status: 'rejected',
      reason: 'not_verified',
      detail: 'entry-mismatch'
    })
    expect(manifestLines()).toHaveLength(before)
  })

  it("indexes the copy's own .txt bytes, never the source's editable text mirror", async () => {
    // `capture_texts` is a hand-editable mirror; the copied .txt artifact is
    // what the duplicate's entry anchors. A drifted mirror must not make the
    // copy searchable for bytes it does not own.
    const { getDb } = await import('@main/services/db/core')
    getDb()
      .prepare('UPDATE capture_texts SET content = ? WHERE capture_id = ?')
      .run('drifted mirror text', source.id)

    const result = await lifecycle.duplicate(source.id)
    if (result.status !== 'duplicated') throw new Error('expected a duplicate')

    const { getCaptureTextContent } = await import('@main/services/db/captureRepo')
    expect(getCaptureTextContent(result.capture.id)).toBe(TEXT)
  })

  // Case search field records (docs/plans/2026-10-09-case-retrieval-first-slice.md, D5).
  it("builds the copy's own search field records on the next tick", async () => {
    const result = await lifecycle.duplicate(source.id)
    if (result.status !== 'duplicated') throw new Error('expected a duplicate')
    expect(getExhibitSearchBuild(result.capture.id)).toBeUndefined()

    await new Promise<void>((resolve) => setImmediate(resolve))

    expect(getExhibitSearchBuild(result.capture.id)).toMatchObject({
      caseId,
      contentHash: source.hash,
      textHash: createHash('sha256').update(Buffer.from(TEXT, 'utf-8')).digest('hex'),
      outcome: 'built'
    })
  })

  // A copy is matched against the case's active selectors like an ingested capture, and
  // its matches carry the capture-time origin (#1082).
  it("matches the copy's own text against the active selectors on the next tick", async () => {
    const selector = createSelector({ caseId, pattern: 'only this page' })
    createSelector({ caseId, pattern: 'drifted mirror' })
    // A drifted source mirror matches only the second selector, so a row for the first and none
    // for the second shows the copy was matched on its copied .txt bytes.
    getDb()
      .prepare('UPDATE capture_texts SET content = ? WHERE capture_id = ?')
      .run('drifted mirror text', source.id)
    const matching = createCaptureLifecycle({
      selectorLifecycle: createSelectorLifecycle({ emitRematched: vi.fn() })
    })

    const result = await matching.duplicate(source.id)
    if (result.status !== 'duplicated') throw new Error('expected a duplicate')
    await new Promise<void>((resolve) => setImmediate(resolve))

    const rows = getDb()
      .prepare(
        'SELECT selector_id, matched_at, match_origin FROM selector_matches WHERE capture_id = ?'
      )
      .all(result.capture.id) as Array<{
      selector_id: string
      matched_at: string | null
      match_origin: string | null
    }>
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ selector_id: selector.id, match_origin: 'capture-time' })
    expect(rows[0].matched_at).toEqual(expect.any(String))
  })

  // The copy records what its source's row says about the page's text, and is matched by it (#2164).
  it.each([
    { source: 'no text', textContent: undefined, legacy: false, stored: 0, calls: 0 },
    { source: 'empty text', textContent: '', legacy: false, stored: 1, calls: 1 },
    {
      source: 'empty text, from before the column',
      textContent: '',
      legacy: true,
      stored: null,
      calls: 0
    }
  ])('runs selectors $calls times for a copy of $source', async (expected) => {
    const runActiveSelectorsForCapture = vi.fn()
    const stubbed = createCaptureLifecycle({
      selectorLifecycle: { runActiveSelectorsForCapture } as unknown as SelectorLifecycle
    })
    const { capture: textless } = await stubbed.ingest({
      caseId,
      url: 'https://example.com/no-text',
      title: 'No text',
      timestamp: '2026-04-05T12:00:00.000Z',
      stream: Readable.from([Buffer.from(MHTML_BODY)]) as unknown as ReadableStream<Uint8Array>,
      textContent: expected.textContent,
      headers: {},
      browserVersion: 'Chrome/120',
      userAgent: 'Mozilla/5.0',
      httpStatus: 200,
      operatorId: 'op-source',
      operatorName: 'Original Operator',
      toolVersion: '0.1.0'
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    if (expected.legacy) {
      getDb().prepare('UPDATE captures SET text_read = NULL WHERE id = ?').run(textless.id)
    }
    runActiveSelectorsForCapture.mockClear()

    const result = await stubbed.duplicate(textless.id)
    if (result.status !== 'duplicated') throw new Error('expected a duplicate')
    await new Promise<void>((resolve) => setImmediate(resolve))

    const { id } = result.capture
    expect(
      getDb().prepare('SELECT text_read, text_hash FROM captures WHERE id = ?').get(id)
    ).toEqual({ text_read: expected.stored, text_hash: null })
    expect(existsSync(join(caseDir, `${id}.txt`))).toBe(false)
    expect(runActiveSelectorsForCapture.mock.calls).toEqual(
      expected.calls === 1 ? [[id, caseId, '']] : []
    )
  })

  it('keeps the committed entry, row and files when the post-commit mirror write fails', async () => {
    // reconcileCaptureTrustedTime runs AFTER withCaptureEntry commits. A
    // failure there must not reach the artifact cleanup: the entry and row are
    // permanent by then, and deleting the files would strand a committed
    // capture without its evidence. The mirror is rebuildable — it self-heals
    // on the next read — so the duplicate still reports success.
    reconcileControl.failOnDuplicateRows = true
    const result = await lifecycle.duplicate(source.id).finally(() => {
      reconcileControl.failOnDuplicateRows = false
    })

    expect(result.status).toBe('duplicated')
    if (result.status !== 'duplicated') return
    expect(manifestLines()).toHaveLength(2)
    expect(getCapture(result.capture.id)).toBeDefined()
    expect(existsSync(join(tempDir, 'captures', result.capture.mhtmlPath!))).toBe(true)
    // The skipped mirror write self-heals: verify reconciles on read.
    await expect(lifecycle.verify(result.capture.id)).resolves.toMatchObject({
      status: 'verified',
      trustedTime: 'pending'
    })
  })

  // #943. The storage root's manifest records the source of `beforeEach` only, so this body is
  // one it holds no entry for.
  it("resolves the copy's status from the injected store's manifest", async () => {
    const otherRoot = join(tempDir, 'other-captures')
    const store = createCaptureStore({ getRoot: () => otherRoot })
    const otherCaseDir = store.caseDir(caseId)
    expect(otherCaseDir).not.toBe(caseDir)
    mkdirSync(otherCaseDir, { recursive: true })
    initManifest(otherCaseDir)
    const elsewhere = createCaptureLifecycle({
      selectorLifecycle: { runActiveSelectorsForCapture: vi.fn() } as unknown as SelectorLifecycle,
      store
    })
    const { capture } = await elsewhere.ingest({
      caseId,
      url: 'https://example.com/elsewhere',
      title: 'Elsewhere',
      timestamp: '2026-04-05T12:00:00.000Z',
      stream: Readable.from([
        Buffer.from('a page in another store')
      ]) as unknown as ReadableStream<Uint8Array>,
      textContent: 'elsewhere',
      headers: {},
      browserVersion: 'Chrome/120',
      userAgent: 'Mozilla/5.0',
      httpStatus: 200,
      operatorId: 'op-source',
      operatorName: 'Original Operator',
      toolVersion: '0.1.0'
    })
    const token = buildSyntheticToken({
      contentHash: capture.hash,
      genTime: new Date('2026-05-30T09:05:00.000Z'),
      tsaDnsName: 'tsa.example.com'
    })
    appendManifestEntry(otherCaseDir, {
      type: 'timestamp',
      caseId,
      captureContentHash: capture.hash,
      timestamp: '2026-05-30T09:05:00.000Z',
      tsaToken: token.toString('base64'),
      operatorId: 'op-1',
      operatorName: 'Op',
      toolVersion: '0.1.0'
    })

    const result = await elsewhere.duplicate(capture.id)

    if (result.status !== 'duplicated') throw new Error('expected a duplicate')
    expect(getCapture(result.capture.id)?.trustedTimeStatus).toBe('rfc3161')
  })

  it('refuses a legacy html capture, which has no entry to copy provenance from', async () => {
    const legacy = insertCapture({
      caseId,
      url: 'https://legacy.example.com',
      title: 'Legacy',
      hash: 'x'.repeat(64),
      timestamp: '2026-04-05T12:00:00.000Z'
    })
    const before = manifestLines().length

    const result = await lifecycle.duplicate(legacy.id)

    expect(result).toEqual({ status: 'rejected', reason: 'not_verified', detail: 'legacy' })
    expect(manifestLines()).toHaveLength(before)
  })

  it('refuses when no operator name is set, the gate ingest applies', async () => {
    updateSettings({ operatorName: '' })
    const before = manifestLines().length

    const result = await lifecycle.duplicate(source.id)

    expect(result).toEqual({ status: 'rejected', reason: 'operator_name_required' })
    expect(manifestLines()).toHaveLength(before)
    expect(listCaptures(caseId)).toHaveLength(1)
  })

  it('reports not_found for an unknown id and touches nothing', async () => {
    const before = manifestLines().length
    const result = await lifecycle.duplicate('no-such-capture')
    expect(result).toEqual({ status: 'rejected', reason: 'not_found' })
    expect(manifestLines()).toHaveLength(before)
  })

  it('duplicates a duplicate, linking to the row it was actually copied from', async () => {
    const first = await lifecycle.duplicate(source.id)
    if (first.status !== 'duplicated') throw new Error('expected a duplicate')
    const second = await lifecycle.duplicate(first.capture.id)
    if (second.status !== 'duplicated') throw new Error('expected a duplicate')

    // Not source.id: the chain records the copy that was made, not the ultimate
    // origin, and following the links one hop at a time is what reconstructs it.
    expect(second.capture.duplicateOfCaptureId).toBe(first.capture.id)
    expect(manifestLines()).toHaveLength(3)
    expect(verifyManifestChain(caseDir).valid).toBe(true)
  })

  it('remaps the duplication link on archive import, like supersedes', async () => {
    // The manifest keeps the ids the source installation used — the chain is
    // immutable — so this column is the only link that survives a case moving
    // between installations. Left unremapped it would point at an id that does
    // not exist here, and the copy would read as having no source at all.
    const { collectCapturesForCase, importCaptureRows } =
      await import('@main/services/db/captureRepo')
    const result = await lifecycle.duplicate(source.id)
    if (result.status !== 'duplicated') throw new Error('expected a duplicate')

    const rows = collectCapturesForCase(caseId)
    const newCaseId = createCase({ name: 'Imported' }).id
    const mapId = (id: string) => `imported-${id}`
    importCaptureRows(rows, {
      newCaseId,
      mapId,
      mapTag: (id: string) => id,
      getText: () => ''
    })

    const imported = collectCapturesForCase(newCaseId).find(
      (r) => r.id === mapId(result.capture.id)
    ) as Record<string, unknown>
    expect(imported.duplicate_of_capture_id).toBe(mapId(source.id))
    expect(imported.method).toBe('duplicate')
  })

  it('resolves the trusted-time mirror from the manifest, by content hash', async () => {
    const { listPendingTimestampCaptures } = await import('@main/services/db/captureRepo')
    const result = await lifecycle.duplicate(source.id)
    if (result.status !== 'duplicated') throw new Error('expected a duplicate')

    // The source is a v2 capture with no token yet, and the duplicate carries
    // its content hash, so both resolve to the same axis value. No separate
    // hand-off to the timestamp worker is made for the copy; the mirror is
    // reconciled from the manifest, which is what puts it in the retry queue.
    expect(getCapture(result.capture.id)!.trustedTimeStatus).toBe('pending')
    expect(getCapture(source.id)!.trustedTimeStatus).toBe('pending')
    const queued = listPendingTimestampCaptures().map((c) => c.id)
    expect(queued).toContain(result.capture.id)
    // Whichever row the worker stamps, the token anchors the shared content
    // hash — so it dates the original observation for both rows, and neither
    // gains a claim the other lacks.
    expect(result.capture.hash).toBe(source.hash)
  })

  it('leaves the source untouched, including its manifest entry', async () => {
    const entryBefore = manifestLines()[0]
    // The verification cache and the trusted-time mirror are rebuildable
    // columns that the gate's verify refreshes, exactly as pressing Verify
    // would. Everything a reader relies on is compared.
    const REBUILDABLE = [
      'lastVerifiedAt',
      'lastVerifiedHash',
      'lastVerifiedStatus',
      'trustedTimeStatus'
    ]
    const evidential = (id: string) =>
      Object.fromEntries(
        Object.entries(getCapture(id)!).filter(([key]) => !REBUILDABLE.includes(key))
      )
    const rowBefore = evidential(source.id)

    await lifecycle.duplicate(source.id)

    expect(manifestLines()[0]).toEqual(entryBefore)
    expect(evidential(source.id)).toEqual(rowBefore)
  })
})

// A case that arrived by archive import is the case the entry-to-row binding
// has to survive: the manifest is immutable, so every capture entry it brought
// with it still names the SOURCE installation's case id and capture ids, while
// import mints a fresh case id and remaps any capture id that collided with a
// local row. Refusing those is refusing to duplicate imported evidence at all —
// the exchange path this app exists to support.
describe('createCaptureLifecycle.duplicate on an imported case (#827)', () => {
  let tempDir: string
  let sourceCaseId: string
  let lifecycle: CaptureLifecycle
  let source: Capture
  let archivePath: string

  const importedCaseDir = (caseId: string): string => join(tempDir, 'captures', caseId)

  function manifestLinesFor(caseId: string): Record<string, unknown>[] {
    return readFileSync(join(importedCaseDir(caseId), 'manifest.jsonl'), 'utf-8')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
  }

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-duplicate-import-'))
    initStorage(join(tempDir, 'captures'))
    await initDatabase(':memory:')
    initSettings(tempDir)
    updateSettings({ operatorName: 'Test Operator' })
    resetInstallationId()
    initInstallationId(tempDir)
    resetSigningKey()
    await initSigningKey(tempDir, { confirmUnprotectedKey: () => true })
    sourceCaseId = createCase({ name: 'Exported' }).id
    ensureCaseDir(sourceCaseId)
    initManifest(join(tempDir, 'captures', sourceCaseId))
    lifecycle = createCaptureLifecycle({
      selectorLifecycle: { runActiveSelectorsForCapture: vi.fn() } as unknown as SelectorLifecycle
    })
    const ingested = await lifecycle.ingest({
      caseId: sourceCaseId,
      url: 'https://example.com/evidence',
      title: 'Evidence',
      timestamp: '2026-04-05T12:00:00.000Z',
      stream: Readable.from([Buffer.from(MHTML_BODY)]) as unknown as ReadableStream<Uint8Array>,
      textContent: TEXT,
      headers: { server: 'nginx' },
      browserVersion: 'Chrome/120',
      userAgent: 'Mozilla/5.0',
      httpStatus: 200,
      extensionVersion: '0.1.0',
      operatorId: 'op-source',
      operatorName: 'Original Operator',
      toolVersion: '0.1.0',
      screenshot: SCREENSHOT
    })
    source = ingested.capture
    archivePath = join(tempDir, 'case.birdbrain')
    await exportCaseArchive(sourceCaseId, archivePath)
  })

  afterEach(() => {
    closeDatabase()
    resetInstallationId()
    resetSigningKey()
    rmSync(tempDir, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  async function importArchive(): Promise<{ caseId: string; capture: Capture }> {
    const { newCaseId } = await importCaseArchive(archivePath)
    return { caseId: newCaseId, capture: listCaptures(newCaseId)[0] }
  }

  it('duplicates an imported capture whose entry still names the source case', async () => {
    // Ids are free here (the source case is gone), so the row keeps its
    // original id and the ONLY difference is the case id the entry carries.
    const { getDb } = await import('@main/services/db/core')
    getDb().prepare('DELETE FROM cases WHERE id = ?').run(sourceCaseId)
    const { caseId, capture } = await importArchive()
    expect(capture.id).toBe(source.id)
    expect(caseId).not.toBe(sourceCaseId)
    await expect(lifecycle.verify(capture.id)).resolves.toMatchObject({ status: 'verified' })

    const result = await lifecycle.duplicate(capture.id)

    expect(result.status).toBe('duplicated')
    if (result.status !== 'duplicated') return
    // The copy belongs to the case it was made in, and stands up on its own.
    expect(result.capture.caseId).toBe(caseId)
    expect(result.capture.duplicateOfCaptureId).toBe(capture.id)
    expect(manifestLinesFor(caseId).at(-1)!.caseId).toBe(caseId)
    expect(verifyManifestChain(importedCaseDir(caseId)).valid).toBe(true)
    await expect(lifecycle.verify(result.capture.id)).resolves.toMatchObject({
      status: 'verified'
    })
  })

  it('duplicates an imported capture whose row id the import remapped', async () => {
    // The source case is still here, so every id collides and import allocates
    // new ones. The entry names the old id; only the id map the import entry
    // anchors by hash can say those are the same capture.
    const { caseId, capture } = await importArchive()
    expect(capture.id).not.toBe(source.id)

    const result = await lifecycle.duplicate(capture.id)

    expect(result.status).toBe('duplicated')
    if (result.status !== 'duplicated') return
    expect(result.capture.duplicateOfCaptureId).toBe(capture.id)
    expect(verifyManifestChain(importedCaseDir(caseId)).valid).toBe(true)
    await expect(lifecycle.verify(result.capture.id)).resolves.toMatchObject({
      status: 'verified'
    })
  })

  it('still refuses an index repointed at a same-hash sibling inside an imported case', async () => {
    // Resolving imported ids must not cost the binding its teeth: within the
    // imported case, an edited index landing on a sibling's same-hash entry is
    // refused exactly as it is in a native case.
    const { getDb } = await import('@main/services/db/core')
    const { caseId, capture } = await importArchive()
    const first = await lifecycle.duplicate(capture.id)
    if (first.status !== 'duplicated') throw new Error('expected a duplicate')
    getDb()
      .prepare('UPDATE captures SET manifest_index = ? WHERE id = ?')
      .run(first.capture.manifestIndex, capture.id)
    const before = manifestLinesFor(caseId).length

    const result = await lifecycle.duplicate(capture.id)

    expect(result).toEqual({
      status: 'rejected',
      reason: 'not_verified',
      detail: 'entry-mismatch'
    })
    expect(manifestLinesFor(caseId)).toHaveLength(before)
  })

  it('refuses a remapped row when the id map is gone from the case directory', async () => {
    // Nothing recreates the map, and the chain cannot say what a missing file
    // used to contain — so a row whose id the import changed becomes
    // unresolvable, and the binding refuses rather than assuming.
    const { caseId, capture } = await importArchive()
    rmSync(join(importedCaseDir(caseId), IMPORT_ID_MAP_FILENAME))
    const before = manifestLinesFor(caseId).length

    const result = await lifecycle.duplicate(capture.id)

    expect(result).toEqual({
      status: 'rejected',
      reason: 'not_verified',
      detail: 'entry-mismatch'
    })
    expect(manifestLinesFor(caseId)).toHaveLength(before)
  })

  it('refuses when the id map does not hash to what the import entry anchors', async () => {
    // The map is a plain file in the case directory. It is trusted only because
    // the signed import entry records its digest — rewritten, it says nothing,
    // and a remapped row falls back to failing closed.
    const { caseId, capture } = await importArchive()
    const mapPath = join(importedCaseDir(caseId), IMPORT_ID_MAP_FILENAME)
    const map = JSON.parse(readFileSync(mapPath, 'utf-8')) as {
      remapped: Record<string, string>
    }
    map.remapped['00000000-0000-4000-8000-000000000000'] = capture.id
    writeFileSync(mapPath, JSON.stringify(map, null, 2))
    const before = manifestLinesFor(caseId).length

    const result = await lifecycle.duplicate(capture.id)

    expect(result).toEqual({
      status: 'rejected',
      reason: 'not_verified',
      detail: 'entry-mismatch'
    })
    expect(manifestLinesFor(caseId)).toHaveLength(before)
  })

  // #1017: the renamed Case archived again. Its archive carries the first
  // import's id map, and the second import keeps it beside its own.
  async function importTwice({ freshDatabase }: { freshDatabase: boolean }): Promise<{
    caseId: string
    capture: Capture
  }> {
    const first = await importArchive()
    expect(first.capture.id).not.toBe(source.id)
    const again = join(tempDir, 'again.birdbrain')
    await exportCaseArchive(first.caseId, again)
    if (freshDatabase) {
      closeDatabase()
      await initDatabase(':memory:')
    }
    const { newCaseId } = await importCaseArchive(again)
    return { caseId: newCaseId, capture: listCaptures(newCaseId)[0] }
  }

  const carriedMapPath = (caseId: string): string => {
    const dir = join(importedCaseDir(caseId), 'import-id-maps')
    const [name] = readdirSync(dir)
    return join(dir, name)
  }

  async function expectDuplicated(caseId: string, capture: Capture): Promise<void> {
    const result = await lifecycle.duplicate(capture.id)

    expect(result.status).toBe('duplicated')
    if (result.status !== 'duplicated') return
    expect(result.capture.duplicateOfCaptureId).toBe(capture.id)
    expect(verifyManifestChain(importedCaseDir(caseId)).valid).toBe(true)
    await expect(lifecycle.verify(result.capture.id)).resolves.toMatchObject({
      status: 'verified'
    })
  }

  it('duplicates a capture renamed at the first of two imports (#1017)', async () => {
    // Another installation's database, so the second import keeps every id.
    const { caseId, capture } = await importTwice({ freshDatabase: true })

    await expectDuplicated(caseId, capture)
  })

  it('duplicates a capture renamed at both imports (#1017)', async () => {
    const { caseId, capture } = await importTwice({ freshDatabase: false })

    await expectDuplicated(caseId, capture)
  })

  it('duplicates a renamed capture when the earlier map holds more ids than SQLite binds', async () => {
    // SQLite binds at most 32,766 parameters, so the earlier map renames
    // more rows than one IN (...) over its ids could take.
    const { getDb } = await import('@main/services/db/core')
    const insert = getDb().prepare(
      'INSERT INTO notes (id, case_id, created_at, updated_at) VALUES (?, ?, ?, ?)'
    )
    getDb().transaction(() => {
      for (let i = 0; i < 16_400; i++) {
        insert.run(
          `note-${i}`,
          sourceCaseId,
          '2026-04-05T12:00:00.000Z',
          '2026-04-05T12:00:00.000Z'
        )
      }
    })()
    await exportCaseArchive(sourceCaseId, archivePath)
    const { caseId, capture } = await importTwice({ freshDatabase: true })

    await expectDuplicated(caseId, capture)
  }, 30_000)

  it('refuses a capture renamed at an earlier import when its carried map is gone', async () => {
    const { caseId, capture } = await importTwice({ freshDatabase: true })
    rmSync(carriedMapPath(caseId))
    const before = manifestLinesFor(caseId).length

    const result = await lifecycle.duplicate(capture.id)

    expect(result).toEqual({
      status: 'rejected',
      reason: 'not_verified',
      detail: 'entry-mismatch'
    })
    expect(manifestLinesFor(caseId)).toHaveLength(before)
  })

  it('refuses a capture renamed at an earlier import when its carried map no longer hashes to its import entry', async () => {
    const { caseId, capture } = await importTwice({ freshDatabase: true })
    const mapPath = carriedMapPath(caseId)
    const map = JSON.parse(readFileSync(mapPath, 'utf-8')) as {
      remapped: Record<string, string>
    }
    map.remapped['00000000-0000-4000-8000-000000000000'] = 'a-fresh-id'
    writeFileSync(mapPath, canonicalStringify(map))
    const before = manifestLinesFor(caseId).length

    const result = await lifecycle.duplicate(capture.id)

    expect(result).toEqual({
      status: 'rejected',
      reason: 'not_verified',
      detail: 'entry-mismatch'
    })
    expect(manifestLinesFor(caseId)).toHaveLength(before)
  })
})
