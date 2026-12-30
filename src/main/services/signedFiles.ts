import { readChainFileSnapshots, readEntries, readManifestSnapshot } from '@main/services/manifest'
import { inCasePath } from '../../packages/evidence-package-layout/index'

const isUnread = (entry: Record<string, unknown>): boolean => Object.keys(entry).length === 0

/**
 * The in-Case path of every file an `exhibit` or `derivation` entry in this Case directory names,
 * from the Case's own chain and every other chain beside it, or null when a chain or a line of one
 * cannot be read, so that what it names is unknown.
 *
 * No chain is verified: this answers which files to leave alone, and a line nobody signed can only
 * add one. A Derived File of a Capture that was deleted is left out, as its deletion took the file.
 */
export function signedFilePaths(caseDir: string): Set<string> | null {
  let entries: Record<string, unknown>[]
  try {
    entries = [readManifestSnapshot(caseDir), ...readChainFileSnapshots(caseDir)].flatMap(
      ({ jsonl }) => readEntries(jsonl.toString('utf-8'))
    )
  } catch {
    return null
  }
  if (entries.some(isUnread)) return null
  const deleted = new Set(entries.map((e) => (e.type === 'deletion' ? e.captureId : undefined)))
  const paths = new Set<string>()
  for (const { type, path, outputPath, parentExhibitId } of entries) {
    if (type === 'exhibit' && typeof path === 'string') paths.add(inCasePath(path))
    if (
      type === 'derivation' &&
      typeof outputPath === 'string' &&
      (parentExhibitId === undefined || !deleted.has(parentExhibitId))
    ) {
      paths.add(inCasePath(outputPath))
    }
  }
  return paths
}
