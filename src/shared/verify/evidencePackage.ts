import { createHash, X509Certificate } from 'crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'fs'
import { join, resolve, sep } from 'path'
import {
  EXPORT_ENTRY_REQUIRED_SCHEMA_VERSION,
  EvidencePackageSchema,
  MANIFEST_ENTRY_TYPES,
  ManifestEntrySchema,
  WORKING_COPY_MARKER_FILENAME,
  WorkingCopyMarkerSchema
} from '@shared/schemas'
import type { ManifestEntry } from '@shared/schemas'
import { timeLimitStatement, timesDisagree } from '@shared/trustedTimeDisclosure'
import { parseTimestampToken } from '@shared/verify/timestampToken'
import { KNOWN_TSA_SERVICES } from '@shared/verify/tsaServices'
import { chainAnchorsFromEntries } from '@shared/verify/chainAnchors'
import { entryTimeLimitsFromEntries } from '@shared/verify/entryTimeLimits'
import { entryStampWords } from '@shared/verify/stampNotes'
import { receiptStampsFromEntries, stampFor } from '@shared/verify/trustedTime'
import type { TrustedTimeResult } from '@shared/verify/trustedTime'
import {
  describeUnsupportedEntry,
  detectUnsupportedEntry,
  verifyManifestChainText,
  verifyUnreadableEntry
} from '@shared/verify/manifestChain'
import type { UnsupportedEntry } from '@shared/verify/manifestChain'
import {
  SHARED_CASE_ENTRY_TYPES,
  SHARED_CASE_SCHEMA_VERSION,
  verifySharedCaseReplica
} from '@shared/verify/sharedCase'
import type {
  SharedCaseExclusion,
  SharedCaseLineage,
  SharedCaseMember,
  SharedCaseMemberChain
} from '@shared/verify/sharedCase'
import { bindDerivedFile } from '@shared/verify/exhibitBinding'
import {
  describeRepeatedExhibitNumber,
  findRepeatedExhibitNumbers
} from '@shared/verify/exhibitNumbers'
import {
  CAPTURE_PACKAGE_DIRECTORY,
  LINEAGE_DIRECTORY,
  PACKAGE_ROOT_FILES,
  TIMESTAMP_PACKAGE_DIRECTORY,
  capturePagePath,
  derivedFilePackagePath,
  exhibitPackageDirectory,
  exhibitPackagePath,
  parseChainPath,
  pdfPath,
  screenshotPath,
  timestampTokenPath,
  transactionRecordPath
} from '../../packages/evidence-package-layout/index'
import type { DerivationEntryFacts } from '@shared/verify/exhibitBinding'
import { canonicalStringify } from '@shared/verify/canonicalJson'
import { packageHash } from '@shared/verify/packageHash'
import { verifyEntrySignature } from '@shared/verify/signature'

// The standalone package verifier (#122 §7). This is the ONLY fs-touching
// module under src/shared/verify and is deliberately kept OFF the `index.ts`
// barrel so no renderer/browser bundle that wants the pure functions ever pulls
// in `fs`. The CLI and main process import it via this subpath.
//
// Trust model (§3.4, §7): the signed `manifest.jsonl` is the sole source of
// truth. The verifier establishes the chain, derives the active-Exhibit set
// from it — Captures, committed Exhibits of every other kind, and the Derived
// Files computed from them (ADR-0023) — binds package files to the chain,
// cross-checks the head, and finally reconciles the UNSIGNED `evidence.json`
// index against that verified truth.
// A selection-scoped package (#398, ADR-0009) additionally ships
// `export-entry.json` — its own export entry's signed manifest line — whose
// captureIds become the trusted selection ONLY after the entry's signature,
// chain linkage and recomputed hash are established against the bundled key
// and chain head. `evidence.json` is never that source: it is unsigned, and a
// tamperer could pad an unsigned list to explain away a removed capture (#580).
// A PASS is an integrity + internal-consistency result — NOT an authenticity
// claim. Timestamp checks here are STRUCTURAL ONLY (imprint + byte-binding);
// canonical TSA authenticity is the runbook's `openssl ts -verify` (VERIFY.md),
// so binary-PASS != runbook-PASS.

// `exception` is an Integrity Exception (X48): stated in the report and never
// failing the verdict, because it is not a finding of alteration.
export type CheckStatus = 'pass' | 'fail' | 'skip' | 'exception'

export interface PackageCheck {
  name: string
  status: CheckStatus
  reason?: string
}

export interface PackageVerifyResult {
  // True iff no check has status 'fail' ('skip' and 'exception' are allowed).
  // The verifier runs EVERY check and collects ALL failures rather than short-circuiting on the
  // first — with the two exceptions below (`notVerifiable`, `unsupported`),
  // which end verification before the checks they would poison can run and are
  // reported as outcomes of their own. Both return `pass: false` with no failed
  // check: false because nothing was verified, not because something failed.
  pass: boolean
  checks: PackageCheck[]
  /**
   * Third outcome (#399, ADR-0010): the directory is a self-identified Working
   * Copy — a non-evidentiary export with no manifest to verify — so the honest
   * report is "not a verifiable object", not FAIL. `pass` stays false: this
   * outcome confers no integrity claim whatsoever. Only ever set when
   * manifest.jsonl is ABSENT — a present manifest is always verified, so a
   * planted marker can never silence a chain.
   */
  notVerifiable?: { reason: string }
  /**
   * Fourth outcome (ADR-0023, X25): the manifest holds an entry from a newer
   * schema than this verifier was built for, so this build cannot say whether
   * the chain is intact. `pass` stays false — no integrity claim is made — but
   * this is NOT a tamper verdict, and a caller must not render it as one. The
   * remedy is a newer verifier, and the reason names the version needed.
   * Verify-core sets it only once the linkage and hash of every entry up to
   * the unreadable one hold, and that entry is signed by the package signing
   * key or sits in a segment closed by a later import that traces back to that
   * key (`ChainVerifyResult.unsupported` has the exact terms), so this outcome
   * cannot be bought by editing a manifest.
   *
   * `export-entry.json` is a manifest line too, and an unreadable one sets this
   * outcome on the same terms (#1197): it continues the bundled head, its hash
   * and signature hold, and no check before it failed.
   */
  unsupported?: { reason: string }
  /**
   * Fifth outcome (#2614): every check passed and no entry in manifest.jsonl
   * is signed. Writing such a chain needs no key, so anyone could have written
   * it, and a caller must not render it as a plain PASS. `pass` stays true: a
   * Case recorded before entries were signed has exactly this shape, so nothing
   * here can tell the two apart and a failure would reject the genuine one.
   * Not set when a verified export-entry.json binds the chain head, because
   * that signature covers the whole chain.
   */
  noSignedEntry?: { reason: string }
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/**
 * How a check names an Exhibit. The number comes from the chain or the Exhibit
 * is named by its id: a citation ("Exhibit 4") is a claim the chain has to
 * carry, and counting positions to produce one — which is what report.html did
 * before #1156 — would put a different number on the same Exhibit in two
 * packages of the same case.
 */
function exhibitLabel(exhibitId: string, numbers: Map<string, number | string>): string {
  const number = numbers.get(exhibitId)
  return number === undefined ? `exhibit ${exhibitId} (unnumbered)` : `Exhibit ${number}`
}

// What a capture entry's Egress fields record, or undefined when it carries
// neither a kind nor a skipped re-fetch. The label, like the user agent printed
// beside it, is free text, so both are printed with JSON escaping: a newline in
// either cannot start a report line of its own.
function describeEgress(cap: Extract<ManifestEntry, { type: 'capture' }>): string | undefined {
  const { egressKind, egressLabel, tlsSkipped } = cap
  const skipped = 'the TLS Cert Chain re-fetch was skipped because the Egress was not Direct'
  if (egressKind === undefined) {
    // A skipped re-fetch with no kind, a shape an extension capture can take
    // (ADR-0032): the page did not go through the Egress, so no route is named.
    return tlsSkipped === undefined
      ? undefined
      : `the signed capture entry records that ${skipped}, and names no Egress for the page`
  }
  const label = egressLabel === undefined ? '' : `, labelled ${JSON.stringify(egressLabel)}`
  const tls = tlsSkipped === undefined ? '' : `; ${skipped}`
  return (
    `the signed capture entry records Egress ${egressKind}${label}${tls}. ` +
    'It records what Birdbrain asked the browser to do, not which address the site saw'
  )
}

// The Transaction Record headers row (ADR-0036, Consequences: "the glossary
// and the verifier say so: the headers are present, their values are not"). It
// quotes the names the signed inventory records, or is undefined when the entry
// records no Transaction Record. Behind a FAILed chain the names are
// unverified, so they are not quoted, as the Egress row's values are not.
function describeReplacedHeaders(
  cap: Extract<ManifestEntry, { type: 'capture' }>,
  unverified: boolean
): string | undefined {
  const record = cap.inventory?.transactionRecord
  if (!record?.present) return undefined
  if (unverified) {
    return (
      'not reported: the manifest chain FAILed, so ' +
      "this entry's replaced header names are unverified"
    )
  }
  const { replacedHeaders } = record
  if (replacedHeaders.length === 0) {
    return (
      'the signed capture entry records that no header value in the Transaction Record ' +
      'was replaced'
    )
  }
  return (
    'the signed capture entry records that the Transaction Record holds the headers ' +
    `${replacedHeaders.join(', ')} with their values replaced: the headers are present, ` +
    'their values are not'
  )
}

// A file a capture entry anchors by its own sha256, at the package path that
// digest names: the screenshot's rule (see the screenshot check), applied to
// the Transaction Record and the PDF. An absent hash SKIPs with the reason
// that the entry anchors no such file; a present one FAILs unless the package
// holds a file there whose sha256 is the hash.
function bindContentAddressed(
  dir: string,
  digest: string | undefined,
  packagePath: (digest: string) => string,
  subject: string,
  noun: string
): { status: CheckStatus; reason?: string } {
  if (digest === undefined) return { status: 'skip', reason: `the entry anchors no ${noun}` }
  const filePath = join(dir, packagePath(digest))
  if (!existsSync(filePath)) return { status: 'fail', reason: `${subject} file missing` }
  if (sha256File(filePath) !== digest) {
    return { status: 'fail', reason: `${subject} hash does not match manifest` }
  }
  return { status: 'pass' }
}

// Joins package-relative segments (which originate from the UNTRUSTED
// evidence.json) under `base`, returning undefined if the result escapes the
// package directory. `path.join` normalizes but does not prevent `..` escape.
// Both sides keep the name the caller gave the folder: against its real path, a
// sound package named through a link or a Windows short name would escape
// itself. Links are not followed, on either side.
export function safeJoin(base: string, ...segments: string[]): string | undefined {
  const joined = join(base, ...segments)
  const root = resolve(base)
  const target = resolve(joined)
  // A drive root already ends in the separator.
  const inside = root.endsWith(sep) ? root : root + sep
  return target === root || target.startsWith(inside) ? joined : undefined
}

// Parses manifest.jsonl into its schema-valid entries. It stops at the first
// line it cannot read and never SKIPS one — blank lines aside, which the chain
// walk's own line filter drops too — so output position k is manifest line k.
// That correspondence is what lets a caller bound the result by the chain's
// `brokenAt`, which is an index into the same blank-filtered line sequence.
// Parsing says nothing about integrity: the chain walk is what verifies hashes,
// linkage and signatures.
function parseManifestEntries(jsonl: string): ManifestEntry[] {
  const out: ManifestEntry[] = []
  for (const line of jsonl.split('\n')) {
    if (line.trim().length === 0) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      break
    }
    const result = ManifestEntrySchema.safeParse(parsed)
    if (!result.success) break
    out.push(result.data)
  }
  return out
}

type ExportEntry = Extract<ManifestEntry, { type: 'export' }>

// Establishes trust in export-entry.json (#398) from primitives, in the same
// way the chain walk trusts a manifest line: schema shape, recomputed
// entryHash over the canonical body (excluding entryHash + signature, exactly
// as manifestChain.ts does), prevHash/index continuing the bundled chain head,
// and a valid signature over the entryHash by the bundled public key. Nothing
// from the file is used until every one of these holds — its captureIds are
// what scopes §7.3/§7.5, so an unproven entry must confer no scope.
//
// The head it links against is the manifest AS SHIPPED, not the break-bounded
// prefix: this is a cross-check between two package files, and it defends
// itself. A genuine export entry links to the genuine head, so lines appended
// past it — or a mid-chain edit whose downstream hashes were relinked — move
// the shipped head and fail the prevHash check here.
//
// An entry from a newer schema is screened before the strict parse, as the
// chain walk screens a manifest line (X25), and earns `unsupported` only by
// passing the checks the chain's phase B applies to an unreadable line. A known
// type other than `export` is not this file's entry in any schema, so it fails
// as the readable path fails it.
function validateExportEntry(
  raw: string,
  shippedEntries: ManifestEntry[],
  publicKeyPem: string
): { entry: ExportEntry } | { reason: string } | { unsupported: UnsupportedEntry } {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { reason: 'export-entry.json is not valid JSON' }
  }
  const head = shippedEntries.at(-1)
  const expected = { index: head ? head.index + 1 : 0, prevHash: head?.entryHash ?? '' }
  const unsupported = detectUnsupportedEntry(parsed, expected.index)
  if (unsupported) {
    const { entryType } = unsupported
    if (entryType !== undefined && MANIFEST_ENTRY_TYPES.has(entryType) && entryType !== 'export') {
      return { reason: `export-entry.json is a '${entryType}' entry, not an export entry` }
    }
    // Non-objects never reach here: detectUnsupportedEntry screens them out.
    const failure = verifyUnreadableEntry(parsed as Record<string, unknown>, expected, publicKeyPem)
    return failure
      ? { reason: `export-entry.json claims a newer schema, but fails a check: ${failure}` }
      : { unsupported }
  }
  const result = ManifestEntrySchema.safeParse(parsed)
  if (!result.success) {
    return { reason: 'export-entry.json is not a valid manifest entry' }
  }
  if (result.data.type !== 'export') {
    return { reason: `export-entry.json is a '${result.data.type}' entry, not an export entry` }
  }
  const entry = result.data
  // This hashes the schema output, where the chain walk hashes the line as
  // written (#1674). The two agree because every object in the export schema
  // is .strict() and none is a z.record, so the parse drops no key the line
  // carries.
  const { entryHash, signature, ...body } = entry
  const recomputed = createHash('sha256').update(canonicalStringify(body)).digest('hex')
  if (recomputed !== entryHash) {
    return { reason: 'export-entry.json entry hash mismatch' }
  }
  if (entry.prevHash !== expected.prevHash) {
    return { reason: 'export-entry.json prevHash does not match the bundled manifest head' }
  }
  if (entry.index !== expected.index) {
    return { reason: 'export-entry.json index does not continue the bundled manifest' }
  }
  if (!signature || !verifyEntrySignature(entryHash, signature, publicKeyPem)) {
    return { reason: 'export-entry.json signature invalid' }
  }
  // The writer sets scope and captureIds together or not at all; an entry
  // claiming one without the other is no writer of ours and confers no scope.
  if ((entry.scope === 'selection') !== (entry.captureIds !== undefined)) {
    return { reason: 'export-entry.json scope and captureIds are inconsistent' }
  }
  // A Working Copy is non-evidentiary by its own signed statement (#399,
  // ADR-0010), so its entry cannot stand as an evidence package's scope proof
  // — otherwise a genuine signed working-copy entry from the same case, which
  // continues the same chain head, would satisfy every check above and let the
  // package pass (#851). Historical working-copy entries INSIDE the bundled
  // manifest stay valid: this rejects the role, not the record.
  if (entry.exportClass === 'working-copy') {
    return { reason: 'export-entry.json declares a working-copy export, not an evidence package' }
  }
  return { entry }
}

// The files an empty manifest leaves unaccounted for. The export puts every file
// of an Exhibit in a subfolder, and no document of the package.
function subfolderFault(artifacts: ReadonlyArray<{ path: string }>): string | undefined {
  const paths = artifacts.map(({ path }) => path).filter((path) => path.includes('/'))
  if (paths.length === 0) return undefined
  return (
    'manifest.jsonl holds no entries, but evidence.json lists files in a subfolder: ' +
    [...new Set(paths)].sort().join(', ')
  )
}

// Why the export entry beside an empty manifest is not a statement about this
// Case, if it is not. The entry's own fields are signed; `indexedCaseId` is not.
// The export refuses a selection of nothing, so an entry that declares one was
// never signed for a Case that held no evidence, whatever `captureIds` holds.
function caseFault(entry: ExportEntry, indexedCaseId: unknown): string | undefined {
  if (entry.scope === 'selection') {
    return (
      'manifest.jsonl holds no entries, but export-entry.json declares a selection of ' +
      'exhibits, so entries were removed from the chain'
    )
  }
  if (entry.caseId === '') return 'export-entry.json names no Case'
  if (typeof indexedCaseId !== 'string' || indexedCaseId === '') {
    return 'evidence.json names no Case'
  }
  if (entry.caseId !== indexedCaseId) {
    return `export-entry.json names Case ${entry.caseId}, but evidence.json names Case ${indexedCaseId}`
  }
  return entry.timestamp === '' ? 'export-entry.json states no time' : undefined
}

// Every other member chain beside the manifest, and every lineage chain under
// the lineage directory, by the names the Package Layout gives them. A file
// the layout does not name is not read as a chain.
function readSharedCaseChains(dir: string): {
  others: SharedCaseMemberChain[]
  lineage: SharedCaseLineage[]
} {
  const read = (path: string): string => readFileSync(join(dir, path), 'utf-8')
  const others = readdirSync(dir).flatMap((name) => {
    const chain = parseChainPath(name)
    return chain ? [{ installationId: chain.installationId, jsonl: read(name) }] : []
  })
  const lineageDir = join(dir, LINEAGE_DIRECTORY)
  if (!existsSync(lineageDir) || !statSync(lineageDir).isDirectory()) return { others, lineage: [] }
  const lineage = readdirSync(lineageDir).flatMap((sourceCaseId) => {
    if (!statSync(join(lineageDir, sourceCaseId)).isDirectory()) return []
    const members = readdirSync(join(lineageDir, sourceCaseId)).flatMap((name) => {
      const path = [LINEAGE_DIRECTORY, sourceCaseId, name].join('/')
      const chain = parseChainPath(path)
      return chain?.sourceCaseId === sourceCaseId
        ? [{ installationId: chain.installationId, jsonl: read(path) }]
        : []
    })
    return [{ sourceCaseId, members }]
  })
  return { others, lineage }
}

function describeRoster(members: SharedCaseMember[]): string {
  const roster = members
    .map(
      (m) => `${m.memberCode}=${m.installationId}${m.revokedAt === undefined ? '' : ' (revoked)'}`
    )
    .join(', ')
  return `${members.length} member(s)${roster ? `: ${roster}` : ''}`
}

// Who excluded an Exhibit, when, and in which Case: a reader weighing the
// exclusion needs all three, and the chain states each.
function describeExclusion(exclusion: SharedCaseExclusion): string {
  const { operatorName, timestamp, index, authorInstallationId, reason, sourceCaseId } = exclusion
  const owner = sourceCaseId === undefined ? 'the Owner' : `the Owner of Case ${sourceCaseId}`
  const why = reason === undefined ? '' : ` — ${reason}`
  return `excluded by ${operatorName} (${owner}) at ${timestamp}, index ${index} (author ${authorInstallationId})${why}`
}

/** Why the file at `path` is not the one certificate with this fingerprint. */
function rootFault(path: string, expectedSha256: string): string | undefined {
  try {
    const pem = readFileSync(path, 'utf-8')
    // `openssl` trusts every certificate of a `-CAfile`, and the class below reads
    // only the first.
    if (pem.split('-----BEGIN ').length > 2) return 'it holds more than one certificate'
    const { fingerprint256 } = new X509Certificate(pem)
    return fingerprint256 === expectedSha256 ? undefined : `its SHA-256 is ${fingerprint256}`
  } catch {
    return 'it could not be read as a certificate'
  }
}

/**
 * Verifies the structural integrity of an evidence package.
 *
 * Validates the manifest chain as the cryptographic root of trust, binds capture
 * content and timestamps to the verified manifest, and reconciles the evidence.json
 * index against verified entries. All checks are performed regardless of failures.
 *
 * @param dir - Path to the evidence package directory
 * @returns A `PackageVerifyResult` with an overall pass status and individual check results
 */
export function verifyEvidencePackage(dir: string): PackageVerifyResult {
  const checks: PackageCheck[] = []
  const add = (name: string, status: CheckStatus, reason?: string): void => {
    checks.push(reason ? { name, status, reason } : { name, status })
  }

  const manifestPath = join(dir, PACKAGE_ROOT_FILES.manifest)
  const publicKeyPath = join(dir, PACKAGE_ROOT_FILES.signingPublicKey)

  if (!existsSync(manifestPath)) {
    // Working Copy detection (#399), gated on the manifest's ABSENCE: the
    // marker is unsigned and confers nothing, so when a manifest exists it is
    // verified regardless of any marker — a tamperer cannot downgrade a
    // failing package to "not verifiable" without also removing the manifest,
    // which the marker-less branch below still reports as FAIL.
    const markerPath = join(dir, WORKING_COPY_MARKER_FILENAME)
    if (existsSync(markerPath)) {
      let marker: unknown
      try {
        marker = JSON.parse(readFileSync(markerPath, 'utf-8'))
      } catch {
        marker = undefined
      }
      if (WorkingCopyMarkerSchema.safeParse(marker).success) {
        return {
          pass: false,
          checks,
          notVerifiable: {
            reason:
              `${WORKING_COPY_MARKER_FILENAME} identifies this as a Birdbrain Working Copy — ` +
              'a non-evidentiary export with no manifest, no signing key and no ' +
              'certification. There is nothing to verify.'
          }
        }
      }
      // An unreadable or wrong-class marker is no marker of ours: fall through
      // to the missing-manifest FAIL rather than inventing a verdict from it.
    }
    add('manifest present', 'fail', 'manifest.jsonl missing from package')
    return { pass: false, checks }
  }
  if (!existsSync(publicKeyPath)) {
    add('signing key present', 'fail', 'signing-public-key.pem missing from package')
    return { pass: false, checks }
  }

  const manifestJsonl = readFileSync(manifestPath, 'utf-8')
  const publicKeyPem = readFileSync(publicKeyPath, 'utf-8')

  // §7.1 chain verification (root of trust).
  const chain = verifyManifestChainText(manifestJsonl, { publicKeyPem })
  // An entry from a newer schema stops verification here, before any further
  // check runs. Continuing would derive the active-capture set from the entries
  // preceding the unreadable one and then report every capture recorded at or
  // after it as missing from the package and absent from the manifest — a page
  // of tamper-shaped FAILs produced by this verifier's age, which is the false
  // accusation X25 exists to prevent.
  if (chain.unsupported) {
    const reason = describeUnsupportedEntry(chain.unsupported)
    add('manifest chain', 'skip', reason)
    return { pass: false, checks, unsupported: { reason } }
  }
  if (chain.valid) {
    add('manifest chain', 'pass')
  } else {
    add(
      'manifest chain',
      'fail',
      chain.brokenAt !== undefined ? `${chain.reason} (at index ${chain.brokenAt})` : chain.reason
    )
  }

  // Every schema-valid entry in manifest.jsonl AS SHIPPED. Only the two
  // structural cross-checks that must see the shipped head read this — the
  // export-entry linkage (§7.2b) and the evidence.json head comparison (§7.4).
  // Neither derives a fact about the case from it: both compare one package
  // file against another, and handing either the break-bounded head below would
  // report a chain break as a head mismatch, accusing an index nobody touched.
  const shippedEntries = parseManifestEntries(manifestJsonl)

  // Every fact this verifier derives about the case comes from here: the
  // shipped entries bounded by the chain's own verdict. When the chain reports
  // a break at `brokenAt`, nothing at or after that index contributes,
  // whichever reason fired — the parse and shape breaks `parseManifestEntries`
  // stops on itself, and equally the index-gap, linkage, hash, downgrade and
  // signature breaks that only the chain walk detects, which it did not (#691).
  // When the chain is valid this is every shipped entry.
  //
  // What this does NOT claim: the entries before a PARSE-stage break are
  // schema-valid but unverified, because the chain walk returns before the pass
  // that recomputes hashes and checks signatures ever runs. Bounding the set is
  // what stops untrusted lines from contributing rows; the `manifest chain`
  // FAIL above is what says the package is not trustworthy.
  //
  // The bound is not purely subtractive. A `deletion` or `timestamp` entry at
  // or past the break stops counting too, so a capture whose deletion sits
  // there returns to the active set and regains its §7.3 rows — PASSing ones
  // when the package holds its files — and a capture whose only timestamp entry
  // sits there loses its token. Both directions fail closed: an untrusted line
  // neither removes a capture from the report nor vouches for its time. The
  // package verdict is FAIL regardless, since §7.1 already failed.
  //
  // The `?? 0` is unreachable today — the one invalid outcome carrying no
  // `brokenAt` is `unsupported`, which returned above — and fails closed to the
  // empty set if a later outcome ever reaches here without one.
  const breakIndex = chain.valid ? undefined : (chain.brokenAt ?? 0)
  const entries = breakIndex === undefined ? shippedEntries : shippedEntries.slice(0, breakIndex)
  // The same entries when the chain FAILed, for the rows that quote an entry's
  // own values back to the reader rather than checking a file against them.
  const unverifiedEntries = new Set<ManifestEntry>(chain.valid ? [] : entries)

  // §7.1b Shared Case (schema 4). A package of a Shared Case encloses every
  // other member's chain as `manifest.<installationId>.jsonl` beside the
  // exporter's own. The package signing key is the exporter's, and the
  // exporter is any member: when its chain is the Owner's the roster is read
  // from it directly, otherwise the Owner's chain is located among the others
  // and its key trusted only once a `merge` the exporter signed anchors it
  // (`verifySharedCaseReplica`). A package of a fork also encloses the source
  // Case's other member chains under `lineage/<sourceCaseId>/`, and the walk
  // verifies that Case from the history before the fork's `import`. The walk
  // runs whenever a member or lineage chain is enclosed or the manifest
  // carries a schema-4 entry, so a single-member Case is verified exactly as
  // before. It does not run over a chain that already FAILed above: the
  // roster is read from a verified chain or not at all. Each exclusion an
  // Owner recorded is listed as an annotation, not a verdict: the excluded
  // Exhibit's entry stays in its author's chain.
  const { others: memberChains, lineage } = readSharedCaseChains(dir)
  // What the other members' verified chains add to this package's facts: their
  // accepted entries, the trusted time their stamps carry, and each Exhibit's
  // citation. Empty for a single-chain package.
  const remoteEntries: ManifestEntry[] = []
  // The same entries kept per chain, keyed as the walk keys them: Exhibit
  // Numbers are per member (decision 7), so a repeat is looked for in one
  // chain at a time.
  const remoteChains: Array<{ key: string; entries: ManifestEntry[] }> = []
  const remoteTrustedTimes = new Map<string, TrustedTimeResult>()
  const citationLabels = new Map<string, string>()
  // An `exhibit` carrying a `memberCode` is a Shared Case signal of its own: it
  // claims a citation prefix, and only a roster says whose prefix that is. A
  // package holding one and nothing else must not take the single-chain path
  // and keep an unvalidated prefix (#1518 review).
  const isShared =
    memberChains.length > 0 ||
    lineage.length > 0 ||
    entries.some(
      (e) =>
        SHARED_CASE_ENTRY_TYPES.has(e.type) || (e.type === 'exhibit' && e.memberCode !== undefined)
    )
  if (isShared && !chain.valid) {
    add('shared case', 'skip', 'not walked: the manifest chain FAILed, so no roster can be read')
  } else if (isShared) {
    const shared = verifySharedCaseReplica({
      local: { jsonl: manifestJsonl, publicKeyPem },
      others: memberChains,
      lineage
    })
    // Set only when "too old" is the whole of what the walk found: a definite
    // failure beside an unreadable chain is rendered below as the FAIL it is.
    if (shared.unsupported) {
      const reason = `${shared.outcome}: ${shared.reason}`
      add('shared case', 'skip', reason)
      return { pass: false, checks, unsupported: { reason } }
    }
    for (const [installationId, accepted] of shared.entries) {
      if (installationId === shared.localInstallationId) continue
      remoteEntries.push(...accepted)
      remoteChains.push({ key: installationId, entries: accepted })
    }
    for (const result of [shared.owner, ...shared.memberChains.values()]) {
      if (!result.valid) continue
      for (const [hash, time] of result.trustedTimes) remoteTrustedTimes.set(hash, time)
    }
    for (const { exhibitId, citation } of shared.citations.values()) {
      citationLabels.set(exhibitId, citation)
    }
    if (shared.valid) {
      // The schema the walk needed is named, so a reader holding an older
      // verifier knows which one it has to replace.
      const forks = shared.lineage
        .map(
          (source) => `; forked from Case ${source.sourceCaseId}, ${describeRoster(source.members)}`
        )
        .join('')
      add(
        'shared case',
        'pass',
        `manifest schema ${SHARED_CASE_SCHEMA_VERSION}; ${describeRoster(shared.members)}${forks}`
      )
    } else {
      for (const finding of shared.findings) {
        const status = finding.outcome === 'verifier-too-old' ? 'skip' : 'fail'
        add('shared case', status, `${finding.outcome}: ${finding.reason}`)
      }
    }
    for (const exclusion of shared.exclusions) {
      add(`exhibit ${exclusion.exhibitId} excluded`, 'skip', describeExclusion(exclusion))
    }
  }

  // §7.2 active-Exhibit set: every `capture` and `exhibit` entry whose id has
  // no later `deletion` entry. Deleted Exhibits are expected absent — not
  // required to have files. A `deletion` entry names any Exhibit id from schema
  // 3 on (X29), which is why one set of deleted ids covers both.
  //
  // In a Shared Case the set spans every member's accepted entries: a verified
  // remote chain asserts its Exhibits exist exactly as the exporter's does, so
  // the package owes their bytes and their index rows too. Only an Exhibit's
  // author deletes it (design decision 10), so a `deletion` written in one
  // chain does not remove an Exhibit another chain authored.
  const chains = [entries, remoteEntries]
  const caseEntries = chains.flat()
  const authoredIn = (chainEntries: ManifestEntry[]): Set<string> =>
    new Set(
      chainEntries.flatMap((e) =>
        e.type === 'capture' ? [e.captureId] : e.type === 'exhibit' ? [e.exhibitId] : []
      )
    )
  const allAuthored = authoredIn(caseEntries)
  const deletedIds = new Set<string>()
  for (const chainEntries of chains) {
    const authored = authoredIn(chainEntries)
    for (const e of chainEntries) {
      if (e.type !== 'deletion') continue
      if (authored.has(e.captureId) || !allAuthored.has(e.captureId)) deletedIds.add(e.captureId)
    }
  }
  const activeCaptures = caseEntries.filter(
    (e): e is Extract<ManifestEntry, { type: 'capture' }> =>
      e.type === 'capture' && !deletedIds.has(e.captureId)
  )
  const activeExhibits = caseEntries.filter(
    (e): e is Extract<ManifestEntry, { type: 'exhibit' }> =>
      e.type === 'exhibit' && !deletedIds.has(e.exhibitId)
  )

  // Exhibit Numbers as the CHAIN records them (X18): carried on an `exhibit`
  // entry, on a `capture` entry written since X46, and assigned to earlier
  // Captures by the one-time `renumber` entry. Never taken from evidence.json,
  // which is unsigned — a citation read off an untrusted index is not a
  // citation. A Capture ingested after its Case was renumbered and before X46
  // has no number in the chain at all, and the reports below name it by id
  // rather than inventing one.
  const exhibitNumbers = new Map<string, number>()
  for (const e of caseEntries) {
    if (e.type === 'exhibit') exhibitNumbers.set(e.exhibitId, e.exhibitNumber)
    else if (e.type === 'capture' && e.exhibitNumber !== undefined) {
      exhibitNumbers.set(e.captureId, e.exhibitNumber)
    } else if (e.type === 'renumber') {
      for (const assignment of e.assignments) {
        exhibitNumbers.set(assignment.exhibitId, assignment.exhibitNumber)
      }
    }
  }

  // How a row names an Exhibit: by its citation in a Shared Case, where two
  // members each hold an "Exhibit 1", and by its number otherwise.
  const exhibitLabels = new Map<string, number | string>([...exhibitNumbers, ...citationLabels])
  // The exporter's chain answers first; another member's fills what it lacks.
  const trustedTimes = new Map([...remoteTrustedTimes, ...chain.trustedTimes])
  // The "after" limit of each entry (#798), one chain at a time: the exporter's
  // when it verified, and each remote chain the walk accepted.
  const timeLimits = new Map(
    [chain.valid ? entries : [], ...remoteChains.map((remote) => remote.entries)].flatMap(
      (chainEntries) => [...entryTimeLimitsFromEntries(chainEntries)]
    )
  )

  // Where each active Exhibit's bytes sit in the package, which is also where
  // its Derived Files sit (D1). Built from the signed entries and the shared
  // layout helpers, so the directory the verifier looks in is the one the
  // exporter wrote to.
  const parentDirectories = new Map<string, string>()
  for (const capture of activeCaptures) {
    parentDirectories.set(capture.captureId, CAPTURE_PACKAGE_DIRECTORY)
  }
  for (const exhibit of activeExhibits) {
    parentDirectories.set(exhibit.exhibitId, exhibitPackageDirectory(exhibit.kind, exhibit.path))
  }

  // Whether the SIGNED chain carries the Exhibit model at all. This, and never
  // evidence.json's own `schemaVersion`, is what decides that the index owes an
  // `exhibits` list: the version field is unsigned and a downgrade must not buy
  // a bypass.
  const chainCarriesExhibitModel = caseEntries.some(
    (e) => e.type === 'exhibit' || e.type === 'derivation'
  )

  // The `derivation` entries the bound predicate may consider: break-bounded,
  // exactly like every other fact this verifier derives about the case.
  const derivationFacts: DerivationEntryFacts[] = caseEntries
    .filter((e): e is Extract<ManifestEntry, { type: 'derivation' }> => e.type === 'derivation')
    .map(({ caseId, parentExhibitId, outputPath, outputHash }) => ({
      caseId,
      parentExhibitId,
      outputPath,
      outputHash
    }))

  // Content-subject stamps only: a schema-4 `timestamp` with subject `entry`
  // binds a `merge` entry's hash and vouches for no Exhibit's bytes.
  const timestampEntries = caseEntries.filter(
    (e): e is Extract<ManifestEntry, { type: 'timestamp' }> =>
      e.type === 'timestamp' && e.subject !== 'entry'
  )

  // Content hashes whose only timestamp token sits at or past the break. The
  // package does carry a token for these captures, so the §7.3 SKIP below must
  // not report that the manifest holds none: "never timestamped" and "its time
  // anchor sits on a line this report has declared untrustworthy" are different
  // evidentiary readings and only the second is true here (#691).
  const untrustedTokenHashes = new Set(
    (breakIndex === undefined ? [] : shippedEntries.slice(breakIndex))
      .filter((e): e is Extract<ManifestEntry, { type: 'timestamp' }> => e.type === 'timestamp')
      .filter((e) => e.subject !== 'entry' && typeof e.tsaToken === 'string')
      .map((e) => e.captureContentHash)
  )

  // §7.2b export-entry.json (#398): the package's signed statement of its own
  // scope — the exact export-entry line appended to the live manifest when
  // this package was sealed, which the bundled manifest.jsonl (snapshotted
  // before that append) cannot contain. When the file is absent the package is
  // pre-scope (or its scope proof was stripped) and verification proceeds
  // unscoped — so a selection package with the file removed FAILs §7.3 for
  // every unselected capture rather than passing with its absences
  // unexplained. Which of the two it is, is §7.2c's question below.
  let selectionIds: Set<string> | undefined
  // The signed statement of what the package contained when it was sealed.
  let signedPackageHash: string | undefined
  // The entry once it verified, so that its signature covers the chain.
  let exportEntry: ExportEntry | undefined
  // Its row, which the empty-chain checks below change.
  const exportEntryRow: PackageCheck = { name: 'export entry', status: 'pass' }
  const exportEntryPath = join(dir, PACKAGE_ROOT_FILES.exportEntry)
  const exportEntryPresent = existsSync(exportEntryPath)
  if (exportEntryPresent) {
    // existsSync also passes for a directory or a file this process cannot
    // read; a throwing read must fail this check, not abort verification.
    let rawEntry: string | undefined
    try {
      rawEntry = readFileSync(exportEntryPath, 'utf-8')
    } catch (err) {
      add('export entry', 'fail', `export-entry.json unreadable: ${(err as Error).message}`)
    }
    if (rawEntry !== undefined) {
      const validated = validateExportEntry(rawEntry, shippedEntries, publicKeyPem)
      if ('reason' in validated) {
        add('export entry', 'fail', validated.reason)
      } else if ('unsupported' in validated) {
        // The entry states the package's scope and this build cannot read it,
        // so verification stops here, as it does at an unreadable chain line:
        // run unscoped, every capture the selection left out would FAIL as
        // missing, a tamper-shaped verdict produced by this verifier's age. A
        // check that already FAILed stays the verdict (X25: not for sale).
        const reason = `export-entry.json: ${describeUnsupportedEntry(validated.unsupported)}`
        add(
          'export entry',
          'skip',
          `${reason}. It states the package's scope, so no later check ran`
        )
        return checks.some((c) => c.status === 'fail')
          ? { pass: false, checks }
          : { pass: false, checks, unsupported: { reason } }
      } else {
        checks.push(exportEntryRow)
        exportEntry = validated.entry
        const { scope, captureIds } = validated.entry
        signedPackageHash = validated.entry.packageHash
        if (scope === 'selection' && captureIds !== undefined) {
          selectionIds = new Set(captureIds)
        }
      }
    }
  }

  // The trusted selection must itself reconcile against the chain: a selection
  // id with no active Exhibit entry is a claim the chain cannot bind bytes to,
  // and an unverifiable claimed member fails closed.
  //
  // `captureIds` carries Exhibit ids of every kind (#1156, D3): a Capture's
  // Exhibit id IS its capture id, so the signed field's shape is unchanged and
  // an id is reconciled against the Capture and Exhibit entries together.
  if (selectionIds) {
    const chainActiveIds = new Set([
      ...activeCaptures.map((c) => c.captureId),
      ...activeExhibits.map((e) => e.exhibitId)
    ])
    let scopeOk = true
    for (const id of selectionIds) {
      if (!chainActiveIds.has(id)) {
        scopeOk = false
        add(
          'export scope',
          'fail',
          `selection names exhibit ${id} with no active capture or exhibit entry in the ` +
            'verified manifest'
        )
      }
    }
    if (scopeOk) add('export scope', 'pass')
  }

  // Untrusted index: parsed for structure, used ONLY to detect index edits and
  // to help LOCATE timestamp files (§7.3). Never used to decide what to check.
  let evidence: ReturnType<typeof EvidencePackageSchema.parse> | undefined
  // `case.id` as the index states it, which the schema does not read.
  let indexedCaseId: unknown
  const evidencePath = join(dir, PACKAGE_ROOT_FILES.evidenceIndex)
  if (!existsSync(evidencePath)) {
    add('evidence.json present', 'fail', 'evidence.json missing from package')
  } else {
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(evidencePath, 'utf-8'))
    } catch (err) {
      add('evidence.json valid', 'fail', `evidence.json invalid: ${(err as Error).message}`)
    }
    if (raw !== undefined) {
      indexedCaseId = (raw as { case?: { id?: unknown } | null } | null)?.case?.id
      const result = EvidencePackageSchema.safeParse(raw)
      if (result.success) {
        evidence = result.data
        add('evidence.json valid', 'pass')
      } else {
        add(
          'evidence.json valid',
          'fail',
          `evidence.json invalid: ${result.error.issues[0]?.message}`
        )
      }
    }
  }

  // With entries in the manifest, `prevHash` ties the export entry to them. An
  // empty one leaves nothing to tie, so the entry must name the Case the index
  // names, or the first export entry of any Case would do (#2475). An index that
  // did not parse has its own FAIL above, so its files are not looked at here.
  const firstEntry = !isShared && shippedEntries.length === 0 ? exportEntry : undefined
  if (firstEntry) {
    const faults = [
      subfolderFault(evidence?.artifacts ?? []),
      caseFault(firstEntry, indexedCaseId)
    ].filter((fault) => fault !== undefined)
    if (faults.length > 0) {
      Object.assign(exportEntryRow, { status: 'fail', reason: faults.join('; ') })
    }
  }

  // §7.2c era gate (#853). §7.2b is presence-gated, and a CASE-scoped package
  // has no unselected captures whose absence would fire §7.3, so deleting
  // export-entry.json used to skip the §7.5 packageHash binding in silence.
  // `evidence.json`'s own schemaVersion is what separates the two eras: every
  // build from EXPORT_ENTRY_REQUIRED_SCHEMA_VERSION on ships an export entry
  // with every evidence package, so an index at or above it states that this
  // package was sealed with one, and the file's absence is a removal rather
  // than an age. That cutoff is frozen at 2 rather than tracking the writer's
  // EVIDENCE_INDEX_SCHEMA_VERSION, so a later index bump cannot walk it forward
  // and re-admit a stripped v2 package. Below it the index settles nothing:
  // builds before #398 wrote no entry, but builds from #398 until v2 wrote one
  // under version 1 too, so a v1 package with no entry is either old or
  // stripped. It keeps verifying exactly as before — as a SKIP, not silence, so
  // the leniency and what it cost are on the report, and the reason says the
  // verifier cannot tell which.
  //
  // What this does NOT claim: a v1 package sealed with an entry still PASSes
  // with that one file deleted, and since evidence.json is unsigned (see the
  // trust model above) a v2 package does too once schemaVersion is also
  // rewritten to 1. The same two edits hide entries cut from the end of the
  // chain (#2614), which the SKIP below says. Both residuals are unchanged from
  // #836, not introduced here, and closing them needs an anchor the package's
  // SIGNED material carries. What the gate does buy: the strip is loud for
  // every package this build and later seal. An unreadable evidence.json gets
  // no era row at all — the era is its statement to make, and its own FAIL
  // above already stands.
  //
  // A Shared Case carries that anchor (#2658). Birdbrain wrote export entries
  // before it wrote Shared Cases, so a package that shows any sign of one was
  // sealed with an export entry, whatever its index states or fails to state.
  if (!exportEntryPresent) {
    if (evidence && evidence.schemaVersion >= EXPORT_ENTRY_REQUIRED_SCHEMA_VERSION) {
      add(
        'export entry',
        'fail',
        `export-entry.json missing from package: evidence.json states schema version ` +
          `${evidence.schemaVersion}, and every package at or above version ` +
          `${EXPORT_ENTRY_REQUIRED_SCHEMA_VERSION} was sealed with a signed export entry`
      )
    } else if (isShared) {
      add(
        'export entry',
        'fail',
        'export-entry.json missing from package: every Shared Case package was sealed with a ' +
          'signed export entry, so the file was removed, and entries may have been removed from ' +
          'the end of the chain'
      )
    } else if (evidence && chain.valid && shippedEntries.length === 0) {
      // An empty chain with nothing signed beside it is missing input, not a
      // Case that held no evidence: only an export entry can say that (#2475).
      add(
        'export entry',
        'fail',
        'manifest.jsonl holds no entries and the package has no export-entry.json, so nothing ' +
          'signed states what the Case held at export'
      )
    } else if (evidence) {
      add(
        'export entry',
        'skip',
        `no export-entry.json, and evidence.json states schema version ` +
          `${evidence.schemaVersion}, below the version ` +
          `${EXPORT_ENTRY_REQUIRED_SCHEMA_VERSION} from which every package was sealed with ` +
          `one. Packages at version ${evidence.schemaVersion} were written both before export ` +
          'entries and after, so this verifier cannot tell which this package is: an ' +
          'old one, or one whose entry was removed. Its artifact index was not bound to a ' +
          'signed statement of what was packaged, and entries may have been removed from the ' +
          'end of the chain'
      )
    }
  }

  // §7.3 per-active-capture binding (chain -> files).
  for (const cap of activeCaptures) {
    // Scoped verification (#398): a chain capture outside the signed selection
    // is absent by design — the verified export entry records its exclusion —
    // so its absence is not evidence loss. One SKIP keeps the exclusion
    // visible; captures inside the selection keep the full strict checks.
    if (selectionIds && !selectionIds.has(cap.captureId)) {
      add(`capture ${cap.captureId}`, 'skip', 'outside the signed export selection — not packaged')
      continue
    }
    const mhtmlPath = join(dir, capturePagePath(cap.captureId))
    const name = `capture ${cap.captureId} content`
    if (!existsSync(mhtmlPath)) {
      add(name, 'fail', `capture ${cap.captureId}: content file missing from package`)
    } else if (sha256File(mhtmlPath) !== cap.contentHash) {
      add(name, 'fail', `capture ${cap.captureId}: content hash does not match manifest`)
    } else {
      add(name, 'pass')
    }

    // The Egress fields (ADR-0032), stated as annotations rather than checks:
    // they live only in the signed entry, which the manifest chain row already
    // reports on, so each row is a SKIP that reports what the entry records. An
    // entry carrying none of them adds no row. Behind a FAILed chain the
    // exporter's entries are unverified (see `entries` above), so their values
    // are not quoted as signed: a forged label would read as the Operator's.
    const egress = describeEgress(cap)
    if (unverifiedEntries.has(cap)) {
      if (egress !== undefined || cap.userAgent !== undefined) {
        add(
          `capture ${cap.captureId} egress`,
          'skip',
          "not reported: the manifest chain FAILed, so this entry's Egress fields are unverified"
        )
      }
    } else {
      if (egress) add(`capture ${cap.captureId} egress`, 'skip', egress)
      if (cap.userAgent !== undefined) {
        add(
          `capture ${cap.captureId} user agent`,
          'skip',
          `the signed capture entry records user agent ${JSON.stringify(cap.userAgent)}`
        )
      }
    }

    // Screenshot — content-addressed by its own sha256, which equals the signed
    // `screenshotHash`. Absent hash => grandfathered SKIP; present hash with a
    // missing file => FAIL.
    const shotName = `capture ${cap.captureId} screenshot`
    if (cap.screenshotHash === undefined) {
      add(shotName, 'skip')
    } else {
      const shotPath = join(dir, screenshotPath(cap.screenshotHash))
      if (!existsSync(shotPath)) {
        add(shotName, 'fail', `capture ${cap.captureId}: screenshot file missing`)
      } else if (sha256File(shotPath) !== cap.screenshotHash) {
        add(shotName, 'fail', `capture ${cap.captureId}: screenshot hash does not match manifest`)
      } else {
        add(shotName, 'pass')
      }
    }

    // The Transaction Record, the headers row that states what it holds of the
    // credential headers, and the PDF (capture engine, schema 6).
    const transactionRecord = bindContentAddressed(
      dir,
      cap.transactionRecordHash,
      transactionRecordPath,
      `capture ${cap.captureId}: Transaction Record`,
      'Transaction Record'
    )
    add(
      `capture ${cap.captureId} transaction record`,
      transactionRecord.status,
      transactionRecord.reason
    )
    const replacedHeaders = describeReplacedHeaders(cap, unverifiedEntries.has(cap))
    if (replacedHeaders !== undefined) {
      add(`capture ${cap.captureId} transaction record headers`, 'skip', replacedHeaders)
    }
    const pdf = bindContentAddressed(
      dir,
      cap.pdfHash,
      pdfPath,
      `capture ${cap.captureId}: PDF`,
      'PDF'
    )
    add(`capture ${cap.captureId} pdf`, pdf.status, pdf.reason)

    // Timestamp — STRUCTURAL only: locate the .tst (untrusted name), byte-bind
    // it to the SIGNED `tsaToken`, and check the token's imprint == contentHash.
    // Canonical TSA verification is the runbook's `openssl ts -verify`.
    // The trusted-time axis (rfc3161/pending/none) is resolved by verify-core
    // from the same verified entries (#161) and surfaced in the check reason.
    const tsName = `capture ${cap.captureId} timestamp`
    const axis = trustedTimes.get(cap.contentHash)
    const tsEntry = tokenEntryFor(timestampEntries, cap.contentHash)
    if (!tsEntry || typeof tsEntry.tsaToken !== 'string') {
      // No trusted token to byte-bind. Report the axis: an eligible v2 capture
      // is 'pending'; a legacy/grandfathered one is 'none'. Either way not a
      // FAIL. When the token exists but sits past the break there is no axis to
      // report — `chain.trustedTimes` is empty on a broken chain — and printing
      // 'none — no timestamp token in the manifest' over a manifest that holds
      // one would invite the reader to conclude the capture was never
      // timestamped, which is a different and wrong inference (#691).
      if (untrustedTokenHashes.has(cap.contentHash)) {
        add(
          tsName,
          'skip',
          `no trustworthy timestamp: the manifest's token for this capture is at or ` +
            `past the chain break at index ${breakIndex}`
        )
      } else {
        // A Duplicate states no limit, as in the documents (#798).
        const limit = cap.method === 'duplicate' ? undefined : timeLimits.get(cap)
        const after = limit
          ? `. ${timeLimitStatement(limit)} Structural (imprint only); run ` +
            `\`openssl ts -verify\` on ${timesDisagree(limit) ? "those entries' tokens" : "that entry's token"} for TSA authenticity`
          : ''
        add(
          tsName,
          'skip',
          `${axis?.trustedTime ?? 'none'} — no timestamp token in the manifest${after}`
        )
      }
    } else {
      const signedToken = Buffer.from(tsEntry.tsaToken, 'base64')
      const tstPath = locateTimestampFile(
        dir,
        cap.captureId,
        evidence?.captures.find((c) => c.id === cap.captureId)?.timestampTokenPaths ?? [],
        signedToken
      )
      if (!tstPath) {
        add(tsName, 'fail', `capture ${cap.captureId}: timestamp token file missing`)
      } else {
        const fileBytes = readFileSync(tstPath)
        if (!fileBytes.equals(signedToken)) {
          add(
            tsName,
            'fail',
            `capture ${cap.captureId}: timestamp token does not match the signed manifest`
          )
        } else {
          let imprint: string | undefined
          try {
            imprint = parseTimestampToken(signedToken).messageImprintHex
          } catch {
            imprint = undefined
          }
          if (imprint !== cap.contentHash) {
            add(
              tsName,
              'fail',
              `capture ${cap.captureId}: timestamp imprint does not bind this capture`
            )
          } else {
            const who = axis?.tsaName ? ` per ${axis.tsaName}` : ''
            add(
              tsName,
              'pass',
              `${axis?.trustedTime ?? 'none'}${who} — structural (imprint + bytes); ` +
                'run `openssl ts -verify` for TSA authenticity'
            )
          }
        }
      }
    }
  }

  // §7.3b per-Exhibit binding, chain -> files (ADR-0023, #1156). Every
  // committed Exhibit of every other kind gets the treatment a Capture gets
  // above: the chain says it exists, so the package must enclose its bytes at
  // the path the signed entry records and those bytes must hash to the digest
  // the entry carries.
  //
  // These rows come from the break-bounded `entries`, so a FAILing chain covers
  // only the Exhibit entries preceding its break and an Exhibit appended past
  // one gets no row at all (#691) — the same bound, with the same caveat, the
  // capture rows carry.
  for (const exhibit of activeExhibits) {
    const name = `exhibit ${exhibit.exhibitId}`
    const label = `${exhibitLabel(exhibit.exhibitId, exhibitLabels)} (${exhibit.kind})`
    if (selectionIds && !selectionIds.has(exhibit.exhibitId)) {
      add(name, 'skip', `${label}: outside the signed export selection — not packaged`)
      continue
    }
    const relPath = exhibitPackagePath(exhibit.path)
    const filePath = safeJoin(dir, relPath)
    if (!filePath) {
      add(name, 'fail', `${label}: the path in its signed entry escapes the package`)
    } else if (!existsSync(filePath)) {
      add(name, 'fail', `${label}: ${relPath} is missing from the package`)
    } else if (sha256File(filePath) !== exhibit.contentHash) {
      add(name, 'fail', `${label}: ${relPath} does not match the contentHash in its signed entry`)
    } else {
      add(name, 'pass', `${label} at ${relPath}`)
    }

    // Timestamp — the same STRUCTURAL check a Capture's token gets, for the
    // same reason it gets one: committing an Exhibit runs the same RFC 3161
    // path ingesting a Capture does (X26), the exporter encloses the token and
    // the certification asserts a trusted time off it. Saying nothing here
    // while `verify.sh` requires the file and the certification names the
    // authority is the silence X44 rejects, and it left two shipped verifiers
    // disagreeing about what a package must contain.
    const tsName = `exhibit ${exhibit.exhibitId} timestamp`
    const axis = trustedTimes.get(exhibit.contentHash)
    const tsEntry = tokenEntryFor(timestampEntries, exhibit.contentHash)
    if (!tsEntry || typeof tsEntry.tsaToken !== 'string') {
      if (untrustedTokenHashes.has(exhibit.contentHash)) {
        add(
          tsName,
          'skip',
          `${label}: no trustworthy timestamp — the manifest's token for it is at or past the ` +
            `chain break at index ${breakIndex}`
        )
      } else {
        add(
          tsName,
          'skip',
          `${label}: ${axis?.trustedTime ?? 'none'} — no timestamp token in the manifest`
        )
      }
    } else {
      const signedToken = Buffer.from(tsEntry.tsaToken, 'base64')
      const indexed =
        evidence?.exhibits?.find((row) => row.id === exhibit.exhibitId)?.timestampTokenPaths ?? []
      const tstPath = locateTimestampFile(dir, exhibit.exhibitId, indexed, signedToken)
      if (!tstPath) {
        add(tsName, 'fail', `${label}: timestamp token file missing`)
      } else if (!readFileSync(tstPath).equals(signedToken)) {
        add(tsName, 'fail', `${label}: timestamp token does not match the signed manifest`)
      } else {
        let imprint: string | undefined
        try {
          imprint = parseTimestampToken(signedToken).messageImprintHex
        } catch {
          imprint = undefined
        }
        if (imprint !== exhibit.contentHash) {
          add(tsName, 'fail', `${label}: timestamp imprint does not bind this exhibit`)
        } else {
          const who = axis?.tsaName ? ` per ${axis.tsaName}` : ''
          add(
            tsName,
            'pass',
            `${label}: ${axis?.trustedTime ?? 'none'}${who} — structural (imprint + bytes); ` +
              'run `openssl ts -verify` for TSA authenticity'
          )
        }
      }
    }
  }

  // §7.3c Exhibit Numbers issued twice (X48). One row per number a chain
  // assigns to more than one Exhibit, each chain on its own, and only over a
  // chain that verified: a line that did not is not its writer's assignment.
  // An Integrity Exception and not a FAIL, because every entry carrying the
  // number verified; what the row states is that a citation of the number
  // names more than one Exhibit. The exporter's own chain comes first,
  // unlabelled.
  const numberedChains = [...(chain.valid ? [{ key: undefined, entries }] : []), ...remoteChains]
  for (const { key, entries: chainEntries } of numberedChains) {
    for (const repeat of findRepeatedExhibitNumbers(chainEntries)) {
      const where = key === undefined ? '' : ` in the chain of ${key}`
      add(
        `exhibit number ${repeat.exhibitNumber}${where}`,
        'exception',
        describeRepeatedExhibitNumber(repeat)
      )
    }
  }

  // §7.3d receipt stamps (#1515, design decision 15). A `timestamp` with
  // `subject: 'entry'` binds a `merge` entry's Entry Hash and vouches for no
  // Exhibit's bytes, so it gets a row of its own over the same chains the
  // Exhibit Number rows walk, each chain on its own: a receipt stamp sits in
  // the chain of the installation that wrote the `merge`. STRUCTURAL only,
  // like the content rows: the token's imprint against the `merge` entry's
  // hash, with `openssl ts -verify` in VERIFY.md as the authenticity check. A
  // `merge` with no receipt stamp gets no row, so a package written before
  // receipt stamps existed reports exactly as it did.
  //
  // A stamp over any other entry is a chain anchor (#586) and gets a row under
  // its own index, on the same structural terms. One that names no earlier
  // entry of its chain fails the package: no build writes such a stamp, and
  // its signed line claims a time for an entry the chain does not hold.
  for (const { key, entries: chainEntries } of numberedChains) {
    const where = key === undefined ? '' : ` in the chain of ${key}`
    const { merges, unbound } = receiptStampsFromEntries(chainEntries)
    const { anchors, unheld } = chainAnchorsFromEntries(chainEntries)
    // Every service's token gets a row (#587), with what the others over its entry and
    // the ones before it say beside it.
    const words = entryStampWords(chainEntries, anchors)
    for (const { mergeIndex, stamps } of merges) {
      stamps.forEach(({ index }, position) => {
        const { stated, notes } = words.get(index) ?? { stated: 'rfc3161', notes: '' }
        add(
          `merge ${mergeIndex} receipt timestamp${position === 0 ? '' : `, entry ${index}`}${where}`,
          'pass',
          `${stated} — the token at index ${index} ` +
            `anchors the Entry Hash of merge entry ${mergeIndex} and no Exhibit's content; ` +
            `structural (imprint only); run \`openssl ts -verify\` for TSA authenticity${notes}`
        )
      })
    }
    for (const stamp of unbound) {
      // Read below, with the anchors.
      if (stamp.reason === 'no-merge') continue
      const { index, mergeIndex } = stamp
      add(
        `merge ${mergeIndex} receipt timestamp${where}`,
        'fail',
        stamp.reason === 'no-token'
          ? `the receipt timestamp entry at index ${index} names merge entry ${mergeIndex} but ` +
              'carries no token'
          : `the receipt token at index ${index} names merge entry ${mergeIndex} but does not ` +
              'parse or attests another hash'
      )
    }

    const mergeIndexes = new Set(merges.map(({ mergeIndex }) => mergeIndex))
    for (const { index, anchoredIndex } of anchors) {
      if (mergeIndexes.has(anchoredIndex)) continue
      const { stated, notes } = words.get(index) ?? { stated: 'rfc3161', notes: '' }
      add(
        `chain anchor ${index}${where}`,
        'pass',
        `${stated} — the token anchors the ` +
          `Entry Hash of entry ${anchoredIndex}, which fixes every entry up to it, and no ` +
          "Exhibit's content; structural (imprint only); run `openssl ts -verify` for TSA " +
          `authenticity${notes}`
      )
    }
    for (const stamp of unheld) {
      const name = `chain anchor ${stamp.index}${where}`
      if (stamp.reason === 'no-earlier-entry') {
        add(
          name,
          'fail',
          `names no earlier entry of its chain (hash ${stamp.entryHash.slice(0, 12)})`
        )
      } else if (!mergeIndexes.has(stamp.anchoredIndex)) {
        add(
          name,
          'fail',
          stamp.reason === 'no-token'
            ? `names entry ${stamp.anchoredIndex} but carries no token`
            : `names entry ${stamp.anchoredIndex} but its token does not parse or attests another ` +
                'hash'
        )
      }
    }
  }

  // §7.3e enclosed roots (#587). A root is trusted for its fingerprint and never
  // for its file name, so each known file that is present must be the one
  // certificate this build knows, whether or not the index lists it. A pattern or
  // a path out of the index would let the package choose what is checked. A sound
  // root gets no row: a pass here would read as a token checked against it.
  for (const { name, rootFile, rootSha256 } of KNOWN_TSA_SERVICES) {
    if (!existsSync(join(dir, rootFile))) continue
    const fault = rootFault(join(dir, rootFile), rootSha256)
    if (!fault) continue
    add(
      `timestamp root ${rootFile}`,
      'fail',
      `${rootFile} is not the root of ${name} that Birdbrain encloses: ${fault}`
    )
  }

  // What evidence.json's `exhibits[].derivedFiles` must list, built from the
  // chain as the derivations are bound below. The index is untrusted, so the
  // chain is what says which Derived Files exist and what they hash to.
  const requiredDerivedFiles = new Map<
    string,
    Array<{ derivation: string; packagePath: string; entry: DerivationEntryFacts }>
  >()

  // Derived Files (X17, X37). Bound through the SAME predicate the app's verify
  // path uses (`bindDerivedFile`), because an app and a standalone verifier that
  // can disagree about one file mean one of them mis-attests. A Derived File is
  // cited by its parent and its derivation, never by a number of its own (X31),
  // so that is how a failure names it.
  for (const derivation of caseEntries) {
    if (derivation.type !== 'derivation') continue
    const name = `derivation ${derivation.derivation} of ${derivation.parentExhibitId}`
    // Every derivation the chain carries for a parent this package is expected
    // to hold, with the package path the layout puts it at. §7.5 reconciles
    // evidence.json's nested list against exactly this set.
    const expectedDerived = (parentId: string, packagePath: string): void => {
      const rows = requiredDerivedFiles.get(parentId) ?? []
      rows.push({ derivation: derivation.derivation, packagePath, entry: derivation })
      requiredDerivedFiles.set(parentId, rows)
    }
    const label = `${exhibitLabel(derivation.parentExhibitId, exhibitLabels)}, derivation \`${derivation.derivation}\``
    const parent = parentDirectories.get(derivation.parentExhibitId)
    if (parent === undefined) {
      // No active Capture or Exhibit entry answers for the parent: it was
      // deleted, or the chain never anchored it. Either way the package is not
      // expected to enclose a file derived from it, and binding bytes to an
      // entry whose parent nothing vouches for would be a claim about an
      // Exhibit this package does not contain.
      add(name, 'skip', `${label}: the verified chain holds no active parent exhibit for it`)
      continue
    }
    if (selectionIds && !selectionIds.has(derivation.parentExhibitId)) {
      add(name, 'skip', `${label}: outside the signed export selection — not packaged`)
      continue
    }
    const relPath = derivedFilePackagePath(parent, derivation.outputPath)
    expectedDerived(derivation.parentExhibitId, relPath)
    const filePath = safeJoin(dir, relPath)
    if (!filePath) {
      add(name, 'fail', `${label}: the output path in its signed entry escapes the package`)
      continue
    }
    if (!existsSync(filePath)) {
      add(name, 'fail', `${label}: ${relPath} is missing from the package`)
      continue
    }
    const bound = bindDerivedFile(
      {
        parentExhibitId: derivation.parentExhibitId,
        storedPath: derivation.outputPath,
        computedHash: sha256File(filePath)
      },
      derivationFacts
    )
    if (bound.status === 'verified') {
      add(name, 'pass', `${label} at ${relPath}`)
    } else if (bound.status === 'tampered') {
      add(name, 'fail', `${label}: ${relPath} does not match the outputHash in its signed entry`)
    } else {
      add(name, 'fail', `${label}: ${bound.reason}`)
    }
  }

  // §7.4 head cross-check (index integrity). Reads the shipped head, not the
  // break-bounded one: the question here is whether evidence.json still points
  // at the manifest it was written for. Comparing it against a truncated chain
  // would turn every chain break into a head-mismatch FAIL over an index the
  // package never touched, and the break is already reported above.
  if (evidence) {
    const head = shippedEntries.at(-1)
    const expectedIndex = head?.index ?? null
    const expectedHash = head?.entryHash ?? null
    const { manifestHeadIndex, manifestHeadHash } = evidence.verificationMaterials
    if (manifestHeadIndex !== expectedIndex || manifestHeadHash !== expectedHash) {
      add(
        'evidence.json head',
        'fail',
        "evidence.json's head does not match the last entry this verifier read from manifest.jsonl"
      )
    } else {
      add('evidence.json head', 'pass')
    }
  }

  // §7.5 evidence.json reconciliation (secondary). Scoped packages reconcile
  // the index against the signed selection (#398): the chain captures expected
  // in the index are those inside the selection, and an index row outside the
  // selection is as much a chain/index disagreement as one outside the chain.
  if (evidence) {
    const activeIds = new Set(activeCaptures.map((c) => c.captureId))
    const indexIds = new Set(evidence.captures.map((c) => c.id))
    const expectedIds = selectionIds
      ? new Set([...activeIds].filter((id) => selectionIds.has(id)))
      : activeIds
    let coverageOk = true
    for (const id of expectedIds) {
      if (!indexIds.has(id)) {
        coverageOk = false
        add('evidence.json coverage', 'fail', `evidence.json omits verified capture ${id}`)
      }
    }
    for (const id of indexIds) {
      if (activeIds.has(id) && selectionIds && !selectionIds.has(id)) {
        coverageOk = false
        add(
          'evidence.json coverage',
          'fail',
          `evidence.json lists capture ${id} outside the signed export selection`
        )
      }
      if (!activeIds.has(id)) {
        coverageOk = false
        // Still a FAIL, and still the same check (#622 ruling): the package's
        // index and its signed manifest disagree about what the case contains,
        // and softening that to a warning would change an evidentiary verdict.
        //
        // The deletion entry adds one fact and no more: the chain records this
        // id as deleted. It deliberately does NOT name a cause. Two different
        // inputs reach this branch with byte-identical evidence — an export
        // taken during the #622 crash window, and an evidence.json edited to
        // re-add a capture the chain legitimately deleted — and nothing else
        // in this module separates them. `evidence.json head` compares only the
        // head index and hash, so a captures-array edit does not trip it, and
        // the artifact sweep walks evidence.json's own list, so it does not
        // either. This check is the only one that fires on that tamper. Naming
        // an interrupted delete here would hand the tamperer a benign
        // explanation, and would infer a fact about the exporting database from
        // evidence.json, which line 129 declares untrusted.
        add(
          'evidence.json coverage',
          'fail',
          deletedIds.has(id)
            ? `evidence.json lists capture ${id} absent from the verified manifest: the chain ` +
                'records it as deleted'
            : `evidence.json lists capture ${id} absent from the verified manifest`
        )
      }
    }
    if (coverageOk) add('evidence.json coverage', 'pass')

    // The same reconciliation over the `exhibits` list (#1156), run whenever the
    // SIGNED CHAIN carries the Exhibit model — an `exhibit` or `derivation`
    // entry — or the index itself declares schemaVersion 2 or above.
    //
    // The chain is the trigger, not `schemaVersion`, because that field lives
    // in the same unsigned file as the list it would gate: a tamperer who
    // deleted `exhibits` and set `schemaVersion` back to 1 skipped the check
    // entirely. A package whose chain carries no Exhibit entries and whose
    // index declares version 1 is a genuine pre-#1156 package and is
    // reconciled on `captures` alone, exactly as it always was.
    if (chainCarriesExhibitModel || evidence.schemaVersion >= 2) {
      const indexedExhibitIds = new Set((evidence.exhibits ?? []).map((e) => e.id))
      const chainActiveIds = new Set([
        ...activeCaptures.map((c) => c.captureId),
        ...activeExhibits.map((e) => e.exhibitId)
      ])
      const expected = selectionIds
        ? new Set([...chainActiveIds].filter((id) => selectionIds.has(id)))
        : chainActiveIds
      let exhibitCoverageOk = true
      if (evidence.exhibits === undefined) {
        exhibitCoverageOk = false
        add(
          'evidence.json exhibits',
          'fail',
          chainCarriesExhibitModel
            ? 'evidence.json carries no exhibits list, but the verified manifest anchors ' +
                'exhibits or derived files'
            : `evidence.json declares schemaVersion ${evidence.schemaVersion} but carries no exhibits list`
        )
      }
      for (const id of expected) {
        if (!indexedExhibitIds.has(id)) {
          exhibitCoverageOk = false
          add('evidence.json exhibits', 'fail', `evidence.json omits verified exhibit ${id}`)
        }
      }
      for (const id of indexedExhibitIds) {
        if (!chainActiveIds.has(id)) {
          exhibitCoverageOk = false
          add(
            'evidence.json exhibits',
            'fail',
            deletedIds.has(id)
              ? `evidence.json lists exhibit ${id} absent from the verified manifest: the chain ` +
                  'records it as deleted'
              : `evidence.json lists exhibit ${id} absent from the verified manifest`
          )
        } else if (selectionIds && !selectionIds.has(id)) {
          exhibitCoverageOk = false
          add(
            'evidence.json exhibits',
            'fail',
            `evidence.json lists exhibit ${id} outside the signed export selection`
          )
        }
      }
      // Every SIGNED field of an indexed row against the entry that anchors it.
      // The loops above compare id SETS only, so a row keeping its id while its
      // hash, number, kind, origin and path were all rewritten reconciled
      // clean — and evidence.json is what report.html and the certification
      // render, so an unchecked field is a fabricated Exhibit behind a PASS.
      // Only rows the chain answers for are reconciled here: one it does not is
      // already a coverage FAIL above and has no entry to compare against.
      const exhibitEntriesById = new Map(activeExhibits.map((e) => [e.exhibitId, e]))
      const captureEntriesById = new Map(activeCaptures.map((c) => [c.captureId, c]))
      for (const row of evidence.exhibits ?? []) {
        const mismatch = (field: string, indexed: unknown, signed: unknown): void => {
          exhibitCoverageOk = false
          add(
            'evidence.json exhibits',
            'fail',
            `evidence.json records ${field} \`${String(indexed)}\` for exhibit ${row.id}, but ` +
              `its signed entry records \`${String(signed)}\``
          )
        }
        const entry = exhibitEntriesById.get(row.id)
        if (entry) {
          if (row.contentHash !== entry.contentHash) {
            mismatch('contentHash', row.contentHash, entry.contentHash)
          }
          if (row.kind !== entry.kind) mismatch('kind', row.kind, entry.kind)
          if (row.origin !== entry.origin) mismatch('origin', row.origin, entry.origin)
          if (row.name !== entry.name) mismatch('name', row.name, entry.name)
          // `path` is null when the export could not read the bytes, which the
          // per-Exhibit check above already FAILs; a non-null path is a claim
          // about where the package holds them and has to be the one the signed
          // storage path maps to.
          const expected = exhibitPackagePath(entry.path)
          if (row.path !== null && row.path !== expected) mismatch('path', row.path, expected)
        }
        const capture = captureEntriesById.get(row.id)
        if (capture) {
          if (row.contentHash !== capture.contentHash) {
            mismatch('contentHash', row.contentHash, capture.contentHash)
          }
          if (row.kind !== 'capture') mismatch('kind', row.kind, 'capture')
          // `method` is optional on a capture entry and omitted when the
          // acquiring path did not record one, so the row's origin is compared
          // only where the chain states one to compare it with.
          if (capture.method !== undefined && row.origin !== capture.method) {
            mismatch('origin', row.origin, capture.method)
          }
          const expected = capturePagePath(row.id)
          if (row.path !== null && row.path !== expected) mismatch('path', row.path, expected)
        }
        // From the chain's own numbering (X18), which for a Capture ingested
        // after its Case was renumbered and before X46 holds no number at all —
        // and a citation nothing signed is not one this check can contradict.
        const signedNumber = exhibitNumbers.get(row.id)
        if (signedNumber !== undefined && row.exhibitNumber !== signedNumber) {
          mismatch('exhibitNumber', row.exhibitNumber, signedNumber)
        }
      }
      if (exhibitCoverageOk) add('evidence.json exhibits', 'pass')

      // The nested Derived File rows, reconciled in both directions against the
      // chain (#1156 review A1). Without this a fabricated row plus its file
      // passed every check: the sweep proved the file matched its own row, and
      // nothing asked whether any `derivation` entry said the file existed —
      // which is precisely the provenance claim a nested row makes.
      let derivedOk = true
      for (const row of evidence.exhibits ?? []) {
        const required = requiredDerivedFiles.get(row.id) ?? []
        for (const listed of row.derivedFiles) {
          const candidate = required.find(
            (item) => item.derivation === listed.derivation && item.packagePath === listed.path
          )
          if (!candidate) {
            derivedOk = false
            add(
              'evidence.json derived files',
              'fail',
              `evidence.json lists derived file \`${listed.derivation}\` of exhibit ${row.id}, ` +
                'which the verified manifest does not anchor at that path'
            )
            continue
          }
          // Through the same predicate the bytes were bound with: the row's
          // own contentHash has to be the digest the signed entry records.
          const bound = bindDerivedFile(
            {
              parentExhibitId: candidate.entry.parentExhibitId,
              storedPath: candidate.entry.outputPath,
              computedHash: listed.contentHash
            },
            derivationFacts
          )
          if (bound.status !== 'verified') {
            derivedOk = false
            add(
              'evidence.json derived files',
              'fail',
              `evidence.json records a different digest for derived file ` +
                `\`${listed.derivation}\` of exhibit ${row.id} than its signed entry`
            )
          }
        }
        for (const item of required) {
          if (
            !row.derivedFiles.some(
              (listed) => listed.derivation === item.derivation && listed.path === item.packagePath
            )
          ) {
            derivedOk = false
            add(
              'evidence.json derived files',
              'fail',
              `evidence.json omits derived file \`${item.derivation}\` of exhibit ${row.id}, ` +
                'which the verified manifest anchors'
            )
          }
        }
      }
      // An Exhibit the index omits entirely is already a coverage FAIL above;
      // this states the derived-file half only when there were rows to check.
      if (derivedOk && requiredDerivedFiles.size > 0) {
        add('evidence.json derived files', 'pass')
      }
    }

    let sweepOk = true
    for (const artifact of evidence.artifacts) {
      const filePath = safeJoin(dir, artifact.path)
      if (!filePath) {
        sweepOk = false
        add(
          'evidence.json artifact sweep',
          'fail',
          `artifact ${artifact.path}: path escapes package`
        )
      } else if (!existsSync(filePath)) {
        sweepOk = false
        add('evidence.json artifact sweep', 'fail', `artifact ${artifact.path}: file missing`)
      } else if (sha256File(filePath) !== artifact.sha256) {
        sweepOk = false
        add(
          'evidence.json artifact sweep',
          'fail',
          `artifact ${artifact.path}: sha256 does not match evidence.json`
        )
      }
    }
    if (sweepOk) add('evidence.json artifact sweep', 'pass')

    // Binds the artifact index to the package's signed statement of itself
    // (#836). The sweep above proves each listed file matches its row; this
    // proves the ROW SET is the one that was sealed. Without it a tamperer can
    // edit or drop a packaged file AND its row in the unsigned evidence.json
    // and both checks stay silent — the gap that left notes.md (#399), which
    // has no manifest entry of its own, anchored only by a hash nothing
    // recomputed. Runs only when the package ships a validated export entry:
    // pre-scope packages (#398) carry no such statement, and their absence is
    // already handled unscoped above. Whether an absent entry is that age or a
    // removal is §7.2c's question, not this one — reaching here with no
    // `signedPackageHash` on a package that should have had one means §7.2c
    // has already FAILed it.
    if (signedPackageHash !== undefined) {
      const recomputed = packageHash(evidence.artifacts)
      if (recomputed === signedPackageHash) {
        add('package hash', 'pass')
      } else {
        add(
          'package hash',
          'fail',
          "evidence.json's artifact index does not match the packageHash in the signed export entry"
        )
      }
    }
  }

  const pass = !checks.some((c) => c.status === 'fail')
  // The package of a Case that held no evidence (#2475): its export entry is the
  // first entry of the chain, so it covers an empty manifest and nothing was cut
  // off. Said only once every check passed, because an emptied package can hold
  // the genuine first export entry of its Case, and `package hash` or the index
  // rows are what fail it. The Case and the time come from the signed entry: the
  // Case it was compared with is the unsigned index's.
  if (pass && firstEntry) {
    exportEntryRow.reason =
      'the Case held no evidence at export. The signed entry names Case ' +
      `${firstEntry.caseId} and the time ${firstEntry.timestamp}`
  }
  // Read from the version, not from the `signature` field: the schema allows
  // that field on a version 1 entry, where the chain walk never checks it, so a
  // forger could add a meaningless one. From version 2 up a chain that verified
  // has checked every signature.
  const holdsSignedEntry = entries.some(({ schemaVersion }) => schemaVersion >= 2)
  if (pass && !holdsSignedEntry && !exportEntry) {
    const reason =
      'no check failed, but no entry in manifest.jsonl is signed, so anyone could have ' +
      'written the chain'
    return { pass, checks, noSignedEntry: { reason } }
  }
  return { pass, checks }
}

type TimestampEntry = Extract<ManifestEntry, { type: 'timestamp' }>

// The entry whose token an Exhibit is checked by: the first that attests its
// Content Hash, which is the one the packager encloses (#1517). An entry can
// name a hash its token does not attest. When none attests it, the first string
// token stands, so the checks below fail it and say why.
function tokenEntryFor(
  timestampEntries: readonly TimestampEntry[],
  contentHash: string
): TimestampEntry | undefined {
  return (
    timestampEntries.find((entry) => stampFor(entry, contentHash)) ??
    timestampEntries.find(
      (entry) => entry.captureContentHash === contentHash && typeof entry.tsaToken === 'string'
    )
  )
}

// Locates a capture's `.tst` file. The file NAME carries no security weight —
// buildEvidenceZip dedupes token files by content hash and names each after the
// FIRST capture sharing that hash, so a capture is not guaranteed a
// `timestamps/{ownId}.tst`. The byte-binding to the signed `tsaToken` is the
// real check, so trusting the untrusted index/scan only to FIND the file is
// sound. Resolution order: the conventional own-id path, then the index's
// `timestampTokenPaths`, then any `timestamps/` file whose bytes match the
// signed token.
function locateTimestampFile(
  dir: string,
  exhibitId: string,
  indexedPaths: readonly string[],
  signedToken: Buffer
): string | undefined {
  const ownPath = join(dir, timestampTokenPath(exhibitId))
  if (existsSync(ownPath)) return ownPath

  for (const rel of indexedPaths) {
    const p = safeJoin(dir, rel)
    if (p && existsSync(p)) return p
  }

  const tsDir = join(dir, TIMESTAMP_PACKAGE_DIRECTORY)
  if (!existsSync(tsDir)) return undefined
  for (const file of readdirSync(tsDir)) {
    const p = join(tsDir, file)
    try {
      if (readFileSync(p).equals(signedToken)) return p
    } catch {
      // ignore unreadable entries
    }
  }
  return undefined
}
