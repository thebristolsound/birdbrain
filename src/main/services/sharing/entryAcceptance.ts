import { ManifestEntrySchema, type ManifestEntry } from '@shared/schemas'
import { verifyManifestChainText, type ChainVerifyResult } from '@shared/verify'
import type { CaseMember } from '@shared/types'
import { appendMemberChainLines, readEntries, readMemberChainText } from '@main/services/manifest'

// Acceptance of another member's chain entries (docs/specs/2026-09-19-
// collaborative-cases-design.md, "Sync session" step 3). A received segment
// is appended to `manifest.<installationId>.jsonl` only when the stored chain
// plus the segment verifies as one chain under the key that member's
// `member-add` carries, and only when the segment starts exactly where the
// stored chain ends. Nothing a peer sends is trusted: the verify-core walk
// decides, line by line, and a segment that fails is dropped whole.
//
// An entry from a newer Birdbrain is not a forgery (X25). verifyManifestChainText
// reports it as `unsupported` once the entry and every one before it sit where
// the chain says and hash to what they claim, and the member's key vouches for
// it: by its signature, or through a later `import` when the entry sits in
// history the member imported (#1199). The lines before it are appended when
// they stand on their own: they verify under the member's key, and this replica
// stores them (unstorableEntry). Imported history does not without its
// `import`, which is the unreadable entry or comes after it: signed lines fail
// the first test, and unsigned ones, which carry no key, fail the second by
// naming the source Case. Then nothing is appended. The chain stops there, and
// the session records `newer-version`; after an upgrade the next session asks
// again from the stored head and the chain resumes.

export interface ChainHeadRef {
  index: number
  entryHash: string
}

export type EntryAcceptance =
  // `lines` are the chain lines appended, one entry each, verified under the
  // member's key: what the caller may read entries from.
  | { outcome: 'accepted'; appended: number; head: ChainHeadRef | null; lines: string[] }
  // The segment did not start at the stored head. Nothing is appended; the
  // peer and this replica disagree about the chain, which is a peer fault.
  | { outcome: 'not-contiguous'; storedCount: number }
  // The chain plus the segment failed verification at `index`. Nothing is
  // appended.
  | { outcome: 'rejected'; index: number; reason: string }
  // The entry at `index` is from a newer schema than this build reads. The
  // lines before it were appended if they stand without it, and none was
  // otherwise. `head` is the last line stored.
  | {
      outcome: 'newer-version'
      appended: number
      index: number
      reason: string
      head: ChainHeadRef | null
      lines: string[]
    }

export interface AcceptEntrySegmentParams {
  caseDir: string
  caseId: string
  member: CaseMember
  fromIndex: number
  lines: string[]
}

export function nonEmptyLines(text: string): string[] {
  return text.split('\n').filter((line) => line.trim().length > 0)
}

// The entries a stored member chain holds. Every line was verified under the
// member's key before it was stored, so every line parses; one that does not
// is skipped rather than trusted.
export function storedEntries(jsonl: Buffer): ManifestEntry[] {
  return readEntries(jsonl.toString('utf-8')).flatMap((raw) => {
    const parsed = ManifestEntrySchema.safeParse(raw)
    return parsed.success ? [parsed.data] : []
  })
}

// One page of chain lines under `maxBytes`: lines are taken in order until
// the next would cross the budget, and the first line always, so a page
// always carries something and a chain of any length is served in pages.
export function linesWithinBytes(lines: string[], maxBytes: number): string[] {
  const page: string[] = []
  let bytes = 0
  for (const line of lines) {
    const size = Buffer.byteLength(line, 'utf-8') + 1
    if (page.length > 0 && bytes + size > maxBytes) break
    page.push(line)
    bytes += size
  }
  return page
}

function headOf(lines: string[]): ChainHeadRef | null {
  const last = lines.at(-1)
  if (last === undefined) return null
  const { index, entryHash } = JSON.parse(last) as { index: number; entryHash: string }
  return { index, entryHash }
}

// The form of every Capture and Exhibit id this app writes into a `capture`
// or `exhibit` entry: crypto.randomUUID()'s lowercase 8-4-4-4-12 hex (ingest
// and duplicate in captureLifecycle.ts, the Staging Pool's commit in
// staging.ts). The file and apply steps build a Capture's paths from its id,
// so an id in any other form could name a file that is not its own: a
// separator or `..` climbs out of its segment, and on a filesystem that
// ignores case an upper-case copy of an id names the same file.
const EXHIBIT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export function isExhibitId(id: string): boolean {
  return EXHIBIT_ID.test(id)
}

export interface UnstorableEntry {
  index: number
  reason: string
}

// The first entry of the chain's current segment this replica does not
// store, and why: one that names another Case, the rule the Shared Case walk
// applies (sharedCase.ts), or a `capture` or `exhibit` entry whose id is not
// one this app writes (isExhibitId). Entries before the last `import` are a
// source Case's history: they carry its id by design, and neither the file
// step nor the apply step reads them. A chain is refused on this only when
// held whole (session.ts), never over one page: the `import` that makes a
// source Case's history legitimate may arrive on a later page, and a page
// judged alone would refuse that history at its first line. acceptEntrySegment
// also asks it, to leave lines unstored rather than to refuse them.
export function unstorableEntry(
  entries: ManifestEntry[],
  caseId: string
): UnstorableEntry | undefined {
  const lastImport = entries.reduce((at, e) => (e.type === 'import' ? e.index : at), 0)
  for (const entry of entries) {
    if (entry.index < lastImport) continue
    const { index } = entry
    if (entry.caseId !== caseId) {
      return { index, reason: `names Case ${entry.caseId}, this Case is ${caseId}` }
    }
    const id =
      entry.type === 'capture' ? entry.captureId : entry.type === 'exhibit' ? entry.exhibitId : null
    if (id !== null && !isExhibitId(id)) {
      const reason = `names ${entry.type} id ${JSON.stringify(id)}, which is not an id this app writes`
      return { index, reason }
    }
  }
  return undefined
}

export function acceptEntrySegment(params: AcceptEntrySegmentParams): EntryAcceptance {
  const { caseDir, caseId, member, fromIndex, lines } = params
  const stored = nonEmptyLines(readMemberChainText(caseDir, member.installationId))
  if (fromIndex !== stored.length) return { outcome: 'not-contiguous', storedCount: stored.length }
  // What the peer sent is split into chain lines first: the verifier reads
  // the segment by newline, so a wire line holding two entries or a blank
  // would otherwise be counted as one entry, and every count here and in
  // the session would drift from the file.
  const segment = lines.flatMap((line) => nonEmptyLines(line))
  if (segment.length === 0) {
    return { outcome: 'accepted', appended: 0, head: headOf(stored), lines: [] }
  }

  const candidate = [...stored, ...segment]
  const verify = (chain: string[]): ChainVerifyResult =>
    verifyManifestChainText(chain.join('\n') + '\n', { publicKeyPem: member.publicKeyPem })
  const result = verify(candidate)

  // The chain to store: all of the candidate, or everything before the entry
  // this build cannot read when that stands on its own. Every later walk over
  // the stored chain has only these lines and the member's key to go by.
  let verified: string[]
  if (result.valid) {
    verified = candidate
  } else if (result.unsupported) {
    const before = candidate.slice(0, result.unsupported.index)
    const entries = storedEntries(Buffer.from(before.join('\n')))
    const standsAlone = verify(before).valid && !unstorableEntry(entries, caseId)
    verified = standsAlone ? before : stored
  } else {
    return {
      outcome: 'rejected',
      index: result.brokenAt ?? stored.length,
      reason: result.reason ?? 'chain did not verify'
    }
  }

  const toAppend = verified.slice(stored.length)
  appendMemberChainLines(caseDir, member.installationId, toAppend)
  const head = headOf(verified)
  if (result.unsupported) {
    return {
      outcome: 'newer-version',
      appended: toAppend.length,
      index: result.unsupported.index,
      reason: result.reason ?? 'entry from a newer schema',
      head,
      lines: toAppend
    }
  }
  return { outcome: 'accepted', appended: toAppend.length, head, lines: toAppend }
}
