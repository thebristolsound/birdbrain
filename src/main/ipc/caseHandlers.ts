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
  inspectEncryptedCaseArchive,
  importCaseArchive
} from '@main/services/caseArchive'
import { ArchiveDecryptError, isUsablePassphrase } from '@main/services/archiveEncryption'
import { deleteDemoCase } from '@main/services/demoCase'
import { withManifestSlot } from '@main/services/manifest'
import type { SessionService } from '@main/services/session'
import { deletableCaseDir, removeCaseDir } from '@main/services/storage'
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
  | 'cases:openEncryptedArchive'
  | 'cases:importArchive'

// A file that does not decrypt is an answer to the passphrase, so it is refused with a code. Any
// other failure stays the error it was.
function refuseUnopened(err: unknown): never {
  if (err instanceof ArchiveDecryptError) throw new IpcFailure(err.message, err.problem)
  throw err
}

export function caseHandlers({
  dialog,
  sessionService,
  remember
}: CasePorts): IpcHandlers<CaseChannel> {
  // CaseWorkspace activates the Case the operator opens. Left alone after a delete, the
  // session would stay active naming a row that no longer exists: recording would still read
  // as on, and each automatic capture into it would fail on the captures.case_id foreign key.
  const endSessionOf = (caseId: string): void => {
    if (sessionService.snapshot().activeCaseId === caseId) sessionService.deactivateCase()
  }

  return {
    'cases:list': () => caseRepo.listCases(),
    'cases:get': (_, id) => caseRepo.getCase(id),
    'cases:create': (_, params) => caseRepo.createCase(params),
    'cases:update': (_, params) => caseRepo.updateCase(params),
    'cases:delete': async (_, id) => {
      // Resolved first, so an id that names no Case directory is refused with its rows intact.
      const caseDir = deletableCaseDir(id)
      // On the manifest slot, so an ingest that holds it finishes and its files go too.
      return withManifestSlot(caseDir, () => {
        if (!caseRepo.deleteCase(id)) return false
        endSessionOf(id)
        try {
          removeCaseDir(id)
        } catch (err) {
          // The system's code where there is one, since its message repeats the path.
          const { code, message } = err as NodeJS.ErrnoException
          throw new IpcFailure(
            `The case was deleted, but its files were not fully removed (${code ?? message}). ` +
              `Some may be left in this folder: ${caseDir}`,
            'CASE_FILES_LEFT'
          )
        }
        return true
      })
    },
    'cases:deleteDemo': (_, id) => {
      const deleted = deleteDemoCase(id)
      if (deleted) endSessionOf(id)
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
        throw new IpcFailure('The database read failed.', 'UNREVIEWED_FAILED')
      }
    },

    'cases:exportArchive': async (caller, caseId, passphrase) => {
      const caseData = caseRepo.getCase(caseId)
      if (!caseData) throw new IpcFailure('Case not found', 'NOT_FOUND')
      // Only a passphrase left out means an unencrypted archive. Any other value that is not one
      // is refused, so a request to encrypt never ends in a readable file.
      const encrypt = passphrase !== undefined
      if (encrypt && !isUsablePassphrase(passphrase)) {
        throw new IpcFailure('Enter a passphrase to encrypt the Case Archive.', 'EMPTY_PASSPHRASE')
      }
      const name = `${safeFilename(caseData.name, 'case')}.birdbrain`
      const { canceled, filePath } = await dialog.showSaveDialog(
        encrypt
          ? {
              defaultPath: `${name}.age`,
              filters: [{ name: 'Encrypted Birdbrain Case Archive', extensions: ['age'] }]
            }
          : {
              defaultPath: name,
              filters: [{ name: 'Birdbrain Case Archive', extensions: ['birdbrain'] }]
            }
      )
      if (canceled || !filePath) return { canceled: true }
      const onProgress = (step: string, percent: number): void =>
        caller.send('event:archiveProgress', { caseId, step, percent })
      await (encrypt
        ? exportCaseArchive(caseId, filePath, onProgress, passphrase)
        : exportCaseArchive(caseId, filePath, onProgress))
      // Permit reveal for this freshly-written archive only (same invariant as export:generate).
      remember(filePath)
      return { canceled: false, filePath }
    },

    'cases:inspectArchive': async () => {
      const { canceled, filePaths } = await dialog.showOpenDialog({
        title: 'Import Case Archive',
        filters: [{ name: 'Birdbrain Case Archive', extensions: ['birdbrain', 'age'] }],
        properties: ['openFile']
      })
      if (canceled || filePaths.length === 0) return null
      const [archivePath] = filePaths
      try {
        return inspectCaseArchive(archivePath)
      } catch (err) {
        if (err instanceof ArchiveDecryptError) return { archivePath, encrypted: true }
        throw err
      }
    },

    'cases:openEncryptedArchive': (_, archivePath, passphrase) =>
      inspectEncryptedCaseArchive(archivePath, passphrase).catch(refuseUnopened),

    'cases:importArchive': async (caller, archivePath, overrideTamper, passphrase) => {
      const { newCaseId } = await importCaseArchive(
        archivePath,
        { overrideTamper, passphrase },
        (step, percent) => caller.send('event:archiveProgress', { step, percent })
      ).catch(refuseUnopened)
      // Search field records never travel in a Case Archive (ADR-0044), so the
      // import builds them, without holding the import open until it finishes.
      ensureCaseFields(newCaseId).catch((err: unknown) =>
        logger.error('ipc', 'searchFields.ensure_failed', { caseId: ident(newCaseId) }, err)
      )
      return { newCaseId }
    }
  }
}
