import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { initDatabase, closeDatabase, getDb } from '@main/services/db/core'
import { createCase, updateCase } from '@main/services/db/caseRepo'
import { insertCapture, setCaptureVerification } from '@main/services/db/captureRepo'
import { upsertPin } from '@main/services/annotations'
import { createNote, updateNote } from '@main/services/db/noteRepo'
import { listRecentActivity } from '@main/services/db/activityRepo'
import {
  createSelector,
  matchSelectorAgainstCaptures,
  updateSelector
} from '@main/services/db/selectorRepo'
import type { MatchOrigin } from '@shared/types'
import { MAX_RECENT_ACTIVITY_LIMIT } from '@shared/constants'

// The repository timestamps rows with Date.now(), so ordering fixtures set the
// two columns the feed sorts on directly. Everything else about the rows is
// built through the real repositories.
function setCaptureCreatedAt(captureId: string, iso: string): void {
  getDb().prepare('UPDATE captures SET created_at = ? WHERE id = ?').run(iso, captureId)
}

function setNoteUpdatedAt(noteId: string, iso: string): void {
  getDb().prepare('UPDATE notes SET updated_at = ? WHERE id = ?').run(iso, noteId)
}

function seedCapture(caseId: string, title: string, createdAt: string, id?: string): string {
  const capture = insertCapture({
    caseId,
    url: `https://example.com/${title}`,
    title,
    hash: `hash-${title}`,
    timestamp: createdAt,
    ...(id ? { id } : {})
  })
  setCaptureCreatedAt(capture.id, createdAt)
  return capture.id
}

function seedNote(caseId: string, title: string, updatedAt: string): string {
  const note = createNote({ caseId, title, body: `${title} body` })
  setNoteUpdatedAt(note.id, updatedAt)
  return note.id
}

// Matches one new Selector against each given Capture, as a match pass does.
function seedMatches(caseId: string, captureIds: string[], origin: MatchOrigin = 'create'): string {
  const selector = createSelector({ caseId, pattern: 'needle', isRegex: false })
  matchSelectorAgainstCaptures(
    selector.id,
    captureIds.map((captureId) => ({ captureId, text: 'a needle, and one more needle' })),
    origin
  )
  return selector.id
}

function selectorMatchCounts(limit?: number): Record<string, number> {
  return Object.fromEntries(
    listRecentActivity(limit).flatMap((e) =>
      e.kind === 'capture' ? [[e.title, e.selectorMatchCount]] : []
    )
  )
}

interface PlanStep {
  id: number
  parent: number
  detail: string
}

// The plan of the statement listRecentActivity prepares, read through the prepare call because
// the SQL is not exported.
function recentActivityPlan(limit: number): PlanStep[] {
  const prepare = vi.spyOn(getDb(), 'prepare')
  let sql: string | undefined
  try {
    listRecentActivity(limit)
    sql = prepare.mock.calls.map(([text]) => text).find((text) => text.includes('UNION ALL'))
  } finally {
    prepare.mockRestore()
  }
  if (sql === undefined) throw new Error('listRecentActivity prepared no UNION ALL statement')
  return getDb().prepare(`EXPLAIN QUERY PLAN ${sql}`).all({ limit }) as PlanStep[]
}

// The steps a step sits inside, innermost first.
function ancestors(plan: PlanStep[], step: PlanStep): string[] {
  const parent = plan.find(({ id }) => id === step.parent)
  return parent ? [parent.detail, ...ancestors(plan, parent)] : []
}

// The step that reads `alias` in one source of the union, and what encloses it, from the step out
// to that source. The notes source reads a `c` of its own for a pin's Capture title, so the side
// is part of the match.
function readOf(
  plan: PlanStep[],
  side: 'LEFT' | 'RIGHT',
  alias: string
): { detail: string; enclosing: string[] } {
  const reads = new RegExp(`^(?:SCAN|SEARCH) ${alias}(?: |$)`)
  const found = plan
    .filter(({ detail }) => reads.test(detail))
    .map((step) => ({ detail: step.detail, enclosing: ancestors(plan, step) }))
    .filter(({ enclosing }) => enclosing.includes(side))
  if (found.length !== 1) {
    const steps = plan.map(({ detail }) => detail).join('\n')
    throw new Error(`${found.length} steps read ${alias} under ${side}, expected 1:\n${steps}`)
  }
  const [{ detail, enclosing }] = found
  return { detail, enclosing: enclosing.slice(0, enclosing.indexOf(side)) }
}

const SUBQUERY = /^(?:CO-ROUTINE|MATERIALIZE)\b/

// The sorts inside a source's bounded subquery. The outer ORDER BY sorts once under each side too,
// over at most `limit` rows, and those sorts stay.
function sortsInsideSources(plan: PlanStep[]): string[] {
  return plan
    .filter(({ detail }) => /^USE TEMP B-TREE/.test(detail))
    .filter((step) => ancestors(plan, step).some((detail) => SUBQUERY.test(detail)))
    .map(({ detail }) => detail)
}

describe('activityRepo.listRecentActivity', () => {
  beforeEach(async () => {
    await initDatabase(':memory:')
  })

  afterEach(() => {
    closeDatabase()
  })

  it('returns an empty list when nothing has happened', () => {
    expect(listRecentActivity()).toEqual([])
  })

  it('reports capture events with their case, url and provenance status', () => {
    const c = createCase({ name: 'Nightjar', type: 'fraud' })
    const captureId = seedCapture(c.id, 'Sign in', '2026-08-01T10:00:00.000Z')
    setCaptureVerification(captureId, {
      status: 'verified',
      computedHash: 'hash-Sign in',
      verifiedAt: '2026-08-01T10:05:00.000Z'
    })

    expect(listRecentActivity()).toEqual([
      {
        kind: 'capture',
        captureId,
        caseId: c.id,
        caseName: 'Nightjar',
        caseType: 'fraud',
        title: 'Sign in',
        url: 'https://example.com/Sign in',
        occurredAt: '2026-08-01T10:00:00.000Z',
        lastVerifiedStatus: 'verified',
        selectorMatchCount: 0
      }
    ])
  })

  it('counts the Selectors that matched each Capture, and 0 when none did', () => {
    const c = createCase({ name: 'Counted' })
    seedCapture(c.id, 'none', '2026-08-01T10:00:00.000Z')
    const one = seedCapture(c.id, 'one', '2026-08-01T11:00:00.000Z')
    const two = seedCapture(c.id, 'two', '2026-08-01T12:00:00.000Z')
    seedMatches(c.id, [one, two])
    // A Selector that is off now still matched, as the Capture list's Selector chips show it.
    updateSelector({ id: seedMatches(c.id, [two]), enabled: false })

    expect(selectorMatchCounts()).toEqual({ none: 0, one: 1, two: 2 })
  })

  it('counts a match that has no recorded time', () => {
    const c = createCase({ name: 'Imported' })
    const captureId = seedCapture(c.id, 'old', '2026-08-01T10:00:00.000Z')
    seedMatches(c.id, [captureId])
    getDb().prepare('UPDATE selector_matches SET matched_at = NULL, match_origin = NULL').run()

    expect(selectorMatchCounts()).toEqual({ old: 1 })
  })

  it('does not list, move or re-date a Capture that a rescan matches', () => {
    const c = createCase({ name: 'Rescanned' })
    const old = seedCapture(c.id, 'old', '2026-01-01T10:00:00.000Z')
    seedCapture(c.id, 'recent', '2026-08-01T10:00:00.000Z')
    seedNote(c.id, 'latest', '2026-08-02T10:00:00.000Z')
    const placed = (limit?: number): unknown[] =>
      listRecentActivity(limit).map((e) => [e.title, e.occurredAt])
    const before = placed()

    seedMatches(c.id, [old], 'rescan')

    expect(before).toEqual([
      ['latest', '2026-08-02T10:00:00.000Z'],
      ['recent', '2026-08-01T10:00:00.000Z'],
      ['old', '2026-01-01T10:00:00.000Z']
    ])
    expect(placed()).toEqual(before)
    expect(placed(2)).toEqual(before.slice(0, 2))
    expect(selectorMatchCounts()).toEqual({ recent: 0, old: 1 })
  })

  it('names a pin note by its pin and Capture', () => {
    const c = createCase({ name: 'Alpha' })
    const capture = insertCapture({
      caseId: c.id,
      url: 'https://example.com/notice',
      title: 'Schedule change notice',
      hash: 'abc',
      timestamp: '2026-08-01T09:00:00.000Z'
    })
    const pin = upsertPin({ captureId: capture.id, body: 'See this' })
    const note = listRecentActivity().find((e) => e.kind === 'note')
    expect(note).toMatchObject({ noteId: pin.id, title: 'Pin 1 · Schedule change notice' })
  })

  it('reports note events dated by their last edit', () => {
    const c = createCase({ name: 'Lazuli', type: 'crypto' })
    const note = createNote({ caseId: c.id, title: 'Kit fingerprint', body: 'first' })
    updateNote({ id: note.id, title: 'Kit fingerprint', body: 'second' })
    setNoteUpdatedAt(note.id, '2026-08-02T09:00:00.000Z')

    expect(listRecentActivity()).toEqual([
      {
        kind: 'note',
        noteId: note.id,
        caseId: c.id,
        caseName: 'Lazuli',
        caseType: 'crypto',
        title: 'Kit fingerprint',
        occurredAt: '2026-08-02T09:00:00.000Z'
      }
    ])
  })

  it('interleaves captures and notes across cases, newest first', () => {
    const one = createCase({ name: 'Case One', type: 'malware' })
    const two = createCase({ name: 'Case Two' })
    seedCapture(one.id, 'oldest', '2026-08-01T00:00:00.000Z')
    seedNote(two.id, 'middle', '2026-08-02T00:00:00.000Z')
    seedCapture(two.id, 'newest', '2026-08-03T00:00:00.000Z')

    const events = listRecentActivity()
    expect(events.map((e) => [e.kind, e.title, e.caseName])).toEqual([
      ['capture', 'newest', 'Case Two'],
      ['note', 'middle', 'Case Two'],
      ['capture', 'oldest', 'Case One']
    ])
  })

  it('breaks timestamp ties on id so repeated calls agree', () => {
    const c = createCase({ name: 'Tied' })
    const sameInstant = '2026-08-04T12:00:00.000Z'
    seedCapture(c.id, 'alpha', sameInstant, 'aaa')
    seedCapture(c.id, 'bravo', sameInstant, 'zzz')
    seedNote(c.id, 'charlie', sameInstant)

    const first = listRecentActivity().map((e) => e.title)
    const second = listRecentActivity().map((e) => e.title)
    expect(first).toEqual(second)
    // Descending id: 'zzz' > note uuid is not guaranteed, but the two captures
    // are, and every ordering must be identical across calls.
    expect(first.indexOf('bravo')).toBeLessThan(first.indexOf('alpha'))
  })

  it('returns notes of one instant in descending id, cut to the limit in that order', () => {
    const c = createCase({ name: 'Tied notes' })
    const ids = Array.from({ length: 8 }, (_, i) =>
      seedNote(c.id, `note-${i}`, '2026-08-04T12:00:00.000Z')
    )
    const descending = ids.sort().reverse()
    const listed = (limit: number): unknown[] =>
      listRecentActivity(limit).map((e) => e.kind === 'note' && e.noteId)

    expect(listed(10)).toEqual(descending)
    expect(listed(4)).toEqual(descending.slice(0, 4))
  })

  it('bounds the result at the requested limit', () => {
    const c = createCase({ name: 'Busy' })
    for (let i = 0; i < 6; i += 1) {
      seedCapture(c.id, `capture-${i}`, `2026-08-05T00:0${i}:00.000Z`)
      seedNote(c.id, `note-${i}`, `2026-08-05T00:0${i}:30.000Z`)
    }

    expect(listRecentActivity(3)).toHaveLength(3)
    expect(listRecentActivity(3).map((e) => e.title)).toEqual(['note-5', 'capture-5', 'note-4'])
    // The default limit is what the dashboard asks for.
    expect(listRecentActivity()).toHaveLength(10)
  })

  // A result cut to the limit looks the same whether or not each source was cut first, so this
  // reads the plan: SQLite keeps a source as a subquery of its own only while it has its LIMIT.
  it('bounds each source before the union', () => {
    const plan = recentActivityPlan(3)
    const boundedSubquery = expect.stringMatching(SUBQUERY)

    expect(readOf(plan, 'LEFT', 'c').enclosing).toContainEqual(boundedSubquery)
    expect(readOf(plan, 'RIGHT', 'n').enclosing).toContainEqual(boundedSubquery)
  })

  it('reads each source newest first through its index, without sorting it', () => {
    const plan = recentActivityPlan(3)

    expect({
      captures: readOf(plan, 'LEFT', 'c').detail,
      notes: readOf(plan, 'RIGHT', 'n').detail,
      sorts: sortsInsideSources(plan)
    }).toEqual({
      captures: 'SCAN c USING INDEX idx_captures_created_at',
      notes: 'SCAN n USING INDEX idx_notes_updated_at',
      sorts: []
    })
  })

  // Inside the bounded subquery, a plan that sorts the source would run the count for more
  // Captures than fit the limit.
  it('counts matches only for the Captures that fit the limit', () => {
    const matches = readOf(recentActivityPlan(3), 'LEFT', 'm')

    expect(matches.detail).toContain('idx_selector_matches_capture (capture_id=?)')
    expect(matches.enclosing.filter((detail) => SUBQUERY.test(detail))).toEqual([])
  })

  it('clamps a limit that arrives out of range rather than trusting it', () => {
    const c = createCase({ name: 'Clamped' })
    for (let i = 0; i < 3; i += 1) {
      seedCapture(c.id, `capture-${i}`, `2026-08-06T00:0${i}:00.000Z`)
    }

    expect(listRecentActivity(0)).toHaveLength(1)
    expect(listRecentActivity(-5)).toHaveLength(1)
    expect(listRecentActivity(Number.NaN)).toHaveLength(3)
    expect(listRecentActivity(MAX_RECENT_ACTIVITY_LIMIT + 1000)).toHaveLength(3)
  })

  it('leaves archived cases out of the feed', () => {
    const live = createCase({ name: 'Live' })
    const archived = createCase({ name: 'Archived' })
    seedCapture(live.id, 'kept', '2026-08-07T00:00:00.000Z')
    seedCapture(archived.id, 'hidden', '2026-08-08T00:00:00.000Z')
    seedNote(archived.id, 'hidden note', '2026-08-08T01:00:00.000Z')
    updateCase({ id: archived.id, archived: true })

    expect(listRecentActivity().map((e) => e.title)).toEqual(['kept'])
  })

  it('reports a blank title as null and leaves the fallback to the view', () => {
    const c = createCase({ name: 'Untitled things' })
    const capture = insertCapture({
      caseId: c.id,
      url: 'https://example.com/no-title',
      title: '',
      hash: 'h',
      timestamp: '2026-08-09T00:00:00.000Z'
    })
    setCaptureCreatedAt(capture.id, '2026-08-09T00:00:00.000Z')
    seedNote(c.id, '', '2026-08-09T01:00:00.000Z')

    const events = listRecentActivity()
    expect(events.map((e) => e.title)).toEqual([null, null])
  })

  it('carries the verifier-too-old status through, rather than dropping it (X25)', () => {
    const c = createCase({ name: 'Newer chain' })
    const captureId = seedCapture(c.id, 'newer', '2026-08-11T00:00:00.000Z')
    setCaptureVerification(captureId, {
      status: 'verifier-too-old',
      computedHash: 'hash-newer',
      verifiedAt: '2026-08-11T00:05:00.000Z'
    })

    const [event] = listRecentActivity()
    expect(event.kind === 'capture' && event.lastVerifiedStatus).toBe('verifier-too-old')
  })

  it('reports an unrecognised case type and verification status as absent', () => {
    const c = createCase({ name: 'Legacy' })
    getDb().prepare("UPDATE cases SET type = 'not-a-type' WHERE id = ?").run(c.id)
    const captureId = seedCapture(c.id, 'odd', '2026-08-10T00:00:00.000Z')
    getDb()
      .prepare("UPDATE captures SET last_verified_status = 'unknown' WHERE id = ?")
      .run(captureId)

    const [event] = listRecentActivity()
    expect(event.caseType).toBeUndefined()
    expect(event.kind === 'capture' && event.lastVerifiedStatus).toBeUndefined()
  })
})
