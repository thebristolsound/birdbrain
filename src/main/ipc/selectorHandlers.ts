import { writeFileSync } from 'fs'
import { safeFilename } from '@shared/safeFilename'
import { regexPatternError } from '@shared/selectorPattern'
import * as caseRepo from '@main/services/db/caseRepo'
import * as selectorRepo from '@main/services/db/selectorRepo'
import { buildCsv } from '@main/services/csvEscape'
import type { SelectorLifecycle } from '@main/services/selectorLifecycle'
import type { SessionService } from '@main/services/session'
import { IpcFailure } from '@main/ipcWrap'
import type { IpcHandlers } from '@main/ipc/handlers'
import type { SaveDialog } from '@main/ipc/ports'

// A regex that does not compile matches nothing (safeRegexTest swallows the
// SyntaxError), so saving one would report the term as absent (#1754).
function refuseInvalidRegex(pattern: string, isRegex: boolean | undefined): void {
  if (!isRegex) return
  const reason = regexPatternError(pattern)
  if (reason) {
    throw new IpcFailure(
      `‘${pattern}’ is not a valid regular expression: ${reason}`,
      'SELECTOR_PATTERN_INVALID'
    )
  }
}

export interface SelectorPorts {
  dialog: SaveDialog
  // Permits reveal, and never open, for a CSV this process has just written: its titles and
  // addresses come from captured pages, and the app offers no way to open it.
  rememberRevealOnly(filePath: string): void
  selectorLifecycle: Pick<
    SelectorLifecycle,
    'createSelector' | 'bulkCreateSelectors' | 'updateSelector' | 'rescanSelector'
  >
  sessionService: Pick<SessionService, 'snapshot'>
}

type SelectorChannel =
  | 'selectors:list'
  | 'selectors:get'
  | 'selectors:create'
  | 'selectors:bulkCreate'
  | 'selectors:update'
  | 'selectors:rescan'
  | 'selectors:latestRescan'
  | 'selectors:delete'
  | 'selectors:listActive'
  | 'selectors:matchCounts'
  | 'selectors:matchingCaptures'
  | 'selectors:coverage'
  | 'selectors:captureMatrix'
  | 'selectors:exportMatches'

export function selectorHandlers({
  dialog,
  rememberRevealOnly,
  selectorLifecycle,
  sessionService
}: SelectorPorts): IpcHandlers<SelectorChannel> {
  return {
    'selectors:list': (_, caseId) => selectorRepo.listSelectors(caseId),
    'selectors:get': (_, id) => selectorRepo.getSelector(id),
    'selectors:create': (_, params) => {
      // An empty pattern is a substring of every text: it would match every
      // capture, and the extension's page scan never advances past it. The
      // extension's HTTP route already refuses one through its schema.
      if (typeof params?.pattern !== 'string' || params.pattern.trim() === '') {
        throw new IpcFailure('A selector needs a pattern', 'SELECTOR_PATTERN_EMPTY')
      }
      refuseInvalidRegex(params.pattern, params.isRegex)
      return selectorLifecycle.createSelector(params)
    },
    'selectors:bulkCreate': (_, params) => {
      for (const selector of params?.selectors ?? []) {
        refuseInvalidRegex(selector.pattern, selector.isRegex)
      }
      return selectorLifecycle.bulkCreateSelectors(params)
    },
    'selectors:update': (_, params) => {
      // Checked against the result of the update, not the payload alone: turning
      // regex on for an exact-text pattern such as 'a(b' sends no pattern at all.
      const existing = params?.id ? selectorRepo.getSelector(params.id) : undefined
      if (existing && (params.pattern !== undefined || params.isRegex !== undefined)) {
        refuseInvalidRegex(params.pattern ?? existing.pattern, params.isRegex ?? existing.isRegex)
      }
      return selectorLifecycle.updateSelector(params)
    },
    'selectors:rescan': (_, id) => selectorLifecycle.rescanSelector(id),
    'selectors:latestRescan': (_, selectorId) => selectorRepo.getLatestSelectorRescan(selectorId),
    'selectors:delete': (_, id) => selectorRepo.deleteSelector(id),
    'selectors:listActive': () => {
      const { activeCaseId } = sessionService.snapshot()
      return selectorRepo.listActiveSelectors(activeCaseId ?? undefined)
    },
    'selectors:matchCounts': (_, caseId) => selectorRepo.getSelectorMatchCounts(caseId),
    'selectors:matchingCaptures': (_, caseId, selectorIds) =>
      selectorRepo.getCapturesMatchingSelectors(caseId, selectorIds),
    'selectors:coverage': (_, caseId) => selectorRepo.getSelectorCoverage(caseId),
    'selectors:captureMatrix': (_, caseId, limit) =>
      selectorRepo.getSelectorCaptureMatrix(caseId, limit),
    'selectors:exportMatches': async (_, caseId, selectorId) => {
      const caseRow = caseRepo.getCase(caseId)
      if (!caseRow) return { exported: false }
      const rows = selectorRepo.getSelectorMatchesForExport(caseId, selectorId)
      const csv = buildCsv(
        [
          'Selector Pattern',
          'Selector Label',
          'Type',
          'Capture URL',
          'Capture Title',
          'Capture Timestamp'
        ],
        rows.map((r) => [
          r.selectorPattern,
          r.selectorLabel ?? '',
          r.isRegex ? 'regex' : 'text',
          r.captureUrl,
          r.captureTitle ?? '',
          r.captureTimestamp
        ])
      )
      const safeName = safeFilename(caseRow.name, 'case')
      // Named after the selector when the export is scoped to one (#400), so the
      // file on disk says what it holds rather than implying the whole case.
      const scoped = selectorId ? selectorRepo.getSelector(selectorId) : undefined
      const suffix = scoped
        ? `_${safeFilename(scoped.label || scoped.pattern, 'selector')}_matches`
        : '_selector_matches'
      const { canceled, filePath } = await dialog.showSaveDialog({
        defaultPath: `${safeName}${suffix}.csv`,
        filters: [{ name: 'CSV', extensions: ['csv'] }]
      })
      if (canceled || !filePath) return { exported: false }
      writeFileSync(filePath, csv, 'utf-8')
      rememberRevealOnly(filePath)
      return { exported: true, path: filePath }
    }
  }
}
