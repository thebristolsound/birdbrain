import { createHash } from 'crypto'
import { MANIFEST_SCHEMA_VERSION } from '@shared/constants'
import { FIELD_RULES } from '@shared/manifestEntryRules'
import { ManifestEntrySchema, MANIFEST_ENTRY_TYPES } from '@shared/schemas'
import type { ManifestEntry } from '@shared/schemas'
import { canonicalStringify } from '@shared/verify/canonicalJson'
import { chainAnchorsFromEntries } from '@shared/verify/chainAnchors'
import type { ChainAnchorReport } from '@shared/verify/chainAnchors'
import { isUsablePublicKey, verifyEntrySignature } from '@shared/verify/signature'
import { buildTrustedTimeIndexFromEntries } from '@shared/verify/trustedTime'
import type { TrustedTimeResult } from '@shared/verify/trustedTime'

// The digests a verified `capture` entry carries, keyed by manifest index
// (#234). This is what a hash-verified claim rests on: `screenshotHash` /
// `textHash` are read from HERE, never from the `captures` DB mirror, which
// is a cache maintained for convenience and carries no chain integrity of its
// own (migrations.ts:369 — "the manifest remains the authority").
//
// The Egress fields (ADR-0032), the capture engine's fields (schema 6), the
// link provenance fields (ADR-0040), and the launched browser and Persona
// fields (schema 7) are carried on the same footing, each set only when the
// verified entry carries it. Their names come from the rules that give each
// group its reader schema (manifestEntryRules.ts), in the order below, so a
// field added to one of these rules is carried too. `exhibitNumber`'s rule is
// not among them, as it never was, and a new rule is carried only once it is
// named here.
const { egress, captureEngine, linkProvenance, launchedBrowser, persona } = FIELD_RULES.capture
const CAPTURE_CHAIN_FIELDS = [
  ...egress.fields,
  ...captureEngine.fields,
  ...linkProvenance.fields,
  ...launchedBrowser.fields,
  ...persona.fields
]

type CaptureEntry = Extract<ManifestEntry, { type: 'capture' }>

export type CaptureChainEntry = Pick<
  CaptureEntry,
  'contentHash' | 'screenshotHash' | 'textHash' | (typeof CAPTURE_CHAIN_FIELDS)[number]
>

// The fields of `fields` the entry carries, in that order.
function carriedFields<Entry, Field extends keyof Entry>(
  entry: Entry,
  fields: readonly Field[]
): Partial<Pick<Entry, Field>> {
  const carried: Partial<Pick<Entry, Field>> = {}
  for (const field of fields) {
    if (entry[field] !== undefined) carried[field] = entry[field]
  }
  return carried
}

// The hash fields a `capture` entry anchors, one file each: the page archive,
// the screenshot, the extracted text, the Transaction Record and the PDF. The
// sync session (#1512) builds the list of files it fetches for a received
// Capture from this, one per field the entry carries, each mapped to its
// Capture Store file type (`CAPTURE_ARTIFACT_BY_FIELD` in blobAcceptance.ts).
// A capture entry always carries `contentHash`; the others are present only
// when that file was captured.
export const CAPTURE_ENTRY_HASH_FIELDS = [
  'contentHash',
  'screenshotHash',
  'textHash',
  'transactionRecordHash',
  'pdfHash'
] as const
export type CaptureEntryHashField = (typeof CAPTURE_ENTRY_HASH_FIELDS)[number]

// An entry this build cannot read because it comes from a newer schema: its
// `type` is one this build has never heard of, or its `schemaVersion` is above
// the highest this build supports (X25).
export interface UnsupportedEntry {
  // Line position of the entry, 0-based. NOT a `brokenAt`: nothing about the
  // chain is known to be broken here.
  index: number
  // The `type` string as written, when the entry carried one.
  entryType?: string
  // The `schemaVersion` as written, when the entry carried an integer one.
  schemaVersionSeen?: number
  supportedSchemaVersion: number
}

// The message a verifier prints for an unreadable-because-newer entry. Names
// the version seen AND the version supported, so a recipient holding a stale
// verifier can tell what they need without reading the chain themselves.
export function describeUnsupportedEntry(entry: UnsupportedEntry): string {
  const { entryType, schemaVersionSeen, supportedSchemaVersion, index } = entry
  const supported = `this verifier supports up to schema version ${supportedSchemaVersion}`
  const seen =
    schemaVersionSeen === undefined
      ? 'the entry states no schema version'
      : `the entry states schema version ${schemaVersionSeen}`
  const unknownType = entryType !== undefined && !MANIFEST_ENTRY_TYPES.has(entryType)
  return unknownType
    ? `Entry type '${entryType}' from a newer schema; verifier too old ` +
        `(at index ${index}; ${seen}, ${supported})`
    : `Entry from a newer schema; verifier too old (at index ${index}; ${seen}, ${supported})`
}

// Screens ONE raw manifest line for "this came from a newer writer" before the
// strict schema parse gets to call it malformed. `ManifestEntrySchema` is a
// strict discriminated union, so without this an unknown `type` — or a
// `schemaVersion` above the bound — fails the parse and the chain is reported
// as broken, which from a stale verifier in front of a recipient is a false
// accusation of tampering (X25).
//
// SECURITY: this decides only WHICH non-pass outcome is reported, never whether
// one is, and it does not by itself decide anything — an entry it flags is still
// put through its position, link, hash and signature checks before the too-old
// verdict is reported. Editing an entry to claim a newer schema therefore buys
// no exculpation: the edit fails its own hash, and planting a fresh line fails
// its signature, which has to hold under the local key or under a key a later
// import entry vouches for (`laterImportKey`), so both report as tampering.
//
// Exported for the package verifier's `export-entry.json`, which is a manifest
// line too and takes the same screen and the same checks (#1197).
export function detectUnsupportedEntry(raw: unknown, index: number): UnsupportedEntry | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const { type, schemaVersion } = raw as { type?: unknown; schemaVersion?: unknown }
  const entryType = typeof type === 'string' ? type : undefined
  const schemaVersionSeen =
    typeof schemaVersion === 'number' && Number.isInteger(schemaVersion) ? schemaVersion : undefined
  const fromNewerSchema =
    (schemaVersionSeen !== undefined && schemaVersionSeen > MANIFEST_SCHEMA_VERSION) ||
    (entryType !== undefined && !MANIFEST_ENTRY_TYPES.has(entryType))
  return fromNewerSchema
    ? {
        index,
        ...(entryType !== undefined ? { entryType } : {}),
        ...(schemaVersionSeen !== undefined ? { schemaVersionSeen } : {}),
        supportedSchemaVersion: MANIFEST_SCHEMA_VERSION
      }
    : undefined
}

// `canonicalStringify` recurses once per nesting level, and this module hands it
// manifest lines as written: in `unreadableKeylessFailure` below a body the strict
// schema has never seen, and in `lineHashFailure` one the schema bounds except
// for the value of an own `__proto__` key inside a `z.record`, which zod skips
// without reading. A line nesting a few thousand arrays — bytes anyone can
// write, no signing key needed — would otherwise exhaust the stack and throw
// before the hash and signature could reject it, turning a tamper verdict into
// an exception: a generic error from the standalone verifier, an IpcFailure in
// process. The depth is measured iteratively, so the guard cannot overflow the
// stack it exists to protect.
//
// This is a stack limit, not a schema rule. The deepest body any schema here
// declares nests 5 levels as `exceedsNestingDepth` counts them
// (`capture`.`tls`.`chain[]`.`subjectAltNames`), so the bound is about fifty
// times the deepest genuine entry, and an order of magnitude below the depth
// that overflows.
const MAX_ENTRY_DEPTH = 256

function exceedsNestingDepth(value: unknown, limit: number): boolean {
  const stack: Array<{ node: unknown; depth: number }> = [{ node: value, depth: 1 }]
  for (let frame = stack.pop(); frame !== undefined; frame = stack.pop()) {
    const { node, depth } = frame
    if (node === null || typeof node !== 'object') continue
    if (depth > limit) return true
    for (const child of Array.isArray(node) ? node : Object.values(node)) {
      stack.push({ node: child, depth: depth + 1 })
    }
  }
  return false
}

// The three checks on an unreadable entry that need no key and do NOT depend on
// knowing its fields: its position, its link into the chain, and the hash over
// its own canonical body. An edited entry fails its hash.
//
// `lineHashFailure` refuses a body nested past MAX_ENTRY_DEPTH first, which is
// not a check on the chain but the stack limit described above.
function unreadableKeylessFailure(
  raw: Record<string, unknown>,
  expected: { index: number; prevHash: string }
): string | undefined {
  if (raw.index !== expected.index) return 'Index mismatch'
  if (raw.prevHash !== expected.prevHash) return 'Chain link broken'
  return lineHashFailure(raw, raw.entryHash)
}

// Whether a raw line's signature over its own `entryHash` holds under `pem`. It
// is required with NO v1 grandfathering, unlike the readable path below: an
// entry this build cannot read is never a legacy v1 entry — every v1 type is
// one it knows — so it comes from a writer that signs.
function signedBy(raw: Record<string, unknown>, pem: string): boolean {
  const { entryHash, signature } = raw
  return (
    typeof entryHash === 'string' &&
    typeof signature === 'string' &&
    verifyEntrySignature(entryHash, signature, pem)
  )
}

// What `export-entry.json` has to survive for a "verifier too old" verdict: the
// checks above, and a signature by the key the caller supplies. Every one holds
// for an entry a newer Birdbrain wrote, and none can be forged without the
// signing key, which keeps the exculpation the too-old outcome carries out of a
// tamperer's reach.
export function verifyUnreadableEntry(
  raw: Record<string, unknown>,
  expected: { index: number; prevHash: string },
  publicKeyPem: string
): string | undefined {
  const failure = unreadableKeylessFailure(raw, expected)
  if (failure) return failure
  return signedBy(raw, publicKeyPem) ? undefined : 'Invalid signature'
}

function parseObject(line: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(line)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

// The key a run of entries verifies under. `null` when the import entry that
// closes the run is vouched for but carries no key this build can use, so the
// run's signatures cannot be checked here.
type RunKey = string | null

const carriedKey = (importEntry: Record<string, unknown>): RunKey =>
  isUsablePublicKey(importEntry.sourcePublicKeyPem) ? importEntry.sourcePublicKeyPem : null

// The key of the run an unreadable entry sits in, when an import entry after it
// closes that run (#1199): a newer writer's entry inside an imported segment is
// signed by the source key, and that key arrives with the import. `undefined`
// when no later import is vouched for by the local key.
//
// SECURITY: no key read here is used until the import carrying it has passed
// every check itself. The walk needs each line after the unreadable entry to
// hold its position, link and hash, up to an import the LOCAL key signed. That
// signature covers, through the hash links, every line before it. From there
// the keys are taken backwards, each import verified under the key the one
// after it carries, down to the import that closes the run. A line nobody with
// the local key vouched for therefore changes no verdict: it leaves the walk
// without an answer, and the caller reports the tamper verdict it would have
// given without looking further.
function laterImportKey(
  lines: string[],
  unreadable: { index: number; entryHash: string },
  localPem: string
): RunKey | undefined {
  const earlierImports: Array<Record<string, unknown>> = []
  let prevHash = unreadable.entryHash
  for (let i = unreadable.index + 1; i < lines.length; i++) {
    const raw = parseObject(lines[i])
    if (!raw || unreadableKeylessFailure(raw, { index: i, prevHash })) return undefined
    prevHash = raw.entryHash as string
    if (raw.type !== 'import') continue
    if (!signedBy(raw, localPem)) {
      earlierImports.push(raw)
      continue
    }
    let key = carriedKey(raw)
    for (const earlier of earlierImports.reverse()) {
      // The key of this import is not one this build can use, so neither is any
      // key before it: nothing here can vouch for the import that carries it.
      if (key === null) return null
      if (!signedBy(earlier, key)) return undefined
      key = carriedKey(earlier)
    }
    return key
  }
  return undefined
}

// The hash check of an entry, over the JSON.parse result of its line (why: the
// LOAD-BEARING note in pass 2 of verifyManifestChainText). `entryHash` is
// unchecked on an entry this build cannot read, and only a string can match.
function lineHashFailure(raw: Record<string, unknown>, entryHash: unknown): string | undefined {
  const body: Record<string, unknown> = { ...raw }
  delete body.entryHash
  delete body.signature
  if (exceedsNestingDepth(body, MAX_ENTRY_DEPTH)) return 'Entry too deeply nested'
  const recomputed = createHash('sha256').update(canonicalStringify(body)).digest('hex')
  return recomputed === entryHash ? undefined : 'Entry hash mismatch'
}

export interface ChainVerifyResult {
  valid: boolean
  brokenAt?: number
  reason?: string
  // Set INSTEAD of `brokenAt` when the chain holds an entry from a newer schema
  // (X25). `valid` is false — nothing here was verified — but the chain is not
  // reported as broken or tampered, because this verifier cannot read it well
  // enough to say either way. Callers rendering a verdict must treat this as a
  // fourth outcome, not as a failure. Only ever set once the index, linkage
  // and hash of every entry up to and including the unreadable one hold, and
  // the unreadable entry is vouched for by the local key: signed by it, or
  // inside a segment closed by a later `import` entry that traces back to it.
  // The signatures of those entries are checked too, except where the import
  // that closes their segment carries no key this build can use (#1199). A
  // chain that fails any check made is reported broken, whatever version its
  // entries claim. Entries before the unreadable one need not verify ALONE
  // under the local key: they may be signed by a key only a later import
  // carries. Lines after the unreadable entry are read only to find that key,
  // and the outcome claims nothing about them.
  unsupported?: UnsupportedEntry
  // Per-capture trusted-time axis keyed by contentHash, resolved from the
  // verified entries (#161). Empty when the chain is broken — no entry past the
  // break is trustworthy — and for an empty manifest.
  trustedTimes: Map<string, TrustedTimeResult>
  // contentHash of each verified capture entry keyed by its manifest index.
  // Lets a caller confirm a specific capture is actually anchored in the chain
  // (a valid chain can be truncated), not merely that the chain verifies. Empty
  // when the chain is broken and for an empty manifest.
  captureHashesByIndex: Map<number, string>
  // Full capture-entry digests keyed by manifest index (#234) — the superset
  // of captureHashesByIndex a caller needs to bind sidecar artifacts (the
  // screenshot, the extracted-text) to the signed manifest instead of the DB
  // mirror. Empty under the same conditions as captureHashesByIndex.
  captureEntriesByIndex: Map<number, CaptureChainEntry>
  // Which entries a trusted timestamp over a later or the same entry's hash
  // covers, and from when (#586). It changes no verdict: `valid` says nothing
  // about anchoring, and an unanchored chain verifies as it always did. Lists
  // nothing under the same conditions as captureHashesByIndex.
  anchoring: ChainAnchorReport
}

// Verifies a manifest hash chain from its JSONL text: recomputes each
// entryHash, checks linkage, and enforces v2+ signatures against the supplied
// public key. Pure verify-core — the caller reads the file (the app's
// `verifyManifestChain(caseDir)` wrapper, or the standalone package verifier)
// and supplies the PEM; no module-global key, no fs.
/**
 * Verifies a manifest hash chain from JSONL text.
 *
 * Validates each entry's JSON structure, recomputes its hash for integrity, checks index continuity and chain linkage,
 * and enforces cryptographic signatures for v2+ entries.
 *
 * @param opts - Configuration with `publicKeyPem`, the PEM public key for verifying v2+ entry signatures
 * @returns An object with `valid` indicating overall chain validity. If invalid, includes `brokenAt` (0-based index of
 * the first failing entry) and `reason`. An entry from a newer schema sets `unsupported` INSTEAD of `brokenAt` — a
 * non-pass outcome that is not a tamper verdict. `trustedTimes` contains per-capture trusted-time data when valid,
 * empty when invalid.
 */
export function verifyManifestChainText(
  jsonl: string,
  opts: { publicKeyPem: string }
): ChainVerifyResult {
  const lines = jsonl.split('\n').filter((l) => l.trim().length > 0)
  const broken = (brokenAt: number, reason: string): ChainVerifyResult => ({
    valid: false,
    brokenAt,
    reason,
    trustedTimes: new Map(),
    captureHashesByIndex: new Map(),
    captureEntriesByIndex: new Map(),
    anchoring: chainAnchorsFromEntries([])
  })
  const tooOld = (unsupported: UnsupportedEntry): ChainVerifyResult => ({
    valid: false,
    reason: describeUnsupportedEntry(unsupported),
    unsupported,
    trustedTimes: new Map(),
    captureHashesByIndex: new Map(),
    captureEntriesByIndex: new Map(),
    anchoring: chainAnchorsFromEntries([])
  })

  // Pass 1: parse + schema-validate every line, collecting the parsed
  // entries. Also record each `import` entry's index and embedded
  // sourcePublicKeyPem — these are the segment boundaries multi-signer
  // chains switch verification keys at.
  const parsedEntries: ManifestEntry[] = []
  // The JSON.parse result behind each parsed entry, at the same index: the
  // entry hash is recomputed from this, not from the schema output.
  const rawEntries: Array<Record<string, unknown>> = []
  const boundaries: Array<{ index: number; pem: string }> = []
  // The FIRST entry this build cannot read, kept with the raw object it came
  // from. Scanning STOPS at this entry. INVARIANT: nothing an unverified line
  // says may influence a verdict — so no line after this one is parsed here,
  // and the verdict is decided by the phased checks below pass 1. A malformed
  // line further down is not this build's to report once it has met an entry
  // it cannot read. A key embedded further down is used only after the import
  // carrying it traces back to the local key (`laterImportKey`).
  let tooNew: { info: UnsupportedEntry; raw: Record<string, unknown> } | undefined
  for (let i = 0; i < lines.length; i++) {
    let parsed: unknown
    try {
      parsed = JSON.parse(lines[i])
    } catch {
      return broken(i, 'Invalid JSON')
    }
    // Screened BEFORE the strict parse: an entry from a newer schema must be
    // reported as such, never as a malformed shape (X25).
    const unsupported = detectUnsupportedEntry(parsed, i)
    if (unsupported) {
      // Non-objects never reach here: detectUnsupportedEntry screens them out.
      tooNew = { info: unsupported, raw: parsed as Record<string, unknown> }
      break
    }
    const schemaResult = ManifestEntrySchema.safeParse(parsed)
    if (!schemaResult.success) {
      return broken(i, 'Invalid entry shape')
    }
    parsedEntries.push(schemaResult.data)
    // The schema accepted it, so it is an object.
    rawEntries.push(parsed as Record<string, unknown>)
    if (schemaResult.data.type === 'import') {
      boundaries.push({ index: i, pem: schemaResult.data.sourcePublicKeyPem })
    }
  }

  // The chain ends, for this build, at the first entry it cannot read. Three
  // phases decide the verdict, ordered so the invariant above holds: (A) the
  // keyless checks — index, linkage, recomputed hash, downgrade guard — over
  // every entry preceding the unreadable one; (B) the unreadable entry itself,
  // which must sit where the chain says it does, carry a hash that holds, and
  // be signed by the local key or by the key of the later `import` that closes
  // its segment, once that import traces back to the local key; (C) the
  // preceding entries' signatures. When the unreadable entry is itself an
  // `import`, phase B has proved who signed the bytes that carry its
  // sourcePublicKeyPem, so that key is usable for the segment before it.
  //
  // An `import` that is vouched for but carries no key this build can use (a
  // later schema renamed the field, or encoded the key in a new form) leaves
  // the segment before it unverifiable here. Its entries are not accused under
  // a key known to be the wrong one: their keyless checks still count, their
  // signatures are not checked, and the verdict is too old (#1199). A failure
  // in any check that does run is a tamper verdict.
  if (tooNew) {
    // Phase A — keyless integrity of the preceding entries. Mirrors the
    // index/linkage/hash/downgrade checks of the verified path below.
    let prev = ''
    let sawSigned = false
    for (let i = 0; i < parsedEntries.length; i++) {
      const entry = parsedEntries[i]
      if (entry.index !== i) return broken(i, 'Index mismatch')
      if (entry.prevHash !== prev) return broken(i, 'Chain link broken')
      const hashFailure = lineHashFailure(rawEntries[i], entry.entryHash)
      if (hashFailure) return broken(i, hashFailure)
      if (sawSigned && entry.schemaVersion < 2) return broken(i, 'Schema version downgrade')
      if (entry.schemaVersion >= 2) sawSigned = true
      prev = entry.entryHash
    }
    // Phase B — the unreadable entry. The local key is tried first, and when it
    // holds no later line is read. Otherwise the entry may sit in an imported
    // segment, signed by the key a later import carries.
    const { raw, info } = tooNew
    const failure = unreadableKeylessFailure(raw, { index: info.index, prevHash: prev })
    if (failure) return broken(info.index, failure)
    const run = signedBy(raw, opts.publicKeyPem)
      ? opts.publicKeyPem
      : laterImportKey(
          lines,
          { index: info.index, entryHash: raw.entryHash as string },
          opts.publicKeyPem
        )
    // An entry with no signature at all is refused even where the key of its
    // segment is unknown: every writer newer than this build signs.
    const vouchedFor =
      run === null ? typeof raw.signature === 'string' : run !== undefined && signedBy(raw, run)
    if (run === undefined || !vouchedFor) return broken(info.index, 'Invalid signature')
    // Phase C — the preceding entries' signatures. `last` covers the entries
    // after the last import this build read: the unreadable entry's own key
    // when it is an import, now that phase B has verified it, and the key of
    // its segment otherwise. While `last` is known, an import that fails its
    // own signature check here ends in a tamper verdict, so a key it carries
    // never excuses anything. When `last` is null, none of those imports is
    // verified, so no key they carry is used.
    const last = raw.type === 'import' && run !== null ? carriedKey(raw) : run
    for (let i = 0; i < parsedEntries.length; i++) {
      const entry = parsedEntries[i]
      // v1 entries are grandfathered, exactly as in the verified path below.
      if (entry.schemaVersion < 2) continue
      if (!entry.signature) return broken(i, 'Invalid signature')
      if (last === null) continue
      const pem = boundaries.find((b) => b.index > i)?.pem ?? last
      if (!verifyEntrySignature(entry.entryHash, entry.signature, pem)) {
        return broken(i, 'Invalid signature')
      }
    }
    return tooOld(tooNew.info)
  }

  // KEY RULE: an `import` entry's embedded key covers everything strictly
  // BEFORE it; the import entry itself is signed by the IMPORTING
  // installation, so it resolves like any other entry (next boundary or
  // local key). Entry i therefore verifies against the sourcePublicKeyPem of
  // the nearest import entry at index j > i, or opts.publicKeyPem if there is
  // none — which composes naturally across multi-hop imports (A→B→C).
  //
  // SECURITY NOTE: embedded pems come from not-yet-verified entries, but any
  // rewrite of a source segment + its import boundary breaks either the hash
  // linkage into the locally-signed tail or the tail's signatures — the local
  // key remains the trust anchor.
  const keyFor = (i: number): string => {
    const next = boundaries.find((b) => b.index > i)
    return next ? next.pem : opts.publicKeyPem
  }

  // Pass 2: existing per-entry loop (index, prevHash, recomputed hash,
  // signature) unchanged except the verifying key comes from keyFor(i).
  let expectedPrev = ''
  let expectedIndex = 0
  let sawSignedVersion = false
  const verifiedEntries: ManifestEntry[] = []
  for (let i = 0; i < parsedEntries.length; i++) {
    // `signature` (v2+) is computed over `entryHash` and, like `entryHash`
    // itself, is EXCLUDED from the canonical body. `lineHashFailure` deletes
    // both before recomputing so a present-or-absent signature never affects
    // the hash.
    //
    // LOAD-BEARING: hash recomputation must continue to exclude both
    // `entryHash` and `signature`. That exclusion is what keeps legacy v1
    // hashes stable and ensures the v2 signature does not change the canonical
    // bytes being hashed.
    //
    // The hash covers the line as written, not this schema output: zod's
    // z.record drops an own `__proto__` key, so a line edited to add one would
    // rehash to its stored entryHash. The runbook's jq recipe hashes the line
    // as written (#1674).
    const { entryHash, signature, ...body } = parsedEntries[i]
    if (body.index !== expectedIndex) {
      return broken(i, 'Index mismatch')
    }
    if (body.prevHash !== expectedPrev) {
      return broken(i, 'Chain link broken')
    }
    const hashFailure = lineHashFailure(rawEntries[i], entryHash)
    if (hashFailure) {
      return broken(i, hashFailure)
    }
    // Downgrade guard (#X-1): once the chain contains a signed (v2+) entry, no
    // later entry may drop back to an unsigned schema version. Without this an
    // attacker who can write the manifest could rewrite a v2 entry as v1 —
    // recomputing valid hash links needs no private key, and v1 entries are
    // signature-exempt — and the forged chain would re-verify as valid. A
    // legitimately-mixed chain only ever goes v1→v2 (never retro-signs legacy),
    // so v1-after-v2 is unambiguously tampering. All-v1 legacy chains, having no
    // signed entry, are unaffected.
    if (sawSignedVersion && body.schemaVersion < 2) {
      return broken(i, 'Schema version downgrade')
    }
    if (body.schemaVersion >= 2) sawSignedVersion = true
    // Signature enforcement (G2): v2+ entries must carry a cryptographically
    // valid signature over their entryHash. Legacy v1 entries are grandfathered
    // — they predate signing and present as integrity-verified without one.
    if (
      body.schemaVersion >= 2 &&
      !(signature && verifyEntrySignature(entryHash, signature, keyFor(i)))
    ) {
      return broken(i, 'Invalid signature')
    }
    verifiedEntries.push(parsedEntries[i])
    expectedPrev = entryHash
    expectedIndex++
  }
  // Integrity-verified. Resolve the per-capture trusted-time axis from the
  // verified entries (#161) — the single source of truth shared with the app.
  const captureHashesByIndex = new Map<number, string>()
  const captureEntriesByIndex = new Map<number, CaptureChainEntry>()
  for (const entry of verifiedEntries) {
    if (entry.type === 'capture') {
      captureHashesByIndex.set(entry.index, entry.contentHash)
      captureEntriesByIndex.set(entry.index, {
        contentHash: entry.contentHash,
        screenshotHash: entry.screenshotHash,
        textHash: entry.textHash,
        ...carriedFields(entry, CAPTURE_CHAIN_FIELDS)
      })
    }
  }
  return {
    valid: true,
    trustedTimes: buildTrustedTimeIndexFromEntries(verifiedEntries),
    captureHashesByIndex,
    captureEntriesByIndex,
    anchoring: chainAnchorsFromEntries(verifiedEntries)
  }
}
