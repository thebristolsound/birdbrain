import { lstatSync } from 'fs'
import { dirname, join } from 'path'
import { ManifestEntrySchema, type ManifestEntry } from '@shared/schemas'
import type { Exhibit } from '@shared/types'
import { defaultCaptureStore, type CaptureStore } from '@main/services/captureStore'
import { rowDescriber } from '@main/services/captureLifecycle'
import {
  insertDerivedFile,
  isRecordedPath,
  listDerivedFilesForCase
} from '@main/services/db/derivedFileRepo'
import { authorChain, bindExhibitEntry } from '@main/services/exhibits'
import { logger } from '@main/services/logger'
import { ident } from '@main/services/logSafe'
import { readCaseChains, type CaseChains } from '@main/services/manifest'
import { readPackageFile } from '@main/services/packageFile'
import { inCasePath } from '../../packages/evidence-package-layout/index'

export type DerivationEntry = Extract<ManifestEntry, { type: 'derivation' }>

/** The `derivation` entries of a chain that name one of its Exhibits, oldest first. */
export function derivationsOf(
  entries: readonly Record<string, unknown>[],
  signedParentId: string
): DerivationEntry[] {
  return entries.flatMap((entry) => {
    if (entry.type !== 'derivation' || entry.parentExhibitId !== signedParentId) return []
    const parsed = ManifestEntrySchema.safeParse(entry)
    return parsed.success && parsed.data.type === 'derivation' ? [parsed.data] : []
  })
}

// Whether the bytes at the path are the ones the entry signs. A link is not followed.
function holds(file: string, sha256: string): boolean {
  try {
    return lstatSync(file).isFile() && readPackageFile(file).sha256 === sha256
  } catch {
    return false
  }
}

/** A signed Derived File with no row, whose file is gone or no longer has the signed hash. */
export interface LostDerivedFile {
  exhibitId: string
  /** Where the entry puts it, in the Case. */
  path: string
}

/**
 * Logs that the file of a signed entry was not restored. The log bridge shows a `warn` entry on
 * screen, so a caller whose own error names the file logs it as `info`.
 */
export function logUnrecovered(level: 'info' | 'warn', exhibitId: string): void {
  logger[level]('exhibits', 'exhibits.derivation_unrecovered', { exhibitId: ident(exhibitId) })
}

export interface DerivedFileRestoration {
  /** The paths in the Case whose row is back. */
  restored: string[]
  lost: LostDerivedFile[]
}

/**
 * Inserts the database row of each signed Derived File that has none, as a crash between an entry
 * and its row leaves it (#2299), and answers with the paths it restored and the files it found
 * lost. Only the chain the Exhibit's author signed says what was derived from it, and only a file
 * with the signed hash gets a row. A reading that cannot be restored changes nothing. An entry that
 * does not bind to the Exhibit is logged here, and a lost file by the caller (`logUnrecovered`).
 * Captures are left out: the thumbnail backfill restores the row of one whose file is there, and a
 * lost thumbnail is not reported here. Signs nothing and reads no report.
 *
 * Synchronous, so an export can call it in the same turn as its final snapshot.
 */
export function restoreDerivedFiles(
  caseId: string,
  exhibits: readonly Exhibit[],
  store: CaptureStore = defaultCaptureStore,
  chains: CaseChains = readCaseChains(store.caseDir(caseId))
): DerivedFileRestoration {
  const caseDir = store.caseDir(caseId)
  const describes = rowDescriber(caseDir, chains.own)
  const recorded = new Set(listDerivedFilesForCase(caseId).map(({ path }) => inCasePath(path)))
  const restored: string[] = []
  const lost: LostDerivedFile[] = []
  for (const exhibit of exhibits) {
    if (exhibit.kind === 'capture') continue
    const author = authorChain(chains, exhibit)
    const binding = bindExhibitEntry(exhibit, caseDir, author)
    if (binding.status !== 'bound') continue
    const { exhibitId, contentHash, path } = binding.entry
    const folder = dirname(inCasePath(path))
    const missing = derivationsOf(author.entries, exhibitId).filter(
      (entry) => !recorded.has(inCasePath(entry.outputPath))
    )
    // The newest first: a second entry can name the same file, and one row stands for both.
    for (const entry of missing.reverse()) {
      const inCase = inCasePath(entry.outputPath)
      if (recorded.has(inCase)) continue
      const rowPath = join(caseId, ...inCase.split('/'))
      const ofExhibit =
        entry.parentContentHash === contentHash &&
        describes({ caseId: entry.caseId, rowId: entry.parentExhibitId }, exhibit) &&
        dirname(inCase) === folder &&
        !isRecordedPath(rowPath)
      if (!ofExhibit || !holds(store.resolveAbsolute(rowPath), entry.outputHash)) {
        if (!ofExhibit) logUnrecovered('warn', exhibit.id)
        else if (!lost.some(({ path }) => path === inCase)) {
          lost.push({ exhibitId: exhibit.id, path: inCase })
        }
        continue
      }
      insertDerivedFile({
        exhibitId: exhibit.id,
        derivation: entry.derivation,
        toolVersion: entry.derivationToolVersion,
        contentHash: entry.outputHash,
        path: rowPath,
        createdAt: entry.timestamp,
        manifestSeq: entry.index
      })
      recorded.add(inCase)
      restored.push(inCase)
    }
  }
  // An older entry can have restored a file that a newer one did not match.
  return { restored, lost: lost.filter(({ path }) => !recorded.has(path)) }
}
