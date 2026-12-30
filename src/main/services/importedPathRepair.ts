import { existsSync, readdirSync, realpathSync } from 'fs'
import { isAbsolute, join, relative, sep } from 'path'
import { listExhibitsWithCaseIdPath, repairExhibitCaseIdPath } from '@main/services/db/exhibitRepo'
import {
  listStagingFilesWithCaseIdPath,
  repairStagingFileCaseIdPath
} from '@main/services/db/stagingRepo'
import { EXHIBIT_KIND_SUBDIRECTORIES, STAGING_SUBDIRECTORY } from '@main/services/captureStore'
import { getStorageRoot } from '@main/services/storage'
import { logger } from '@main/services/logger'
import { ident } from '@main/services/logSafe'

// Repairs the non-Capture Exhibit and pooled rows an archive import left with
// the bare Case id as their path before #1609 (#1610). That import still wrote
// each file under the kind's subdirectory as `<row id><ext>`, so the row is
// pointed at the one file there carrying its id, in the form the fixed
// `rerootPath` writes, provided the file's real path is inside the row's own
// Case folder (#2119). With no such file, or several, the row is left and
// logged. The file's hash is not compared: Verification reports a changed
// Exhibit file, and committing a changed pooled file to the Case is refused.
// Only the `path` column is written, and no file, hash or chain entry changes.
// An Exhibit row's update still fires the existing exhibits revision trigger,
// which advances the Case revision and writes a change-log row.
//
// Not in `migrations.ts` for the reason `exhibitBackfill.ts` gives: the
// storage root does not exist yet when migrations run. It needs no completion
// marker either, because a database with no such row costs two queries and
// writes nothing, so it runs on every launch, as the backfill does.

export interface ImportedPathRepairResult {
  repaired: number
  unrepaired: number
}

interface Candidate {
  caseId: string
  id: string
  subdirectory: string
  repair: (path: string) => boolean
  // `count` is null when the directory could not be listed, or when its one
  // file could not be resolved or is outside the Case folder; `err` says which.
  report: (count: number | null, err?: unknown) => void
}

function filesCarryingId(dir: string, id: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true })
    .filter(({ name }) => name === id || name.startsWith(`${id}.`))
    .filter((entry) => entry.isFile())
    .map(({ name }) => name)
}

// Both sides are resolved, so a linked folder inside the Case is followed and a
// Case folder that is itself a link still holds its files. The log keeps an
// error's code and never its message, so the refusal carries a code.
function assertInsideCase(caseDir: string, file: string): void {
  const rel = relative(realpathSync.native(caseDir), realpathSync.native(file))
  if (rel.split(sep)[0] === '..' || isAbsolute(rel)) {
    throw Object.assign(new Error('The file is outside the Case folder'), { code: 'OUTSIDE_CASE' })
  }
}

export function runImportedPathRepair(): ImportedPathRepairResult {
  const root = getStorageRoot()
  const candidates: Candidate[] = [
    ...listExhibitsWithCaseIdPath().map(({ id, caseId, kind }) => ({
      caseId,
      id,
      subdirectory: EXHIBIT_KIND_SUBDIRECTORIES[kind] ?? '',
      repair: (path: string) => repairExhibitCaseIdPath(id, path),
      report: (count: number | null, err?: unknown) =>
        logger.warn(
          'exhibits',
          'exhibits.path_unrepaired',
          count === null ? { exhibitId: ident(id) } : { exhibitId: ident(id), count },
          err
        )
    })),
    ...listStagingFilesWithCaseIdPath().map(({ id, caseId }) => ({
      caseId,
      id,
      subdirectory: STAGING_SUBDIRECTORY,
      repair: (path: string) => repairStagingFileCaseIdPath(id, path),
      report: (count: number | null, err?: unknown) =>
        logger.warn(
          'staging',
          'staging.path_unrepaired',
          count === null ? { stagingId: ident(id) } : { stagingId: ident(id), count },
          err
        )
    }))
  ]

  const result: ImportedPathRepairResult = { repaired: 0, unrepaired: 0 }
  for (const { caseId, id, subdirectory, repair, report } of candidates) {
    const caseDir = join(root, caseId)
    const dir = join(caseDir, subdirectory)
    let names: string[]
    // One unreadable directory or refused file must not stop the app opening or
    // the other rows.
    try {
      names = filesCarryingId(dir, id)
      if (names.length === 1) assertInsideCase(caseDir, join(dir, names[0]))
    } catch (err) {
      result.unrepaired += 1
      report(null, err)
      continue
    }
    if (names.length !== 1) {
      result.unrepaired += 1
      report(names.length)
      continue
    }
    const inCase = subdirectory ? `${subdirectory}/${names[0]}` : names[0]
    if (repair(`${caseId}/${inCase}`)) result.repaired += 1
  }
  return result
}
