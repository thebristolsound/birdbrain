import type { ManifestEntry } from '@shared/schemas'
import { citeLocalExhibit, type ExhibitCitationRule } from '@shared/exhibitCitation'
import { derivedName } from '@renderer/components/data/dataTreeModel'
import type {
  CaseManifestSnapshot,
  ManifestChainVerdict,
  ManifestSignerSegment,
  ManifestSnapshotEntry
} from '@shared/manifestSnapshot'

// The Manifest Ledger as a pure function of `manifest:snapshot` (#1150, X36).
// Every integrity claim on the screen — the verdict, the signer fingerprints,
// whether the check passed — is read off the snapshot and never computed here.

export interface LedgerRow {
  index: number
  // The entry type as written, or `unreadable` for a line this build cannot
  // type: reported at its position, never dropped, so a reader counting rows
  // gets the file's length.
  type: string
  time: string
  // What the entry is about, in the terms the operator uses.
  target: string
  entryHash: string
  prevHash: string
  schemaVersion: number | null
  parsed: boolean
  actorId?: string
  actorName?: string
  reason?: string
}

// An entry's number in four digits, as a member's sync state prints it.
export function formatSeq(index: number): string {
  return String(index).padStart(4, '0')
}

function short(hash: string): string {
  return hash.length > 12 ? hash.slice(0, 12) : hash
}

const EVENT_NAMES: Record<ManifestEntry['type'], string> = {
  capture: 'Capture added',
  exhibit: 'File committed',
  derivation: 'File made by Birdbrain',
  deletion: 'Capture deleted',
  exclude: 'Exhibit excluded',
  timestamp: 'Trusted timestamp',
  timestamping: 'Timestamping setting',
  export: 'Package exported',
  'archive-export': 'Case Archive exported',
  import: 'Case Archive imported',
  renumber: 'Exhibits numbered',
  merge: 'Synced',
  'member-add': 'Member added',
  'member-revoke': 'Member removed'
}

/** What an entry records, in words. An entry this build cannot read has no type to name. */
export function eventName(type: string): string {
  return EVENT_NAMES[type as ManifestEntry['type']] ?? 'Unreadable entry'
}

// The name of an Exhibit an entry gives only the id of, when the Case still holds it.
export type NameOf = (exhibitId: string) => string | undefined

// The same for an Exhibit the Case no longer holds, from the entry that added it. The entry's number
// tells two Captures of one address apart.
function namedByEntry(entries: ManifestSnapshotEntry[]): Map<string, string> {
  const names = new Map<string, string>()
  for (const line of entries) {
    if (!line.parsed) continue
    const { entry, index } = line
    if (entry.type === 'capture') names.set(entry.captureId, `${entry.url} (entry ${index})`)
    if (entry.type === 'exhibit') names.set(entry.exhibitId, `${entry.name} (entry ${index})`)
  }
  return names
}

function targetOf(entry: ManifestEntry, rule: ExhibitCitationRule, nameOf: NameOf): string {
  const named = (id: string): string => nameOf(id) ?? id
  const why = (reason: string | undefined): string => (reason ? ` · ${reason}` : '')
  switch (entry.type) {
    case 'capture':
      return entry.url
    case 'deletion':
      return `${named(entry.captureId)}${why(entry.reason)}`
    case 'timestamp':
      // A receipt stamp (#1515) binds a `merge` entry's Entry Hash, so its
      // target is an entry, not an Exhibit's content.
      return `${entry.subject === 'entry' ? 'Entry with hash' : 'Hash'} ${short(entry.captureContentHash)}${entry.tsaToken ? '' : ' · no timestamp token'}`
    case 'export':
      return `Package ${short(entry.packageHash)}${entry.scope === 'selection' ? ` · ${entry.captureIds?.length ?? 0} selected` : ''}${entry.exportClass === 'working-copy' ? ' · Working Copy' : ''}`
    case 'archive-export':
      return `Archive ${short(entry.packageHash)}`
    case 'import':
      return `From Case ${entry.sourceCaseId}`
    case 'exhibit':
      // The number as written, cited the way every other surface cites it: an
      // entry from before the Case was shared records no Member Code and is
      // the chain writer's, so the roster supplies it.
      return `Exhibit ${citeLocalExhibit(entry, rule)} · ${entry.name}`
    case 'derivation':
      return `${derivedName(entry.derivation)} from ${named(entry.parentExhibitId)}`
    case 'renumber':
      return `${entry.assignments.length} Exhibit${entry.assignments.length === 1 ? '' : 's'}`
    case 'member-add':
      return `${entry.role} ${entry.memberCode} · ${entry.memberOperatorName}`
    case 'member-revoke':
      return `Member ${entry.memberInstallationId}`
    case 'merge':
      return `${entry.heads.length} member Manifest${entry.heads.length === 1 ? '' : 's'}`
    case 'exclude':
      return `${named(entry.exhibitId)}${why(entry.reason)}`
    case 'timestamping':
      return entry.enabled ? 'Switched on' : 'Switched off'
  }
}

export function toLedgerRows(
  entries: ManifestSnapshotEntry[],
  rule: ExhibitCitationRule,
  nameOf: NameOf = () => undefined,
  // The whole Manifest, when `entries` is a part of it.
  all: ManifestSnapshotEntry[] = entries
): LedgerRow[] {
  const byEntry = namedByEntry(all)
  const named: NameOf = (id) => nameOf(id) ?? byEntry.get(id)
  return entries.map((line) => {
    if (!line.parsed) {
      return {
        index: line.index,
        type: 'unreadable',
        time: '',
        target: line.reason,
        entryHash: '',
        prevHash: '',
        schemaVersion: null,
        parsed: false,
        reason: line.reason
      }
    }
    const { entry } = line
    return {
      index: line.index,
      type: entry.type,
      time: entry.timestamp,
      target: targetOf(entry, rule, named),
      entryHash: entry.entryHash,
      prevHash: entry.prevHash,
      schemaVersion: entry.schemaVersion,
      parsed: true,
      actorId: entry.operatorId,
      actorName: entry.operatorName
    }
  })
}

// Whether a parsed entry names the Exhibit: by id on the entries that carry
// one (an `exclude` included), by Content Hash on a content `timestamp` (which
// binds a hash, not an id), and by assignment on a `renumber`. A receipt stamp
// binds an Entry Hash, which names no Exhibit.
export function entryNames(
  entry: ManifestEntry,
  exhibit: { id: string; contentHash: string }
): boolean {
  switch (entry.type) {
    case 'capture':
    case 'deletion':
      return entry.captureId === exhibit.id
    case 'timestamp':
      return entry.subject !== 'entry' && entry.captureContentHash === exhibit.contentHash
    case 'exhibit':
    case 'exclude':
      return entry.exhibitId === exhibit.id
    case 'derivation':
      return entry.parentExhibitId === exhibit.id || entry.outputHash === exhibit.contentHash
    case 'renumber':
      return entry.assignments.some((a) => a.exhibitId === exhibit.id)
    default:
      return false
  }
}

// The Exhibit a ledger entry points the screen at (#1151 Show target): the
// id the entry carries, or for a `timestamp` the anchored row whose hash it
// binds. Null for entries about the Case as a whole (export, import,
// renumber) and for unreadable lines.
export function targetExhibitId(
  line: ManifestSnapshotEntry,
  rows: ReadonlyArray<{ id: string; contentHash: string; entity: string }>
): string | null {
  if (!line.parsed) return null
  const { entry } = line
  switch (entry.type) {
    case 'capture':
    case 'deletion':
      return entry.captureId
    case 'exhibit':
    case 'exclude':
      return entry.exhibitId
    case 'derivation':
      return (
        rows.find((r) => r.entity === 'derived-file' && r.contentHash === entry.outputHash)?.id ??
        entry.parentExhibitId
      )
    case 'timestamp':
      if (entry.subject === 'entry') return null
      return rows.find((r) => r.contentHash === entry.captureContentHash)?.id ?? null
    default:
      return null
  }
}

export function rowsNaming(
  entries: ManifestSnapshotEntry[],
  exhibit: { id: string; contentHash: string },
  rule: ExhibitCitationRule,
  nameOf?: NameOf
): LedgerRow[] {
  const naming = entries.filter((line) => line.parsed && entryNames(line.entry, exhibit))
  return toLedgerRows(naming, rule, nameOf, entries)
}

export type VerdictTone = 'intact' | 'broken' | 'unsupported' | 'empty'

export interface VerdictSummary {
  tone: VerdictTone
  text: string
  // What the check covered, or what it met, as the chip's tooltip.
  detail?: string
}

// What a passed check says and does not. The signing key and the last entries are its two limits.
const PASSED_DETAIL =
  "Each entry's hash, its link to the entry before it and its signature were checked when the " +
  'Manifest was read. Older entries with no signature were checked by hash and link only. The ' +
  "check does not detect entries removed from the end, or changes made with this installation's " +
  'signing key.'

// FOUR outcomes (X25): passed, failed, verifier too old, and an empty Manifest.
// "Passed" comes from the verdict and is never shown when the verdict does not say so.
export function summarizeVerdict(
  chain: ManifestChainVerdict,
  head: CaseManifestSnapshot['head']
): VerdictSummary {
  if (chain.unsupported) {
    // Worded from the verdict's own fields. verify-core's own describer sits
    // behind the renderer boundary the import-hygiene test guards.
    const { index, entryType, schemaVersionSeen, supportedSchemaVersion } = chain.unsupported
    const type = entryType ? `Entry type ${entryType}, ` : ''
    const seen =
      schemaVersionSeen === undefined
        ? 'no schema version stated'
        : `schema version ${schemaVersionSeen}`
    return {
      tone: 'unsupported',
      text: `Cannot check the Manifest. Entry ${index} was written by a newer version of Birdbrain.`,
      detail: `${type}${seen}. This version reads up to ${supportedSchemaVersion}.`
    }
  }
  if (!chain.valid) {
    const where = chain.brokenAt !== undefined ? ` at entry ${chain.brokenAt}` : ''
    return {
      tone: 'broken',
      text: `Manifest check failed${where}: ${chain.reason ?? 'no reason given'}`
    }
  }
  if (!head) return { tone: 'empty', text: 'No entries' }
  const count = head.index + 1
  return {
    tone: 'intact',
    text: `Manifest check passed, ${count.toLocaleString()} ${count === 1 ? 'entry' : 'entries'}`,
    detail: PASSED_DETAIL
  }
}

export function describeSigner(segment: ManifestSignerSegment): string {
  const { fromIndex, toIndex, source, fingerprint } = segment
  const range = fromIndex === toIndex ? `Entry ${fromIndex}` : `Entries ${fromIndex} to ${toIndex}`
  if (source === 'unsigned') return `${range}: not signed`
  const whose = source === 'local' ? "this installation's key" : 'a key from an imported Case'
  return `${range}: signed with ${whose}, ${fingerprint ? short(fingerprint) : 'which cannot be read'}`
}
