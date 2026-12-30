import { v4 as uuid } from 'uuid'
import type {
  ExtractedDataCategory,
  ExtractedDataSubcategory,
  ExtractedDataItem,
  ExtractedDataSearch
} from '@shared/types'
import type { ExtractedDatum } from '@main/services/dataExtractor'
import { getDb, type ImportCtx } from '@main/services/db/core'
import { importedRowCheck } from '@main/services/db/workingRowRepo'

export function insertExtractedData(
  captureId: string,
  caseId: string,
  sourceUrl: string,
  data: ExtractedDatum[]
): void {
  if (data.length === 0) return
  const d = getDb()
  const now = new Date().toISOString()
  const insert = d.prepare(
    `INSERT OR IGNORE INTO extracted_data
       (id, capture_id, case_id, category, subcategory, value, source_url, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  )
  const run = d.transaction(() => {
    for (const item of data) {
      insert.run(
        uuid(),
        captureId,
        caseId,
        item.category,
        item.subcategory,
        item.value,
        sourceUrl,
        now
      )
    }
  })
  run()
}

// The five reads below take `exceptCaptureIds`, the Captures whose rows they leave out: none for
// the app's own reads, the Captures withheld from analysis for the MCP server (#1827).
const NOT_EXCEPTED = 'capture_id NOT IN (SELECT value FROM json_each(?))'

export function getExtractedCategories(
  caseId: string,
  exceptCaptureIds: readonly string[] = []
): ExtractedDataCategory[] {
  const rows = getDb()
    .prepare(
      `SELECT category, COUNT(*) as count
       FROM extracted_data
       WHERE case_id = ? AND ${NOT_EXCEPTED}
       GROUP BY category
       ORDER BY category`
    )
    .all(caseId, JSON.stringify(exceptCaptureIds)) as Array<{ category: string; count: number }>
  return rows.map((r) => ({ category: r.category, count: r.count }))
}

export function getExtractedSubcategories(
  caseId: string,
  category: string,
  exceptCaptureIds: readonly string[] = []
): ExtractedDataSubcategory[] {
  const rows = getDb()
    .prepare(
      `SELECT subcategory, COUNT(*) as count
       FROM extracted_data
       WHERE case_id = ? AND category = ? AND ${NOT_EXCEPTED}
       GROUP BY subcategory
       ORDER BY subcategory`
    )
    .all(caseId, category, JSON.stringify(exceptCaptureIds)) as Array<{
    subcategory: string
    count: number
  }>
  return rows.map((r) => ({ subcategory: r.subcategory, count: r.count }))
}

export function getExtractedItems(
  caseId: string,
  category: string,
  subcategory: string,
  exceptCaptureIds: readonly string[] = []
): ExtractedDataItem[] {
  const rows = getDb()
    .prepare(
      `SELECT value,
              COUNT(DISTINCT capture_id) as page_count,
              GROUP_CONCAT(source_url, '\n') as source_urls
       FROM (
         SELECT DISTINCT value, capture_id, source_url
         FROM extracted_data
         WHERE case_id = ? AND category = ? AND subcategory = ? AND ${NOT_EXCEPTED}
       )
       GROUP BY value
       ORDER BY page_count DESC, value`
    )
    .all(caseId, category, subcategory, JSON.stringify(exceptCaptureIds)) as Array<{
    value: string
    page_count: number
    source_urls: string | null
  }>
  return rows.map((r) => ({
    value: r.value,
    pageCount: r.page_count,
    sourceUrls: r.source_urls ? r.source_urls.split('\n').sort() : []
  }))
}

function escapeLike(term: string): string {
  return term.replace(/[\\%_]/g, (ch) => `\\${ch}`)
}

export const EXTRACTED_SEARCH_LIMIT = 500

export function searchExtractedData(
  caseId: string,
  query: string,
  exceptCaptureIds: readonly string[] = []
): ExtractedDataSearch {
  const trimmed = query.trim()
  if (!trimmed) return { results: [], truncated: false }
  const excepted = JSON.stringify(exceptCaptureIds)
  // One row past the limit tells a full list from one that was cut.
  const readLimit = EXTRACTED_SEARCH_LIMIT + 1

  const db = getDb()
  const rows =
    trimmed.length >= 3
      ? db
          .prepare(
            `SELECT category, subcategory, value,
                    COUNT(DISTINCT capture_id) as page_count,
                    GROUP_CONCAT(source_url, '\n') as source_urls
             FROM (
               SELECT DISTINCT ed.category, ed.subcategory, ed.value, ed.capture_id, ed.source_url
               FROM extracted_data ed
               JOIN extracted_data_fts f ON f.rowid = ed.rowid
               WHERE extracted_data_fts MATCH ? AND ed.case_id = ? AND ed.${NOT_EXCEPTED}
             )
             GROUP BY category, subcategory, value
             ORDER BY category, subcategory, value
             LIMIT ?`
          )
          .all(`"${trimmed.replace(/"/g, '""')}"`, caseId, excepted, readLimit)
      : db
          .prepare(
            `SELECT category, subcategory, value,
                    COUNT(DISTINCT capture_id) as page_count,
                    GROUP_CONCAT(source_url, '\n') as source_urls
             FROM (
               SELECT DISTINCT category, subcategory, value, capture_id, source_url
               FROM extracted_data
               WHERE case_id = ? AND (value LIKE ? ESCAPE '\\' OR source_url LIKE ? ESCAPE '\\')
                 AND ${NOT_EXCEPTED}
             )
             GROUP BY category, subcategory, value
             ORDER BY category, subcategory, value
             LIMIT ?`
          )
          .all(caseId, `%${escapeLike(trimmed)}%`, `%${escapeLike(trimmed)}%`, excepted, readLimit)

  const results = (
    rows as Array<{
      category: string
      subcategory: string
      value: string
      page_count: number
      source_urls: string | null
    }>
  )
    .slice(0, EXTRACTED_SEARCH_LIMIT)
    .map((r) => ({
      value: r.value,
      category: r.category,
      subcategory: r.subcategory,
      pageCount: r.page_count,
      sourceUrls: r.source_urls ? Array.from(new Set(r.source_urls.split('\n'))).sort() : []
    }))
  return { results, truncated: rows.length > EXTRACTED_SEARCH_LIMIT }
}

export function getExtractedDataCountForCase(
  caseId: string,
  exceptCaptureIds: readonly string[] = []
): number {
  const row = getDb()
    .prepare(`SELECT COUNT(*) as count FROM extracted_data WHERE case_id = ? AND ${NOT_EXCEPTED}`)
    .get(caseId, JSON.stringify(exceptCaptureIds)) as { count: number }
  return row.count
}

export function hasExtractedDataForCapture(captureId: string): boolean {
  return (
    getDb().prepare('SELECT 1 FROM extracted_data WHERE capture_id = ? LIMIT 1').get(captureId) !==
    undefined
  )
}

export function deleteExtractedDataForCapture(captureId: string): void {
  getDb().prepare('DELETE FROM extracted_data WHERE capture_id = ?').run(captureId)
}

// Replaces a capture's rows in one transaction, so the old rows go only with a
// successful extraction. An empty `data` clears the rows.
export function replaceExtractedDataForCapture(
  captureId: string,
  caseId: string,
  sourceUrl: string,
  data: ExtractedDatum[]
): void {
  const d = getDb()
  d.transaction(() => {
    d.prepare('DELETE FROM extracted_data WHERE capture_id = ?').run(captureId)
    insertExtractedData(captureId, caseId, sourceUrl, data)
  })()
}

// --- Archive bulk ops ---

export function collectExtractedDataForCase(caseId: string): Record<string, unknown>[] {
  return getDb()
    .prepare('SELECT * FROM extracted_data WHERE case_id = ? ORDER BY rowid')
    .all(caseId) as Record<string, unknown>[]
}

// extracted_data_fts is maintained by trigger.
export function importExtractedDataRows(rows: Record<string, unknown>[], ctx: ImportCtx): void {
  const insert = getDb().prepare(
    `INSERT INTO extracted_data (id, capture_id, case_id, category, subcategory, value, source_url, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  )
  const inCase = importedRowCheck('captures', ctx, 'An archived extracted datum')
  for (const ed of rows) {
    const captureId = ctx.mapId(ed.capture_id as string)
    inCase(captureId, 'Capture')
    insert.run(
      ctx.mapId(ed.id as string),
      captureId,
      ctx.newCaseId,
      ed.category ?? null,
      ed.subcategory ?? null,
      ed.value ?? null,
      ed.source_url ?? null,
      ed.created_at ?? null
    )
  }
}
