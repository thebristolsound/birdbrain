import { basename } from 'path'
import {
  resolveTrustedTimeFromEntries,
  buildTrustedTimeIndexFromEntries,
  receiptStampsFromEntries
} from '@shared/verify/trustedTime'
import type { ReceiptStampReport, TrustedTimeResult } from '@shared/verify/trustedTime'
import type { Exhibit } from '@shared/types'
import * as caseRepo from '@main/services/db/caseRepo'
import * as captureRepo from '@main/services/db/captureRepo'
import { getExhibit, listExhibits } from '@main/services/db/exhibitRepo'
import { readManifestSnapshot, readSharedCaseSnapshot } from '@main/services/manifest'
import type { ManifestSnapshot, SharedCaseSnapshot } from '@main/services/manifest'
import { defaultCaptureStore } from '@main/services/captureStore'
import type { CaptureStore } from '@main/services/captureStore'
import { logger } from '@main/services/logger'
import { ident } from '@main/services/logSafe'

export type { TrustedTimeResult }

// Manifest reading is owned by the Manifest module (readManifestSnapshot's
// lenient dialect); the resolution rule itself lives in verify-core
// (`@shared/verify/trustedTime`).

// The Content Hashes a chain records as its own Capture or Exhibit.
function recordedContentHashes(entries: Record<string, unknown>[]): Set<string> {
  const own = new Set<string>()
  for (const { type, contentHash } of entries) {
    if ((type === 'capture' || type === 'exhibit') && typeof contentHash === 'string') {
      own.add(contentHash)
    }
  }
  return own
}

// Who recorded a Content Hash, from its Exhibit rows: another member's
// installation id, null for this installation, undefined when no row names one
// author (no row, or rows naming different authors).
type AuthorOf = (contentHash: string) => string | null | undefined

function authorsOf(exhibits: readonly AuthoredExhibit[]): AuthorOf {
  const authors = new Map<string, string | null | undefined>()
  for (const { contentHash, authorInstallationId } of exhibits) {
    const known = authors.has(contentHash)
    const prior = authors.get(contentHash)
    authors.set(
      contentHash,
      known && prior !== authorInstallationId ? undefined : authorInstallationId
    )
  }
  return (contentHash) => authors.get(contentHash)
}

// Whether a chain key in the walk's result is `author`'s: a member chain is
// keyed by installation id, a lineage chain by `<sourceCaseId>/<installationId>`.
function chainOf(key: string, author: string): boolean {
  return key === author || key.endsWith(`/${author}`)
}

// The entries trusted time is resolved over (#1713): the local chain's, and in a
// Shared Case the `timestamp` entries of every other member and lineage chain
// the walk accepted. A member writes a stamp to its own chain, so another
// member's stamp is only in theirs; a chain the walk did not accept adds
// nothing. Only stamps are taken, so whether a hash is 'pending' or 'none'
// stays the local chain's answer. A hash the local chain records as its own
// Content takes no stamp from another chain: in-app resolution checks a
// token's structure, not its TSA signature, so another member's chain must not
// stand in for this installation's own stamp or stop the worker requesting it.
// For the same reason the first valid stamp is taken in this order: the local
// chain's; then, when the hash's Exhibit row names another member as author,
// that member's chain's; then those of any chain that records the hash in its
// own Capture or Exhibit entry; then the rest; walk order within each group.
// So when the row names an author whose chain holds a valid stamp, only a
// local stamp is shown ahead of it. When the row names no other member, or the
// author's chain holds no valid stamp, walk order picks among the other
// chains, and one that records the hash can still supply a forged token.
// A Duplicate observed nothing, so its entry does not make its bytes this
// installation's own Content: a copy of another member's Capture does not hide
// that Capture's stamp. The copy's own row names no other member, so the copy
// is not matched to the source's author: where a further member also stamped
// those bytes, it can show that member's stamp. A copy of this installation's
// Capture has the source's entry beside it on the local chain.
// `contentHash` narrows the read to one hash, skipping the walk for own Content.
function trustedTimeEntries(
  caseDir: string,
  authorOf: AuthorOf,
  contentHash?: string
): Record<string, unknown>[] {
  const manifest = readManifestSnapshot(caseDir)
  const own = recordedContentHashes(manifest.entries.filter((e) => e.method !== 'duplicate'))
  if (contentHash !== undefined && own.has(contentHash)) return manifest.entries
  const verification = sharedCaseVerification(caseDir, manifest)
  if (!verification) return manifest.entries
  const ranked: Record<string, unknown>[][] = [[], [], []]
  for (const [key, accepted] of verification.entries) {
    if (key === verification.localInstallationId) continue
    const recorded = recordedContentHashes(accepted)
    for (const entry of accepted) {
      if (entry.type !== 'timestamp') continue
      const { captureContentHash: hash } = entry
      if (own.has(hash)) continue
      const author = authorOf(hash)
      const rank = author && chainOf(key, author) ? 0 : recorded.has(hash) ? 1 : 2
      ranked[rank].push(entry)
    }
  }
  return [...manifest.entries, ...ranked.flat()]
}

// Case directories whose last walk failed, so a failure that persists is
// logged once rather than on every lookup; a walk that succeeds clears it.
const failedWalks = new Set<string>()

// The Shared Case walk, or none when reading or walking the other chains
// throws: the Case then resolves from the local chain alone, as before #1713,
// rather than the error reaching the startup rebuild and stopping the app from
// opening.
function sharedCaseVerification(
  caseDir: string,
  manifest: ManifestSnapshot
): SharedCaseSnapshot['verification'] {
  try {
    const { verification } = readSharedCaseSnapshot(caseDir, manifest)
    failedWalks.delete(caseDir)
    return verification
  } catch (err) {
    if (!failedWalks.has(caseDir)) {
      failedWalks.add(caseDir)
      logger.error(
        'trustedTime',
        'trustedTime.shared_case_walk_failed',
        { caseId: ident(basename(caseDir)) },
        err
      )
    }
    return undefined
  }
}

// Cases whose own chain could not be read last time, logged once each like `failedWalks`.
const unreadableChains = new Set<string>()

// Runs a read of one Case's own chain for a pass over every Case. A read that throws is logged
// against that Case and returns undefined, so the pass goes on to the others. The caller must
// leave the Case as it was: undefined says nothing about its stamps.
export function readCaseChain<T>(caseId: string, read: () => T): T | undefined {
  try {
    const result = read()
    unreadableChains.delete(caseId)
    return result
  } catch (err) {
    if (!unreadableChains.has(caseId)) {
      unreadableChains.add(caseId)
      logger.error(
        'trustedTime',
        'trustedTime.local_chain_unreadable',
        { caseId: ident(caseId) },
        err
      )
    }
    return undefined
  }
}

// Resolves the per-capture trusted-time axis from the Case's chains alone (so the DB mirror remains rebuildable).
/**
 * Resolves the trusted timestamp status for a content hash within a case.
 *
 * @param caseDir - The directory containing the case manifest
 * @param contentHash - The content hash to resolve trusted time for
 * @param authorInstallationId - The Exhibit row's recorded author: null for
 *   this installation, undefined when there is no row
 * @returns The trusted time result indicating the timestamp status
 */
export function resolveTrustedTime(
  caseDir: string,
  contentHash: string,
  authorInstallationId?: string | null
): TrustedTimeResult {
  const authorOf: AuthorOf = (hash) => (hash === contentHash ? authorInstallationId : undefined)
  return resolveTrustedTimeFromEntries(
    trustedTimeEntries(caseDir, authorOf, contentHash),
    contentHash
  )
}

export type AuthoredExhibit = Pick<Exhibit, 'contentHash' | 'authorInstallationId'>

// Resolves the trusted-time axis for EVERY capture in a case in a single manifest
// pass, keyed by contentHash. Use this to rebuild the DB mirror for a whole case
// — calling resolveTrustedTime() per capture would re-read and re-parse the
// manifest O(captures) times (quadratic on a large case). Captures whose hash is
/**
 * Builds a trusted-time lookup index for a case.
 *
 * @param caseDir - The case storage directory
 * @param exhibits - The Case's Exhibit rows, whose recorded authors pick the
 *   chain a remote stamp is preferred from
 * @returns A `Map` keyed by content hash, with `TrustedTimeResult` values. Content hashes absent from the map are implicitly `'none'`.
 */
export function buildTrustedTimeIndex(
  caseDir: string,
  exhibits: readonly AuthoredExhibit[] = []
): Map<string, TrustedTimeResult> {
  return buildTrustedTimeIndexFromEntries(trustedTimeEntries(caseDir, authorsOf(exhibits)))
}

// The receipt stamps of the local chain (#1515): each `merge` this
// installation wrote and the stamp over its Entry Hash, if any. The local
// chain alone, because a receipt stamp sits in the chain of the installation
// that wrote the `merge`; another member's chain says nothing about this
// one's receipts.
export function resolveReceiptStamps(caseDir: string): ReceiptStampReport {
  return receiptStampsFromEntries(readManifestSnapshot(caseDir).entries)
}

// The `merge` the retry loop owes a receipt stamp: the newest one after the
// local chain's last `import`, when no receipt stamp binds it. Entries before
// the last `import` are a source Case's history, by the rule the sync session
// and the Shared Case walk both apply, so a `merge` there is never pending.
// Only the newest counts: its Entry Hash covers every older `merge` through
// `prevHash`, so a stamp over it bounds them all, and one request replaces
// one per `merge` after an outage.
export function pendingReceiptStamp(
  caseDir: string
): { mergeIndex: number; entryHash: string } | null {
  const { entries } = readManifestSnapshot(caseDir)
  let lastImport = -1
  entries.forEach((entry, position) => {
    if (entry.type === 'import') lastImport = position
  })
  const { merges } = receiptStampsFromEntries(entries)
  const newest = merges.filter((merge) => merge.mergeIndex > lastImport).at(-1)
  if (!newest || newest.stamp) return null
  const { mergeIndex, entryHash } = newest
  return { mergeIndex, entryHash }
}

// Read-and-refresh for a single capture: resolves the authoritative trusted-time
// from the manifest and writes it through to the rebuildable DB mirror, returning
// the full result. This is the one place the "manifest is authoritative; the
// mirror is refreshed whenever it is read" rule lives for a single capture —
// callers (verify, the stamp guard) self-heal a stale mirror by calling this
// instead of re-implementing resolve + setCaptureTrustedTime. The manifest is
// read from the Case directory of the store the caller reads the Capture's
// files through.
export function reconcileCaptureTrustedTime(
  capture: {
    id: string
    caseId: string
    hash: string
  },
  store: CaptureStore = defaultCaptureStore
): TrustedTimeResult {
  const result = resolveTrustedTime(
    store.caseDir(capture.caseId),
    capture.hash,
    getExhibit(capture.id)?.authorInstallationId
  )
  captureRepo.setCaptureTrustedTime(capture.id, result.trustedTime)
  return result
}

// Read-and-refresh for every MHTML capture in every case: rebuilds the mirror
// column purely from the manifest, so the timestamp queue survives a lost/corrupt
// column (#120 AC). Builds a one-pass index per case (O(captures), not
// O(captures²)) before writing. Non-MHTML captures have no manifest entry and
// are skipped. The worker's start runs this, so a Case whose manifest cannot be
// read keeps the statuses it has and does not stop the app from opening. A
// database error still throws.
export function reconcileAllMirrors(store: CaptureStore = defaultCaptureStore): void {
  for (const { id } of caseRepo.listCases()) {
    const exhibits = listExhibits(id)
    const index = readCaseChain(id, () => buildTrustedTimeIndex(store.caseDir(id), exhibits))
    if (index) writeCaseMirrors(id, index)
  }
}

// The same refresh for one Case. A sync session runs it after new entries land, because another
// member's stamp can arrive in a later session than the Capture it stamps (#1811). It throws when
// the manifest cannot be read.
export function reconcileCaseMirrors(
  caseId: string,
  store: CaptureStore = defaultCaptureStore
): void {
  writeCaseMirrors(caseId, buildTrustedTimeIndex(store.caseDir(caseId), listExhibits(caseId)))
}

function writeCaseMirrors(caseId: string, index: Map<string, TrustedTimeResult>): void {
  for (const cap of captureRepo.listCaptures(caseId)) {
    if (cap.format !== 'mhtml') continue
    captureRepo.setCaptureTrustedTime(cap.id, index.get(cap.hash)?.trustedTime ?? 'none')
  }
}
