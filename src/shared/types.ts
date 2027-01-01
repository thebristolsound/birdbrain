// Shared domain types. Imported by main, preload and renderer alike, so a
// change here is a change to the contract between all three.

import type { NoteAnchor } from '@shared/noteAnchor'
import type { MentionTargetType } from '@shared/noteDoc'
import type { ClaimCheck } from '@shared/investigation'
import type { RosterHue } from '@shared/memberHues'
import type { AnnotationGroup } from '@shared/annotationGroups'
import type { BoundTls, CaptureInventory, ScrollToLoadRecord } from '@shared/schemas'
import type {
  AdapterDescription,
  ToolReport,
  ToolReportRefusal,
  ToolReportSuccess
} from '../packages/tool-report/index'

export interface Case {
  id: string
  name: string
  description?: string
  type?: 'crypto' | 'malware' | 'fraud' | 'custom'
  /**
   * Operator-assigned case/reference number (#399). Absent when never set —
   * the repo stores NULL, never '', because an empty string would be a claim
   * nobody made. Rendered on the Certification as 'not stated' when absent.
   */
  caseNumber?: string
  /**
   * True only for the seeded demonstration case (#405). Exports of a demo case
   * state it in the export dialog and the Certification so fixture data is
   * never handed over as evidence by accident.
   */
  isDemo: boolean
  // Set when the Case became a Shared Case (#1510); absent for a Case nobody
  // shared. `ownerInstallationId` names whose chain carries the roster.
  sharedAt?: string
  ownerInstallationId?: string
  createdAt: string
  updatedAt: string
  archived: boolean
}

// One row of a Shared Case's roster cache (#1510): the `member-add` entry in
// the Owner's chain as the screens read it. Derived from the chain, never
// authoritative; `revokedAtIndex` is the `member-revoke` entry's index when
// the member was revoked.
export interface CaseMember {
  caseId: string
  installationId: string
  publicKeyPem: string
  memberCode: string
  operatorName: string
  nodeId: string
  role: 'owner' | 'member'
  addedAtIndex: number
  revokedAtIndex: number | null
}

// How a case's own exclusion list relates to the operator's global ignore list
// (#400). 'stack' applies both; 'override' applies only the case's, bypassing
// the global list for this case — the first mechanism in the app that makes one
// case more permissive than the global policy.
export const AUTO_CAPTURE_EXCLUSION_MODES = ['stack', 'override'] as const
export type AutoCaptureExclusionMode = (typeof AUTO_CAPTURE_EXCLUSION_MODES)[number]

export function isAutoCaptureExclusionMode(value: unknown): value is AutoCaptureExclusionMode {
  return AUTO_CAPTURE_EXCLUSION_MODES.includes(value as AutoCaptureExclusionMode)
}

// A case's auto-capture exclusion policy. Kept off `Case` on purpose: the wire
// shape of a Case is read on every dashboard render, and this is read only by
// the capture server and the one screen that edits it.
export interface CaseAutoCapturePolicy {
  exclusions: string[]
  mode: AutoCaptureExclusionMode
}

export type CaptureFormat = 'html' | 'mhtml'

// The Capture Methods of a browser Birdbrain launches (ADR-0034), schema 7
// (docs/specs/2026-10-10-capture-engine-launched-browser-design.md, decisions
// D5 and D12). 'launched' = taken by the Operator's click in that browser;
// 'launched-passive' = taken there without a click, by the Capture Session's
// passive rule (ADR-0037). The verifier learns both before anything writes
// them, and `persona-window` stays withdrawn (ADR-0034).
export const LAUNCHED_CAPTURE_METHODS = ['launched', 'launched-passive'] as const

// How the capture was produced (#recapture). 'extension' = operator-witnessed
// via the Chrome extension; 'background' = silent hidden-window recapture;
// 'duplicate' = a byte copy of another capture in the same case (#827), which
// observed nothing itself and must never be read as a second sighting of the
// page; the launched values above; 'companion' = taken through the Companion
// in the Operator's own browser, schema 8
// (docs/specs/2026-10-17-capture-engine-companion-design.md, D17). The
// verifier learns it before anything writes it.
export const CAPTURE_METHODS = [
  'extension',
  'background',
  'duplicate',
  ...LAUNCHED_CAPTURE_METHODS,
  'companion'
] as const
export type CaptureMethod = (typeof CAPTURE_METHODS)[number]

// The product family the capture engine launched (decision D12), signed beside
// the product and version `Browser.getVersion` reports, because two products
// can send the same user agent (the spec's E7). `chrome-for-testing` is the
// pinned build the known-answer suite launches in CI (decision D23), kept
// apart from branded `chrome`.
export const BROWSER_FAMILIES = [
  'chrome',
  'chrome-for-testing',
  'edge',
  'brave',
  'chromium'
] as const
export type BrowserFamily = (typeof BROWSER_FAMILIES)[number]

// How the engine connected to the browser it launched (ADR-0034, amended 2026-12-01): the
// debugging pipe, or a fixed remote-debugging port in port mode, where Birdbrain is no longer
// the only program that can drive the browser. Signed so a port-mode Capture states it.
export const BROWSER_CONNECTIONS = ['pipe', 'port'] as const
export type BrowserConnection = (typeof BROWSER_CONNECTIONS)[number]

// Why the panel cannot capture a tab (#1832): it is in a private window, a browser context the
// engine never records (spec, "Tabs, windows, and browser contexts"); its address is not `http`
// or `https`; or its renderer crashed and it has not loaded again.
export const LAUNCHED_TAB_REFUSALS = ['private', 'not-http', 'crashed'] as const
export type LaunchedTabRefusal = (typeof LAUNCHED_TAB_REFUSALS)[number]

// A tab in the launched browser, as the browser reports it: a page target and no frame, worker
// or prerendered page. `firstRequest` is whether the engine recorded the tab's committed page
// from its document request, so a Capture of it carries a Transaction Record; absent before the
// engine has a recording for the tab.
export interface LaunchedBrowserTab {
  targetId: string
  title: string
  url: string
  firstRequest?: boolean
  refusal?: LaunchedTabRefusal
  // The Active Case Selectors the tab's page matched when the engine last checked it (#2423);
  // absent until a check of the page has answered. Live only: no Persisted Match stands behind it.
  matchesNow?: LaunchedTabSelector[]
  // The check of the tab's page ended with no answer, whatever the cause (#2433): the page was
  // still loading at the check's limit, its address changed just as the engine read it, the Case
  // excludes it, or the check failed. Absent while a check is still to end, and never beside
  // `matchesNow` or `refusal`.
  notChecked?: boolean
}

// A Selector as a tab row names it: by its label, or by its pattern when it has none.
export interface LaunchedTabSelector {
  id: string
  pattern: string
  label?: string
}

// The last clicked Capture in the launched browser, as the panel shows it (`1l`).
export type LaunchedCaptureProgress =
  | { state: 'capturing'; targetId: string; title: string }
  | { state: 'captured'; targetId: string; captureId: string; citation: string }
  | { state: 'abandoned'; targetId: string }
  // `unshown` marks a refusal whose message no page may read: it quotes the Operator's own rule, or
  // an error's text, which can hold a path on this computer.
  | { state: 'refused' | 'failed'; targetId: string; message: string; unshown?: 'rule' | 'error' }

// The capture shortcut (#1832, P17). Birdbrain cannot tell whether a desktop delivers it, so the
// panel never shows it as working: `unknown` once registered, `failed` when Electron refused it.
export interface LaunchedCaptureShortcut {
  accelerator: string
  state: 'unknown' | 'failed'
}

// The launched browser as the Capture Session panel shows it (#1831). `closed` is a browser that
// exited while its Capture Session runs on.
export interface LaunchedBrowserSummary {
  family: BrowserFamily
  label: string
  // The Active Case the launch pinned.
  caseId: string
  // How Birdbrain drives this browser, which is the Capture Session's connection: the pipe, or
  // port mode (ADR-0034, amended 2026-12-01).
  connection: BrowserConnection
  // The Persona the launch took (#1833), read once at launch; absent on a throwaway profile.
  persona?: Pick<Persona, 'id' | 'label'>
  // The passive rule the launch named (#600); absent when it named none. Passive capture stops
  // when the browser closes, so a closed browser's rule is only the one a joining launch names.
  passive?: PassiveCaptureRule
  // The latest route change passive capture reported as not captured; `LaunchedRouteChange` says
  // since when.
  routeChange?: LaunchedRouteChange
  // The version `Browser.getVersion` reported; null until the browser is open.
  version: string | null
  // Extensions that appeared while the Egress is not Direct (D14), by ID: the engine has no name.
  extensionWarnings: string[]
  // Birdbrain's own extension did not load, or could not be paired (#2951), so right-click, Quote,
  // Tag and highlights are missing in this browser. Captures work without it.
  extensionMissing?: true
  // When the Capture Session the browser runs in started, from main's clock; null until the
  // browser is open.
  sessionStartedAt: number | null
  // The browser's tabs in the order it opened them; empty once it has closed.
  tabs: LaunchedBrowserTab[]
  // Clicked Captures (#1832). `captureUnavailable` says why this platform offers none: macOS waits
  // for its pipe measurement and known-answer validation (maintainer ruling, 2026-11-05).
  capture?: LaunchedCaptureProgress
  captureUnavailable?: string
  shortcut?: LaunchedCaptureShortcut
}

// A same-document navigation passive capture took no Capture of (#600): the address the latest
// one moved its tab to, and how many came before it since the Capture Session started or last
// moved to its current Case, so a move to another Case and back starts the count again.
export interface LaunchedRouteChange {
  url: string
  earlier: number
}

// What the start dialog asks of a launch: the connection, chosen at the Capture Session's first
// launch and held for the session, and the Persona whose browser profile the browser runs on
// (absent for a throwaway one). `passive` is the rule the browser takes passive Captures by
// (#600); absent, passive capture is off.
export interface LaunchedBrowserLaunchOptions {
  connection: BrowserConnection
  personaId?: string
  passive?: PassiveCaptureRule
}

// What the Operator is told about how the last launched browser closed, when Birdbrain ended its
// Capture Session or the browser would not exit.
export interface LaunchedBrowserNotice {
  code: string
  message: string
}

// Where a launch has got to, for the start dialog's checklist: the proxy check (not Direct),
// starting the browser until its first tab is found, and the checks on that tab (not Direct).
export type LaunchedBrowserStep = 'proxy' | 'browser' | 'first-tab'

// `launchUnavailable` says why this platform offers no launch: macOS waits for a run there and
// the known-answer validation (maintainer ruling, 2026-11-05). `sessionConnection` is the running
// Capture Session's connection once a launch in it has opened a browser, which a later launch
// in that session must use. `sessionPassive` is that launch's passive rule, which a later launch
// must name too; absent with a connection, it named none.
export type LaunchedBrowserStatus =
  | {
      state: 'none'
      notice?: LaunchedBrowserNotice
      launchUnavailable?: string
      sessionConnection?: BrowserConnection
      sessionPassive?: PassiveCaptureRule
    }
  | { state: 'starting'; browser: LaunchedBrowserSummary; step: LaunchedBrowserStep }
  | { state: 'open' | 'closing' | 'closed'; browser: LaunchedBrowserSummary }

// A browser a launch can start, as Settings and the start dialog list it: one discovery found,
// or the executable the Operator chose (`chosen`). Discovery starts no browser to ask its
// version, so `lastVersion` is what `Browser.getVersion` reported at its last launch, or null.
export interface LaunchedBrowserOption {
  family: BrowserFamily
  label: string
  executablePath: string
  chosen: boolean
  lastVersion: string | null
}

// The browsers a Persona's cookie import seeds (#1833): one per family, since a family's
// executables share its profile. The Operator's chosen executable stands for its family, and
// otherwise the first one listed: discovery lists Brave before Brave Origin.
export function seedingBrowsers<B extends Pick<LaunchedBrowserOption, 'family' | 'chosen'>>(
  options: readonly B[]
): B[] {
  const byFamily = new Map<BrowserFamily, B>()
  for (const option of options) {
    const held = byFamily.get(option.family)
    if (!held || (option.chosen && !held.chosen)) byFamily.set(option.family, option)
  }
  return [...byFamily.values()]
}

// A launched browser still running from before Birdbrain last quit (state 13), which Birdbrain
// cannot reconnect to. `profile` is the browser profile it holds: a throwaway one, or a Persona's.
// The startup sweep reports `session` alone.
export interface LaunchedBrowserLeftover {
  label: string
  profile: 'session' | 'persona'
}

// Which rule took a `launched-passive` Capture (decision D12, ADR-0037): every
// page that loaded, or a page an Active Case Selector matched. Which Selectors
// matched stays in `selector_matches`, off the signed entry, because a pattern
// can reveal what the investigation is looking for.
export const PASSIVE_CAPTURE_RULES = ['every-page', 'selector-match'] as const
export type PassiveCaptureRule = (typeof PASSIVE_CAPTURE_RULES)[number]

// How consent/cookie-notice overlays were neutralized during a background
// recapture. 'filter-list' = maintained consent filter lists (EasyList Cookie +
// uBO annoyances-cookies) were active in the rendering session. Absent for
// operator-witnessed captures and for recaptures where the filter engine was
// unavailable — the clean session saw the page bare.
export const CONSENT_SUPPRESSIONS = ['filter-list'] as const
export type ConsentSuppression = (typeof CONSENT_SUPPRESSIONS)[number]

// The Egress a render was sent through when it was not Direct (ADR-0032). A
// capture entry names no Egress for Direct, so there is no 'direct' value.
export const EGRESS_KINDS = ['proxy', 'tor'] as const
export type EgressKind = (typeof EGRESS_KINDS)[number]

// Why a capture entry carries no TLS Cert Chain re-fetch. The re-fetch opens a
// raw socket that cannot use a SOCKS proxy without a new dependency, so it does
// not run while the Egress is not Direct (ADR-0032, rule 3).
export const TLS_REFETCH_SKIPS = ['egress-not-direct'] as const
export type TlsRefetchSkip = (typeof TLS_REFETCH_SKIPS)[number]

// The capture engine's closed value lists for the capture entry's schema-6
// fields (docs/plans/2026-10-10-capture-engine-first-slice.md, D4, D5 and D7).
// Each holds only the values the first slice can write. A later value takes a
// schema step, so a released verifier meets it under a newer stamp and reports
// "verifier too old".

// Why the inventory records the Transaction Record or the PDF as absent, at
// schema 6: `not-taken`, this build does not take the file; `failed`, the
// engine tried and failed.
export const INVENTORY_ABSENCE_REASONS = ['not-taken', 'failed'] as const

// The schema-7 reasons, each on the one part a launched browser can write it
// for. The Transaction Record: `page-not-recorded`, the recording did not
// cover the page; `back-forward-cache`, the browser restored the page from its
// back-forward cache, so no request loaded it. The PDF: `not-taken-passive`, a
// passive Capture takes no PDF.
export const TRANSACTION_RECORD_ABSENCE_REASONS = [
  ...INVENTORY_ABSENCE_REASONS,
  'page-not-recorded',
  'back-forward-cache'
] as const
export const PDF_ABSENCE_REASONS = [...INVENTORY_ABSENCE_REASONS, 'not-taken-passive'] as const

// Why the inventory records the screenshot as absent, schema 8 (the Companion
// design, D8 and D17): `failed`, the engine tried and failed; `turned-off`, the
// `captureScreenshots` setting was off. D8 leaves out `not-taken`, which says
// the build does not take the file.
export const SCREENSHOT_ABSENCE_REASONS = ['failed', 'turned-off'] as const
export type InventoryAbsenceReason =
  (typeof TRANSACTION_RECORD_ABSENCE_REASONS)[number] | (typeof PDF_ABSENCE_REASONS)[number]

// Where Scroll-to-load ended. There is no `failed` value; D5 gives the reason.
export const SCROLL_TO_LOAD_OUTCOMES = [
  'nothing-to-scroll',
  'height-cap',
  'stopped-growing',
  'time-budget'
] as const
export type ScrollToLoadOutcome = (typeof SCROLL_TO_LOAD_OUTCOMES)[number]

// Why a capture entry carries no Bound TLS Details.
export const BOUND_TLS_ABSENCES = [
  'not-recorded',
  'not-https',
  'from-cache',
  'not-reported'
] as const
export type BoundTlsAbsence = (typeof BOUND_TLS_ABSENCES)[number]

// CDP's `certificateTransparencyCompliance` values, admitted exactly.
export const CERTIFICATE_TRANSPARENCY_COMPLIANCES = [
  'unknown',
  'not-compliant',
  'compliant'
] as const
export type CertificateTransparencyCompliance =
  (typeof CERTIFICATE_TRANSPARENCY_COMPLIANCES)[number]

// The four credential headers whose values ADR-0036 keeps out of every
// Transaction Record, lower-case and sorted, as the inventory's
// `replacedHeaders` names them.
export const CREDENTIAL_HEADER_NAMES = [
  'authorization',
  'cookie',
  'proxy-authorization',
  'set-cookie'
] as const
export type CredentialHeaderName = (typeof CREDENTIAL_HEADER_NAMES)[number]

// Orthogonal trusted-time axis (#120), independent of integrity status. A
// capture is 'rfc3161' once an RFC 3161 token anchors its content hash,
// 'pending' while an eligible (v2) capture awaits stamping, and 'none' for
// grandfathered legacy captures that were never timestamped.
export type TrustedTime = 'rfc3161' | 'pending' | 'none'

// Corroboration-only TLS cert chain re-fetched from the origin AFTER a capture
// is stored (#123, ADR-0002). NOT bound to the captured transaction — it records
// whatever cert the origin was serving at `refetchedAt` (distinct from the
// capture timestamp). Surfaced as corroboration only.
export interface TlsCertSummary {
  subject: string
  issuer: string
  validFrom: string
  validTo: string
  fingerprint256: string
  serialNumber: string
  subjectAltNames: string[]
}

export interface TlsCertChain {
  url: string
  refetchedAt: string
  chain: TlsCertSummary[]
}

export interface TlsCertChainError {
  url: string
  refetchedAt: string
  error: string
}

export type TlsCertChainResult = TlsCertChain | TlsCertChainError

/**
 * One link in a stored page, as the Links tab lists it (#1708). Derived on demand
 * from the MHTML in the main process: never stored, never part of a Manifest.
 */
export interface CaptureLink {
  /** Resolved against the part's document URL and `<base>`; the raw attribute when that fails. */
  href: string
  /** The attribute exactly as stored. */
  rawHref: string
  /** Trimmed, whitespace-collapsed anchor text; an image's alt when the anchor has none. */
  text: string
  /** Lower-cased `rel` tokens, unioned across collapsed occurrences. */
  rel: string[]
  kind: 'http' | 'same-page' | 'mailto' | 'tel' | 'other'
  frame: 'main' | 'subframe'
  /** The resolved document URL of the part the link came from. */
  documentUrl: string
  /** Identical href, text, frame and documentUrl collapse into one row. */
  occurrences: number
  /** The visible text names a host other than the one the link goes to. */
  textHostMismatch: boolean
}

export interface CaptureLinks {
  links: CaptureLink[]
  /**
   * A ceiling on the rows or their text was reached. Reading stopped at the first link past
   * it, so later links are not listed and `occurrences` counts repeats up to that point only.
   */
  truncated: boolean
  /** Embedded-frame parts not read, by the ceiling that refused each one. */
  skippedParts: {
    /** Larger than one part may be, as stored or once parsed. */
    tooLarge: number
    /** Past the number of parts read. */
    overPartCount: number
    /** Would have taken the parts read past their total size. */
    overTotalSize: number
  }
  /** The main document itself was refused by a ceiling, so its links are absent. */
  mainDocumentSkipped: boolean
}

/** One part of a Capture's stored MHTML, as the MHTML Parts tab lists it (#991). */
export interface MhtmlPartRow {
  /** 1-based, in file order, counting every part. */
  position: number
  /** The index among text/html parts, as the HTML readers number them; null for other parts. */
  htmlPart: number | null
  mainDocument: boolean
  contentType: string | null
  transferEncoding: string | null
  contentLocation: string | null
  contentId: string | null
  /** The byte offset in the file where the hashed span starts. */
  offset: number
  /** The span's length in bytes as stored, before transfer decoding. */
  size: number
  /** SHA-256 over the span, computed when the file was read. Not anchored in the manifest. */
  sha256: string
  /** False when no blank line ends the part's headers; its header fields are then null. */
  headersTerminated: boolean
  /** No delimiter follows the part, so it runs to the end of the file. */
  endsAtEndOfFile: boolean
  /** A header value in this row was cut at the field cap. */
  fieldsTruncated: boolean
}

export type MhtmlPartsRefusal =
  | { reason: 'file-missing'; path: string }
  | { reason: 'too-large'; size: number; limit: number }
  | { reason: 'no-mime-header' }
  | { reason: 'no-boundary'; contentType: string | null; fieldsTruncated: boolean }
  | { reason: 'no-parts'; boundary: string; fieldsTruncated: boolean }

export type MhtmlPartsListing =
  | { status: 'refused'; refusal: MhtmlPartsRefusal; readAt: string }
  | {
      status: 'listed'
      readAt: string
      /** Bytes in the file as read, not as recorded at capture. */
      fileSize: number
      topContentType: string | null
      boundary: string
      snapshotLocation: string | null
      /** An archive header value above was cut at the field cap. */
      fieldsTruncated: boolean
      /** The walk ended at a closing delimiter rather than at the end of the file. */
      closed: boolean
      /**
       * Every part up to the first closing delimiter, or to the end of the file when there is
       * none, including those past the row ceiling. Parts after a closing delimiter are not
       * walked, so they are not counted here or flagged anywhere.
       */
      totalParts: number
      /** Parts, among all of them, whose headers have no terminating blank line. */
      unterminatedParts: number
      /** More parts than the row ceiling: those past it are counted but not listed or hashed. */
      truncated: boolean
      parts: MhtmlPartRow[]
    }

// A Case search field hit (docs/plans/2026-10-09-case-retrieval-first-slice.md, D6): one
// record for each field and value in an Exhibit, the first in the stored file, with the
// span it came from.
export interface FieldHit {
  /** The field record, which the exact check reads. */
  fieldId: number
  caseId: string
  exhibitId: string
  exhibitNumber: number
  exhibitCitation: string
  contentHash: string
  /** The Capture's title. */
  title: string
  /** A field name `fieldLabel()` in `@shared/searchFields` labels, such as `link.href`. */
  field: string
  /** The span as stored, cut to its first 200 characters. */
  preview: string
  /** The search form the query matched. */
  norm: string
  /** How many records in this Exhibit have the same field and search form. */
  occurrences: number
  locator: {
    /** `html-part`: a text/html part of the stored page; `text`: the Extracted Text file. */
    source: 'html-part' | 'text'
    /** The part in file order, 0 for a legacy `.html` Capture's file; null for text. */
    part: number | null
    /** UTF-16 code units into the decoded part, or into the `.txt` file read as UTF-8. */
    startOffset: number
    endOffset: number
    /** The extractor version that recorded the span. */
    extractor: string
  }
}

export interface FieldSearchResult {
  hits: FieldHit[]
  /**
   * Exhibits whose matching records are not returned as hits because their build row
   * records another Content Hash. `searchCaseFields` states the rule and what it leaves
   * unchecked.
   */
  unavailable: Array<{ exhibitId: string; exhibitCitation: string }>
  /** More hits matched than the result holds. */
  truncated: boolean
}

/**
 * The exact check of a field hit against the stored files (retrieval plan D7), with the
 * record it read. Search records are replaced in place, so a record id can name another
 * record by the time it is checked; the view compares `record` with the hit it shows.
 */
export interface FieldHitCheck {
  check: ClaimCheck
  /** Null when no record has the id. `value` is the record's whole value, as stored. */
  record: (Pick<FieldHit, 'exhibitId' | 'field' | 'locator'> & { value: string }) | null
}

// The unreviewed view (docs/plans/2026-10-09-case-retrieval-first-slice.md, D8): the
// committed Captures of a Case that no live Note names and no Persisted Match covers,
// grouped four ways. `listUnreviewedCaptures` states the rules.
export const UNREVIEWED_GROUPS = ['from', 'reply-to', 'link-host', 'rare'] as const
export type UnreviewedGroup = (typeof UNREVIEWED_GROUPS)[number]

export interface UnreviewedCapture {
  exhibitId: string
  exhibitCitation: string
  title: string
  /** The record the Capture opens at; null under a rare identifier, which has no locator. */
  hit: FieldHit | null
}

export interface UnreviewedRow {
  /** The address, the host, or the identifier's value. */
  key: string
  /** A rare identifier's `extracted_data` category and subcategory; null in the other groups. */
  identifier: { category: string; subcategory: string } | null
  /** How many Captures of the Case hold a rare identifier, reviewed or not; null elsewhere. */
  caseCaptures: number | null
  captures: UnreviewedCapture[]
}

export interface UnreviewedCaptures {
  /** Committed Captures in the Case. */
  captures: number
  /** The unreviewed ones among them. */
  total: number
  /** Unreviewed Captures listed under no row. */
  ungrouped: number
  /** Unreviewed Captures with no current link and header records, so in no such row. */
  notCurrent: number
  /** Unreviewed Captures whose records a size limit cut short. */
  partial: number
  rareLimit: number
  groups: Record<UnreviewedGroup, UnreviewedRow[]>
}

export interface Capture {
  id: string
  caseId: string
  url: string
  title: string
  htmlPath?: string
  screenshotPath?: string
  hash: string
  timestamp: string
  headers?: string
  createdAt: string
  // Forensic MHTML fields (populated for format='mhtml', undefined for legacy 'html')
  format: CaptureFormat
  method: CaptureMethod
  // The Capture's Exhibit Number and its citation as the app writes it
  // (`NK-12` in a Shared Case with more than one member, `12` otherwise).
  // Joined from `exhibits` by the list and single reads; absent from batch
  // reads that never show one.
  exhibitNumber?: number
  exhibitCitation?: string
  // Set when this capture was created by "Recapture" of an existing capture.
  // The original is never touched — linked sibling, both fully visible.
  supersedesCaptureId?: string
  // Set when this capture was created by duplicating an existing capture
  // (#827). Mirrors `duplicateOfCaptureId` on the manifest entry, but unlike
  // the entry — which records the source id as it stood in the installation
  // that wrote it — this column is remapped on archive import, so it is the
  // link that survives a case moving between installations.
  duplicateOfCaptureId?: string
  // Set on a Capture made with Capture link (ADR-0040, migration v44), all three or none.
  // On a Capture this installation wrote, `linkedFromCaptureId` is the source's row id,
  // remapped on archive import as `duplicateOfCaptureId` is; the signed entry names the source
  // by its entry's id instead (LinkSource in captureLifecycle.ts), and a received row copies
  // that entry id (receivedEvidence.ts).
  linkedFromCaptureId?: string
  linkedFromContentHash?: string
  linkHref?: string
  // The Persona an ingest signed (migration v45), with the label as passed at acquisition. A
  // Capture received into a Shared Case does not mirror it (receivedEvidence.ts).
  personaId?: string
  personaLabel?: string
  // Consent-overlay suppression active while the page rendered; mirrors the
  // value anchored in the manifest capture entry. undefined = none.
  consentSuppression?: ConsentSuppression
  mhtmlPath?: string
  // Content-addressed integrity of the screenshot / extracted-text sidecars (#118).
  // Mirrors the hash recorded in the v2+ manifest capture entry; undefined for
  // legacy/no-artifact captures (not sidecar-checked at verify time).
  screenshotHash?: string
  textHash?: string
  // Whether the page had text to read (migration v52, #2164): true for text that was read, empty
  // or not, false for a page with none. undefined is unknown: a row from before the column, or
  // another member's Capture whose entry has no `textHash`. No Manifest Entry states it.
  textRead?: boolean
  // Mirror of the corroboration-only TLS cert chain anchored in the v2+ manifest
  // capture entry (#123). undefined for legacy / cert-less captures.
  tlsCertChain?: TlsCertChainResult
  // Mirrors of the capture engine's schema-6 capture entry fields (migration v43).
  transactionRecordHash?: string
  pdfHash?: string
  inventory?: CaptureInventory
  scrollToLoad?: ScrollToLoadRecord
  boundTls?: BoundTls
  boundTlsAbsent?: BoundTlsAbsence
  sizeBytes?: number
  manifestIndex?: number
  prevHash?: string
  entryHash?: string
  toolVersion?: string
  extensionVersion?: string
  browserVersion?: string
  userAgent?: string
  httpStatus?: number
  operatorId?: string
  operatorName?: string
  // Persisted verification state — populated after a manual or export-time verify runs
  lastVerifiedAt?: string
  lastVerifiedHash?: string
  lastVerifiedStatus?: HashVerification['status']
  // Mirror of the manifest-authoritative trusted-time axis; rebuildable from the
  // manifest and used as the retry-worker queue (#120).
  trustedTimeStatus?: TrustedTime
}

// What a Capture's signed entry records about how the Capture was taken (#1816): the capture
// engine's facts and the Egress. Each member is present only when the entry carries it.
export interface CaptureMethodFacts {
  inventory?: CaptureInventory
  scrollToLoad?: ScrollToLoadRecord
  boundTls?: BoundTls
  boundTlsAbsent?: BoundTlsAbsence
  egressKind?: EgressKind
  egressLabel?: string
  userAgent?: string
  tlsSkipped?: TlsRefetchSkip
}

// The facts as main read them from the chain that answers for the Capture. `withheld`: that
// chain did not verify, or does not anchor the Capture's bytes at its index, so no value is
// given. `no-entry`: the Capture has no entry to read, as a legacy Capture has none.
export type CaptureMethodRead =
  | { status: 'recorded'; facts: CaptureMethodFacts }
  | { status: 'withheld' }
  | { status: 'no-entry' }

// The three link provenance fields as a link Capture's entry and row carry them.
export type LinkProvenance = Required<
  Pick<Capture, 'linkedFromCaptureId' | 'linkedFromContentHash' | 'linkHref'>
>

// --- Wayback Machine corroboration (#wayback) ---
// Post-capture, corroboration-only lookup of archive.org's independent record
// of a captured URL. NOT bound to the captured transaction (cf. TLS cert chain,
// #123). A WaybackSnapshot is one archive.org capture of the URL.
export interface WaybackSnapshot {
  timestamp: string // ISO 8601, UTC — derived from the CDX 14-digit timestamp
  snapshotUrl: string // https://web.archive.org/web/<cdxTimestamp>/<originalUrl>
  originalUrl: string
  statusCode?: number
  mimeType?: string
  digest?: string
}

export interface WaybackLookupResult {
  snapshots: WaybackSnapshot[]
  closestIndex: number | null // index into snapshots nearest the capture time; null when empty
  checkedAt: string // ISO 8601 — when the lookup ran
}

// A WaybackSnapshot the user has pinned to a capture (persisted corroboration
// reference). Columns reserved for the future download-later phase
// (contentPath/contentHash/manifestIndex) are intentionally omitted here.
export interface WaybackRef {
  id: string
  captureId: string
  snapshotTimestamp: string // ISO 8601
  snapshotUrl: string
  originalUrl: string
  digest?: string
  statusCode?: number
  mimeType?: string
  checkedAt: string // when the lookup that produced this ran
  pinnedAt: string // when the user pinned it
}

// A pinned reference read across a whole case, carrying the capture time it
// corroborates so a caller can state the interval without loading the captures
// (the export dialog's pinned-snapshots block, #401).
export interface CaseWaybackRef extends WaybackRef {
  captureTimestamp: string
}

export interface Tag {
  id: string
  name: string
  color?: string
}

// A Persona is a signed-in browser identity, yours or a pseudonym (ADR-0030):
// installation-wide like a Tag, stamped on Captures from phase 2 on. The
// import fields say when its browser session was last seeded and with how
// many cookies; the cookie values live only in Chromium's store for the
// partition, never in a row.
export interface Persona {
  id: string
  label: string
  notes: string
  createdAt: string
  lastImportAt: string | null
  lastImportCount: number | null
}

// Why a cookie-file row was not loaded (#1497). Counted and reported, never
// silently dropped: an operator who imported 40 of 42 has to know which two.
export type CookieRejectionReason =
  'malformed' | 'expired' | 'unknown-same-site' | 'rejected-by-session'

export interface CookieRejection {
  // 1-based line in the file (Netscape) or index in the array (JSON).
  line: number
  reason: CookieRejectionReason
}

// `accepted` and `rejected` are the partition's: every row it did not load, the file's own
// rejections included. `profiles` is what the import did to the launched browser's profiles
// (#1833), and the `personas` row keeps none of it.
export interface PersonaImportResult {
  accepted: number
  rejected: CookieRejection[]
  importedAt: string
  profiles: PersonaProfilesResult
}

// An installed browser a Persona's cookies can come from (#541, ADR-0052).
export type ImportBrowser = 'firefox' | 'chrome' | 'chromium' | 'brave' | 'edge'

// One profile of such a browser. `id` names it to main and holds no path.
export interface BrowserImportProfile {
  id: string
  browser: ImportBrowser
  // The browser's own name.
  label: string
  // What the browser calls the profile.
  name: string
}

// A site the profile has cookies for, as a registrable domain, with how many, expired ones
// included and isolated ones not. Nothing else about the cookies reaches the renderer.
export interface BrowserImportSite {
  site: string
  cookies: number
}

// `isolated` counts the picked sites' cookies that were left out because the browser keeps them
// apart, by container or by the site they were set under. A `line` in `rejected` is a place among
// the rows that were read. `undecryptable` counts those that no key on this computer opens.
export interface PersonaBrowserImportResult extends PersonaImportResult {
  isolated: number
  undecryptable: number
}

// One browser family's Persona profile in an import (#1833), named by the browser the seeding
// launch started. `rejected` holds only the lines that browser refused (`rejected-by-session`).
export type PersonaProfileStore =
  | {
      family: BrowserFamily
      label: string
      state: 'seeded'
      accepted: number
      rejected: CookieRejection[]
    }
  | { family: BrowserFamily; label: string; state: 'failed'; message: string }

// No seeding launch started because no supported browser was found, because a launched browser
// held the one-browser slot, because the in-app session accepted no cookie, or for the reason
// `message` gives: the platform offers no launched browser, another Persona's import held the
// slot, or the Egress checks refused.
export type PersonaProfilesResult =
  | { state: 'seeded'; stores: PersonaProfileStore[] }
  | { state: 'not-seeded'; reason: 'no-browser' | 'browser-running' }
  | { state: 'not-seeded'; reason: 'no-cookies' }
  | { state: 'not-seeded'; reason: 'not-started'; message: string }

// A sign-in left on this computer by a Persona that has no row in the open database, live or
// deleted (#1628). Its label was on the row, and no cookie's name or value is here.
export interface KeptSignIn {
  personaId: string
  // Null when a cookie store of it could not be read, so its last use is not known.
  lastUsedAt: string | null
}

// Whether `safeStorage` encrypts with a key of the operating system (#414,
// osKeyStore.ts). That key does not protect the partition's cookie store, which
// the build writes unencrypted either way (ADR-0030). False means the import UI
// requires acknowledgement before loading anything.
export interface PersonaStorageState {
  encryptionAvailable: boolean
}

export interface CaptureTag {
  captureId: string
  tagId: string
}

// Release track the app follows for update delivery. 'stable' sees only tagged
// (non-prerelease) GitHub releases; 'beta' additionally sees alpha/beta
// prereleases. Maps to electron-updater's `allowPrerelease` in the updater
// service — see docs/specs/2026-07-07-update-delivery-release-channels-design.md.
export type ReleaseChannel = 'stable' | 'beta'

// UI density step (#385). Selects the root density custom properties defined in
// src/renderer/styles/globals.css: 'default' is the :root step, the other two
// are selected by `data-density` on <html>. Padding, row heights and gaps only —
// radius does not scale with density.
export const UI_DENSITIES = ['compact', 'default', 'comfortable'] as const
export type UiDensity = (typeof UI_DENSITIES)[number]

// First-run density. Compact is the design default and the pixel-match
// reference for the 2026-08 design handoff, so a fresh install starts there
// rather than on the ':root' step. Keep in sync with the fallback in
// src/renderer/public/theme-init.js, which cannot import from here (classic
// script, no bundler).
export const DEFAULT_UI_DENSITY: UiDensity = 'compact'

export interface BirdbrainSettings {
  captureScreenshots: boolean
  dedupeWindowSeconds: number
  ignoredUrlPatterns: string[]
  storagePath: string
  // The storage folder the next start opens, once it has checked it again, or '' for no change
  // (#2338). Only the main process writes it: a folder gets here by passing the check.
  pendingStoragePath: string
  theme: 'dark' | 'light'
  reduceMotion: boolean
  density: UiDensity
  operatorName: string
  operatorRole: string
  operatorOrganization: string
  // RFC 3161 trusted-timestamp authority endpoint (#120). Defaults to DigiCert.
  tsaUrl: string
  // Whether this installation asks a TSA to timestamp anything at all (#1169).
  // Defaults to true, which is the pre-#1169 behaviour. Off is an operator
  // privacy decision, not a degraded mode: every TSA request discloses the
  // capture's content hash, the operator's IP address and the capture timing to
  // a third party, and for some operators that disclosure is itself the risk.
  // Global rather than per-case, so one place answers "does this installation
  // talk to a timestamp authority".
  tsaEnabled: boolean
  autoCaptureMode: AutoCaptureMode
  lastActiveCaseId: string | null
  // 'selectors' and 'tags' are retired routes (#400/#700) kept in the union
  // because older settings files still hold them; both resolve to 'signals'
  // on restore. Dropping them would fail the settings parse on upgrade.
  lastActiveSection:
    'overview' | 'captures' | 'selectors' | 'notes' | 'tags' | 'signals' | 'data' | 'settings'
  hasCompletedOnboarding: boolean
  detailsPanelCollapsed: boolean
  // Whether the Chain of custody section of the Capture details panel is open. A display
  // preference: it changes nothing a Capture, a hash or an export holds.
  custodySectionOpen: boolean
  tooltipsSeen: Record<string, boolean>
  // Coach-mark tour state (#404). Chapter keys are 'intro' | 'ext' | 'case'.
  onboardingChapters: Record<string, boolean>
  // Latched once, at the first launch that finds no settings.json. Only a
  // fresh install auto-fires a tour chapter; upgrades never do.
  isFreshInstall: boolean
  // Latched once the bundled demonstration Case Archive has been offered to
  // this install (#405). Not a guarantee on its own: the settings write can
  // fail, and what holds then are the two database probes in
  // `seedDemoCaseIfNeeded` (#1301, #1333), which read the current state and
  // are not a second latch. What they leave open is stated there, once.
  demoCaseSeeded: boolean
  // The launched browser (#1831). The executable the Operator chose, '' for none, and the
  // version `Browser.getVersion` reported at each executable's last launch, since discovery
  // starts no browser to ask. Only the main process writes either: it spawns the executable.
  launchedBrowserExecutable: string
  launchedBrowserVersions: Record<string, string>
  // Update delivery. `releaseChannel` selects the GitHub release track;
  // `autoCheckForUpdates` gates the background check schedule (manual checks are
  // always available). First-run `releaseChannel` is derived from the installed
  // version's prerelease suffix in initSettings().
  releaseChannel: ReleaseChannel
  autoCheckForUpdates: boolean
  // Where Birdbrain's own traffic leaves from (ADR-0032). One setting for the
  // installation.
  egress: EgressSetting
  // The relay Shared Case sync uses (#1809): a self-hosted relay's URL, or ''
  // for the default public relays. Set through `sharing:setRelayUrl`.
  sharingRelayUrl: string
  // The networks the Operator stopped the VPN warning on (ADR-0032), each a SHA-256
  // of the network name and the router's hardware address, so the file names no
  // network. See `networkHash` in vpnWarning.ts.
  vpnWarningMutedNetworks: string[]
}

// The Egress setting. A Proxy or Tor names a SOCKS5 or HTTP proxy that needs no
// login, as a normalised `scheme://host:port`; `label` is the Operator's own name
// for it ('' for none), which a Capture rendered through it records.
export type EgressSetting =
  | { kind: 'direct' }
  | { kind: EgressKind; proxyUrl: string; label: string }
  // The saved Egress could not be read. An unknown privacy preference takes the
  // restrictive reading (#1169), and the Egress fails closed (ADR-0032 rule 2):
  // nothing goes out on the routes it governs until the Operator chooses one.
  | { kind: 'unavailable' }

// An Egress Birdbrain can route by.
export type KnownEgress = Exclude<EgressSetting, { kind: 'unavailable' }>

// Update-delivery state machine surfaced to the renderer. Phase 1 (notify) only
// ever reaches idle → checking → up-to-date | available | error; the
// downloading/downloaded states are reserved for the Phase 2 auto-install path.
export type UpdateState =
  'idle' | 'checking' | 'up-to-date' | 'available' | 'downloading' | 'downloaded' | 'error'

export interface UpdateStatus {
  state: UpdateState
  currentVersion: string
  // Present when state is 'available'/'downloading'/'downloaded'.
  availableVersion?: string
  // GitHub release page for `availableVersion`, for the notify "View release" link.
  releaseNotesUrl?: string
  // Download progress percent (0–100); present only while 'downloading'.
  percent?: number
  // Human-readable error message; present only when state is 'error'.
  error?: string
  // False on platforms/builds where the app can only notify (unsigned mac,
  // archive installs, dev). The UI degrades to a "View release" link instead
  // of download/install.
  supportsAutoInstall: boolean
  // Whether a downloaded update installs itself on next quit. False for deb,
  // where installing needs a system password prompt and therefore only runs
  // via the explicit "Restart to update" action.
  installOnQuit: boolean
}

// Runtime diagnostics (Settings → Diagnostics). Snapshot of app environment,
// main-process responsiveness, storage, and the slow-operation log.
export interface DiagnosticsProcessInfo {
  type: string
  pid: number
  cpuPercent: number
  memoryMB: number
}

// A span where the main-process event loop was blocked (the macOS "pinwheel").
export interface DiagnosticsStall {
  at: string
  ms: number
}

// A recorded expensive operation (e.g. per-capture data extraction).
export interface DiagnosticsSlowOp {
  at: string
  kind: string
  detail: string
  ms: number
}

// Key-protection state for a secret wrapped by Electron's safeStorage (the OS
// credential store — Keychain / DPAPI / a Linux Secret Service such as
// gnome-keyring). The signing key always exists once the app has finished
// starting, so there is no unset state. See #414.
export type KeyProtectionState = 'protected' | 'plaintext'

// A launch that found Birdbrain already running, handed over to it and quit (#654). It holds no
// arguments, links or paths: the snapshot goes into bug reports.
export interface RefusedLaunch {
  at: string
  version: string
  platform: string
  installFormat: string
}

export interface DiagnosticsSnapshot {
  generatedAt: string
  app: {
    version: string
    electron: string
    chrome: string
    node: string
    platform: string
    arch: string
    packaged: boolean
    // 'nsis' | 'appimage' | 'deb' | 'mac' | 'archive' | 'dev'
    installFormat: string
  }
  uptimeSeconds: number
  processes: DiagnosticsProcessInfo[]
  eventLoop: {
    currentLagMs: number
    maxLagLastMinuteMs: number
    stalls: DiagnosticsStall[]
  }
  storage: {
    storageRoot: string
    dbPath: string
    dbSizeBytes: number
    walSizeBytes: number
  }
  data: {
    schemaVersion: number
    latestSchemaVersion: number
    cases: number
    captures: number
    notes: number
    selectors: number
    extractedData: number
  }
  slowOps: DiagnosticsSlowOp[]
  // At-rest protection state of this installation's secrets — see #414.
  keyProtection: {
    signingKey: KeyProtectionState
  }
  // Whether this installation contacts a timestamp authority at all (#1169).
  // Diagnostics is where an operator checks what the app does on their behalf,
  // and a capture path with a mandatory outbound request has to be visible
  // there rather than only in the setting that governs it.
  trustedTimestamping: {
    enabled: boolean
  }
  // The newest 20 launches the single-instance lock refused, newest first.
  refusedLaunches: RefusedLaunch[]
}

// Whether the storage folder takes a write (#1184). Kept out of DiagnosticsSnapshot:
// the error message can hold the absolute storage path, and the snapshot is what the
// Copy report text and the bug-report bundle carry.
export interface StorageProbeError {
  name: string
  message: string
}

// `writable: true` means a few bytes were written, fsynced, read back and removed.
// It says nothing about how much space is left.
export type StorageProbeResult = { writable: true } | { writable: false; error: StorageProbeError }

export type StorageProbeReport = StorageProbeResult & {
  // The folder that was tested, which is the one in use. Empty when storage is not initialized.
  storageRoot: string
  // The folder chosen in Settings, when it is set and is not the one in use.
  unusedConfiguredRoot: string | null
}

// Manifest/database reconciliation (#622). A capture delete appends its signed
// `deletion` entry BEFORE unlinking files and removing the row. If the process
// dies in that window the chain is left valid and complete while the database
// still holds the capture — a disagreement no chain check can see, because
// nothing about the chain is wrong.
export interface UnreconciledDeletionFinding {
  caseId: string
  caseName: string
  captureId: string
  // Position of the deletion entry in the case's manifest chain.
  manifestIndex: number
  // The deletion entry's own timestamp — when the delete was recorded, which is
  // not when the finding was observed.
  entryTimestamp: string
  operatorName: string
  // #580's optional reason field: distinguishes a self-test cleanup from an
  // operator deletion. Absent on entries that carried none.
  reason?: string
  // The scan covers archived cases (#670). The recovery runs from the case, and
  // the case list leaves archived cases out, so the panel says so.
  caseArchived: boolean
}

// A case the scan could not make the "chain valid" claim over, so it reports
// nothing about that case's deletions rather than implying it found none.
export interface UnscannedCase {
  caseId: string
  caseName: string
  reason: string
}

export interface UnreconciledDeletionReport {
  generatedAt: string
  // False when the database, storage root or signing key was not available, so
  // no scan ran at all. The panel must not render "none found" over that.
  available: boolean
  casesScanned: number
  findings: UnreconciledDeletionFinding[]
  unscanned: UnscannedCase[]
}

// Diagnostic logging. Entries are structural only — see logSafe.ts for the
// boundary that keeps investigation data (URLs, case names, paths) out of
// them. No `message` field: free-form prose (e.g. a case name typed into an
// error string) has no path/URL shape a regex could catch, so the field that
// would carry it is simply not part of the type. `name` and `code` are
// allowlisted (see ERROR_NAMES below); `stack` is capped and relativized to
// the app root.
//
// The four vocabularies live here rather than in logSafe.ts because all three
// processes need them: the renderer types its own payloads against LogCode,
// and `src/shared/**` may not import from `@main/*`. Only the vocabulary is
// shared — the branding, validators and per-key formats stay in logSafe.ts,
// which is main-only by design.
export type LogLevel = 'error' | 'warn' | 'info'

// Pinned set of main-process log sources, plus a plain 'renderer' member —
// not a `renderer:*` prefix convention — so the forwarding bridge can filter
// on a single equality check (`entry.source === 'renderer'`); the renderer's
// own codes ('query.failed' etc.) already carry whatever differentiation is
// needed for that side.
export const LOG_SOURCES = [
  'app',
  'ipc',
  'captureServer',
  'captureLifecycle',
  'backgroundRenderer',
  'serverToken',
  'companionPairing',
  'companionRelay',
  'settings',
  'thumbnails',
  'selectorLifecycle',
  'consentBlocker',
  'timestampWorker',
  'trustedTime',
  'db',
  'signingKey',
  'demoCase',
  'exhibits',
  'staging',
  'persona',
  'searchFields',
  'sharing',
  'launchedBrowser',
  'renderer'
] as const
export type LogSource = (typeof LOG_SOURCES)[number]

// Pinned code vocabulary, then codes appended for real console.* call sites in
// src/main (12 files, audited) that don't map onto any pinned code without
// forcing a poor fit. Extending this union is the review gate for a new call
// site.
export const LOG_CODES = [
  // --- pinned ---
  'app.session_start',
  'app.uncaught_exception',
  'app.unhandled_rejection',
  'app.render_process_gone',
  'app.child_process_gone',
  'app.storage_init_failed',
  'app.storage_change_refused',
  'capture.failed',
  'capture.screenshot_dropped',
  'capture.server_started',
  'capture.extraction_failed',
  'ipc.handler_threw',
  'query.failed',
  'mutation.failed',
  'react.render_error',
  // --- appended: real call sites with no pinned-code fit ---
  // Every failed request through handle() (ipcWrap.ts): refused is an
  // { ok: false } answer, threw is a defect that rejects in the renderer.
  'ipc.request_refused',
  'ipc.request_threw',
  'captureServer.selector_create_failed',
  'captureServer.tag_apply_failed',
  'captureServer.note_create_failed',
  // The capture-pipeline self-test failed to tear its sandbox down (#614), or
  // the startup sweep failed to remove a temp root (#1183). The route reports
  // its own result, and this is the record that residue exists.
  'captureServer.self_test_cleanup_failed',
  // Teardown kept the sandbox because something other than the self-test wrote
  // to it (#1196); deleting the case would have cascaded over that write.
  'captureServer.self_test_sandbox_kept',
  // Teardown kept the sandbox because the storage root could not be listed, so
  // whether it holds a folder for the case is not known.
  'captureServer.self_test_storage_unavailable',
  // The startup sweep removed a temp root an earlier self-test left (#1183).
  // It removes no case.
  'captureServer.self_test_temp_root_removed',
  // The capture server's listener failed (#513) — at boot usually EADDRINUSE
  // on 19845, held by another program or by a Birdbrain running against its
  // own data directory, since the single-instance lock stops a plain second
  // copy ever getting this far. The boot failure also reaches the operator as
  // a dialog; this is the record of the errno.
  'captureServer.listen_failed',
  'captureLifecycle.tls_refetch_failed',
  'captureLifecycle.selector_match_failed',
  'captureLifecycle.reprocess_failed',
  // A duplicate's post-commit trusted-time mirror write failed (#827). The
  // duplicate itself succeeded — the mirror self-heals on the next read — so
  // the log line is the only trace the reconcile was skipped.
  'captureLifecycle.duplicate_reconcile_failed',
  // Removing a failed duplicate's copied artifacts threw (#827). The duplicate
  // failed either way; this records that its copies may still be on disk,
  // unreferenced by any row.
  'captureLifecycle.duplicate_cleanup_failed',
  // A committed capture delete could not remove its staged files (#1786). The
  // delete succeeded; the files sit in the Case's pending-delete directory
  // until the next recovery pass purges them.
  'captureLifecycle.delete_purge_failed',
  // Recovery could not put back or purge a staged capture delete (#1786). It
  // retries on the next delete in that Case and at the next launch.
  'captureLifecycle.delete_recovery_failed',
  'backgroundRenderer.trim_failed',
  // The reset after Scroll-to-load failed. With a lifted scroll lock the render
  // fails too; without one the capture goes on.
  'backgroundRenderer.scroll_reset_failed',
  // The Transaction Record of a background render failed or ran out of time
  // (open question E of docs/plans/2026-10-10-capture-engine-first-slice.md).
  // Logged by the Recapture queue once the Capture is stored; its inventory
  // records the record absent as `failed`. It names the job's capture id and,
  // when the end phases ran, the time they had left (#2121).
  'backgroundRenderer.transaction_record_failed',
  // The PDF of a background render failed, ran out of time, was over a size
  // bound, or was refused because the page navigated after the save, which its
  // error names (step 10 of the same plan). Logged once the Capture is stored;
  // its inventory records the PDF absent as `failed`.
  'backgroundRenderer.pdf_failed',
  'backgroundRenderer.cleanup_failed',
  'backgroundRenderer.consent_blocker_disable_failed',
  'backgroundRenderer.consent_blocker_enable_failed',
  // How long each step of a background render took, one line per render that
  // returned a page, and the step a render that threw or timed out had reached
  // (#2127). Both carry the job's capture id, which the job lines below share.
  'backgroundRenderer.render_completed',
  'backgroundRenderer.render_failed',
  // How each Background Job ended (#2127): stored, with its ingest time unless
  // the row was settled after the job had gone, skipped by a rule, failed with
  // the step it reached, or as `interrupted` when the app closed or the queue
  // stopped during it, or a restore removed its Capture, or cancelled by the
  // Operator. The app window hears of each as an event; these lines and the
  // job's `background_jobs` row outlast the session.
  'backgroundRenderer.job_stored',
  'backgroundRenderer.job_skipped',
  'backgroundRenderer.job_failed',
  'backgroundRenderer.job_cancelled',
  // A running job's phase could not be written to its row, as while a restore has the database
  // closed. The render goes on; logged once per job.
  'backgroundRenderer.job_phase_failed',
  // A worker slot of the background job queue stopped on a throw, between a job's claim and the
  // write of its end or while it settled and reported rows before looking for work: a row it
  // could not read or write, as while a restore has the database closed, or an event or log call
  // that threw. The next enqueue, resume or retry, or another job's end, starts it again, as the
  // restore handlers do after a failed restore.
  'backgroundRenderer.job_queue_failed',
  // A queued job waits to start beside a running one because free memory is under the floor
  // (`bytes` free, `count` running). Logged once each time the floor begins to hold one.
  'backgroundRenderer.job_memory_held',
  // A job's view, or the `queued` event of a job just stored, could not be sent to the window, or
  // the stored rows could not be read back to send their views. The job goes on, and its row keeps
  // its state.
  'backgroundRenderer.job_view_failed',
  'consentBlocker.filter_engine_failed',
  'selectorLifecycle.retroactive_match_failed',
  'serverToken.token_persist_failed',
  'companionPairing.read_failed',
  'companionPairing.file_invalid',
  'companionPairing.last_used_write_failed',
  'companionPairing.request_failed',
  // How each relay session with the Companion ended (#2379). `errorCode` is the reason the
  // Companion gave, or the code of what failed in the app. No line holds an address.
  'companionRelay.finished',
  'companionRelay.failed',
  'companionRelay.closed_by_companion',
  'companionRelay.timed_out',
  'settings.schema_invalid',
  'thumbnails.generate_failed',
  'timestampWorker.stamp_failed',
  // The retry of every pending stamp that a first operator name starts stopped as a whole
  // (#2610), before or after it stamped some. The retry loop runs the queue again on its
  // next tick.
  'timestampWorker.queue_failed',
  // A Capture's stamp is in the chain, but refreshing its `trusted_time_status` threw
  // (#2610). The Capture stays pending, and the next retry repairs the status from the
  // chain with no second TSA request.
  'timestampWorker.status_refresh_failed',
  // A receipt stamp over a `merge` entry could not be written (#1515): the
  // TSA was unreachable or returned a token over another digest. The retry
  // loop tries the newest unstamped `merge` again on its next tick.
  'timestampWorker.receipt_stamp_failed',
  // Reading or walking a Shared Case's other member or lineage chains threw
  // (#1713 review). That Case's trusted time then resolves from the local
  // chain alone, and the launch's mirror rebuild carries on over the other
  // Cases. Logged once per Case until a walk of it succeeds again.
  'trustedTime.shared_case_walk_failed',
  // A Case's own `manifest.jsonl` exists but could not be read. The status rebuild at start and
  // the retry loop's lists of uploaded Exhibits and sync receipts pass over that Case, whose
  // stored trusted-time status stays as it was. Logged once per Case until it reads again.
  'trustedTime.local_chain_unreadable',
  // A <webview> was refused at attach because its partition or its src fell
  // outside the policy (#401). Both guests the app mounts are inside it, so this
  // entry means a bug or an attempt, and either is worth having in the log.
  'app.webview_attach_refused',
  // How many requests a <webview> partition's allow-list refused since the partition's last
  // such line (#898): the partition and the count, at most once a minute per partition.
  'app.webview_requests_blocked',
  // Birdbrain went on without a note change it could not save (#650), to quit, to close its window
  // or to install an update: the Operator chose to, or nobody could be asked any more (a termination
  // signal, the end of the session, or an installer that had started).
  'app.quit_note_lost',
  // Pre-migration snapshots (#413). The creation entry is the only durable
  // record that an upgrade was recoverable; the prune entry is the only place
  // a snapshot directory that has stopped bounding itself shows up.
  'db.snapshot_created',
  'db.snapshot_prune_failed',
  // A restore that failed and the re-open that follows it are logged
  // separately: the second can happen without the first, and only the log
  // keeps the first once the renderer has been told about the second.
  'db.snapshot_restore_failed',
  // A failed restore that also left nothing openable at the database path.
  // Distinct because it is the one case where the app deliberately does not
  // re-open: migrating a truncated file forward would build a fresh, empty
  // schema over the operator's data (#428).
  'db.snapshot_restore_left_no_database',
  // Restore from File (#1700). A refusal changed nothing; a failed replace is
  // the one step that touched the database file, so it is recorded on its own.
  'db.restore_rejected',
  'db.restore_replace_failed',
  // The restore went through, but the snapshot taken before migrating the
  // restored file stayed in the staging folder rather than joining the list.
  'db.restore_snapshot_move_failed',
  'db.reopen_failed',
  // Startup recovery (#1739): the database file was present and unreadable,
  // a copy or a restore in the recovery window failed, and a restore went
  // through. The first is the only record that a launch stopped there.
  'db.startup_unreadable',
  'db.startup_recovery_failed',
  'db.startup_restored',
  // The file passed the check when the operator chose a copy, so the launch
  // went on with nothing replaced.
  'db.startup_readable',
  // A restore ended a recovery on an earlier launch, so this launch opened the
  // recovery window whatever the file was; and the operator then chose to start
  // on the file as it is.
  'db.startup_restore_ended_earlier',
  'db.startup_started_as_is',
  // The database file was gone and a snapshot of it was stored (#429), so the
  // launch opened the recovery window and created no database; and the operator
  // then chose to start with an empty one.
  'db.startup_missing',
  'db.startup_started_empty',
  // A first launch had stopped before its first table (#2391), and this one built the database.
  'db.startup_first_launch_finished',
  // Before that build, the log beside the file held bytes, and a copy of it was stored.
  'db.startup_log_kept',
  // `databaseContents` (#2403) could not build the replica it reads, or the files changed
  // while it did, and opened the database in place. The entry carries the error.
  'db.intact_check_in_place',
  // Fallback for notify.error() with no explicit code. Its presence in a log
  // is a signal to give that call site a real code.
  'app.unclassified_error',
  'app.startup_failed',
  'app.bug_report_failed',
  'app.installation_id',
  // The startup copy of the bundled extension into user data (#653). Three
  // separate things, because the launch continues through all of them and the
  // operator is left somewhere different in each: a step of the copy or the
  // swap failed; the housekeeping sweep of leftover directories failed, which
  // says nothing about the copy; or the advertised copy's stamp does not match
  // this version, whichever bytes it holds. The last is deliberate — a folder
  // Chrome can load is never withdrawn over a version mismatch — and recording
  // it here is what keeps that decision visible.
  'app.extension_sync_failed',
  'app.extension_sweep_failed',
  'app.extension_version_stale',
  // The Wayback replay partition refused the Egress proxy (ADR-0032). The pane then
  // refuses every request until the setting names a route the partition takes.
  'app.egress_apply_failed',
  // The routing-table read behind the VPN indicator failed (ADR-0032). Logged once
  // per run; until a read succeeds the indicator says a VPN was not seen.
  'app.vpn_check_failed',
  // The at-rest key-protection gate (#414): recorded either way so the log
  // carries the same signal the Settings/Diagnostics indicator shows live.
  'signingKey.unprotected_key_acknowledged',
  'signingKey.generation_declined',
  // The OS credential store has a newer key than the one that wraps the signing key (#588).
  // The key loaded, and its file is left as it was.
  'signingKey.re_encrypt_suggested',
  // A settings.json that exists and will not read or parse at all (#1169).
  // Distinct from settings.schema_invalid, which fires when the JSON parsed and
  // the schema rejected it: there the stored timestamping preference is still
  // legible, here nothing is, so trusted timestamping falls closed rather than
  // open. This line is the only trace that the operator's other settings were
  // replaced by defaults and that timestamping was switched off for them.
  'settings.unreadable_timestamping_fail_closed',
  // updateSettings refusing to write over a settings.json it cannot read (#1169).
  // The change is held for the session and nothing is persisted, so it cannot
  // share the fail-closed code above, whose label says defaults were restored.
  'settings.unreadable_write_refused',
  // The first-launch settings.json seed that latches the fresh-install flag
  // (#404). Failing it costs only the onboarding tour, so init swallows the
  // error — this is the record that it happened.
  'settings.fresh_install_seed_failed',
  // Stripping the retired AI analysis fields, including a stored API key, from
  // settings.json at startup failed. Init swallows it and retries next launch;
  // this is the record that the key may still be on disk.
  'settings.retired_fields_cleanup_failed',
  // The global ignored-URL list holds patterns stored before edits were
  // validated (#724). They are kept, and Settings marks each one.
  'settings.ignore_patterns_invalid',
  // First-launch seeding of the bundled demonstration Case Archive (#405).
  // Every outcome is recorded: an operator whose first launch produced no demo
  // case has no other way to tell a missing fixture from a refused import.
  'demoCase.seeded',
  'demoCase.fixture_missing',
  'demoCase.seed_failed',
  // The latch write itself failing, swallowed so a broken userData directory
  // costs the demo case rather than the launch.
  'demoCase.latch_failed',
  'demoCase.artifact_cleanup_failed',
  // The Exhibit-model backfill (#1147) failing for one Case. Startup continues
  // over the remaining Cases, so this line is the only record that a Case did
  // not get its numbers or its anchored thumbnails.
  'exhibits.backfill_failed',
  // The same backfill holding a Case back because no operator name is set (X47): it signs
  // nothing for that Case and runs again once a name is saved.
  'exhibits.backfill_deferred',
  // The same backfill leaving an Exhibit out of the Case's `renumber` entry, or signing no
  // thumbnail `derivation` entry for it, because no signed record of the Case confirms the id
  // the entry would name it by (ADR-0059).
  'exhibits.renumber_unconfirmed_id',
  'exhibits.thumbnail_unconfirmed_id',
  // An Exhibit stays committed without a Derived File its commit should have made (#1190). Written
  // when reading the file, or storing or signing the output, threw, and when the Operator is told
  // that text or metadata was not recorded for any reason but a PDF without text, or that a
  // recognized tool report was not (#2299).
  'exhibits.derivation_failed',
  // A signed entry names a Derived File no row records, and the row was not restored: the file is
  // gone or changed, or the entry does not bind to the Exhibit (#2299). Written before an export,
  // and when the recorder is asked again for a reading that is signed, which no screen does.
  'exhibits.derivation_unrecovered',
  // The check for a tool report on commit did not run to an answer, or left out a
  // file over the size limit (#2299). `errorCode` says which.
  'exhibits.report_unchecked',
  // Emptying the note of this installation's deleted pins in a Case nobody shared failed at
  // startup for one Case (#2538). The note stays until the next launch tries again; the first
  // share and a Case Archive still leave it out.
  'db.deleted_pin_text_failed',
  // Writing the Note of this installation's pins from before #2540 failed at startup for one
  // Case. Those pins show their own text until the next launch tries again.
  'db.pin_notes_failed',
  // The startup step wrote Notes for this installation's pins (#2540).
  'db.pin_notes_written',
  // The same step found pins whose own copy differs from their Note, as an older release opened
  // on this database leaves them. The Note's text is the one shown.
  'db.pin_notes_differ',
  // Another member's annotation layer this version cannot read (#2546). Layers says so, and this
  // installation's annotations still open.
  'db.member_annotations_unreadable',
  // An imported row whose path the startup repair (#1610) could not point at
  // a file: none or several carry its id, the directory could not be read, or
  // the one file could not be resolved or is outside the Case folder (#2119).
  // The row keeps the bare Case id as its path and is retried next launch.
  'exhibits.path_unrepaired',
  'staging.path_unrepaired',
  // An upload to the Staging Pool that stopped at a file (#2609). The refusal the
  // renderer shows has one general code, so this line keeps the cause's own. A copy
  // that could not be removed afterwards is a second line with the same stagingId.
  'staging.upload_failed',
  // A Staging Pool commit (#1148) whose manifest append or row insert threw:
  // the entry was rolled back and the file returned to the pool, so this line
  // is the only record that the operator's commit did not land. As a renderer
  // warning, a commit refused because the pooled file changed, is missing or left the pool.
  'staging.commit_failed',
  // A pooled file that could not be unlinked on discard; the row is kept so
  // the bytes stay declared.
  'staging.discard_failed',
  // After a restore, the background jobs under each persona the restored
  // database lacks are stopped (#2409). The first line is a failure to look for
  // those personas or to stop their jobs. The second is a restore that did not
  // look, because the database and the session folders live in different places,
  // where absence proves nothing. Neither one touches a persona's sign-in.
  'persona.orphan_partition_clear_failed',
  'persona.orphan_sweep_skipped',
  // A Case search field build (docs/plans/2026-10-09-case-retrieval-first-slice.md,
  // D5) that threw. The build row says `failed` when it could be written; this line
  // holds the error. A pass over a Case that could not start is logged on its own,
  // since no build row records it.
  'searchFields.build_failed',
  // An exact check that threw: the view says the check could not run, and this line
  // holds the error.
  'searchFields.check_failed',
  'searchFields.ensure_failed',
  // A field search that threw: the search bar says the search could not run, and this
  // line holds the error.
  'searchFields.search_failed',
  'searchFields.source_missing',
  // The unreviewed view's read that threw: the view says it could not load, and this line
  // holds the error.
  'searchFields.unreviewed_failed',
  // Shared Case sharing (#1810): an incoming stream whose handler threw on
  // this installation (the peer saw the stream close; info for an ordinary
  // disconnect, warn otherwise), and a joiner's first
  // session that failed after the Case was adopted (Sync now retries it).
  'sharing.stream_failed',
  'sharing.first_session_failed',
  // A member's Birdbrain did not know the request for annotations on image Exhibits (#2552) and
  // ended the session there: an older release. Everything before it landed, and the session
  // counts as a success. Logged because a real protocol error at that point looks the same.
  'sharing.older_member',
  // The Iroh transport (#1809): the native binding did not load, so sharing
  // is unavailable on this computer; the listener stopped accepting
  // connections; and one incoming connection failed before its first stream.
  'sharing.binding_unavailable',
  'sharing.accept_failed',
  'sharing.connection_failed',
  // The sync service (#1881): a round that stopped because no transport could
  // load, one that stopped because the transport's start threw (the next tick
  // tries again), and one Case whose sync threw while the round went on to
  // the next.
  'sharing.sync_off',
  'sharing.sync_start_failed',
  'sharing.case_sync_failed',
  // The Owner's chain could not be read for the date a member left, so Layers leaves it out.
  'sharing.member_left_unreadable',
  // The launched browser (#1831): a launch that failed, with its error code; a Capture Session
  // Birdbrain ended because a response did not come from an address and port found for the Egress
  // proxy, because a tab stayed open after its setup failed and so sent no responses to check, or
  // because the Egress changed; a browser that did not exit after the kill; a throwaway profile
  // left on disk; a tab whose setup failed; and a launch version Settings could not save. From the
  // startup sweep: the leftover profiles it removed, one it could not read or remove, and a
  // browser from an earlier run still running.
  'launchedBrowser.launch_failed',
  'launchedBrowser.egress_bypass',
  'launchedBrowser.target_unwatched',
  'launchedBrowser.egress_changed',
  'launchedBrowser.stop_failed',
  'launchedBrowser.profile_remove_failed',
  'launchedBrowser.extension_failed',
  'launchedBrowser.target_setup_failed',
  'launchedBrowser.version_save_failed',
  'launchedBrowser.profiles_swept',
  'launchedBrowser.profile_sweep_failed',
  'launchedBrowser.leftover_running',
  // A clicked (#1832) or passive (#600) Capture that failed, or one whose Transaction Record or
  // PDF failed while the Capture stored.
  'launchedBrowser.capture_failed',
  'launchedBrowser.capture_part_failed',
  'launchedBrowser.shortcut_failed',
  // A live Selector check (#2423) of a page that is still open, which failed.
  'launchedBrowser.selector_check_failed',
  // The main window or a <webview> guest stopped responding (#2727), the JavaScript call stack
  // collected from the main window, and the end of the hang.
  'app.window_unresponsive',
  'app.window_call_stack',
  'app.window_responsive'
] as const
export type LogCode = (typeof LOG_CODES)[number]

// Pinned context key vocabulary. A LogEntry's `context` being
// `Partial<Record<LogContextKey, ...>>` rather than `Record<string, ...>`
// makes a computed or misspelled key a compile error at any call site that
// writes an object literal; logSafe's `context()` is the runtime second net
// for values built dynamically (spread, computed keys) that bypass that check.
export const LOG_CONTEXT_KEYS = [
  'captureId',
  'caseId',
  'noteId',
  'selectorId',
  // The Exhibit model's ids (#1148): a non-Capture Exhibit and a pooled file.
  'exhibitId',
  'stagingId',
  'bytes',
  'count',
  'ms',
  'port',
  'format',
  'reason',
  'exitCode',
  'processType',
  'errorCode',
  'status',
  // session.start metadata — the only identifying fields a standalone
  // birdbrain.log carries, so they must be permitted keys.
  'installationId',
  'version',
  'platform',
  'installFormat',
  'packaged',
  // Renderer-originated: the query-key domain segment, the ErrorBoundary that
  // caught, and the IPC channel that threw. All three are static identifiers
  // from the source, never user data — but they still pass through the
  // per-key format check on the main side, because the renderer is not
  // trusted.
  'domain',
  'boundary',
  'channel',
  'attempt',
  // A Background Job's lines (#2127): the step it reached, why it left no
  // Capture, the time its render had left, less the end margin, when the
  // Transaction Record's end phases started, and the duration of each step.
  'step',
  'failureKind',
  'timeLeftMs',
  'setupMs',
  'loadMs',
  'networkIdleMs',
  'scrollMs',
  'postScrollIdleMs',
  'settleMs',
  'imagesMs',
  'artifactsMs',
  'transactionRecordMs',
  'pdfMs',
  'ingestMs',
  // The <webview> partition whose allow-list refused the requests a line counts (#898), or the
  // one a guest that stopped responding runs on (#2727).
  'partition',
  // Which window stopped responding, and what became of its call stack (#2727).
  'window',
  'callStack'
] as const
export type LogContextKey = (typeof LOG_CONTEXT_KEYS)[number]

// Known error class names seen in this codebase (built-ins, DOM/fetch
// AbortError, better-sqlite3's SqliteError, and this app's own IpcFailure /
// ManifestRollback). Not exhaustive — `err.name` is a writable, unvalidated
// string, so anything outside this set records as 'UnknownError' rather than
// being passed through.
export const ERROR_NAMES = [
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'URIError',
  'ReferenceError',
  'EvalError',
  'AggregateError',
  'DOMException',
  'AbortError',
  'SqliteError',
  'IpcFailure',
  'ManifestRollback',
  'PreMigrationSnapshotError',
  // Without this the durable app.startup_failed entry for a bind failure reads
  // 'UnknownError', which is the one field distinguishing it from any other
  // fatal boot error in a log an operator has sent in (#513).
  'CaptureServerBindError',
  // Shared Cases (#1810). TransportError carries why the network ended a
  // stream in its code (irohTransport.ts); the others name a refusal.
  'TransportError',
  'SharingError',
  'ProtocolError',
  'PeerByeError',
  'PeerUnreachableError',
  // A Background Job that ran out of time or was cancelled, and the Transaction
  // Record bound that expired (#2121) or the print's (#2268): the log drops
  // messages, so the name is what says which.
  'RecaptureTimeout',
  'RecaptureCancelled',
  'TransactionRecordCollectTimeout',
  'TransactionRecordWriteTimeout',
  'PrintTimeout',
  // A page that sent more network events than the Transaction Record holds (#2121).
  'TransactionRecordOverflow',
  // Thrown before a render's first step, so the name is all its failed line says of the cause.
  'EgressUnavailableError',
  // No class: the name of the call stack the main window was running when it stopped
  // responding (#2727).
  'JavaScriptCallStack'
] as const

export interface LoggedError {
  name: string
  code: string | null
  stack: string | null
}

export interface LogEntry {
  id: string
  sessionId: string
  timestamp: string
  level: LogLevel
  source: LogSource
  code: LogCode
  // Partial<Record<...>> so an arbitrary computed key is a COMPILE error.
  context?: Partial<Record<LogContextKey, string | number | boolean | null>>
  error?: LoggedError
}

// One record per app launch. cleanExit flips to true only in before-quit, so a
// record left false is how a crash or power loss becomes visible next launch.
export interface SessionRecord {
  sessionId: string
  startedAt: string
  endedAt: string | null
  version: string
  platform: string
  installFormat: string
  cleanExit: boolean
  // Set when Birdbrain recorded its own fatal error on the way out. Only these sessions raise the
  // crash prompt: an unclean exit without it is an outside kill (End task, kill -9, shutdown).
  crashed?: boolean
  // Set once the crash prompt has been shown, so it is offered exactly once.
  acknowledged?: boolean
}

export interface BugReportInput {
  whatYouDid: string
  whatYouExpected: string
  whatHappened: string
  correlationId?: string
}

export interface BugReportResult {
  path: string
}

// The two semantically distinct export classes (#399, ADR-0010). An
// 'evidence' export is the verifiable package: full Manifest, Certification,
// signing key, evidence.json. A 'working-copy' is a clearly-labelled
// non-evidentiary export that ships none of those — the standalone verifier
// reports it as not a verifiable object rather than FAIL.
export const EXPORT_CLASSES = ['evidence', 'working-copy'] as const
export type ExportClass = (typeof EXPORT_CLASSES)[number]

export interface ExportOptions {
  format: 'zip'
  exportClass: ExportClass
  include: {
    captures: boolean
    screenshots: boolean
    auditTrail: boolean
    // Operator notes as package content (#399): notes.md in the zip. The
    // Court-exhibit preset is this flag off; extracted text and selector hits
    // deliberately did NOT become package content (maintainer ruling R4).
    notes: boolean
    annotations: 'none' | 'burned'
  }
  // Free-text purpose-or-authority statement rendered on the Certification
  // (e.g. "Disclosure under CPS request 2026/114"). Absent renders 'not stated'.
  purposeOrAuthority?: string
  outputPath: string
  // Selection scope (#398, ADR-0009): when present, only these captures are
  // exported as artifacts; the Manifest chain still ships complete. Absent
  // means whole-case. Every id must exist in the case — the export refuses to
  // silently narrow a selection.
  captureIds?: string[]
  // The groups of annotations the Operator switched off (#2550), which no image, legend or copied
  // screenshot then shows. Absent means none: every annotation is drawn. Read only where
  // `include.annotations` is 'burned'.
  withoutAnnotations?: AnnotationGroup[]
  // The Captures whose annotations cannot all be drawn and which the Operator agreed to export
  // without them. Any other such Capture stops the export before a file is written.
  undrawnAccepted?: UndrawnAgreement[]
}

// The Operator's agreement to export one Capture without the annotations that cannot be drawn, or
// without an uploaded image whose Redaction cannot be (#1195).
export interface UndrawnAgreement {
  // The Capture's or the image Exhibit's id: one id space (X35).
  captureId: string
  // They were told that a Redaction was among them. An agreement given without that does not cover
  // an export that meets one, which asks again.
  redaction: boolean
}

// Why a Capture's annotations cannot be drawn as asked.
export interface UndrawnAnnotation {
  reason: string
  // A Redaction that should print is among them, so exporting leaves the image out.
  redaction: boolean
}

// One Capture whose annotations an export cannot draw as asked, or, with `image`, one uploaded
// image whose Redactions a Working Copy cannot (#1195).
export interface UndrawnCapture extends UndrawnAnnotation {
  captureId: string
  image?: true
  citation: string
  title: string
}

// The annotations on the Captures an export would cover. The groups count what its report would
// print with every switch on, except the Redactions, which count every one stored: the export asks
// about one it cannot print.
export interface AnnotationSummary {
  // The Captures that have any stored, printed or not.
  captureCount: number
  groups: Record<AnnotationGroup, number>
  redactedCaptureCount: number
  // The Captures whose saved page a Working Copy leaves out while Redactions are on (#2615). Unlike
  // redactedCaptureCount, it counts a Capture with an annotation of an unknown kind or a layer that
  // cannot be read, which could be a Redaction, and not one that has no page archive.
  pagesLeftOutCount: number
  // The Redactions stored on the uploaded images the export would cover, and the images that hold
  // them (#1195). The counts above are of Captures.
  imageRedactions: number
  redactedImageCount: number
  // The uploaded images whose original a Working Copy leaves out while Redactions are on, for a
  // redacted copy or for nothing. As pagesLeftOutCount does, it counts one whose annotations could
  // be a Redaction.
  originalImagesLeftOutCount: number
  // The authors left out because their signatures do not verify.
  unverifiedAuthors: string[]
}

export interface ExportPreflight {
  captureCount: number
  stampedCaptureCount: number
  unstampedCaptureCount: number
  pendingCaptureCount: number
  noneCaptureCount: number
}

// One site among the deleted Captures the Manifest still holds entries for (#608): the host of
// the address in the Capture's entry, never the full address, so the dialog cannot show one.
// `site` is null for a Capture whose entry carries no address a host can be read from.
export interface DeletedCaptureSite {
  site: string | null
  count: number
}

// The Captures with a recorded deletion in any chain an export of the Case carries: its Manifest,
// each other member's chain and each chain kept from an earlier Case (#2438). Separate from the
// `unreconciledChainCaptureCount` in evidence.json, which leaves these Captures out.
// `unreadable` is its own state so that a chain that is missing, or that the read could not open
// or parse, never reads as zero or as a partial count.
export type DeletedCaptureSummary =
  { status: 'read'; count: number; sites: DeletedCaptureSite[] } | { status: 'unreadable' }

export interface FileTally {
  files: number
  bytes: number
}

// What an export of this scope would hold, for the export dialog to state beside each item
// (#1555). Only files on disk are counted.
export interface ExportContentsSummary {
  pageArchives: FileTally
  screenshots: {
    // The Captures with a screenshot. A Working Copy holds an image for each.
    captureCount: number
    // An Evidence Package holds one file for the screenshots with the same bytes. `stored` is of
    // all of them, told apart by recorded hash: one with no recorded hash is counted on its own,
    // so `stored` is above what the package holds when its bytes are also another screenshot's.
    // `recorded` is of those with a recorded hash, which the package holds with Screenshots off
    // as well (#1986).
    stored: FileTally
    recorded: FileTally
  }
  // The Notes notes.md would hold, with the pins in the export and without them (#2540).
  noteCount: { withPins: number; withoutPins: number }
}

// What the export dialog reads before anything is written. The package path resolves only the
// ExportPreflight part, from its own snapshot.
export interface ExportDialogPreflight extends ExportPreflight {
  deletedCaptures: DeletedCaptureSummary
  // Whether an Evidence Package or a Case Archive of the Case carries a Manifest besides this
  // installation's: another member's, or one kept from an earlier Case (#2438). The dialog then
  // says that the deleted Captures' entries are in the Manifests of the export, not in one.
  carriesOtherManifests: boolean
  annotations: AnnotationSummary
  contents: ExportContentsSummary
  // Whether the scope holds any Exhibit, a Capture or a committed file. An export with none has
  // nothing to verify, so its report says that no verification ran (#2594).
  holdsExhibits: boolean
}

export interface HashVerification {
  captureId: string
  url: string
  title: string
  storedHash: string
  computedHash: string
  // Integrity axis: did the bytes + chain survive intact? `verifier-too-old`
  // is the chain holding an entry from a newer schema (X25): nothing was
  // verified, and nothing was found broken either.
  status: 'verified' | 'tampered' | 'missing' | 'chain-broken' | 'legacy' | 'verifier-too-old'
  manifestIndex?: number
  chainValid?: boolean
  reason?: string
  // Trusted-time axis (#120), ORTHOGONAL to status: a byte-perfect capture is
  // integrity-verified regardless of whether it carries a trusted timestamp.
  trustedTime: TrustedTime
  // TSA identity and asserted time; present only when trustedTime is 'rfc3161'.
  tsaName?: string
  stampedAt?: string
}

// Where a Selector came from (#395). Recorded at creation and never edited
// after. Absent means the row predates provenance recording — legacy rows are
// not backfilled, because guessing a value would be a false provenance claim.
export const SELECTOR_ORIGINS = ['extension', 'capture', 'note', 'manual'] as const
export type SelectorOrigin = (typeof SELECTOR_ORIGINS)[number]

// The column is plain TEXT and the Database Admin hatch can hand-edit it, so
// anything reaching a Selector has to be checked rather than asserted.
export function isSelectorOrigin(value: unknown): value is SelectorOrigin {
  return SELECTOR_ORIGINS.includes(value as SelectorOrigin)
}

// Which pass wrote a Persisted Match (#1069): the one that runs when a Capture
// is added to the Case, a Selector's creation, an edit to its pattern, or an
// operator's rescan. Named apart from `origin` because a Case Archive carries
// selectors and their matches side by side, and the two mean different things.
// Recorded when the row is written. A matching pass never changes it on a row
// that exists; the Database Admin hatch can, by hand. Absent means no recorded
// value: the row predates provenance recording, or it was imported from an
// archive whose value the import does not keep. Legacy rows are not backfilled,
// because guessing a value would be a false provenance claim.
export const MATCH_ORIGINS = ['capture-time', 'create', 'update', 'rescan'] as const
export type MatchOrigin = (typeof MATCH_ORIGINS)[number]

// Plain TEXT, hand-editable from the Database Admin hatch, as with Selector origin.
export function isMatchOrigin(value: unknown): value is MatchOrigin {
  return MATCH_ORIGINS.includes(value as MatchOrigin)
}

export interface Selector {
  id: string
  caseId: string
  pattern: string
  isRegex: boolean
  enabled: boolean
  label?: string
  origin?: SelectorOrigin
  createdAt: string
}

// A rescan of a Selector that the Operator started (#1136), as the Signals screen shows it.
// `finished` is null while the pass runs and stays null when it was cut short: by an error, by an
// edit to the pattern, or by the app closing. Checked and skipped add up to the Captures the pass
// listed, and `newMatches` leaves out a match that already existed.
export interface SelectorRescan {
  startedAt: string
  finished: (SelectorRescanCounts & { endedAt: string }) | null
}

export interface SelectorRescanCounts {
  capturesChecked: number
  capturesSkipped: number
  newMatches: number
}

export interface SelectorMatch {
  selectorId: string
  caseId: string
  caseName: string
  pattern: string
  matchText: string
  context: string
  index: number
}

export interface ActiveCaseSelectors {
  caseId: string
  caseName: string
  selectors: Selector[]
}

export interface SelectorMatchExportRow {
  selectorPattern: string
  selectorLabel: string | null
  isRegex: boolean
  captureUrl: string
  captureTitle: string | null
  captureTimestamp: string
}

/** An item of a Case's to-do list (#41). It stays on this computer. */
export interface Todo {
  id: string
  caseId: string
  text: string
  createdAt: string
  /** When it was ticked, or null while it is open. */
  completedAt: string | null
}

export interface Note {
  id: string
  caseId: string
  captureId?: string
  title: string
  /** Plain text, derived from bodyDoc in main. This is what FTS indexes. */
  body: string
  /** Serialized ProseMirror JSON. Absent on notes written before rich text. */
  bodyDoc?: string
  /**
   * What the note points at. Parsed and validated in main on every write, so
   * a stored anchor always fits one of the four kinds. Absent = unanchored.
   */
  anchor?: NoteAnchor
  sourceUrl?: string
  screenshotPath?: string
  createdAt: string
  updatedAt: string
  /** The pin this note belongs to (#2540): it has the pin's id, author and Case. */
  pin?: NotePin
  /**
   * The member who wrote it, set by the notes list for a note of another member: only its author
   * can change it, so it is read only here (#2771). Absent for this installation's own notes,
   * and for the exporter's in a Case that was imported, whose rows name no author.
   */
  author?: NoteAuthor
}

export interface NoteAuthor {
  /** Null when the roster does not hold the author. */
  name: string | null
  hue: RosterHue
}

/** Another member who applied a tag to a note (#2284). */
export interface NoteTagMember extends NoteAuthor {
  /** Their Member Code; null when the roster does not hold them. */
  code: string | null
}

/** A tag on a note and who applied it: each member can remove only their own application. */
export interface NoteTag extends Tag {
  /** This installation applied it. */
  own: boolean
  others: NoteTagMember[]
}

/**
 * A pin's Note as Notes lists it (#2540). A pin of another member whose installation has not
 * written its Note yet is listed from the pin's own row, read only, with nothing stored.
 */
export interface NotePin {
  number: number
  /** The Capture the pin is on, or the image Exhibit when `onImage` is set. */
  captureId: string
  /** The pin is on an image Exhibit, whose editor is on the Data screen. */
  onImage?: boolean
  /** The Capture's title or the image Exhibit's name; null once the Capture is deleted. */
  captureTitle: string | null
  /** The member who wrote the pin, by name; null for this installation's own pins. */
  authorName: string | null
  /** The author's member hue, which colors the pin's number; `accent` for this installation's. */
  authorHue: RosterHue
  /** The Capture was deleted; the note is kept. */
  captureDeleted: boolean
  /** Another member's pin, or its own copy listed in place of a Note: read only here. */
  readOnly: boolean
  /**
   * The row is the pin's own copy, with no Note behind it. A Note of another author can hold the
   * pin's id, so beside that Note the id alone does not name this row.
   */
  copy?: true
}

/** Who deleted a Capture of a Shared Case, and when, as their chain records it. */
export interface CaptureDeletion {
  captureId: string
  operatorName: string
  timestamp: string
}

// --- Cross-case recent activity (#403) ---
// One row of the dashboard's recent-activity feed. Derived read-only from the
// captures/notes/cases tables — nothing persists it. Selector matches are a
// count on the Capture's row, not events; activityRepo.ts says why.
interface RecentActivityBase {
  caseId: string
  caseName: string
  caseType?: Case['type']
  /** ISO 8601. Capture rows use created_at, note rows updated_at. */
  occurredAt: string
  /** Raw row title; null when the row has none. Display copy lives in the view. */
  title: string | null
}

export interface RecentCaptureActivity extends RecentActivityBase {
  kind: 'capture'
  captureId: string
  url: string
  lastVerifiedStatus?: HashVerification['status']
  /** How many Selectors matched the Capture; 0 when none did. */
  selectorMatchCount: number
}

export interface RecentNoteActivity extends RecentActivityBase {
  kind: 'note'
  noteId: string
}

export type RecentActivityEvent = RecentCaptureActivity | RecentNoteActivity

export type { MentionTargetType } from '@shared/noteDoc'

/**
 * One row of a note's outgoing references, in document order. Derived in main
 * from the note's Mentions at write time; resolve status and label are read
 * time — a deleted target surfaces as `resolved: false`, never disappears.
 */
export interface NoteReference {
  noteId: string
  /** Document-order position; duplicates of the same target keep their own row. */
  ord: number
  targetType: MentionTargetType
  targetId: string
  /**
   * The target's CURRENT display name (capture title, selector label or
   * pattern, tag name, note title) — not the label cached in the Mention.
   * Null when the reference is broken (and for an untitled capture).
   */
  label: string | null
  /** False when the target row does not exist: a broken, still-visible reference. */
  resolved: boolean
}

/** A note that mentions a given target, grouped per note for backlink lists. */
export interface NoteBacklink {
  noteId: string
  noteTitle: string
  /** How many times the note mentions the target. */
  mentionCount: number
  /** Leading plain-text excerpt of the note body, for list snippets. */
  snippet: string
  updatedAt: string
}

/** Whole-case aggregate for the backlink map (#402): one row per mentioned target. */
export interface NoteBacklinkCount {
  targetType: MentionTargetType
  targetId: string
  /** Distinct notes mentioning the target. */
  noteCount: number
  /** Total mentions across those notes. */
  mentionCount: number
}

/**
 * One edge of the Overview backlink map (#402): a (note, target) pair. The
 * whole-case counts above aggregate `note_id` away, so they give a target's
 * degree but never an edge's two endpoints — which is what a map needs.
 */
export interface NoteReferenceEdge {
  noteId: string
  targetType: MentionTargetType
  targetId: string
  /** How many times that note mentions that target. */
  mentionCount: number
}

export type LabelSize = 'S' | 'M' | 'L'

export type AnnotationShape =
  | {
      kind: 'draw'
      id: string
      points: number[]
      stroke: string
      strokeWidth: number
    }
  | {
      kind: 'label'
      id: string
      x: number
      y: number
      text: string
      color: string
      size: LabelSize
      wrapWidth?: number
    }
  | {
      kind: 'rect'
      id: string
      x: number
      y: number
      w: number
      h: number
      stroke: string
      strokeWidth: number
      fill?: string
    }
  | {
      kind: 'arrow'
      id: string
      x1: number
      y1: number
      x2: number
      y2: number
      stroke: string
      strokeWidth: number
    }
  | { kind: 'highlight'; id: string; x: number; y: number; w: number; h: number; color: string }
  | { kind: 'redact'; id: string; x: number; y: number; w: number; h: number; mode: 'solid' }
  | { kind: 'pin'; id: string; x: number; y: number; number: number; pinId: string }

export interface CaptureAnnotations {
  // The Capture whose screenshot carries the layer, or the image Exhibit (#2552).
  captureId: string
  schemaVersion: number
  shapes: AnnotationShape[]
  imageWidth: number
  imageHeight: number
  updatedAt: string
  updatedBy: string | null
  // The member hue of the layer's author, which its pins are drawn in on screen and in the
  // report (#2542). The annotations service sets it on every layer it returns; a layer without
  // one is drawn as this installation's.
  authorHue?: RosterHue
}

export interface AnnotationPin {
  id: string
  // As in CaptureAnnotations: a Capture's id or an image Exhibit's.
  captureId: string
  number: number
  // The text the pin shows, by the storage design's read rule (#2540): its Note's text when the
  // Note is live, nothing when the Note was deleted, and the pin's own copy when no Note exists.
  body: string
  createdAt: string
  updatedAt: string
  // The Note's document, when the text is a live Note's, so the editor opens it with its Mentions.
  bodyDoc?: string
  // Where the text came from: the pin's Note, its deleted Note, or the pin's own copy. 'taken' is
  // a pin whose id a row of another author or Case holds: it shows its own copy, and no Note can
  // be written for it, so its editor offers no Mentions.
  noteState?: PinNoteState
  // Another member's pin, which this installation reads and does not edit.
  readOnly?: boolean
}

export type PinNoteState = 'note' | 'deleted' | 'pin' | 'taken'

export interface AnnotationsBundle {
  annotations: CaptureAnnotations | null
  pins: AnnotationPin[]
  // The numbers of the same author's deleted pins on the Capture, which no pin takes again
  // (#2538). The Pins tab shows a row for each.
  deletedPins: number[]
  // The ids of the same deleted pins, which another author's copy of one can still name
  // (settleCopies). Only the editor's read fills it.
  deletedPinIds?: string[]
  // Every other author's annotations on the Capture, which this installation shows and never
  // writes (#2546). Only the editor's read fills it, and `annotations`, `pins` and `deletedPins`
  // are then this installation's alone.
  others?: MemberAnnotations[]
  // Why the report could not draw a Capture's annotations with every switch on, which Preview
  // report says; null when it can. Set by the same read.
  undrawn?: UndrawnAnnotation | null
}

// One other author's annotations on a Capture (#2546).
export interface MemberAnnotations {
  authorInstallationId: string
  // The name the Case roster holds for the author, or null when it holds none.
  authorName: string | null
  authorHue: RosterHue
  // When the author left the Case, from the Owner's chain; null when they have not, or when no
  // chain here says. Their annotations stay.
  leftAt: string | null
  // True only when every row of the author's here verifies under the key the roster holds for
  // them: a row with no signature, or no key to check it with, does not pass. Their annotations
  // are shown either way, and say that they are not verified when this is false.
  verified: boolean
  // A live layer row of theirs is held. With `layer` null, this version cannot read it.
  hasLayer: boolean
  layer: CaptureAnnotations | null
  pins: AnnotationPin[]
  deletedPins: number[]
  // The ids of the same deleted pins, which a copy of one can still name (settleCopies).
  deletedPinIds?: string[]
  // This installation's own, which came back in an archive beside a colleague's with no author. The
  // report prints them, although no signature here can verify them.
  restored?: boolean
}

export type AutoCaptureMode = 'auto' | 'notify' | 'per-case'

export interface ExtractedDataCategory {
  category: string
  count: number
}

export interface ExtractedDataSubcategory {
  subcategory: string
  count: number
}

export interface ExtractedDataItem {
  value: string
  pageCount: number
  sourceUrls: string[]
}

export interface ExtractedDataSearchResult {
  value: string
  category: string
  subcategory: string
  pageCount: number
  sourceUrls: string[]
}

export interface ExtractedDataSearch {
  results: ExtractedDataSearchResult[]
  /** More values matched than `results` holds. */
  truncated: boolean
}

// 'launched' = a clicked Capture in the browser Birdbrain launched (#1832); 'launched-passive' = a
// page that browser's passive rule took or skipped (#600), apart from a click on every event.
export type CaptureSource =
  'auto' | 'manual' | 'selector' | 'recapture' | 'launched' | 'launched-passive'

export interface CaptureEvent {
  // `queued` is a background job accepted at enqueue, before its render starts. It is not a
  // Capture, so it counts toward no capture statistic.
  type: 'queued' | 'received' | 'stored' | 'failed' | 'skipped'
  captureId?: string
  source: CaptureSource
  url: string
  timestamp: string
  error?: string
  skipReason?: string
  durationMs?: number
  screenshotWarning?: string
  warning?: string
  // The capture a background recapture supersedes (set only for recapture jobs
  // fired from an existing capture). Lets the UI scope in-progress state to the
  // exact capture being recaptured, not every capture that shares its URL —
  // recapture creates same-URL siblings, so URL alone is ambiguous.
  supersedesCaptureId?: string
  // The source and link address of a Capture link job, on every event emitted while it runs, so
  // the viewer's notice can tell its job from another of the same address (ADR-0040).
  linkedFrom?: { captureId: string; linkHref: string }
  // The background job and its Batch, on every event a background job emits. The extension and
  // the launched browser run no job, so their events carry neither.
  jobId?: string
  batchId?: string
  // The name of the job's Persona, on every event of a job that has one. For the capture log
  // alone: a Capture's stamp comes from the ingest. Absent when the database has no row for it.
  personaLabel?: string
  // Set on the event that ends a job whose Persona was gone before the job started.
  personaGone?: boolean
}

export interface OperatorIdentity {
  installationId: string
  operatorName: string
  operatorRole: string
  operatorOrganization: string
}

// Verification summary of a .birdbrain case archive, recorded in the signed
// `import` manifest entry and surfaced in the import preflight UI.
export interface ArchiveVerificationResult {
  overallValid: boolean
  chainValid: boolean
  chainReason?: string
  artifactCount: number
  artifactFailureCount: number
  captureCount: number
  captureHashFailureCount: number
}

// Summary counts surfaced in a .birdbrain archive's package.json header, so a
// reviewer can sanity-check archive contents without parsing data.json.
export interface CaseArchiveCounts {
  captures: number
  notes: number
  tags: number
  selectors: number
  annotations: number
  extractedData: number
  archiveRefs: number
}

// Full read-only inspection report for a .birdbrain case archive, surfaced in
// the import preflight UI before any data is written.
export interface ArchiveInspectReport {
  archivePath: string
  schemaVersion: number
  exportedAt: string
  toolVersion: string
  caseName: string
  caseDescription: string | null
  sourceInstallationId: string
  sourceOperatorName: string
  counts: CaseArchiveCounts
  verification: ArchiveVerificationResult
  // Set when the archive's chain holds an entry from a newer schema (X25). Kept
  // off `verification`: that object is signed into the `import` entry, whose
  // schema rejects any key it does not list.
  verifierTooOld?: { reason: string }
}

// What inspecting a Case Archive gives when the file is encrypted with a passphrase (ADR-0071).
// Nobody has opened it yet, so this claims nothing about its contents.
export interface EncryptedArchive {
  archivePath: string
  encrypted: true
}

// --- Exhibit model (ADR-0023, ADR-0024) -----------------------------------

// There is deliberately no enumeration of Exhibit kinds or origins here. The DB
// columns are plain TEXT and the Manifest schema keeps `kind` an open string (a
// verifier's vocabulary must not decide whether a chain verifies), so a closed
// list would be a vocabulary nothing validates against — the kinds this build
// populates are decided by the code paths that write rows, and the rest arrive
// with their own tickets (X43, X42).

// The identity and numbering row for one unit of evidence. A Capture's Exhibit
// id IS its capture id, so the two rows are joined by equality and never by a
// separate key.
export interface Exhibit {
  id: string
  caseId: string
  kind: string
  origin: string
  // Sequential per-Case integer, assigned at commit (at ingest for Captures)
  // and recorded in the Manifest Entry so a citation is verifiable (X18). In a
  // Shared Case the sequence is per member (decision 7).
  exhibitNumber: number
  // Shared Case attribution (#1510). Both null for a row this installation
  // committed: the local member's code comes from the roster at read time, so
  // a Case that becomes shared later never rewrites a row. A row received from
  // another member carries that member's installation id and the code it was
  // received under.
  memberCode: string | null
  authorInstallationId: string | null
  // The original or display name, recorded — never derived from the storage
  // path (X35).
  name: string
  contentHash: string
  // Storage-root-relative path of the bytes, or null when the row records no
  // stored file (a legacy Capture whose artifact path was never recorded).
  path: string | null
  sizeBytes: number | null
  committedAt: string
  // Manifest index of the entry anchoring this Exhibit, or null when it has
  // none — a pre-v11 `html` Capture (X41). Null is the unanchored case, and the
  // Exhibit Number there is a citation aid, never an anchoring claim.
  manifestSeq: number | null
}

// One file computed from an Exhibit: extracted text, a thumbnail, a PDF
// metadata sidecar, an enrichment transform's output. Cited by its parent and
// derivation; Derived Files never get Exhibit Numbers (X31).
export interface DerivedFile {
  id: string
  exhibitId: string
  derivation: string
  // Version of the tool that produced the bytes, which is not necessarily the
  // Birdbrain build that recorded them (X23).
  toolVersion: string
  contentHash: string
  path: string
  createdAt: string
  // Manifest index of the `derivation` entry anchoring this file, or null when
  // it has none — a legacy thumbnail whose screenshot was missing or failed
  // verification, which X34 leaves unanchored rather than anchoring bytes that
  // could have been swapped.
  manifestSeq: number | null
}

// One file in the Case's Staging Pool: arrived, hashed, and outside the chain
// until the operator commits it (ADR-0024). Populated by `803p`; the table and
// this type exist here so the inventory query has a stable shape.
export interface StagingFile {
  id: string
  caseId: string
  kind: string
  origin: string
  name: string
  contentHash: string
  path: string
  sizeBytes: number
  arrivedAt: string
  // Source claims: what the operator or an external service SAID about where
  // the bytes came from. Unverified by construction — the app attests only the
  // bytes it received and when (X5, X22).
  sourceUrl: string | null
  sourceClaims: string | null
}

interface InventoryRowCommon {
  id: string
  caseId: string
  name: string
  contentHash: string
  path: string | null
  sizeBytes: number | null
  // Whether the bytes are on disk right now, resolved against the storage root
  // at read time.
  exists: boolean
}

export interface InventoryExhibitRow extends InventoryRowCommon {
  rowType: 'anchored'
  entity: 'exhibit'
  kind: string
  origin: string
  exhibitNumber: number
  // The number as the app cites it: `NK-12` in a Shared Case with more than
  // one member, `12` otherwise (decision 7). Resolved in the main process;
  // the renderer prints it and never builds it.
  citation: string
  committedAt: string
  manifestSeq: number | null
  // manifestSeq !== null. Stated as its own field so a consumer never has to
  // re-derive the anchoring claim from a nullable column.
  anchored: boolean
  // Present when the chain records no number for this row yet and the backfill
  // cannot sign one, because no operator name is set (X47). `exhibitNumber` is
  // then the database's number only, which no entry vouches for.
  unnumberedReason?: 'operator_name_required'
}

export interface InventoryDerivedFileRow extends InventoryRowCommon {
  rowType: 'anchored'
  entity: 'derived-file'
  parentExhibitId: string
  derivation: string
  toolVersion: string
  createdAt: string
  manifestSeq: number | null
  anchored: boolean
}

export interface InventoryStagedRow extends InventoryRowCommon {
  rowType: 'staged'
  entity: 'staged-file'
  kind: string
  origin: string
  arrivedAt: string
  sourceUrl: string | null
}

// One list with a discriminator, never two lists (X16): a consumer that filters
// on `rowType` cannot forget the pooled rows exist, which is the failure mode a
// separate staged list invites.
export type InventoryRow = InventoryExhibitRow | InventoryDerivedFileRow | InventoryStagedRow

export interface CaseInventory {
  caseId: string
  rows: InventoryRow[]
}

// The result of verifying one Exhibit. `kind = 'capture'` delegates to the
// Capture verify path and carries its result unchanged, so the two channels
// cannot drift; the shape admits other kinds so `803p` can add attachments
// without a second channel.
export interface ExhibitVerification {
  exhibitId: string
  caseId: string
  kind: string
  // `unsupported` is two things, told apart by `reason`: a kind this build has
  // no verify path for, and a chain holding an entry from a newer schema (X25),
  // which is never reported as tampering. A `capture` Exhibit reports the
  // second as its Capture's `verifier-too-old` instead.
  status: HashVerification['status'] | 'unsupported'
  reason?: string
  // Present only for `kind = 'capture'`: the untouched `captures:verify` result.
  capture?: HashVerification
  // One outcome per Derived File of the Exhibit (X37). An anchored file is
  // re-hashed against the `derivation` entry the chain vouches for; an
  // unanchored one (X34) is reported as such and never re-hashed, because a
  // hash the chain does not cover proves nothing.
  derived?: DerivedFileVerification[]
  // Integrity Exceptions that are not about the bytes, ORTHOGONAL to `status`:
  // an Exhibit can verify and still have its number issued to another Exhibit
  // (X48). Present only when the chain the Exhibit's author signed verified
  // and holds one.
  exceptions?: ExhibitIntegrityException[]
}

// Two anchoring entries in one chain carrying the same Exhibit Number for
// different Exhibits (X48). Never tamper and never a broken chain: every entry
// can verify, and what fails is a citation of the number.
export interface ExhibitIntegrityException {
  category: 'repeated-exhibit-number'
  exhibitNumber: number
  // Every Exhibit the chain assigns the number to, this one included.
  exhibitIds: string[]
  reason: string
}

export interface DerivedFileVerification {
  derivedFileId: string
  derivation: string
  status: 'verified' | 'tampered' | 'missing' | 'unverified'
  reason?: string
  /**
   * Why no `derivation` entry vouches for the bytes, on an `unverified`
   * outcome. The two causes are different evidentiary states and a caller must
   * not collapse them:
   *
   * - `no-entry`: no line in the manifest names this file for this Exhibit at
   *   all (X34 — the backfill records a thumbnail whose source screenshot could
   *   not be verified). The chain is silent about it.
   * - `chain-unverified`: a line DOES name it, but the chain does not verify,
   *   so nothing vouches for that line. Saying "no entry states what was
   *   produced" here would be false about an entry sitting in the same file.
   */
  unanchoredCause?: 'no-entry' | 'chain-unverified'
}

// --- Staging Pool (ADR-0024, #1148) ----------------------------------------

// Why a derivation of a committed file was not stored and signed (#1190).
export type DerivationRefusal =
  // No verified `exhibit` entry of this installation gives the file that was read.
  | 'exhibit-unconfirmed'
  | 'already-recorded'
  | 'operator_name_required'
  // The file: it opens only with a password, is not one the reader can open, is over the limit,
  // no longer has the hash its `exhibit` entry gives, or is gone.
  | 'password'
  | 'damaged'
  | 'too-large'
  | 'changed'
  | 'missing'
  // The process reading it took too long, or ended without an answer.
  | 'timeout'
  | 'crashed'
  // What was read: nothing, less than the file holds, or characters the stored format cannot hold.
  | 'no-text'
  | 'incomplete'
  | 'unstorable'
  // An image (#47): no EXIF data could be read and it may hold some, or it is not clear which
  // values are meant, as when one field has two.
  | 'unreadable'
  | 'ambiguous'
  // Something threw. The log has a line for it.
  | 'failed'

export type DerivationOutcome =
  | { derivation: string; status: 'recorded' }
  | { derivation: string; status: 'not-recorded'; reason: DerivationRefusal }

// One pooled file's commit outcome. Refusals are outcomes, never throws, so a
// batch commit reports each file rather than stopping at the first.
export type StagingCommitOutcome =
  | {
      stagingId: string
      status: 'committed'
      exhibitId: string
      exhibitNumber: number
      // What was computed from the file after its commit, and whether it was signed. Present for a
      // PDF, and for an image unless it was read in full, in one way only, and states no camera,
      // date taken or location. Absent for any other file. One that was not recorded leaves the
      // file committed.
      derivations?: DerivationOutcome[]
      // What reading an attachment as a tool report came to (#2299). Absent for any other kind.
      toolReport?: ToolReportRecording
    }
  // `changed`: the bytes on disk no longer hash to the arrival hash (X13).
  // `missing`: the pooled file is gone. `not_found`: no such row in this Case.
  // `operator_name_required`: no operator name is set, so no `exhibit` entry can be
  // signed (X47); the file stays in the pool.
  | {
      stagingId: string
      status: 'refused'
      reason: 'changed' | 'missing' | 'not_found' | 'operator_name_required'
    }
  // The manifest append or the row insert threw; the entry was rolled back and
  // the file put back in the pool. `error` is the error's name only.
  | { stagingId: string; status: 'failed'; error: string }

export interface StagingCommitResult {
  outcomes: StagingCommitOutcome[]
}

export interface StagingDiscardResult {
  discarded: string[]
}

// A pooled file read as a tool report (#2419). `refused` is the pool's answer, with the
// commit's reason names. Otherwise `report` is the package's answer; a file over the size
// limit is its `size-limit` refusal whichever side refused it.
export type StagingToolReportResult =
  | { status: 'refused'; reason: 'changed' | 'missing' | 'not_found' }
  | { status: 'report'; report: ToolReport }

// A committed attachment read as a tool report (#2299), checked against the `exhibit` entry its
// author signed. `unverified`: no entry on a verified chain stands behind the row. `unsupported`:
// the chain holds an entry of a newer schema, which is never reported as tampering (X25).
export type CommittedReadRefusal =
  'changed' | 'missing' | 'not_found' | 'unverified' | 'unsupported'

// `recorded`: a reading its author signed stands in the Manifest, and `report` is the stored list,
// which matched its signed hash. It is never read from the report again, so a list that cannot be
// shown is a refusal of its own, and never an empty list or a preview: `list-changed`,
// `list-missing`, or `list-unreadable` for a list in a form this build does not read.
export type ExhibitToolReportResult =
  | {
      status: 'refused'
      reason: CommittedReadRefusal | 'list-changed' | 'list-missing' | 'list-unreadable'
    }
  // Read now and stored nowhere. `recording` says whether a reading of it can be recorded here:
  // only the installation that added the Exhibit may (ADR-0061). `unconfirmed` is a file whose
  // `exhibit` entry a fork left on an earlier member's chain.
  | {
      status: 'report'
      report: ToolReport
      recording: 'possible' | 'other-member' | 'unconfirmed'
    }
  | {
      status: 'recorded'
      report: ToolReportSuccess
      // The time the signed entry states.
      recordedAt: string
      // The adapter version of the reading before this one, when there is one.
      earlierVersion: number | null
      // This build's version of the same adapter, when it is newer and may record a reading here.
      newerVersion: number | null
    }

// What became of reading a committed file as a tool report and recording the list as a signed
// Derived File (#2299). Whatever it says, the file stays committed.
export type ToolReportRecording =
  | { status: 'recorded'; adapter: AdapterDescription; recordCount: number }
  // The file could not be checked, so nothing is known of its format.
  | { status: 'unchecked'; reason: CommittedReadRefusal | 'failed' }
  // It is not a report, is over the size limit, or is a report the adapter refuses.
  | { status: 'unread'; refusal: ToolReportRefusal }
  // It is a report, and its reading was not stored and signed.
  | { status: 'unrecorded'; reason: 'other-member' | DerivationRefusal }

// --- Shared Case sync (#1512) ----------------------------------------------

// Why the last sync session of a Case stopped or refused something. The four
// kinds of item 21 in docs/specs/2026-09-19-shared-case-members-feasibility-
// assessment.md, widened by `newer-version` (ruling 3 of 2026-10-10): a
// teammate's entry from a newer app version, which pauses that member's chain
// at that entry and is not a forged-entry verdict; and by `local`: the
// session failed on this installation (a thrown error), which is neither the
// peer's doing nor a success.
export const SYNC_ERROR_KINDS = [
  'relay',
  'peer',
  'rejected-entry',
  'hash-mismatch',
  'newer-version',
  'local'
] as const
export type SyncErrorKind = (typeof SYNC_ERROR_KINDS)[number]

export interface SyncTransfer {
  entries: number
  blobs: number
  bytes: number
}

// One roster member other than this installation and the revoked, as this
// replica last saw it (#1514): `reachable` is whether its latest session
// dialled from this process completed `hello`; the rest is what
// sync-state.json remembers of the last session with it, null before one.
// `heldHead` is the index of the member's own chain this replica held after
// that session.
export interface SyncPeerState {
  installationId: string
  reachable: boolean
  lastSessionAt: string | null
  ok: boolean | null
  heldHead: number | null
  // The first unreadable entry in this member's chain, even when another peer supplied it.
  pausedAtIndex?: number
}

// The payload of `sharing:getSyncState`, the shape the sync pill and the
// Members tab read.
export interface SyncState {
  phase: 'idle' | 'syncing' | 'error'
  peersReachable: number
  peersTotal: number
  peers: SyncPeerState[]
  transfer: SyncTransfer | null
  // When the last session that completed without an error ended.
  lastSuccessAt: string | null
  // A version pause names the chain author, its last held index and the first unreadable index.
  lastError: {
    kind: SyncErrorKind
    at: string
    installationId?: string
    index?: number
    waitingIndex?: number
  } | null
  // The Egress setting's kind (ADR-0032 rule 1). Sync does not follow the
  // Egress: while this is not 'direct', sync still runs and teammates and the
  // relay see this computer's addresses, which the members screens say.
  egress: EgressSetting['kind']
}

// Why a sharing command refused (#1810). Every code reaches the renderer as
// `IpcFailure.code`, so a screen can name the refusal rather than parse a
// message. The table of when each is raised is in the #1810 plan, section 4.
export const SHARING_ERROR_CODES = [
  'invite-malformed',
  'invite-expired',
  'invite-reused',
  'invite-cancelled',
  'invite-unknown',
  'invite-not-found',
  'join-signature-invalid',
  'join-request-unknown',
  'declined',
  'already-member',
  'member-code-rejected',
  'welcome-invalid',
  'join-interrupted',
  'case-exists',
  'owner-unreachable',
  'not-owner',
  'not-shared',
  'not-a-member',
  'already-revoked',
  'owner-not-revocable',
  'exhibit-not-found',
  'exhibit-ambiguous',
  'already-excluded',
  'operator-name-required',
  'sharing-unavailable',
  'relay-url-invalid',
  'relay-unreachable'
] as const
export type SharingErrorCode = (typeof SHARING_ERROR_CODES)[number]

// What `sharing:createInvite` returns: the string the Owner hands over, and
// the id the Owner cancels it by. The secret inside the string is never held
// anywhere else.
export interface SharingInvite {
  inviteId: string
  invite: string
  expiresAt: string
}

// What `sharing:readInvite` shows before the joiner commits.
export interface SharingInvitePreview {
  caseId: string
  ownerName: string
  expiresAt: string
}

export interface SharingOpenInvite {
  inviteId: string
  expiresAt: string
}

// A join waiting for the Owner's approval, as the approval dialog shows it.
export interface SharingPendingJoin {
  requestId: string
  caseId: string
  installationId: string
  operatorName: string
  // SHA-256 hex of the offered key's DER form; the dialog groups the first 32
  // characters in fours.
  fingerprint: string
  suggestedMemberCode: string
  receivedAt: string
}

export interface SharingMember extends CaseMember {
  // Null when the roster key does not parse; never attributed by default.
  fingerprint: string | null
}

// The payload of `sharing:getMembers`.
export interface SharingMembers {
  caseId: string
  installationId: string
  isOwner: boolean
  members: SharingMember[]
  invites: SharingOpenInvite[]
  pendingJoins: SharingPendingJoin[]
}

export type SharingJoinStep = 'connecting' | 'waiting' | 'adopting' | 'syncing'

export interface SharingJoinProgressEvent {
  caseId: string
  ownerName: string
  step: SharingJoinStep
}

export interface SharingChangedEvent {
  caseId: string
}

export interface SharingJoinResult {
  caseId: string
  caseName: string
}

// An exclusion as the Shared Case walk lists it (SharedCaseExclusion in
// `@shared/verify`, which the renderer project does not compile); the fields
// are the same, so the walk's result is assignable here.
export interface SharingExclusion {
  exhibitId: string
  authorInstallationId: string
  reason?: string
  // Index in the Owner's chain of the `exclude`.
  index: number
  timestamp: string
  operatorName: string
  sourceCaseId?: string
}

// One member's outcome from `sharing:syncNow`.
export type SharingSyncOutcome = { installationId: string } & (
  | {
      outcome: 'synced'
      entries: number
      blobs: number
      rowsApplied: number
      errors: number
    }
  | { outcome: 'no-address' }
  | { outcome: 'unreachable' }
  | { outcome: 'failed'; detail: string }
)
