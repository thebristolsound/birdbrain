import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { initDatabase, closeDatabase, getDb } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { insertCapture } from '@main/services/db/captureRepo'
import {
  getSelector,
  getSelectorMatchCounts,
  getCapturesMatchingSelectors,
  getLatestSelectorRescan,
  listSelectors
} from '@main/services/db/selectorRepo'
import { initStorage } from '@main/services/storage'
import { createSelectorLifecycle } from '@main/services/selectorLifecycle'
import { RETRO_MAX_CAPTURES } from '@shared/constants'
import type { SelectorRematchedEvent } from '@shared/ipc'

function writeTxt(root: string, caseId: string, captureId: string, text: string): void {
  const dir = join(root, caseId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${captureId}.txt`), text, 'utf-8')
}

async function waitFor(
  events: SelectorRematchedEvent[],
  expected: number,
  timeoutMs = 2000
): Promise<void> {
  const start = Date.now()
  while (events.length < expected) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`Timed out waiting for ${expected} events; got ${events.length}`)
    }
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

describe('selectorLifecycle', () => {
  let tempDir: string
  let events: SelectorRematchedEvent[]
  let lifecycle: ReturnType<typeof createSelectorLifecycle>

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-selector-lifecycle-'))
    initStorage(tempDir)
    await initDatabase(':memory:')
    events = []
    lifecycle = createSelectorLifecycle({
      emitRematched: (e) => events.push(e)
    })
  })

  afterEach(() => {
    closeDatabase()
    rmSync(tempDir, { recursive: true, force: true })
  })

  describe('createSelector', () => {
    it('returns the persisted Selector synchronously', async () => {
      const c = createCase({ name: 'C' })
      const sel = lifecycle.createSelector({ caseId: c.id, pattern: 'alpha' })

      expect(sel.id).toBeDefined()
      expect(sel.pattern).toBe('alpha')
      expect(listSelectors(c.id)).toHaveLength(1)
      // Drain the scheduled async match so it doesn't leak into the next test
      await waitFor(events, 1)
    })

    it('persists the origin it was given', async () => {
      const c = createCase({ name: 'C' })
      const sel = lifecycle.createSelector({ caseId: c.id, pattern: 'alpha', origin: 'capture' })

      expect(sel.origin).toBe('capture')
      expect(listSelectors(c.id)[0].origin).toBe('capture')
      await waitFor(events, 1)
    })

    it('does not write Persisted Matches before async work runs', async () => {
      const c = createCase({ name: 'C' })
      const cap = insertCapture({
        caseId: c.id,
        url: 'https://a',
        title: 'A',
        hash: 'h1',
        timestamp: new Date().toISOString()
      })
      writeTxt(tempDir, c.id, cap.id, 'this contains alpha somewhere')

      const sel = lifecycle.createSelector({ caseId: c.id, pattern: 'alpha' })

      // Sync read: matches haven't happened yet
      expect(getSelectorMatchCounts(c.id)[sel.id] ?? 0).toBe(0)

      // Drain the scheduled async match so it doesn't leak into the next test
      await waitFor(events, 1)
    })

    it('matches against existing Capture txt files asynchronously', async () => {
      const c = createCase({ name: 'C' })
      const cap1 = insertCapture({
        caseId: c.id,
        url: 'https://a',
        title: 'A',
        hash: 'h1',
        timestamp: new Date().toISOString()
      })
      const cap2 = insertCapture({
        caseId: c.id,
        url: 'https://b',
        title: 'B',
        hash: 'h2',
        timestamp: new Date().toISOString()
      })
      writeTxt(tempDir, c.id, cap1.id, 'this contains ALPHA somewhere')
      writeTxt(tempDir, c.id, cap2.id, 'no match here')

      const sel = lifecycle.createSelector({ caseId: c.id, pattern: 'alpha' })
      await waitFor(events, 1)

      expect(events).toEqual([
        { passId: expect.any(String), selectorIds: [sel.id], caseId: c.id, status: 'done' }
      ])
      const matched = getCapturesMatchingSelectors(c.id, [sel.id])
      expect(matched).toEqual([cap1.id])
    })

    it('falls back to FTS content when txt file is missing', async () => {
      const c = createCase({ name: 'C' })
      const cap = insertCapture({
        caseId: c.id,
        url: 'https://a',
        title: 'A',
        hash: 'h1',
        timestamp: new Date().toISOString(),
        textContent: 'mhtml-only body referencing beta tokens'
      })
      // Note: no writeTxt — only FTS has the text

      const sel = lifecycle.createSelector({ caseId: c.id, pattern: 'beta' })
      await waitFor(events, 1)

      expect(getCapturesMatchingSelectors(c.id, [sel.id])).toEqual([cap.id])
    })

    it('matches case-insensitively for non-regex patterns', async () => {
      const c = createCase({ name: 'C' })
      const cap = insertCapture({
        caseId: c.id,
        url: 'https://a',
        title: 'A',
        hash: 'h1',
        timestamp: new Date().toISOString()
      })
      writeTxt(tempDir, c.id, cap.id, 'Mixed CASE Alpha Pattern')

      const sel = lifecycle.createSelector({ caseId: c.id, pattern: 'alpha' })
      await waitFor(events, 1)

      expect(getCapturesMatchingSelectors(c.id, [sel.id])).toEqual([cap.id])
    })

    it('matches regex patterns', async () => {
      const c = createCase({ name: 'C' })
      const cap = insertCapture({
        caseId: c.id,
        url: 'https://a',
        title: 'A',
        hash: 'h1',
        timestamp: new Date().toISOString()
      })
      writeTxt(tempDir, c.id, cap.id, 'order #12345 confirmed')

      const sel = lifecycle.createSelector({
        caseId: c.id,
        pattern: '#\\d{5}',
        isRegex: true
      })
      await waitFor(events, 1)

      expect(getCapturesMatchingSelectors(c.id, [sel.id])).toEqual([cap.id])
    })

    it('emits done even when the case has no captures', async () => {
      const c = createCase({ name: 'C' })
      const sel = lifecycle.createSelector({ caseId: c.id, pattern: 'alpha' })
      await waitFor(events, 1)

      expect(events).toEqual([
        { passId: expect.any(String), selectorIds: [sel.id], caseId: c.id, status: 'done' }
      ])
    })
  })

  describe('bulkCreateSelectors', () => {
    it('persists all rows synchronously and matches them against captures in one pass', async () => {
      const c = createCase({ name: 'C' })
      const cap1 = insertCapture({
        caseId: c.id,
        url: 'https://a',
        title: 'A',
        hash: 'h1',
        timestamp: new Date().toISOString()
      })
      const cap2 = insertCapture({
        caseId: c.id,
        url: 'https://b',
        title: 'B',
        hash: 'h2',
        timestamp: new Date().toISOString()
      })
      writeTxt(tempDir, c.id, cap1.id, 'alpha appears here')
      writeTxt(tempDir, c.id, cap2.id, 'beta appears here')

      const created = lifecycle.bulkCreateSelectors({
        caseId: c.id,
        selectors: [
          { pattern: 'alpha', isRegex: false },
          { pattern: 'beta', isRegex: false },
          { pattern: 'gamma', isRegex: false }
        ]
      })

      expect(created).toHaveLength(3)
      await waitFor(events, 1)

      const counts = getSelectorMatchCounts(c.id)
      expect(counts[created[0].id]).toBe(1)
      expect(counts[created[1].id]).toBe(1)
      expect(counts[created[2].id] ?? 0).toBe(0)

      // One coalesced done event covering all three selectors
      expect(events).toHaveLength(1)
      expect([...events[0].selectorIds].sort()).toEqual(created.map((s) => s.id).sort())
      expect(events[0].status).toBe('done')
    })

    it('carries each item its own origin', async () => {
      const c = createCase({ name: 'C' })

      const created = lifecycle.bulkCreateSelectors({
        caseId: c.id,
        selectors: [
          { pattern: 'alpha', isRegex: false, origin: 'manual' },
          { pattern: 'beta', isRegex: false, origin: 'note' },
          { pattern: 'gamma', isRegex: false }
        ]
      })

      expect(created.map((s) => s.origin)).toEqual(['manual', 'note', undefined])
      await waitFor(events, 1)
    })

    it('returns an empty array and emits no events when given no selectors', async () => {
      const c = createCase({ name: 'C' })
      insertCapture({
        caseId: c.id,
        url: 'https://a',
        title: 'A',
        hash: 'h1',
        timestamp: new Date().toISOString()
      })

      const created = lifecycle.bulkCreateSelectors({ caseId: c.id, selectors: [] })

      expect(created).toEqual([])
      // Drain a tick or two; nothing should arrive
      await new Promise<void>((r) => setImmediate(r))
      await new Promise<void>((r) => setImmediate(r))
      expect(events).toEqual([])
    })
  })

  describe('updateSelector', () => {
    it('returns undefined for an unknown selector id', () => {
      expect(lifecycle.updateSelector({ id: 'does-not-exist', pattern: 'x' })).toBeUndefined()
    })

    it('clears stale matches and re-runs matching when pattern changes', async () => {
      const c = createCase({ name: 'C' })
      const cap1 = insertCapture({
        caseId: c.id,
        url: 'https://a',
        title: 'A',
        hash: 'h1',
        timestamp: new Date().toISOString()
      })
      const cap2 = insertCapture({
        caseId: c.id,
        url: 'https://b',
        title: 'B',
        hash: 'h2',
        timestamp: new Date().toISOString()
      })
      writeTxt(tempDir, c.id, cap1.id, 'alpha here')
      writeTxt(tempDir, c.id, cap2.id, 'beta here')

      const sel = lifecycle.createSelector({ caseId: c.id, pattern: 'alpha' })
      await waitFor(events, 1)
      expect(getCapturesMatchingSelectors(c.id, [sel.id])).toEqual([cap1.id])

      const updated = lifecycle.updateSelector({ id: sel.id, pattern: 'beta' })
      expect(updated?.pattern).toBe('beta')
      await waitFor(events, 2)

      expect(events[1]).toEqual({
        passId: expect.any(String),
        selectorIds: [sel.id],
        caseId: c.id,
        status: 'done'
      })
      expect(events[1].passId).not.toBe(events[0].passId)
      expect(getCapturesMatchingSelectors(c.id, [sel.id])).toEqual([cap2.id])
    })

    it('clears stale matches and re-runs matching when isRegex changes', async () => {
      const c = createCase({ name: 'C' })
      const cap = insertCapture({
        caseId: c.id,
        url: 'https://a',
        title: 'A',
        hash: 'h1',
        timestamp: new Date().toISOString()
      })
      writeTxt(tempDir, c.id, cap.id, 'order #12345 confirmed')

      // Literal "#\d{5}" never matches as a substring
      const sel = lifecycle.createSelector({
        caseId: c.id,
        pattern: '#\\d{5}',
        isRegex: false
      })
      await waitFor(events, 1)
      expect(getCapturesMatchingSelectors(c.id, [sel.id])).toEqual([])

      lifecycle.updateSelector({ id: sel.id, isRegex: true })
      await waitFor(events, 2)

      expect(getCapturesMatchingSelectors(c.id, [sel.id])).toEqual([cap.id])
    })

    it('does not clear matches or emit when only label changes', async () => {
      const c = createCase({ name: 'C' })
      const cap = insertCapture({
        caseId: c.id,
        url: 'https://a',
        title: 'A',
        hash: 'h1',
        timestamp: new Date().toISOString()
      })
      writeTxt(tempDir, c.id, cap.id, 'alpha here')

      const sel = lifecycle.createSelector({ caseId: c.id, pattern: 'alpha' })
      await waitFor(events, 1)
      expect(getCapturesMatchingSelectors(c.id, [sel.id])).toEqual([cap.id])

      const updated = lifecycle.updateSelector({ id: sel.id, label: 'renamed' })
      expect(updated?.label).toBe('renamed')

      // Drain a couple of ticks; no rematch should fire
      await new Promise<void>((r) => setImmediate(r))
      await new Promise<void>((r) => setImmediate(r))
      expect(events).toHaveLength(1)

      // Existing matches are still there
      expect(getCapturesMatchingSelectors(c.id, [sel.id])).toEqual([cap.id])
    })

    it('re-matches all captures (not just the recent cap) when semantics change', async () => {
      const c = createCase({ name: 'C' })
      const total = RETRO_MAX_CAPTURES + 10
      const alphaInCap: string[] = []
      const betaBeyondCap: string[] = []

      // listCaptures is most-recent-first. Inserting in order with monotonically
      // increasing timestamps puts i=0..9 at the tail (beyond RETRO_MAX_CAPTURES).
      for (let i = 0; i < total; i++) {
        const cap = insertCapture({
          caseId: c.id,
          url: `https://a${i}`,
          title: `A${i}`,
          hash: `h${i}`,
          timestamp: new Date(2026, 0, 1, 0, 0, i).toISOString()
        })
        let text: string
        if (i < 5) {
          // Beyond the cap: contains only the new pattern — won't be matched
          // in the capped first pass; must be matched after unbounded re-scan.
          text = 'has beta here'
          betaBeyondCap.push(cap.id)
        } else if (i >= 10 && i < 15) {
          // Inside the cap: contains only the old pattern — will be matched
          // initially; must be cleared after update.
          text = 'has alpha here'
          alphaInCap.push(cap.id)
        } else {
          text = 'nothing'
        }
        writeTxt(tempDir, c.id, cap.id, text)
      }

      const sel = lifecycle.createSelector({ caseId: c.id, pattern: 'alpha' })
      await waitFor(events, 1)
      expect(getCapturesMatchingSelectors(c.id, [sel.id]).sort()).toEqual(alphaInCap.sort())

      lifecycle.updateSelector({ id: sel.id, pattern: 'beta' })
      await waitFor(events, 2)

      // After unbounded re-scan: stale alpha matches are gone, beta captures
      // beyond the cap are now matched.
      expect(getCapturesMatchingSelectors(c.id, [sel.id]).sort()).toEqual(betaBeyondCap.sort())
    })

    it('does not clear matches or emit when only enabled changes', async () => {
      const c = createCase({ name: 'C' })
      const cap = insertCapture({
        caseId: c.id,
        url: 'https://a',
        title: 'A',
        hash: 'h1',
        timestamp: new Date().toISOString()
      })
      writeTxt(tempDir, c.id, cap.id, 'alpha here')

      const sel = lifecycle.createSelector({ caseId: c.id, pattern: 'alpha' })
      await waitFor(events, 1)

      lifecycle.updateSelector({ id: sel.id, enabled: false })

      await new Promise<void>((r) => setImmediate(r))
      await new Promise<void>((r) => setImmediate(r))
      expect(events).toHaveLength(1)
      expect(getCapturesMatchingSelectors(c.id, [sel.id])).toEqual([cap.id])
    })
  })

  // Ruling on #1084 and #2164: only text known to have been read, and to be empty, is checked as
  // empty text. A known answer: `^$` over one Capture of each kind.
  describe('empty text and no text (#2164)', () => {
    const TEXT_HASH = 'c'.repeat(64)
    const kinds = {
      noText: { textRead: false },
      emptyText: { textRead: true, textContent: '' },
      legacy: {},
      // Its signed entry has a hash, so the page had text, and both copies of it are gone.
      lostText: { textRead: true, textHash: TEXT_HASH },
      legacyLostText: { textHash: TEXT_HASH },
      withText: { textRead: true, textHash: TEXT_HASH, textContent: 'alpha here' },
      legacyWithText: { textContent: 'alpha here' }
    }

    function seedKinds(caseId: string): Record<keyof typeof kinds, string> {
      const entries = Object.entries(kinds).map(([kind, text], i) => {
        const { id } = insertCapture({
          caseId,
          url: `https://${kind}`,
          title: kind,
          hash: `h${i}`,
          timestamp: `2026-01-0${i + 1}T00:00:00.000Z`,
          ...text
        })
        return [kind, id] as const
      })
      return Object.fromEntries(entries) as Record<keyof typeof kinds, string>
    }

    // Every match row, with the pass that wrote it.
    const matchRows = (): unknown[] =>
      getDb().prepare('SELECT selector_id, capture_id, match_origin FROM selector_matches').all()

    it('checks only the Capture whose text was read and is empty, on create', async () => {
      const c = createCase({ name: 'C' })
      const ids = seedKinds(c.id)
      const sel = lifecycle.createSelector({ caseId: c.id, pattern: '^$', isRegex: true })
      await waitFor(events, 1)
      expect(matchRows()).toEqual([
        { selector_id: sel.id, capture_id: ids.emptyText, match_origin: 'create' }
      ])
    })

    it('checks only that Capture on rescan, where no pass had matched it before', async () => {
      const c = createCase({ name: 'C' })
      const sel = lifecycle.createSelector({ caseId: c.id, pattern: '^$', isRegex: true })
      await waitFor(events, 1)
      const ids = seedKinds(c.id)
      expect(matchRows()).toEqual([])

      lifecycle.rescanSelector(sel.id)
      await waitFor(events, 2)
      expect(matchRows()).toEqual([
        { selector_id: sel.id, capture_id: ids.emptyText, match_origin: 'rescan' }
      ])
    })

    it('checks only that Capture on update', async () => {
      const c = createCase({ name: 'C' })
      const ids = seedKinds(c.id)
      const sel = lifecycle.createSelector({ caseId: c.id, pattern: '^nowhere$', isRegex: true })
      await waitFor(events, 1)
      expect(matchRows()).toEqual([])

      lifecycle.updateSelector({ id: sel.id, pattern: '^$' })
      await waitFor(events, 2)
      expect(matchRows()).toEqual([
        { selector_id: sel.id, capture_id: ids.emptyText, match_origin: 'update' }
      ])
    })

    // A Capture whose text is not empty is checked whatever its row says about the read.
    it('matches a pattern that needs no characters on every Capture with text', async () => {
      const c = createCase({ name: 'C' })
      const ids = seedKinds(c.id)
      const sel = lifecycle.createSelector({ caseId: c.id, pattern: '(alpha)?', isRegex: true })
      await waitFor(events, 1)
      expect(getCapturesMatchingSelectors(c.id, [sel.id]).sort()).toEqual(
        [ids.emptyText, ids.withText, ids.legacyWithText].sort()
      )
    })

    it('applies the same rule to the text an ingest hands over', async () => {
      const c = createCase({ name: 'C' })
      const sel = lifecycle.createSelector({ caseId: c.id, pattern: '^$', isRegex: true })
      await waitFor(events, 1)
      const ids = seedKinds(c.id)
      for (const id of Object.values(ids)) lifecycle.runActiveSelectorsForCapture(id, c.id, '')
      expect(matchRows()).toEqual([
        { selector_id: sel.id, capture_id: ids.emptyText, match_origin: 'capture-time' }
      ])
    })
  })

  describe('rescanSelector (#829)', () => {
    it('returns null for an unknown selector id and schedules nothing', async () => {
      expect(lifecycle.rescanSelector('does-not-exist')).toBeNull()

      await new Promise<void>((r) => setImmediate(r))
      await new Promise<void>((r) => setImmediate(r))
      expect(events).toEqual([])
    })

    // Known-answer test for the evidence-affecting method. Fixed inputs, a
    // stated expected set of selector_matches rows, checked before and after.
    //
    // The fixture inserts through captureRepo directly, bypassing
    // captureLifecycle.ingest, so the second capture reaches rescanSelector
    // unmatched. That is deliberately not the state ingest leaves for an enabled
    // selector with text — ingest matches those as they arrive. It stands in for
    // the captures ingest does not reach. Only the create-time window gap has a
    // dedicated test below; the others are captureLifecycle's behaviour and are
    // pinned there, not here.
    it('matches a capture the create-time pass did not cover', async () => {
      const c = createCase({ name: 'C' })
      const before = insertCapture({
        caseId: c.id,
        url: 'https://before',
        title: 'Before',
        hash: 'h1',
        timestamp: '2026-01-01T00:00:00.000Z'
      })
      writeTxt(tempDir, c.id, before.id, 'alpha appears here')

      const sel = lifecycle.createSelector({ caseId: c.id, pattern: 'alpha' })
      await waitFor(events, 1)
      expect(getCapturesMatchingSelectors(c.id, [sel.id])).toEqual([before.id])

      // A capture the create-time pass never saw.
      const after = insertCapture({
        caseId: c.id,
        url: 'https://after',
        title: 'After',
        hash: 'h2',
        timestamp: '2026-01-02T00:00:00.000Z'
      })
      writeTxt(tempDir, c.id, after.id, 'alpha again, later')
      expect(getCapturesMatchingSelectors(c.id, [sel.id])).toEqual([before.id])

      const passId = lifecycle.rescanSelector(sel.id)
      expect(passId).toEqual(expect.any(String))
      await waitFor(events, 2)

      expect(events[1]).toEqual({ passId, selectorIds: [sel.id], caseId: c.id, status: 'done' })
      expect(getCapturesMatchingSelectors(c.id, [sel.id]).sort()).toEqual(
        [before.id, after.id].sort()
      )
      expect(getSelectorMatchCounts(c.id)[sel.id]).toBe(2)
    })

    // Ruling W2. The clear-first shape updateSelector uses would drop this row,
    // because the capture's text no longer loads; those rows ride in archives.
    it('leaves a match standing when its capture text can no longer be read', async () => {
      const c = createCase({ name: 'C' })
      const cap = insertCapture({
        caseId: c.id,
        url: 'https://a',
        title: 'A',
        hash: 'h1',
        timestamp: '2026-01-01T00:00:00.000Z'
      })
      writeTxt(tempDir, c.id, cap.id, 'alpha here')

      const sel = lifecycle.createSelector({ caseId: c.id, pattern: 'alpha' })
      await waitFor(events, 1)
      expect(getCapturesMatchingSelectors(c.id, [sel.id])).toEqual([cap.id])

      rmSync(join(tempDir, c.id, `${cap.id}.txt`))

      lifecycle.rescanSelector(sel.id)
      await waitFor(events, 2)

      expect(getCapturesMatchingSelectors(c.id, [sel.id])).toEqual([cap.id])
    })

    // Ruling W10: the create-time cap does not apply, so captures past it match.
    it('scans every capture in the case, not just the recent window', async () => {
      const c = createCase({ name: 'C' })
      const total = RETRO_MAX_CAPTURES + 10
      const beyondCap: string[] = []

      // listCaptures is most-recent-first, so i=0..9 sit beyond the cap.
      for (let i = 0; i < total; i++) {
        const cap = insertCapture({
          caseId: c.id,
          url: `https://a${i}`,
          title: `A${i}`,
          hash: `h${i}`,
          timestamp: new Date(2026, 0, 1, 0, 0, i).toISOString()
        })
        if (i < 5) beyondCap.push(cap.id)
        writeTxt(tempDir, c.id, cap.id, i < 5 ? 'has alpha here' : 'nothing')
      }

      const sel = lifecycle.createSelector({ caseId: c.id, pattern: 'alpha' })
      await waitFor(events, 1)
      expect(getCapturesMatchingSelectors(c.id, [sel.id])).toEqual([])

      lifecycle.rescanSelector(sel.id)
      await waitFor(events, 2)

      expect(getCapturesMatchingSelectors(c.id, [sel.id]).sort()).toEqual(beyondCap.sort())
    })

    // Ruling W11: matchSelectorAgainstCaptures does not consult `enabled`, and
    // create-time backfill already behaves this way.
    it('runs on a selector that is turned off', async () => {
      const c = createCase({ name: 'C' })
      const cap = insertCapture({
        caseId: c.id,
        url: 'https://a',
        title: 'A',
        hash: 'h1',
        timestamp: '2026-01-01T00:00:00.000Z'
      })

      const sel = lifecycle.createSelector({ caseId: c.id, pattern: 'alpha' })
      await waitFor(events, 1)
      lifecycle.updateSelector({ id: sel.id, enabled: false })
      // Pin the precondition. Without it this passes vacuously if updateSelector
      // ever stops persisting `enabled` — the whole point is that the pass runs
      // on a selector that really is off.
      expect(getSelector(sel.id)?.enabled).toBe(false)
      expect(getCapturesMatchingSelectors(c.id, [sel.id])).toEqual([])

      // Text arrives only now, so nothing could have matched before.
      writeTxt(tempDir, c.id, cap.id, 'alpha here')

      expect(lifecycle.rescanSelector(sel.id)).toEqual(expect.any(String))
      await waitFor(events, 2)

      expect(getCapturesMatchingSelectors(c.id, [sel.id])).toEqual([cap.id])
    })

    it('is idempotent — a second pass over the same text adds no rows', async () => {
      const c = createCase({ name: 'C' })
      const cap = insertCapture({
        caseId: c.id,
        url: 'https://a',
        title: 'A',
        hash: 'h1',
        timestamp: '2026-01-01T00:00:00.000Z'
      })
      writeTxt(tempDir, c.id, cap.id, 'alpha here')

      const sel = lifecycle.createSelector({ caseId: c.id, pattern: 'alpha' })
      await waitFor(events, 1)

      lifecycle.rescanSelector(sel.id)
      await waitFor(events, 2)
      lifecycle.rescanSelector(sel.id)
      await waitFor(events, 3)

      expect(getSelectorMatchCounts(c.id)[sel.id]).toBe(1)
    })

    // #1099: the create-time pass is capped, so it finishes first. Only the pass
    // id tells its event from the one for the rescan the operator started.
    it('reports its own pass id when a create-time pass finishes first', async () => {
      const c = createCase({ name: 'C' })
      for (let i = 0; i < RETRO_MAX_CAPTURES + 10; i++) {
        insertCapture({
          caseId: c.id,
          url: `https://a${i}`,
          title: `A${i}`,
          hash: `h${i}`,
          timestamp: new Date(2026, 0, 1, 0, 0, i).toISOString(),
          textContent: 'alpha here'
        })
      }

      const sel = lifecycle.createSelector({ caseId: c.id, pattern: 'alpha' })
      const passId = lifecycle.rescanSelector(sel.id)
      expect(passId).toEqual(expect.any(String))

      await waitFor(events, 1)
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({ selectorIds: [sel.id], status: 'done' })
      expect(events[0].passId).toEqual(expect.any(String))
      expect(events[0].passId).not.toBe(passId)

      await waitFor(events, 2)
      expect(events[1]).toEqual({ passId, selectorIds: [sel.id], caseId: c.id, status: 'done' })
    })

    it('reports its pass id when the case has no captures', async () => {
      const c = createCase({ name: 'C' })
      const sel = lifecycle.createSelector({ caseId: c.id, pattern: 'alpha' })
      const passId = lifecycle.rescanSelector(sel.id)
      await waitFor(events, 2)

      expect(passId).toEqual(expect.any(String))
      expect(events[1].passId).toBe(passId)
      expect(events[0].passId).not.toBe(passId)
    })

    it('reports its pass id when the pass fails', async () => {
      const c = createCase({ name: 'C' })
      insertCapture({
        caseId: c.id,
        url: 'https://a',
        title: 'A',
        hash: 'h1',
        timestamp: '2026-01-01T00:00:00.000Z',
        textContent: 'alpha here'
      })
      const sel = lifecycle.createSelector({ caseId: c.id, pattern: 'alpha' })
      await waitFor(events, 1)
      getDb().exec('DROP TABLE selector_matches')

      const passId = lifecycle.rescanSelector(sel.id)
      await waitFor(events, 2)

      expect(passId).toEqual(expect.any(String))
      expect(events[1]).toEqual({ passId, selectorIds: [sel.id], caseId: c.id, status: 'error' })
    })
  })

  // #1136: a rescan the Operator starts leaves a row, whether or not it finds anything.
  describe('the record of a rescan', () => {
    const FOUND_BEFORE = '2026-01-05T00:00:00.000Z'

    const rescanRows = (): Array<Record<string, unknown>> =>
      getDb().prepare('SELECT * FROM selector_rescans ORDER BY rowid').all() as Array<
        Record<string, unknown>
      >

    const UNFINISHED = {
      ended_at: null,
      captures_checked: null,
      captures_skipped: null,
      new_matches: null
    }

    function capture(caseId: string, slug: string, textContent?: string): string {
      return insertCapture({
        caseId,
        url: `https://${slug}`,
        title: slug,
        hash: 'a'.repeat(64),
        timestamp: '2026-01-01T00:00:00.000Z',
        textContent
      }).id
    }

    // A Selector whose create-time pass has ended.
    async function selectorIn(caseId: string, pattern = 'alpha'): Promise<string> {
      const sel = lifecycle.createSelector({ caseId, pattern })
      await waitFor(events, 1)
      return sel.id
    }

    it('writes the row before the first chunk runs, with no end time and no counts', async () => {
      const c = createCase({ name: 'C' })
      const id = await selectorIn(c.id)
      const capId = capture(c.id, 'a', 'alpha here')

      const before = new Date().toISOString()
      const passId = lifecycle.rescanSelector(id)

      expect(rescanRows()).toEqual([
        {
          id: passId,
          selector_id: id,
          pattern: 'alpha',
          is_regex: 0,
          started_at: expect.any(String),
          ...UNFINISHED
        }
      ])
      expect((rescanRows()[0].started_at as string) >= before).toBe(true)
      expect(getCapturesMatchingSelectors(c.id, [id])).toEqual([])
      expect(getLatestSelectorRescan(id)).toEqual({
        startedAt: rescanRows()[0].started_at,
        finished: null
      })

      await waitFor(events, 2)
      expect(getCapturesMatchingSelectors(c.id, [id])).toEqual([capId])
    })

    it('has completed the row by the time it reports done', async () => {
      const c = createCase({ name: 'C' })
      let atDone: unknown
      const own = createSelectorLifecycle({
        emitRematched: ({ passId }) => {
          atDone = getDb().prepare('SELECT * FROM selector_rescans WHERE id = ?').get(passId)
          events.push({ passId, selectorIds: [], caseId: c.id, status: 'done' })
        }
      })
      const id = await selectorIn(c.id)
      capture(c.id, 'a', 'alpha here')

      own.rescanSelector(id)
      await waitFor(events, 2)

      expect(atDone).toMatchObject({
        ended_at: expect.any(String),
        captures_checked: 1,
        captures_skipped: 0,
        new_matches: 1
      })
    })

    it('records a rescan that found nothing', async () => {
      const c = createCase({ name: 'C' })
      const id = await selectorIn(c.id)
      capture(c.id, 'a', 'nothing to see')

      lifecycle.rescanSelector(id)
      await waitFor(events, 2)

      expect(getLatestSelectorRescan(id)).toEqual({
        startedAt: expect.any(String),
        finished: {
          endedAt: expect.any(String),
          capturesChecked: 1,
          capturesSkipped: 0,
          newMatches: 0
        }
      })
    })

    it('counts only the matches it inserted, and leaves an earlier one as it was', async () => {
      const c = createCase({ name: 'C' })
      const old = capture(c.id, 'old', 'alpha here')
      const id = await selectorIn(c.id)
      getDb().prepare('UPDATE selector_matches SET matched_at = ?').run(FOUND_BEFORE)
      capture(c.id, 'new', 'alpha too')
      capture(c.id, 'other', 'beta')
      capture(c.id, 'no-text')

      lifecycle.rescanSelector(id)
      await waitFor(events, 2)

      expect(rescanRows()).toMatchObject([
        { captures_checked: 3, captures_skipped: 1, new_matches: 1 }
      ])
      expect(
        getDb()
          .prepare('SELECT matched_at, match_origin FROM selector_matches WHERE capture_id = ?')
          .get(old)
      ).toEqual({ matched_at: FOUND_BEFORE, match_origin: 'create' })
    })

    it('adds up the counts of every chunk', async () => {
      const c = createCase({ name: 'C' })
      const id = await selectorIn(c.id)
      for (let i = 0; i < 120; i++) {
        capture(c.id, `c${i}`, i % 4 === 0 ? undefined : i % 4 === 1 ? 'alpha' : 'beta')
      }

      lifecycle.rescanSelector(id)
      await waitFor(events, 2)

      expect(rescanRows()).toMatchObject([
        { captures_checked: 90, captures_skipped: 30, new_matches: 30 }
      ])
    })

    it('completes with three zeros in a Case with no Captures', async () => {
      const c = createCase({ name: 'C' })
      const id = await selectorIn(c.id)

      lifecycle.rescanSelector(id)
      expect(rescanRows()).toMatchObject([UNFINISHED])
      await waitFor(events, 2)

      expect(events[1].status).toBe('done')
      expect(rescanRows()).toMatchObject([
        {
          ended_at: expect.any(String),
          captures_checked: 0,
          captures_skipped: 0,
          new_matches: 0
        }
      ])
    })

    it('leaves the row without an end time when the pattern is edited during the pass', async () => {
      const c = createCase({ name: 'C' })
      const id = await selectorIn(c.id)
      for (let i = 0; i < 120; i++) capture(c.id, `c${i}`, 'alpha and beta')

      lifecycle.rescanSelector(id)
      await new Promise<void>((resolve) => setImmediate(resolve))
      lifecycle.updateSelector({ id, pattern: 'beta' })
      await waitFor(events, 3)

      expect(events.slice(1).map(({ status }) => status)).toEqual(['error', 'done'])
      expect(rescanRows()).toMatchObject([{ pattern: 'alpha', ...UNFINISHED }])
    })

    it('leaves the row without an end time when the pass throws', async () => {
      const c = createCase({ name: 'C' })
      const id = await selectorIn(c.id)
      capture(c.id, 'a', 'alpha here')
      getDb().exec('DROP TABLE selector_matches')

      lifecycle.rescanSelector(id)
      await waitFor(events, 2)

      expect(events[1].status).toBe('error')
      expect(rescanRows()).toMatchObject([UNFINISHED])
    })

    it.each([
      ['with Captures', true],
      ['with none', false]
    ])('reports an error when the end cannot be written, in a Case %s', async (_, seeded) => {
      const c = createCase({ name: 'C' })
      const id = await selectorIn(c.id)
      if (seeded) capture(c.id, 'a', 'alpha here')
      getDb().exec(
        `CREATE TRIGGER refuse_end BEFORE UPDATE ON selector_rescans
         BEGIN SELECT RAISE(ABORT, 'refused'); END`
      )

      const passId = lifecycle.rescanSelector(id)
      await waitFor(events, 2)

      expect(events[1]).toEqual({ passId, selectorIds: [id], caseId: c.id, status: 'error' })
      expect(rescanRows()).toMatchObject([UNFINISHED])
    })

    it('fails, and runs no pass, when the row cannot be written', async () => {
      const c = createCase({ name: 'C' })
      const id = await selectorIn(c.id)
      capture(c.id, 'a', 'alpha here')
      getDb().exec(
        `CREATE TRIGGER refuse_start BEFORE INSERT ON selector_rescans
         BEGIN SELECT RAISE(ABORT, 'refused'); END`
      )

      expect(() => lifecycle.rescanSelector(id)).toThrow('refused')

      for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve))
      expect(events).toHaveLength(1)
      expect(getCapturesMatchingSelectors(c.id, [id])).toEqual([])
    })

    it('writes no row for the passes of create, bulk create and update', async () => {
      const c = createCase({ name: 'C' })
      capture(c.id, 'a', 'alpha here')
      const id = await selectorIn(c.id)
      lifecycle.bulkCreateSelectors({
        caseId: c.id,
        selectors: [{ pattern: 'beta', isRegex: false }]
      })
      await waitFor(events, 2)
      lifecycle.updateSelector({ id, pattern: 'here' })
      await waitFor(events, 3)

      expect(events.map(({ status }) => status)).toEqual(['done', 'done', 'done'])
      expect(rescanRows()).toEqual([])
      expect(getLatestSelectorRescan(id)).toBeNull()
    })

    it('reads the latest rescan of the Selector asked for, and keeps the earlier rows', async () => {
      const c = createCase({ name: 'C' })
      const id = await selectorIn(c.id)
      lifecycle.rescanSelector(id)
      await waitFor(events, 2)
      capture(c.id, 'a', 'alpha here')
      lifecycle.rescanSelector(id)
      await waitFor(events, 3)
      const other = lifecycle.createSelector({ caseId: c.id, pattern: 'beta' })
      await waitFor(events, 4)
      // A clock set back between the two does not make the first the latest.
      getDb().prepare("UPDATE selector_rescans SET started_at = '2030-01-01' WHERE rowid = 1").run()

      expect(rescanRows()).toHaveLength(2)
      expect(getLatestSelectorRescan(id)?.finished).toMatchObject({
        capturesChecked: 1,
        newMatches: 1
      })
      expect(getLatestSelectorRescan(other.id)).toBeNull()
    })

    // The panel shows the present pattern, and an older one's rescan says nothing about it.
    it('reads no rescan that ran with another pattern or mode', async () => {
      const c = createCase({ name: 'C' })
      const id = await selectorIn(c.id)
      lifecycle.rescanSelector(id)
      await waitFor(events, 2)

      lifecycle.updateSelector({ id, label: 'Renamed' })
      expect(getLatestSelectorRescan(id)).not.toBeNull()
      lifecycle.updateSelector({ id, isRegex: true })
      await waitFor(events, 3)
      expect(getLatestSelectorRescan(id)).toBeNull()
      lifecycle.updateSelector({ id, isRegex: false, pattern: 'beta' })
      await waitFor(events, 4)
      expect(getLatestSelectorRescan(id)).toBeNull()
      expect(rescanRows()).toHaveLength(1)
    })
  })

  // #1069: each row records when it was found and which pass found it.
  describe('match provenance', () => {
    type ProvenanceRow = { capture_id: string; matched_at: string | null; match_origin: string }

    function provenance(selectorId: string): ProvenanceRow[] {
      return getDb()
        .prepare(
          `SELECT capture_id, matched_at, match_origin FROM selector_matches
           WHERE selector_id = ? ORDER BY capture_id`
        )
        .all(selectorId) as ProvenanceRow[]
    }

    function captureWithText(caseId: string, name: string, text: string): string {
      const { id } = insertCapture({
        caseId,
        url: `https://${name}`,
        title: name,
        hash: `h-${name}`,
        timestamp: '2026-01-01T00:00:00.000Z'
      })
      writeTxt(tempDir, caseId, id, text)
      return id
    }

    function expectStampedBetween(row: ProvenanceRow, from: string, to: string): void {
      expect(row.matched_at).toBe(new Date(row.matched_at!).toISOString())
      expect(row.matched_at! >= from && row.matched_at! <= to).toBe(true)
    }

    it('records create on the create-time pass, with the time it ran', async () => {
      const c = createCase({ name: 'C' })
      const cap = captureWithText(c.id, 'a', 'alpha here')
      const from = new Date().toISOString()

      const sel = lifecycle.createSelector({ caseId: c.id, pattern: 'alpha' })
      await waitFor(events, 1)

      const rows = provenance(sel.id)
      expect(rows).toMatchObject([{ capture_id: cap, match_origin: 'create' }])
      expectStampedBetween(rows[0], from, new Date().toISOString())
    })

    it('records create on the bulk-create pass', async () => {
      const c = createCase({ name: 'C' })
      const cap = captureWithText(c.id, 'a', 'alpha and beta')

      const [alpha, beta] = lifecycle.bulkCreateSelectors({
        caseId: c.id,
        selectors: [
          { pattern: 'alpha', isRegex: false },
          { pattern: 'beta', isRegex: false }
        ]
      })
      await waitFor(events, 1)

      for (const { id } of [alpha, beta]) {
        expect(provenance(id)).toMatchObject([{ capture_id: cap, match_origin: 'create' }])
      }
    })

    it('records update on the rematch an edited pattern runs', async () => {
      const c = createCase({ name: 'C' })
      const cap = captureWithText(c.id, 'a', 'alpha and beta')
      const sel = lifecycle.createSelector({ caseId: c.id, pattern: 'alpha' })
      await waitFor(events, 1)
      expect(provenance(sel.id)).toMatchObject([{ match_origin: 'create' }])

      lifecycle.updateSelector({ id: sel.id, pattern: 'beta' })
      await waitFor(events, 2)

      expect(provenance(sel.id)).toMatchObject([{ capture_id: cap, match_origin: 'update' }])
    })

    it('records rescan on a new row and leaves an earlier row as it was found', async () => {
      const c = createCase({ name: 'C' })
      const first = captureWithText(c.id, 'first', 'alpha here')
      const sel = lifecycle.createSelector({ caseId: c.id, pattern: 'alpha' })
      await waitFor(events, 1)
      const [created] = provenance(sel.id)
      // Back-dated so a restamp of the row would show, however fast the rescan runs.
      getDb()
        .prepare('UPDATE selector_matches SET matched_at = ? WHERE selector_id = ?')
        .run('2026-01-02T00:00:00.000Z', sel.id)
      const later = captureWithText(c.id, 'later', 'alpha again')
      const from = new Date().toISOString()

      lifecycle.rescanSelector(sel.id)
      await waitFor(events, 2)

      const rows = new Map(provenance(sel.id).map((row) => [row.capture_id, row]))
      expect(created.match_origin).toBe('create')
      expect(rows.get(first)).toEqual({
        capture_id: first,
        matched_at: '2026-01-02T00:00:00.000Z',
        match_origin: 'create'
      })
      expect(rows.get(later)).toMatchObject({ match_origin: 'rescan' })
      expectStampedBetween(rows.get(later)!, from, new Date().toISOString())
    })

    it('records capture-time on the match ingest runs', async () => {
      const c = createCase({ name: 'C' })
      const sel = lifecycle.createSelector({ caseId: c.id, pattern: 'alpha' })
      await waitFor(events, 1)
      const cap = insertCapture({
        caseId: c.id,
        url: 'https://a',
        title: 'A',
        hash: 'h1',
        timestamp: '2026-01-01T00:00:00.000Z'
      })
      const from = new Date().toISOString()

      lifecycle.runActiveSelectorsForCapture(cap.id, c.id, 'alpha arrives')

      const rows = provenance(sel.id)
      expect(rows).toMatchObject([{ capture_id: cap.id, match_origin: 'capture-time' }])
      expectStampedBetween(rows[0], from, new Date().toISOString())
    })

    // The launched browser's live Selector check (#2423) writes no Persisted Match, so a stored
    // Capture's rows are the ones ingest writes: one per enabled Selector its text matches.
    it('gives a new Capture no row until ingest matches its text', async () => {
      const c = createCase({ name: 'C' })
      const brand = lifecycle.createSelector({ caseId: c.id, pattern: 'acme widgets' })
      const order = lifecycle.createSelector({
        caseId: c.id,
        pattern: 'ACME-\\d{4}',
        isRegex: true
      })
      lifecycle.createSelector({ caseId: c.id, pattern: 'harbor' })
      await waitFor(events, 3)
      const cap = insertCapture({
        caseId: c.id,
        url: 'https://acme.test/order',
        title: 'Order',
        hash: 'h-order',
        timestamp: '2026-01-01T00:00:00.000Z'
      })
      const rowsOf = (captureId: string) =>
        getDb()
          .prepare(
            `SELECT selector_id, match_origin FROM selector_matches
             WHERE capture_id = ? ORDER BY selector_id`
          )
          .all(captureId)
      expect(rowsOf(cap.id)).toEqual([])

      lifecycle.runActiveSelectorsForCapture(cap.id, c.id, 'Acme Widgets order ACME-4471 shipped')

      expect(rowsOf(cap.id)).toEqual(
        [brand.id, order.id]
          .sort()
          .map((selector_id) => ({ selector_id, match_origin: 'capture-time' }))
      )
    })

    // 120 captures is three chunks of 50, so a pass that has run one chunk still
    // has two queued when the edit lands between them.
    describe('a pattern edit while a pass is in flight', () => {
      const CAPTURES = 120
      const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

      function seed(caseId: string, text: string): void {
        for (let i = 0; i < CAPTURES; i++) captureWithText(caseId, `c${i}`, text)
      }

      // No pass here is longer than three chunks, so ten turns after the first
      // report outlast every pass still queued, whichever reports first.
      async function settle(expectedEvents: number): Promise<void> {
        await waitFor(events, expectedEvents)
        for (let i = 0; i < 10; i++) await tick()
      }

      function origins(selectorId: string): string[] {
        return provenance(selectorId).map((row) => row.match_origin)
      }

      it('stops the create-time pass, so every match is recorded as update', async () => {
        const c = createCase({ name: 'C' })
        seed(c.id, 'alpha and beta')
        const sel = lifecycle.createSelector({ caseId: c.id, pattern: 'alpha' })
        await tick()
        const written = provenance(sel.id).length
        expect(written).toBeGreaterThan(0)
        expect(written).toBeLessThan(CAPTURES)

        lifecycle.updateSelector({ id: sel.id, pattern: 'beta' })
        await settle(2)

        expect(origins(sel.id)).toEqual(Array(CAPTURES).fill('update'))
        expect(events).toEqual([
          { passId: expect.any(String), selectorIds: [sel.id], caseId: c.id, status: 'error' },
          { passId: expect.any(String), selectorIds: [sel.id], caseId: c.id, status: 'done' }
        ])
        expect(events[0].passId).not.toBe(events[1].passId)
      })

      it('stops a rescan, so every match is recorded as update', async () => {
        const c = createCase({ name: 'C' })
        seed(c.id, 'alpha and beta')
        const sel = lifecycle.createSelector({ caseId: c.id, pattern: 'gamma' })
        await waitFor(events, 1)
        expect(provenance(sel.id)).toEqual([])

        const passId = lifecycle.rescanSelector(sel.id)
        await tick()
        lifecycle.updateSelector({ id: sel.id, pattern: 'beta' })
        await settle(3)

        expect(origins(sel.id)).toEqual(Array(CAPTURES).fill('update'))
        // The stopped rescan reports itself (#1099), or its caller would wait forever.
        expect(passId).toEqual(expect.any(String))
        expect(events.slice(1)).toEqual([
          { passId, selectorIds: [sel.id], caseId: c.id, status: 'error' },
          { passId: expect.any(String), selectorIds: [sel.id], caseId: c.id, status: 'done' }
        ])
        expect(events[2].passId).not.toBe(passId)
      })

      it('leaves the other selectors of a bulk-create pass running', async () => {
        const c = createCase({ name: 'C' })
        seed(c.id, 'alpha and beta and gamma')
        const [edited, untouched] = lifecycle.bulkCreateSelectors({
          caseId: c.id,
          selectors: [
            { pattern: 'alpha', isRegex: false },
            { pattern: 'beta', isRegex: false }
          ]
        })
        await tick()

        lifecycle.updateSelector({ id: edited.id, pattern: 'gamma' })
        await settle(1)

        expect(origins(edited.id)).toEqual(Array(CAPTURES).fill('update'))
        expect(origins(untouched.id)).toEqual(Array(CAPTURES).fill('create'))
        expect(events).toEqual([
          {
            passId: expect.any(String),
            selectorIds: [edited.id, untouched.id],
            caseId: c.id,
            status: 'done'
          },
          { passId: expect.any(String), selectorIds: [edited.id], caseId: c.id, status: 'done' }
        ])
      })
    })
  })

  describe('chunked retroactive matching', () => {
    it('processes more than one chunk worth of captures', async () => {
      const c = createCase({ name: 'C' })
      const captureIds: string[] = []
      // 75 captures > CHUNK_SIZE (50) — exercises the chunk-recursion path
      for (let i = 0; i < 75; i++) {
        const cap = insertCapture({
          caseId: c.id,
          url: `https://a${i}`,
          title: `A${i}`,
          hash: `h${i}`,
          timestamp: new Date().toISOString()
        })
        writeTxt(tempDir, c.id, cap.id, i % 3 === 0 ? 'has alpha here' : 'nothing')
        captureIds.push(cap.id)
      }

      const sel = lifecycle.createSelector({ caseId: c.id, pattern: 'alpha' })
      await waitFor(events, 1)

      const counts = getSelectorMatchCounts(c.id)
      expect(counts[sel.id]).toBe(Math.ceil(75 / 3))
    })
  })
})
