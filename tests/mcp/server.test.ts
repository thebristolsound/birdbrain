import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { createHash } from 'crypto'
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import type { CallToolResult } from '@modelcontextprotocol/server'
import Database from 'better-sqlite3'
import { closeDatabase, getDb, initDatabase } from '@main/services/db/core'
import { upsertCaseMember } from '@main/services/db/caseMemberRepo'
import { deleteCapture, insertCapture } from '@main/services/db/captureRepo'
import { deleteRow } from '@main/services/db/dbAdmin'
import { deleteExhibit, getExhibit } from '@main/services/db/exhibitRepo'
import { listWithheldFlags } from '@main/services/db/exhibitMarkRepo'
import { insertExtractedData } from '@main/services/db/extractedDataRepo'
import { createNote, getNote, updateNote } from '@main/services/db/noteRepo'
import { upsertPinOf } from '@main/services/annotations'
import { exportCaseArchive, importCaseArchive } from '@main/services/caseArchive'
import { initInstallationId, resetInstallationId } from '@main/services/installationId'
import { initSigningKey, resetSigningKey } from '@main/services/signingKey'
import { getStorageRoot } from '@main/services/storage'
import { createBirdbrainServer } from '../../src/mcp/server'
import { MAX_IMAGE_BYTES, page, storedFilePath } from '../../src/mcp/results'
import { WITHHELD_RULE } from '../../src/mcp/withheld'
import { startReadOnly, withReadConnection } from '../../src/mcp/session'
import { readCaseRevision } from '@main/services/caseRevision'
import { getCaseInventory } from '@main/services/exhibits'
import { IMPORT_ID_MAP_FILENAME } from '@shared/constants'
import type { CaseInventory, InventoryExhibitRow } from '@shared/types'
import {
  MARKERS,
  MCP_MHTML_BODY,
  MCP_PAGE_TEXT,
  MCP_TEXT_FILE,
  clearWithheld,
  mention,
  paragraph,
  seedCaseAwaitingRenumber,
  seedMarkedExhibits,
  seedMcpUserData,
  withhold,
  writeUserData,
  type MarkedExhibits,
  type McpCase
} from '../helpers/mcpCase'

vi.mock('@main/services/tlsCertChain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@main/services/tlsCertChain')>()
  return { ...actual, fetchCertChain: vi.fn(async () => null) }
})

const TOOLS = [
  'get_capture',
  'get_capture_html',
  'get_capture_screenshot',
  'get_capture_text',
  'get_case',
  'get_case_revision',
  'get_exhibit_file',
  'get_manifest',
  'get_note',
  'list_captures',
  'list_cases',
  'list_exhibits',
  'list_extracted_data',
  'list_notes',
  'list_selectors',
  'list_tags',
  'list_wayback_refs',
  'note_backlinks',
  'note_graph',
  'recent_activity',
  'search_captures',
  'search_extracted_data',
  'search_notes',
  'verify_capture',
  'verify_exhibit'
]

interface JsonRpcResponse {
  id: number
  result?: Record<string, unknown>
  error?: { message: string }
}

// A JSON-RPC client over the SDK's in-memory transport, so the tools are
// exercised through the protocol without a client package.
async function connect(tempDir: string): Promise<{
  request: (method: string, params: Record<string, unknown>) => Promise<JsonRpcResponse>
  instructions: unknown
  close: () => Promise<void>
}> {
  const [client, serverSide] = InMemoryTransport.createLinkedPair()
  const dbPath = join(tempDir, 'birdbrain.db')
  await createBirdbrainServer('test', { dbPath, userDataPath: tempDir }).connect(serverSide)
  const pending = new Map<number, (response: JsonRpcResponse) => void>()
  client.onmessage = (message) => {
    const response = message as unknown as JsonRpcResponse
    pending.get(response.id)?.(response)
    pending.delete(response.id)
  }
  await client.start()
  let nextId = 1
  const request = (method: string, params: Record<string, unknown>) =>
    new Promise<JsonRpcResponse>((resolve) => {
      const id = nextId++
      pending.set(id, resolve)
      void client.send({ jsonrpc: '2.0', id, method, params })
    })
  const initialized = await request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '0' }
  })
  await client.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
  return {
    request,
    instructions: initialized.result?.instructions,
    close: () => client.close()
  }
}

// Every byte this server could change: the database file and the storage root.
// SQLite's -wal and -shm files are left out: a read-only connection creates
// them, with the WAL empty, and leaves both behind when it closes.
function fingerprint(tempDir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else out[path] = createHash('sha256').update(readFileSync(path)).digest('hex')
    }
  }
  walk(join(tempDir, 'captures'))
  const db = join(tempDir, 'birdbrain.db')
  out[db] = createHash('sha256').update(readFileSync(db)).digest('hex')
  return out
}

// A connected client over a seeded data folder, loaded the way the entry
// loads it, with `call` and `data` helpers bound to it.
function mcpClient() {
  let rpc: Awaited<ReturnType<typeof connect>>

  async function call(name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> {
    const response = await rpc.request('tools/call', { name, arguments: args })
    if (response.error) throw new Error(response.error.message)
    return response.result as CallToolResult
  }

  async function data<T = Record<string, unknown>>(
    name: string,
    args: Record<string, unknown> = {}
  ): Promise<T> {
    const result = await call(name, args)
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy()
    const [first] = result.content
    if (first.type !== 'text') throw new Error(`${name} returned ${first.type}`)
    return JSON.parse(first.text) as T
  }

  async function start(tempDir: string): Promise<typeof rpc> {
    resetSigningKey()
    resetInstallationId()
    const dbPath = join(tempDir, 'birdbrain.db')
    startReadOnly({ dbPath, storageRoot: join(tempDir, 'captures'), userDataPath: tempDir })
    rpc = await connect(tempDir)
    return rpc
  }

  async function stop(): Promise<void> {
    await rpc.close()
    resetSigningKey()
    resetInstallationId()
  }

  return { call, data, start, stop }
}

describe('Birdbrain MCP server (ADR-0038)', () => {
  let tempDir: string
  let fixture: McpCase
  let before: Record<string, string>
  let rpc: Awaited<ReturnType<typeof connect>>
  const { call, data, start, stop } = mcpClient()

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-mcp-'))
    fixture = await seedMcpUserData(tempDir)

    before = fingerprint(tempDir)
    rpc = await start(tempDir)
  })

  afterAll(async () => {
    await stop()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('lists every tool, each marked read-only and closed-world', async () => {
    const { result } = await rpc.request('tools/list', {})
    const tools = (result?.tools ?? []) as Array<{
      name: string
      description: string
      annotations: object
    }>

    expect(tools.map((t) => t.name).sort()).toEqual(TOOLS)
    for (const tool of tools) {
      expect(tool.annotations).toEqual({ readOnlyHint: true, openWorldHint: false })
    }
    // The manifest tool reads one chain; it must not claim the whole Shared Case.
    expect(tools.find((t) => t.name === 'get_manifest')?.description).toContain(
      "other members' manifests are not read here"
    )
  })

  // An agent repeats these texts as findings, so each says what its result leaves out.
  it('tells the agent what the lists and the checks leave out', async () => {
    const { result } = await rpc.request('tools/list', {})
    const tools = (result?.tools ?? []) as Array<{ name: string; description: string }>
    const description = (name: string) => tools.find((t) => t.name === name)?.description

    expect(description('list_cases')).toBe(
      'List the Cases that are not archived, each with its Capture count.'
    )
    expect(description('recent_activity')).toBe(
      'The most recent Captures and Note edits across the Cases that are not archived, ' +
        'newest first. A Capture carries selectorMatchCount, the number of Selectors that ' +
        'matched it, unless it is withheld from analysis.'
    )
    expect(description('get_capture')).toBe(
      "One Capture's acquisition record (headers, TLS chain, operator, tool versions, " +
        'manifest position), Tags, matching selectors, favourite, annotations and pinned ' +
        'Wayback snapshots. Notes and extracted data have their own tools. Page content is ' +
        `read with get_capture_text, get_capture_html and get_capture_screenshot. ${WITHHELD_RULE}`
    )
    expect(description('get_capture_screenshot')).toBe(
      "A Capture's stored screenshot as an image. It can show only part of the page. One " +
        `too large to return inline comes back as its size and path on disk. ${WITHHELD_RULE}`
    )
    expect(description('get_manifest')).toContain(
      'its entries, the chain verdict and the key that applies to each segment. No ' +
        'segments are listed when the chain does not verify. Entries older than per-entry ' +
        'signing carry no signature.'
    )
    expect(description('verify_capture')).toContain(
      'Re-hash a Capture and check it against the signed manifest. A "verified" result with ' +
        'no manifestIndex means that the database records no Manifest Entry for the Capture, ' +
        'and the integrity check did not look for one: only the stored page was checked, ' +
        'against the hash in the database. The page text and the screenshot are checked only ' +
        'when the Manifest Entry holds their hashes.'
    )
    expect(rpc.instructions).toContain(
      'Signed, hash-chained manifests, one per Case or one per member of a Shared Case, ' +
        'record who acquired what and when.'
    )
    expect(rpc.instructions).toContain(
      '"verified" with trustedTime "none" means the stored page matches the hash recorded ' +
        'for it, with no independent timestamp. That is not a failure. No result shows that ' +
        'the page was genuine.'
    )
  })

  it('reads Cases and their overview counts', async () => {
    const cases = await data<Array<{ id: string; captureCount: number }>>('list_cases')
    expect(cases).toEqual([expect.objectContaining({ id: fixture.caseId, captureCount: 2 })])

    expect(await data('get_case', { caseId: fixture.caseId })).toMatchObject({
      name: 'MCP Case',
      captureCount: 2,
      noteCount: 1,
      tagsInUse: 1,
      extractedDataCount: 1,
      selectorCoverage: { matched: 1, total: 2 }
    })
    expect((await call('get_case', { caseId: 'nope' })).isError).toBe(true)
    expect(await data<unknown[]>('recent_activity', { limit: 5 })).not.toHaveLength(0)
  })

  it('reads the same Case revision the app reads', async () => {
    const { caseId } = fixture
    const revision = await data('get_case_revision', { caseId })
    const appRead = await withReadConnection(join(tempDir, 'birdbrain.db'), () =>
      readCaseRevision(caseId)
    )
    expect(revision).toEqual(appRead)
    expect(revision).toMatchObject({ caseId, manifestHead: { index: expect.any(Number) } })
    expect((await call('get_case_revision', { caseId: 'no-such-case' })).isError).toBe(true)
  })

  it('lists Captures with their citation, and filters by Tag, selector and favourite', async () => {
    const { caseId, captureId, tagId, selectorId } = fixture
    const all = await data<Array<Record<string, unknown>>>('list_captures', { caseId })
    expect(all).toHaveLength(2)
    expect(all).toContainEqual(
      expect.objectContaining({
        id: captureId,
        exhibitNumber: expect.any(Number),
        contentHash: fixture.captureHash,
        favorite: false
      })
    )

    expect(await data('list_captures', { caseId, tagIds: [tagId] })).toHaveLength(1)
    expect(await data('list_captures', { caseId, tagIds: ['other'] })).toHaveLength(0)
    expect(await data('list_captures', { caseId, selectorIds: [selectorId] })).toHaveLength(1)
    expect(await data('list_captures', { caseId, favoritesOnly: true })).toHaveLength(0)
    // The same summary as the list, citation included.
    expect(await data('search_captures', { caseId, query: 'extracted' })).toEqual([
      all.find((c) => c.id === captureId)
    ])
  })

  it('reads one Capture with its Tags, selectors, annotations and Wayback snapshots', async () => {
    const capture = await data<Record<string, unknown>>('get_capture', {
      captureId: fixture.captureId
    })

    expect(capture).toMatchObject({
      id: fixture.captureId,
      favorite: false,
      tags: [expect.objectContaining({ name: 'Lead' })],
      matchingSelectors: [expect.objectContaining({ id: fixture.selectorId })],
      annotations: { annotations: expect.objectContaining({ imageWidth: 24 }) },
      waybackRefs: [expect.objectContaining({ originalUrl: 'https://example.com/page' })]
    })
    expect((await call('get_capture', { captureId: 'nope' })).isError).toBe(true)
  })

  it('pages Capture text and HTML', async () => {
    const { captureId } = fixture
    expect(await data('get_capture_text', { captureId })).toMatchObject({
      text: MCP_PAGE_TEXT,
      totalLength: MCP_PAGE_TEXT.length,
      nextOffset: null
    })
    expect(await data('get_capture_text', { captureId, offset: 2, length: 3 })).toMatchObject({
      text: 'tra',
      offset: 2,
      nextOffset: 5
    })
    const html = await data('get_capture_html', { captureId: fixture.mhtmlCaptureId })
    expect(html).toMatchObject({ text: MCP_MHTML_BODY, nextOffset: null })
  })

  it('returns a screenshot as an image', async () => {
    const result = await call('get_capture_screenshot', { captureId: fixture.captureId })

    expect(result.content).toEqual([
      expect.objectContaining({ type: 'image', mimeType: 'image/png' })
    ])
  })

  it('reads the Exhibit inventory and each kind of stored file', async () => {
    const { caseId, image, document, textFileId, captureId } = fixture
    const inventory = await data<{ rows: Array<{ kind?: string }> }>('list_exhibits', { caseId })
    expect(inventory.rows.map((row) => row.kind)).toEqual(
      expect.arrayContaining(['capture', 'image', 'document', 'attachment'])
    )

    const picture = await call('get_exhibit_file', { exhibitId: image.id })
    expect(picture.content[0]).toMatchObject({ type: 'image', mimeType: 'image/png' })
    expect(await data('get_exhibit_file', { exhibitId: textFileId })).toMatchObject({
      name: 'statement.txt',
      text: MCP_TEXT_FILE
    })
    expect(await data('get_exhibit_file', { exhibitId: document.id })).toMatchObject({
      kind: 'document',
      inline: false,
      absolutePath: expect.stringContaining(tempDir)
    })
    expect((await call('get_exhibit_file', { exhibitId: captureId })).isError).toBe(true)
    expect((await call('get_exhibit_file', { exhibitId: 'nope' })).isError).toBe(true)
  })

  it('reads the signed manifest and verifies without recording', async () => {
    const { caseId, captureId, document } = fixture
    const manifest = await data<{ chain: { valid: boolean }; entries: unknown[] }>('get_manifest', {
      caseId
    })
    expect(manifest.chain.valid).toBe(true)
    expect(manifest.entries).not.toHaveLength(0)
    // An id that names no Case is an error, not an empty chain marked valid,
    // and one that steps out of the storage folder never reaches a path.
    expect((await call('get_manifest', { caseId: 'no-such-case' })).isError).toBe(true)
    expect((await call('get_manifest', { caseId: `../${caseId}` })).isError).toBe(true)

    expect(await data('verify_capture', { captureId })).toMatchObject({ status: 'verified' })
    expect(await data('verify_exhibit', { caseId, exhibitId: document.id })).toMatchObject({
      status: 'verified'
    })
    expect(await data('verify_exhibit', { caseId, exhibitId: captureId })).toMatchObject({
      status: 'verified',
      capture: expect.objectContaining({ status: 'verified' })
    })
  })

  it('reads Notes, their mentions and backlinks', async () => {
    const { caseId, captureId, noteId, document } = fixture
    const notes = await data<Array<Record<string, unknown>>>('list_notes', { caseId })
    expect(notes).toEqual([
      expect.objectContaining({ id: noteId, body: 'Seen on @Page and in @old.pdf' })
    ])
    expect(notes[0]).not.toHaveProperty('bodyDoc')

    expect(await data('get_note', { noteId })).toMatchObject({
      tags: [],
      references: [
        expect.objectContaining({ targetType: 'capture', targetId: captureId }),
        // Named by the file's own name, not the label the note stored.
        expect.objectContaining({
          targetType: 'exhibit',
          targetId: document.id,
          label: 'statement.pdf',
          resolved: true
        })
      ]
    })
    expect((await call('get_note', { noteId: 'nope' })).isError).toBe(true)
    expect(await data('search_notes', { caseId, query: 'Seen' })).toHaveLength(1)
    expect(
      await data('note_backlinks', { caseId, targetType: 'capture', targetId: captureId })
    ).toEqual([expect.objectContaining({ noteId })])
    expect(
      await data('note_backlinks', { caseId, targetType: 'exhibit', targetId: document.id })
    ).toEqual([expect.objectContaining({ noteId })])
    expect(await data('note_graph', { caseId })).toEqual([
      expect.objectContaining({ noteId, targetId: captureId }),
      expect.objectContaining({ noteId, targetId: document.id })
    ])
  })

  it('reads Tags, selectors, extracted data and pinned Wayback snapshots', async () => {
    const { caseId } = fixture
    expect(await data('list_tags', { caseId })).toEqual([
      expect.objectContaining({ name: 'Lead', captureCount: 1 })
    ])
    expect(await data('list_selectors', { caseId })).toEqual([
      expect.objectContaining({ pattern: 'extracted', matchCount: 1 })
    ])
    expect(await data('list_extracted_data', { caseId })).toEqual([
      { category: 'email', count: 1, subcategories: [{ subcategory: 'address', count: 1 }] }
    ])
    expect(await data('list_extracted_data', { caseId, category: 'phone' })).toEqual([])
    expect(
      await data('list_extracted_data', { caseId, category: 'email', subcategory: 'address' })
    ).toEqual([expect.objectContaining({ value: 'lead@example.com' })])
    expect(await data('search_extracted_data', { caseId, query: 'lead' })).toEqual({
      results: [expect.objectContaining({ value: 'lead@example.com' })],
      truncated: false
    })
    expect(await data('list_wayback_refs', { caseId })).toHaveLength(1)
  })

  it('never splits a surrogate pair at a page boundary', () => {
    const text = 'a\u{1F600}b'
    expect(page(text, 0, 2)).toEqual({ totalLength: 4, offset: 0, nextOffset: 1, text: 'a' })
    expect(page(text, 1, 1)).toMatchObject({ offset: 1, nextOffset: 3, text: '\u{1F600}' })
    expect(page(text, 2, 3)).toMatchObject({ offset: 1, nextOffset: null, text: '\u{1F600}b' })
  })

  it('holds no database connection between tool calls', async () => {
    await data('list_cases')
    expect(() => getDb()).toThrow('Database not initialized')
  })

  it('refuses a stored path outside the storage root', () => {
    expect(() => storedFilePath('../outside.txt')).toThrow('outside the storage root')
  })

  it('changed no byte of the database or the storage root', () => {
    expect(statSync(join(tempDir, 'birdbrain.db')).size).toBeGreaterThan(0)
    expect(fingerprint(tempDir)).toEqual(before)
  })
})

// A data folder the app has changed under the server: a Shared Case roster,
// a stored image replaced by a larger one, and a database restored over the
// file the server first opened.
describe('Birdbrain MCP server over a changed data folder (ADR-0038)', () => {
  let tempDir: string
  let fixture: McpCase
  const { call, data, start, stop } = mcpClient()

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-mcp-shared-'))
    fixture = await seedMcpUserData(tempDir)
    await initDatabase(join(tempDir, 'birdbrain.db'))
    upsertCaseMember({
      caseId: fixture.caseId,
      installationId: readFileSync(join(tempDir, 'installation-id'), 'utf-8').trim(),
      publicKeyPem: readFileSync(join(tempDir, 'signing-public-key.pem'), 'utf-8'),
      memberCode: 'TO',
      operatorName: 'Test Operator',
      nodeId: 'node',
      role: 'owner',
      addedAtIndex: 0,
      revokedAtIndex: null
    })
    const imagePath = getExhibit(fixture.image.id)?.path
    if (!imagePath) throw new Error('The fixture image has no stored file')
    closeDatabase()
    writeFileSync(join(getStorageRoot(), imagePath), Buffer.alloc(MAX_IMAGE_BYTES + 1))
    await start(tempDir)
  })

  afterAll(async () => {
    await stop()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('reads a Shared Case with the installation id the app wrote', async () => {
    const { caseId, captureId } = fixture
    expect(await data('list_captures', { caseId })).toContainEqual(
      expect.objectContaining({ id: captureId, exhibitCitation: expect.any(String) })
    )
    expect(await data('get_capture', { captureId })).toMatchObject({ id: captureId })
    expect(await data('list_exhibits', { caseId })).toMatchObject({ caseId })
    expect(await data('get_manifest', { caseId })).toMatchObject({ chain: { valid: true } })
  })

  it("sizes an image by the stored file, not the row's recorded size", async () => {
    expect(await data('get_exhibit_file', { exhibitId: fixture.image.id })).toMatchObject({
      inline: false
    })
  })

  it('reads a database restored over the one it first opened', async () => {
    const dbPath = join(tempDir, 'birdbrain.db')
    expect(await data('get_case', { caseId: fixture.caseId })).toMatchObject({ name: 'MCP Case' })

    // As the app's snapshot restore does: a whole new file renamed into place.
    const replacement = join(tempDir, 'replacement.db')
    copyFileSync(dbPath, replacement)
    const conn = new Database(replacement)
    conn.prepare('UPDATE cases SET name = ?').run('Restored')
    conn.close()
    for (const suffix of ['-wal', '-shm']) rmSync(dbPath + suffix, { force: true })
    renameSync(replacement, dbPath)

    expect(await data('get_case', { caseId: fixture.caseId })).toMatchObject({ name: 'Restored' })
  })

  // The head is read from manifest.jsonl on every call, so an append with no
  // database write, as the timestamp worker makes, moves the revision too.
  it('reads a Manifest append in the Case revision', async () => {
    type Revision = { manifestHead: { index: number; entryHash: string } }
    const { caseId } = fixture
    const before = await data<Revision>('get_case_revision', { caseId })
    const entryHash = 'f'.repeat(64)
    appendFileSync(
      join(getStorageRoot(), caseId, 'manifest.jsonl'),
      `${JSON.stringify({ type: 'timestamp', index: before.manifestHead.index + 1, entryHash })}\n`
    )

    const after = await data<Revision>('get_case_revision', { caseId })

    expect(after).toEqual({
      ...before,
      manifestHead: { index: before.manifestHead.index + 1, entryHash }
    })
  })

  // Strict, as the append path is: a damaged last line is an error, never an
  // empty Manifest.
  it('answers a Case revision over a damaged last Manifest line with an error', async () => {
    appendFileSync(join(getStorageRoot(), fixture.caseId, 'manifest.jsonl'), '{"index": "torn\n')
    const result = await call('get_case_revision', { caseId: fixture.caseId })
    expect(result.isError).toBe(true)
  })
})

// A data folder with no installation-id file, whose Case has no roster but holds
// another member's layer, as a fork of a Shared Case does.
describe('Birdbrain MCP server with no installation id', () => {
  let tempDir: string
  let captureId: string
  const { data, start, stop } = mcpClient()
  const shape = { kind: 'rect', id: 'r', x: 1, y: 2, w: 9, h: 8 }

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-mcp-no-id-'))
    captureId = (await seedMcpUserData(tempDir)).captureId
    await initDatabase(join(tempDir, 'birdbrain.db'))
    getDb()
      .prepare(
        `UPDATE annotations SET author_installation_id = 'member-b', shapes_json = ?
          WHERE capture_id = ?`
      )
      .run(JSON.stringify([shape]), captureId)
    getDb()
      .prepare(
        `INSERT INTO annotation_pins
           (id, capture_id, number, body, created_at, updated_at, author_installation_id)
         VALUES ('pin-b', ?, 1, 'Their note', '2026-04-05', '2026-04-05', 'member-b')`
      )
      .run(captureId)
    closeDatabase()
    rmSync(join(tempDir, 'installation-id'))
  })

  afterAll(async () => {
    await stop()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it("reads a Capture that holds another member's layer, and writes nothing", async () => {
    const before = fingerprint(tempDir)
    await start(tempDir)

    expect(await data('get_capture', { captureId })).toMatchObject({
      id: captureId,
      annotations: {
        annotations: { shapes: [shape], authorHue: 1 },
        pins: [{ id: 'pin-b', number: 1, body: 'Their note' }]
      }
    })

    expect(existsSync(join(tempDir, 'installation-id'))).toBe(false)
    expect(fingerprint(tempDir)).toEqual(before)
  })
})

// The inventory marks an Exhibit still waiting on its `renumber` entry as unnumbered while no
// operator name is saved (X47). The server reads that name from the data folder's settings
// file at each call, so one server sees every state below, and each answer is the app's.
describe('Birdbrain MCP server inventory and the operator name (#2270)', () => {
  let tempDir: string
  let awaiting: { caseId: string; captureId: string }
  const { data, start, stop } = mcpClient()

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-mcp-operator-'))
    await seedMcpUserData(tempDir)
    awaiting = await seedCaseAwaitingRenumber(tempDir)
    await start(tempDir)
  })

  afterAll(async () => {
    await stop()
    rmSync(tempDir, { recursive: true, force: true })
  })

  const states: Array<[string, string | null, string | undefined]> = [
    ['a saved name', JSON.stringify({ operatorName: 'Saved Operator' }), undefined],
    ['a blank name', JSON.stringify({ operatorName: '   ' }), 'operator_name_required'],
    ['no settings file', null, 'operator_name_required'],
    [
      'a settings file the app rejects',
      JSON.stringify({ operatorName: 'Saved Operator', theme: 'neon' }),
      'operator_name_required'
    ],
    ['a settings file that does not parse', '{"operatorName": "Saved', 'operator_name_required']
  ]

  for (const [label, file, reason] of states) {
    it(`answers the app's inventory with ${label}`, async () => {
      const { caseId, captureId } = awaiting
      const settingsPath = join(tempDir, 'settings.json')
      if (file === null) rmSync(settingsPath, { force: true })
      else writeFileSync(settingsPath, file)

      const served = await data<CaseInventory>('list_exhibits', { caseId })
      const app = await withReadConnection(join(tempDir, 'birdbrain.db'), () =>
        getCaseInventory(caseId)
      )

      expect(served).toEqual(app)
      const row = served.rows.find((r): r is InventoryExhibitRow => r.id === captureId)
      expect(row).toBeDefined()
      expect(row?.unnumberedReason).toBe(reason)
    })
  }
})

// An Exhibit Withheld from analysis is listed with its mark and gives none of its content, nor a
// value drawn from it (#1827). Four Exhibits of the fixture are withheld, and three more Captures
// hold no flag, a cleared one and another member's.
describe('Birdbrain MCP server and Exhibits withheld from analysis (#1827)', () => {
  let tempDir: string
  let fixture: McpCase
  let manifestBefore: unknown
  let open: string
  let cleared: string
  let teammate: string
  let withheldIds: string[]
  const { call, data, start, stop } = mcpClient()
  type Row = Record<string, unknown> & { id: string }

  const addCapture = (caseId: string, name: string): string =>
    insertCapture({
      caseId,
      url: `https://${name}.example.com/`,
      title: `The ${name} page`,
      hash: createHash('sha256').update(name).digest('hex'),
      timestamp: '2026-04-05T12:40:00.000Z',
      textContent: `extracted on the ${name} page`
    }).id

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-mcp-withheld-'))
    fixture = await seedMcpUserData(tempDir)
    const { caseId, captureId, mhtmlCaptureId, image, textFileId } = fixture
    await start(tempDir)
    await writeUserData(tempDir, () => {
      open = addCapture(caseId, 'open')
      cleared = addCapture(caseId, 'cleared')
      teammate = addCapture(caseId, 'teammate')
      const shared = [{ category: 'email', subcategory: 'address', value: 'both@example.com' }]
      insertExtractedData(captureId, caseId, 'https://example.com/page', [
        ...shared,
        { category: 'crypto', subcategory: 'bitcoin', value: 'bc1only' }
      ])
      insertExtractedData(open, caseId, 'https://open.example.com/', shared)
    })
    manifestBefore = await data('get_manifest', { caseId })
    withheldIds = [captureId, mhtmlCaptureId, image.id, textFileId, teammate]
    await writeUserData(tempDir, () => {
      for (const id of [captureId, mhtmlCaptureId, image.id, textFileId]) withhold(caseId, id)
      withhold(caseId, teammate, {
        authorInstallationId: 'member-b',
        holderInstallationId: 'member-b'
      })
      clearWithheld(withhold(caseId, cleared))
    })
  })

  afterAll(async () => {
    await stop()
    rmSync(tempDir, { recursive: true, force: true })
  })

  // The rows that carry the mark, whatever its value.
  const marked = (rows: Row[]): string[] =>
    rows.filter((row) => 'withheldFromAnalysis' in row).map((row) => row.id)

  it('marks each withheld Capture in the list, and no other', async () => {
    const { caseId, captureId, mhtmlCaptureId } = fixture
    const rows = await data<Row[]>('list_captures', { caseId })

    expect(marked(rows).sort()).toEqual([captureId, mhtmlCaptureId, teammate].sort())
    expect(rows.find((row) => row.id === captureId)).toMatchObject({
      withheldFromAnalysis: true,
      title: null,
      url: 'https://example.com/page',
      contentHash: fixture.captureHash,
      exhibitNumber: expect.any(Number)
    })
    expect(rows.find((row) => row.id === open)).toMatchObject({ title: 'The open page' })
    expect(rows.find((row) => row.id === cleared)).toMatchObject({ title: 'The cleared page' })
  })

  it('marks each withheld Exhibit in the inventory, a Capture named by its address', async () => {
    const { caseId, captureId, image, textFileId } = fixture
    const { rows } = await data<{ rows: Row[] }>('list_exhibits', { caseId })

    expect(marked(rows).sort()).toEqual([...withheldIds].sort())
    const name = (id: string) => rows.find((row) => row.id === id)?.name
    expect(name(captureId)).toBe('https://example.com/page')
    expect(name(open)).toBe('The open page')
    expect(name(image.id)).toBe('photo.png')
    expect(name(textFileId)).toBe('statement.txt')
  })

  it('gives the record of a withheld Capture without its title or matching selectors', async () => {
    const capture = await data('get_capture', { captureId: fixture.captureId })
    expect(capture).toMatchObject({
      withheldFromAnalysis: true,
      title: null,
      hash: fixture.captureHash,
      matchingSelectors: [],
      tags: [expect.objectContaining({ name: 'Lead' })],
      waybackRefs: [expect.anything()]
    })
    expect(await data('get_capture', { captureId: open })).not.toHaveProperty(
      'withheldFromAnalysis'
    )
  })

  it('verifies a withheld Exhibit, with the mark and no title', async () => {
    const { caseId, captureId, image, document } = fixture
    const capture = { status: 'verified', title: null, withheldFromAnalysis: true }
    expect(await data('verify_capture', { captureId })).toMatchObject(capture)
    expect(await data('verify_exhibit', { caseId, exhibitId: captureId })).toMatchObject({
      status: 'verified',
      withheldFromAnalysis: true,
      capture
    })
    expect(await data('verify_exhibit', { caseId, exhibitId: image.id })).toMatchObject({
      status: 'verified',
      withheldFromAnalysis: true
    })
    expect(await data('verify_exhibit', { caseId, exhibitId: document.id })).not.toHaveProperty(
      'withheldFromAnalysis'
    )
    expect(await data('verify_capture', { captureId: open })).toMatchObject({
      title: 'The open page'
    })
  })

  it('refuses the content of a withheld Exhibit', async () => {
    const { captureId, mhtmlCaptureId, image, textFileId } = fixture
    const requests: Array<[string, Record<string, unknown>]> = [
      ['get_capture_text', { captureId }],
      ['get_capture_html', { captureId: mhtmlCaptureId }],
      ['get_capture_screenshot', { captureId }],
      ['get_exhibit_file', { exhibitId: image.id }],
      ['get_exhibit_file', { exhibitId: textFileId }]
    ]
    for (const [name, args] of requests) {
      const id = Object.values(args)[0]
      expect(await call(name, args), name).toEqual({
        isError: true,
        content: [
          {
            type: 'text',
            text:
              `Exhibit ${id} is Withheld from analysis. It is listed, but none of its content ` +
              'is returned.'
          }
        ]
      })
    }
  })

  it('finds no withheld Capture by its text or its selectors', async () => {
    const { caseId, selectorId } = fixture
    const found = await data<Row[]>('search_captures', { caseId, query: 'extracted' })
    expect(found.map((row) => row.id).sort()).toEqual([open, cleared].sort())
    expect(await data('list_captures', { caseId, selectorIds: [selectorId] })).toEqual([])
    // A Tag is the Operator's, so its filter still finds the Capture.
    expect(await data('list_captures', { caseId, tagIds: [fixture.tagId] })).toHaveLength(1)
  })

  it('leaves withheld Captures out of the values and counts drawn from content', async () => {
    const { caseId } = fixture
    expect(await data('list_selectors', { caseId })).toEqual([
      expect.objectContaining({ pattern: 'extracted', matchCount: 0 })
    ])
    expect(await data('list_extracted_data', { caseId })).toEqual([
      { category: 'email', count: 1, subcategories: [{ subcategory: 'address', count: 1 }] }
    ])
    const email = { caseId, category: 'email', subcategory: 'address' }
    const both = {
      value: 'both@example.com',
      pageCount: 1,
      sourceUrls: ['https://open.example.com/']
    }
    expect(await data('list_extracted_data', email)).toEqual([both])
    expect(await data('search_extracted_data', { caseId, query: 'example.com' })).toEqual({
      results: [{ ...both, category: 'email', subcategory: 'address' }],
      truncated: false
    })
    expect(await data('search_extracted_data', { caseId, query: 'bc1only' })).toEqual({
      results: [],
      truncated: false
    })
    expect(await data('get_case', { caseId })).toMatchObject({
      captureCount: 5,
      tagsInUse: 1,
      extractedDataCount: 1,
      selectorCoverage: { matched: 0, total: 5 }
    })
  })

  it('returns the Manifest as signed', async () => {
    expect(await data('get_manifest', { caseId: fixture.caseId })).toEqual(manifestBefore)
  })
})

// The audit the issue asks for: every registered tool, called with arguments that reach a
// withheld Capture and a withheld file, their Notes and each piece of their content.
describe('Birdbrain MCP server, no tool gives the content of a withheld Exhibit (#1827)', () => {
  let tempDir: string
  let fixture: McpCase
  let marked: MarkedExhibits
  let rpc: Awaited<ReturnType<typeof connect>>
  const { call, data, start, stop } = mcpClient()
  const address = 'https://marked.example.com/a'
  const UNCHECKED =
    '[Text not shown: this version of Birdbrain cannot check it for Exhibits withheld from ' +
    'analysis]'
  type Row = Record<string, unknown>

  async function seed(): Promise<void> {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-mcp-marked-'))
    fixture = await seedMcpUserData(tempDir)
    marked = await seedMarkedExhibits(tempDir, fixture)
    rpc = await start(tempDir)
    await writeUserData(tempDir, () => {
      withhold(fixture.caseId, marked.captureId)
      withhold(fixture.caseId, marked.fileId)
    })
  }

  async function discard(): Promise<void> {
    await stop()
    rmSync(tempDir, { recursive: true, force: true })
  }

  beforeAll(seed)
  afterAll(discard)

  const deleteCaptureRow = (id: string): boolean => deleteRow('captures', { id })

  // Exports the Case and imports it beside itself, and points `fixture` and `marked` at the copy.
  async function readImportedCopy(): Promise<void> {
    const archive = join(tempDir, 'copy.birdbrain')
    await exportCaseArchive(fixture.caseId, archive)
    const { newCaseId } = await importCaseArchive(archive)
    const { remapped } = JSON.parse(
      readFileSync(join(getStorageRoot(), newCaseId, IMPORT_ID_MAP_FILENAME), 'utf-8')
    ) as { remapped: Record<string, string> }
    const { captureId: deleted, ...others } = marked
    const copied = Object.entries(others).map(([name, id]) => [name, remapped[id]])
    marked = { ...Object.fromEntries(copied), captureId: '' }
    marked.captureId = getNote(marked.quoted)!.anchor!.captureId
    expect(marked.captureId).not.toBe(deleted)
    fixture = { ...fixture, caseId: newCaseId, captureId: remapped[fixture.captureId] }
  }

  // Every tool's answers as one text, by tool name.
  async function answers(): Promise<Record<string, string>> {
    const { caseId, captureId: otherId } = fixture
    const { captureId, fileId, ...notes } = marked
    const targets = [
      { targetType: 'capture', targetId: captureId },
      { targetType: 'note', targetId: marked.pin },
      { targetType: 'note', targetId: marked.titled }
    ]
    const queries = Object.values(MARKERS).map((query) => ({ caseId, query }))
    const requests: Record<string, Array<Record<string, unknown>>> = {
      get_capture: [{ captureId }, { captureId: otherId }],
      get_capture_html: [{ captureId }],
      get_capture_screenshot: [{ captureId }],
      get_capture_text: [{ captureId }],
      get_case: [{ caseId }],
      get_case_revision: [{ caseId }],
      get_exhibit_file: [{ exhibitId: fileId }, { exhibitId: captureId }],
      get_manifest: [{ caseId }],
      get_note: Object.values(notes).map((noteId) => ({ noteId })),
      list_captures: [{ caseId }],
      list_cases: [{}],
      list_exhibits: [{ caseId }],
      list_extracted_data: [
        { caseId },
        { caseId, category: 'handle' },
        { caseId, category: 'handle', subcategory: 'forum' }
      ],
      list_notes: [{ caseId }],
      list_selectors: [{ caseId }],
      list_tags: [{ caseId }],
      list_wayback_refs: [{ caseId }],
      note_backlinks: targets.map((target) => ({ caseId, ...target })),
      note_graph: [{ caseId }],
      recent_activity: [{ limit: 200 }],
      search_captures: queries,
      search_extracted_data: queries,
      search_notes: [...queries, { caseId, query: 'Compare' }, { caseId, query: 'reading' }],
      verify_capture: [{ captureId }],
      verify_exhibit: [
        { caseId, exhibitId: captureId },
        { caseId, exhibitId: fileId }
      ]
    }
    expect(Object.keys(requests).sort()).toEqual(TOOLS)
    const out: Record<string, string> = {}
    for (const [name, calls] of Object.entries(requests)) {
      const results: string[] = []
      for (const args of calls) results.push(JSON.stringify(await call(name, args)))
      out[name] = results.join('\n')
    }
    return out
  }

  const holding = (given: Record<string, string>, marker: string): string[] =>
    Object.keys(given).filter((name) => given[name].includes(marker))

  it('returns no marker from any tool', async () => {
    const given = await answers()
    for (const [content, marker] of Object.entries(MARKERS)) {
      expect(holding(given, marker), content).toEqual([])
    }
  })

  it('takes the passage and the finding out of an anchor, and keeps the Note', async () => {
    const { caseId } = fixture
    const { captureId, quoted, extracted, matched } = marked
    const notes = await data<Row[]>('list_notes', { caseId })
    const note = (id: string) => notes.find((row) => row.id === id)
    const finding = { kind: 'finding', captureId }

    expect(note(quoted)).toMatchObject({ title: 'Quoted', body: 'My reading' })
    expect(note(quoted)?.anchor).toEqual({ kind: 'text', captureId, textOffset: 9 })
    expect(note(extracted)?.anchor).toEqual({
      ...finding,
      finding: 'extractedData',
      category: 'handle',
      subcategory: 'forum'
    })
    expect(note(matched)?.anchor).toEqual({ ...finding, finding: 'selectorMatch' })
    expect(await data('get_note', { noteId: quoted })).toMatchObject({
      anchor: { kind: 'text', captureId, textOffset: 9 }
    })
  })

  it('names the Capture by its address in a Note title Birdbrain copied from the page', async () => {
    const { titled, quoteTitled } = marked
    expect(await data('get_note', { noteId: titled })).toMatchObject({ title: address })
    expect(await data('get_note', { noteId: quoteTitled })).toMatchObject({
      title: `Quote - ${address}`
    })
  })

  it('prints the citation for a Mention of it, in every text that holds one', async () => {
    const { caseId, captureId: otherId } = fixture
    const { captureId, pin, titled, mentioning, mentioningPin } = marked
    const { exhibitCitation } = await data('get_capture', { captureId })
    const text =
      `Compare @Exhibit ${String(exhibitCitation)}, @Pin 1 \u00b7 marked.example.com ` +
      `and @${address}; once @note and @note`

    const note = await data<{ body: string; references: Row[] }>('get_note', {
      noteId: mentioning
    })
    expect(note.body).toBe(text)
    expect(note.references).toEqual([
      expect.objectContaining({
        targetId: captureId,
        label: null,
        resolved: true,
        withheldFromAnalysis: true
      }),
      expect.objectContaining({ targetId: pin, label: '' }),
      expect.objectContaining({ targetId: titled, label: address }),
      expect.objectContaining({ resolved: false, label: null }),
      expect.objectContaining({ resolved: false, label: null })
    ])
    expect(note.references.filter((row) => 'withheldFromAnalysis' in row)).toHaveLength(1)

    const backlinks = await data<Row[]>('note_backlinks', {
      caseId,
      targetType: 'capture',
      targetId: captureId
    })
    expect(backlinks.map((row) => [row.noteId, row.snippet]).sort()).toEqual(
      [
        [mentioning, text],
        [mentioningPin, text]
      ].sort()
    )

    const { annotations } = await data<{ annotations: { pins: Row[] } }>('get_capture', {
      captureId: otherId
    })
    expect(annotations.pins).toEqual([
      expect.objectContaining({ id: mentioningPin, body: text, bodyDoc: expect.any(String) })
    ])
  })

  it('names it by its address in recent activity', async () => {
    const events = await data<Row[]>('recent_activity', { limit: 200 })
    const { captureId, pin, titled, mentioningPin } = marked
    expect(events.filter((event) => 'withheldFromAnalysis' in event)).toEqual([
      expect.objectContaining({
        captureId,
        title: null,
        url: address,
        withheldFromAnalysis: true
      })
    ])
    const noteTitle = (id: string) => events.find((event) => event.noteId === id)?.title
    expect(noteTitle(pin)).toBe('Pin 1 \u00b7 marked.example.com')
    expect(noteTitle(titled)).toBe(address)
    // A pin on a Capture that is not withheld keeps that Capture's title.
    expect(noteTitle(mentioningPin)).toBe('Pin 1 \u00b7 Page')
    // How many Selectors matched a page is drawn from its text.
    const uncounted = events.filter((e) => e.kind === 'capture' && !('selectorMatchCount' in e))
    expect(uncounted.map((event) => event.captureId)).toEqual([captureId])
    expect(events.find((event) => event.captureId === fixture.captureId)).toMatchObject({
      selectorMatchCount: 1
    })
  })

  it('tells the agent the rule, in the instructions and with each content tool', async () => {
    expect(rpc.instructions).toContain(WITHHELD_RULE)
    const { result } = await rpc.request('tools/list', {})
    const tools = (result?.tools ?? []) as Array<{ name: string; description: string }>
    const stating = tools.filter((t) => t.description.includes(WITHHELD_RULE)).map((t) => t.name)
    expect(stating.sort()).toEqual([
      'get_capture',
      'get_capture_html',
      'get_capture_screenshot',
      'get_capture_text',
      'get_exhibit_file',
      'list_captures',
      'list_exhibits',
      'list_extracted_data',
      'search_captures',
      'search_extracted_data',
      'search_notes'
    ])
  })

  // A stored body this build cannot read may still name the page, so its text is not given.
  it('gives no text for a Note whose stored body it cannot check', async () => {
    const { mentioning } = marked
    const damage = (bodyDoc: string) =>
      writeUserData(tempDir, () => {
        getDb().prepare('UPDATE notes SET body_doc = ? WHERE id = ?').run(bodyDoc, mentioning)
      })
    const stored = await writeUserData(
      tempDir,
      () =>
        getDb().prepare('SELECT body_doc FROM notes WHERE id = ?').pluck().get(mentioning) as string
    )
    await damage(stored.slice(0, -1))
    const { body } = await data('get_note', { noteId: mentioning })
    await damage(stored)

    expect(body).toBe(UNCHECKED)
  })

  // As it reads while a member's Note has not arrived: the plain copy holds each Mention's label.
  it('gives no text for a pin whose plain copy may name the page', async () => {
    const { captureId, pin, mentioningPin } = marked
    const moveNote = (from: string, to: string) =>
      writeUserData(tempDir, () => {
        getDb().pragma('foreign_keys = OFF')
        getDb().prepare('UPDATE notes SET id = ? WHERE id = ?').run(to, from)
      })
    const pinsOn = async (id: string) =>
      (await data<{ annotations: { pins: Row[] } }>('get_capture', { captureId: id })).annotations
        .pins
    await moveNote(mentioningPin, 'away-1')
    await moveNote(pin, 'away-2')
    const [mentioningCopy] = await pinsOn(fixture.captureId)
    const [plainCopy] = await pinsOn(captureId)
    await moveNote('away-1', mentioningPin)
    await moveNote('away-2', pin)

    expect(mentioningCopy).toMatchObject({ noteState: 'pin', body: UNCHECKED })
    expect(plainCopy).toMatchObject({ noteState: 'pin', body: 'Look here' })
  })

  // This one clears the flags, and shows that the requests above reach everything they are to
  // guard. The ones after it seed a Case of their own.
  it('returns every marker once the flags are cleared', async () => {
    await writeUserData(tempDir, () => {
      for (const flag of listWithheldFlags(fixture.caseId)) clearWithheld(flag)
    })
    const given = await answers()
    for (const [content, marker] of Object.entries(MARKERS)) {
      expect(holding(given, marker), content).not.toEqual([])
    }
    expect(holding(given, MARKERS.title)).toEqual(
      expect.arrayContaining([
        'get_capture',
        'get_note',
        'list_captures',
        'list_exhibits',
        'list_notes',
        'note_backlinks',
        'recent_activity',
        'search_captures',
        'search_notes',
        'verify_capture',
        'verify_exhibit'
      ])
    )
    const events = await data<Row[]>('recent_activity', { limit: 200 })
    expect(events.find((event) => event.captureId === marked.captureId)).toMatchObject({
      selectorMatchCount: 1
    })
  })

  it('names it by its address in a quote title that holds another title of the page', async () => {
    await discard()
    await seed()
    const { quoteTitled } = marked
    await writeUserData(tempDir, async () => {
      await initSigningKey(tempDir, { confirmUnprotectedKey: () => true })
      updateNote({ id: quoteTitled, title: 'Quote - (1) A later title of the page' })
      resetSigningKey()
    })
    expect(await data('get_note', { noteId: quoteTitled })).toMatchObject({
      title: `Quote - ${address}`
    })
  })

  // The flag outlives the Capture. The two titles Birdbrain copied are replaced first: once the
  // Capture is gone they are returned as the Operator's words, but the Mentions of those Notes
  // still hold them. Settings > Database deletes the Capture's row and leaves its Exhibit. An
  // import gives new ids, and the flag and the Notes must still name the Capture alike.
  it.each([
    ['the Capture list', 'the source Case', deleteCapture],
    ['the Capture list', 'an imported Case', deleteCapture],
    ['the database table', 'the source Case', deleteCaptureRow],
    ['the database table', 'an imported Case', deleteCaptureRow]
  ])(
    'returns no marker once the withheld Capture is deleted from %s, read in %s',
    async (_from, read, remove) => {
      await discard()
      await seed()
      await writeUserData(tempDir, async () => {
        initInstallationId(tempDir)
        await initSigningKey(tempDir, { confirmUnprotectedKey: () => true })
        for (const id of [marked.titled, marked.quoteTitled]) updateNote({ id, title: 'My title' })
        expect(remove(marked.captureId)).toBe(true)
        if (read === 'an imported Case') await readImportedCopy()
      })
      const { caseId } = fixture
      const { captureId, quoted, extracted, matched, mentioning } = marked
      const given = await answers()
      resetSigningKey()
      expect(given.verify_exhibit).not.toContain('Signing key')
      for (const [content, marker] of Object.entries(MARKERS)) {
        expect(holding(given, marker), content).toEqual([])
      }

      const notes = await data<Row[]>('list_notes', { caseId })
      const anchor = (id: string) => notes.find((row) => row.id === id)?.anchor
      expect(anchor(quoted)).toEqual({ kind: 'text', captureId, textOffset: 9 })
      expect(anchor(extracted)).toEqual({
        kind: 'finding',
        finding: 'extractedData',
        captureId,
        category: 'handle',
        subcategory: 'forum'
      })
      expect(anchor(matched)).toEqual({ kind: 'finding', finding: 'selectorMatch', captureId })
      expect(await data('get_note', { noteId: mentioning })).toMatchObject({
        body: 'Compare @capture, @note and @My title; once @note and @note',
        references: expect.arrayContaining([
          expect.objectContaining({ targetId: captureId, label: null, withheldFromAnalysis: true })
        ])
      })
    }
  )

  // A Mention of a file holds its name, and so does the name of a pin on an image. A file is missing
  // from a Shared Case while a Note and a flag that name it arrive before it.
  it.each([
    ['held', 'the source Case'],
    ['held', 'an imported Case'],
    ['missing', 'the source Case'],
    ['missing', 'an imported Case']
  ])('gives no name of a withheld file that is %s in the Notes of %s', async (state, read) => {
    await discard()
    await seed()
    const { fileId } = marked
    await writeUserData(tempDir, async () => {
      const { caseId, image, document } = fixture
      initInstallationId(tempDir)
      await initSigningKey(tempDir, { confirmUnprotectedKey: () => true })
      withhold(caseId, image.id)
      const pin = upsertPinOf({ captureId: image.id, body: 'A sign' }).id
      const bodyDoc = paragraph(
        { type: 'text', text: 'Files ' },
        mention('exhibit', fileId, 'marked.txt'),
        { type: 'text', text: ', ' },
        mention('note', pin, 'Pin 1 \u00b7 photo.png'),
        { type: 'text', text: ' and ' },
        mention('exhibit', document.id, 'statement.pdf')
      )
      createNote({ caseId, title: 'On files', bodyDoc })
      if (state === 'missing') expect(deleteExhibit(fileId)).toBe(true)
      if (read === 'an imported Case') await readImportedCopy()
      resetSigningKey()
    })
    const { caseId } = fixture
    const { rows } = await data<{ rows: Row[] }>('list_exhibits', { caseId })
    const cited = (name: string) =>
      `Exhibit ${String(rows.find((row) => row.name === name)?.citation)}`
    const pinName = `Pin 1 \u00b7 ${cited('photo.png')}`
    const file = state === 'held' ? cited('marked.txt') : 'exhibit'
    const body = `Files @${file}, @${pinName} and @statement.pdf`

    const notes = await data<Array<Row & { id: string }>>('list_notes', { caseId })
    const { id: noteId, body: listed } = notes.find((note) => note.title === 'On files')!
    expect(listed).toBe(body)
    const { references, ...note } = await data<{ references: Row[] }>('get_note', { noteId })
    expect(note).toMatchObject({ body })
    const [toFile, toPin, toDocument] = references
    expect(toFile).toMatchObject({
      targetType: 'exhibit',
      label: null,
      resolved: state === 'held',
      withheldFromAnalysis: true
    })
    expect(toFile.targetId === fileId).toBe(read === 'the source Case')
    expect(toPin).toMatchObject({ label: '', resolved: true })
    expect(toDocument).toMatchObject({ label: 'statement.pdf', resolved: true })
    expect(toDocument).not.toHaveProperty('withheldFromAnalysis')
    expect(await data('search_notes', { caseId, query: 'Files' })).toMatchObject([{ body }])
    const target = { caseId, targetType: 'exhibit', targetId: toFile.targetId }
    expect(await data('note_backlinks', target)).toMatchObject([{ noteId, snippet: body }])
    const events = await data<Row[]>('recent_activity', { limit: 200 })
    expect(events.find((event) => event.noteId === toPin.targetId)?.title).toBe(pinName)

    await writeUserData(tempDir, () => {
      for (const flag of listWithheldFlags(caseId)) clearWithheld(flag)
    })
    expect(await data('get_note', { noteId })).toMatchObject({
      body: 'Files @marked.txt, @Pin 1 \u00b7 photo.png and @statement.pdf'
    })
  })
})
