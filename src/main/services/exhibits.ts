import { createHash, createPublicKey } from 'crypto'
import { createReadStream } from 'fs'
import { open, realpath, stat } from 'fs/promises'
import { isAbsolute, relative, sep } from 'path'
import { MAX_SCREENSHOT_SIZE } from '@shared/constants'
import type { StoredImageRefusal, StoredImageResult } from '@shared/ipc'
import { ManifestEntrySchema } from '@shared/schemas'
import type { ManifestEntry } from '@shared/schemas'
import { getExhibit, listExhibits } from '@main/services/db/exhibitRepo'
import { exhibitCitationResolver, exhibitCitationRule } from '@main/services/db/caseMemberRepo'
import {
  listDerivedFilesForCase,
  listDerivedFilesForExhibit
} from '@main/services/db/derivedFileRepo'
import { getStagingFile, listStagingFiles } from '@main/services/db/stagingRepo'
import {
  authorChainOf,
  readCaseChains,
  readManifestSnapshot,
  verifyManifestChainText,
  type AuthorChain,
  type CaseChains,
  type ChainVerifyResult
} from '@main/services/manifest'
import { getPublicKeyPem } from '@main/services/signingKey'
import { readPackageFile } from '@main/services/packageFile'
import { awaitingRenumber, hasRenumberEntry } from '@main/services/exhibitNumbering'
import { trimmedOperatorName } from '@main/services/operatorName'
import { defaultCaptureStore, type CaptureStore } from '@main/services/captureStore'
import { entryDescribesRow, rowDescriber, verifyCapture } from '@main/services/captureLifecycle'
import {
  bindDerivedFile,
  describeRepeatedExhibitNumber,
  findRepeatedExhibitNumbers,
  matchDerivationEntries,
  type DerivationEntryFacts
} from '@shared/verify'
import type {
  CaseInventory,
  DerivedFileVerification,
  Exhibit,
  ExhibitIntegrityException,
  ExhibitVerification,
  InventoryDerivedFileRow,
  InventoryExhibitRow,
  InventoryRow,
  InventoryStagedRow
} from '@shared/types'
import type {
  CaseManifestSnapshot,
  ManifestChainVerdict,
  ManifestSignerSegment,
  ManifestSnapshotEntry
} from '@shared/manifestSnapshot'

// The Exhibit model's main-process read paths (X36, X37). Everything the Data
// screen will render about what a Case holds and whether the chain covers it is
// computed here: the renderer never computes chain state.

// Every Exhibit, Derived File and pooled file a Case holds, as ONE list with a
// discriminator (X16, ADR-0024). Two lists would let a consumer render the
// anchored half and silently omit the pool, which is the exact confusion the
// "not anchored" label exists to prevent.
//
// `operatorName` is the trimmed name the backfill would sign under. The MCP server never loads
// settings, so it passes the name it reads from the data folder itself (`readOperatorName`).
export function getCaseInventory(
  caseId: string,
  store: CaptureStore = defaultCaptureStore,
  operatorName: string = trimmedOperatorName()
): CaseInventory {
  const rows: InventoryRow[] = []
  const cite = exhibitCitationResolver(caseId, 'app')
  const exhibits = listExhibits(caseId)
  const unsignable = unsignableNumbers(exhibits, store.caseDir(caseId), operatorName)

  for (const exhibit of exhibits) {
    const row: InventoryExhibitRow = {
      rowType: 'anchored',
      entity: 'exhibit',
      id: exhibit.id,
      caseId: exhibit.caseId,
      kind: exhibit.kind,
      origin: exhibit.origin,
      exhibitNumber: exhibit.exhibitNumber,
      citation: cite(exhibit),
      name: exhibit.name,
      contentHash: exhibit.contentHash,
      path: exhibit.path,
      sizeBytes: exhibit.sizeBytes,
      committedAt: exhibit.committedAt,
      manifestSeq: exhibit.manifestSeq,
      anchored: exhibit.manifestSeq !== null,
      exists: store.existsRelative(exhibit.path),
      ...(unsignable.has(exhibit.id) ? { unnumberedReason: 'operator_name_required' } : {})
    }
    rows.push(row)
  }

  for (const derived of listDerivedFilesForCase(caseId)) {
    const row: InventoryDerivedFileRow = {
      rowType: 'anchored',
      entity: 'derived-file',
      id: derived.id,
      caseId,
      parentExhibitId: derived.exhibitId,
      derivation: derived.derivation,
      toolVersion: derived.toolVersion,
      // A Derived File has no recorded display name of its own: it is cited by
      // its parent and its derivation (X31), so that pair IS the name.
      name: derived.derivation,
      contentHash: derived.contentHash,
      path: derived.path,
      sizeBytes: null,
      createdAt: derived.createdAt,
      manifestSeq: derived.manifestSeq,
      anchored: derived.manifestSeq !== null,
      exists: store.existsRelative(derived.path)
    }
    rows.push(row)
  }

  for (const staged of listStagingFiles(caseId)) {
    const row: InventoryStagedRow = {
      rowType: 'staged',
      entity: 'staged-file',
      id: staged.id,
      caseId: staged.caseId,
      kind: staged.kind,
      origin: staged.origin,
      name: staged.name,
      contentHash: staged.contentHash,
      path: staged.path,
      sizeBytes: staged.sizeBytes,
      arrivedAt: staged.arrivedAt,
      sourceUrl: staged.sourceUrl,
      exists: store.existsRelative(staged.path)
    }
    rows.push(row)
  }

  return { caseId, rows }
}

// The Exhibits still waiting on the `renumber` entry while no operator name is
// set, so the backfill cannot sign it (X47). Derived from the chain and the
// setting at read time, so nothing records the skip.
function unsignableNumbers(
  exhibits: Exhibit[],
  caseDir: string,
  operatorName: string
): Set<string> {
  if (operatorName || exhibits.length === 0) return new Set()
  const { entries } = readManifestSnapshot(caseDir)
  if (hasRenumberEntry(entries)) return new Set()
  return new Set(awaitingRenumber(exhibits, entries).map(({ id }) => id))
}

// SHA-256 of a PEM public key's DER SubjectPublicKeyInfo. Fingerprinting the
// key material rather than the PEM text means the same key reported through two
// encodings fingerprints the same. Null on an unparseable key: a segment with
// no readable signer is stated as such, never attributed to the local key by
// default.
function fingerprintPem(pem: string): string | null {
  try {
    const der = createPublicKey(pem).export({ type: 'spki', format: 'der' })
    return createHash('sha256').update(der).digest('hex')
  } catch {
    return null
  }
}

// Cuts the schema-1 entries out of a stretch `signerSegments` gave one key. They
// were written before Birdbrain signed entries and verify-core checks no
// signature on them, so naming that key would state a signer nobody verified
// (#2593). The schema version decides, not the `signature` field: a v1 entry
// that carries one passes verify-core unchecked. A line that did not parse
// keeps the stretch's key.
function splitUnsigned(
  entries: ManifestSnapshotEntry[],
  stretch: ManifestSignerSegment
): ManifestSignerSegment[] {
  const parts: ManifestSignerSegment[] = []
  for (let index = stretch.fromIndex; index <= stretch.toIndex; index++) {
    const line = entries[index]
    const unsigned = line.parsed && line.entry.schemaVersion === 1
    const last = parts.at(-1)
    if (last && (last.source === 'unsigned') === unsigned) {
      last.toIndex = index
    } else if (unsigned) {
      parts.push({ fromIndex: index, toIndex: index, fingerprint: null, source: 'unsigned' })
    } else {
      parts.push({ ...stretch, fromIndex: index, toIndex: index })
    }
  }
  return parts
}

// One signer segment per stretch of chain verified under one key (X36), and one
// per stretch of entries that carry no verified signature (`splitUnsigned`).
//
// The segmentation mirrors verify-core's key rule exactly: an `import` entry's
// embedded key covers everything strictly BEFORE it, and the entries after the
// last boundary verify under the local key. A fully signed Case that arrived by
// archive import therefore yields two segments, and a multi-hop A -> B -> C
// import yields three. Reporting one unspecified signer for such a chain would
// describe it wrongly, which is why this is never a single field.
//
// Call this ONLY on a chain that verified. The boundaries come out of `import`
// entries' `sourcePublicKeyPem`, and on a chain that did not verify those lines
// are unverified input — verify-core's own invariant is that nothing an
// unverified line says may influence a verdict, and custody attribution is what
// a reader takes off this. `getManifestSnapshot` holds that gate.
export function signerSegments(
  entries: ManifestSnapshotEntry[],
  localPem: string
): ManifestSignerSegment[] {
  const total = entries.length
  if (total === 0) return []

  const boundaries: Array<{ index: number; pem: string }> = []
  for (const entry of entries) {
    if (entry.parsed && entry.entry.type === 'import') {
      boundaries.push({ index: entry.index, pem: entry.entry.sourcePublicKeyPem })
    }
  }

  const segments: ManifestSignerSegment[] = []
  let from = 0
  for (const boundary of boundaries) {
    // The boundary entry itself is signed by the IMPORTING installation, so it
    // belongs to the segment AFTER it, not to the one its key closes.
    if (boundary.index > from) {
      segments.push({
        fromIndex: from,
        toIndex: boundary.index - 1,
        fingerprint: fingerprintPem(boundary.pem),
        source: 'embedded'
      })
    }
    from = boundary.index
  }
  if (from <= total - 1) {
    segments.push({
      fromIndex: from,
      toIndex: total - 1,
      fingerprint: fingerprintPem(localPem),
      source: 'local'
    })
  }
  return segments.flatMap((segment) => splitUnsigned(entries, segment))
}

function parseEntries(raw: Record<string, unknown>[]): ManifestSnapshotEntry[] {
  return raw.map((line, index) => {
    const result = ManifestEntrySchema.safeParse(line)
    if (result.success) {
      const entry: ManifestEntry = result.data
      return { index, parsed: true, entry }
    }
    // Named, not dropped. A line this build cannot type is often a line from a
    // newer schema, which the chain verdict below reports as "verifier too
    // old" — the reader needs the position to line the two up.
    return { index, parsed: false, reason: 'Entry does not match the manifest schema' }
  })
}

function toVerdict(chain: ChainVerifyResult): ManifestChainVerdict {
  return {
    valid: chain.valid,
    ...(chain.brokenAt !== undefined ? { brokenAt: chain.brokenAt } : {}),
    ...(chain.reason !== undefined ? { reason: chain.reason } : {}),
    ...(chain.unsupported !== undefined ? { unsupported: chain.unsupported } : {})
  }
}

// The Case's manifest as the Data screen reads it (X36): typed entries, the
// chain verdict, and one signer fingerprint per signing
// segment. The verdict is passed through whole — including `unsupported`, which
// a caller MUST render as its own outcome and never as tampering (X25).
export function getManifestSnapshot(
  caseId: string,
  store: CaptureStore = defaultCaptureStore
): CaseManifestSnapshot {
  const caseDir = store.caseDir(caseId)
  // ONE read, shared by the typed entries, the verdict and the head reference.
  // `readManifestSnapshot`'s contract says a caller needing more than one of
  // these takes a single snapshot: a second read could see an append the first
  // did not, and the three halves of this payload would then describe
  // different manifest states.
  const snapshot = readManifestSnapshot(caseDir)
  const entries = parseEntries(snapshot.entries)
  const chain = verifyManifestChainText(snapshot.jsonl.toString('utf-8'), {
    publicKeyPem: getPublicKeyPem()
  })
  return {
    caseId,
    entries,
    chain: toVerdict(chain),
    // No segments off a chain that did not verify: the keys they would be built
    // from are unverified lines, and a reader attributing custody to them would
    // be taking a forger's word for who signed what. The verdict says why.
    signers: chain.valid ? signerSegments(entries, getPublicKeyPem()) : [],
    head: snapshot.head,
    citationRule: exhibitCitationRule(caseId, 'app')
  }
}

async function hashFile(path: string): Promise<string> {
  const hasher = createHash('sha256')
  await new Promise<void>((resolve, reject) => {
    const rs = createReadStream(path)
    rs.on('data', (chunk) => hasher.update(chunk))
    rs.on('end', () => resolve())
    rs.on('error', reject)
  })
  return hasher.digest('hex')
}

// The verified line at `index`, or undefined when the chain did not verify or
// the line is not one this build can type. Reading the raw snapshot is safe
// only AFTER the chain verified: every line up to the head is then covered by
// the signatures, and an unparsed line is one from a newer schema.
function verifiedEntryAt(
  entries: Record<string, unknown>[],
  chain: ChainVerifyResult,
  index: number | null
): ManifestEntry | undefined {
  if (!chain.valid || index === null) return undefined
  const line = entries[index]
  if (!line) return undefined
  const parsed = ManifestEntrySchema.safeParse(line)
  return parsed.success ? parsed.data : undefined
}

// Every `derivation` entry in the snapshot, read leniently — schema shape only,
// no chain verdict. NOTHING read here is treated as evidence: it answers the
// narrower question "does a line naming this file exist at all", the same
// question `priorDerivations` in exhibitBackfill.ts and `hasRenumberEntry` ask
// of a chain that may be broken. What vouches for bytes is the verified set
// below.
function readDerivations(entries: Record<string, unknown>[]): DerivationEntryFacts[] {
  const facts: DerivationEntryFacts[] = []
  for (const line of entries) {
    const parsed = ManifestEntrySchema.safeParse(line)
    if (!parsed.success || parsed.data.type !== 'derivation') continue
    const { caseId, parentExhibitId, outputPath, outputHash } = parsed.data
    facts.push({ caseId, parentExhibitId, outputPath, outputHash })
  }
  return facts
}

// The check of one Derived File once its bytes were hashed. `path` is the stored file to hash, or
// null when the outcome does not depend on it; `settle` takes the hash, or null when the file
// could not be read.
interface DerivedFileCheck {
  path: string | null
  settle: (computed: string | null) => DerivedFileVerification
}

// One check per Derived File (X37). The recorded hash is compared against
// the `derivation` entry the chain vouches for, never against the row alone:
// the row is a mirror written in the same seam, and a mirror is what #234
// showed cannot vouch for bytes. An unanchored file (X34) is reported as such.
//
// Which entry vouches is decided by `bindDerivedFile` (#1156, D7) — the same
// predicate the standalone package verifier uses, so the app and the verifier
// cannot disagree about the same bytes. It replaces a lookup by the row's
// manifest index alone, which was the advisory left open on PR #1469: an index
// says where an entry sits, never that the entry is about this file.
function derivedFileChecks(
  exhibit: Exhibit,
  chains: CaseChains,
  author: AuthorChain,
  describes: ReturnType<typeof rowDescriber>
): DerivedFileCheck[] {
  // Two sets, because "the chain has no entry for this file" and "the chain has
  // one but does not verify" are different findings. Binding uses the verified
  // set — empty on a broken chain, since an unverified line is a forger's word
  // — and the lenient set decides only which of the two the caller is told.
  // Another member's Exhibit can be derived from by its author or here, so
  // both chains answer for its Derived Files (#1511).
  const sources = author === chains.own ? [author] : [author, chains.own]
  const present = sources.flatMap((source) => readDerivations(source.entries))
  const entries = sources.flatMap((source) =>
    source.chain.valid ? readDerivations(source.entries) : []
  )
  // The entry names the parent through the Case's custody records rather than
  // by bare id equality, the same resolution `verifyExhibit` gives an Exhibit:
  // an archive import keeps the source's id on the entry and only the anchored
  // id map may reconcile the two. Every file is matched against every entry,
  // so `describes` reads the maps once per pass, not once per pair (#1017).
  const parentMatches = (entry: DerivationEntryFacts): boolean =>
    describes({ caseId: entry.caseId, rowId: entry.parentExhibitId }, exhibit)

  return listDerivedFilesForExhibit(exhibit.id).map((file) => {
    const base = { derivedFileId: file.id, derivation: file.derivation }
    const claim = { parentExhibitId: exhibit.id, storedPath: file.path }

    // The entry question FIRST, and independently of whether the bytes can be
    // read. Hashing first and returning `missing` on a read error — which this
    // did — skipped the binding entirely, so a file no entry names came back
    // as anchored-but-unreadable and every document downstream said the chain
    // anchored it. Whether an entry exists is not a fact about the bytes.
    if (matchDerivationEntries(claim, entries, { parentMatches }).length === 0) {
      const named = matchDerivationEntries(claim, present, { parentMatches }).length > 0
      const unverified: DerivedFileVerification = {
        ...base,
        status: 'unverified',
        unanchoredCause: named ? 'chain-unverified' : 'no-entry',
        reason: named
          ? 'The manifest names this derived file, but the chain does not verify'
          : file.manifestSeq === null
            ? 'No manifest entry anchors this derived file'
            : 'Derived file is not anchored in the verified chain'
      }
      return { path: null, settle: () => unverified }
    }

    // Past this point the verified chain carries an entry for this file, so
    // `missing` can only mean "anchored, and the stored bytes could not be
    // read" — which is what every caller of that status now relies on.
    const settle = (computed: string | null): DerivedFileVerification => {
      if (computed === null) {
        return { ...base, status: 'missing', reason: 'Derived file unreadable' }
      }
      const bound = bindDerivedFile({ ...claim, computedHash: computed }, entries, {
        parentMatches
      })
      // Unreachable: the same match ran above. Reported rather than assumed away.
      return bound.status === 'unanchored'
        ? { ...base, status: 'unverified', unanchoredCause: 'no-entry', reason: bound.reason }
        : { ...base, status: bound.status }
    }
    return { path: file.path, settle }
  })
}

async function verifyDerivedFiles(
  exhibit: Exhibit,
  store: CaptureStore,
  chains: CaseChains,
  author: AuthorChain
): Promise<DerivedFileVerification[]> {
  const describes = rowDescriber(store.caseDir(exhibit.caseId), chains.own)
  const results: DerivedFileVerification[] = []
  for (const { path, settle } of derivedFileChecks(exhibit, chains, author, describes)) {
    const hash = path === null ? null : hashFile(store.resolveAbsolute(path)).catch(() => null)
    results.push(settle(await hash))
  }
  return results
}

// The SHA-256 of a stored file, or null when it cannot be read.
function storedHash(path: string, store: CaptureStore): string | null {
  try {
    return readPackageFile(store.resolveAbsolute(path)).sha256
  } catch {
    return null
  }
}

/**
 * Every Derived File of these Exhibits, or of all a Case holds, verified in ONE pass (X37): one
 * manifest read and one chain verification for the whole Case, keyed by parent Exhibit.
 * The export path needs an outcome per Derived File across every kind, and
 * calling `verifyExhibit` per Exhibit to get it would re-read and re-verify the
 * chain once per Exhibit — and could resolve two Exhibits against two different
 * reads of a manifest the timestamp worker appends to.
 *
 * Synchronous, so an export can call it in the turn of its final snapshot (#2299). `hashOf` gives
 * the hash of a stored file, or null for one that cannot be read; an export passes the read whose
 * bytes it packages.
 */
export function verifyCaseDerivedFiles(
  caseId: string,
  exhibits: readonly Exhibit[] = listExhibits(caseId),
  store: CaptureStore = defaultCaptureStore,
  hashOf: (path: string) => string | null = (path) => storedHash(path, store),
  chains: CaseChains = readCaseChains(store.caseDir(caseId))
): Map<string, DerivedFileVerification[]> {
  const byExhibitId = new Map<string, DerivedFileVerification[]>()
  const describes = rowDescriber(store.caseDir(caseId), chains.own)
  for (const exhibit of exhibits) {
    const author = authorChain(chains, exhibit)
    const results = derivedFileChecks(exhibit, chains, author, describes).map(({ path, settle }) =>
      settle(path === null ? null : hashOf(path))
    )
    if (results.length > 0) byExhibitId.set(exhibit.id, results)
  }
  return byExhibitId
}

// The chain an Exhibit's author signed, which alone can vouch for its bytes.
export function authorChain(chains: CaseChains, exhibit: Exhibit): AuthorChain {
  const { authorInstallationId, manifestSeq, contentHash } = exhibit
  return authorChainOf(chains, { authorInstallationId, manifestIndex: manifestSeq, contentHash })
}

// The id an Exhibit's own `capture` or `exhibit` entry carries, which differs
// from the row's when an archive import renamed the row. The rename is accepted
// only through `entryDescribesRow`; any other row keeps its own id.
function signedExhibitId(exhibit: Exhibit, author: AuthorChain, caseDir: string): string {
  const entry = verifiedEntryAt(author.entries, author.chain, exhibit.manifestSeq)
  if (!entry || (entry.type !== 'capture' && entry.type !== 'exhibit')) return exhibit.id
  const rowId = entry.type === 'capture' ? entry.captureId : entry.exhibitId
  if (rowId === exhibit.id) return exhibit.id
  return entryDescribesRow({ caseId: entry.caseId, rowId }, exhibit, author, caseDir)
    ? rowId
    : exhibit.id
}

// X48: the numbers the author's chain assigns to this Exhibit and to another
// one as well. Read only off a chain that verified, since a line that does not
// verify is not the author's assignment. Matched by the row's id, which a
// renumber appended after an import names, or by the id the Exhibit's own entry
// carries (#1278), and reported under the chain's ids.
function numberExceptions(
  exhibit: Exhibit,
  author: AuthorChain,
  caseDir: string
): ExhibitIntegrityException[] {
  if (!author.chain.valid) return []
  const repeats = findRepeatedExhibitNumbers(author.entries)
  if (repeats.length === 0) return []
  const signedId = signedExhibitId(exhibit, author, caseDir)
  return repeats
    .filter(({ exhibitIds }) => exhibitIds.includes(exhibit.id) || exhibitIds.includes(signedId))
    .map((repeat) => ({
      category: 'repeated-exhibit-number',
      exhibitNumber: repeat.exhibitNumber,
      exhibitIds: repeat.exhibitIds,
      reason: describeRepeatedExhibitNumber(repeat)
    }))
}

export type ExhibitBinding =
  | { status: 'bound'; entry: Extract<ManifestEntry, { type: 'exhibit' }> }
  | { status: 'unsupported' | 'chain-broken'; reason: string | undefined }

// The `exhibit` entry that vouches for a row, on the chain its author signed, for `verifyExhibit`
// and for a reader that needs the signed size and Content Hash rather than the row's (#2299). A
// chain this build cannot read is `unsupported` (X25), never a broken one.
export function bindExhibitEntry(
  exhibit: Exhibit,
  caseDir: string,
  author: AuthorChain = authorChain(readCaseChains(caseDir), exhibit)
): ExhibitBinding {
  const { chain } = author
  if (chain.unsupported) {
    return {
      status: 'unsupported',
      reason: 'Manifest holds an entry from a newer schema; this verifier is too old to read it'
    }
  }
  if (!chain.valid) return { status: 'chain-broken', reason: chain.reason }
  const entry = verifiedEntryAt(author.entries, chain, exhibit.manifestSeq)
  // The entry names the row through the case's custody records, not by bare id
  // equality: an archive import keeps the source's `exhibitId` on the entry and
  // remaps a colliding row id, and only the id map the `import` entry anchors
  // may reconcile the two (the same binding a Capture gets).
  if (
    !entry ||
    entry.type !== 'exhibit' ||
    entry.contentHash !== exhibit.contentHash ||
    !entryDescribesRow({ caseId: entry.caseId, rowId: entry.exhibitId }, exhibit, author, caseDir)
  ) {
    return { status: 'chain-broken', reason: 'Exhibit not anchored in manifest chain' }
  }
  return { status: 'bound', entry }
}

// Verify one Exhibit (X37). `capture` delegates to the Capture path and returns
// its result untouched, so `exhibits:verify` and `captures:verify` cannot drift
// apart. Every other kind (#1148) hashes the stored bytes and binds them to the
// `exhibit` entry at the row's manifest index on a verified chain — the same
// statuses a Capture gets, plus `unsupported` for a chain this build cannot
// read (X25), which is never reported as tampering. A verify-all is the caller
// running this per Exhibit in sequence — there is deliberately no batch
// channel. `record` passes through to the Capture path (ADR-0038); no other
// kind writes anything.
export async function verifyExhibit(
  caseId: string,
  exhibitId: string,
  store: CaptureStore = defaultCaptureStore,
  { record = true }: { record?: boolean } = {}
): Promise<ExhibitVerification> {
  const exhibit = getExhibit(exhibitId)
  if (!exhibit || exhibit.caseId !== caseId) {
    return {
      exhibitId,
      caseId,
      kind: 'unknown',
      status: 'missing',
      reason: 'Exhibit not found in this case'
    }
  }
  const chains = readCaseChains(store.caseDir(caseId))
  const author = authorChain(chains, exhibit)
  const derived = await verifyDerivedFiles(exhibit, store, chains, author)
  const exceptions = numberExceptions(exhibit, author, store.caseDir(caseId))
  const base = {
    exhibitId,
    caseId,
    kind: exhibit.kind,
    derived,
    ...(exceptions.length > 0 ? { exceptions } : {})
  }

  if (exhibit.kind === 'capture') {
    const capture = await verifyCapture(exhibitId, store, { record })
    return {
      ...base,
      status: capture.status,
      ...(capture.reason !== undefined ? { reason: capture.reason } : {}),
      capture
    }
  }

  if (!exhibit.path) {
    return { ...base, status: 'missing', reason: 'No stored file recorded for this exhibit' }
  }
  let computed: string
  try {
    computed = await hashFile(store.resolveAbsolute(exhibit.path))
  } catch (err) {
    return { ...base, status: 'missing', reason: 'Exhibit file unreadable: ' + String(err) }
  }
  const binding = bindExhibitEntry(exhibit, store.caseDir(caseId), author)
  if (binding.status !== 'bound') return { ...base, ...binding }
  return { ...base, status: computed === binding.entry.contentHash ? 'verified' : 'tampered' }
}

// The largest image file the Data screen reads (#2551), in bytes. An upload may be twice this,
// and the renderer gets the whole file as one base64 string, as it gets a Capture's screenshot,
// so the limit is the one a stored screenshot already has.
export const MAX_VIEWED_IMAGE_BYTES = MAX_SCREENSHOT_SIZE

// The formats `detectExhibitKind` classes as `image`, each with the type the app's Chromium
// displays it under. TIFF has none: Chromium does not decode it.
const IMAGE_FORMATS: { mimeType: string | null; matches: (head: string) => boolean }[] = [
  { mimeType: 'image/png', matches: (head) => head.startsWith('\x89PNG\r\n\x1a\n') },
  { mimeType: 'image/jpeg', matches: (head) => head.startsWith('\xff\xd8\xff') },
  { mimeType: 'image/gif', matches: (head) => head.startsWith('GIF8') },
  { mimeType: 'image/bmp', matches: (head) => head.startsWith('BM') },
  { mimeType: 'image/webp', matches: (head) => /^RIFF[^]{4}WEBP/.test(head) },
  { mimeType: null, matches: (head) => head.startsWith('II*\0') || head.startsWith('MM\0*') }
]

// The file a row's storage-root-relative path names, with every symbolic link followed. An
// imported archive supplies the path, so a row is not trusted to stay inside the storage root.
export async function storedFile(path: string, store: CaptureStore): Promise<string> {
  const root = await realpath(store.resolveAbsolute(''))
  const file = await realpath(store.resolveAbsolute(path))
  const rel = relative(root, file)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Stored path ${path} is outside the storage root`)
  }
  // Before the open, which waits on a named pipe until something writes to it.
  if (!(await stat(file)).isFile()) throw new Error(`Stored path ${path} is not a file`)
  return file
}

// The stored file of an image Exhibit or a pooled image, for the Data screen (#2551). The path
// is the row's own, and the type is read from the stored bytes, never from the name: an SVG
// is none of these formats, so it is refused whatever its name says. Reads only. It does not
// hash the file, so it says nothing about the digest; that is `verifyExhibit`'s to say.
export async function readStoredImage(
  caseId: string,
  id: string,
  store: CaptureStore = defaultCaptureStore,
  limit = MAX_VIEWED_IMAGE_BYTES
): Promise<StoredImageResult> {
  const refused = (refusal: StoredImageRefusal): StoredImageResult => ({
    status: 'refused',
    refusal
  })
  const row = getExhibit(id) ?? getStagingFile(id)
  if (!row || row.caseId !== caseId) return refused({ reason: 'not-found' })
  const { path } = row
  if (!path) return refused({ reason: 'missing', path: null })

  let file: string
  try {
    file = await storedFile(path, store)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return refused({ reason: 'missing', path })
    }
    throw err
  }

  const handle = await open(file, 'r')
  try {
    const head = Buffer.alloc(12)
    const { bytesRead } = await handle.read(head, 0, head.length, 0)
    const format = IMAGE_FORMATS.find(({ matches }) =>
      matches(head.toString('latin1', 0, bytesRead))
    )
    if (!format) return refused({ reason: 'not-an-image' })
    if (!format.mimeType) return refused({ reason: 'unsupported-format', format: 'TIFF' })

    const { size } = await handle.stat()
    if (size > limit) return refused({ reason: 'too-large', size, limit })
    // One byte more than the size, so a file that changes length during the read is noticed
    // and the read still stops.
    const bytes = Buffer.alloc(size + 1)
    let length = 0
    while (length < bytes.length) {
      const read = await handle.read(bytes, length, bytes.length - length, length)
      if (read.bytesRead === 0) break
      length += read.bytesRead
    }
    if (length !== size) throw new Error(`Stored path ${path} changed while it was read`)
    return {
      status: 'read',
      dataUrl: `data:${format.mimeType};base64,${bytes.toString('base64', 0, length)}`
    }
  } finally {
    await handle.close()
  }
}
