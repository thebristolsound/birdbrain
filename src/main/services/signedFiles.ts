import { getExhibit, lastManifestSeq } from '@main/services/db/exhibitRepo'
import { readCaseChains, readEntries } from '@main/services/manifest'
import { inCasePath } from '../../packages/evidence-package-layout/index'

/** What the Manifest says of a file: `unknown` when it cannot be relied on to name every file. */
export type SignedAnswer = 'signed' | 'unsigned' | 'unknown'

interface SignedNames {
  /** The in-Case path of every file an `exhibit` or `derivation` entry names. */
  paths: Set<string>
  exhibitIds: Set<unknown>
  /** No entry was ever signed, as far as the chain and the database can tell. */
  empty: boolean
}

type Entries = Record<string, unknown>[]

const idsOf = (entries: Entries, type: string, key: string): Set<unknown> =>
  new Set(entries.flatMap((entry) => (entry.type === type ? [entry[key]] : [])))

// Null when a chain of the Case is unreadable, does not verify, or ends before an entry the
// database has a row for: something it once named may be missing from it.
function readSignedNames(caseDir: string, caseId: string): SignedNames | null {
  const { own, shared } = readCaseChains(caseDir)
  const { chains, verification } = shared()
  if (!own.chain.valid || verification?.valid === false) return null
  if (own.entries.length <= (lastManifestSeq(caseId) ?? -1)) return null

  const others = chains.flatMap(({ jsonl }) => readEntries(jsonl.toString('utf-8')))
  const entries = [...own.entries, ...others]
  // The deletion of a Capture took its Derived Files with it. Only entries of the Case's own
  // verified chain say so, and only of a Capture: a `deletion` naming any other id lifts nothing.
  const captureIds = idsOf(own.entries, 'capture', 'captureId')
  const deletions = idsOf(own.entries, 'deletion', 'captureId')
  const wentWithCapture = (id: unknown): boolean => deletions.has(id) && captureIds.has(id)

  const named = (from: Entries, type: string, key: string): string[] =>
    from.flatMap(({ [key]: path, ...entry }) =>
      entry.type === type && typeof path === 'string' ? [inCasePath(path)] : []
    )
  const ownStanding = own.entries.filter((entry) => !wentWithCapture(entry.parentExhibitId))
  return {
    paths: new Set([
      ...named(entries, 'exhibit', 'path'),
      ...named([...ownStanding, ...others], 'derivation', 'outputPath')
    ]),
    exhibitIds: idsOf(entries, 'exhibit', 'exhibitId'),
    empty: entries.length === 0
  }
}

/**
 * Answers, for the in-Case path of a file no row records, whether an `exhibit` or `derivation`
 * entry in the Case's chains names it (#1190). Only `unsigned` permits a deletion. A missing or
 * empty Manifest is no proof that nothing was signed, so it answers `unknown` for every file that
 * one of those entries could name. The files of a `capture` entry are not covered: it gives an id
 * and hashes, and no path.
 */
export function signedFileLookup(caseDir: string, caseId: string): (path: string) => SignedAnswer {
  let names: SignedNames | null
  try {
    names = readSignedNames(caseDir, caseId)
  } catch {
    names = null
  }
  return (path) => {
    // A pooled file is outside the chain until its commit moves it (ADR-0024).
    if (path.startsWith('staging/')) return 'unsigned'
    if (names === null) return 'unknown'
    if (names.paths.has(path)) return 'signed'
    const file = path.slice(path.lastIndexOf('/') + 1)
    const [parentId, derived] = file.split('_', 2)
    if (names.empty) {
      return path === file && derived === undefined ? 'unsigned' : 'unknown'
    }
    // Named as a Derived File of an Exhibit that is there. Its entry may have been cut off the end
    // of the chain, which then still verifies.
    if (derived !== undefined && (names.exhibitIds.has(parentId) || getExhibit(parentId))) {
      return 'unknown'
    }
    return 'unsigned'
  }
}
