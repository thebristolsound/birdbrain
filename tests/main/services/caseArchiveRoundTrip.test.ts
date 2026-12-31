import { describe, it, expect, afterEach, beforeEach } from 'vitest'
import { createHash } from 'crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { initDatabase, closeDatabase, getDb, withTransaction } from '@main/services/db/core'
import type { ImportCtx } from '@main/services/db/core'
import {
  createCase,
  getCase,
  updateCase,
  collectCaseRow,
  importCaseRow,
  getAutoCapturePolicy,
  setAutoCapturePolicy
} from '@main/services/db/caseRepo'
import {
  insertCapture,
  setCaptureVerification,
  setCaptureTrustedTime,
  toggleFavorite,
  getCaptureTextContent,
  collectCapturesForCase,
  collectCaptureFavoritesForCase,
  importCaptureRows,
  importCaptureFavoriteRows
} from '@main/services/db/captureRepo'
import {
  createTag,
  addTagToCapture,
  collectTagsForCase,
  collectCaptureTagsForCase,
  collectNoteTagsForCase,
  getTagsForNote,
  addTagToNote,
  importTagRows,
  importCaptureTagRows,
  importNoteTagRows
} from '@main/services/db/tagRepo'
import {
  createSelector,
  matchSelectorAgainstCaptures,
  collectSelectorsForCase,
  collectSelectorMatchesForCase,
  importSelectorRows,
  importSelectorMatchRows
} from '@main/services/db/selectorRepo'
import {
  createNote,
  collectNotesForCase,
  importNoteRows,
  type NoteImportCtx
} from '@main/services/db/noteRepo'
import {
  createWaybackRef,
  collectWaybackRefsForCase,
  importWaybackRefRows
} from '@main/services/db/waybackRefRepo'
import {
  insertExtractedData,
  collectExtractedDataForCase,
  importExtractedDataRows
} from '@main/services/db/extractedDataRepo'
import {
  collectAnnotationsForCase,
  collectAnnotationPinsForCase,
  importAnnotationRows,
  importAnnotationPinRows
} from '@main/services/annotations'
import { listDerivedFilesForCase } from '@main/services/db/derivedFileRepo'
import {
  CASE_ARCHIVE_SCHEMA_VERSION,
  exportCaseArchive,
  importCaseArchive
} from '@main/services/caseArchive'
import { verifyCaseDerivedFiles } from '@main/services/exhibits'
import { appendManifestEntry, initManifest } from '@main/services/manifest'
import { ensureCaseDir, getStorageRoot, initStorage } from '@main/services/storage'
import { initSettings, updateSettings } from '@main/services/settings'
import { initInstallationId, resetInstallationId } from '@main/services/installationId'
import { initSigningKey, resetSigningKey } from '@main/services/signingKey'
import { readStoredZip } from '@main/services/zipRead'
import { signDerivedFile } from '../../helpers/archiveDerivedFiles'
import {
  ENGINE_BOUND_TLS,
  ENGINE_FILES,
  ENGINE_HASHES,
  ENGINE_INVENTORY,
  ENGINE_SCROLL_TO_LOAD
} from '../../helpers/captureEnginePackage'
import { seedEngineCapture } from '../../helpers/captureEngineCapture'
import { defaultCaptureStore, type CaptureArtifactType } from '@main/services/captureStore'
import { verifyCapture } from '@main/services/captureLifecycle'

type Row = Record<string, unknown>

const NEW_CASE = 'imported-case-id'
const mapId = (id: string): string => `X-${id}`
const mapTag = (id: string): string => id
const ctx: NoteImportCtx = {
  newCaseId: NEW_CASE,
  mapId,
  carries: () => true,
  mapTag,
  getText: (oldId) => `text-of-${oldId}`
}

const byId = (a: Row, b: Row) => String(a.id).localeCompare(String(b.id))

describe('case archive round-trip fidelity (repo bulk ops)', () => {
  afterEach(() => closeDatabase())

  it('every table survives field-for-field modulo intended transforms', async () => {
    await initDatabase(':memory:')
    const c = createCase({ name: 'Source', description: 'src', type: 'custom' })
    // A non-default auto-capture policy (#400). With the columns left NULL the
    // case-row comparison at the bottom passes even if importCaseRow never
    // learns them, so the archive would silently drop the exclusion list — and
    // a re-imported case would capture pages the operator excluded.
    setAutoCapturePolicy(c.id, {
      exclusions: ['*.bank.com', '/\\.gov(\\.|\\/|$)/i'],
      mode: 'override'
    })
    // A case number and the demo flag (#399/#405), set for the same reason the
    // policy above is non-default: left NULL/0, the verbatim case-row
    // comparison passes even if importCaseRow silently drops the columns — and
    // a re-imported demo case would present as an ordinary case.
    updateCase({ id: c.id, caseNumber: 'CPS 2026/114' })
    getDb().prepare('UPDATE cases SET is_demo = 1 WHERE id = ?').run(c.id)

    // Two captures with full provenance: cap2 supersedes cap1, non-default
    // method, consent suppression, TLS chain, verification + trusted time.
    const cap1 = insertCapture({
      caseId: c.id,
      url: 'https://a.example',
      title: 'A',
      hash: 'h1',
      timestamp: '2026-01-01T00:00:00Z',
      textContent: 'alpha text',
      textRead: true,
      format: 'mhtml',
      mhtmlPath: `${c.id}/cap1.mhtml`,
      sizeBytes: 111,
      manifestIndex: 0,
      entryHash: 'e1',
      operatorId: 'op-1',
      operatorName: 'Op'
    })
    const cap2 = insertCapture({
      caseId: c.id,
      url: 'https://b.example',
      title: 'B',
      hash: 'h2',
      timestamp: '2026-01-02T00:00:00Z',
      textContent: 'bravo text',
      textRead: false,
      format: 'mhtml',
      method: 'background',
      supersedesCaptureId: cap1.id,
      consentSuppression: 'filter-list',
      tlsCertChain: '{"status":"unavailable"}',
      // A Persona (#1498) that neither database registers: the import copies both columns as
      // they are, with no lookup.
      personaId: 'persona-exporter',
      personaLabel: 'Analyst sock A'
    })
    // Every capture engine mirror column set (#1907), so the deep comparison below fails if
    // the import drops one. No entry carries both `boundTls` and `boundTlsAbsent`, but the
    // import copies each column on its own.
    const engineColumns: Row = {
      transaction_record_hash: ENGINE_HASHES.transactionRecord,
      pdf_hash: ENGINE_HASHES.pdf,
      inventory: JSON.stringify(ENGINE_INVENTORY),
      scroll_to_load: JSON.stringify(ENGINE_SCROLL_TO_LOAD),
      bound_tls: JSON.stringify(ENGINE_BOUND_TLS),
      bound_tls_absent: 'from-cache'
    }
    for (const [column, value] of Object.entries(engineColumns)) {
      getDb().prepare(`UPDATE captures SET ${column} = ? WHERE id = ?`).run(value, cap2.id)
    }
    // A link Capture whose source is cap1 (ADR-0040). Its source id must be remapped on the
    // way in, as cap2's supersedes id is, and the other two fields copied as they are.
    const cap3 = insertCapture({
      caseId: c.id,
      url: 'https://c.example',
      title: 'C',
      hash: 'h3',
      timestamp: '2026-01-03T00:00:00Z',
      method: 'background',
      linkedFromCaptureId: cap1.id,
      linkedFromContentHash: 'b'.repeat(64),
      linkHref: 'http://c.example'
    })
    setCaptureVerification(cap1.id, {
      status: 'verified',
      computedHash: 'h1',
      verifiedAt: '2026-01-03T00:00:00Z'
    })
    setCaptureTrustedTime(cap2.id, 'pending')
    toggleFavorite(cap1.id)

    const tag = createTag({ name: 'Evidence', color: '#f00' })
    addTagToCapture({ captureId: cap1.id, tagId: tag.id })

    // Non-null origin, deliberately: with NULL the deep column comparison
    // below passes even if importSelectorRows never learns the column (#395).
    const sel = createSelector({
      caseId: c.id,
      pattern: 'alpha',
      isRegex: false,
      origin: 'extension'
    })
    matchSelectorAgainstCaptures(sel.id, [{ captureId: cap1.id, text: 'alpha text' }], 'create')
    // And one without, so NULL-survives-as-NULL is covered in the same pass.
    createSelector({ caseId: c.id, pattern: 'legacy', isRegex: false })

    // Rich body, so the deep column comparison below covers body_doc too.
    const note = createNote({
      caseId: c.id,
      captureId: cap1.id,
      title: 'N',
      bodyDoc: JSON.stringify({
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'note body' }] }]
      })
    })
    // Note-level tags (#391). Two of them, deliberately: `tag` is also on a
    // capture, so it would survive the round trip through capture_tags alone,
    // while `noteOnlyTag` reaches the archive ONLY through note_tags — with
    // collectTagsForCase left un-unioned, the note_tags row would cite a tag
    // absent from data.json and the import would fail its foreign key.
    const noteOnlyTag = createTag({ name: 'Analyst note', color: '#0f0' })
    addTagToNote({ noteId: note.id, tagId: tag.id })
    addTagToNote({ noteId: note.id, tagId: noteOnlyTag.id })

    insertExtractedData(cap1.id, c.id, 'https://a.example', [
      { category: 'contact', subcategory: 'email', value: 'a@example.com' }
    ])
    createWaybackRef({
      captureId: cap1.id,
      checkedAt: '2026-01-06T00:00:00Z',
      snapshot: {
        timestamp: '2026-01-01T00:00:00Z',
        snapshotUrl: 'https://web.archive.org/web/x',
        originalUrl: 'https://a.example',
        digest: 'd1',
        statusCode: 200,
        mimeType: 'text/html'
      }
    })
    // Annotations/pins: seed through the bulk import ops with an
    // identity ctx targeting the SOURCE case (their interactive write paths
    // need renderer payloads).
    const identity: ImportCtx = {
      newCaseId: c.id,
      mapId: (id) => id,
      mapTag: (id) => id,
      getText: () => ''
    }
    importAnnotationRows(
      [
        {
          capture_id: cap1.id,
          schema_version: 1,
          shapes_json: '[]',
          image_width: 800,
          image_height: 600,
          updated_at: '2026-01-04T00:00:00Z',
          updated_by: 'Op'
        }
      ],
      [],
      identity
    )
    importAnnotationPinRows(
      [
        {
          id: 'pin-1',
          capture_id: cap1.id,
          number: 1,
          body: 'pin body',
          created_at: '2026-01-04T00:00:00Z',
          updated_at: '2026-01-04T00:00:00Z'
        }
      ],
      identity
    )

    // Collect everything, then import into a FRESH database.
    const src = {
      case: collectCaseRow(c.id),
      captures: collectCapturesForCase(c.id),
      tags: collectTagsForCase(c.id),
      captureTags: collectCaptureTagsForCase(c.id),
      noteTags: collectNoteTagsForCase(c.id),
      selectors: collectSelectorsForCase(c.id),
      selectorMatches: collectSelectorMatchesForCase(c.id),
      notes: collectNotesForCase(c.id),
      captureFavorites: collectCaptureFavoritesForCase(c.id),
      annotations: collectAnnotationsForCase(c.id),
      annotationPins: collectAnnotationPinsForCase(c.id),
      extractedData: collectExtractedDataForCase(c.id),
      captureArchiveRefs: collectWaybackRefsForCase(c.id)
    }
    closeDatabase()
    await initDatabase(':memory:')

    withTransaction(() => {
      importCaseRow(src.case, ctx)
      importTagRows(src.tags) // fresh DB: ids free, no merge needed
      importCaptureRows(src.captures, ctx)
      importCaptureTagRows(src.captureTags, ctx)
      importSelectorRows(src.selectors, ctx)
      importSelectorMatchRows(src.selectorMatches, ctx)
      importCaptureFavoriteRows(src.captureFavorites, ctx)
      importAnnotationRows(src.annotations, src.annotationPins, ctx)
      importAnnotationPinRows(src.annotationPins, ctx)
      importExtractedDataRows(src.extractedData, ctx)
      importWaybackRefRows(src.captureArchiveRefs, ctx)
      importNoteRows(src.notes, ctx)
      // After the notes, whose rows note_tags has a foreign key onto (#391).
      importNoteTagRows(src.noteTags, ctx)
    })

    // Captures: field-for-field modulo id/case_id/supersedes remap, the
    // artifact paths re-rooted under the new case (#1592), and the saved
    // verification result cleared (#1523).
    const reroot = (path: unknown) =>
      typeof path === 'string' ? path.replace(`${c.id}/`, `${NEW_CASE}/`) : path
    const expectedCaptures = src.captures
      .map((r) => ({
        ...r,
        id: mapId(r.id as string),
        case_id: NEW_CASE,
        supersedes_capture_id: r.supersedes_capture_id
          ? mapId(r.supersedes_capture_id as string)
          : null,
        linked_from_capture_id: r.linked_from_capture_id
          ? mapId(r.linked_from_capture_id as string)
          : null,
        html_path: reroot(r.html_path),
        screenshot_path: reroot(r.screenshot_path),
        mhtml_path: reroot(r.mhtml_path),
        last_verified_at: null,
        last_verified_hash: null,
        last_verified_status: null
      }))
      .sort(byId)
    expect(collectCapturesForCase(NEW_CASE).sort(byId)).toEqual(expectedCaptures)

    // The intended transforms, asserted explicitly:
    const imported2 = collectCapturesForCase(NEW_CASE).find((r) => r.id === mapId(cap2.id)) as Row
    expect(imported2.supersedes_capture_id).toBe(mapId(cap1.id)) // REMAPPED, not copied
    expect(imported2.method).toBe('background') // non-default survived
    expect(imported2.consent_suppression).toBe('filter-list')
    expect(imported2.text_read).toBe(0) // a stored 0 stays apart from null (#2164)
    expect(imported2).toMatchObject(engineColumns)
    expect(imported2).toMatchObject({
      persona_id: 'persona-exporter', // copied, not remapped
      persona_label: 'Analyst sock A'
    })
    const imported3 = collectCapturesForCase(NEW_CASE).find((r) => r.id === mapId(cap3.id)) as Row
    expect(imported3).toMatchObject({
      linked_from_capture_id: mapId(cap1.id), // REMAPPED, not copied
      linked_from_content_hash: 'b'.repeat(64),
      link_href: 'http://c.example'
    })
    // cap1 left the source verified and the export carried that result; the
    // import writes null, so the imported Capture reads unverified (#1523).
    const source1 = src.captures.find((r) => r.id === cap1.id) as Row
    expect(source1.last_verified_status).toBe('verified')
    const imported1 = collectCapturesForCase(NEW_CASE).find((r) => r.id === mapId(cap1.id)) as Row
    expect(imported1.text_read).toBe(1)
    expect(imported1.last_verified_at).toBeNull()
    expect(imported1.last_verified_hash).toBeNull()
    expect(imported1.last_verified_status).toBeNull()

    // Extracted Text arrives via ctx.getText (staged sidecars in production).
    expect(getCaptureTextContent(mapId(cap1.id))).toBe(`text-of-${cap1.id}`)

    // Every other table: deep equality after its transform.
    expect(collectTagsForCase(NEW_CASE).sort(byId)).toEqual([...src.tags].sort(byId))
    expect(collectCaptureTagsForCase(NEW_CASE)).toEqual(
      src.captureTags.map((r) => ({ ...r, capture_id: mapId(r.capture_id as string) }))
    )
    expect(collectSelectorsForCase(NEW_CASE).sort(byId)).toEqual(
      src.selectors.map((r) => ({ ...r, id: mapId(r.id as string), case_id: NEW_CASE })).sort(byId)
    )
    expect(collectSelectorMatchesForCase(NEW_CASE)).toEqual(
      src.selectorMatches.map((r) => ({
        ...r,
        selector_id: mapId(r.selector_id as string),
        capture_id: mapId(r.capture_id as string)
      }))
    )
    expect(collectNotesForCase(NEW_CASE).sort(byId)).toEqual(
      src.notes
        .map((r) => ({
          ...r,
          id: mapId(r.id as string),
          case_id: NEW_CASE,
          capture_id: r.capture_id ? mapId(r.capture_id as string) : null
        }))
        .sort(byId)
    )
    // Note tags (#391): both links survive with the note id remapped, and the
    // note-only tag came across with them.
    expect(collectNoteTagsForCase(NEW_CASE)).toEqual(
      src.noteTags.map((r) => ({ ...r, note_id: mapId(r.note_id as string) }))
    )
    expect(
      getTagsForNote(mapId(note.id))
        .map((t) => t.name)
        .sort()
    ).toEqual(['Analyst note', 'Evidence'])
    expect(collectCaptureFavoritesForCase(NEW_CASE)).toEqual(
      src.captureFavorites.map((r) => ({ ...r, capture_id: mapId(r.capture_id as string) }))
    )
    expect(collectAnnotationsForCase(NEW_CASE)).toEqual(
      src.annotations.map((r) => ({ ...r, capture_id: mapId(r.capture_id as string) }))
    )
    expect(collectAnnotationPinsForCase(NEW_CASE)).toEqual(
      src.annotationPins.map((r) => ({
        ...r,
        id: mapId(r.id as string),
        capture_id: mapId(r.capture_id as string)
      }))
    )
    expect(collectExtractedDataForCase(NEW_CASE).sort(byId)).toEqual(
      src.extractedData
        .map((r) => ({
          ...r,
          id: mapId(r.id as string),
          capture_id: mapId(r.capture_id as string),
          case_id: NEW_CASE
        }))
        .sort(byId)
    )
    expect(collectWaybackRefsForCase(NEW_CASE)).toEqual(
      src.captureArchiveRefs.map((r) => ({
        ...r,
        id: mapId(r.id as string),
        capture_id: mapId(r.capture_id as string)
      }))
    )
    // Case row itself (id replaced, everything else verbatim).
    expect(collectCaseRow(NEW_CASE)).toEqual({ ...src.case, id: NEW_CASE })
    // And read back through the repo, not just as raw columns: the imported
    // case must enforce the policy it was exported under (#400).
    expect(getAutoCapturePolicy(NEW_CASE)).toEqual({
      exclusions: ['*.bank.com', '/\\.gov(\\.|\\/|$)/i'],
      mode: 'override'
    })
    // The case number survives and the demo case still identifies itself as
    // one after the round trip (#399/#405).
    expect(getCase(NEW_CASE)?.caseNumber).toBe('CPS 2026/114')
    expect(getCase(NEW_CASE)?.isDemo).toBe(true)
  })

  // The archive read promises insertion order (#2459). With every index in place SQLite returns
  // that order even without an ORDER BY, so the second half drops the index it reads through: the
  // next best one, on (case_id, category), would return the rows by category.
  it('reads extracted rows in insertion order, whichever index SQLite picks', async () => {
    await initDatabase(':memory:')
    const c = createCase({ name: 'Order' })
    const capture = insertCapture({
      caseId: c.id,
      url: 'https://a.example',
      title: 'A',
      hash: 'h1',
      timestamp: '2026-01-01T00:00:00Z'
    })
    const inserted = ['Vulnerability', 'Tracking Code', 'Infrastructure', 'Accounts']
    insertExtractedData(
      capture.id,
      c.id,
      'https://a.example',
      inserted.map((category) => ({ category, subcategory: 's', value: `value of ${category}` }))
    )

    const indexed = collectExtractedDataForCase(c.id)
    expect(indexed.map((row) => row.category)).toEqual(inserted)

    getDb().exec('DROP INDEX idx_extracted_data_case_id')
    expect(collectExtractedDataForCase(c.id)).toEqual(indexed)
    expect(collectExtractedDataForCase(c.id)).toEqual(indexed)
  })

  // A pre-v30 archive has no exclusion keys on its case row. It must import as
  // the default policy rather than throwing or writing junk — the same "no
  // exclusions, stack on global" a case that never set one reads as.
  it('an archive case row without exclusion columns imports as the default policy', async () => {
    await initDatabase(':memory:')
    withTransaction(() => {
      importCaseRow(
        {
          id: 'src',
          name: 'Old Epoch',
          type: 'custom',
          created_at: '2024-01-01T00:00:00Z',
          updated_at: '2024-01-01T00:00:00Z'
        },
        ctx
      )
    })

    expect(getAutoCapturePolicy(NEW_CASE)).toEqual({ exclusions: [], mode: 'stack' })
    // Pre-v31 rows also carry no case_number/is_demo keys (#399): they import
    // as never-numbered and not-a-demo rather than throwing.
    expect(getCase(NEW_CASE)?.caseNumber).toBeUndefined()
    expect(getCase(NEW_CASE)?.isDemo).toBe(false)
  })

  it('old-epoch archive rows (missing method/supersedes/consent columns) import with DDL defaults', async () => {
    await initDatabase(':memory:')
    createCase({ name: 'Target', description: '', type: 'custom' })
    // A pre-v23 archive row: none of the provenance columns exist as keys.
    const oldEpochRow: Row = {
      id: 'old-cap',
      case_id: 'ignored',
      url: 'https://old.example',
      title: 'Old',
      hash: 'h',
      timestamp: '2024-01-01T00:00:00Z',
      created_at: '2024-01-01T00:00:00Z'
    }
    withTransaction(() => {
      importCaseRow(
        {
          id: 'src',
          name: 'S',
          type: 'custom',
          created_at: '2024-01-01T00:00:00Z',
          updated_at: '2024-01-01T00:00:00Z'
        },
        ctx
      )
      importCaptureRows([oldEpochRow], ctx)
    })
    const [row] = collectCapturesForCase(NEW_CASE) as Row[]
    expect(row.method).toBe('extension')
    expect(row.supersedes_capture_id).toBeNull()
    expect(row.consent_suppression).toBeNull()
    expect(row.format).toBe('html')
  })

  // #1069: an archive row may predate the columns, or carry a value edited by hand. Neither is
  // stored as a provenance claim the app cannot read.
  it('a selector match row without readable provenance imports with null in both columns', async () => {
    await initDatabase(':memory:')
    const target = createCase({ name: 'Target', description: '', type: 'custom' })
    const sel = createSelector({ caseId: target.id, pattern: 'x' })
    const capture = (id: string) =>
      insertCapture({
        id,
        caseId: target.id,
        url: `https://${id}`,
        title: id,
        hash: id,
        timestamp: '2026-01-01T00:00:00Z'
      })
    const [oldEpoch, edited] = [capture('old'), capture('edited')]
    const identity: ImportCtx = { ...ctx, newCaseId: target.id, mapId: (id) => id }

    withTransaction(() => {
      importSelectorMatchRows(
        [
          { selector_id: sel.id, capture_id: oldEpoch.id },
          { selector_id: sel.id, capture_id: edited.id, matched_at: 42, match_origin: 'imported' }
        ],
        identity
      )
    })

    expect(
      collectSelectorMatchesForCase(target.id).sort((a, b) =>
        byId({ id: a.capture_id }, { id: b.capture_id })
      )
    ).toEqual([
      { selector_id: sel.id, capture_id: edited.id, matched_at: null, match_origin: null },
      { selector_id: sel.id, capture_id: oldEpoch.id, matched_at: null, match_origin: null }
    ])
  })

  // #1069: the time is checked like the origin. Only the form the app writes is kept, and
  // each value is judged on its own, so an unreadable one does not cost the row the other.
  it('a selector match time the app does not write imports as null, and the origin beside it is kept', async () => {
    await initDatabase(':memory:')
    const target = createCase({ name: 'Target', description: '', type: 'custom' })
    const sel = createSelector({ caseId: target.id, pattern: 'x' })
    const identity: ImportCtx = { ...ctx, newCaseId: target.id, mapId: (id) => id }
    const WRITTEN = '2026-04-06T09:30:00.000Z'
    const archived: Array<[string, unknown, unknown]> = [
      ['a-prose', 'yesterday', 'rescan'],
      ['b-empty', '', 'rescan'],
      ['c-date-only', '2026-04-06', 'rescan'],
      ['d-no-milliseconds', '2026-04-06T09:30:00Z', 'rescan'],
      ['e-written', WRITTEN, 'rescan'],
      ['f-unknown-origin', WRITTEN, 'imported']
    ]
    for (const [id] of archived) {
      insertCapture({
        id,
        caseId: target.id,
        url: `https://${id}`,
        title: id,
        hash: id,
        timestamp: '2026-01-01T00:00:00Z'
      })
    }

    withTransaction(() => {
      importSelectorMatchRows(
        archived.map(([capture_id, matched_at, match_origin]) => ({
          selector_id: sel.id,
          capture_id,
          matched_at,
          match_origin
        })),
        identity
      )
    })

    expect(
      collectSelectorMatchesForCase(target.id)
        .sort((a, b) => byId({ id: a.capture_id }, { id: b.capture_id }))
        .map(({ capture_id, matched_at, match_origin }) => [capture_id, matched_at, match_origin])
    ).toEqual([
      ['a-prose', null, 'rescan'],
      ['b-empty', null, 'rescan'],
      ['c-date-only', null, 'rescan'],
      ['d-no-milliseconds', null, 'rescan'],
      ['e-written', WRITTEN, 'rescan'],
      ['f-unknown-origin', WRITTEN, null]
    ])
  })
})

// #1813: the archive itself, not the repo bulk ops. A Derived File the source
// chain anchors travels with its bytes, and the import restores its row from
// the signed entry, so an imported Case's package can enclose it.
describe('case archive round-trip of Derived Files', () => {
  let tempDir = ''

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'bb-archive-derived-'))
    initStorage(join(tempDir, 'captures'))
    await initDatabase(':memory:')
    resetInstallationId()
    initInstallationId(tempDir)
    resetSigningKey()
    await initSigningKey(tempDir, { confirmUnprotectedKey: () => true })
    initSettings(tempDir)
    updateSettings({ operatorName: 'Test Operator' })
  })

  afterEach(() => {
    closeDatabase()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('carries a thumbnail and restores its derived_files row', async () => {
    const source = createCase({ name: 'Derived source', description: '' }).id
    ensureCaseDir(source)
    const caseDir = join(getStorageRoot(), source)
    initManifest(caseDir)
    const page = Buffer.from('<html>derived source</html>')
    const contentHash = createHash('sha256').update(page).digest('hex')
    const captureId = 'capture-derived-1'
    writeFileSync(join(caseDir, `${captureId}.mhtml`), page)
    const { index, entryHash } = appendManifestEntry(caseDir, {
      type: 'capture',
      captureId,
      caseId: source,
      url: 'https://derived.example',
      timestamp: '2026-10-01T08:00:00.000Z',
      contentHash,
      sizeBytes: page.length,
      operatorId: 'op-1',
      operatorName: 'Test Operator',
      toolVersion: '0.1.0'
    })
    insertCapture({
      id: captureId,
      caseId: source,
      url: 'https://derived.example',
      title: 'Derived',
      hash: contentHash,
      timestamp: '2026-10-01T08:00:00.000Z',
      format: 'mhtml',
      mhtmlPath: `${source}/${captureId}.mhtml`,
      sizeBytes: page.length,
      manifestIndex: index,
      entryHash
    })
    const thumbnail = Buffer.from('thumbnail bytes the chain anchors')
    signDerivedFile({
      caseId: source,
      parentExhibitId: captureId,
      parentContentHash: contentHash,
      bytes: thumbnail
    })
    const [sourceRow] = listDerivedFilesForCase(source)

    const archive = join(tempDir, 'derived.birdbrain')
    await exportCaseArchive(source, archive)
    const zip = readStoredZip(readFileSync(archive))
    const name = `files/derived/${captureId}_thumb.jpg`
    expect(zip.get(name)).toEqual(thumbnail)
    const header = JSON.parse(zip.get('package.json')!.toString('utf-8'))
    expect(header.artifacts.map((a: { path: string }) => a.path)).toContain(name)

    closeDatabase()
    await initDatabase(':memory:')
    const { newCaseId, report } = await importCaseArchive(archive)
    expect(report.verification.overallValid).toBe(true)

    const [restored] = listDerivedFilesForCase(newCaseId)
    // A fresh id, the parent through the id map (no collision here), the path
    // re-rooted under the new Case; every other column as the source had it.
    expect(restored.id).not.toBe(sourceRow.id)
    expect({ ...restored, id: sourceRow.id }).toEqual({
      ...sourceRow,
      exhibitId: captureId,
      path: join(newCaseId, `${captureId}_thumb.jpg`)
    })
    expect(readFileSync(join(getStorageRoot(), restored.path))).toEqual(thumbnail)
    expect((await verifyCaseDerivedFiles(newCaseId)).get(captureId)).toEqual([
      expect.objectContaining({ derivedFileId: restored.id, status: 'verified' })
    ])
  })
})

// The capture engine's two files (docs/plans/2026-10-10-capture-engine-first-slice.md, Step 3),
// hand-made because nothing acquires them yet.
describe('case archive round-trip of the Transaction Record and PDF', () => {
  const CAPTURE_ID = 'capture-engine-1'
  let tempDir = ''
  let source = ''
  let archive = ''

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'bb-archive-engine-'))
    initStorage(join(tempDir, 'captures'))
    await initDatabase(':memory:')
    resetInstallationId()
    initInstallationId(tempDir)
    resetSigningKey()
    await initSigningKey(tempDir, { confirmUnprotectedKey: () => true })
    initSettings(tempDir)
    updateSettings({ operatorName: 'Test Operator' })
    source = createCase({ name: 'Engine source', description: '' }).id
    ensureCaseDir(source)
    const caseDir = join(getStorageRoot(), source)
    initManifest(caseDir)
    await seedEngineCapture({
      caseDir,
      caseId: source,
      captureId: CAPTURE_ID,
      store: defaultCaptureStore
    })
    archive = join(tempDir, 'engine.birdbrain')
    await exportCaseArchive(source, archive)
  })

  afterEach(() => {
    closeDatabase()
    rmSync(tempDir, { recursive: true, force: true })
  })

  const onDisk = (caseId: string, captureId: string, type: CaptureArtifactType) =>
    defaultCaptureStore.readArtifact(caseId, captureId, type)

  it('ships both files, under a header stating this build’s version', () => {
    const zip = readStoredZip(readFileSync(archive))
    expect(zip.get(`files/${CAPTURE_ID}.warc.gz`)).toEqual(ENGINE_FILES.transactionRecord)
    expect(zip.get(`files/${CAPTURE_ID}.pdf`)).toEqual(ENGINE_FILES.pdf)
    const header = JSON.parse(zip.get('package.json')!.toString('utf-8'))
    expect(header.schemaVersion).toBe(CASE_ARCHIVE_SCHEMA_VERSION)
  })

  it('restores both files under the id the Capture keeps', async () => {
    closeDatabase()
    await initDatabase(':memory:')

    const { newCaseId, report } = await importCaseArchive(archive)

    expect(report.verification.overallValid).toBe(true)
    expect(onDisk(newCaseId, CAPTURE_ID, 'warc.gz')).toEqual(ENGINE_FILES.transactionRecord)
    expect(onDisk(newCaseId, CAPTURE_ID, 'pdf')).toEqual(ENGINE_FILES.pdf)
    expect((await verifyCapture(CAPTURE_ID, defaultCaptureStore)).status).toBe('verified')
  })

  it('renames both files with a Capture whose id the import remaps', async () => {
    // The source Case is still here, so the Capture's id collides and is remapped.
    const { newCaseId, report } = await importCaseArchive(archive)

    expect(report.verification.overallValid).toBe(true)
    const [imported] = collectCapturesForCase(newCaseId) as Array<{ id: string }>
    expect(imported.id).not.toBe(CAPTURE_ID)
    expect(onDisk(newCaseId, imported.id, 'warc.gz')).toEqual(ENGINE_FILES.transactionRecord)
    expect(onDisk(newCaseId, imported.id, 'pdf')).toEqual(ENGINE_FILES.pdf)
    expect(
      readdirSync(join(getStorageRoot(), newCaseId)).filter((name) => name.startsWith(CAPTURE_ID))
    ).toEqual([])
    expect((await verifyCapture(imported.id, defaultCaptureStore)).status).toBe('verified')
  })
})
