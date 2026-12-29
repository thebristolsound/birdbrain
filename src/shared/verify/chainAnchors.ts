import type { ManifestEntry } from '@shared/schemas'
import { receiptStampFor } from '@shared/verify/trustedTime'

// The coverage rule for anchored chains (verify-core, #586,
// docs/specs/2026-10-02-chain-head-anchoring-design.md). An anchor is a
// `timestamp` entry with `subject: 'entry'`: its RFC 3161 token attests the
// `entryHash` of an earlier entry of the same chain. Every `entryHash` covers
// its `prevHash`, so one token fixes that entry and every entry before it. The
// receipt stamp over a `merge` (#1515) is the same entry and counts the same.
//
// STRUCTURAL, like the content rule in trustedTime.ts: this reads a token's
// imprint and time, and `openssl ts -verify` in the Verify Runbook proves the
// authority's signature over them. Pure, over the entries of ONE chain that
// verified: an anchor in another member's chain says nothing about this one.

// An anchor that holds: its token attests the hash it names, and that hash is
// an earlier entry's.
export interface ChainAnchor {
  // Index of the anchor entry itself.
  index: number
  // Index and Entry Hash of the entry it names.
  anchoredIndex: number
  entryHash: string
  tsaName?: string
  // ISO 8601 of the time the token asserts, never the anchor entry's own.
  stampedAt: string
}

// An `entry` stamp that does not hold, and why: it names no earlier entry of
// the chain; or it names one and carries no token, or a token that does not
// parse or attests another hash.
export type UnheldAnchor =
  | { index: number; entryHash: string; reason: 'no-earlier-entry' }
  | {
      index: number
      entryHash: string
      anchoredIndex: number
      reason: 'no-token' | 'token-mismatch'
    }

// The earliest time an entry is covered at, and the anchor that says so.
export type AnchorCover = Pick<ChainAnchor, 'tsaName' | 'stampedAt'> & { anchorIndex: number }

// Entries `recordIndex` to `lastIndex` were written with timestamping off,
// starting at the `timestamping` entry that says so. That is the operator's
// statement; `coverage` says whether an anchor fixes the record.
export interface TimestampingOffSpan {
  recordIndex: number
  lastIndex: number
}

export interface ChainAnchorReport {
  // Both lists in chain order. Every `entry` stamp is in exactly one of them.
  anchors: ChainAnchor[]
  unheld: UnheldAnchor[]
  // The newest entry an anchor that holds names. Absent when none holds.
  newestAnchoredIndex?: number
  // How many entries no anchor covers, `entry` stamps left out: those need no
  // covering of their own. The count alone: whether such entries await an
  // anchor or never will is not something this rule can say.
  uncoveredCount: number
  offSpans: TimestampingOffSpan[]
  // By index, for every covered entry, `entry` stamps included.
  coverage: Map<number, AnchorCover>
}

type EntryStamp = Extract<ManifestEntry, { type: 'timestamp' }>

function isEntryStamp(entry: ManifestEntry): entry is EntryStamp {
  return entry.type === 'timestamp' && entry.subject === 'entry'
}

function readStamp(
  stamp: EntryStamp,
  earlier: ReadonlyMap<string, number>
): ChainAnchor | UnheldAnchor {
  const { index, captureContentHash: entryHash, tsaToken } = stamp
  const anchoredIndex = earlier.get(entryHash)
  if (anchoredIndex === undefined) return { index, entryHash, reason: 'no-earlier-entry' }
  if (tsaToken === undefined) return { index, entryHash, anchoredIndex, reason: 'no-token' }
  const attested = receiptStampFor(stamp, entryHash)
  if (!attested) return { index, entryHash, anchoredIndex, reason: 'token-mismatch' }
  const { tsaName, stampedAt } = attested
  return { index, anchoredIndex, entryHash, tsaName, stampedAt }
}

// A chain with no `timestamping` entry reads as on, and so does the part of a
// chain from an `import` on: a record speaks for the installation that wrote
// it, and the one that imported the Case writes the entries from there on.
function offSpansOf(entries: readonly ManifestEntry[]): TimestampingOffSpan[] {
  const spans: TimestampingOffSpan[] = []
  let open: TimestampingOffSpan | undefined
  for (const entry of entries) {
    if (entry.type === 'import' || (entry.type === 'timestamping' && entry.enabled)) {
      open = undefined
    } else if (open) {
      open.lastIndex = entry.index
    } else if (entry.type === 'timestamping') {
      open = { recordIndex: entry.index, lastIndex: entry.index }
      spans.push(open)
    }
  }
  return spans
}

// The earliest token time wins, whatever the order of the anchors, because an
// entry existed by the earliest time any anchor over it asserts. The times are
// `toISOString` text, which sorts as time does.
function coverageOf(
  entries: readonly ManifestEntry[],
  anchors: readonly ChainAnchor[]
): Map<number, AnchorCover> {
  const earliestOver = new Map<number, AnchorCover>()
  for (const { index: anchorIndex, anchoredIndex, tsaName, stampedAt } of anchors) {
    const known = earliestOver.get(anchoredIndex)
    if (!known || stampedAt < known.stampedAt) {
      earliestOver.set(anchoredIndex, { anchorIndex, tsaName, stampedAt })
    }
  }
  const coverage = new Map<number, AnchorCover>()
  let cover: AnchorCover | undefined
  for (const { index } of [...entries].reverse()) {
    const here = earliestOver.get(index)
    if (here && (!cover || here.stampedAt < cover.stampedAt)) cover = here
    if (cover) coverage.set(index, cover)
  }
  return coverage
}

/**
 * Applies the coverage rule over one verified chain's entries.
 *
 * @returns The anchors that hold and the stamps that do not, the newest entry
 *   an anchor names, how many entries none covers, the spans written with
 *   timestamping off, and the earliest covering time of each covered entry.
 */
export function chainAnchorsFromEntries(entries: readonly ManifestEntry[]): ChainAnchorReport {
  const anchors: ChainAnchor[] = []
  const unheld: UnheldAnchor[] = []
  const earlier = new Map<string, number>()
  let newestAnchoredIndex: number | undefined
  for (const entry of entries) {
    if (isEntryStamp(entry)) {
      const read = readStamp(entry, earlier)
      if ('reason' in read) {
        unheld.push(read)
      } else {
        anchors.push(read)
        newestAnchoredIndex = Math.max(newestAnchoredIndex ?? 0, read.anchoredIndex)
      }
    }
    earlier.set(entry.entryHash, entry.index)
  }
  const coverage = coverageOf(entries, anchors)
  return {
    anchors,
    unheld,
    ...(newestAnchoredIndex === undefined ? {} : { newestAnchoredIndex }),
    uncoveredCount: entries.filter((entry) => !isEntryStamp(entry) && !coverage.has(entry.index))
      .length,
    offSpans: offSpansOf(entries),
    coverage
  }
}
