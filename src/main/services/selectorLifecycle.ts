import { randomUUID } from 'crypto'
import * as captureRepo from '@main/services/db/captureRepo'
import * as selectorRepo from '@main/services/db/selectorRepo'
import { defaultCaptureStore } from '@main/services/captureStore'
import type { Capture, MatchOrigin, Selector } from '@shared/types'
import type {
  CreateSelectorParams,
  BulkCreateSelectorsParams,
  UpdateSelectorParams,
  SelectorRematchedEvent,
  SelectorRematchedStatus
} from '@shared/ipc'
import { logger } from '@main/services/logger'
// Lives in @shared because the note editor states the bound in operator-facing
// copy (#391); tests read it from there too rather than hardcoding 500.
import { RETRO_MAX_CAPTURES } from '@shared/constants'

const RETRO_CHUNK_SIZE = 50

export interface SelectorLifecycleDeps {
  emitRematched: (event: SelectorRematchedEvent) => void
}

export interface SelectorLifecycle {
  createSelector: (params: CreateSelectorParams) => Selector
  bulkCreateSelectors: (params: BulkCreateSelectorsParams) => Selector[]
  updateSelector: (params: UpdateSelectorParams) => Selector | undefined
  rescanSelector: (id: string) => string | null
  runActiveSelectorsForCapture: (captureId: string, caseId: string, textContent: string) => void
}

export function createSelectorLifecycle(deps: SelectorLifecycleDeps): SelectorLifecycle {
  // '' when neither copy holds any text, whatever the reason: `isMatchable` tells them apart.
  function loadCaptureText(caseId: string, captureId: string): string {
    const buffer = defaultCaptureStore.readArtifact(caseId, captureId, 'txt')
    if (buffer) return buffer.toString('utf-8')
    return captureRepo.getCaptureTextContent(captureId) ?? ''
  }

  // Whether `text` is a Capture's text to check, for every pass alike. Empty text is checked only
  // when the row says the page's text was read and no `text_hash` says it held something (#1084,
  // #2164). The others are skipped: a page with no text, a row from before `text_read`, and a
  // Capture whose .txt file is lost.
  function isMatchable(text: string, capture: Capture): boolean {
    return text !== '' || (capture.textRead === true && capture.textHash === undefined)
  }

  // Counts the edits that changed what each Selector matches. A pass scheduled
  // before such an edit stops writing for that Selector: its queued chunks would
  // test the edited pattern and record their own origin, and INSERT OR IGNORE
  // would keep that origin over the `update` the edit's own pass writes (#1069).
  const semanticsEdits = new Map<string, number>()
  const semanticsEditsOf = (selectorId: string): number => semanticsEdits.get(selectorId) ?? 0

  // Returns the id of the pass it started, or null when there was nothing to
  // match. Passes over one Selector can overlap, so the id is what tells their
  // events apart (#1099).
  function scheduleRetroactiveMatch(
    selectors: Selector[],
    caseId: string,
    origin: MatchOrigin,
    options?: { unbounded?: boolean }
  ): string | null {
    if (selectors.length === 0) return null
    const passId = randomUUID()
    const scheduledAt = new Map(selectors.map((s) => [s.id, semanticsEditsOf(s.id)]))
    const allCaptures = captureRepo.listCaptures(caseId)
    // create / bulk-create cap recent captures to keep the first pass snappy on
    // high-volume cases. updateSelector with changed semantics passes
    // unbounded:true because leaving stale matches under the old pattern would
    // be silently wrong for older captures.
    const captures = options?.unbounded ? allCaptures : allCaptures.slice(0, RETRO_MAX_CAPTURES)
    const selectorIds = selectors.map((s) => s.id)

    const emit = (status: SelectorRematchedStatus): void => {
      deps.emitRematched({ passId, selectorIds, caseId, status })
    }

    // Only a rescan is recorded (#1136), and it has one Selector: the other passes run without the
    // Operator asking. The row is written before anything is scheduled, so a failed write fails the
    // call and no pass runs. A pass that does not reach its end leaves the row without an end time.
    const recorded = origin === 'rescan'
    if (recorded) selectorRepo.startSelectorRescan(passId, selectors[0])
    let capturesChecked = 0
    let newMatches = 0

    // A Case with no Captures is one chunk with nothing in it.
    const processChunk = (index: number): void => {
      try {
        const current = selectors.filter((s) => semanticsEditsOf(s.id) === scheduledAt.get(s.id))
        // Every Selector was edited since. The edits' own passes carry other ids,
        // so this one reports that it stopped short.
        if (current.length === 0) {
          emit('error')
          return
        }

        const end = Math.min(index + RETRO_CHUNK_SIZE, captures.length)
        const captureTexts: Array<{ captureId: string; text: string }> = []
        for (let i = index; i < end; i++) {
          const cap = captures[i]
          const text = loadCaptureText(caseId, cap.id)
          if (isMatchable(text, cap)) captureTexts.push({ captureId: cap.id, text })
        }

        if (captureTexts.length > 0) {
          for (const sel of current) {
            newMatches += selectorRepo.matchSelectorAgainstCaptures(sel.id, captureTexts, origin)
          }
        }
        capturesChecked += captureTexts.length

        if (end < captures.length) {
          setImmediate(() => processChunk(end))
        } else {
          if (recorded) {
            selectorRepo.finishSelectorRescan(passId, {
              capturesChecked,
              capturesSkipped: captures.length - capturesChecked,
              newMatches
            })
          }
          emit('done')
        }
      } catch (err) {
        logger.error(
          'selectorLifecycle',
          'selectorLifecycle.retroactive_match_failed',
          undefined,
          err
        )
        emit('error')
      }
    }

    setImmediate(() => processChunk(0))
    return passId
  }

  return {
    createSelector(params) {
      const selector = selectorRepo.createSelector(params)
      scheduleRetroactiveMatch([selector], params.caseId, 'create')
      return selector
    },
    bulkCreateSelectors(params) {
      const created = selectorRepo.bulkCreateSelectors(
        params.selectors.map((s) => ({
          caseId: params.caseId,
          pattern: s.pattern,
          isRegex: s.isRegex,
          label: s.label,
          origin: s.origin
        }))
      )
      scheduleRetroactiveMatch(created, params.caseId, 'create')
      return created
    },
    updateSelector(params) {
      const existing = selectorRepo.getSelector(params.id)
      if (!existing) return undefined

      const patternChanged = params.pattern !== undefined && params.pattern !== existing.pattern
      const isRegexChanged = params.isRegex !== undefined && params.isRegex !== existing.isRegex
      const matchSemanticsChanged = patternChanged || isRegexChanged

      const updated = selectorRepo.updateSelector(params)
      if (!updated) return undefined

      if (matchSemanticsChanged) {
        semanticsEdits.set(updated.id, semanticsEditsOf(updated.id) + 1)
        selectorRepo.clearSelectorMatches(updated.id)
        scheduleRetroactiveMatch([updated], updated.caseId, 'update', { unbounded: true })
      }

      return updated
    },
    // Operator-invoked backfill (#829). Ingest already matches enabled selectors
    // against each new capture — captureLifecycle.runPostCaptureWork calls
    // runActiveSelectorsForCapture whenever textContent is present — so ordinary
    // post-creation captures are matched without this. This covers the captures
    // that path does not reach. The main ones, not an exhaustive list: captures
    // older than the RETRO_MAX_CAPTURES window create-time backfill scanned;
    // captures ingested while the selector was disabled (matchSelectorsForCapture
    // skips disabled selectors); and captures whose text was unavailable at ingest.
    // A Capture recorded as having no text is skipped here as it is at ingest.
    //
    // Additive, never clear-then-rescan (ruling W2): matchSelectorAgainstCaptures
    // is INSERT OR IGNORE, so this pass can only add rows. The clear-first shape
    // updateSelector uses would delete every match and then skip any capture
    // whose text will not load, silently dropping rows that ride inside case
    // archives. The accepted cost is that a stale match cannot be retired here.
    //
    // Unbounded (W10) because reaching those later captures is the whole point,
    // and not gated on `enabled` (W11) because matchSelectorAgainstCaptures does
    // not check it either — create-time backfill already behaves this way.
    rescanSelector(id) {
      const selector = selectorRepo.getSelector(id)
      if (!selector) return null
      return scheduleRetroactiveMatch([selector], selector.caseId, 'rescan', { unbounded: true })
    },
    runActiveSelectorsForCapture(captureId, caseId, textContent) {
      if (textContent === '') {
        const capture = captureRepo.getCapture(captureId)
        if (!capture || !isMatchable(textContent, capture)) return
      }
      selectorRepo.matchSelectorsForCapture(captureId, caseId, textContent)
    }
  }
}
