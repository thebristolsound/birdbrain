import { safeFilename } from '@shared/safeFilename'
import { validateIgnorePattern } from '@shared/urlPatterns'
import * as activityRepo from '@main/services/db/activityRepo'
import * as caseRepo from '@main/services/db/caseRepo'
import * as searchFieldRepo from '@main/services/db/searchFieldRepo'
import * as unreviewedRepo from '@main/services/db/unreviewedRepo'
import { ensureCaseFields } from '@main/services/search/fieldIndex'
import { checkFieldHit } from '@main/services/investigation/claimCheck'
import {
  exportCaseArchive,
  inspectCaseArchive,
  importCaseArchive
} from '@main/services/caseArchive'
import { deleteDemoCase } from '@main/services/demoCase'
import type { SessionService } from '@main/services/session'
import { logger } from '@main/services/logger'
import { ident } from '@main/services/logSafe'
import { IpcFailure } from '@main/ipcWrap'
import type { IpcHandlers } from '@main/ipc/handlers'
import type { OpenDialog, SaveDialog } from '@main/ipc/ports'

export interface CasePorts {
  dialog: SaveDialog & OpenDialog
  sessionService: Pick<SessionService, 'snapshot' | 'deactivateCase'>
  // Permits reveal for an archive the export has just written.
  remember(filePath: string): void
}

type CaseChannel =
  | 'cases:list'
  | 'cases:get'
  | 'cases:create'
  | 'cases:update'
  | 'cases:delete'
  | 'cases:deleteDemo'
  | 'cases:recentActivity'
  | 'cases:getAutoCapturePolicy'
  | 'cases:setAutoCapturePolicy'
  | 'cases:ensureSearchFields'
  | 'cases:searchFields'
  | 'cases:checkFieldHit'
  | 'cases:listUnreviewed'
  | 'cases:exportArchive'
  | 'cases:inspectArchive'
  | 'cases:importArchive'

export function caseHandlers({
  dialog,
  sessionService,
  remember
}: CasePorts): IpcHandlers<CaseChannel> {
  return {
    'cases:list': () => caseRepo.listCases(),
    'cases:get': (_, id) => caseRepo.getCase(id),
    'cases:create': (_, params) => caseRepo.createCase(params),
    'cases:update': (_, params) => caseRepo.updateCase(params),
    'cases:delete': (_, id) => {
      const deleted = caseRepo.deleteCase(id)
      // Clears the session for the same reason the demo delete below does.
      if (deleted && sessionService.snapshot().activeCaseId === id) {
        sessionService.deactivateCase()
      }
      return deleted
    },
    'cases:deleteDemo': (_, id) => {
      const deleted = deleteDemoCase(id)
      // The tour's delete ending always removes the case the operator is looking
      // at, and CaseWorkspace activated it on the way in. Left alone, the session
      // would stay active naming a row that no longer exists: recording would
      // still read as on, and each automatic capture into it would fail on the
      // captures.case_id foreign key.
      if (deleted && sessionService.snapshot().activeCaseId === id) {
        sessionService.deactivateCase()
      }
      return deleted
    },
    'cases:recentActivity': (_, limit) => activityRepo.listRecentActivity(limit),
    'cases:getAutoCapturePolicy': (_, caseId) => caseRepo.getAutoCapturePolicy(caseId),
    'cases:setAutoCapturePolicy': (_, params) => {
      const { caseId, exclusions, mode } = params
      // Refused at the write seam, naming the pattern. matchIgnoredUrl skips a
      // pattern that throws, so storing an uncompilable one would leave the
      // operator looking at an exclusion chip that excludes nothing — an absence
      // of enforcement they had every reason to believe was in place (#400).
      for (const pattern of exclusions) {
        const result = validateIgnorePattern(pattern)
        if (!result.ok) {
          throw new IpcFailure(`Invalid exclusion pattern "${pattern}": ${result.reason}`)
        }
      }
      const saved = caseRepo.setAutoCapturePolicy(caseId, { exclusions, mode })
      if (!saved) throw new IpcFailure('Case not found')
      return saved
    },

    // The Case workspace calls this when it opens, so a Case's Captures get search
    // field records without a change to the session service.
    'cases:ensureSearchFields': (_, caseId) => ensureCaseFields(caseId),

    'cases:searchFields': (_, caseId, query) => {
      try {
        return searchFieldRepo.searchCaseFields(caseId, query)
      } catch (err) {
        // See NOTES_SEARCH: a failed search must not look like an empty one.
        logger.error('ipc', 'searchFields.search_failed', { caseId: ident(caseId) }, err)
        throw new IpcFailure('Search could not run', 'SEARCH_FAILED')
      }
    },

    // The exact check (docs/plans/2026-10-09-case-retrieval-first-slice.md, D7). An error
    // is not an outcome, so it is reported as a failure, never as `cannot-check`.
    'cases:checkFieldHit': async (_, fieldId) => {
      try {
        return await checkFieldHit(fieldId)
      } catch (err) {
        logger.error('ipc', 'searchFields.check_failed', undefined, err)
        throw new IpcFailure('The check could not run', 'CHECK_FAILED')
      }
    },

    // The unreviewed view (the same plan, D8). A limit the view should never send is refused
    // before the read; a read that throws must not look like a Case with nothing to list.
    'cases:listUnreviewed': (_, caseId, rareLimit) => {
      if (!Number.isInteger(rareLimit) || rareLimit < 1) {
        throw new IpcFailure('The limit must be a whole number of at least 1', 'INVALID_LIMIT')
      }
      try {
        return unreviewedRepo.listUnreviewedCaptures(caseId, rareLimit)
      } catch (err) {
        logger.error('ipc', 'searchFields.unreviewed_failed', { caseId: ident(caseId) }, err)
        throw new IpcFailure('The unreviewed captures could not be listed', 'UNREVIEWED_FAILED')
      }
    },

    'cases:exportArchive': async (caller, caseId) => {
      const caseData = caseRepo.getCase(caseId)
      if (!caseData) throw new IpcFailure('Case not found', 'NOT_FOUND')
      const { canceled, filePath } = await dialog.showSaveDialog({
        defaultPath: `${safeFilename(caseData.name, 'case')}.birdbrain`,
        filters: [{ name: 'Birdbrain Case Archive', extensions: ['birdbrain'] }]
      })
      if (canceled || !filePath) return { canceled: true }
      await exportCaseArchive(caseId, filePath, (step, percent) =>
        caller.send('event:archiveProgress', { caseId, step, percent })
      )
      // Permit reveal for this freshly-written archive only (same invariant as export:generate).
      remember(filePath)
      return { canceled: false, filePath }
    },

    'cases:inspectArchive': async () => {
      const { canceled, filePaths } = await dialog.showOpenDialog({
        title: 'Import Case Archive',
        filters: [{ name: 'Birdbrain Case Archive', extensions: ['birdbrain'] }],
        properties: ['openFile']
      })
      if (canceled || filePaths.length === 0) return null
      return inspectCaseArchive(filePaths[0])
    },

    'cases:importArchive': async (caller, archivePath, overrideTamper) => {
      const { newCaseId } = await importCaseArchive(
        archivePath,
        { overrideTamper },
        (step, percent) => caller.send('event:archiveProgress', { step, percent })
      )
      // Search field records never travel in a Case Archive (ADR-0044), so the
      // import builds them, without holding the import open until it finishes.
      ensureCaseFields(newCaseId).catch((err: unknown) =>
        logger.error('ipc', 'searchFields.ensure_failed', { caseId: ident(newCaseId) }, err)
      )
      return { newCaseId }
    }
  }
}
