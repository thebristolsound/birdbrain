import {
  COMPANION_METHOD_SENTENCES,
  REPORT_PAGE_CSS,
  describeSharedCaseExclusion,
  describeSharedCaseMember,
  exhibitTag,
  type EntrySignatureStatus,
  type ExportSharedCase
} from '@main/services/reportHtml'
import { KEY_COMPARISON, sentenceStart, stepRef } from '@main/services/verifyProcedure'
import {
  TRUSTED_TIME_AUTHORITY_NOT_CONTACTED,
  TRUSTED_TIME_LABELS,
  TRUSTED_TIME_UNRECORDED_STAMPED_AT,
  timeLimitStatement,
  timesDisagree,
  trustedTimeAttestingParty
} from '@shared/trustedTimeDisclosure'
import type { Capture, CaptureMethod, TrustedTime } from '@shared/types'
import type { EntryTimeLimit, TrustedTimeResult } from '@shared/verify'
import { PACKAGE_ROOT_FILES } from '../../packages/evidence-package-layout/index'

// Minimal shape of the export-time data the certification needs. Kept structural
// (not a hard import of ExportData) so the certifier can be exercised in tests
// without constructing the full export pipeline.
export interface CertificationInput {
  caseName: string
  /** Operator-assigned case number (#399); rendered 'not stated' when absent. */
  caseNumber?: string
  /**
   * Demonstration case (#405): when true the certification carries a prominent
   * statement that the case is seeded fixture data, not collected evidence.
   */
  isDemo: boolean
  /** Free-text purpose-or-authority from the export dialog (#399). */
  purposeOrAuthority?: string
  /**
   * Manifest chain head this package was built against — the same single
   * snapshot the report and evidence.json cite. Null when the manifest was
   * empty or unreadable.
   */
  manifestHead: { index: number; entryHash: string } | null
  /** SHA-256 (hex) of the bundled signing-public-key.pem bytes. */
  signingKeyFingerprint: string
  /**
   * Which key signed which entries of the bundled chain (#1657), in chain
   * order. A chain that continues an imported one has, before the run under
   * signing-public-key.pem, a run for each `import` entry with entries before
   * it, under the key that entry carries; only then does this document list
   * the runs. Absent, empty or a single run: `signingKeyFingerprint` stands
   * alone.
   */
  signingKeyRanges?: SigningKeyRange[]
  /** What this package actually contains, counted from what was packaged. */
  contents: {
    /** Captures that observed a page: every packaged Capture except the Duplicates. */
    captureCount: number
    /** Duplicates (#1015), stated apart because each copies a capture and observed nothing. */
    duplicateCount?: number
    screenshotCount: number
    noteCount: number
    /**
     * Committed Exhibits of every other kind, counted per kind (ADR-0023,
     * #1156). Absent means none — a package of captures alone states the three
     * counts above and nothing more.
     */
    exhibitCountsByKind?: Record<string, number>
    /**
     * Files the tool computed from an Exhibit and enclosed beside it (X17).
     * ENCLOSURE only, decided by the packaged path the zip and `evidence.json`
     * are both built from, so this count and the enclosed set cannot disagree
     * whatever the chain says about anchoring.
     */
    derivedFileCount?: number
    /**
     * Derived Files the case records that NO manifest entry names, and that
     * this package therefore does NOT enclose (X34). Stated rather than left
     * out of the arithmetic: a reader comparing the package against the case
     * has to be told the difference, not left to find it.
     */
    unanchoredDerivedFileCount?: number
    /**
     * Derived Files a manifest entry DOES name over a chain that did not
     * verify, and about whose anchoring this document therefore makes no claim
     * either way. An ANCHORING statement over files already counted under
     * enclosure above — some enclosed, some unreadable and not — never an
     * enclosure statement of its own: read as one it said a file the package
     * does not hold was enclosed.
     */
    unverifiableDerivedFileCount?: number
    /**
     * Derived Files a manifest entry names that this export did not enclose,
     * because the single read of their stored bytes failed — the file is gone,
     * locked, or unreadable. Enclosed by neither the package nor
     * `evidence.json`. With the two counts above this partitions the Case's
     * Derived Files by enclosure; `unverifiableDerivedFileCount` cuts the same
     * files the other way and is not part of that sum.
     */
    missingDerivedFileCount?: number
  }
  exportTimestamp: string
  installationId: string
  operatorName: string
  operatorRole: string
  operatorOrganization: string
  tsaUrl: string
  /**
   * Whether the installation submits anything to the authority named by `tsaUrl`
   * (#1169). Optional and true when absent, matching the settings default.
   */
  tsaEnabled?: boolean
  /**
   * Every exported Capture, each paired with the export's single trusted-time
   * resolution for it — see resolveExportTrustedTime in export.ts. That
   * resolution is this document's ONLY source for the axis, by design (#492):
   * the summary prose is folded out of the same rows it introduces, so the two
   * cannot contradict each other whatever else changes. The pairing is what now
   * guarantees every row has one: a capture cannot arrive without its
   * resolution, so no row falls back to a state nothing resolved (#1110).
   *
   * Not the DB mirror, which is rebuildable state that can disagree with the
   * tokens actually retained; and not the export's HashVerification results,
   * whose trustedTime is an earlier read of the same manifest and so can only be
   * superseded by the snapshot the package is built from.
   */
  captures: CertificationCaptureInput[]
  /**
   * The export's single per-entry signature resolution, keyed by capture id —
   * see resolveEntrySignatures in export.ts. This document's ONLY source for the
   * axis, by design (#611): the summary counts are folded out of the same rows
   * report.html states per exhibit, so the two documents cannot report different
   * totals whatever else changes.
   *
   * That is a guarantee about the counts and about nothing else. The prose the
   * counts sit in is written here and can still say something report.html
   * contradicts — it did, for the no-entry class, before review caught it. A
   * claim about what covers an unsigned capture has to be checked against
   * entrySignatureView in reportHtml.ts by hand.
   *
   * Total over `captures` by construction: resolveEntrySignatures backfills a
   * capture with no entry of its own from the entry under its chain name, else
   * with 'no-entry'. The lookup relies on that rather than defaulting an absent
   * key to a status nothing resolved. A default would be unreachable today and
   * would silently understate the unsigned share if the invariant ever broke;
   * see #1110 for that failure on the trusted-time axis.
   */
  entrySignatureByCaptureId: Map<string, EntrySignatureStatus>
  /**
   * The citation of every numbered Capture in the Case, inside the export or
   * not, as report.html cites it. Read for a Duplicate's source only, which a
   * selection export need not include.
   */
  exhibitCitationByCaptureId: Map<string, string>
  /**
   * Committed Exhibits of every other kind (ADR-0023, #1156), each carrying
   * its own already-resolved trusted-time and entry-signature state. They join
   * the capture rows below in one table and one set of counts: ADR-0023 makes
   * the Exhibit the unit this document describes, so a count that covered
   * captures only would describe part of the package as though it were all of
   * it. Absent or empty for a package of captures alone.
   */
  exhibits?: CertificationExhibitInput[]
  /**
   * The Shared Case this package covers (#1511): the same value report.html
   * and evidence.json state. Absent for a Case never shared or forked.
   */
  sharedCase?: ExportSharedCase | null
  /**
   * Whether the signed entry of a `background` Capture in this package names a Persona, over a
   * chain that verified (#543). Read from the entries and not from `captures`, whose Persona
   * columns the Operator can edit, and it carries no label. Absent means none does.
   */
  holdsBackgroundPersona?: boolean
  /** `holdsCompanionCapture` of the same export (#2380). Absent means none does. */
  holdsCompanionCapture?: boolean
}

/** One run of chain entries that verify under one key, by entry position. */
export interface SigningKeyRange {
  fromIndex: number
  toIndex: number
  /** SHA-256 (hex) of the key's PEM text, byte for byte as the package carries it. */
  fingerprint: string
  /** Position of the `import` entry carrying the key; null for signing-public-key.pem. */
  carriedByImportAt: number | null
}

/** One exported Capture and the trusted-time resolution the export made for it. */
export interface CertificationCaptureInput {
  capture: Capture
  trustedTime: TrustedTimeResult
  /** The time its entry was signed no earlier than (#798); absent when nothing states one. */
  timeLimit?: EntryTimeLimit
}

/** One committed non-Capture Exhibit, as the certifier states it. */
export interface CertificationExhibitInput {
  id: string
  kind: string
  /** The recorded display name — never derived from the storage path (X35). */
  name: string
  exhibitNumber: number
  trustedTime: TrustedTimeResult
  entrySignature: EntrySignatureStatus
}

/**
 * One Exhibit's row. `title`/`url` carry a Capture's page title and URL; for
 * any other kind `title` is the recorded file name and `url` is empty, because
 * Birdbrain did not retrieve those bytes from anywhere and a blank URL column
 * would read as missing data rather than as a kind that has none.
 */
export interface CertificationExhibitRow {
  id: string
  kind: string
  title: string
  url: string
  trustedTime: TrustedTime
  tsaName?: string
  stampedAt?: string
  /** Read only for a row with no token of its own. */
  timeLimit?: EntryTimeLimit
  entrySignature: EntrySignatureStatus
  /** A Capture's method; absent for every other kind. */
  method?: CaptureMethod
  /** A Duplicate's source, by capture id and by citation where the Case records them. */
  duplicateOfCaptureId?: string
  duplicateOfCitation?: string
}

export interface CertificationFields {
  toolName: string
  toolVersion: string
  hashAlgorithm: 'SHA-256'
  processDescription: string
  tsaIdentity: string
  /** False when the installation had trusted timestamping switched off (#1169). */
  tsaContacted: boolean
  certifier: {
    operatorName: string
    operatorRole: string
    operatorOrganization: string
    installationId: string
  }
  trustedTime: {
    stampedCount: number
    pendingCount: number
    noneCount: number
    allStamped: boolean
  }
  entrySignatures: {
    signedCount: number
    unsignedLegacyCount: number
    noEntryCount: number
    allSigned: boolean
  }
  /** Every Exhibit in this export, captures first, in the order given. */
  exhibits: CertificationExhibitRow[]
  exportTimestamp: string
  caseName: string
  caseNumber?: string
  isDemo: boolean
  purposeOrAuthority?: string
  manifestHead: { index: number; entryHash: string } | null
  signingKeyFingerprint: string
  signingKeyRanges: SigningKeyRange[]
  contentsSummary: string
  sharedCase: ExportSharedCase | null
}

// Where a time printed without a token comes from, in the words of report.html. An exhibit of an
// imported or Shared Case was timed on another computer, so this never calls it this Operator's.
const RECORDED_TIME_BASIS =
  'the recorded time is the one in the case record, which Birdbrain takes from the clock of the ' +
  'computer that records an exhibit. This document gives no independent corroboration of that time.'

const TOKENS_NOT_CHECKED =
  "This document does not check the tokens' signatures; " +
  `${PACKAGE_ROOT_FILES.verifyRunbook} ${stepRef(6)} does.`

// Printed once, under the table whose rows state a limit (#798).
const LIMITS_NOT_CHECKED =
  "This document has not checked the authority's signature on the token a time limit above " +
  `rests on; ${PACKAGE_ROOT_FILES.verifyRunbook} ${stepRef('6d')} gives that check.`
// In its place where services disagree, and a row states every token's time (#587).
const TIMES_NOT_CHECKED =
  "This document has not checked the authorities' signatures on the tokens whose times are " +
  `stated above; ${PACKAGE_ROOT_FILES.verifyRunbook} ${stepRef('6d')} gives that check.`

// Printed only for a package holding a Duplicate (#1015), so a package without
// one renders byte for byte as before.
const DUPLICATE_SENTENCE =
  'Duplicates copy an earlier capture and observed nothing themselves, so they are left out ' +
  'of the trusted-time counts below and listed separately.'

// Printed only for a package holding a `launched` Capture with a Persona (#1833, ruling 47). It
// reads the Capture rows, as DUPLICATE_SENTENCE does, and quotes no label from them. Of the Persona
// sentences only BACKGROUND_PERSONA_SENTENCE comes from the signed entries.
const LAUNCHED_PERSONA_SENTENCE =
  'A capture whose method is launched and whose manifest entry names a Persona was captured ' +
  "in the Persona's launched browser."

// The same for a `launched-passive` Capture (#600, ruling 47), with a Persona and without one,
// so a Capture nobody clicked to take is told apart on this document whether or not it has one.
const LAUNCHED_PASSIVE_PERSONA_SENTENCE =
  'A capture whose method is launched-passive and whose manifest entry names a Persona was ' +
  "taken without a click in the Persona's launched browser."
const LAUNCHED_PASSIVE_SENTENCE =
  'A capture whose method is launched-passive and whose manifest entry names no Persona was ' +
  'taken without a click in the launched browser.'

// Printed only when `holdsBackgroundPersona` says so (#543). It quotes no label.
const BACKGROUND_PERSONA_SENTENCE =
  'A capture whose method is background and whose manifest entry names a Persona was captured ' +
  'with that persona session used.'

export function buildCertificationFields(
  data: CertificationInput,
  toolVersion: string
): CertificationFields {
  const captures: CertificationExhibitRow[] = data.captures.map(
    ({ capture, trustedTime, timeLimit }) => {
      const entrySignature = data.entrySignatureByCaptureId.get(capture.id)
      // No default: the map is total over data.captures, so an absent key is a
      // broken invariant rather than a capture without an entry — which the map
      // already spells 'no-entry'. Refuse to certify instead of printing a count
      // that quietly understates how much of the package is unsigned.
      if (entrySignature === undefined) {
        throw new Error(`certification: no entry signature resolved for capture ${capture.id}`)
      }
      const { method, duplicateOfCaptureId } = capture
      return {
        id: capture.id,
        kind: 'capture',
        title: capture.title,
        url: capture.url,
        trustedTime: trustedTime.trustedTime,
        tsaName: trustedTime.tsaName,
        stampedAt: trustedTime.stampedAt,
        timeLimit,
        entrySignature,
        method,
        ...(method === 'duplicate'
          ? {
              duplicateOfCaptureId,
              duplicateOfCitation:
                duplicateOfCaptureId === undefined
                  ? undefined
                  : data.exhibitCitationByCaptureId.get(duplicateOfCaptureId)
            }
          : {})
      }
    }
  )

  // Captures first, then every other kind in the order the export resolved
  // them (Exhibit Number). One list, because every count below is a claim about
  // the package and not about one kind within it.
  const exhibits: CertificationExhibitRow[] = [
    ...captures,
    ...(data.exhibits ?? []).map((exhibit) => ({
      id: exhibit.id,
      kind: exhibit.kind,
      title: exhibit.name,
      url: '',
      trustedTime: exhibit.trustedTime.trustedTime,
      tsaName: exhibit.trustedTime.tsaName,
      stampedAt: exhibit.trustedTime.stampedAt,
      entrySignature: exhibit.entrySignature
    }))
  ]

  // A Duplicate shares its source's content hash, and the export resolves
  // trusted time per content hash, so counting it would count one observation's
  // token twice. Its manifest entry is its own, so the signature counts keep it.
  const observed = exhibits.filter(({ method }) => method !== 'duplicate')
  const hasDuplicates = observed.length < exhibits.length
  const hasLaunchedPersona = data.captures.some(
    ({ capture }) => capture.method === 'launched' && capture.personaLabel
  )
  const passive = data.captures.filter(({ capture }) => capture.method === 'launched-passive')
  const hasPassivePersona = passive.some(({ capture }) => capture.personaLabel)
  const hasPassiveWithoutPersona = passive.some(({ capture }) => !capture.personaLabel)
  const counts: Record<TrustedTime, number> = { rfc3161: 0, pending: 0, none: 0 }
  for (const row of observed) counts[row.trustedTime]++

  const signatureCounts: Record<EntrySignatureStatus, number> = {
    signed: 0,
    'unsigned-legacy': 0,
    'no-entry': 0
  }
  for (const row of exhibits) signatureCounts[row.entrySignature]++

  return {
    toolName: 'Birdbrain',
    toolVersion,
    hashAlgorithm: 'SHA-256',
    processDescription:
      'Each web page was saved as an MHTML archive; a Capture made by an older version may be ' +
      'an HTML page instead. The saved page was hashed with SHA-256. The hash-chained Manifest ' +
      "records that hash, and the hash of each other file an exhibit's Manifest Entry names. A " +
      'Capture made before the Manifest existed has no entry, and ' +
      `${PACKAGE_ROOT_FILES.report} says which. An entry written since per-entry signing began ` +
      'is signed with the key of the installation that wrote it. Editing, removing or ' +
      'reordering an entry breaks the chain at that point, and a changed file no longer matches ' +
      'the hash its entry records. Removing entries from the end leaves a shorter chain that ' +
      'still reconciles, which is why the Manifest head, where this document has one, is printed ' +
      `above and signed into ${PACKAGE_ROOT_FILES.exportEntry}. A chain rewritten whole with no ` +
      'signatures can reconcile too. The ' +
      "Operator, who holds this installation's key, could write a new, consistent chain. Where " +
      'an exhibit has an RFC 3161 token, Birdbrain sent its Content Hash to a Time-Stamping ' +
      'Authority and kept the token it returned.' +
      (hasLaunchedPersona ? ` ${LAUNCHED_PERSONA_SENTENCE}` : '') +
      (hasPassivePersona ? ` ${LAUNCHED_PASSIVE_PERSONA_SENTENCE}` : '') +
      (hasPassiveWithoutPersona ? ` ${LAUNCHED_PASSIVE_SENTENCE}` : '') +
      (data.holdsBackgroundPersona ? ` ${BACKGROUND_PERSONA_SENTENCE}` : '') +
      (data.holdsCompanionCapture ? ` ${COMPANION_METHOD_SENTENCES}` : '') +
      (hasDuplicates ? ` ${DUPLICATE_SENTENCE}` : ''),
    // A declined installation still names its configured endpoint and says that
    // timestamping was switched off (#1169 round-2 review). The process paragraph
    // above speaks only of exhibits that hold a token; `tsaContacted` is what stops
    // the endpoint beside it reading as a statement that this export's hashes went
    // there, without suppressing an identity the package's own verification
    // instructions need.
    tsaIdentity: data.tsaUrl,
    tsaContacted: data.tsaEnabled !== false,
    certifier: {
      operatorName: data.operatorName,
      operatorRole: data.operatorRole,
      operatorOrganization: data.operatorOrganization,
      installationId: data.installationId
    },
    trustedTime: {
      stampedCount: counts.rfc3161,
      pendingCount: counts.pending,
      noneCount: counts.none,
      allStamped: observed.length > 0 && counts.pending + counts.none === 0
    },
    entrySignatures: {
      signedCount: signatureCounts.signed,
      unsignedLegacyCount: signatureCounts['unsigned-legacy'],
      noEntryCount: signatureCounts['no-entry'],
      allSigned:
        exhibits.length > 0 &&
        signatureCounts['unsigned-legacy'] + signatureCounts['no-entry'] === 0
    },
    exhibits,
    exportTimestamp: data.exportTimestamp,
    caseName: data.caseName,
    caseNumber: data.caseNumber,
    isDemo: data.isDemo,
    purposeOrAuthority: data.purposeOrAuthority,
    manifestHead: data.manifestHead,
    signingKeyFingerprint: data.signingKeyFingerprint,
    signingKeyRanges: data.signingKeyRanges ?? [],
    contentsSummary: buildContentsSummary(data.contents),
    sharedCase: data.sharedCase ?? null
  }
}

// Always all three counts, zeros included: "0 operator notes" on a Court
// exhibit states the exclusion plainly rather than hiding it.
//
// Committed Exhibits of other kinds are appended per kind, and a kind the
// package does not hold is omitted rather than printed as a zero: the three
// counts above are fixed categories every package answers for, while the kind
// vocabulary is open (X43) and listing every kind this build knows about would
// turn an unremarkable absence into a finding.
function buildContentsSummary(contents: CertificationInput['contents']): string {
  const plural = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`
  const byKind = Object.entries(contents.exhibitCountsByKind ?? {})
    .filter(([, count]) => count > 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([kind, count]) => plural(count, kind))
  const derived = contents.derivedFileCount ?? 0
  const unanchored = contents.unanchoredDerivedFileCount ?? 0
  const unverifiable = contents.unverifiableDerivedFileCount ?? 0
  const missing = contents.missingDerivedFileCount ?? 0
  const duplicates = contents.duplicateCount ?? 0
  // Enclosure first and in full — the three clauses that partition the Case's
  // Derived Files — then the anchoring disclosure over files already counted.
  // The two were one clause until #1156's fix round, where "N derived files
  // enclosed whose anchoring could not be established" stated the enclosure of
  // a file whose bytes the export could not read.
  return [
    plural(contents.captureCount, 'capture'),
    ...(duplicates > 0 ? [plural(duplicates, 'duplicate')] : []),
    ...byKind,
    plural(contents.screenshotCount, 'screenshot'),
    ...(derived > 0 ? [`${plural(derived, 'derived file')} enclosed`] : []),
    ...(missing > 0
      ? [
          `${plural(missing, 'derived file')} named by a manifest entry whose stored bytes ` +
            'could not be read and are not enclosed'
        ]
      : []),
    ...(unanchored > 0
      ? [`${plural(unanchored, 'unanchored derived file')} recorded and not enclosed`]
      : []),
    ...(unverifiable > 0
      ? [
          `${plural(unverifiable, 'derived file')} counted above whose anchoring could not be ` +
            'established because the chain did not verify'
        ]
      : []),
    plural(contents.noteCount, 'operator note')
  ].join(', ')
}

export function buildCertification(data: CertificationInput, toolVersion: string): string {
  const fields = buildCertificationFields(data, toolVersion)
  return renderCertificationHtml(fields)
}

/**
 * Rendered with the same stylesheet and class vocabulary as report.html
 * (REPORT_PAGE_CSS), so the two documents read as one package rather than two
 * unrelated files. Only the certificate-specific pieces are added below.
 *
 * As in report.html: paper geometry lives in @page, no page numbers are written
 * into the file, nothing encodes meaning in colour, and self-asserted fields are
 * labelled at every occurrence.
 */
function renderCertificationHtml(fields: CertificationFields): string {
  const { certifier, trustedTime, entrySignatures } = fields

  // The tables partition the rows the trusted-time counts are folded from, so a
  // Duplicate is listed in its own table rather than beside the observations.
  const observed = fields.exhibits.filter((c) => c.method !== 'duplicate')
  const duplicates = fields.exhibits.filter((c) => c.method === 'duplicate')
  const stamped = observed.filter((c) => c.trustedTime === 'rfc3161')
  const unstamped = observed.filter((c) => c.trustedTime !== 'rfc3161')

  // Worded over exhibits, not captures: ADR-0023 makes the Exhibit the unit
  // this document describes, and "all 2 captures carry a timestamp" over a
  // package that also encloses an unstamped attachment invites exactly the
  // whole-package reading the count does not support.
  // The counts leave the Duplicates out, so with one present the prose names
  // that scope; "in this export" alone would read as the whole package.
  const notDuplicate = (n: number): string =>
    duplicates.length === 0 ? '' : n === 1 ? ' that is not a Duplicate' : ' that are not Duplicates'

  const trustedTimeProse =
    observed.length === 0 && duplicates.length > 0
      ? `<p>Every exhibit in this export is a Duplicate, listed below, so none is counted
      here.</p>`
      : trustedTime.allStamped
        ? `<p>All ${stamped.length} exhibit${stamped.length === 1 ? '' : 's'} in this export${notDuplicate(
            stamped.length
          )} carry an RFC 3161 token asserting that the exhibit's Content Hash existed no
      later than the time in the token. ${TOKENS_NOT_CHECKED}</p>`
        : stamped.length > 0
          ? `<p>${
              duplicates.length === 0
                ? `RFC 3161 trusted time is asserted <strong>only</strong> for the ${
                    stamped.length
                  } exhibit${stamped.length === 1 ? '' : 's'}`
                : `Of the exhibits that are not Duplicates, RFC 3161 trusted time is asserted <strong>only</strong> for the ${stamped.length}`
            } listed as timestamped below. Each token asserts that the exhibit's Content Hash
        existed no later than the time in the token. ${TOKENS_NOT_CHECKED} For the ${
          unstamped.length
        } remaining exhibit${unstamped.length === 1 ? '' : 's'}${notDuplicate(
          unstamped.length
        )}, <strong>no trusted timestamp is
        asserted</strong>; ${RECORDED_TIME_BASIS}</p>`
          : `<p><strong>No trusted timestamps are asserted</strong> for any of the ${
              unstamped.length
            } exhibit${unstamped.length === 1 ? '' : 's'} in this export${notDuplicate(
              unstamped.length
            )}. ${sentenceStart(RECORDED_TIME_BASIS)}</p>`

  const stampedRows = stamped
    .map((c) => {
      // An empty name is passed as a missing one: the helper falls back on absence only.
      const who = esc(
        trustedTimeAttestingParty({
          trustedTime: c.trustedTime,
          tsaName: c.tsaName || undefined
        })
      )
      const when = c.stampedAt ? isoUtc(c.stampedAt) : TRUSTED_TIME_UNRECORDED_STAMPED_AT
      return `<tr>
        <td><span class="ex-title">${esc(c.title)}</span>
        <span class="ex-url mono">${esc(c.url || c.kind)}</span></td>
        <td class="mono break">${who}<br>${when}</td>
      </tr>`
    })
    .join('')

  // A limit is a paragraph beside short titles and addresses, so its table also takes a column
  // width, which keeps the first column from shrinking.
  const limits = unstamped.flatMap((c) => c.timeLimit ?? [])
  const statesLimits = limits.length > 0

  // The shared axis vocabulary, not a paraphrase (#1169): this document, the
  // report and the PDF cover render the same capture from one set of strings, so
  // a package cannot call an exhibit 'Token pending' here while the other two say
  // no token exists. It also keeps the request claim out — the manifest records
  // tokens, and a declined installation asked for none. The in-app chip carries
  // its own literals and is not rendered from this table: with timestamping on it
  // reads 'Timestamp pending', which is a live queue state no exported document
  // can assert.
  const unstampedRows = unstamped
    .map(
      (c) => `<tr>
        <td><span class="ex-title">${esc(c.title)}</span>
        <span class="ex-url mono">${esc(c.url || c.kind)}</span></td>
        <td><span class="state-primary">${esc(TRUSTED_TIME_LABELS[c.trustedTime])}</span>${
          c.timeLimit
            ? `
        <span class="state-secondary">${esc(timeLimitStatement(c.timeLimit, isoUtc))}</span>`
            : ''
        }</td>
      </tr>`
    )
    .join('')

  const duplicateRows = duplicates
    .map(
      (c) => `<tr>
        <td><span class="ex-title">${esc(c.title)}</span>
        <span class="ex-url mono">${esc(c.url)}</span></td>
        <td>Duplicate of ${exhibitTag(c.duplicateOfCitation ?? '')}</td>
      </tr>`
    )
    .join('')
  // Appended to the unstamped table's line, so a package with no Duplicate
  // renders byte for byte as it did before #1015.
  const duplicatesTable = duplicateRows
    ? `
  <p class="micro-heading">Duplicates</p>
  <table class="index"><thead><tr><th>Title and URL</th>
  <th>Source</th></tr></thead><tbody>${duplicateRows}</tbody></table>`
    : ''

  // Counted from the same rows report.html states per exhibit, so the summary
  // and the per-exhibit disclosure are one derivation (#611). The all-signed
  // branch states the all-clear and stops: a package with no legacy entries has
  // nothing to disclose, and a "0 unsigned" row reads as a finding rather than
  // as the unremarkable absence it is. An empty export gets its own branch for
  // the same reason — otherwise it falls through to the none-signed wording and
  // prints a bolded negative finding about a set with nothing in it.
  //
  // Counts only, by ruling on #1460: the document states how many entries carry a
  // signature and makes no claim about what else covers an unsigned capture or
  // whether a present signature verifies. Each such claim tried here was false
  // for some capture class, and none is in #611's criteria.
  const { signedCount, unsignedLegacyCount, noEntryCount } = entrySignatures
  const unsignedTotal = unsignedLegacyCount + noEntryCount
  const total = fields.exhibits.length
  const breakdown = `(${unsignedLegacyCount} with an unsigned entry, ${noEntryCount} with no manifest entry)`
  const perExhibit =
    `${PACKAGE_ROOT_FILES.report} states the signature status of each exhibit. This document ` +
    `counts signatures; it does not check them. ${PACKAGE_ROOT_FILES.verifyRunbook} ` +
    `${stepRef(2)} does.`

  const entrySignatureProse =
    total === 0
      ? `<p>This export contains no exhibits, so there is no manifest entry for this document to
        report a signature for.</p>`
      : entrySignatures.allSigned
        ? `<p>A signature is present on the manifest entry for every exhibit in this export
          (${signedCount} of ${total}). ${perExhibit}</p>`
        : signedCount > 0
          ? `<p>A signature is present on the manifest entry for ${signedCount} of the ${total}
            exhibits in this export. For the remaining ${unsignedTotal} exhibit${
              unsignedTotal === 1 ? '' : 's'
            } ${breakdown},
            <strong>no entry signature is asserted</strong>. ${perExhibit}</p>`
          : `<p><strong>No entry signature is asserted</strong> for any of the ${total} exhibit${
              total === 1 ? '' : 's'
            } in this export ${breakdown}. ${perExhibit}</p>`

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Export statement — ${esc(fields.caseName)}</title>
<style>${REPORT_PAGE_CSS}</style>
</head>
<body>
<section class="sheet">
  <header class="wordmark">
    <span class="wordmark-name">${esc(fields.toolName)}</span>
    <span class="wordmark-kind">Export statement</span>
  </header>
  <div class="rule-heavy"></div>

  <p class="eyebrow">Case</p>
  <h1 class="case-name">${esc(fields.caseName)}</h1>
  <p class="case-desc">This statement records which tool produced the export, how the exhibits
  were captured and hashed, which trusted-time and signature checks apply to them, and who ran
  the export. It is a factual record of the package, not a legal declaration.</p>
  ${
    fields.isDemo
      ? `<div class="alert">
    <p class="alert-title">Demonstration case</p>
    <p>This case is the demonstration case seeded by ${esc(fields.toolName)}. The captures it was
    seeded with are <strong>fixture data</strong> supplied with the tool, not evidence.
    This export must not be presented as collected evidence.</p>
  </div>`
      : ''
  }

  <p class="eyebrow spaced">Package</p>
  <div class="field-grid rule-top">
    <div class="field"><div class="field-label">Case number (self-asserted)</div>
      <div class="field-value">${fields.caseNumber ? esc(fields.caseNumber) : 'not stated'}</div></div>
    <div class="field"><div class="field-label">Contents</div>
      <div class="field-value">${esc(fields.contentsSummary)}</div></div>
    <div class="field wide"><div class="field-label">Manifest head at export</div>
      <div class="field-value">${
        fields.manifestHead
          ? `<span class="mono break">entry #${fields.manifestHead.index} · ${esc(
              fields.manifestHead.entryHash
            )}</span>`
          : 'not available: the Manifest holds no entry, or this export could not read its last line.'
      }</div></div>
    ${signingKeyFields(fields)}
  </div>

  ${fields.sharedCase ? sharedCaseFields(fields.sharedCase) : ''}

  <p class="eyebrow spaced">Tool that wrote this export</p>
  <div class="field-grid rule-top">
    <div class="field"><div class="field-label">Tool name</div>
      <div class="field-value">${esc(fields.toolName)}</div></div>
    <div class="field"><div class="field-label">Tool version</div>
      <div class="field-value">${esc(fields.toolVersion)}</div></div>
    <div class="field"><div class="field-label">Hash algorithm</div>
      <div class="field-value">${esc(fields.hashAlgorithm)}</div></div>
    <div class="field"><div class="field-label">Time-stamping authority (configured)</div>
      <div class="field-value">${
        // Monospace is for the endpoint, which is a URL a reader may need to
        // transcribe character by character. The note that timestamping was
        // switched off is prose and is set as prose, the way report.html already sets it.
        `<span class="mono break">${
          fields.tsaIdentity ? esc(fields.tsaIdentity) : 'none configured'
        }</span>${fields.tsaContacted ? '' : `<br>${esc(TRUSTED_TIME_AUTHORITY_NOT_CONTACTED)}`}`
      }</div></div>
  </div>

  <h2 style="margin-top:22pt">Process</h2>
  <div class="rule-medium"></div>
  <p>${esc(fields.processDescription)}</p>

  <h2 style="margin-top:22pt">Trusted time</h2>
  <div class="rule-medium"></div>
  ${trustedTimeProse}
  ${
    stampedRows
      ? `<p class="micro-heading">Timestamped exhibits</p>
  <table class="index"><thead><tr><th>Title or file name, and URL or kind</th>
  <th>Authority and asserted time (UTC)</th></tr></thead><tbody>${stampedRows}</tbody></table>`
      : ''
  }
  ${
    unstampedRows
      ? `<p class="micro-heading">Exhibits without trusted time</p>
  <table class="index"><thead><tr><th${statesLimits ? ' style="width:50%"' : ''}>Title or file name, and URL or kind</th>
  <th>Clock basis</th></tr></thead><tbody>${unstampedRows}</tbody></table>${
    statesLimits
      ? `\n  <p>${limits.some(timesDisagree) ? TIMES_NOT_CHECKED : LIMITS_NOT_CHECKED}</p>`
      : ''
  }`
      : ''
  }${duplicatesTable}

  <h2 style="margin-top:22pt">Entry signatures</h2>
  <div class="rule-medium"></div>
  ${entrySignatureProse}

  <h2 style="margin-top:22pt">Operator</h2>
  <div class="rule-medium"></div>
  <div class="field-grid rule-top">
    <div class="field"><div class="field-label">Name (self-asserted)</div>
      <div class="field-value">${esc(certifier.operatorName)}</div></div>
    <div class="field"><div class="field-label">Role (self-asserted)</div>
      <div class="field-value">${
        certifier.operatorRole ? esc(certifier.operatorRole) : 'not stated'
      }</div></div>
    <div class="field"><div class="field-label">Organization (self-asserted)</div>
      <div class="field-value">${
        certifier.operatorOrganization ? esc(certifier.operatorOrganization) : 'not stated'
      }</div></div>
    <div class="field"><div class="field-label">Installation identifier</div>
      <div class="field-value"><span class="mono break">${esc(
        certifier.installationId
      )}</span></div></div>
    <div class="field wide"><div class="field-label">Export generated</div>
      <div class="field-value"><span class="mono">${isoUtc(fields.exportTimestamp)}</span></div></div>
    <div class="field wide"><div class="field-label">Purpose or authority (self-asserted)</div>
      <div class="field-value">${
        fields.purposeOrAuthority ? esc(fields.purposeOrAuthority) : 'not stated'
      }</div></div>
  </div>

  <div class="alert">
    <p class="alert-title">Self-asserted identity</p>
    <p>The operator identity above — name, role and organization — is entered by the operator.
    It is <strong>not</strong> cryptographically authenticated by ${esc(fields.toolName)}, which
    does not verify the operator's real-world identity. A signature shows which key
    signed a Manifest Entry, not who held the key. The SHA-256 of
    ${PACKAGE_ROOT_FILES.signingPublicKey} is printed above. ${KEY_COMPARISON}</p>
  </div>
</section>

<footer class="running">
  <span>${esc(fields.toolName)} ${esc(fields.toolVersion)} · certification.html</span>
  <span class="mono">${esc(fields.caseName)} · ${isoUtc(fields.exportTimestamp)}</span>
</footer>
</body>
</html>`
}

// One field per run of entries when the chain continues an imported one
// (#1657): the enclosed key's fingerprint alone names a key the entries before
// the `import` entry do not verify under. A chain with one run keeps the single
// field it always had.
function signingKeyFields(fields: CertificationFields): string {
  const field = (label: string, fingerprint: string): string =>
    `<div class="field wide"><div class="field-label">${label}</div>
      <div class="field-value"><span class="mono break">${esc(fingerprint)}</span></div></div>`
  const ranges = fields.signingKeyRanges
  if (ranges.length < 2) {
    return field(
      `Signing key (SHA-256 of ${PACKAGE_ROOT_FILES.signingPublicKey})`,
      fields.signingKeyFingerprint
    )
  }
  return ranges
    .map(({ fromIndex, toIndex, fingerprint, carriedByImportAt }) => {
      const entries =
        fromIndex === toIndex ? `entry #${fromIndex}` : `entries #${fromIndex} to #${toIndex}`
      const key =
        carriedByImportAt === null
          ? PACKAGE_ROOT_FILES.signingPublicKey
          : `the key import entry #${carriedByImportAt} carries`
      return field(`Signing key for ${entries} (SHA-256 of ${key})`, fingerprint)
    })
    .join('\n    ')
}

// The roster and every exclusion, stated where the package is described: the
// certifier signs for one member's installation, and a reader has to know the
// other members' chains are enclosed and verify under their own keys.
function sharedCaseFields(shared: ExportSharedCase): string {
  const lines = (items: string[]): string => items.map(esc).join('<br>')
  const lineage = shared.lineage.map(
    (source) =>
      `<div class="field wide"><div class="field-label">Forked from Case ${esc(
        source.sourceCaseId
      )}</div>
      <div class="field-value">${lines(source.members.map(describeSharedCaseMember))}</div></div>`
  )
  return `<p class="eyebrow spaced">Shared Case</p>
  <div class="field-grid rule-top">
    <div class="field wide"><div class="field-label">Members</div>
      <div class="field-value">${
        shared.members.length > 0
          ? lines(shared.members.map(describeSharedCaseMember))
          : 'One member: the operator below'
      }</div></div>
    ${lineage.join('')}
    <div class="field wide"><div class="field-label">${
      shared.exclusions.every((exclusion) => exclusion.inExport)
        ? 'Exclusions (enclosed, not omitted)'
        : "Exclusions (those in this export's selection enclosed, not omitted)"
    }</div>
      <div class="field-value">${
        shared.exclusions.length > 0
          ? lines(shared.exclusions.map(describeSharedCaseExclusion))
          : 'none recorded'
      }</div></div>
    <div class="field wide"><div class="field-label">Shared Case verification at export</div>
      <div class="field-value">${
        shared.verified ? 'passed' : `failed — ${esc(shared.finding ?? 'no finding recorded')}`
      }</div></div>
  </div>`
}

/**
 * Returns HTML-safe output on both paths, so callers must NOT wrap this in
 * esc(). The call sites pass a token's time or the export's, both ISO text this
 * app wrote. A Capture's time can be any text (see isoUtc in reportHtml.ts), so
 * the escaping stays for a caller that passes one.
 */
function isoUtc(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return esc(iso)
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z')
}

// Keeps text from a Capture from adding a remote reference to the document (ADR-0068).
function esc(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}
