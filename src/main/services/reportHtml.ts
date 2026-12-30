/**
 * Forensic report renderer for evidence-package exports (report.html).
 *
 * Replaces buildHtmlReport() in src/main/services/export.ts. Design decisions
 * that are load-bearing and should not be "tidied" away:
 *
 *  - Paper-first. The document is a flowing print document: @page owns the
 *    paper geometry (US Letter by default, A4 honoured via the size keyword
 *    swap in REPORT_PAGE_CSS), sections declare their own break behaviour, and
 *    every exhibit starts on a fresh sheet. There is no fixed-height sheet
 *    scaffolding, because generated content length is unbounded (long UAs,
 *    tall screenshots, long annotation legends) and fixed sheets silently clip.
 *
 *  - No page numbers are written into the HTML. Chromium does not support
 *    @page margin boxes, and counter(page) is unavailable outside them, so any
 *    number rendered here would be a guess. Numbering comes from the print
 *    engine: pass PDF_FOOTER_TEMPLATE to webContents.printToPDF (see the export
 *    at the bottom of this file) or let the browser's own print footer supply
 *    it. The contents module therefore indexes sections and exhibits, not
 *    pages.
 *
 *  - No package hash on the report. report.html is itself an artifact inside
 *    the package, and packageHash commits to artifact content, so printing the
 *    package hash here would be circular. The report points at manifest head +
 *    evidence.json instead.
 *
 *  - Greyscale-safe. Nothing in this document encodes meaning in colour: every
 *    state is spelled out in words. This survives photocopying, faxing and
 *    black-and-white printing, all of which happen to evidence exhibits.
 *
 *  - Modules are data. REPORT_MODULES is an ordered registry keyed by id; the
 *    caller passes the ids it wants, in the order it wants them. A module that
 *    has nothing to say returns null and is dropped, including from contents.
 */

import { randomBytes } from 'crypto'
import type {
  BoundTlsAbsence,
  Capture,
  DerivedFileVerification,
  ExhibitVerification,
  ExportOptions,
  ExportPreflight,
  HashVerification,
  InventoryAbsenceReason,
  LinkProvenance,
  PassiveCaptureRule,
  ScrollToLoadOutcome,
  TrustedTime,
  WaybackRef
} from '@shared/types'
import { LAUNCHED_CAPTURE_METHODS } from '@shared/types'
import type { SCREENSHOT_ABSENCE_REASONS } from '@shared/types'
import { ManifestEntrySchema } from '@shared/schemas'
import type { BoundTls, CaptureInventory, ScrollToLoadRecord } from '@shared/schemas'
import type { EntryTimeLimit, TrustedTimeResult } from '@shared/verify'
import {
  PIN_NUMBER_COLOR,
  PIN_NUMBER_DISTANCE,
  PIN_NUMBER_SIZE,
  PIN_OUTLINE_PATH
} from '@shared/pinMarker'
import { recordedHttpStatus } from '@shared/httpStatus'
import {
  OPERATOR_STATEMENT_TITLE,
  operatorAttribution,
  operatorLine,
  operatorStatement
} from '@shared/operatorStatement'
import { formatSnapshotDelta, isSnapshotOfUrl } from '@shared/wayback'
import type { DrawnByAuthor, ExhibitAnnotations } from '@main/services/reportAnnotations'
import type { DocumentPart } from '@main/services/packageFile'
import { KEY_COMPARISON, sentenceStart, stepRef } from '@main/services/verifyProcedure'
import {
  CAPTURE_PACKAGE_DIRECTORY,
  LINEAGE_DIRECTORY,
  TIMESTAMP_PACKAGE_DIRECTORY
} from '../../packages/evidence-package-layout/index'
import type { PackageFile } from '../../packages/evidence-package-contents/index'
import {
  TRUSTED_TIME_AUTHORITY_NOT_CONTACTED,
  TRUSTED_TIME_UNRECORDED_STAMPED_AT,
  timeLimitStatement,
  trustedTimeAttestingParty,
  trustedTimeLabel
} from '@shared/trustedTimeDisclosure'

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

/**
 * What the export package actually contains for one capture, as opposed to what
 * the capture record suggests it should. The renderer must never derive these
 * from proxies — a stored screenshotHash does not mean a screenshot was
 * packaged, and a capture id does not determine the timestamp token's filename
 * when duplicates share a content hash. The caller computes these from the same
 * manifest and filesystem snapshot the package is built from, so report.html
 * cannot cite a file the package does not contain.
 */
export interface PackagedArtifacts {
  /** `pages/<id>.mhtml`, or null when the archive could not be read. */
  pageArchive: string | null
  /** `screenshots/<sha256>.png`, or null when screenshots were not packaged. */
  screenshot: string | null
  /** `timestamps/<id>.tst`, or null when no token is packaged for this capture. */
  timestampToken: string | null
  /**
   * SHA-256 of the screenshot bytes this export actually read, which is what
   * the package stores and what the exhibit reproduces. Not the same as the
   * capture's recorded screenshotHash if the sidecar has changed since ingest —
   * the exhibit reports both when they disagree rather than picking one.
   */
  screenshotDigest: string | null
}

/**
 * Everything the report renders. This is the existing ExportData shape plus
 * fields the old renderer did not have access to: caseId, manifestHead,
 * toolVersion and packagedPaths.
 */
/**
 * Whether a capture's manifest entry carries a per-entry RSA signature.
 *
 * `unsigned-legacy` is a `schemaVersion` 1 entry: per-entry signing was added
 * after the chain itself, so entries written before it have no `signature`
 * field. manifestChain.ts grandfathers them deliberately — they verify on chain
 * linkage alone — but a reader must be able to tell them apart from a signed
 * entry without opening manifest.jsonl (#581).
 *
 * `no-entry` is a capture with no `capture` entry in the chain at all, which is
 * the older "legacy record" case the integrity axis already reports.
 */
export type EntrySignatureStatus = 'signed' | 'unsigned-legacy' | 'no-entry'

/**
 * The capture engine's fields on one Capture's signed `capture` entry
 * (docs/plans/2026-10-10-capture-engine-first-slice.md, D1). Each is set only
 * when the entry carries it.
 */
export interface CaptureEngineFacts {
  inventory?: CaptureInventory
  scrollToLoad?: ScrollToLoadRecord
  transactionRecordHash?: string
  boundTls?: BoundTls
  boundTlsAbsent?: BoundTlsAbsence
  pdfHash?: string
  // The entry, or for a Duplicate the entry it copies, was taken in a browser Birdbrain launched:
  // no Image Source Pinning ran, and the record keeps no body the browser returned as text.
  launchedBrowser?: true
  // The same for one taken through the Companion (#2380): no Image Source Pinning ran, and no
  // network recording did.
  throughCompanion?: true
  // A Duplicate whose source the entries given do not hold, and whose own entry fits only a copy
  // of a `companion` Capture. The report says neither that pinning ran nor that it did not.
  sourceNotRead?: true
}

const LAUNCHED_METHODS: ReadonlySet<string> = new Set(LAUNCHED_CAPTURE_METHODS)

type LaunchedCaptureMethod = (typeof LAUNCHED_CAPTURE_METHODS)[number]

/**
 * One Capture's capture engine fields as its entry records them, and whether
 * the chain holding that entry verified over the same read the entry came
 * from. The report quotes the values only when it did, as the package
 * verifier declines to quote an entry's values behind a FAILed chain.
 */
export interface CaptureEngineEntry {
  facts: CaptureEngineFacts
  chainVerified: boolean
  // The entry's own method when it is a launched one (#600), which states the Capture Scope.
  // Kept out of `facts`, as the two fields below are, so an entry with no capture engine field
  // still prints no capture engine block.
  launchedMethod?: LaunchedCaptureMethod
  // The Persona label a `launched` or `launched-passive` entry carries (#1833, #600, ruling 47).
  launchedPersonaLabel?: string
  // Which rule took a `launched-passive` entry (ruling 48).
  passiveRule?: PassiveCaptureRule
  // The Persona label a `background` entry carries: Birdbrain rendered the page through that
  // Persona's session (#543).
  backgroundPersonaLabel?: string
  // Set when the entry's own method is `companion` (#2380).
  companion?: true
}

// Whether a Duplicate's own entry fits only a copy of a `companion` Capture. A launched browser and
// the Companion alone write `page-not-recorded`, and a copy of a launched Capture carries that
// browser's family.
function fitsOnlyCompanionCopy({
  inventory,
  browserFamily
}: {
  inventory?: CaptureInventory
  browserFamily?: string
}): boolean {
  const record = inventory?.transactionRecord
  return (
    record?.present === false &&
    record.reason === 'page-not-recorded' &&
    browserFamily === undefined
  )
}

/**
 * The capture engine's fields per Capture, with a launched entry's method,
 * Persona label and passive rule, a background entry's Persona label and
 * whether the method is `companion`, read from the `capture` entries of the
 * manifest snapshot a package is built from, never from the `captures` row: its
 * mirror columns are a cache that Settings -> Database can edit (the plan's
 * D9). Keyed by the id the entry names, which is the chain id. An entry the
 * strict schema refuses yields nothing. This checks no hash or signature:
 * `chainVerified` is the caller's verdict on the chain the entries were read
 * from, and resolveExportCaptureEngine in export.ts reaches it by verifying that
 * same read. Where a Capture has more than one entry, the last one wins, as in
 * resolveEntrySignatures in export.ts. `sourceEntries` are the entries a
 * Duplicate's source is looked up in: in a Shared Case a member can duplicate
 * another member's Capture, whose entry is on that member's chain.
 */
export function resolveCaptureEngineFacts(
  entries: Record<string, unknown>[],
  chainVerified: boolean,
  sourceEntries: Record<string, unknown>[] = entries
): Map<string, CaptureEngineEntry> {
  const byCaptureId = new Map<string, CaptureEngineEntry>()
  const origins = new Map<string, { method?: string; duplicateOf?: string; contentHash: string }>()
  for (const raw of sourceEntries) {
    if (raw.type !== 'capture' || typeof raw.captureId !== 'string') continue
    const parsed = ManifestEntrySchema.safeParse(raw)
    if (parsed.success && parsed.data.type === 'capture') {
      const { method, duplicateOfCaptureId: duplicateOf, contentHash } = parsed.data
      origins.set(raw.captureId, { method, duplicateOf, contentHash })
    } else {
      origins.delete(raw.captureId)
    }
  }
  // A Duplicate signs its source's facts under its own method, so the source names the browser.
  const observingMethod = (captureId: string): string | undefined => {
    const seen = new Set<string>()
    let id: string | undefined = captureId
    while (id !== undefined && !seen.has(id)) {
      seen.add(id)
      const origin = origins.get(id)
      if (origin?.method !== 'duplicate') return origin?.method
      id = origin.duplicateOf
    }
    return undefined
  }
  // A Duplicate names its source by row id, and an archive import can give the row an id no entry
  // carries. The Duplicate has its source's Content Hash, so the entry that took those bytes still
  // names the method. Read for `companion` alone: a renamed launched source keeps the wording it
  // had, so a package without a `companion` Capture does not change (#2380).
  const companionHashes = new Set(
    [...origins.values()]
      .filter(({ method }) => method === 'companion')
      .map(({ contentHash }) => contentHash)
  )
  for (const raw of entries) {
    if (raw.type !== 'capture' || typeof raw.captureId !== 'string') continue
    const parsed = ManifestEntrySchema.safeParse(raw)
    const facts: CaptureEngineFacts = {}
    const launched: Pick<
      CaptureEngineEntry,
      'launchedMethod' | 'launchedPersonaLabel' | 'passiveRule'
    > = {}
    let backgroundPersonaLabel: string | undefined
    let companion = false
    if (parsed.success && parsed.data.type === 'capture') {
      const { inventory, scrollToLoad, transactionRecordHash, boundTls, boundTlsAbsent, pdfHash } =
        parsed.data
      if (inventory !== undefined) facts.inventory = inventory
      if (scrollToLoad !== undefined) facts.scrollToLoad = scrollToLoad
      if (transactionRecordHash !== undefined) facts.transactionRecordHash = transactionRecordHash
      if (boundTls !== undefined) facts.boundTls = boundTls
      if (boundTlsAbsent !== undefined) facts.boundTlsAbsent = boundTlsAbsent
      if (pdfHash !== undefined) facts.pdfHash = pdfHash
      // The entry's own method, exactly: a Duplicate re-anchors its source's Persona fields and
      // passive rule under its own method, and observed nothing in any browser. The schema
      // refuses a passive rule on a `launched` entry.
      const { method, personaLabel, passiveRule } = parsed.data
      if (method === 'launched' || method === 'launched-passive') {
        launched.launchedMethod = method
        if (personaLabel !== undefined) launched.launchedPersonaLabel = personaLabel
        if (passiveRule !== undefined) launched.passiveRule = passiveRule
      } else if (method === 'background') {
        backgroundPersonaLabel = personaLabel
      } else if (method === 'companion') {
        companion = true
      }
    }
    const hasFacts = Object.keys(facts).length > 0
    if (hasFacts) {
      const method = observingMethod(raw.captureId)
      if (method !== undefined && LAUNCHED_METHODS.has(method)) facts.launchedBrowser = true
      if (method === 'companion') facts.throughCompanion = true
      const own = parsed.data
      if (method === undefined && own?.type === 'capture' && own.method === 'duplicate') {
        if (companionHashes.has(own.contentHash)) facts.throughCompanion = true
        else if (fitsOnlyCompanionCopy(own)) facts.sourceNotRead = true
      }
    }
    if (
      hasFacts ||
      companion ||
      launched.launchedMethod !== undefined ||
      backgroundPersonaLabel !== undefined
    ) {
      byCaptureId.set(raw.captureId, {
        facts,
        chainVerified,
        ...launched,
        ...(backgroundPersonaLabel !== undefined ? { backgroundPersonaLabel } : {}),
        ...(companion ? { companion } : {})
      })
    } else {
      byCaptureId.delete(raw.captureId)
    }
  }
  return byCaptureId
}

// What the method means (the Companion design, D13), as report.html and certification.html print
// it for a package `holdsCompanionCapture` names; VERIFY.md has its own paragraph in
// verifyRunbook.ts.
export const COMPANION_METHOD_SENTENCES =
  "The method companion names a capture taken through the Birdbrain Companion in the Operator's " +
  'own browser, after the page had loaded. Such a capture is operator-witnessed. It holds no ' +
  'Transaction Record and no Bound TLS Details and records no HTTP status, and the page was not ' +
  'sent through the Egress.'

/**
 * Whether a Capture in this export has the method `companion` in its signed entry, never in its
 * row, which the Operator can edit. The three documents that say what the method means all ask
 * this. A chain that did not verify changes nothing here, because the sentences define a method
 * the exhibit prints anyway and quote nothing from the entry.
 */
export function holdsCompanionCapture(
  data: Pick<ReportData, 'captures' | 'chainIdByCaptureId' | 'captureEngineByCaptureId'>
): boolean {
  return data.captures.some(
    ({ id }) =>
      data.captureEngineByCaptureId.get(data.chainIdByCaptureId.get(id) ?? id)?.companion === true
  )
}

/**
 * A link Capture's source as its signed `capture` entry records it (ADR-0040), and whether
 * the chain holding that entry verified over the same read, as for CaptureEngineEntry.
 */
export interface LinkSourceEntry {
  link: LinkProvenance
  chainVerified: boolean
}

/**
 * The link provenance fields per Capture, read from the `capture` entries of the manifest
 * snapshot a package is built from, never from the `captures` row, which Settings ->
 * Database can edit. Keyed by the id the entry names, and the last entry for a Capture wins,
 * as in resolveCaptureEngineFacts; resolveExportLinkSources in export.ts supplies the verdict.
 */
export function resolveLinkSources(
  entries: Record<string, unknown>[],
  chainVerified: boolean
): Map<string, LinkSourceEntry> {
  const byCaptureId = new Map<string, LinkSourceEntry>()
  for (const raw of entries) {
    if (raw.type !== 'capture' || typeof raw.captureId !== 'string') continue
    const parsed = ManifestEntrySchema.safeParse(raw)
    const entry = parsed.success && parsed.data.type === 'capture' ? parsed.data : undefined
    const { linkedFromCaptureId, linkedFromContentHash, linkHref } = entry ?? {}
    if (linkedFromCaptureId && linkedFromContentHash && linkHref) {
      const link = { linkedFromCaptureId, linkedFromContentHash, linkHref }
      byCaptureId.set(raw.captureId, { link, chainVerified })
    } else byCaptureId.delete(raw.captureId)
  }
  return byCaptureId
}

/** One member of a Shared Case, as the export states it (#1511). */
export interface ExportSharedCaseMember {
  installationId: string
  memberCode: string
  operatorName: string
  role: 'owner' | 'member'
  revoked: boolean
}

/**
 * One `exclude` an Owner wrote (decision 10). The Exhibit stays in the package
 * with its bytes; the exclusion is listed, never applied by omission.
 */
export interface ExportSharedCaseExclusion {
  exhibitId: string
  /** The citation the chain resolves for the Exhibit, or null when none. */
  citation: string | null
  authorInstallationId: string
  /** The name the Owner wrote the `exclude` under, and when. */
  excludedBy: string
  excludedAt: string
  manifestIndex: number
  reason: string | null
  /** Set when the Owner of a Case this one was forked from wrote it. */
  sourceCaseId: string | null
  /**
   * Whether the Exhibit is in this export's scope. A selection export can
   * leave an excluded Exhibit out like any other; the exclusion is still
   * listed, and must not claim bytes the export does not carry.
   */
  inExport: boolean
}

/**
 * The Shared Case an export covers (#1511), read from the Shared Case walk
 * over the same chain snapshot the package encloses. The report, the
 * certification and evidence.json all state this one value, so they cannot
 * disagree about the roster or an exclusion.
 */
export interface ExportSharedCase {
  /** Whether the Shared Case walk passed at export, and its first finding when not. */
  verified: boolean
  finding: string | null
  members: ExportSharedCaseMember[]
  /** The rosters of the Cases this one was forked from, nearest first. */
  lineage: Array<{ sourceCaseId: string; members: ExportSharedCaseMember[] }>
  exclusions: ExportSharedCaseExclusion[]
  /** Package paths of the enclosed member and lineage chains. */
  chainPaths: string[]
}

/** `NK — Nadia K (Owner)`, and whether the member was revoked. */
export function describeSharedCaseMember(member: ExportSharedCaseMember): string {
  const role = member.role === 'owner' ? 'Owner' : 'member'
  return `${member.memberCode} — ${member.operatorName} (${role}${member.revoked ? ', revoked' : ''})`
}

/** Who excluded an Exhibit, when, and why, in one sentence. */
export function describeSharedCaseExclusion(exclusion: ExportSharedCaseExclusion): string {
  const exhibit = exclusion.citation
    ? `Exhibit ${exclusion.citation}`
    : `Exhibit ${exclusion.exhibitId}`
  const owner = exclusion.sourceCaseId ? `the Owner of Case ${exclusion.sourceCaseId}` : 'the Owner'
  const why = exclusion.reason ? `: ${exclusion.reason}` : ''
  const scope = exclusion.inExport ? '' : " (outside this export's selection, not enclosed)"
  return `${exhibit} was excluded by ${exclusion.excludedBy} (${owner}) at ${isoUtc(
    exclusion.excludedAt
  )}, manifest entry #${exclusion.manifestIndex}${why}${scope}`
}

/**
 * One Derived File as this export packages and reports it (X17, X31). It
 * carries no Exhibit Number of its own: a Derived File is cited by its parent
 * and its derivation, which is why `derivation` is the name shown.
 */
export interface ExportDerivedFile {
  id: string
  derivation: string
  toolVersion: string
  contentHash: string
  /** Storage-root-relative path, as the `derived_files` row records it. */
  storedPath: string
  /**
   * What the chain says about this file, in three states rather than two:
   *
   * - `anchored`: a `derivation` entry on the verified chain vouches for it.
   * - `no-entry`: no line names it at all (X34 — the legacy thumbnail the
   *   backfill could not anchor). The package does not enclose it and
   *   evidence.json does not list it.
   * - `chain-unverified`: a line names it and the chain does not verify. The
   *   file still ships, because the hold-back rule keys on a MISSING entry and
   *   not on a failing chain, and no document may say the entry is absent when
   *   it is sitting in the same package.
   */
  anchoring: 'anchored' | 'no-entry' | 'chain-unverified'
  /** Package-relative path, null when this export encloses nothing for it. */
  packagedPath: string | null
  manifestIndex: number | null
  /** Outcome of binding these bytes to the chain; absent when nothing ran. */
  verification?: DerivedFileVerification
}

/**
 * One committed non-Capture Exhibit as this export packages and reports it
 * (ADR-0023). The Capture fields a report exhibit carries — URL, page title,
 * capture environment — have no counterpart here: an attachment was supplied to
 * the operator rather than retrieved by Birdbrain, and the document says so
 * rather than leaving blanks that read as missing data.
 */
export interface ExportFileExhibit {
  id: string
  kind: string
  origin: string
  exhibitNumber: number
  /** The number as the document cites it: prefixed by Member Code in a Shared Case (#1510). */
  citation: string
  name: string
  contentHash: string
  storedPath: string | null
  sizeBytes: number | null
  committedAt: string
  manifestIndex: number | null
  /** Package-relative path, null for a non-package export or unreadable bytes. */
  packagedPath: string | null
  /** `timestamps/<id>.tst`, or null when no token is packaged for it. */
  timestampTokenPath: string | null
  derivedFiles: ExportDerivedFile[]
  trustedTime: TrustedTimeResult
  entrySignature: EntrySignatureStatus
  /** Outcome of the export's verification run; absent when none ran. */
  verification?: ExhibitVerification
}

export interface ReportData {
  caseId: string
  caseName: string
  caseDescription?: string
  dateRange: { first: string; last: string } | null
  exportTimestamp: string
  captures: Capture[]
  verifications: HashVerification[]
  /** captureId -> PNG, as reproduced in the report (may be annotated). */
  screenshots: Map<string, PackageFile>
  /** captureId -> what was drawn on its image, for a Capture whose annotations were read. */
  annotations: Map<string, ExhibitAnnotations>
  installationId: string
  operatorName: string
  operatorRole: string
  operatorOrganization: string
  tsaUrl: string
  /**
   * Whether the installation submits anything to the authority named by `tsaUrl`
   * (#1169). Optional and true when absent, matching the settings default: a
   * caller that predates the opt-out described an installation that timestamped.
   * A declined installation still names the configured authority, with a note
   * that it was not contacted (see the cover field below).
   */
  tsaEnabled?: boolean
  /**
   * The same resolution `trustedTimeByCaptureId` carries, pre-counted. Nothing in
   * this renderer reads it — every figure printed here is folded out of the rows
   * it appears beside — but ExportData aliases this shape, and evidence.json's
   * warnings block is counted from it.
   */
  preflight: ExportPreflight
  toolVersion: string
  /** Manifest state this report was generated against; null when unreadable. */
  manifestHead: { index: number; entryHash: string } | null
  /**
   * Per-capture packaged artefact paths, keyed by capture id. Empty for a
   * standalone HTML export, which produces no package — the report then cites no
   * file paths at all rather than pointing at a package that was never built.
   */
  packagedPaths: Map<string, PackagedArtifacts>
  /**
   * The id each Capture's signed entry names it by, keyed by capture id
   * (#1657). The same as the key unless an archive import renamed the row
   * after its entry was signed; the documents name a Capture by this id, which
   * is the one both verifiers look for. See resolveChainNames in export.ts.
   */
  chainIdByCaptureId: Map<string, string>
  /**
   * Whether an entry of the bundled chain verifies under a key an `import`
   * entry carries rather than under signing-public-key.pem (#1657), by the rule
   * the certification's per-run signing keys state.
   */
  entriesUnderCarriedKeys: boolean
  /**
   * Manifest-derived trusted time, keyed by capture id, resolved once from the
   * snapshot this package is built from and shared with `preflight` above — see
   * resolveExportTrustedTime in export.ts.
   */
  trustedTimeByCaptureId: Map<string, TrustedTimeResult>
  /**
   * The time each Capture's Manifest Entry was signed no earlier than (#798),
   * keyed by capture id, from the same manifest snapshot — see
   * resolveExportTimeLimits in export.ts. Only a Capture with no token of its
   * own has one, and one with no key here states no limit.
   */
  timeLimitByCaptureId: Map<string, EntryTimeLimit>
  /**
   * Per-entry signature status, keyed by capture id, resolved from the same
   * manifest snapshot — see resolveEntrySignatures in export.ts. A capture with
   * no key here is reported as `no-entry` rather than as signed (#581).
   */
  entrySignatureByCaptureId: Map<string, EntrySignatureStatus>
  /**
   * The capture engine's fields per Capture, keyed by chain id, resolved from
   * the same manifest snapshot — see resolveExportCaptureEngine in export.ts. A
   * Capture with no key renders no capture engine block.
   */
  captureEngineByCaptureId: Map<string, CaptureEngineEntry>
  /**
   * A link Capture's source per Capture, keyed by chain id, resolved from the same manifest
   * snapshot — see resolveExportLinkSources in export.ts. A Capture with no key prints no
   * link rows.
   */
  linkSourceByCaptureId: Map<string, LinkSourceEntry>
  /**
   * Captures the chain still claims — a `capture` entry with no matching
   * `deletion` entry — that this package does not contain. Resolved once by
   * resolveUnreconciledChainCaptures in export.ts and shared with evidence.json's
   * warnings block, so the document and the index cannot disagree (#580).
   */
  unreconciledChainCaptureIds: string[]
  /**
   * Whether tsa-root.pem is shipped for the configured TSA. False for a
   * non-default authority, where tsa-intermediates.pem holds only
   * certificates lifted from the tokens themselves — validating a token against
   * those is circular, and the verification instructions must say so rather than
   * implying the check establishes authenticity.
   */
  tsaTrustAnchorBundled: boolean
  /**
   * Pinned archive.org references, keyed by capture id (#401). Corroboration
   * only, and deliberately references rather than content: nothing here was
   * retrieved, hashed or packaged by Birdbrain, and a pin never converts a
   * replayed snapshot into a Capture (ADR-0002). Empty or absent for a capture
   * the operator pinned nothing to, which renders no block at all.
   */
  waybackRefsByCaptureId: Map<string, WaybackRef[]>
  /**
   * Committed non-Capture Exhibits in this export, in Exhibit Number order
   * (ADR-0023, #1156). A Capture is an Exhibit too, and its row lives in
   * `captures` above — splitting the two here is a rendering convenience, not a
   * second model: both are numbered from the one `exhibits` table and both are
   * cited by that number.
   */
  fileExhibits: ExportFileExhibit[]
  /**
   * Stored Exhibit Number per Capture, read from the `exhibits` table (X18).
   * Never derived from sort position: a number is a citation, and a citation
   * that moves when a capture is added or deleted cites nothing.
   */
  exhibitNumberByCaptureId: Map<string, number>
  /**
   * The citation per Capture (#1510): `NK-12` in a Shared Case, `12`
   * otherwise. An export always carries the Member Code when the Case has a
   * roster (decision 7); the number above still orders the rows.
   */
  exhibitCitationByCaptureId: Map<string, string>
  /**
   * Derived Files per Capture — the list thumbnail at head (X34) — keyed by
   * capture id, with the same packaging and verification treatment every other
   * Exhibit's Derived Files get.
   */
  derivedFilesByCaptureId: Map<string, ExportDerivedFile[]>
  /**
   * Selection scope (#398, ADR-0009): set when the operator exported a
   * selection rather than the whole case. The custody module states that the
   * Manifest covers the whole Case while the artifacts cover the selection, so
   * the mismatch reads as designed behaviour rather than as missing evidence.
   *
   * `excludedExhibitCount` states how many committed non-Capture Exhibits the
   * selection leaves out, the disclosure #985 established for notes: a reader
   * reconciling the package against the chain must be told the number rather
   * than left to count it.
   *
   * `omittedNoteCount` carries that same disclosure for the operator notes the
   * scope leaves behind (#985). It is zero when notes were excluded from the
   * export altogether — there is no notes.md for the reader to mistake for the
   * Case's complete work product then, so the custody module says nothing.
   */
  selectionScope: {
    selectedCaptureCount: number
    caseCaptureCount: number
    excludedExhibitCount: number
    omittedNoteCount: number
  } | null
  /** The Shared Case this export covers, or absent for a Case never shared or forked. */
  sharedCase?: ExportSharedCase | null
}

export type ReportModuleId =
  | 'cover'
  | 'contents'
  | 'scope'
  | 'methodology'
  | 'custody'
  | 'exhibitIndex'
  | 'exhibits'
  | 'verification'
  | 'signature'

/** Default order. Callers may reorder or drop any entry. */
export const DEFAULT_REPORT_MODULES: ReportModuleId[] = [
  'cover',
  'contents',
  'scope',
  'methodology',
  'custody',
  'exhibitIndex',
  'exhibits',
  'verification',
  'signature'
]

interface ReportModule {
  id: ReportModuleId
  /** Heading used in the document and in the contents index. */
  title: string
  /** Returns null when the module has nothing to render for this export. */
  render: (ctx: ReportContext) => string | null
}

interface ReportContext {
  data: ReportData
  options: ExportOptions
  exhibits: ExhibitView[]
  /** Committed non-Capture Exhibits, in Exhibit Number order (#1156). */
  fileExhibits: FileExhibitView[]
  /** Modules that actually rendered, in order — used by the contents index. */
  included: ReportModuleId[]
}

/**
 * The export's verification result, counted ONCE over the rows both the cover
 * and the "Manifest reference" section print (the #611 pattern the certification
 * already follows). Two derivations is what let the cover say 4 / 4, produced by
 * the verification run recorded in that section, over a section that said 1 of
 * 1 — or, on a selection of committed Exhibits alone, "No verification was run
 * for this export." Counted by the status of each verification result of this
 * export, never by the printed label, so rewording a label cannot change a figure.
 */
function verificationTally(ctx: ReportContext): { verified: number; total: number; ran: boolean } {
  const rows = exhibitRows(ctx)
  return {
    verified: rows.filter((row) => {
      const verification =
        row.entity === 'capture' ? row.view.verification : row.view.exhibit.verification
      return verification?.status === 'verified'
    }).length,
    total: rows.length,
    ran:
      ctx.data.verifications.length > 0 ||
      ctx.fileExhibits.some((exhibit) => exhibit.exhibit.verification !== undefined)
  }
}

/**
 * Every Exhibit the document lists, in stored Exhibit Number order across
 * kinds (X18). Captures are dropped when the operator excluded them; the other
 * kinds are not, because excluding captures is a statement about captures and
 * a package holding a committed attachment still has to account for it.
 */
type ExhibitRow =
  | { entity: 'capture'; number: number; citation: string; view: ExhibitView }
  | { entity: 'file'; number: number; citation: string; view: FileExhibitView }

function exhibitRows(ctx: ReportContext): ExhibitRow[] {
  const rows: ExhibitRow[] = ctx.options.include.captures
    ? ctx.exhibits.map((view) => ({
        entity: 'capture' as const,
        number: view.number,
        citation: view.citation,
        view
      }))
    : []
  for (const view of ctx.fileExhibits) {
    rows.push({ entity: 'file', number: view.number, citation: view.citation, view })
  }
  return rows.sort((a, b) => a.number - b.number)
}

// ---------------------------------------------------------------------------
// View model
// ---------------------------------------------------------------------------

interface StateView {
  /** Single-word state for tables. */
  label: string
  /** Sentence explaining what the state does and does not mean. */
  detail: string
}

interface ExhibitView {
  number: number
  citation: string
  capture: Capture
  /** The id the Capture's signed entry carries, which is what the document names it by. */
  captureId: string
  verification?: HashVerification
  integrity: StateView
  time: StateView & { basis: TrustedTime }
  entrySignature: StateView
  /** Stands where the image's base64 text goes, when the report reproduces one. */
  imageMark?: string
  annotations: ExhibitAnnotations
  /** Packaged artefact paths for this capture; all null for a non-package export. */
  packaged: PackagedArtifacts
  /**
   * True when the stored page archive is not in the package. Read from the
   * packaged path rather than from verification status, because an export that
   * runs no verification still knows perfectly well whether it packaged the file.
   */
  pageArchiveMissing: boolean
  /** Pinned archive.org references for this capture, oldest snapshot first. */
  waybackRefs: WaybackRef[]
  /** Derived Files computed from this Capture — its thumbnail at head (X34). */
  derivedFiles: ExportDerivedFile[]
  /** The entry's capture engine fields and launched method; undefined when it has neither. */
  engine: CaptureEngineEntry | undefined
  /** A link Capture's source as the entry records it; undefined for any other Capture. */
  linkSource: LinkSourceEntry | undefined
}

/** A committed non-Capture Exhibit, as the document renders it (#1156). */
interface FileExhibitView {
  number: number
  citation: string
  exhibit: ExportFileExhibit
  integrity: StateView
  time: StateView & { basis: TrustedTime }
  entrySignature: StateView
  /** True when the package should hold the bytes and does not. */
  contentMissing: boolean
}

/**
 * How an Exhibit is cited. A number is only ever the one the `exhibits` table
 * recorded at commit (X18); when a row carries none — which no path in this
 * build produces, and a database restored by hand might — the document says so
 * rather than counting the exhibit's position and presenting that as a
 * citation. Escaped: a Member Code can arrive in an imported archive.
 */
export function exhibitTag(citation: string): string {
  return citation ? `Exhibit ${esc(citation)}` : 'Exhibit (number not recorded)'
}

/**
 * The Exhibit Numbers in this package, stated as a citation range rather than
 * as "1–N": a selection-scoped export, or a case that has had an Exhibit
 * deleted, carries numbers with gaps in them and "1–N" would assert a
 * contiguity the chain does not record.
 *
 * A Shared Case cites `NK-12` and each member's sequence is its own, so a
 * numeric range across members would assert an order nobody recorded: the
 * citations are listed, or the reader is sent to the index.
 */
function describeExhibitNumbers(views: Array<{ number: number; citation: string }>): string {
  const known = views.filter((v) => v.number > 0).sort((a, b) => a.number - b.number)
  if (known.length === 0) return ''
  if (known.some((v) => v.citation !== String(v.number))) {
    if (known.length <= 8) return ` (Exhibits ${known.map((v) => esc(v.citation)).join(', ')})`
    return ` (${known.length} cited by Member Code; see the exhibit index)`
  }
  const first = known[0].number
  const last = known[known.length - 1].number
  if (last - first + 1 === known.length) {
    return known.length === 1 ? ` (Exhibit ${first})` : ` (Exhibits ${first}–${last})`
  }
  if (known.length <= 8) return ` (Exhibits ${known.map((v) => v.number).join(', ')})`
  return ` (Exhibits ${first}–${last}, with gaps; see the exhibit index)`
}

/**
 * True when this export produces an evidence package alongside the report. Only
 * then may the document refer to enclosed companion files; a standalone HTML
 * export bundles nothing, and sending a reviewer looking for files that were
 * never generated undermines the rest of the document.
 */
function isPackagedExport(options: ExportOptions): boolean {
  return options.format === 'zip'
}

/**
 * Whether this is the report of an Evidence Package whose Case held no evidence, the one package
 * for which VERIFY.md and verify.sh recompute the Package Hash. A null head is not enough: both
 * stop before that check in a Shared Case package, and in one whose index lists an exhibit.
 */
function heldNoEvidence(options: ExportOptions, data: ReportData): boolean {
  return (
    isPackagedExport(options) &&
    data.manifestHead === null &&
    !data.sharedCase &&
    data.captures.length === 0 &&
    data.fileExhibits.length === 0
  )
}

const NO_ARTIFACTS: PackagedArtifacts = {
  pageArchive: null,
  screenshot: null,
  timestampToken: null,
  screenshotDigest: null
}

const NO_ANNOTATIONS: ExhibitAnnotations = { drawn: [], legend: [], leftOut: [] }

// Whether the report says anything about annotations on this exhibit.
const hasAnnotations = ({ annotations: { drawn, legend, leftOut } }: ExhibitView): boolean =>
  drawn.length + legend.length + leftOut.length > 0

const NO_TRUSTED_TIME: TrustedTimeResult = { trustedTime: 'none' }

function buildExhibits(
  data: ReportData,
  options: ExportOptions,
  markFor: (image: PackageFile) => string
): ExhibitView[] {
  const byCaptureId = new Map(data.verifications.map((v) => [v.captureId, v]))
  // Ordered by the Exhibit Number the `exhibits` table assigned (X18), with
  // capture time breaking a tie only for a row that carries no number. Sorting
  // by timestamp and numbering by position — what this did before #1156 — made
  // "Exhibit 3" mean a different capture in every export it appeared in.
  const ordered = [...data.captures].sort((a, b) => {
    const byNumber =
      (data.exhibitNumberByCaptureId.get(a.id) ?? 0) -
      (data.exhibitNumberByCaptureId.get(b.id) ?? 0)
    return byNumber !== 0 ? byNumber : a.timestamp.localeCompare(b.timestamp)
  })
  const isPackage = options.format === 'zip'

  return ordered.map((capture) => {
    const verification = byCaptureId.get(capture.id)
    const trustedTime = data.trustedTimeByCaptureId.get(capture.id) ?? NO_TRUSTED_TIME
    const packaged = data.packagedPaths.get(capture.id) ?? NO_ARTIFACTS
    const number = data.exhibitNumberByCaptureId.get(capture.id) ?? 0
    const captureId = data.chainIdByCaptureId.get(capture.id) ?? capture.id
    const image = data.screenshots.get(capture.id)
    return {
      number,
      citation: number > 0 ? (data.exhibitCitationByCaptureId.get(capture.id) ?? `${number}`) : '',
      capture,
      captureId,
      verification,
      integrity: integrityView(verification, capture),
      time: {
        basis: trustedTime.trustedTime,
        ...trustedTimeView(trustedTime, isPackage, data.timeLimitByCaptureId.get(capture.id))
      },
      entrySignature: entrySignatureView(
        data.entrySignatureByCaptureId.get(capture.id) ?? 'no-entry',
        isPackage
      ),
      // A stored screenshot of no bytes is no image to show.
      imageMark: image && image.sizeBytes > 0 ? markFor(image) : undefined,
      annotations: data.annotations.get(capture.id) ?? NO_ANNOTATIONS,
      packaged,
      // Only a package can be missing a packaged file. A standalone HTML export
      // bundles nothing, so absence there is not a gap to report.
      pageArchiveMissing: isPackage && packaged.pageArchive === null,
      waybackRefs: [...(data.waybackRefsByCaptureId.get(capture.id) ?? [])].sort((a, b) =>
        a.snapshotTimestamp.localeCompare(b.snapshotTimestamp)
      ),
      derivedFiles: data.derivedFilesByCaptureId.get(capture.id) ?? [],
      // By chain id, the id the entry names, not the row id.
      engine: data.captureEngineByCaptureId.get(captureId),
      linkSource: data.linkSourceByCaptureId.get(captureId)
    }
  })
}

function buildFileExhibits(data: ReportData, options: ExportOptions): FileExhibitView[] {
  const isPackage = options.format === 'zip'
  return [...data.fileExhibits]
    .sort((a, b) => a.exhibitNumber - b.exhibitNumber)
    .map((exhibit) => ({
      number: exhibit.exhibitNumber,
      citation: exhibit.exhibitNumber > 0 ? exhibit.citation : '',
      exhibit,
      integrity: exhibitIntegrityView(exhibit),
      time: {
        basis: exhibit.trustedTime.trustedTime,
        ...trustedTimeView(exhibit.trustedTime, isPackage)
      },
      entrySignature: entrySignatureView(exhibit.entrySignature, isPackage),
      contentMissing: isPackage && exhibit.packagedPath === null
    }))
}

// What a `chain-broken` result shows. The status is also given before the bytes are compared, and
// for an exhibit whose entry does not match, so it says nothing about the bytes.
const CHAIN_BROKEN_DETAIL =
  'The Manifest chain did not verify, or the check found no entry in it that matches this ' +
  "exhibit, so this result does not show the exhibit's place in the chain. It does not say " +
  'whether the stored bytes changed.'

/**
 * Integrity for a committed Exhibit, worded as the Capture axis is and folded
 * out of the same verification run. The vocabulary is `verifyExhibit`'s (X37),
 * including `unsupported`, which is a statement about this build's age and must
 * never be rendered as tampering (X25).
 */
function exhibitIntegrityView(exhibit: ExportFileExhibit): StateView {
  const verification = exhibit.verification
  if (!verification) {
    return {
      label: 'Not verified in this export',
      detail:
        'No verification was run for this exhibit during this export, so no integrity ' +
        'statement is made here.'
    }
  }
  const at = exhibit.manifestIndex !== null ? `, #${exhibit.manifestIndex}` : ''
  switch (verification.status) {
    case 'verified':
      return {
        label: 'Matches the recorded hash',
        detail: `The stored file matches the hash in its Manifest Entry${at}, and the Manifest chain reconciles.`
      }
    case 'tampered':
      return {
        label: 'Changed since capture',
        detail: 'The stored file no longer matches the hash recorded for this exhibit.'
      }
    case 'chain-broken':
      return {
        label: 'Chain check failed',
        detail:
          CHAIN_BROKEN_DETAIL +
          (verification.reason ? ` Reported reason: ${verification.reason}.` : '')
      }
    case 'missing':
      return {
        label: 'Absent',
        detail:
          'The stored file could not be read at verification time. This row is retained rather ' +
          'than removed so that the gap is visible.'
      }
    case 'unsupported':
      return {
        label: 'Not readable by this build',
        detail:
          'The manifest holds an entry written by a newer Birdbrain than the one that produced ' +
          'this report, so this build makes no integrity statement about this exhibit. That is ' +
          'not a finding of alteration.'
      }
    default:
      return {
        label: 'Unknown',
        detail: 'The verification result for this exhibit could not be interpreted.'
      }
  }
}

function integrityView(verification: HashVerification | undefined, capture: Capture): StateView {
  const status = verification?.status ?? capture.lastVerifiedStatus
  const at = verification?.manifestIndex ?? capture.manifestIndex

  if (!verification) {
    return {
      label: 'Not verified in this export',
      detail:
        'No verification was run for this capture during this export, so no integrity ' +
        'statement is made here. Any earlier verification result is not reproduced as a ' +
        'current finding.'
    }
  }
  switch (status) {
    case 'verified':
      return {
        label: 'Matches the recorded hash',
        detail:
          at !== undefined
            ? 'The stored page matches the hash recorded for this capture, and Manifest Entry ' +
              `#${at} records the same hash. Each other file that entry names matches the hash ` +
              'it records for that file. The Manifest chain reconciles.'
            : 'The stored page matches the hash recorded for this capture. The case record names ' +
              'no Manifest Entry for this capture and the check did not look for one, so that ' +
              "hash is the case record's own, and the capture's other files were not checked."
      }
    case 'tampered':
      return {
        label: 'Changed since capture',
        detail:
          'A stored file of this capture no longer matches the hash recorded for it.' +
          (verification.reason ? ` Reported reason: ${verification.reason}.` : '')
      }
    case 'chain-broken':
      return {
        label: 'Chain check failed',
        detail:
          CHAIN_BROKEN_DETAIL +
          (verification.reason ? ` Reported reason: ${verification.reason}.` : '')
      }
    case 'missing':
      return {
        label: 'Absent',
        detail:
          'The stored artifact could not be read at verification time. This row is retained ' +
          'rather than removed so that the gap is visible.'
      }
    case 'legacy':
      return {
        label: 'Legacy record',
        detail:
          'This capture predates the hash-chained manifest. Its digest is recorded but is not ' +
          'chain-bound, so ordering cannot be demonstrated from the manifest alone.'
      }
    // Worded as `exhibitIntegrityView` words `unsupported`, so one report does
    // not name the same outcome two ways.
    case 'verifier-too-old':
      return {
        label: 'Not readable by this build',
        detail:
          'The manifest holds an entry written by a newer Birdbrain than the one that produced ' +
          'this report, so this build makes no integrity statement about this capture. That is ' +
          'not a finding of alteration.' +
          (verification.reason ? ` Reported reason: ${verification.reason}.` : '')
      }
    default:
      return {
        label: 'Unknown',
        detail: 'The verification result for this capture could not be interpreted.'
      }
  }
}

// Stated per exhibit because it is not uniform across a chain: a case older
// than the signing feature carries both kinds, and showing the unsigned ones
// only by their integrity result lets a reader infer a guarantee no entry gives
// them (#581). The status says whether the field is there, not whether it verifies.
function entrySignatureView(status: EntrySignatureStatus, packaged: boolean): StateView {
  switch (status) {
    case 'signed':
      return {
        label: 'Present',
        detail:
          'The Manifest Entry for this exhibit has a signature field. Birdbrain signs an entry ' +
          'with RSA over its Entry Hash. This row says only that the field is present, not that ' +
          `the signature verifies. VERIFY.md${
            packaged ? '' : ', in an Evidence Package exported from this Case,'
          } gives the check and the key to use.`
      }
    case 'unsigned-legacy':
      return {
        label: 'Absent',
        detail:
          "No per-entry signature covers this exhibit's Manifest Entry. An entry written before " +
          'per-entry signing has none. An entry whose schema version requires a signature fails ' +
          'the check of the Manifest chain without one.'
      }
    case 'no-entry':
      return {
        label: 'No Manifest Entry found',
        detail:
          'This report found no Manifest Entry for this exhibit, so it has no signature to report.'
      }
  }
}

// Where a time printed without a token comes from. An exhibit another member or an imported Case
// recorded was timed on another computer, so this never calls it this Operator's clock.
const RECORDED_TIME_BASIS =
  'The time shown is the one in the case record, which Birdbrain takes from the clock of the ' +
  'computer that records an exhibit. This report gives no independent corroboration of that time.'

// Where a report exported on its own sends a reader for a file it does not enclose.
const IN_A_PACKAGE = ', in an Evidence Package exported from this Case,'

// The "after" limit (#798), or nothing when no token comes before the entry.
function timeLimitDetail(packaged: boolean, limit: EntryTimeLimit | undefined): string {
  if (!limit) return ''
  return (
    ` ${timeLimitStatement(limit, isoUtc(limit.stampedAt))} This report has not checked the ` +
    `authority's signature on that token; VERIFY.md ${stepRef('6d')}${
      packaged ? '' : IN_A_PACKAGE
    } gives that check.`
  )
}

// Labels and the token-fallback phrases come from the shared disclosure
// vocabulary so this report and the per-capture PDF cover name each axis value
// identically; the explanatory detail is this artifact's own.
//
// `limit` is printed only where no token attests the exhibit itself.
function trustedTimeView(
  resolved: TrustedTimeResult,
  packaged: boolean,
  limit?: EntryTimeLimit
): StateView {
  const label = trustedTimeLabel(resolved)
  switch (resolved.trustedTime) {
    case 'rfc3161': {
      const who = trustedTimeAttestingParty(resolved)
      const when = resolved.stampedAt ? isoUtc(resolved.stampedAt) : null
      return {
        label,
        detail:
          `The retained token states, as the assertion of ${who}, that this exhibit's Content ` +
          `Hash existed no later than ${when ?? TRUSTED_TIME_UNRECORDED_STAMPED_AT}. This report ` +
          `has not checked the authority's signature; VERIFY.md ${stepRef(6)}${
            packaged ? '' : IN_A_PACKAGE
          } gives that check. The token dates the hashed bytes only. It does not show where they ` +
          'came from or who published them.'
      }
    }
    case 'pending':
      return {
        label,
        // Never "a timestamp was requested": the manifest records tokens, not
        // requests, and trusted timestamping can be declined for the whole
        // installation (#1169), in which case no request was ever made. The
        // axis means only that this capture is of a class that can be stamped
        // and carries no token that attests it — a token that does not parse, or
        // whose imprint attests other bytes, resolves here too and stays in the
        // manifest, so a flat "no token is recorded" would be the wrong claim
        // for that capture.
        detail:
          "No RFC 3161 token attesting this exhibit's Content Hash is recorded; the Manifest " +
          'does not state whether one was ever requested. ' +
          RECORDED_TIME_BASIS +
          timeLimitDetail(packaged, limit)
      }
    case 'none':
    default:
      return {
        label,
        detail:
          "No RFC 3161 token attesting this exhibit's Content Hash is retained. " +
          RECORDED_TIME_BASIS +
          timeLimitDetail(packaged, limit)
      }
  }
}

// ---------------------------------------------------------------------------
// Modules
// ---------------------------------------------------------------------------

// KEY_COMPARISON for a report exported on its own, which encloses no key and no package.
const STANDALONE_KEY_COMPARISON = `An Evidence Package encloses <code>signing-public-key.pem</code>, and
    anyone who rewrites that package can enclose a key of their own. Compare its SHA-256 with the
    SHA-256 of the same file obtained from the Operator outside that package. The Key fingerprint
    shown in the app is computed differently and will not match it.`

export const REPORT_MODULES: Record<ReportModuleId, ReportModule> = {
  cover: {
    id: 'cover',
    title: 'Cover',
    render: (ctx) => {
      const { data, exhibits, fileExhibits, options } = ctx
      // Counted over every kind the package holds (ADR-0023): a tally that
      // covered captures only would report 2 / 2 matching the recorded hash over a
      // package that also encloses an altered attachment.
      const rows = exhibitRows(ctx)
      const { verified, total, ran: verificationRan } = verificationTally(ctx)
      const stamped = rows.filter((r) => r.view.time.basis === 'rfc3161').length
      const hosts = new Set(exhibits.map((e) => hostOf(e.capture.url)).filter(Boolean)).size
      const archived = exhibits.filter((e) => !e.pageArchiveMissing).length
      const packaged = isPackagedExport(options)

      return `
<section class="sheet cover">
  <header class="wordmark">
    <span class="wordmark-name">Birdbrain</span>
    <span class="wordmark-kind">Capture report</span>
  </header>
  <div class="rule-heavy"></div>

  <p class="eyebrow">Case</p>
  <h1 class="case-name">${esc(data.caseName)}</h1>
  ${data.caseDescription ? `<p class="case-desc">${esc(data.caseDescription)}</p>` : ''}

  <div class="field-grid rule-top">
    ${field('Case identifier', mono(esc(data.caseId)))}
    ${field(
      'Capture period (UTC)',
      mono(
        data.dateRange
          ? `${isoUtc(data.dateRange.first)} — ${isoUtc(data.dateRange.last)}`
          : 'no captures'
      )
    )}
    ${field(
      packaged ? 'Captures in package' : 'Captures described',
      exhibits.length > 0 ? `${exhibits.length}${describeExhibitNumbers(exhibits)}` : 'none'
    )}
    ${
      fileExhibits.length > 0
        ? field(
            packaged ? 'Other exhibits in package' : 'Other exhibits described',
            `${fileExhibits.length}${describeExhibitNumbers(fileExhibits)}`
          )
        : ''
    }
    ${field('Report generated', mono(`${isoUtc(data.exportTimestamp)} (${local(data.exportTimestamp)})`))}
  </div>

  <p class="eyebrow spaced">Operator and tool</p>
  <div class="field-grid rule-top">
    ${field('Operator (self-asserted)', esc(operatorLine(data)))}
    ${field('Installation identifier', mono(esc(data.installationId)))}
    ${field('Tool / hash algorithm', `Birdbrain ${esc(data.toolVersion)} · SHA-256`)}
  </div>

  <p class="eyebrow spaced">Manifest reference</p>
  <div class="rule-top">
    ${
      data.manifestHead
        ? field(
            'Manifest head at generation',
            mono(`entry #${data.manifestHead.index} · ${esc(data.manifestHead.entryHash)}`),
            true
          )
        : field(
            'Manifest head at generation',
            'Not available: the Manifest holds no entry, or this export could not read its last line.',
            true
          )
    }
    ${field(
      'Time-stamping authority (configured)',
      // A declined installation still names its configured endpoint, with the
      // not-contacted note under it (#1169 round-2 review): the verification
      // section below tells a reader to obtain a trust anchor from the authority
      // that issued the retained tokens, and a package built after the switch was
      // thrown can still enclose that authority's root and a runbook naming it.
      // Suppressing the endpoint here made the one document contradict itself.
      data.tsaEnabled === false
        ? `${data.tsaUrl ? `${mono(esc(data.tsaUrl))}<br>` : ''}${esc(
            TRUSTED_TIME_AUTHORITY_NOT_CONTACTED
          )}`
        : data.tsaUrl
          ? mono(esc(data.tsaUrl))
          : 'none configured',
      true
    )}
  </div>

  <div class="attest-box">
    <p class="box-title">${packaged ? 'State of this package' : 'State of the captures described'}</p>
    <div class="tally">
      ${
        verificationRan
          ? tally(`${verified} / ${total}`, 'Marked “Matches the recorded hash”')
          : tally(`0 / ${total}`, 'Marked “Matches the recorded hash”')
      }
      ${tally(`${stamped} / ${total}`, 'RFC 3161 trusted time')}
      ${packaged ? tally(`${archived} / ${exhibits.length}`, 'Page archive present') : ''}
      ${tally(String(hosts), hosts === 1 ? 'Distinct host' : 'Distinct hosts')}
    </div>
    <p class="box-note">${
      verificationRan
        ? 'The integrity count is produced by the verification run recorded under “Manifest reference”.'
        : '<strong>No verification was run for this export</strong>, so no exhibit is counted as matching its recorded hash; the figure is not a finding of failure. The trusted-time count is read from the manifest rather than recomputed.'
    } Identity fields above are entered by the operator and are not authenticated by
    Birdbrain. This report states what Birdbrain recorded and the result of each check it ran.
    It does not show that the captured content is true, and the Manifest does not constrain the
    Operator, who holds this installation's signing key.${
      packaged
        ? ''
        : ' This document was exported on its own; the captures it describes are not enclosed with it.'
    }</p>
  </div>
</section>`
    }
  },

  contents: {
    id: 'contents',
    title: 'Contents',
    render: (ctx) => {
      const { included, options } = ctx
      const listed = included.filter((id) => id !== 'cover' && id !== 'contents')
      if (listed.length === 0) return null
      const rows = listed
        .map((id) => {
          if (id === 'exhibits') {
            return exhibitRows(ctx)
              .map(
                (row) =>
                  `<li class="toc-row"><span class="toc-label">${exhibitTag(row.citation)} — ${esc(
                    row.entity === 'capture' ? row.view.capture.title : row.view.exhibit.name
                  )}</span></li>`
              )
              .join('')
          }
          return `<li class="toc-row"><span class="toc-label">${esc(
            REPORT_MODULES[id].title
          )}</span></li>`
        })
        .join('')

      return `
<section class="sheet">
  <h2>Contents</h2>
  <div class="rule-medium"></div>
  <ol class="toc">${rows}</ol>
  <p class="fine">Any page numbers come from the program that printed this report. Sections and
  exhibits are listed in document order.</p>
  ${
    isPackagedExport(options)
      ? `<p class="fine"><code>evidence.json</code> lists every other file in this package with
  its SHA-256, except <code>export-entry.json</code>. That file is this export's signed Manifest
  Entry, written after the index; <code>VERIFY.md</code> says how to check it.</p>`
      : `<p class="fine">This is a standalone report, not an evidence package. The stored page
  archives, timestamp tokens, signing key and machine-readable record described in the following
  sections are not enclosed with it; export the case as an evidence package to obtain them.</p>`
  }
</section>`
    }
  },

  scope: {
    id: 'scope',
    title: 'Scope and limitations',
    render: ({ options }) => `
<section class="sheet">
  <h2>Scope and limitations</h2>
  <div class="rule-medium"></div>
  <p>This report describes what Birdbrain recorded and what it can demonstrate about that
  recording. It is deliberately narrow. A reader should treat the four statements below as the
  boundary of the tool's assertions.</p>
  <dl class="scope rule-top">
    <div class="scope-row">
      <dt>Is attested</dt>
      <dd>Of each exhibit marked “Matches the recorded hash”: that its stored page or file matches
      the SHA-256 recorded for it. Where that result names a Manifest Entry, that the entry
      records the same Content Hash, in a hash-chained Manifest. Where the exhibit says “RFC 3161
      token retained”, that the token names this Content Hash and a time. The token states, as the
      authority's assertion, that the hash existed no later than that time; this report has not
      checked the authority's signature. This is stated for each exhibit and never for the ${
        isPackagedExport(options) ? 'package' : 'captures described'
      } as a whole: the exhibit index gives each result, and any
      capture recorded there as changed since capture, chain check failed, absent, legacy or not
      verified is excluded from this statement.</dd>
    </div>
    <div class="scope-row">
      <dt>Is not attested</dt>
      <dd>The truthfulness, authorship or lawfulness of any captured page; the identity of the
      person or entity operating a captured site; and the real-world identity of this tool's
      operator. Operator name, role and organization are entered by the operator and are not
      cryptographically authenticated by Birdbrain. Nor that the Operator, who holds this
      installation's signing key, did not write a new, consistent chain. A trusted timestamp rests
      on the authority that issued it, not on the Operator.</dd>
    </div>
    <div class="scope-row">
      <dt>Corroboration only</dt>
      <dd>Where a TLS certificate chain or a public web-archive record appears in an exhibit it
      is labeled as corroboration. It was obtained by contacting the origin or the archive
      <em>after</em> storage, at the stated retrieval time, and is therefore not bound to the
      captured transaction.</dd>
    </div>
    <div class="scope-row">
      <dt>Clock basis</dt>
      <dd>Every capture time shown is the one in the case record. Birdbrain takes it from the clock
      of the computer that records the capture. A timestamp token states the authority's own time,
      which the exhibit prints separately. No exhibit is presented as timestamped unless a token
      is retained for it.</dd>
    </div>
  </dl>
</section>`
  },

  methodology: {
    id: 'methodology',
    title: 'Method of capture and preservation',
    render: ({ data, options }) => `
<section class="sheet">
  <h2>Method of capture and preservation</h2>
  <div class="rule-medium"></div>
  <p>Each page was saved as an MHTML archive, so the page's HTML and the stylesheets and images the
  browser had loaded are kept together in one file rather than fetched again at reading time. A
  Capture made by an older version may be an HTML page instead; its exhibit says so. The saved page
  was hashed with SHA-256 when it was stored. A Capture can also hold a screenshot. One that
  Birdbrain rendered itself, or took in a browser it launched, can also hold a Transaction Record
  and, unless it was taken without a click, a PDF. Where the Manifest Entry carries an inventory and
  the Manifest chain verified, the exhibit prints what it records about the files taken, with its
  reason for a Transaction Record or a PDF that was not.</p>${
    holdsCompanionCapture(data)
      ? `
  <p>${esc(COMPANION_METHOD_SENTENCES)} It can hold a PDF. Where its exhibit prints an inventory, a
  screenshot that was not stored is listed there with the reason.</p>`
      : ''
  }
  <p>Each exhibit that has a Manifest Entry has its digest recorded there, with the entry index, the
  previous entry's hash and the hash of the entry itself. The exhibit says when it has none.
  Editing, removing or reordering a line breaks the chain at that point. Removing lines from the end
  leaves a shorter chain that still reconciles, which is why the head, where this report has one, is
  printed below and, in a package, signed into the export entry. A chain rewritten whole with no
  signatures can also reconcile; its exhibits then show no signature. An entry written since
  per-entry signing began is signed with the key of the installation that wrote it. The Operator
  holds this installation's key, so they could write a new, consistent chain. Changing a capture's
  bytes does not break the chain; hashing the file again and comparing it with the entry finds
  that.</p>
  <p>Where an exhibit has an RFC 3161 token, its Content Hash, not its content, was sent to a
  Time-Stamping Authority and the token it returned was kept${
    isPackagedExport(options)
      ? ` and bundled under <code>${TIMESTAMP_PACKAGE_DIRECTORY}/</code>`
      : ''
  }. A token asserts that the digest existed
  at or before the time the authority states; it says nothing about what the page contained or
  who published it.</p>
  <p>Screenshots are stored content-addressed: the file name of each image is its own SHA-256
  digest${
    isPackagedExport(options)
      ? ', so an image reproduced in an exhibit can be matched to the packaged file by name alone'
      : ''
  }. Where annotations or Redactions are drawn on an exhibit image, the exhibit says so. Drawing
  them does not change the stored image.</p>
</section>`
  },

  custody: {
    id: 'custody',
    title: 'Manifest reference',
    render: (ctx) => {
      const { data, options } = ctx
      // The same single derivation the cover prints, over the same rows: the
      // cover's note points the reader here, so a second count would send them
      // to a figure that contradicts the one they were sent from.
      const tally = verificationTally(ctx)
      const packaged = isPackagedExport(options)
      return `
<section class="sheet">
  <h2>Manifest reference</h2>
  <div class="rule-medium"></div>
  <p>The Manifest, with the other members' chains this installation holds in a Shared Case, holds
  entries Birdbrain wrote for captures, committed files, deletions, timestamps, imports, and
  exported packages and archives, and each entry names the installation that wrote it. A report
  exported on its own writes no entry. The Manifest does not record who held the files. A capture
  made before the Manifest existed has no entry; its exhibit says so. The values below identify the
  Manifest state this report was generated against.</p>
  <div class="rule-top">
    ${field('Manifest file', `<code>manifest.jsonl</code> (hash-chained)`, true)}
    ${
      data.manifestHead
        ? field('Head entry', mono(`#${data.manifestHead.index}`)) +
          field('Head entry hash (SHA-256, full)', mono(esc(data.manifestHead.entryHash)))
        : field(
            'Head entry',
            'Not available: the Manifest holds no entry, or this export could not read its last line.',
            true
          )
    }
    ${field('Signing key', `<code>signing-public-key.pem</code>`)}
    ${field(
      'Verification run',
      tally.ran
        ? mono(
            `${isoUtc(data.exportTimestamp)} · ${tally.verified} of ${tally.total} marked “Matches the recorded hash”`
          )
        : 'No verification was run for this export.'
    )}
  </div>

  ${
    data.selectionScope
      ? `<div class="note">
    <p class="note-title">Selection-scoped export</p>
    <p>This export covers a selection of ${data.selectionScope.selectedCaptureCount} of the
    case's ${data.selectionScope.caseCaptureCount} captures, chosen by the operator.${
      data.selectionScope.excludedExhibitCount > 0
        ? ` It also leaves out ${data.selectionScope.excludedExhibitCount} committed exhibit${
            data.selectionScope.excludedExhibitCount === 1 ? '' : 's'
          } of other kinds that the case holds. The number is stated here rather than left to be
    counted: an exhibit the chain records and this ${
      packaged ? 'package does not enclose' : 'report does not describe'
    } is accounted for by
    the operator's selection, not missing.`
        : ''
    }${
      // Only for a package: a standalone report encloses no notes.md, so there
      // is no file here for the count to describe (#985).
      packaged && options.include.notes && data.selectionScope.omittedNoteCount > 0
        ? ` The enclosed <code>notes.md</code> follows the same scope: it holds the operator notes
    attached to the selected captures, and leaves out ${data.selectionScope.omittedNoteCount}
    note${data.selectionScope.omittedNoteCount === 1 ? '' : 's'} the case holds. A note attached
    to no capture, or to a capture outside the selection, is left behind by the scope, as is a
    note attached to a selected capture that also points at another of the case's captures this
    export leaves out; the number is stated here so the file is not read as the operator's
    complete work product.`
        : ''
    }${
      packaged
        ? ` The enclosed <code>manifest.jsonl</code> deliberately covers the <em>whole case</em> —
    the manifest is never sliced, because its completeness is what makes deletions and omissions
    detectable — while the enclosed page archives, screenshots and exhibits cover only the
    selection. Captures the chain records but this package does not enclose are accounted for by
    the signed export entry (<code>export-entry.json</code>), which records the selected capture
    identifiers; their absence is designed behavior, not a gap.`
        : ''
    }</p>
  </div>`
      : ''
  }
  ${data.sharedCase ? sharedCaseBlock(data.sharedCase, packaged) : ''}
  ${
    data.unreconciledChainCaptureIds.length > 0
      ? `<div class="alert">
    <p class="alert-title">The chain claims captures this ${
      packaged ? 'package does not contain' : 'case does not hold'
    }</p>
    <p>The manifest holds ${
      data.unreconciledChainCaptureIds.length
    } capture entries with no corresponding deletion entry whose captures ${
      packaged
        ? `are neither listed as
    exhibits below nor enclosed as stored page archives. The chain and the contents of this
    package therefore disagree`
        : 'the case does not hold, so none is listed as an exhibit below. The chain and the case therefore disagree'
    } by that number. It is disclosed rather than omitted: a reader
    reconciling the two would otherwise find the shortfall unexplained.</p>
    <p>The known cause is the cleanup of Birdbrain's own capture-pipeline self-test, which in earlier
    versions could leave a <code>capture</code> entry with no matching <code>deletion</code> entry.
    The self-test no longer writes to an investigator's case. The entries it left carry the URL
    <code>birdbrain://pipeline-test</code>. An entry with any other URL is not accounted for by that
    explanation and should be treated as a gap.</p>
    ${field(
      'Capture identifiers',
      mono(data.unreconciledChainCaptureIds.map((id) => esc(id)).join('<br>')),
      true
    )}
  </div>`
      : ''
  }
  ${
    packaged
      ? `<div class="note">
    <p class="note-title">Disclosed ordering artifact</p>
    <p>This export's own entry is appended to the live case manifest after the package contents
    are assembled, so the bundled copy of <code>manifest.jsonl</code> ends one entry earlier than
    the live case manifest. That trailing entry is enclosed beside it as
    <code>export-entry.json</code> — the same signed line, whose <code>prevHash</code> equals the
    bundled manifest's last entry hash. The package hash recorded in it commits to packaged file
    content, not to the entry itself. This is disclosed so that a reviewer comparing the files is
    not misled by the difference.</p>
  </div>
  <div class="note">
    <p class="note-title">Where the package hash lives</p>
    <p>The package hash is deliberately absent from this report: report.html is itself one of the
    hashed artifacts, so printing the hash here could not be self-consistent. It is recorded in
    the signed export entry — enclosed as <code>export-entry.json</code> and appended to the live
    case manifest — and can be recomputed from the artifact list in
    <code>evidence.json</code>.</p>
  </div>`
      : `<div class="note">
    <p class="note-title">Nothing is enclosed with this report</p>
    <p>This document was exported on its own rather than as an evidence package. The manifest and
    signing key named above are held by the tool; they are not enclosed here, and neither are the
    stored page archives or timestamp tokens. The values above therefore identify the state this
    report describes, but a reader holding only this file cannot reconcile them independently.</p>
  </div>`
  }
</section>`
    }
  },

  exhibitIndex: {
    id: 'exhibitIndex',
    title: 'Exhibit index and verification results',
    render: (ctx) => {
      // Rendered whenever the package holds Exhibits of any kind (#1156, D12).
      // Gating the whole module on `include.captures`, as this did, left a
      // package of committed attachments with no index at all.
      const all = exhibitRows(ctx)
      if (all.length === 0) return null
      const rows = all
        .map((row) =>
          row.entity === 'capture'
            ? `
      <tr>
        <td class="num">${row.view.number > 0 ? esc(row.citation) : '—'}</td>
        <td>capture<span class="state-secondary">${esc(
          row.view.capture.method ?? 'extension'
        )}</span></td>
        <td class="mono nowrap">${isoUtc(row.view.capture.timestamp).replace('T', '<br>')}</td>
        <td>
          <span class="ex-title">${esc(row.view.capture.title)}</span>
          <span class="ex-url mono">${esc(row.view.capture.url)}</span>
        </td>
        <td class="mono break">${esc(row.view.capture.hash.slice(0, 16))}</td>
        <td class="state">
          <span class="state-primary">${esc(row.view.integrity.label)}</span>
          <span class="state-secondary">${esc(
            row.view.time.basis === 'rfc3161' ? 'RFC 3161' : row.view.time.label
          )}</span>
        </td>
      </tr>`
            : `
      <tr>
        <td class="num">${row.view.number > 0 ? esc(row.citation) : '—'}</td>
        <td>${esc(row.view.exhibit.kind)}<span class="state-secondary">${esc(
          row.view.exhibit.origin
        )}</span></td>
        <td class="mono nowrap">${isoUtc(row.view.exhibit.committedAt).replace('T', '<br>')}</td>
        <td>
          <span class="ex-title">${esc(row.view.exhibit.name)}</span>
          <span class="ex-url mono">${esc(row.view.exhibit.packagedPath ?? 'not enclosed')}</span>
        </td>
        <td class="mono break">${esc(row.view.exhibit.contentHash.slice(0, 16))}</td>
        <td class="state">
          <span class="state-primary">${esc(row.view.integrity.label)}</span>
          <span class="state-secondary">${esc(
            row.view.time.basis === 'rfc3161' ? 'RFC 3161' : row.view.time.label
          )}</span>
        </td>
      </tr>`
        )
        .join('')

      // Folded out of the rows above rather than read from data.preflight, like
      // the cover tally: a disclosure counted from a second source can go silent
      // while the rows it disclaims still say "Local clock only".
      const unstamped = all.filter((r) => r.view.time.basis !== 'rfc3161').length
      const banner =
        unstamped > 0
          ? `<div class="note"><p class="note-title">${unstamped} exhibit${
              unstamped === 1 ? '' : 's'
            } without trusted time</p><p>${unstamped} exhibit${unstamped === 1 ? '' : 's'} in this ${
              isPackagedExport(ctx.options) ? 'package' : 'report'
            } carr${unstamped === 1 ? 'ies' : 'y'} no RFC 3161 token for ${
              unstamped === 1 ? 'its' : 'their'
            } Content Hash. For ${
              unstamped === 1 ? 'it' : 'those'
            }, the recorded time is the one in the case record, which Birdbrain takes from the clock
            of the computer that records an exhibit. This report gives no independent corroboration
            of that time.</p></div>`
          : ''
      const packaged = isPackagedExport(ctx.options)

      return `
<section class="sheet">
  <h2>Exhibit index and verification results</h2>
  <div class="rule-medium"></div>
  <p class="fine">Times are UTC. The digest column shows the first 16 hexadecimal characters of a
  64-character SHA-256 digest and is truncated for layout only; the full digest for every exhibit
  is printed on that exhibit's page${
    packaged ? ' and in <code>evidence.json</code>' : ''
  }. Exhibit numbers are the
  ones the Case records. They are not positions in this table and can have gaps.</p>
  ${banner}
  <table class="index">
    <thead>
      <tr>
        <th class="num">Ex.</th><th>Kind and origin</th><th>Recorded (UTC)</th>
        <th>Title or file name</th>
        <th>SHA-256 (first 16 of 64)</th><th>State</th>
      </tr>
    </thead>
    <tbody>${rows}</tbody>
  </table>

  <div class="legend">
    <p class="box-title">How to read the state column</p>
    ${legendRow('Matches the recorded hash', 'The stored page or file matches the hash recorded for it. The exhibit says whether a Manifest Entry holds that hash too.')}
    ${legendRow('Changed since capture', 'A stored file no longer matches the hash recorded for it.')}
    ${legendRow('Chain check failed', 'The Manifest chain did not verify, or the check found no entry in it that matches this exhibit. This does not say whether the bytes changed.')}
    ${legendRow('Absent', 'The stored artifact could not be read at verification time. The row is retained rather than removed.')}
    ${legendRow('Legacy record', 'The capture predates the hash-chained manifest; its digest is recorded but not chain-bound.')}
    ${legendRow('Not verified in this export', 'No verification ran for this exhibit, so no result is stated.')}
    ${legendRow('Not readable by this build', 'The Manifest holds an entry from a newer Birdbrain. This is not a finding of alteration.')}
    ${legendRow('Local clock', "No RFC 3161 token attesting this exhibit's Content Hash is retained; the recorded time is the one in the case record, which Birdbrain takes from the clock of the computer that records an exhibit.")}
  </div>
</section>`
    }
  },

  exhibits: {
    id: 'exhibits',
    title: 'Exhibits',
    render: (ctx) => {
      const rows = exhibitRows(ctx)
      if (rows.length === 0) return null
      return rows
        .map((row) =>
          row.entity === 'capture'
            ? renderExhibit(row.view, rows.length, isPackagedExport(ctx.options))
            : renderFileExhibit(row.view, rows.length, isPackagedExport(ctx.options))
        )
        .join('\n')
    }
  },

  verification: {
    id: 'verification',
    title: 'Independent verification instructions',
    render: ({ options, data }) => `
<section class="sheet">
  <h2>Independent verification instructions</h2>
  <div class="rule-medium"></div>
  <p>A reviewer holding ${
    isPackagedExport(options)
      ? `this Evidence Package can repeat the checks below with standard tools;
  <code>VERIFY.md</code> gives the commands.`
      : `an Evidence Package exported from this Case can repeat the checks below with standard
  tools; that package's <code>VERIFY.md</code> gives the commands.`
  } Some things still rest on the people who made the records: who each Operator is, the capture
  time of every exhibit, and each installation's signing key, which its Operator holds. A trusted
  timestamp shows only that an exhibit's content existed no later than the time it names, not when
  the exhibit was captured.</p>
  ${
    isPackagedExport(options)
      ? ''
      : `<div class="alert">
    <p class="alert-title">These steps require an evidence package</p>
    <p>This document was exported on its own. The files named below — the stored page archives,
    the manifest, the signing key, the timestamp tokens and <code>evidence.json</code> — are not
    enclosed with it, so none of the steps can be carried out against this file alone. They are
    reproduced here so that a reader knows exactly what an independent reviewer would be able to
    check, and what to request in order to check it.</p>
  </div>`
  }
  <ol class="steps rule-top">
    <li><strong>Check file integrity against the index.</strong> Compute the SHA-256 of each
    file listed in <code>evidence.json</code> and compare it to the digest the index records for
    it. The index is not signed, and it lists neither itself nor the signed export entry, so a
    match shows only that the listed files and the index agree; ${stepRef(5)} binds each exhibit's
    content to the manifest.</li>
    <li><strong>Check the entry signatures.</strong> ${
      data.entriesUnderCarriedKeys
        ? `Verify each signed manifest entry against the key
    that signed it. This chain holds an <code>import</code> entry, so the key depends on where an
    entry sits: an entry verifies under the key in the <code>sourcePublicKeyPem</code> field of the
    first <code>import</code> entry after it, or under <code>signing-public-key.pem</code> when no
    <code>import</code> entry follows it. <code>VERIFY.md</code> ${stepRef(2)} gives the commands for one
    entry and <code>verify.sh</code> ${stepRef(2)} runs the same check over every signed entry. A key an
    <code>import</code> entry carries is only as trustworthy as that entry's signature, which is
    checked under the next key along. A pass shows that the holder of the key in
    <code>signing-public-key.pem</code> signed the entries from the last <code>import</code> entry
    on, and that the holder of each carried key signed the signed entries checked under it, not
    who any of them was.`
        : `Verify each signed entry of <code>manifest.jsonl</code> against
    <code>signing-public-key.pem</code>. A pass shows that the holder of that key signed the entry,
    not who that was.`
    }${
      data.sharedCase?.chainPaths.length
        ? ` The chain of another member is checked under that member's key;
    <code>VERIFY.md</code> ${stepRef('4a')} says how to find it.`
        : ''
    } ${isPackagedExport(options) ? KEY_COMPARISON : STANDALONE_KEY_COMPARISON}</li>
    <li><strong>Recompute each entry hash.</strong> For each entry in <code>manifest.jsonl</code>,
    hash its canonical form (the entry without its hash and signature fields, keys sorted) and
    compare the result to the hash the entry records. This catches an edited entry whose
    signature was left in place.</li>
    <li><strong>Check the chain linkage.</strong> Confirm each entry's predecessor hash equals the
    previous entry's hash and that the indexes count up from 0. The chain must reconcile to
    any head hash printed under “Manifest reference”.</li>
    <li><strong>Bind the content to its manifest entries.</strong> For each capture entry, hash its
    stored page in <code>${CAPTURE_PACKAGE_DIRECTORY}/</code> and, where the entry records them, its screenshot,
    Transaction Record and PDF. Those three are named by their own SHA-256. Compare each to the hash inside
    that manifest entry, not to <code>evidence.json</code>. Exhibits of other kinds and derived
    files are checked the same way against their own entries. An entry written before entries
    were signed carries no signature, so ${stepRef(2)} does not cover it. An exhibit absent from ${
      isPackagedExport(options) ? 'the' : 'a'
    } package
    is accounted for only by a later deletion entry or by the selection scope in the signed export
    entry, never by the index or by this report.</li>
    <li><strong>Validate the timestamp tokens.</strong> Take the tokens from the signed timestamp
    entries in <code>manifest.jsonl</code> rather than from a listing of <code>${TIMESTAMP_PACKAGE_DIRECTORY}/</code>,
    so a deleted token file shows as missing. An exhibit with no timestamp entry has no token to
    check and carries no trusted-time claim. For each exhibit ${stepRef(5)} requires present whose
    content digest a timestamp entry records, confirm that token's message imprint equals the
    digest and that its signing chain, built with <code>tsa-intermediates.pem</code>, terminates in
    ${
      data.tsaTrustAnchorBundled
        ? `the self-signed root shipped as <code>tsa-root.pem</code>. It is the root of
    the authority configured when ${
      isPackagedExport(options) ? 'the package was built' : 'this report was generated'
    }, so a token from another authority does not chain to it and needs that authority's own
    root. The file is a convenience copy,
    not an independent anchor: check its SHA-256 fingerprint against the authority’s published
    value or your own trust store first (<code>VERIFY.md</code> ${stepRef('6a')} prints the expected
    fingerprint and the exact <code>openssl</code> command)`
        : `a trust anchor you obtain independently from the authority that issued the tokens.
    Each token names its issuer inside itself, in the signing certificate carried in
    <code>tsa-intermediates.pem</code> — a name the token asserts about itself, which is a
    starting point for finding the authority and not evidence that it signed anything until
    the chain validates against the anchor you obtained. Do not take the issuer from this
    report's cover either: the cover states what this installation had configured when ${
      isPackagedExport(options)
        ? `the
    package was built`
        : 'this report was generated'
    }, not who signed a token retained from earlier`
    }.</li>
  </ol>
  <p>Where a package carries a signed export entry, Birdbrain's own verifier makes one further
  check${
    heldNoEvidence(options, data)
      ? ''
      : ' that neither <code>VERIFY.md</code> nor <code>verify.sh</code> performs'
  }: it hashes the
  canonical, path-sorted artifact list in <code>evidence.json</code> and compares it to the
  package hash in that entry.${
    heldNoEvidence(options, data)
      ? ` This package is of a Case that held no evidence, so
  <code>VERIFY.md</code> and <code>verify.sh</code> make this check too.`
      : ''
  } A package built before export entries existed has none, and its
  index is bound to no signed statement.</p>
  ${
    isPackagedExport(options)
      ? `<p><code>report.html</code>, <code>certification.html</code>${
          options.include.notes
            ? `, <code>VERIFY.md</code> and
  <code>notes.md</code>`
            : ' and <code>VERIFY.md</code>'
        } are documents with no signed entry of their own. ${sentenceStart(stepRef(1))} checks them
  only against the index, which is not signed. Only the package hash in the signed export entry
  binds them, which Birdbrain's own verifier checks and no step above recomputes.</p>
  `
      : ''
  }${
    data.tsaTrustAnchorBundled
      ? ''
      : `<div class="alert">
    <p class="alert-title">No trust anchor is bundled for the configured authority</p>
    <p>Birdbrain ships a trust anchor only for its default time-stamping authority. A different
    authority was configured when ${
      isPackagedExport(options) ? 'the package was built' : 'this report was generated'
    }, so no root file is bundled and
    <code>tsa-intermediates.pem</code> holds only certificates carried inside the tokens
    themselves. Validating a token against certificates it
    supplied is circular and establishes nothing about who issued it. ${sentenceStart(stepRef(6))} therefore requires a
    root obtained independently from the authority that issued the tokens, which each token names
    in its own signing certificate — a name the token asserts about itself, to be used for
    finding the authority and not as proof it issued anything; until such a root is used, the
    tokens demonstrate internal consistency but not authenticity.</p>
  </div>`
  }
</section>`
  },

  signature: {
    id: 'signature',
    title: OPERATOR_STATEMENT_TITLE,
    // The verified sentence points the operator at the run under "Manifest
    // reference", so it asks the tally that section and the cover print whether
    // one ran.
    render: (ctx) => {
      const statement = operatorStatement({
        verificationRan: verificationTally(ctx).ran,
        packaged: isPackagedExport(ctx.options)
      })
        .map(({ text, strong }) => (strong ? `<strong>${esc(text)}</strong>` : esc(text)))
        .join('')
      return `
<section class="sheet">
  <h2>${OPERATOR_STATEMENT_TITLE}</h2>
  <div class="rule-medium"></div>
  <p>${statement}</p>
  <p>${esc(operatorAttribution(ctx.data))}</p>
</section>`
    }
  }
}

// Ruling 47's Persona wording per launched method (#1833, #600).
const LAUNCHED_PERSONA_WORDING: Record<LaunchedCaptureMethod, string> = {
  launched: "captured in the Persona's launched browser",
  'launched-passive': "taken without a click in the Persona's launched browser"
}

// The rules in the words the Operator chooses them by
// (docs/specs/2026-11-01-launched-browser-revision-ui-brief.md, "Copy rules").
const PASSIVE_RULE_WORDING: Record<PassiveCaptureRule, string> = {
  'every-page': 'every page that loads',
  'selector-match': 'pages a Selector matches'
}

// The design's statement of both launched methods' Capture Scope
// (docs/specs/2026-10-10-capture-engine-launched-browser-design.md, "Capture Methods
// `launched` and `launched-passive`").
const LAUNCHED_CAPTURE_SCOPE =
  'the launched browser, which the entry states through its method as a boundary the ' +
  'capture engine enforced, not as an operator declaration'

/**
 * Exhibit layout is the "filed cover sheet" two-column plate: a narrow metadata
 * rail carries the record, stored artefacts and capture environment, while the
 * wide column carries the reproduced image and anything qualifying it. The rail
 * keeps the digest, integrity state and clock basis physically beside the image
 * a reviewer is looking at, and the layout stays legible when a package runs to
 * dozens of exhibits. The cover sheet stays flush-left ("ruled docket"); only
 * the exhibits use the two-column register.
 */
function renderExhibit(e: ExhibitView, total: number, packaged: boolean): string {
  const c = e.capture
  const environment: Array<[string, string]> = []
  const add = (label: string, value: string | number | undefined | null): void => {
    if (value === undefined || value === null || value === '') return
    environment.push([label, String(value)])
  }
  add('Format', c.format === 'mhtml' ? 'MHTML archive' : 'HTML page')
  add('Method', c.method)
  // From the signed entry, and only over a chain that verified; nothing otherwise (#1833, #600,
  // #543).
  const verifiedEngine = e.engine?.chainVerified ? e.engine : undefined
  if (verifiedEngine?.backgroundPersonaLabel !== undefined) {
    add('Persona', `${verifiedEngine.backgroundPersonaLabel}, persona session used`)
  }
  if (verifiedEngine?.launchedMethod !== undefined) {
    const { launchedMethod, launchedPersonaLabel, passiveRule } = verifiedEngine
    if (launchedPersonaLabel !== undefined) {
      add('Persona', `${launchedPersonaLabel}, ${LAUNCHED_PERSONA_WORDING[launchedMethod]}`)
    }
    if (launchedMethod === 'launched-passive') {
      add(
        'Passive capture',
        passiveRule === undefined
          ? 'taken without a click; the entry names no rule'
          : `taken without a click, under the rule “${PASSIVE_RULE_WORDING[passiveRule]}” (${passiveRule})`
      )
    }
    add('Capture Scope', LAUNCHED_CAPTURE_SCOPE)
  }
  add('HTTP status', recordedHttpStatus(c.httpStatus))
  add('Size', c.sizeBytes !== undefined ? formatBytes(c.sizeBytes) : undefined)
  add('Browser', c.browserVersion)
  add('Tool version', c.toolVersion)
  add('Extension version', c.extensionVersion)
  add('Manifest entry', c.manifestIndex !== undefined ? `#${c.manifestIndex}` : undefined)
  add('Consent overlay', c.consentSuppression ? `suppressed (${c.consentSuppression})` : undefined)
  add('Supersedes', c.supersedesCaptureId)
  add('Duplicate of', c.duplicateOfCaptureId)
  // From the signed entry, and only over a chain that verified.
  if (e.linkSource?.chainVerified) {
    add('From a link in', e.linkSource.link.linkedFromCaptureId)
    add('Link source SHA-256', e.linkSource.link.linkedFromContentHash)
    add('Link address', e.linkSource.link.linkHref)
  } else if (e.linkSource) {
    add('From a link in', 'not reported: the manifest chain did not verify')
  }

  // Every path here comes from what the package actually contains. Nothing is
  // inferred from the capture record, so the report cannot send a reviewer
  // looking for a file that was never written.
  const artefacts: Array<[string, string]> = []
  if (e.packaged.pageArchive) {
    artefacts.push(['Page archive', esc(e.packaged.pageArchive)])
  } else if (e.pageArchiveMissing) {
    artefacts.push(['Page archive', 'not available'])
  }
  if (e.packaged.timestampToken) {
    artefacts.push(['Timestamp token', esc(e.packaged.timestampToken)])
  }
  if (e.packaged.screenshot) {
    artefacts.push(['Screenshot', esc(e.packaged.screenshot)])
  }
  if (c.textHash) {
    artefacts.push(['Text digest', `${esc(c.textHash.slice(0, 16))}… (first 16 of 64)`])
  }
  for (const derived of e.derivedFiles) {
    artefacts.push([
      `Derived file — ${derived.derivation}`,
      derived.packagedPath
        ? esc(derived.packagedPath)
        : derived.anchoring === 'no-entry'
          ? 'not enclosed — no manifest entry names it'
          : 'not enclosed'
    ])
  }

  const tls = c.tlsCertChain
  const corroboration =
    tls && 'refetchedAt' in tls
      ? `<div class="note">
      <p class="note-title">Corroboration only — not bound to the capture</p>
      <p>${
        'error' in tls
          ? `A TLS certificate chain could not be retrieved from the origin at ${isoUtc(tls.refetchedAt)}: ${esc(tls.error)}.`
          : `A TLS certificate chain was retrieved from the origin at ${isoUtc(tls.refetchedAt)}, after this capture was stored. It records the certificate served at that
            retrieval time, not at capture time. The interval between the two is stated so that a
            reviewer can weigh it.`
      }</p></div>`
      : ''

  // Pinned archive.org references (#401). This is corroboration in exactly the
  // sense the scope section already defines: obtained from a third party after
  // storage, not bound to the captured transaction. What it establishes is
  // narrower still than the TLS block above — the exhibit holds no copy of the
  // archived page, so the reference attests to a listing, not to content.
  //
  // Only a reference whose recorded address and link both match the captured URL is
  // called a snapshot of it (#867). The rest are kept, in a block of their own.
  const ofThisUrl = e.waybackRefs.filter((ref) => isSnapshotOfUrl(ref, c.url))
  const listedApart = e.waybackRefs.filter((ref) => !isSnapshotOfUrl(ref, c.url))
  const items = (refs: WaybackRef[]): string =>
    refs
      .map((ref) => {
        const delta = formatSnapshotDelta(ref.snapshotTimestamp, e.capture.timestamp)
        const facts = [
          // Escaped like every other value here despite being typed a number:
          // the type is a repo cast over a SQLite column, and INTEGER affinity
          // keeps non-numeric text as TEXT. The repo now coerces on read, so
          // this is the second line and not the only one.
          ref.statusCode !== undefined ? `HTTP ${esc(String(ref.statusCode))}` : null,
          ref.mimeType ? esc(ref.mimeType) : null,
          `looked up ${isoUtc(ref.checkedAt)}`
        ].filter((fact): fact is string => fact !== null)
        return `<li><span class="mono">${isoUtc(ref.snapshotTimestamp)}</span>${
          delta ? ` — ${esc(delta)}` : ''
        }<br><span class="mono">${esc(ref.snapshotUrl)}</span><br><span class="sub">${facts.join(
          ' · '
        )}</span></li>`
      })
      .join('')
  const waybackCorroboration =
    ofThisUrl.length > 0
      ? `<div class="note">
      <p class="note-title">Corroboration only — archive.org references, not bound to the capture</p>
      <p>The operator pinned ${ofThisUrl.length} archive.org snapshot${
        ofThisUrl.length === 1 ? '' : 's'
      } of this URL as corroboration. ${
        ofThisUrl.length === 1 ? 'It was' : 'They were'
      } recorded by the Internet Archive, independently of this capture and at the
      time${ofThisUrl.length === 1 ? '' : 's'} stated below. This exhibit holds no copy of the archived content: what
      follows is a reference to a third party's record. A pinned
      reference establishes that archive.org listed a snapshot at the stated time
      when the operator looked the URL up. It does not establish what the archived
      page contained, nor that the archived page is the page reproduced in this
      exhibit.</p>
      <ul>${items(ofThisUrl)}</ul></div>`
      : ''
  const waybackListedApart =
    listedApart.length > 0
      ? `<div class="note">
      <p class="note-title">Corroboration only — archive.org references not shown to be of the captured URL, not bound to the capture</p>
      <p>The operator pinned ${listedApart.length} archive.org reference${
        listedApart.length === 1 ? '' : 's'
      } that, as recorded, ${
        listedApart.length === 1 ? 'is' : 'are'
      } not of the captured URL or could not be shown to be. ${
        listedApart.length === 1 ? 'It is' : 'They are'
      } listed apart for that reason. Birdbrain does not retrieve or hash the archived content
      when a reference is pinned, and this exhibit holds no copy of it: this ${
        packaged ? 'package' : 'report'
      } states what was recorded when the reference${
        listedApart.length === 1 ? ' was' : 's were'
      } pinned. A reference listed here does not establish that archive.org listed a snapshot of
      the captured URL, nor what an archived page contained.</p>
      <ul>${items(listedApart)}</ul></div>`
      : ''

  const missingBanner = e.pageArchiveMissing
    ? `<div class="alert">
    <p class="alert-title">Stored page archive not available</p>
    <p>${
      c.format === 'mhtml'
        ? 'The MHTML archive for this capture could not be read when this package was assembled.'
        : 'This capture was stored as an HTML page by an older version of Birdbrain, and an Evidence Package does not enclose that file.'
    } The
    metadata below is reproduced from the case record, but the page bytes it describes are not
    present in this package and cannot be independently rehashed. This exhibit is retained rather
    than removed so that the gap is visible.</p>
  </div>`
    : ''

  const annotated = e.annotations.drawn.length > 0
  const image = e.imageMark
    ? `${annotated ? drawnNote(e) : ''}<figure class="plate">
    <div class="plate-frame"><img src="data:image/png;base64,${e.imageMark}" alt="${exhibitTag(
      e.citation
    )} screenshot"></div>
    <figcaption>
      <span class="cap-text"><strong>${exhibitTag(e.citation)}, image.</strong> Rendered page as
      captured${annotated ? ', with the annotations drawn for this report' : ''}.
      ${
        annotated
          ? 'Hashing the image reproduced here will not reproduce the digest below, and that mismatch is expected rather than evidence of alteration.'
          : e.packaged.screenshot
            ? `Packaged copy: <code>${esc(e.packaged.screenshot)}</code>.`
            : ''
      }</span>
      ${screenshotDigestCaption(e)}
    </figcaption>
  </figure>`
    : ''

  // The head strip restates integrity and clock basis in words, so an exhibit
  // photocopied out of the package still carries its own qualification.
  const headState = [e.integrity.label, e.time.label, `recorded ${isoUtc(c.timestamp)}`].join(' · ')

  return `
<section class="sheet exhibit">
  <div class="exhibit-head">
    <span class="exhibit-tag">${exhibitTag(e.citation)}</span>
    <span class="exhibit-of mono">of ${total} · ${esc(headState)}</span>
  </div>
  <h3 class="exhibit-title">${esc(c.title)}</h3>
  <p class="exhibit-url mono">${esc(c.url)}</p>
  <div class="rule-medium tight"></div>

  <div class="plate-grid">
    <aside class="rail">
      <p class="micro-heading first">Record</p>
      ${railRow('Capture identifier', mono(esc(e.captureId)))}
      ${railRow('Captured at', mono(`${isoUtc(c.timestamp)}<br>${local(c.timestamp)} local`))}
      ${railRow('Content Hash (SHA-256)', mono(esc(c.hash)))}
      ${railRow(
        'Integrity at verification',
        `<span class="strong">${esc(e.integrity.label)}</span><span class="sub">${esc(
          e.integrity.detail
        )}</span>`
      )}
      ${railRow(
        'Trusted time',
        `<span class="strong">${esc(e.time.label)}</span><span class="sub">${esc(e.time.detail)}</span>`
      )}
      ${railRow(
        'Entry signature',
        `<span class="strong">${esc(e.entrySignature.label)}</span><span class="sub">${esc(
          e.entrySignature.detail
        )}</span>`
      )}

      <p class="micro-heading">Stored artifacts</p>
      ${artefacts.map(([l, v]) => railRow(l, mono(v))).join('')}

      <p class="micro-heading">Recorded capture environment</p>
      ${environment.map(([l, v]) => railRow(l, esc(v))).join('')}
      ${c.userAgent ? railRow('User agent', mono(esc(c.userAgent))) : ''}
      ${
        c.operatorName || c.operatorId
          ? railRow(
              'Recorded operator',
              `${esc(
                [c.operatorName, c.operatorId].filter(Boolean).join(' · ')
              )}<span class="sub"><em>Self-asserted; not authenticated by Birdbrain.</em></span>`
            )
          : ''
      }
    </aside>

    <div class="plate-main">
      ${missingBanner}
      ${image}
      ${annotationsBlock(e.annotations)}
      ${derivedFilesBlock(e.derivedFiles, packaged)}
      ${captureEngineBlocks(e.engine)}
      ${corroboration}
      ${waybackCorroboration}${waybackListedApart}
    </div>
  </div>
</section>`
}

// The capture engine's fields, worded from the entry alone and quoted only
// over a chain that verified (the plan's Step 5). ADR-0035 never lets the
// Transaction Record read as more than the inventory supports, and ADR-0036 has
// the credential headers stated as present with their values replaced.

const INVENTORY_ABSENCE_TEXT: Record<InventoryAbsenceReason, string> = {
  'not-taken': 'not taken: the build that made this capture does not take this file',
  failed: 'not stored: the capture engine attempted this file and stored none',
  'page-not-recorded': 'not taken: the network recording did not cover this page',
  'back-forward-cache':
    'not taken: the browser restored this page from its back-forward cache, so no request loaded it',
  'not-taken-passive': 'not taken: a capture taken without a click takes no PDF'
}

const SCREENSHOT_ABSENCE_TEXT: Record<(typeof SCREENSHOT_ABSENCE_REASONS)[number], string> = {
  failed: INVENTORY_ABSENCE_TEXT.failed,
  'turned-off': 'not taken: the setting for screenshots was off when this capture was taken'
}

const SCROLL_TO_LOAD_OUTCOME_TEXT: Record<ScrollToLoadOutcome, string> = {
  'nothing-to-scroll': 'it found nothing to scroll',
  'height-cap': 'it stopped when the page reached the height limit the phase scrolls to',
  'stopped-growing': 'it stopped when the page stopped growing and scrolling made no progress',
  'time-budget': 'it stopped when the phase reached its time limit'
}

const BOUND_TLS_ABSENCE_TEXT: Record<BoundTlsAbsence, string> = {
  'not-recorded': 'this capture has no Transaction Record',
  'not-https': 'the main document was not served over HTTPS',
  'from-cache': 'the response for the main document reported a cache hit',
  'not-reported':
    'the browser reported no security details on the response for the main document, the window committed a page after network recording stopped, or the page the capture saved was not one that response loaded'
}

function captureEngineBlocks(engine: CaptureEngineEntry | undefined): string {
  if (!engine || Object.keys(engine.facts).length === 0) return ''
  if (!engine.chainVerified) {
    return `<div class="note">
    <p class="note-title">Capture engine fields not reported</p>
    <p>This capture's manifest entry carries capture engine fields, but the manifest chain did not
    verify when this report was generated, so the values that entry records are unverified and
    are not reported here.</p>
  </div>`
  }
  const {
    inventory,
    scrollToLoad,
    boundTls,
    boundTlsAbsent,
    launchedBrowser = false
  } = engine.facts
  return [
    inventory ? inventoryBlock(inventory, engine.facts) : '',
    inventory?.transactionRecord.present
      ? transactionRecordBlock(inventory.transactionRecord, launchedBrowser)
      : '',
    scrollToLoad ? scrollToLoadBlock(scrollToLoad) : '',
    boundTls ? boundTlsBlock(boundTls) : '',
    boundTlsAbsent
      ? `<div class="note">
    <p class="note-title">Bound TLS Details</p>
    <p>The manifest entry records no Bound TLS Details: ${esc(BOUND_TLS_ABSENCE_TEXT[boundTlsAbsent])}.</p>
  </div>`
      : ''
  ].join('')
}

function yesNo(value: boolean): string {
  return value ? 'yes' : 'no'
}

function inventoryBlock(
  inventory: CaptureInventory,
  {
    transactionRecordHash,
    pdfHash,
    launchedBrowser,
    throughCompanion,
    sourceNotRead
  }: CaptureEngineFacts
): string {
  const { mhtml, screenshot, transactionRecord, pdf } = inventory
  const digest = (hash: string | undefined): string =>
    hash ? `; the entry anchors it by SHA-256 <span class="mono break">${esc(hash)}</span>` : ''
  // Pinning is for background renders only (ADR-0055).
  const unpinned = launchedBrowser
    ? 'in a browser Birdbrain launched'
    : throughCompanion
      ? 'through the Companion'
      : undefined
  const pageArchive = sourceNotRead
    ? `<strong>Page archive (MHTML):</strong> taken. The manifest entries this report read do not
    include the one this capture was copied from, so the report does not say whether Image Source
    Pinning ran. The entry's two pinning counts are ${mhtml.pinnedImages} and ${
      mhtml.pinnedImagesNotLoaded
    }.`
    : unpinned
      ? `<strong>Page archive (MHTML):</strong> taken. No Image Source Pinning runs for a capture
    taken ${unpinned}, so no image was pinned before the screenshot or the
    save; the entry's two pinning counts, ${mhtml.pinnedImages} and ${
      mhtml.pinnedImagesNotLoaded
    }, are not the result of a pin.`
      : `<strong>Page archive (MHTML):</strong> taken. ${mhtml.pinnedImages} image${
          mhtml.pinnedImages === 1 ? ' was' : 's were'
        } offered as a set of sources and pinned to the source the page displayed before the screenshot and the save, and ${
          mhtml.pinnedImagesNotLoaded
        } of them were still loading, or had failed to load, just before the save. The counts cover
    only images in the page's own document, outside frames, shadow roots and
    <code>picture</code> elements, that had finished loading and displayed an image before the
    pin; an image still loading when the wait before the pin ended, one that failed to load, and
    one shown from a <code>blob:</code> address were left as they were and are not counted.`
  // The shared text says a recording ran and missed the page, which is not so for the Companion.
  const recordAbsence = (reason: InventoryAbsenceReason): string => {
    if (reason !== 'page-not-recorded') return INVENTORY_ABSENCE_TEXT[reason]
    if (throughCompanion) {
      return 'not taken: no network recording ran, because the page had loaded before the Companion attached to it'
    }
    if (sourceNotRead) return 'not taken: no network recording covered this page'
    return INVENTORY_ABSENCE_TEXT[reason]
  }
  const printed = throughCompanion
    ? ', printed after the other files were taken'
    : sourceNotRead
      ? ''
      : ', printed after network collection stopped'
  const items = [
    pageArchive,
    screenshot.present
      ? `<strong>Screenshot:</strong> taken, ${screenshot.width} × ${screenshot.height} pixels, of a
    content area of ${screenshot.contentWidth} × ${screenshot.contentHeight} CSS pixels. Scaled
    down: ${yesNo(screenshot.scaled)}. Cut short of the content height: ${yesNo(
      screenshot.truncated
    )}. Trailing background trimmed: ${yesNo(screenshot.trimmed)}.`
      : `<strong>Screenshot:</strong> ${esc(SCREENSHOT_ABSENCE_TEXT[screenshot.reason])}.`,
    `<strong>Transaction Record:</strong> ${
      transactionRecord.present
        ? `taken${digest(transactionRecordHash)}.`
        : `${esc(recordAbsence(transactionRecord.reason))}.`
    }`,
    `<strong>PDF:</strong> ${
      pdf.present
        ? `taken${printed}${digest(pdfHash)}.`
        : `${esc(INVENTORY_ABSENCE_TEXT[pdf.reason])}.`
    }`
  ]
  return `<div class="note">
    <p class="note-title">Artifact inventory</p>
    <p>What the signed manifest entry for this capture records about each file the capture engine
    took, and why any is missing.</p>
    <ul>${items.map((item) => `<li>${item}</li>`).join('')}</ul>
  </div>`
}

// A schema-7 member is stated only when the entry carries it, so a record written
// without it renders as it did at schema 6.
function optionalCount(label: string, value: number | undefined): Array<[string, number]> {
  return value === undefined ? [] : [[label, value]]
}

function transactionRecordBlock(
  record: Extract<CaptureInventory['transactionRecord'], { present: true }>,
  launchedBrowser: boolean
): string {
  const { servedByServiceWorker, requestBodiesWithheld, httpCacheDisabled } = record
  const counts: Array<[string, number]> = [
    ['Exchanges recorded as a request and a response (each redirect hop counts)', record.exchanges],
    ['Served from the cache, recorded as a request only', record.cached],
    ...optionalCount('Served by a service worker', servedByServiceWorker),
    ['Cancelled, recorded as a request only', record.cancelled],
    ['Failed, recorded as a request only', record.failed],
    ['Still in flight when collection stopped, recorded as a request only', record.inFlight],
    ['Finished with no response, recorded as a request only', record.finishedWithoutResponse],
    [
      launchedBrowser
        ? 'Responses recorded without their body: every body the launched browser returned as text, which the capture engine does not keep, and any body over the size budget or not returned by the browser'
        : 'Responses recorded without their body, which was over the size budget, was not returned by the browser, or had not arrived when the capture engine stopped waiting for it',
      record.bodiesOmitted
    ],
    ['Requests whose body the browser did not hand over in full', record.incompleteRequestBodies],
    ...optionalCount(
      'Requests whose body the capture engine withheld; a Transaction Record from a launched browser holds no request body',
      requestBodiesWithheld
    ),
    ['WebSocket connections opened, whose messages are not recorded', record.webSockets],
    [
      'Targets recorded: the page, and the frames and workers whose setup answered',
      record.recordedTargets
    ],
    [
      'Targets not recorded, whose setup failed, did not answer, or was not attempted; requests made in or below one may be missing from the record',
      record.unrecordedTargets
    ]
  ]
  // ADR-0051: a launched browser's record holds no request body, and the count
  // is how the entry says so; a `background` record keeps its request bodies.
  const body = requestBodiesWithheld === undefined ? 'a body' : 'a response body'
  const replaced =
    record.replacedHeaders.length > 0
      ? `Headers present with their values replaced: ${record.replacedHeaders
          .map((name) => `<code>${esc(name)}</code>`)
          .join(', ')}. Each named header appears in the record, and its value does not. A token
    in a URL, ${body}, or any other header stays in the record.`
      : `The entry names no header whose value was replaced. A token in a URL, ${body}, or any header stays in the record.`
  const cache = httpCacheDisabled
    ? '<p>The entry records that the capture engine disabled the HTTP cache on the recorded targets.</p>'
    : ''
  return `<div class="note">
    <p class="note-title">Transaction Record</p>
    <p>The Transaction Record is the browser's account of the network exchanges the capture engine
    recorded for this page: headers as the browser parsed them, and bodies as it handed them over,
    decoded. It is not a packet capture and holds no bytes read from the network, so a stored body
    can differ from the bytes the server sent. The counts below are from the signed manifest entry.
    Each one except the exchanges recorded and the two target counts is an exchange the record
    lacks or holds only in part. An exchange the browser never reported to the capture engine is in
    neither the record nor these counts.</p>
    <ul>${counts
      .map(([label, value]) => `<li>${esc(label)}: <span class="mono">${value}</span></li>`)
      .join('')}</ul>${cache}
    <p>${replaced}</p>
    <p>Size budget the record was kept under: ${esc(
      formatBytes(record.budget.totalBytes)
    )} in total, ${esc(formatBytes(record.budget.resourceBytes))} per resource.</p>
  </div>`
}

function scrollToLoadBlock(record: ScrollToLoadRecord): string {
  const { requested, ran, outcome, endHeight, scrollLockLifted } = record
  // Only a `companion` Capture, or a Duplicate of one, records this (the Companion design, D9).
  if (!requested) {
    return `<div class="note">
    <p class="note-title">Scroll-to-load</p>
    <p>Not requested, so it did not run.</p>
  </div>`
  }
  const how = !ran
    ? 'Requested, and did not run.'
    : `Requested, and ran; ${
        outcome ? esc(SCROLL_TO_LOAD_OUTCOME_TEXT[outcome]) : 'the entry records no outcome'
      }.`
  const height =
    endHeight !== undefined
      ? ` The last height it read of the document or inner panel it scrolled was ${endHeight} CSS pixels.`
      : ''
  const lock = scrollLockLifted
    ? " It lifted the page's scroll lock, which can change which lazy-loaded content loaded."
    : ' It did not lift a scroll lock.'
  return `<div class="note">
    <p class="note-title">Scroll-to-load</p>
    <p>${how}${height}${lock}</p>
  </div>`
}

function boundTlsBlock(tls: BoundTls): string {
  const keyExchange = tls.keyExchange
    ? esc(tls.keyExchange)
    : 'not applicable, as the browser reported it'
  const rows: Array<[string, string]> = [
    ['Protocol', esc(tls.protocol)],
    [
      'Key exchange',
      `${keyExchange}${tls.keyExchangeGroup ? `, group ${esc(tls.keyExchangeGroup)}` : ''}`
    ],
    ['Cipher', `${esc(tls.cipher)}${tls.mac ? `, MAC ${esc(tls.mac)}` : ''}`],
    ['Subject', esc(tls.subjectName)],
    [
      'Subject alternative names',
      tls.sanList.length > 0 ? tls.sanList.map(esc).join(', ') : 'none'
    ],
    ['Issuer', esc(tls.issuer)],
    [
      'Certificate validity period, as the browser reported it',
      `${isoUtc(tls.validFrom)} to ${isoUtc(tls.validTo)}`
    ],
    [
      'Certificate Transparency compliance, as the browser reported it',
      esc(tls.certificateTransparencyCompliance)
    ],
    [
      'Server signature algorithm',
      tls.serverSignatureAlgorithm !== undefined
        ? `${tls.serverSignatureAlgorithm} (TLS SignatureScheme code point)`
        : 'not reported'
    ],
    ['Encrypted Client Hello', tls.encryptedClientHello ? 'used' : 'not used']
  ]
  const scts = tls.signedCertificateTimestampList
  const sctList =
    scts.length > 0
      ? `<ul>${scts
          .map(
            (sct) =>
              `<li>${esc(sct.logDescription)} (log ID <span class="mono break">${esc(
                sct.logId
              )}</span>), at ${isoUtc(sct.timestamp)}; status as reported: ${esc(
                sct.status
              )}; origin: ${esc(sct.origin)}; ${esc(sct.hashAlgorithm)} with ${esc(
                sct.signatureAlgorithm
              )}, signature <span class="mono break">${esc(sct.signatureData)}</span></li>`
          )
          .join('')}</ul>`
      : ''
  return `<div class="note">
    <p class="note-title">Bound TLS Details: the browser's summary of the captured transaction</p>
    <p>The browser reported these security details on the response for this page's main document.
    They are part of this capture, unlike a certificate chain retrieved from the origin after
    storage. They hold no certificate bytes, so they support no independent signature check.</p>
    <ul>${rows.map(([label, value]) => `<li>${esc(label)}: ${value}</li>`).join('')}</ul>
    <p>Signed certificate timestamps: ${scts.length}</p>
    ${sctList}
  </div>`
}

/**
 * One derived file in a standalone report: what the chain says about it, and
 * what the export's verification run found in its stored bytes. Both, because
 * the chain half alone leaves an operator holding a Case with a LOST derived
 * file untold that it is lost — the packaged report says so plainly and this
 * one has no reason to be quieter. Neither half mentions enclosure: a
 * standalone report encloses nothing.
 */
function standaloneDerivedRow(derived: ExportDerivedFile): string {
  const chainState =
    derived.anchoring === 'anchored'
      ? 'anchored in the chain by its own entry'
      : derived.anchoring === 'chain-unverified'
        ? 'named by a manifest entry, over a chain that did not verify'
        : 'named by no manifest entry'
  // Absent for a file the chain does not vouch for: nothing was hashed against
  // anything, and the chain half above already says why.
  const byteState =
    derived.verification?.status === 'verified'
      ? 'the stored bytes recompute to the digest that entry records'
      : derived.verification?.status === 'tampered'
        ? 'the stored bytes no longer recompute to the digest that entry records'
        : derived.verification?.status === 'missing'
          ? 'the stored file could not be read'
          : null
  return `<li><span class="mono">${esc(derived.derivation)}</span> — ${esc(chainState)}${
    byteState ? `; ${esc(byteState)}` : ''
  }<br><span class="sub">Recorded digest ${esc(derived.contentHash)}</span></li>`
}

/**
 * The derived-file disclosure, for an Exhibit of any kind.
 *
 * Three facts decide what is said, and all three are settled before this runs:
 * what the chain says about the file (`anchoring`, from `verifyDerivedFiles`),
 * whether the export actually read its bytes for packaging (`packagedPath`,
 * from the single enclosure read in export.ts), and what the verification run
 * found in those bytes (`verification.status`, which the standalone branch
 * renders as the stored-file result). Nothing here re-derives any of them, and
 * no sentence about enclosure is printed unless a package was produced.
 *
 * Each state has been told wrongly once, which is why they are enumerated:
 * an unanchored legacy thumbnail (X34) shipped under an anchoring claim no
 * entry supported; a file on a BROKEN chain was described as one "no entry
 * states what was produced" for, while its `derivation` entry sat in the same
 * zip saying both; a file with no entry whose bytes were also gone was
 * reported as one the chain anchors; and a file whose bytes existed but could
 * not be read was named as enclosed at a path the zip did not contain.
 */
function derivedFilesBlock(files: ExportDerivedFile[], packaged: boolean): string {
  if (files.length === 0) return ''

  const row = (derived: ExportDerivedFile, path: string): string =>
    `<li><span class="mono">${esc(derived.derivation)}</span> — <span class="mono">${esc(
      path
    )}</span><br><span class="sub">Recorded digest ${esc(derived.contentHash)}</span></li>`

  // A standalone report encloses nothing, so it says nothing about enclosure:
  // every file here would otherwise land in the not-enclosed bucket and be
  // described as a gap, over bytes that are on disk and fine.
  if (!packaged) {
    return `<div class="note">
    <p class="note-title">Derived files</p>
    <p>${files.length} file${files.length === 1 ? ' was' : 's were'} computed from this exhibit by
    the tool. A derived file is cited by its parent and its derivation and carries no exhibit
    number of its own. This document was exported on its own rather than as an evidence package,
    so ${
      files.length === 1 ? 'it is' : 'they are'
    } not enclosed with it and nothing here states otherwise; what is stated is what the case
    records and what the manifest chain says about ${files.length === 1 ? 'it' : 'them'}.</p>
    <ul>${files.map(standaloneDerivedRow).join('')}</ul>
  </div>`
  }

  const enclosed = files.filter((file) => file.anchoring === 'anchored' && file.packagedPath)
  const absent = files.filter((file) => file.anchoring === 'anchored' && !file.packagedPath)
  const unverified = files.filter((file) => file.anchoring === 'chain-unverified')
  const held = files.filter((file) => file.anchoring === 'no-entry')

  const enclosedBlock =
    enclosed.length === 0
      ? ''
      : `<div class="note">
    <p class="note-title">Derived files</p>
    <p>${enclosed.length} file${enclosed.length === 1 ? ' was' : 's were'} computed from this
    exhibit by the tool and ${
      enclosed.length === 1 ? 'is' : 'are'
    } enclosed beside it. A derived file is cited by its parent and its derivation and carries no
    exhibit number of its own; each of these is anchored in the chain by its own entry, which
    records the digest of what was produced.</p>
    <ul>${enclosed.map((derived) => row(derived, derived.packagedPath ?? '')).join('')}</ul>
  </div>`

  const absentBlock =
    absent.length === 0
      ? ''
      : `<div class="alert">
    <p class="alert-title">${absent.length} anchored derived file${
      absent.length === 1 ? '' : 's'
    } could not be read and ${absent.length === 1 ? 'is' : 'are'} not enclosed</p>
    <p>The chain anchors ${absent.length} file${absent.length === 1 ? '' : 's'} computed from this
    exhibit, and the stored bytes could not be read when this package was assembled, so
    ${absent.length === 1 ? 'it is' : 'they are'} not enclosed and ${
      absent.length === 1 ? 'is' : 'are'
    } not listed in <code>evidence.json</code>, which indexes what this package contains. This is
    a gap, not a design choice: verification of this package will report the missing ${
      absent.length === 1 ? 'file' : 'files'
    } against the entries that anchor ${absent.length === 1 ? 'it' : 'them'}.</p>
    <ul>${absent.map((derived) => row(derived, 'not enclosed')).join('')}</ul>
  </div>`

  // Worded from the enclosed subset rather than from the bucket: the bytes of
  // a file named over a broken chain can be unreadable too, and "they are
  // enclosed so that a reviewer can check them" would then be false.
  const unverifiedEnclosed = unverified.filter((file) => file.packagedPath).length
  const unverifiedBlock =
    unverified.length === 0
      ? ''
      : `<div class="alert">
    <p class="alert-title">The chain does not verify, so the anchoring of ${
      unverified.length
    } derived file${unverified.length === 1 ? '' : 's'} could not be established</p>
    <p>The enclosed manifest names ${unverified.length} file${
      unverified.length === 1 ? '' : 's'
    } computed from this exhibit, with the derivation and the digest produced, but the manifest
    chain itself did not verify for this export. Nothing therefore vouches for ${
      unverified.length === 1 ? 'that entry' : 'those entries'
    }, and no statement is made here about whether ${
      unverified.length === 1 ? 'this file is' : 'these files are'
    } anchored. ${
      unverifiedEnclosed === unverified.length
        ? `${unverified.length === 1 ? 'It is' : 'They are'} enclosed so that a reviewer can check ${
            unverified.length === 1 ? 'it' : 'them'
          } against the manifest directly`
        : unverifiedEnclosed === 0
          ? `The stored bytes could not be read either, so ${
              unverified.length === 1 ? 'it is' : 'they are'
            } not enclosed`
          : `${unverifiedEnclosed} of ${unverified.length} could be read and ${
              unverifiedEnclosed === 1 ? 'is' : 'are'
            } enclosed; the ${unverified.length - unverifiedEnclosed} listed below as not enclosed
      could not be read`
    }.</p>
    <ul>${unverified
      .map((derived) => row(derived, derived.packagedPath ?? 'not enclosed'))
      .join('')}</ul>
  </div>`

  const heldBlock =
    held.length === 0
      ? ''
      : `<div class="alert">
    <p class="alert-title">${held.length} derived file${
      held.length === 1 ? '' : 's'
    } recorded but not anchored, and therefore not enclosed</p>
    <p>The case records ${held.length} file${held.length === 1 ? '' : 's'} computed from this
    exhibit that no manifest entry names: nothing in the chain states what was produced or from
    which bytes. ${held.length === 1 ? 'It is' : 'They are'} deliberately not enclosed in this
    package, because a file the chain does not cover cannot be verified against it, and
    ${held.length === 1 ? 'it is' : 'they are'} named here rather than omitted silently. The
    tool produces this state when a thumbnail was found beside a capture whose stored screenshot
    could not be verified.</p>
    <ul>${held.map((derived) => row(derived, 'not enclosed')).join('')}</ul>
  </div>`

  return `${enclosedBlock}${absentBlock}${unverifiedBlock}${heldBlock}`
}

/**
 * One committed non-Capture Exhibit, on the same plate as a Capture exhibit so
 * a reader meets one document rather than two (ADR-0023).
 *
 * What is deliberately absent: a reproduced image, a URL, and a capture
 * environment. Birdbrain did not retrieve these bytes — the operator supplied
 * them — so the only things it can attest are the digest, when they were
 * committed to the case, and what the chain says about them since. The block
 * states that limit rather than leaving fields blank.
 */
function renderFileExhibit(e: FileExhibitView, total: number, packaged: boolean): string {
  const { exhibit } = e
  const artefacts: Array<[string, string]> = []
  if (exhibit.packagedPath) {
    artefacts.push(['Enclosed file', esc(exhibit.packagedPath)])
  } else {
    artefacts.push(['Enclosed file', 'not available'])
  }
  if (exhibit.sizeBytes !== null) artefacts.push(['Size', formatBytes(exhibit.sizeBytes)])
  if (exhibit.timestampTokenPath) {
    artefacts.push(['Timestamp token', esc(exhibit.timestampTokenPath)])
  }
  for (const derived of exhibit.derivedFiles) {
    artefacts.push([
      `Derived file — ${derived.derivation}`,
      derived.packagedPath
        ? esc(derived.packagedPath)
        : derived.anchoring === 'no-entry'
          ? 'not enclosed — no manifest entry names it'
          : 'not enclosed'
    ])
  }

  const missingBanner = e.contentMissing
    ? `<div class="alert">
    <p class="alert-title">Stored file not available</p>
    <p>The stored bytes of this exhibit could not be read when this package was assembled. The
    record below is reproduced from the case, but the bytes it describes are not present in this
    package and cannot be independently rehashed. This exhibit is retained rather than removed so
    that the gap is visible.</p>
  </div>`
    : ''

  const headState = [
    e.integrity.label,
    e.time.label,
    `recorded ${isoUtc(exhibit.committedAt)}`
  ].join(' · ')

  return `
<section class="sheet exhibit">
  <div class="exhibit-head">
    <span class="exhibit-tag">${exhibitTag(e.citation)}</span>
    <span class="exhibit-of mono">of ${total} · ${esc(headState)}</span>
  </div>
  <h3 class="exhibit-title">${esc(exhibit.name)}</h3>
  <p class="exhibit-url mono">${esc(exhibit.kind)} · ${esc(exhibit.origin)}</p>
  <div class="rule-medium tight"></div>

  <div class="plate-grid">
    <aside class="rail">
      <p class="micro-heading first">Record</p>
      ${railRow('Exhibit identifier', mono(esc(exhibit.id)))}
      ${railRow(
        'Committed at',
        mono(`${isoUtc(exhibit.committedAt)}<br>${local(exhibit.committedAt)} local`)
      )}
      ${railRow('Content Hash (SHA-256)', mono(esc(exhibit.contentHash)))}
      ${railRow(
        'Integrity at verification',
        `<span class="strong">${esc(e.integrity.label)}</span><span class="sub">${esc(
          e.integrity.detail
        )}</span>`
      )}
      ${railRow(
        'Trusted time',
        `<span class="strong">${esc(e.time.label)}</span><span class="sub">${esc(e.time.detail)}</span>`
      )}
      ${railRow(
        'Entry signature',
        `<span class="strong">${esc(e.entrySignature.label)}</span><span class="sub">${esc(
          e.entrySignature.detail
        )}</span>`
      )}
      ${railRow(
        'Manifest entry',
        exhibit.manifestIndex !== null
          ? mono(`#${exhibit.manifestIndex}`)
          : 'none — this exhibit is not anchored in the chain'
      )}

      <p class="micro-heading">Stored artifacts</p>
      ${artefacts.map(([l, v]) => railRow(l, mono(v))).join('')}
    </aside>

    <div class="plate-main">
      ${missingBanner}
      <div class="note">
        <p class="note-title">Supplied to the tool, not captured by it</p>
        <p>This exhibit is a file added to the case (recorded origin:
        ${esc(exhibit.origin)}). Birdbrain did not retrieve it and makes no statement about where
        it came from or what it shows. What is attested is narrower and is stated above: the
        digest of the bytes, the point at which they entered the case, and whether the chain still
        reconciles for them.</p>
      </div>
      ${derivedFilesBlock(exhibit.derivedFiles, packaged)}
    </div>
  </div>
</section>`
}

// ---------------------------------------------------------------------------
// Renderer
// ---------------------------------------------------------------------------

/** The report whole, its images included. An export writes `buildReportParts` instead (#2304). */
export function buildHtmlReport(data: ReportData, options: ExportOptions): string {
  return buildReportParts(data, options)
    .map((part) => (typeof part === 'string' ? part : part.bytes().toString('base64')))
    .join('')
}

/**
 * The report in order, as its text and the images whose base64 text goes between, so an export
 * can write it with no more than a part of one image in memory. Each image is rendered as a mark.
 * The mark holds random bytes chosen for this one rendering, so no text of a Capture can hold it.
 */
export function buildReportParts(
  data: ReportData,
  options: ExportOptions,
  moduleOrder: ReportModuleId[] = DEFAULT_REPORT_MODULES
): DocumentPart[] {
  const nonce = randomBytes(16).toString('hex')
  const images: PackageFile[] = []
  const html = renderReport(
    data,
    options,
    moduleOrder,
    (image) => `<image ${nonce} ${images.push(image) - 1}>`
  )
  // Splitting on a pattern with one group leaves the text at even places and the group at odd.
  return html
    .split(new RegExp(`<image ${nonce} (\\d+)>`))
    .map((piece, at) => (at % 2 === 0 ? piece : images[Number(piece)]))
}

function renderReport(
  data: ReportData,
  options: ExportOptions,
  moduleOrder: ReportModuleId[],
  markFor: (image: PackageFile) => string
): string {
  const exhibits = buildExhibits(data, options, markFor)
  const fileExhibits = buildFileExhibits(data, options)

  // Two passes: the first discovers which modules actually render, so the
  // contents index can list exactly what follows it and nothing else. Contents
  // is held out of that pass — its own "nothing to list" guard reads `included`,
  // so probing it against the empty seed would drop the index from every report.
  // It may therefore appear in `included` while rendering null in the real pass;
  // that is harmless, because contents is the only reader of `included` and it
  // already excludes itself.
  const probe: ReportContext = { data, options, exhibits, fileExhibits, included: [] }
  const included = moduleOrder.filter(
    (id) => id === 'contents' || REPORT_MODULES[id].render(probe) !== null
  )
  const ctx: ReportContext = { data, options, exhibits, fileExhibits, included }

  const body = included
    .map((id) => REPORT_MODULES[id].render(ctx))
    .filter((html): html is string => html !== null)
    .join('\n')

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Capture report — ${esc(data.caseName)}</title>
<style>${REPORT_PAGE_CSS}${REPORT_ONLY_CSS}${exhibits.some(hasAnnotations) ? ANNOTATION_CSS : ''}</style>
</head>
<body>
${body}
<footer class="running">
  <span>Birdbrain ${esc(data.toolVersion)} · report.html</span>
  <span class="mono">${esc(data.caseName)} · ${isoUtc(data.exportTimestamp)}</span>
</footer>
</body>
</html>`
}

// ---------------------------------------------------------------------------
// Print CSS
// ---------------------------------------------------------------------------

/**
 * Swap `size: letter` for `size: A4` for metric users; nothing else in the
 * sheet depends on paper dimensions (no viewport units, no fixed heights).
 */
export const REPORT_PAGE_CSS = `
@page { size: letter; margin: 0.8in 0.75in 0.9in; }

:root {
  --ink: #111111;
  --ink-2: #222222;
  --ink-3: #444444;
  --ink-4: #555555;
  --muted: #666666;
  --faint: #888888;
  --hair: #dddddd;
  --rule: #bbbbbb;
  --wash: #f5f5f5;
  --sans: "Helvetica Neue", Helvetica, Arial, "Liberation Sans", sans-serif;
  --mono: Menlo, Consolas, "Liberation Mono", "DejaVu Sans Mono", monospace;
}

* { margin: 0; padding: 0; box-sizing: border-box; }
html { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
body {
  font-family: var(--sans);
  font-size: 11pt;
  line-height: 1.45;
  color: var(--ink);
  background: #fff;
  max-width: 8.5in;
  margin: 0 auto;
  padding: 0.6in 0.75in 1in;
}
@media print { body { max-width: none; padding: 0; } }

.mono, code { font-family: var(--mono); font-size: 0.92em; }
code { background: none; }
a { color: var(--ink); text-decoration: underline; text-underline-offset: 2px; }
a:hover { color: var(--ink-4); }
.break { overflow-wrap: anywhere; }
.nowrap { white-space: nowrap; }
.fine { font-size: 9.5pt; line-height: 1.45; color: var(--ink-3); margin-top: 8pt; }
em { font-style: italic; }
strong, .strong { font-weight: 700; color: var(--ink); }

/* Sheets ---------------------------------------------------------------- */
/* Text sections flow one after another; only an exhibit starts a new page,
   because its plate is sized to a sheet. */
.sheet { margin-top: 26pt; }
.sheet:first-of-type { margin-top: 0; }
.exhibit { break-before: page; page-break-before: always; break-inside: auto; }
@media screen {
  body { padding-bottom: 3rem; }
}

/* Cover ----------------------------------------------------------------- */
.wordmark { display: flex; justify-content: space-between; align-items: baseline; border-bottom: 1px solid var(--ink); padding-bottom: 5pt; }
.wordmark-name { font-size: 11pt; font-weight: 700; color: var(--ink); }
.wordmark-kind { font-size: 10pt; color: var(--ink-3); }
.rule-heavy { height: 0; margin: 0 0 16pt; }
.rule-medium { height: 1px; background: var(--rule); margin: 4pt 0 10pt; }
.rule-medium.tight { margin: 8pt 0 0; }
.rule-top { border-top: 1px solid var(--rule); }
.eyebrow { font-size: 10pt; font-weight: 700; color: var(--ink); margin-bottom: 4pt; }
.eyebrow.spaced { margin-top: 18pt; }
.case-name { font-size: 18pt; line-height: 1.25; font-weight: 700; color: var(--ink); }
.case-desc { font-size: 11pt; line-height: 1.45; color: var(--ink-3); margin-top: 6pt; }

.field-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 0 24pt; }
.field { border-bottom: 1px solid var(--hair); padding: 6pt 0; min-width: 0; }
.field.wide { grid-column: 1 / -1; }
.field-label { font-size: 9pt; color: var(--muted); }
.field-value { font-size: 10.5pt; line-height: 1.4; color: var(--ink); margin-top: 2pt; overflow-wrap: anywhere; }
.field-value .sub { display: block; font-size: 9pt; line-height: 1.4; color: var(--ink-4); margin-top: 2pt; }

.attest-box { border: 1px solid var(--rule); padding: 10pt 12pt; margin-top: 18pt; }
.box-title { font-size: 10pt; font-weight: 700; color: var(--ink); }
.tally { display: flex; flex-wrap: wrap; gap: 20pt; margin-top: 8pt; }
.tally-value { font-size: 12pt; font-weight: 700; color: var(--ink); font-variant-numeric: tabular-nums; }
.tally-label { font-size: 9pt; color: var(--ink-4); margin-top: 1pt; }
.box-note { font-size: 9.5pt; line-height: 1.45; color: var(--ink-3); border-top: 1px solid var(--hair); margin-top: 8pt; padding-top: 6pt; }

/* Headings & prose ------------------------------------------------------ */
h2 { font-size: 14pt; font-weight: 700; color: var(--ink); }
.sheet > p { margin-top: 8pt; }
.micro-heading { font-size: 9.5pt; font-weight: 700; color: var(--ink); margin-top: 12pt; margin-bottom: 4pt; }

/* Contents -------------------------------------------------------------- */
.toc { list-style: none; }
.toc-row { display: flex; align-items: baseline; gap: 8pt; padding: 4pt 0; border-bottom: 1px solid var(--hair); }
.toc-label { font-size: 10.5pt; color: var(--ink); }

/* Scope ----------------------------------------------------------------- */
.scope-row { display: grid; grid-template-columns: 1.3in 1fr; gap: 14pt; padding: 8pt 0; border-bottom: 1px solid var(--hair); break-inside: avoid; }
.scope-row dt { font-size: 10pt; font-weight: 700; color: var(--ink); }
.scope-row dd { font-size: 10.5pt; line-height: 1.45; color: var(--ink-2); }

/* Steps ----------------------------------------------------------------- */
.steps { list-style: none; counter-reset: step; }
/* Deliberately not a grid. These items carry inline <strong> and <code>, and every inline
   child of a grid container becomes its own grid item — the prose landed in the 20pt counter
   column and wrapped one word per line (#633). Absolute positioning keeps the same 32pt
   indent without making the item a container. */
.steps > li { counter-increment: step; position: relative; padding: 7pt 0 7pt 28pt; border-bottom: 1px solid var(--hair); break-inside: avoid; font-size: 10.5pt; line-height: 1.45; }
.steps > li::before { content: counter(step) "."; position: absolute; left: 0; top: 7pt; font-weight: 700; color: var(--ink); }

/* Notes & alerts (greyscale-safe: weight and rules carry the emphasis) --- */
.note { border-left: 2px solid var(--rule); padding: 6pt 0 6pt 10pt; margin-top: 12pt; break-inside: avoid; }
.note-title { font-size: 10pt; font-weight: 700; color: var(--ink); }
.note p + p, .note-title + p { font-size: 10pt; line-height: 1.45; color: var(--ink-2); margin-top: 3pt; }
.alert { border: 1px solid var(--ink); padding: 8pt 10pt; margin-top: 12pt; break-inside: avoid; }
.alert-title { font-size: 10pt; font-weight: 700; color: var(--ink); }
.alert p + p { font-size: 10pt; line-height: 1.45; margin-top: 4pt; }

/* Index table ----------------------------------------------------------- */
table.index { width: 100%; border-collapse: collapse; margin-top: 12pt; }
table.index th { text-align: left; font-size: 9.5pt; font-weight: 700; color: var(--ink); padding: 0 6pt 4pt 0; border-bottom: 1px solid var(--ink); }
table.index td { vertical-align: top; padding: 6pt 6pt 6pt 0; border-bottom: 1px solid var(--hair); font-size: 10pt; }
table.index th:last-child, table.index td:last-child { padding-right: 0; }
table.index tr { break-inside: avoid; }
td.num, th.num { width: 22pt; font-weight: 700; color: var(--ink); }
.ex-title { display: block; font-size: 10pt; font-weight: 700; color: var(--ink); line-height: 1.3; }
.ex-url { display: block; font-size: 9pt; color: var(--ink-4); margin-top: 2pt; overflow-wrap: anywhere; }
.state-primary { display: block; font-size: 10pt; font-weight: 700; color: var(--ink); }
.state-secondary { display: block; font-size: 9pt; color: var(--ink-4); margin-top: 2pt; }

.legend { border: 1px solid var(--rule); margin-top: 16pt; break-inside: avoid; }
.legend .box-title { padding: 6pt 10pt; border-bottom: 1px solid var(--rule); background: var(--wash); }
.legend-row { display: grid; grid-template-columns: 1.1in 1fr; gap: 12pt; padding: 5pt 10pt; font-size: 10pt; line-height: 1.4; }
.legend-row span:first-child { font-weight: 700; }

/* Exhibits -------------------------------------------------------------- */
.exhibit-head { display: flex; align-items: baseline; gap: 8pt; }
.exhibit-tag { font-size: 11pt; font-weight: 700; color: var(--ink); }
.exhibit-of { font-size: 9.5pt; color: var(--muted); }
.exhibit-title { font-size: 14pt; font-weight: 700; line-height: 1.25; color: var(--ink); margin-top: 6pt; }
.exhibit-url { font-size: 9.5pt; font-family: var(--mono); line-height: 1.4; color: var(--ink-2); margin-top: 3pt; overflow-wrap: anywhere; }

/* Two-column exhibit plate: metadata rail beside the reproduced image. The
   columns are independent, so a long rail and a tall image each flow without
   clipping the other. min-width:0 on both keeps long digests and URLs from
   forcing the grid wider than the sheet. */
.plate-grid { display: grid; grid-template-columns: 2.3in 1fr; gap: 0 22pt; margin-top: 12pt; align-items: start; }
.rail, .plate-main { min-width: 0; }
.rail { border-top: 1px solid var(--rule); }
.rail .micro-heading { margin-top: 10pt; margin-bottom: 2pt; }
.rail .micro-heading.first { margin-top: 6pt; }
.rail-row { border-bottom: 1px solid var(--hair); padding: 4pt 0; }
.rail-label { font-size: 8.5pt; color: var(--muted); }
.rail-value { font-size: 9.5pt; line-height: 1.4; color: var(--ink); margin-top: 1pt; overflow-wrap: anywhere; }
.rail-value .sub { display: block; font-size: 8.5pt; line-height: 1.4; color: var(--ink-4); margin-top: 2pt; }
.rail-value .strong { font-size: 9.5pt; }
.plate-main > .alert:first-child, .plate-main > .plate:first-child { margin-top: 0; }

.plate { margin-top: 12pt; break-inside: avoid; }
.plate-frame { border: 1px solid var(--rule); background: var(--wash); padding: 6pt; }
.plate-frame img { display: block; width: 100%; height: auto; max-height: 6.4in; object-fit: contain; object-position: top; }
.plate figcaption { margin-top: 5pt; border-bottom: 1px solid var(--hair); padding-bottom: 5pt; }
.cap-text { display: block; font-size: 9.5pt; line-height: 1.4; color: var(--ink-2); }
.cap-meta { display: block; font-size: 8.5pt; line-height: 1.4; color: var(--ink-4); overflow-wrap: anywhere; margin-top: 2pt; }
.legend-block { break-inside: avoid; }
.pins { padding-left: 16pt; font-size: 9.5pt; line-height: 1.45; }
.pins li { margin-top: 3pt; }

/* Document footer, printed once at the end. It is not position:fixed: sections
   flow across pages now, and a fixed strip would print over whatever text
   reached the bottom of a page. Per-page numbering comes from the print engine
   (PDF_FOOTER_TEMPLATE), never from this file. */
.running { display: flex; justify-content: space-between; gap: 16pt; font-size: 8.5pt; color: var(--muted); border-top: 1px solid var(--hair); padding-top: 5pt; margin-top: 22pt; }

/* Narrow screens ---------------------------------------------------------
   Every multi-column grid above is sized in inches for paper. Below roughly a
   sheet's text width those columns stop working — a 2.3in rail leaves too
   little for the plate, and 64-character digests shred a half-width field. Fold
   them to a single column on screen only; @page and print layout are untouched,
   so this can never change what comes out of a printer. */
@media screen and (max-width: 680px) {
  body { padding: 1.25rem 1rem 3rem; font-size: 10.5pt; }
  .field-grid, .plate-grid { grid-template-columns: 1fr; }
  .plate-grid { gap: 0; }
  .rail { border-top: none; }
  .plate-main { margin-top: 14pt; }
  .scope-row, .legend-row { grid-template-columns: 1fr; gap: 4pt; }
  .tally { gap: 14pt; }
  .case-name { font-size: 16pt; }
  .exhibit-title { font-size: 13pt; }
  /* The index table cannot fold, so let it scroll inside its own box rather
     than forcing the whole document to scroll sideways. */
  table.index { display: block; overflow-x: auto; white-space: nowrap; }
  table.index td, table.index th { white-space: normal; }
  .running { flex-direction: column; gap: 3pt; }
}
`

/**
 * Apart because the certification prints REPORT_PAGE_CSS and has no exhibit tag, so a rule there
 * would change the certification's bytes for nothing.
 */
const REPORT_ONLY_CSS = `
.exhibit-tag { white-space: nowrap; }
`

/**
 * The rules an annotated exhibit adds. Only a report that has one carries them, so the report of
 * a Case with no annotations keeps the bytes it has always had.
 */
const ANNOTATION_CSS = `
.drawn-note { margin-top: 0; font-size: 10pt; line-height: 1.45; }
.drawn-note + .plate { margin-top: 8pt; }
table.pins { width: 100%; padding-left: 0; border-collapse: collapse; }
table.pins th { text-align: left; font-size: 8.5pt; font-weight: 400; color: var(--muted); padding: 0 8pt 3pt 0; border-bottom: 1px solid var(--rule); }
table.pins td { vertical-align: top; padding: 4pt 8pt 4pt 0; border-bottom: 1px solid var(--hair); overflow-wrap: anywhere; }
table.pins tr { break-inside: avoid; }
table.pins td:first-child { width: 30pt; }
table.pins td:nth-child(2) { width: 1.4in; }
table.pins td:last-child { white-space: pre-wrap; }
table.pins svg { display: block; width: 18pt; height: 22pt; }
.pin-author { display: inline-block; width: 6pt; height: 6pt; border-radius: 50%; margin-right: 5pt; }
`

/**
 * Footer template for webContents.printToPDF({ displayHeaderFooter: true }),
 * for callers that render report.html to PDF in-app and want numbered pages.
 * Hide the in-document .running strip when using this to avoid two footers.
 */
export const PDF_FOOTER_TEMPLATE = `
<div style="width:100%;font-family:Arial,Helvetica,sans-serif;font-size:8pt;color:#666666;
padding:0 0.75in;display:flex;justify-content:space-between">
  <span class="title"></span>
  <span>Page <span class="pageNumber"></span> of <span class="totalPages"></span></span>
</div>`

// ---------------------------------------------------------------------------
// Fragment helpers
// ---------------------------------------------------------------------------

// The custody statement for a Shared Case (#1511): who holds a chain, what the
// Case was forked from, and every exclusion an Owner recorded. An excluded
// Exhibit is listed here and still enclosed, because decision 10 makes an
// exclusion something an export states, not something it applies.
function sharedCaseBlock(shared: ExportSharedCase, packaged: boolean): string {
  const list = (items: string[]): string =>
    `<ul>${items.map((item) => `<li>${esc(item)}</li>`).join('')}</ul>`
  const inLineage = (path: string): boolean => path.startsWith(`${LINEAGE_DIRECTORY}/`)
  const chains = packaged
    ? `${
        shared.chainPaths.some((path) => !inLineage(path))
          ? " The other members' chains this installation holds are enclosed beside <code>manifest.jsonl</code>."
          : ''
      }${
        shared.chainPaths.some(inLineage)
          ? ` The member chains this installation holds of each Case this one was forked from are enclosed under <code>${LINEAGE_DIRECTORY}/</code>.`
          : ''
      } The export entry is signed with the exporting member's installation key.`
    : ''
  const members =
    shared.members.length > 0
      ? `<p>This Case is shared. Each member keeps its own signed chain.${chains}</p>${list(
          shared.members.map(describeSharedCaseMember)
        )}`
      : `<p>This Case has one member.${chains}</p>`
  const lineage = shared.lineage
    .map(
      (source) =>
        `<p>Forked from Case <code>${esc(source.sourceCaseId)}</code>, whose members were:</p>${list(
          source.members.map(describeSharedCaseMember)
        )}`
    )
    .join('')
  const inScope = shared.exclusions.every((exclusion) => exclusion.inExport)
  const kept = packaged ? 'is still enclosed with its bytes and its hash' : 'is still reported'
  const exclusions =
    shared.exclusions.length > 0
      ? `<p>The Owner excluded ${shared.exclusions.length} exhibit${
          shared.exclusions.length === 1 ? '' : 's'
        }. ${
          inScope ? `Each ${kept}` : `Each one in this export's selection ${kept}`
        }; the exclusion is recorded in the signed chain and listed here, not applied by
    leaving the exhibit out.</p>${list(shared.exclusions.map(describeSharedCaseExclusion))}`
      : ''
  const unverified = shared.verified
    ? ''
    : `<div class="alert">
    <p class="alert-title">The Shared Case did not verify when this report was generated</p>
    <p>${esc(shared.finding ?? 'No finding was recorded.')}</p>
  </div>`
  return `<div class="note">
    <p class="note-title">Shared Case</p>
    ${members}${lineage}${exclusions}
  </div>${unverified}`
}

function field(label: string, valueHtml: string, wide = false): string {
  return `<div class="field${wide ? ' wide' : ''}">
    <div class="field-label">${esc(label)}</div>
    <div class="field-value">${valueHtml}</div>
  </div>`
}

const counted = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`

/** The approved note above an annotated image (#2549). */
function drawnNote({ annotations, packaged }: ExhibitView): string {
  const total = (kind: keyof DrawnByAuthor['counts']) =>
    annotations.drawn.reduce((sum, { counts }) => sum + (counts[kind] ?? 0), 0)
  const redactions = total('redact')
  const others = KIND_NOUNS.reduce((sum, [kind]) => sum + total(kind), total('pin'))
  return `<div class="alert drawn-note"><p><strong>This image differs from the original on purpose:</strong> ${counted(
    others,
    'annotation'
  )} and ${counted(redactions, 'Redaction')} were drawn for this report. The original is ${
    packaged.screenshot ? 'in the Evidence Package' : 'held by the tool'
  }.</p></div>`
}

// Every kind but a pin, which the legend lists, and a Redaction, which the note counts.
const KIND_NOUNS = [
  ['rect', 'rectangle'],
  ['arrow', 'arrow'],
  ['highlight', 'highlight'],
  ['label', 'text label'],
  ['draw', 'free-draw stroke']
] as const

/** What is drawn under the image: the legend of pins, what else is drawn, and what is left out. */
function annotationsBlock({ drawn, legend, leftOut }: ExhibitAnnotations): string {
  const table =
    legend.length > 0
      ? `<p class="micro-heading">Annotation legend</p>
    <table class="pins"><thead><tr><th>Pin</th><th>Author</th><th>Note</th></tr></thead><tbody>${legend
      .map(
        ({ number, color, author, note }) =>
          `<tr><td>${legendMarker(number, color)}</td><td><span class="pin-author" style="background:${color}"></span>${esc(
            author
          )}</td><td>${note ? esc(note) : '(no note)'}</td></tr>`
      )
      .join('')}</tbody></table>`
      : ''
  const lists = drawn.flatMap(({ author, counts }) => {
    const kinds = KIND_NOUNS.flatMap(([kind, noun]) => {
      const n = counts[kind] ?? 0
      return n > 0 ? [counted(n, noun)] : []
    })
    return kinds.length > 0 ? [{ author, list: kinds.join(', ') }] : []
  })
  // Named unless this report's Operator drew all of it.
  const others = drawn.some(({ self }) => !self)
    ? lists.map(({ author, list }) => `${esc(author)}, ${list}`).join('; ')
    : lists.map(({ list }) => list).join('')
  const sentences = [
    others && `${table ? 'Also drawn' : 'Drawn'}: ${others}.`,
    table &&
      drawn.some(({ counts }) => counts.redact) &&
      'A pin that sits under a Redaction is covered in the image; its note still prints here.'
  ].filter(Boolean)
  const block =
    table || sentences.length > 0
      ? `<div class="legend-block">${table}${
          sentences.length > 0 ? `<p class="fine">${sentences.join(' ')}</p>` : ''
        }</div>`
      : ''
  const missing =
    leftOut.length > 0
      ? `<div class="alert"><p class="alert-title">Left out of this report</p>${leftOut
          .map((sentence) => `<p>${esc(sentence)}</p>`)
          .join('')}</div>`
      : ''
  return block + missing
}

// The marker as the image draws it, upright, with the number the pin was stored under.
function legendMarker(number: number, color: string): string {
  // Escaped although typed a number, as the archive reference's status is.
  const shown = esc(String(number))
  return (
    `<svg viewBox="-13 -32 26 32" role="img" aria-label="Pin ${shown}">` +
    `<path d="${PIN_OUTLINE_PATH}" fill="${color}"/>` +
    `<text x="0" y="${4 - PIN_NUMBER_DISTANCE}" text-anchor="middle" font-family="Arial, sans-serif" font-size="${PIN_NUMBER_SIZE}" font-weight="700" fill="${PIN_NUMBER_COLOR}">${shown}</text></svg>`
  )
}

/**
 * The digest line under an exhibit image. Two digests can be in play: the one
 * recorded for the capture at ingest, and the one the bytes this export read
 * actually hash to. They normally match. When they do not, the sidecar has
 * changed since ingest — which is exactly the kind of drift the document exists
 * to surface, so both are printed and the disagreement is named.
 */
function screenshotDigestCaption(e: ExhibitView): string {
  const recorded = e.capture.screenshotHash
  const actual = e.packaged.screenshotDigest
  const label = e.annotations.drawn.length > 0 ? 'unannotated original SHA-256' : 'image SHA-256'

  if (!recorded && !actual) {
    return `<span class="cap-meta mono">image digest not recorded for this capture</span>`
  }
  if (recorded && actual && recorded !== actual) {
    return `<span class="cap-meta mono">${label} ${esc(actual)}<br>recorded at capture ${esc(
      recorded
    )} — the stored image no longer matches the digest recorded for it</span>`
  }
  return `<span class="cap-meta mono">${label} ${esc(actual ?? recorded ?? '')}</span>`
}

/** One labelled row in an exhibit's metadata rail. `valueHtml` is not escaped. */
function railRow(label: string, valueHtml: string): string {
  return `<div class="rail-row">
    <div class="rail-label">${esc(label)}</div>
    <div class="rail-value">${valueHtml}</div>
  </div>`
}

function tally(value: string, label: string): string {
  return `<div><div class="tally-value">${esc(value)}</div><div class="tally-label">${esc(
    label
  )}</div></div>`
}

function legendRow(term: string, detail: string): string {
  return `<div class="legend-row"><span>${esc(term)}</span><span>${esc(detail)}</span></div>`
}

function mono(html: string): string {
  return `<span class="mono break">${html}</span>`
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname
  } catch {
    return ''
  }
}

/**
 * ISO 8601 UTC, seconds precision — the canonical form for every timestamp.
 *
 * Both this and local() return HTML-safe output, including on the unparseable
 * path: capture timestamps originate from an upload payload, so an unparseable
 * value is attacker-controlled text that most call sites interpolate without
 * escaping. Callers must therefore NOT wrap these in esc().
 */
function isoUtc(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return esc(iso)
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z')
}

/** Operator-local rendering, shown only alongside the UTC form, never alone. */
function local(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return esc(iso)
  return d.toLocaleString()
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B (${bytes} bytes)`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB (${bytes} bytes)`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB (${bytes} bytes)`
}

// Keeps text from a Capture from adding a remote reference to the report (ADR-0068).
function esc(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}
