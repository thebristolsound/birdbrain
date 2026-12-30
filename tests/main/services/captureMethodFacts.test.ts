import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { createHash, createSign, generateKeyPairSync } from 'crypto'
import { initStorage, ensureCaseDir } from '@main/services/storage'
import { initDatabase, closeDatabase, getDb } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { getCapture, insertCapture } from '@main/services/db/captureRepo'
import { getExhibit } from '@main/services/db/exhibitRepo'
import * as manifest from '@main/services/manifest'
import { createCaptureStore, type CaptureStore } from '@main/services/captureStore'
import { createCaptureLifecycle } from '@main/services/captureLifecycle'
import type { SelectorLifecycle } from '@main/services/selectorLifecycle'
import {
  getInstallationId,
  initInstallationId,
  resetInstallationId
} from '@main/services/installationId'
import { getPublicKeyPem, signEntryHash } from '@main/services/signingKey'
import { initSettings, updateSettings } from '@main/services/settings'
import {
  readBackgroundPersonaLabel,
  readCaptureMethodFacts
} from '@main/services/captureMethodFacts'
import { MANIFEST_FILENAME } from '@shared/constants'
import { BOUND_TLS_ABSENCES } from '@shared/types'
import { BoundTlsSchema, CaptureInventorySchema, ScrollToLoadRecordSchema } from '@shared/schemas'
import { canonicalStringify } from '@shared/verify'
import { memberChainPath } from '../../../src/packages/evidence-package-layout/index'
import {
  ENGINE_ENTRY_FIELDS,
  seedEngineCapture,
  type EgressEntryFields
} from '../../helpers/captureEngineCapture'

// The facts the "How it was taken" section and the Bound TLS Details block show (#1816): read
// from the signed entry over a chain verified in the same read, and withheld when that chain
// does not answer for the Capture's bytes.

vi.mock('@main/services/tlsCertChain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@main/services/tlsCertChain')>()
  return { ...actual, fetchCertChain: vi.fn(async () => null) }
})

const ENGINE_ID = '0196f7a2-aaaa-bbbb-cccc-0000000018a1'

const EGRESS: EgressEntryFields = {
  egressKind: 'proxy',
  egressLabel: 'Harbor proxy, Amsterdam exit',
  userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Electron/39',
  tlsSkipped: 'egress-not-direct'
}

let tempDir: string
let caseDir: string
let caseId: string
let store: CaptureStore

beforeEach(async () => {
  tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-method-facts-'))
  initStorage(join(tempDir, 'captures'))
  await initDatabase(':memory:')
  initSettings(tempDir)
  updateSettings({ operatorName: 'Test Operator' })
  resetInstallationId()
  initInstallationId(tempDir)
  caseId = createCase({ name: 'Method facts' }).id
  ensureCaseDir(caseId)
  caseDir = join(tempDir, 'captures', caseId)
  manifest.initManifest(caseDir)
  store = createCaptureStore({ getRoot: () => join(tempDir, 'captures') })
})

afterEach(() => {
  vi.restoreAllMocks()
  closeDatabase()
  resetInstallationId()
  rmSync(tempDir, { recursive: true, force: true })
})

function seed(egress: EgressEntryFields = EGRESS) {
  return seedEngineCapture({ caseDir, caseId, captureId: ENGINE_ID, store, egress })
}

function sql(statement: string, ...params: unknown[]): void {
  getDb()
    .prepare(statement)
    .run(...params)
}

describe('readCaptureMethodFacts', () => {
  it('gives the facts the signed entry carries, the Egress included', async () => {
    await seed()
    const { inventory, scrollToLoad, boundTls } = ENGINE_ENTRY_FIELDS
    expect(readCaptureMethodFacts(ENGINE_ID, store)).toEqual({
      status: 'recorded',
      facts: { inventory, scrollToLoad, boundTls, ...EGRESS }
    })
  })

  it('gives no Egress member for an entry that names none', async () => {
    await seed({})
    const read = readCaptureMethodFacts(ENGINE_ID, store)
    expect(read?.status).toBe('recorded')
    if (read?.status !== 'recorded') return
    expect(Object.keys(read.facts).sort()).toEqual(['boundTls', 'inventory', 'scrollToLoad'])
  })

  it.each(BOUND_TLS_ABSENCES)(
    'reads the signed absence of Bound TLS Details for %s',
    async (absence) => {
      await seedEngineCapture({
        caseDir,
        caseId,
        captureId: ENGINE_ID,
        store,
        egress: EGRESS,
        fields: { ...ENGINE_ENTRY_FIELDS, boundTls: undefined, boundTlsAbsent: absence }
      })
      const { inventory, scrollToLoad } = ENGINE_ENTRY_FIELDS
      expect(readCaptureMethodFacts(ENGINE_ID, store)).toEqual({
        status: 'recorded',
        facts: { inventory, scrollToLoad, boundTlsAbsent: absence, ...EGRESS }
      })
    }
  )

  it("reads a teammate's signed method facts from their verified member chain", async () => {
    const capture = await seed()
    const peerId = 'installation-peer-0001'
    const peerKey = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    })
    const entry = manifest.readManifestSnapshot(caseDir).entries[0]
    delete entry.entryHash
    delete entry.signature
    entry.operatorId = peerId
    const entryHash = createHash('sha256').update(canonicalStringify(entry)).digest('hex')
    const signature = createSign('sha256').update(entryHash).sign(peerKey.privateKey, 'base64')
    writeFileSync(
      join(caseDir, memberChainPath(peerId)),
      JSON.stringify({ ...entry, entryHash, signature }) + '\n'
    )

    const ownerId = getInstallationId()
    const owner = {
      caseId,
      timestamp: capture.timestamp,
      operatorId: ownerId,
      operatorName: 'Owner',
      toolVersion: '0.1.0',
      schemaVersion: 4
    }
    const lines: string[] = []
    let prevHash = ''
    const append = (body: Record<string, unknown>) => {
      const full = { ...owner, ...body, index: lines.length, prevHash }
      const hash = createHash('sha256').update(canonicalStringify(full)).digest('hex')
      lines.push(JSON.stringify({ ...full, entryHash: hash, signature: signEntryHash(hash) }))
      prevHash = hash
    }
    for (const member of [
      { id: ownerId, pem: getPublicKeyPem(), code: 'CO', role: 'owner' },
      { id: peerId, pem: peerKey.publicKey, code: 'RP', role: 'member' }
    ]) {
      append({
        type: 'member-add',
        memberInstallationId: member.id,
        memberPublicKeyPem: member.pem,
        memberCode: member.code,
        memberOperatorName: member.id,
        nodeId: `node-${member.id}`,
        role: member.role
      })
    }
    append({
      type: 'merge',
      heads: [{ installationId: peerId, index: 0, entryHash, entriesReceived: 1 }]
    })
    writeFileSync(join(caseDir, MANIFEST_FILENAME), lines.join('\n') + '\n')
    sql(
      'UPDATE exhibits SET author_installation_id = ?, member_code = ? WHERE id = ?',
      peerId,
      'RP',
      capture.id
    )
    expect(getExhibit(capture.id)?.authorInstallationId).toBe(peerId)
    const chains = manifest.readCaseChains(caseDir)
    expect(chains.shared().verification?.valid).toBe(true)
    const { inventory, scrollToLoad, boundTls } = ENGINE_ENTRY_FIELDS
    expect(readCaptureMethodFacts(ENGINE_ID, store)).toEqual({
      status: 'recorded',
      facts: { inventory, scrollToLoad, boundTls, ...EGRESS }
    })
  })

  it('reads the entry, not the row mirror that Settings -> Database can edit', async () => {
    await seed()
    sql(
      'UPDATE captures SET inventory = NULL, scroll_to_load = NULL, bound_tls = NULL WHERE id = ?',
      ENGINE_ID
    )
    const read = readCaptureMethodFacts(ENGINE_ID, store)
    expect(read).toMatchObject({ status: 'recorded', facts: { ...EGRESS } })
    expect(read).toMatchObject({ facts: { inventory: ENGINE_ENTRY_FIELDS.inventory } })
  })

  it('ignores conflicting non-null row mirrors and facts absent from the signed entry', async () => {
    await seed({})
    const inventory = CaptureInventorySchema.parse({
      ...ENGINE_ENTRY_FIELDS.inventory,
      pdf: { present: false, reason: 'failed' }
    })
    const scrollToLoad = ScrollToLoadRecordSchema.parse({
      requested: true,
      ran: true,
      outcome: 'time-budget',
      endHeight: 12345,
      scrollLockLifted: false
    })
    const boundTls = BoundTlsSchema.parse({
      ...ENGINE_ENTRY_FIELDS.boundTls,
      protocol: 'TLS 1.3',
      subjectName: 'edited-row.example'
    })
    sql(
      `UPDATE captures SET inventory = ?, scroll_to_load = ?, bound_tls = ?,
        bound_tls_absent = ?, user_agent = ? WHERE id = ?`,
      JSON.stringify(inventory),
      JSON.stringify(scrollToLoad),
      JSON.stringify(boundTls),
      'not-https',
      'invented row user agent',
      ENGINE_ID
    )
    expect(getCapture(ENGINE_ID)).toMatchObject({
      inventory,
      scrollToLoad,
      boundTls,
      boundTlsAbsent: 'not-https',
      userAgent: 'invented row user agent'
    })
    expect(readCaptureMethodFacts(ENGINE_ID, store)).toEqual({
      status: 'recorded',
      facts: {
        inventory: ENGINE_ENTRY_FIELDS.inventory,
        scrollToLoad: ENGINE_ENTRY_FIELDS.scrollToLoad,
        boundTls: ENGINE_ENTRY_FIELDS.boundTls
      }
    })
  })

  it('withholds every value when an entry line was edited after signing', async () => {
    await seed()
    const path = join(caseDir, MANIFEST_FILENAME)
    writeFileSync(
      path,
      readFileSync(path, 'utf-8').replace(EGRESS.egressLabel!, 'Some other proxy')
    )
    expect(readCaptureMethodFacts(ENGINE_ID, store)).toEqual({ status: 'withheld' })
  })

  it('withholds every value when the entry at the row index anchors other bytes', async () => {
    await seed()
    sql('UPDATE captures SET hash = ? WHERE id = ?', 'f'.repeat(64), ENGINE_ID)
    expect(readCaptureMethodFacts(ENGINE_ID, store)).toEqual({ status: 'withheld' })
  })

  it('withholds every value when the row index names no capture entry', async () => {
    await seed()
    sql('UPDATE captures SET manifest_index = 40 WHERE id = ?', ENGINE_ID)
    expect(readCaptureMethodFacts(ENGINE_ID, store)).toEqual({ status: 'withheld' })
  })

  it('withholds every value when the raw entry disagrees with the verified chain', async () => {
    await seed()
    const chains = manifest.readCaseChains(caseDir)
    expect(chains.own.chain.valid).toBe(true)
    expect(chains.own.chain.captureEntriesByIndex.size).toBe(1)
    // Verification normally rejects malformed entries first. Exercise the reader's guard
    // against a disagreement between the verified index and the raw entries it receives.
    chains.own.entries = chains.own.entries.map((entry) => ({ ...entry, method: 'unknown' }))
    vi.spyOn(manifest, 'readCaseChains').mockReturnValueOnce(chains)
    expect(readCaptureMethodFacts(ENGINE_ID, store)).toEqual({ status: 'withheld' })
  })

  it('answers no-entry for a legacy Capture, which has no entry to read', () => {
    insertCapture({
      id: 'legacy-1',
      caseId,
      url: 'https://example.com/legacy',
      title: 'Legacy',
      hash: 'a'.repeat(64),
      timestamp: '2025-01-01T00:00:00.000Z',
      format: 'html',
      method: 'extension'
    })
    expect(readCaptureMethodFacts('legacy-1', store)).toEqual({ status: 'no-entry' })
  })

  it('answers no-entry for a legacy Capture even when its row carries an index', () => {
    insertCapture({
      id: 'legacy-2',
      caseId,
      url: 'https://example.com/legacy',
      title: 'Legacy',
      hash: 'a'.repeat(64),
      timestamp: '2025-01-01T00:00:00.000Z',
      format: 'html',
      method: 'extension',
      manifestIndex: 0
    })
    expect(readCaptureMethodFacts('legacy-2', store)).toEqual({ status: 'no-entry' })
  })

  it('answers null for an id no row holds', () => {
    expect(readCaptureMethodFacts('no-such-capture', store)).toBeNull()
  })

  async function duplicateOfEngine(): Promise<string> {
    await seed()
    const lifecycle = createCaptureLifecycle({
      selectorLifecycle: { runActiveSelectorsForCapture: vi.fn() } as unknown as SelectorLifecycle,
      store
    })
    const result = await lifecycle.duplicate(ENGINE_ID)
    if (result.status !== 'duplicated') throw new Error(`duplicate ${result.status}`)
    return result.capture.id
  }

  function indexOf(id: string): number {
    const row = getDb().prepare('SELECT manifest_index FROM captures WHERE id = ?').get(id) as {
      manifest_index: number
    }
    return row.manifest_index
  }

  it("gives a Duplicate its source's inventory, Scroll-to-load and Egress, and no Bound TLS Details", async () => {
    const duplicateId = await duplicateOfEngine()
    const { inventory, scrollToLoad } = ENGINE_ENTRY_FIELDS
    expect(readCaptureMethodFacts(duplicateId, store)).toEqual({
      status: 'recorded',
      facts: { inventory, scrollToLoad, ...EGRESS }
    })
  })

  // A Duplicate shares its source's Content Hash, so an index edited onto the other's entry still
  // anchors the row's bytes; only the Capture id the entry names tells the two apart.
  it("withholds every value when a Duplicate's row index is edited onto its source's entry", async () => {
    const duplicateId = await duplicateOfEngine()
    sql('UPDATE captures SET manifest_index = ? WHERE id = ?', indexOf(ENGINE_ID), duplicateId)
    expect(readCaptureMethodFacts(duplicateId, store)).toEqual({ status: 'withheld' })
  })

  it("withholds every value when a source's row index is edited onto its Duplicate's entry", async () => {
    const duplicateId = await duplicateOfEngine()
    sql('UPDATE captures SET manifest_index = ? WHERE id = ?', indexOf(duplicateId), ENGINE_ID)
    expect(readCaptureMethodFacts(ENGINE_ID, store)).toEqual({ status: 'withheld' })
  })
})

// The Persona the single-Capture PDF names (#543), over the same checks as the facts above.
describe('readBackgroundPersonaLabel', () => {
  const PERSONA = { personaId: 'p-harbor', personaLabel: 'Harbor Desk' }

  function seedWithPersona() {
    return seedEngineCapture({ caseDir, caseId, captureId: ENGINE_ID, store, persona: PERSONA })
  }

  function label(id = ENGINE_ID): string | null {
    return readBackgroundPersonaLabel(getCapture(id)!, store)
  }

  it('gives the label the signed entry carries, not the one the row was edited to', async () => {
    await seedWithPersona()
    expect(label()).toBe('Harbor Desk')

    sql('UPDATE captures SET persona_label = ? WHERE id = ?', 'Forged Desk', ENGINE_ID)
    expect(getCapture(ENGINE_ID)?.personaLabel).toBe('Forged Desk')
    expect(label()).toBe('Harbor Desk')
  })

  it('gives none for an entry with no Persona, whatever the row says', async () => {
    await seed()
    sql(
      'UPDATE captures SET persona_id = ?, persona_label = ? WHERE id = ?',
      PERSONA.personaId,
      PERSONA.personaLabel,
      ENGINE_ID
    )
    expect(getCapture(ENGINE_ID)?.personaLabel).toBe('Harbor Desk')
    expect(label()).toBeNull()
  })

  it('gives none when the entry line was edited after signing', async () => {
    await seedWithPersona()
    const path = join(caseDir, MANIFEST_FILENAME)
    const signed = readFileSync(path, 'utf-8')
    const edited = signed.replace('"Harbor Desk"', '"Forged Desk"')
    expect(edited).not.toBe(signed)
    writeFileSync(path, edited)
    expect(label()).toBeNull()
  })

  it('gives none when the row index was edited', async () => {
    await seedWithPersona()
    sql('UPDATE captures SET manifest_index = 40 WHERE id = ?', ENGINE_ID)
    expect(label()).toBeNull()
  })

  // A teammate's row sends the read to every member's chain, so one that cannot be read, here a
  // directory at an unrelated member's chain path, stops it.
  it('gives none when no chain answers for a teammate, and throws when a chain cannot be read', async () => {
    await seedWithPersona()
    sql(
      'UPDATE exhibits SET author_installation_id = ? WHERE id = ?',
      'installation-peer-0001',
      ENGINE_ID
    )
    expect(label()).toBeNull()

    mkdirSync(join(caseDir, memberChainPath('installation-broken-0001')), { recursive: true })
    expect(() => label()).toThrow('EISDIR')
  })

  it('gives none for a Duplicate of the Capture, which carries its Persona', async () => {
    await seedWithPersona()
    const lifecycle = createCaptureLifecycle({
      selectorLifecycle: { runActiveSelectorsForCapture: vi.fn() } as unknown as SelectorLifecycle,
      store
    })
    const result = await lifecycle.duplicate(ENGINE_ID)
    if (result.status !== 'duplicated') throw new Error(`duplicate ${result.status}`)
    expect(getCapture(result.capture.id)?.personaLabel).toBe('Harbor Desk')
    expect(label(result.capture.id)).toBeNull()
  })

  it('gives none for a legacy Capture, which has no entry to read', () => {
    insertCapture({
      id: 'legacy-persona',
      caseId,
      url: 'https://example.com/legacy',
      title: 'Legacy',
      hash: 'a'.repeat(64),
      timestamp: '2025-01-01T00:00:00.000Z',
      format: 'html',
      method: 'background',
      ...PERSONA
    })
    expect(label('legacy-persona')).toBeNull()
  })
})
