import type { HashVerification, RecentActivityEvent } from '@shared/types'
import { MAX_RECENT_ACTIVITY_LIMIT, RECENT_ACTIVITY_LIMIT } from '@shared/constants'
import { pinNoteLabel } from '@shared/pinNoteLabel'
import { getDb } from '@main/services/db/core'
import { caseOfPinned, PINS } from '@main/services/db/pinNoteRepo'

// Cross-aggregate read for the dashboard's recent-activity feed (#403). It
// spans captures, notes and cases, so it fits no single-aggregate repo;
// diagnosticsRepo is the precedent for a read-only module of this shape.
//
// Capture and note events only. Selector matches are a count on their Capture's
// row, never events of their own (maintainer ruling 2026-12-29, #675): the count
// includes rows whose `matched_at` is NULL, and a rescan that matches an old
// Capture does not bring that Capture back as new activity.

interface ActivityRow {
  kind: 'capture' | 'note'
  id: string
  case_id: string
  case_name: string
  case_type: string | null
  title: string | null
  url: string | null
  // The pin a note belongs to and the title of its Capture or image Exhibit (#2540); null on every other row.
  pin_number: number | null
  pin_capture_title: string | null
  ts: string
  last_verified_status: string | null
  // Null on a note row, which has no matches.
  selector_match_count: number | null
}

// Each source is bounded and ordered before the union, so SQLite never sorts
// more than `limit` rows per source however large the tables get. The outer
// ORDER BY breaks ties on id so a page of same-second events is stable across
// calls — two captures written in the same second must not swap places on a
// refetch.
//
// The match count sits outside the captures source's LIMIT, so it runs once per
// Capture that fits the limit, whatever plan SQLite picks. Inside, a plan that
// sorts the source would run it for more Captures than that.
const RECENT_ACTIVITY_SQL = `
  SELECT
    r.*,
    (SELECT COUNT(*) FROM selector_matches m WHERE m.capture_id = r.id) AS selector_match_count
  FROM (
    SELECT
      'capture' AS kind,
      c.id AS id,
      c.case_id AS case_id,
      cs.name AS case_name,
      cs.type AS case_type,
      c.title AS title,
      c.url AS url,
      NULL AS pin_number,
      NULL AS pin_capture_title,
      c.created_at AS ts,
      c.last_verified_status AS last_verified_status
    FROM captures c
    JOIN cases cs ON cs.id = c.case_id
    WHERE cs.archived = 0
    ORDER BY c.created_at DESC, c.id DESC
    LIMIT :limit
  ) r
  UNION ALL
  SELECT *, NULL AS selector_match_count FROM (
    SELECT
      'note' AS kind,
      n.id AS id,
      n.case_id AS case_id,
      cs.name AS case_name,
      cs.type AS case_type,
      n.title AS title,
      n.source_url AS url,
      p.number AS pin_number,
      COALESCE((SELECT c.title FROM captures c WHERE c.id = p.on_id),
               (SELECT e.name FROM exhibits e WHERE e.id = p.on_id)) AS pin_capture_title,
      n.updated_at AS ts,
      NULL AS last_verified_status
    FROM notes n
    JOIN cases cs ON cs.id = n.case_id
    LEFT JOIN ${PINS} p
      ON p.id = n.id
     AND COALESCE(p.author_installation_id, '') = COALESCE(n.author_installation_id, '')
     AND n.case_id IN (${caseOfPinned('p.on_id')})
    WHERE cs.archived = 0 AND n.deleted_at IS NULL
    ORDER BY n.updated_at DESC, n.id DESC
    LIMIT :limit
  )
  ORDER BY ts DESC, id DESC
  LIMIT :limit
`

const CASE_TYPES = ['crypto', 'malware', 'fraud', 'custom'] as const
const VERIFIED_STATUSES = [
  'verified',
  'tampered',
  'missing',
  'chain-broken',
  'legacy',
  'verifier-too-old'
] as const

function toCaseType(value: string | null): RecentActivityEvent['caseType'] {
  return CASE_TYPES.find((t) => t === value)
}

function toVerifiedStatus(value: string | null): HashVerification['status'] | undefined {
  return VERIFIED_STATUSES.find((s) => s === value)
}

function toEvent(row: ActivityRow): RecentActivityEvent {
  const base = {
    caseId: row.case_id,
    caseName: row.case_name,
    caseType: toCaseType(row.case_type),
    occurredAt: row.ts,
    title: row.title === null || row.title === '' ? null : row.title
  }
  if (row.kind === 'note' && row.pin_number !== null) {
    const title = pinNoteLabel({
      pin: { number: row.pin_number, captureTitle: row.pin_capture_title },
      sourceUrl: row.url ?? undefined
    })
    return { ...base, title, kind: 'note', noteId: row.id }
  }
  if (row.kind === 'note') {
    return { ...base, kind: 'note', noteId: row.id }
  }
  return {
    ...base,
    kind: 'capture',
    captureId: row.id,
    url: row.url ?? '',
    lastVerifiedStatus: toVerifiedStatus(row.last_verified_status),
    selectorMatchCount: row.selector_match_count ?? 0
  }
}

/**
 * The most recent events across every non-archived case, newest first.
 *
 * `limit` is clamped rather than trusted: it arrives over IPC, and the point of
 * the query is that the renderer never fetches everything and sorts.
 */
export function listRecentActivity(limit: number = RECENT_ACTIVITY_LIMIT): RecentActivityEvent[] {
  const bounded = Math.min(
    MAX_RECENT_ACTIVITY_LIMIT,
    Math.max(1, Math.floor(Number.isFinite(limit) ? limit : RECENT_ACTIVITY_LIMIT))
  )
  const rows = getDb().prepare(RECENT_ACTIVITY_SQL).all({ limit: bounded }) as ActivityRow[]
  return rows.map(toEvent)
}
