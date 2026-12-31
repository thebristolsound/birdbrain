import { z } from 'zod'
import { MAX_STROKE_POINTS } from '@shared/freehand'
import { MIN_LABEL_WIDTH, XML_FORBIDDEN } from '@shared/annotationLabel'
import { DEFAULT_TSA_URL, MANIFEST_SCHEMA_VERSION } from '@shared/constants'
import {
  BOUND_TLS_ABSENCES,
  BROWSER_CONNECTIONS,
  BROWSER_FAMILIES,
  CAPTURE_METHODS,
  CERTIFICATE_TRANSPARENCY_COMPLIANCES,
  CONSENT_SUPPRESSIONS,
  CREDENTIAL_HEADER_NAMES,
  DEFAULT_UI_DENSITY,
  EGRESS_KINDS,
  PASSIVE_CAPTURE_RULES,
  PDF_ABSENCE_REASONS,
  SCREENSHOT_ABSENCE_REASONS,
  SCROLL_TO_LOAD_OUTCOMES,
  TLS_REFETCH_SKIPS,
  TRANSACTION_RECORD_ABSENCE_REASONS,
  UI_DENSITIES
} from '@shared/types'
import type {
  ActiveCaseSelectors,
  AnnotationShape,
  BirdbrainSettings,
  Note,
  Selector,
  SelectorMatch
} from '@shared/types'
import {
  FIELD_RULES,
  carriedFieldCount,
  earliestSchemaVersion,
  readerGate
} from '@shared/manifestEntryRules'
import type { ManifestEntryType } from '@shared/manifestEntryRules'

// Shared Zod schemas for Birdbrain's trust boundaries.
//
// These schemas validate data that crosses a trust boundary: the Hono capture
// server (Chrome extension → main), the on-disk manifest audit log, and the
// settings file. See
// docs/specs/2026-04-20-zod-adoption-spike.md for the rationale and scope.

// --- Capture server: POST /api/captures -----------------------------------

// Hono's parseBody returns file uploads as File-like objects. We duck-type
// rather than using z.instanceof(File) because Node's File global is not
// guaranteed to be the same constructor Hono produces across versions.
export type FormFileLike = {
  arrayBuffer(): Promise<ArrayBuffer>
  stream(): ReadableStream<Uint8Array>
  size: number
  type?: string
  text?(): Promise<string>
}

const FormFileSchema = z.custom<FormFileLike>(
  (v) => !!v && typeof v === 'object' && 'arrayBuffer' in v && 'stream' in v
)

export const CaptureSourceSchema = z.enum(['auto', 'manual', 'selector'])

// The sources the wire accepts, which is deliberately narrower than the domain
// `CaptureSource` in @shared/types: 'recapture' is produced in-app by the
// recapture service and never uploaded over this endpoint. Callers building a
// request must use this type, not the domain one — the Zod parse below rejects
// anything else with a 400, and typing the request against the wider union
// would let that drift past `pnpm typecheck`.
export type CaptureUploadSource = z.infer<typeof CaptureSourceSchema>

// Response headers arrive as a JSON string in a multipart form field. They are
// an untrusted, extension-supplied value that ends up in the signed manifest, so
// the parse is defensive: malformed JSON, non-object shapes, or non-string
// values coerce to undefined (treated as "no headers") rather than failing the
// whole capture. The serialized size is bounded so a hostile/huge header set
// can't bloat the signed manifest body.
const MAX_HEADERS_JSON_BYTES = 64 * 1024

const HeadersFieldSchema = z.preprocess((raw) => {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  if (Buffer.byteLength(raw, 'utf-8') > MAX_HEADERS_JSON_BYTES) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof v === 'string') out[k] = v
  }
  return Object.keys(out).length > 0 ? out : undefined
}, z.record(z.string(), z.string()).optional())

// The page's text on both upload forms. An absent `textContent` is a page whose text was not read.
// An extension from before `textRead` (#2164) sent '' for that too, so '' is the page's own text
// only beside `textRead: 'true'`. `uploadedPageText` applies the rule.
const PageTextFields = {
  textContent: z.string().optional(),
  textRead: z.string().optional()
}

/** The page's text as an upload form states it: undefined when no text was read. */
export function uploadedPageText(form: {
  textContent?: string
  textRead?: string
}): string | undefined {
  if (form.textContent === '' && form.textRead !== 'true') return undefined
  return form.textContent
}

// The extension also sends a `timestamp`, here and on the attach routes below. No schema names it,
// so parsing drops it: the capture time is the app's own (#931), and no value of the field can
// refuse an upload.
export const CaptureUploadSchema = z.object({
  source: CaptureSourceSchema,
  url: z
    .string()
    .min(1)
    .max(8192)
    .refine(
      (u) => {
        try {
          const parsed = new URL(u)
          return ['http:', 'https:'].includes(parsed.protocol) || u.startsWith('birdbrain://')
        } catch {
          return false
        }
      },
      { message: 'URL must use http, https, or birdbrain protocol' }
    ),
  title: z.string().optional().default(''),
  ...PageTextFields,
  extensionVersion: z.string().optional().default(''),
  browserVersion: z.string().optional().default(''),
  userAgent: z.string().optional().default(''),
  caseId: z.string().optional().default(''),
  httpStatus: z.coerce.number().catch(0),
  headers: HeadersFieldSchema,
  mhtml: FormFileSchema,
  screenshot: z.unknown().optional()
})

export type CaptureUpload = z.infer<typeof CaptureUploadSchema>

// --- Capture server: response DTOs ----------------------------------------

// The other half of the extension wire contract: what the capture server sends
// back. These are plain types, not Zod schemas — validation stays one-way (the
// server validates the extension's requests; the extension trusts the server's
// responses). Their job is to make a response change a compile error on both
// sides instead of silent runtime drift: the route handlers below assert
// against them with `satisfies`, and the extension imports the same types.
// Optional fields mean "the server may omit this", not "the field is new".

/** A case as advertised in GET /api/status — identity only. */
export interface CaptureServerCaseRef {
  id: string
  name: string
}

/** A case as returned by GET /api/cases — identity plus its capture count. */
export interface CaptureServerCase extends CaptureServerCaseRef {
  type?: 'crypto' | 'malware' | 'fraud' | 'custom'
  captureCount: number
}

/**
 * GET /api/status to a caller with no token. Whatever can reach the port reads this, so it names
 * no Case and nothing else of the Operator's (#2379).
 */
export interface CaptureServerUnpairedStatus {
  running: true
  paired: false
  protocol: number
  theme: BirdbrainSettings['theme']
}

/** GET /api/status to a caller with a token. */
export interface CaptureServerStatus {
  running: true
  paired: true
  protocol: number
  activeCase: CaptureServerCaseRef | null
  sessionActive: boolean
  captureCount: number
  autoCaptureMode: BirdbrainSettings['autoCaptureMode']
  /** Empty when the caller passed `?includeCases=0`. */
  cases: CaptureServerCaseRef[]
  /** The operator's global ignore list, unchanged by any case's policy. */
  ignoredUrlPatterns: string[]
  /**
   * What is actually in force for the active case (#400): the global list plus
   * that case's exclusions, or the case's alone under 'override'. The global
   * list when no case is active.
   *
   * Optional because a pre-#400 server does not send it and the extension
   * updates independently of the app; the extension falls back to
   * `ignoredUrlPatterns`, so an older server degrades to global-only advisory
   * filtering rather than to none. The server always sets it.
   */
  effectiveIgnoredUrlPatterns?: string[]
  captureScreenshots: boolean
  dedupeWindowSeconds: number
  theme: BirdbrainSettings['theme']
  /**
   * Whether an Operator name is saved, never the name itself (#2748). On `false` the Companion
   * says so instead of starting a Capture that the app would refuse.
   *
   * Optional for the reason `effectiveIgnoredUrlPatterns` gives: an app from before #2748 does not
   * send it, and the Companion then sends the Capture and the app decides. The server always sets
   * it.
   */
  operatorNameSaved?: boolean
  /**
   * The caller is the extension in a browser the app launched (#2951): it asks the app for every
   * Capture and takes none itself. Absent anywhere else.
   */
  launchedBrowser?: true
}

/** Whether a screenshot accompanied the capture, and whether it was kept. */
export type ScreenshotStatus = 'saved' | 'dropped' | 'none'

/**
 * The kind of screenshot a capture path produced, from most of the page to
 * least. The full-page helpers fall back down this list rather than fail, so
 * the operator is told when less than what was asked for was stored (#1667),
 * and the post-capture card names the kind actually stored (#1769) — it is the
 * shared spelling for both.
 */
export type ScreenshotKind = 'scrolling' | 'full-page' | 'viewport' | 'none'

/** POST /api/captures — success body. */
export interface CaptureUploadResult {
  captureId: string
  hash: string
  /** Absent when the capture was stored without a manifest entry. */
  manifestIndex?: number
  status: 'ok'
  /** Echoed back from the request, so it is the wire union, not the domain one. */
  source: CaptureUploadSource
  screenshotStatus: ScreenshotStatus
  /** Why the screenshot was dropped; absent when none was. */
  screenshotWarning?: string
}

/** GET /api/selectors/active — grouped by case, empty when no case is active. */
export type ActiveSelectorsResult = ActiveCaseSelectors[]

/** POST /api/selectors — success body. */
export interface SelectorCreateResult {
  selector: Selector
  status: 'ok'
}

/**
 * A selector hit reported by the content script and forwarded to the server on
 * the `matchedSelectors` capture field. Same shape as the in-app SelectorMatch.
 */
export type SelectorMatchInfo = SelectorMatch

// --- Capture server: POST /api/selectors ----------------------------------

export const SelectorCreateSchema = z.object({
  caseId: z.string().min(1),
  pattern: z.string().trim().min(1),
  // Non-string labels coerce to undefined to preserve legacy behavior where
  // garbage from the extension was silently ignored rather than rejected.
  label: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined),
    z.string().optional()
  )
})

export type SelectorCreate = z.infer<typeof SelectorCreateSchema>

// --- Capture server: extension write endpoints (#392) ----------------------

// Stricter than CaptureUploadSchema's url field on purpose: birdbrain:// is a
// pipeline-test sentinel, and an annotation can only ever bind to a page.
const HttpUrlField = z
  .string()
  .min(1)
  .max(8192)
  .refine(
    (u) => {
      try {
        return ['http:', 'https:'].includes(new URL(u).protocol)
      } catch {
        return false
      }
    },
    { message: 'URL must use http or https' }
  )

// The shared shape of the two attach routes (POST /api/tags/apply and
// POST /api/notes): caseId + url identify the Capture to attach to, and the
// remaining fields are the optional auto-capture payload — the same multipart
// shape POST /api/captures takes (R2), minus `source` (an attach capture is
// always operator-witnessed) and with `mhtml` optional: absent means "attach
// only", and the route refuses rather than acquiring bytes some other way.
const ExtensionAttachBaseSchema = z.object({
  caseId: z.string().min(1),
  url: HttpUrlField,
  title: z.string().optional().default(''),
  ...PageTextFields,
  extensionVersion: z.string().optional().default(''),
  browserVersion: z.string().optional().default(''),
  userAgent: z.string().optional().default(''),
  httpStatus: z.coerce.number().catch(0),
  headers: HeadersFieldSchema,
  mhtml: FormFileSchema.optional(),
  screenshot: z.unknown().optional()
})

export type ExtensionAttachBase = z.infer<typeof ExtensionAttachBaseSchema>

export const ExtensionTagApplySchema = ExtensionAttachBaseSchema.extend({
  tagName: z.string().trim().min(1).max(200)
})

export type ExtensionTagApply = z.infer<typeof ExtensionTagApplySchema>

export const ExtensionNoteCreateSchema = ExtensionAttachBaseSchema.extend({
  noteTitle: z.string().optional().default(''),
  noteText: z.string().trim().min(1).max(100_000)
})

export type ExtensionNoteCreate = z.infer<typeof ExtensionNoteCreateSchema>

// POST /api/captures/lookup — a read carried as a POST on purpose: the token
// guard lets a GET through, so a GET here would answer any local process
// without a token and leak whether a case holds a URL (R23, #817).
export const UrlLookupSchema = z.object({
  caseId: z.string().min(1),
  url: HttpUrlField
})

export type UrlLookup = z.infer<typeof UrlLookupSchema>

// POST LAUNCHED_CAPTURE_ROUTE (@shared/launchedCompanion). `targetId` is the browser's own name for
// the tab, which the extension and the app's debugging connection share.
export const LaunchedCaptureRequestSchema = z.object({
  caseId: z.string().min(1),
  targetId: z.string().min(1).max(100),
  scrollToLoad: z.boolean()
})

export type LaunchedCaptureRequest = z.infer<typeof LaunchedCaptureRequestSchema>

/** POST /api/captures/lookup — success body. */
export interface UrlLookupResult {
  found: boolean
  /** What the url resolved to under @shared/urlCanonicalize's rules. */
  canonicalUrl: string
  capture: {
    id: string
    url: string
    title: string
    timestamp: string
    manifestIndex?: number
    format?: string
  } | null
}

/** Post-capture controls name immutable capture identity, never a latest URL match. */
export const CaptureCardSchema = z.object({
  caseId: z.string().min(1),
  captureId: z.string().min(1)
})
export const CaptureCardTagSchema = CaptureCardSchema.extend({
  tagId: z.string().min(1),
  applied: z.boolean()
})
export interface CaptureCardDetails {
  caseId: string
  captureId: string
  caseName: string
  title: string
  format: string
  hash: string
  manifestIndex: number | null
  tags: Array<{ id: string; name: string; color: string; applied: boolean }>
}

/** POST /api/tags/apply — success body. */
export interface ExtensionTagApplyResult {
  status: 'ok'
  captureId: string
  /** True when the route ingested the supplied payload rather than attaching to an existing Capture. */
  captured: boolean
  /**
   * 'none' whenever nothing was saved: on an attach to an existing Capture,
   * which acquires nothing, and on an ingest that carried no screenshot.
   */
  screenshotStatus: ScreenshotStatus
  /** Why the screenshot was dropped; absent when none was. */
  screenshotWarning?: string
  tag: { id: string; name: string }
}

/** POST /api/notes — success body. */
export interface ExtensionNoteCreateResult {
  status: 'ok'
  captureId: string
  captured: boolean
  screenshotStatus: ScreenshotStatus
  screenshotWarning?: string
  note: Note
}

// --- Capture server: the VPN warning before a popup Capture (#2060) -------

// POST /api/vpn-warning/check. A POST behind the token guard, like URL lookup: the check holds
// the network a warning was raised on until the next check that warns replaces it.
export const VpnWarningCheckRequestSchema = z.object({
  caseId: z.string().min(1)
})

// POST /api/vpn-warning/answer. `network` is the reference the check returned, sent with a mute
// so the mute applies to the network the Operator was shown. `answerId` names the answer for a
// later withdrawal; an older extension sends none.
export const VpnWarningAnswerRequestSchema = z.object({
  caseId: z.string().min(1),
  choice: z.enum(['continue', 'mute-network']),
  network: z.string().min(1).optional(),
  answerId: z.string().min(1).optional()
})

// POST /api/vpn-warning/withdraw. Takes back the answer of a press that sent nothing (#2428).
export const VpnWarningWithdrawRequestSchema = z.object({
  answerId: z.string().min(1)
})

// --- Zod → HTTP error formatting ------------------------------------------

// Maps the first Zod issue to an error string that matches the shapes the
// Chrome extension and existing tests expect. Tests assert on substrings like
// 'Invalid source', 'caseId', 'pattern', so the mapping is keyed on field path.

export function formatCaptureUploadError(err: z.core.$ZodError): string {
  const first = err.issues[0]
  if (!first) return 'Invalid request'
  const path = first.path.join('.')
  if (path === 'source') return 'Invalid source'
  if (path === 'mhtml') return 'Missing required field: mhtml (file)'
  if (path === 'url') return 'Missing required field: url'
  if (path === 'caseId') return 'Missing required field: caseId'
  return first.message || `Invalid field: ${path}`
}

export function formatSelectorCreateError(err: z.core.$ZodError): string {
  const first = err.issues[0]
  if (!first) return 'Invalid request'
  const path = first.path.join('.')
  if (path === 'caseId') return 'Missing required field: caseId'
  if (path === 'pattern') return 'Missing or empty required field: pattern'
  return first.message || `Invalid field: ${path}`
}

// One formatter for the three #392 routes: they share the base shape, and the
// lookup's two fields are a subset of it.
export function formatExtensionAttachError(err: z.core.$ZodError): string {
  const first = err.issues[0]
  if (!first) return 'Invalid request'
  const path = first.path.join('.')
  if (path === 'caseId') return 'Missing required field: caseId'
  if (path === 'url') return 'Missing or invalid required field: url'
  if (path === 'tagName') return 'Missing or empty required field: tagName'
  if (path === 'noteText') return 'Missing or empty required field: noteText'
  if (path === 'mhtml') return 'Invalid field: mhtml (file)'
  return first.message || `Invalid field: ${path}`
}

// --- Manifest entries -----------------------------------------------------

// Written as JSONL to each case directory. Every entry is a capture
// write-ahead record, a deletion record, or a timestamp anchor. The chain is
// hash-linked; verifyManifestChain uses this schema to reject entries whose
// *shape* is malformed before attempting hash recomputation, so forged but
// schema-invalid lines don't propagate as undefined fields downstream.
//
// Schema versioning (per-entry `schemaVersion`): v1 entries carry only the
// chain fields + entryHash. v2 introduces an optional per-entry `signature`
// (computed over entryHash, EXCLUDED from the canonical body — same
// immutability rule as entryHash), optional `screenshotHash`/`textHash`, and
// the `timestamp` entry type. The schema accepts `signature` on every entry
// type so legacy v1 chains round-trip unchanged; signature *creation* and
// *cryptographic verification* are out of scope here (see #117), as is
// timestamp *creation* / RFC 3161 (see #120) and screenshot/text hashing
// (see #118). v3 adds the `exhibit`, `derivation` and `renumber` entry types
// (ADR-0023) and generalizes `deletion` and `timestamp` to any Exhibit;
// `capture` entries gain only an optional `exhibitNumber` (X46). v5 adds the
// optional Egress fields on `capture` (ADR-0032), v6 the capture engine's
// optional fields and the link provenance fields (ADR-0040) on `capture`, v7
// the launched browser's values on `capture` and the Persona fields on
// `capture` and `exhibit` (ADR-0030) (below), and v8 further optional values on
// `capture` and the `timestamping` entry type (#586). Mixed-version chains are
// normal — never retro-sign legacy entries.

// Bounded integer: rejects negatives, floats, NaN, and unknown-future versions
// (e.g. a v4 entry parsed by a v3 verifier). Auto-tightens on every version bump.
// A version ABOVE the bound is not reported as a malformed shape: verify-core
// screens for it first and reports "verifier too old" (manifestChain.ts, X25).
//
// The lower bound is the entry type's own, read from manifestEntryRules.ts,
// which the writer's stamp reads too. A type with no earlier form is pinned at
// the schema that added it: the v2-only types at 2, the v3 types (ADR-0023) at
// 3, the Shared Case types at 4, `timestamping` at 8. That also makes each
// signed by construction (verify-core enforces signatures from v2 up).
function schemaVersionField(type: ManifestEntryType): z.ZodNumber {
  return z.number().int().min(earliestSchemaVersion(type)).max(MANIFEST_SCHEMA_VERSION)
}

// A Member Code as the Owner assigns it: one to three characters from
// `[A-Z0-9]`, unique within the Case (design decision 8). The prefix of every
// citation in a Shared Case, `<Member Code>-<sequence>`.
export const MEMBER_CODE_PATTERN = /^[A-Z0-9]{1,3}$/
const memberCodeField = z.string().regex(MEMBER_CODE_PATTERN)

// Corroboration-only TLS cert chain re-fetched from the origin AFTER the capture
// is stored (#123, ADR-0002). NOT bound to the captured transaction — it records
// whatever cert the origin served at `refetchedAt`, which differs from the
// capture timestamp. Anchored into the signed manifest body so chain integrity
// covers it for free. Either a chain (leaf→root, SANs pre-sorted by the producer)
// or a fail-soft error marker; OMITTED entirely when the re-fetch was not run, so
// legacy / cert-less entries keep identical entryHashes. `.strict()` so a forged
// extra field is rejected before hashing.
export const TlsCertSummarySchema = z
  .object({
    subject: z.string(),
    issuer: z.string(),
    validFrom: z.string(),
    validTo: z.string(),
    fingerprint256: z.string(),
    serialNumber: z.string(),
    subjectAltNames: z.array(z.string())
  })
  .strict()

export const TlsCertChainSchema = z
  .object({
    url: z.string(),
    refetchedAt: z.string(),
    chain: z.array(TlsCertSummarySchema)
  })
  .strict()

export const TlsCertChainErrorSchema = z
  .object({
    url: z.string(),
    refetchedAt: z.string(),
    error: z.string()
  })
  .strict()

export const TlsCertChainResultSchema = z.union([TlsCertChainSchema, TlsCertChainErrorSchema])

// The capture engine's schema-6 fields on a `capture` entry
// (docs/plans/2026-10-10-capture-engine-first-slice.md, D1 to D7). Each part
// admits only what the first slice can write, so an entry carrying a value
// nothing in the slice produces fails the parse. Every number is a
// non-negative integer and every time an ISO 8601 string, which keeps
// canonicalStringify and the runbook's jq recipe producing the same
// bytes (canonicalJson.ts). Every object is `.strict()`, so a key this build
// does not know is refused too.
const nonNegativeIntField = z.number().int().nonnegative()
// Lower-case SHA-256 hex, the form `digest('hex')` writes. The package verifier
// builds a file name from it, so it is never more than hex digits.
const sha256HexField = z.string().regex(/^[0-9a-f]{64}$/)
const isoTimeField = z.iso.datetime()

// Each absent part admits the schema-6 reasons and the schema-7 reasons a
// launched browser can write for that part (types.ts). The screenshot's absent
// form is schema 8, with its own reasons (types.ts).
const TransactionRecordAbsentSchema = z
  .object({ present: z.literal(false), reason: z.enum(TRANSACTION_RECORD_ABSENCE_REASONS) })
  .strict()

const PdfAbsentSchema = z
  .object({ present: z.literal(false), reason: z.enum(PDF_ABSENCE_REASONS) })
  .strict()

const ScreenshotAbsentSchema = z
  .object({ present: z.literal(false), reason: z.enum(SCREENSHOT_ABSENCE_REASONS) })
  .strict()

// The present Transaction Record part. Its last three members are schema 7 and
// optional, so every part written at 6 keeps its shape: the exchanges a
// service worker served, the requests whose body a launched browser withheld
// (ADR-0051), and that the HTTP cache was disabled on the recorded targets
// (decision D6). The flag admits only `true`, the one value a writer sets.
const TransactionRecordInventorySchema = z.discriminatedUnion('present', [
  TransactionRecordAbsentSchema,
  z
    .object({
      present: z.literal(true),
      exchanges: nonNegativeIntField,
      cached: nonNegativeIntField,
      cancelled: nonNegativeIntField,
      failed: nonNegativeIntField,
      inFlight: nonNegativeIntField,
      finishedWithoutResponse: nonNegativeIntField,
      bodiesOmitted: nonNegativeIntField,
      incompleteRequestBodies: nonNegativeIntField,
      webSockets: nonNegativeIntField,
      recordedTargets: nonNegativeIntField,
      unrecordedTargets: nonNegativeIntField,
      replacedHeaders: z.array(z.enum(CREDENTIAL_HEADER_NAMES)),
      budget: z
        .object({ totalBytes: nonNegativeIntField, resourceBytes: nonNegativeIntField })
        .strict(),
      servedByServiceWorker: nonNegativeIntField.optional(),
      requestBodiesWithheld: nonNegativeIntField.optional(),
      httpCacheDisabled: z.literal(true).optional()
    })
    .strict()
])

// The images offered as sets that the page displayed and the render pinned to
// their displayed source before the screenshot and the save, and how many of
// those were still loading, or had failed to load, just before the save
// (#1843, ADR-0055). Images still loading or failed before the pin are in
// neither. A pinned image counts in both or only the first, so a second count
// above the first contradicts itself.
const MhtmlInventorySchema = z
  .object({
    present: z.literal(true),
    pinnedImages: nonNegativeIntField,
    pinnedImagesNotLoaded: nonNegativeIntField
  })
  .strict()
  .refine((mhtml) => mhtml.pinnedImagesNotLoaded <= mhtml.pinnedImages, {
    message: '`pinnedImagesNotLoaded` cannot exceed `pinnedImages`',
    path: ['pinnedImagesNotLoaded']
  })

// MHTML has no absent form (D4 gives the reason). The screenshot gained one at
// schema 8, because a `companion` Capture keeps its MHTML when the screenshot
// fails or the setting turns it off (the Companion design, D8).
export const CaptureInventorySchema = z
  .object({
    mhtml: MhtmlInventorySchema,
    transactionRecord: TransactionRecordInventorySchema,
    screenshot: z.discriminatedUnion('present', [
      ScreenshotAbsentSchema,
      z
        .object({
          present: z.literal(true),
          scaled: z.boolean(),
          truncated: z.boolean(),
          trimmed: z.boolean(),
          contentWidth: nonNegativeIntField,
          contentHeight: nonNegativeIntField,
          width: nonNegativeIntField,
          height: nonNegativeIntField,
          // Schema 9 (#2952): the picture shows the Selector highlights. Omitted when it does not.
          highlights: z.literal(true).optional()
        })
        .strict()
    ]),
    pdf: z.discriminatedUnion('present', [
      PdfAbsentSchema,
      z.object({ present: z.literal(true), afterCollection: z.literal(true) }).strict()
    ])
  })
  .strict()

export type CaptureInventory = z.infer<typeof CaptureInventorySchema>

// `requested: false` is schema 8: a `companion` Capture taken without the
// scrolling menu item records the phase as not requested (the Companion
// design, D9).
export const ScrollToLoadRecordSchema = z
  .object({
    requested: z.boolean(),
    ran: z.boolean(),
    outcome: z.enum(SCROLL_TO_LOAD_OUTCOMES).optional(),
    endHeight: nonNegativeIntField.optional(),
    scrollLockLifted: z.boolean()
  })
  .strict()
  // A phase that never ran has no end and read no height (D5).
  .refine(
    (record) => record.ran || (record.outcome === undefined && record.endHeight === undefined),
    {
      message: '`outcome` and `endHeight` require `ran` to be true',
      path: ['ran']
    }
  )
  // A phase nobody asked for did not run (D9).
  .refine((record) => record.requested || !record.ran, {
    message: '`ran` requires `requested` to be true',
    path: ['ran']
  })
  // It lifted no scroll lock either, under any Capture Method (maintainer
  // ruling on #2470, 2026-12-27). A requested phase that did not run may
  // still record a lifted lock.
  .refine((record) => record.requested || !record.scrollLockLifted, {
    message: '`scrollLockLifted` requires `requested` to be true',
    path: ['scrollLockLifted']
  })

export type ScrollToLoadRecord = z.infer<typeof ScrollToLoadRecordSchema>

// The main document response's `securityDetails`, as the browser reported it,
// without `certificateId` and with its times converted to ISO 8601.
// `keyExchange` admits the empty string, which CDP reports "if not applicable":
// a verifier refusing it could not be recalled.
export const BoundTlsSchema = z
  .object({
    protocol: z.string(),
    keyExchange: z.string(),
    keyExchangeGroup: z.string().optional(),
    cipher: z.string(),
    mac: z.string().optional(),
    subjectName: z.string(),
    sanList: z.array(z.string()),
    issuer: z.string(),
    validFrom: isoTimeField,
    validTo: isoTimeField,
    signedCertificateTimestampList: z.array(
      z
        .object({
          status: z.string(),
          origin: z.string(),
          logDescription: z.string(),
          logId: z.string(),
          timestamp: isoTimeField,
          hashAlgorithm: z.string(),
          signatureAlgorithm: z.string(),
          signatureData: z.string()
        })
        .strict()
    ),
    certificateTransparencyCompliance: z.enum(CERTIFICATE_TRANSPARENCY_COMPLIANCES),
    serverSignatureAlgorithm: nonNegativeIntField.optional(),
    encryptedClientHello: z.boolean()
  })
  .strict()

export type BoundTls = z.infer<typeof BoundTlsSchema>

// The Persona fields (#1498, ADR-0030 as amended on 2026-10-31), schema 7, on
// `capture` and `exhibit` entries: the Persona whose session or browser profile
// Birdbrain used, and its label frozen at acquisition. Both are non-empty: the
// id is a row id, and a label is refused empty when a Persona is created or
// renamed. A label names a Persona, so a label without an id contradicts
// itself, the rule `egressLabel` follows; the exhibit's `origin` is not
// checked against them, because a verifier's vocabulary must not decide
// whether a chain verifies.
const personaIdField = z.string().min(1)
const personaLabelField = z.string().min(1)

type PersonaFields = { personaId?: unknown; personaLabel?: unknown }

const personaLabelNeedsId = {
  check: (entry: PersonaFields): boolean =>
    entry.personaLabel === undefined || entry.personaId !== undefined,
  issue: { message: '`personaLabel` requires `personaId`', path: ['personaLabel'] }
}

// The rules for a field or value a later schema added to an entry type. Each
// is the reader's half of a rule the writer's stamp reads from the same file,
// so its version and field names are stated once. A rule added there needs a
// refine here; tests/shared/manifestEntryRules.test.ts fails for one without.
// A refine below keeps the place it had among the other refines, because the
// order of the refines is the order of the refusals.
const CAPTURE_RULES = FIELD_RULES.capture
const TIMESTAMP_RULES = FIELD_RULES.timestamp
const EXHIBIT_RULES = FIELD_RULES.exhibit

const ManifestCaptureEntrySchema = z
  .object({
    type: z.literal('capture'),
    captureId: z.string(),
    caseId: z.string(),
    url: z.string(),
    timestamp: z.string(),
    contentHash: z.string(),
    screenshotHash: z.string().optional(),
    textHash: z.string().optional(),
    headers: z.record(z.string(), z.string()).optional(),
    // Transaction provenance (R7, #797). `httpStatus` is the status the
    // acquiring path recorded for the stored response; `finalUrl` is the URL
    // the stored bytes were served from, written only by a path that resolved
    // one AND saw it differ from the URL that was requested — its presence is
    // the entry's statement that a redirect took the capture somewhere other
    // than where it was aimed. Both optional and OMITTED (never 0 / '' / null)
    // when unknown, so every entry written before R7 keeps its canonical body
    // and therefore its chain hash. The status range is HTTP's own (RFC 9110
    // §15); a value outside it is not a status and is never written.
    httpStatus: z.number().int().min(100).max(599).optional(),
    finalUrl: z.string().min(1).optional(),
    tls: TlsCertChainResultSchema.optional(),
    method: z.enum(CAPTURE_METHODS).optional(),
    // An empty recapture link reads as no link (see hasRecaptureLink). The
    // duplicate pair is never '': an empty half names no Capture and no time,
    // so the method rules below would read it as present (#1000).
    supersedesCaptureId: z.string().optional(),
    // Duplication provenance (#827), carried by entries whose method is
    // 'duplicate': the capture whose bytes were copied, and when the copy was
    // made. Both optional and omitted from every other entry, so legacy and
    // ordinary capture bodies — and their chain hashes — are unchanged.
    duplicateOfCaptureId: z.string().min(1).optional(),
    duplicatedAt: z.string().min(1).optional(),
    consentSuppression: z.enum(CONSENT_SUPPRESSIONS).optional(),
    // The Capture's Exhibit Number, recorded on the entry that anchors its
    // bytes (X18, X46). Optional because entries written before X46 carry
    // none: their Captures are numbered by the one-time `renumber` entry.
    // Schema 3 is amended in place rather than bumped, so this is a schema-3
    // field, and never `.default()` (ManifestEntrySchema says why).
    exhibitNumber: z.number().int().positive().optional(),
    // The Egress the render was sent through (ADR-0032, #1694), schema-5
    // fields. Each is OMITTED when absent, never '' or null, so every entry
    // written without them keeps its canonical body and chain hash. No
    // `egressKind` means the page was not sent through an Egress. `egressLabel`
    // is the Operator's own name for the Egress; `userAgent` is the string the
    // render sent; `tlsSkipped` says the TLS Cert Chain re-fetch did not run
    // because the Egress was not Direct. What they record is what Birdbrain
    // asked the browser to do, not which address the target saw.
    egressKind: z.enum(EGRESS_KINDS, { error: "`egressKind` must be 'proxy' or 'tor'" }).optional(),
    egressLabel: z.string().min(1).optional(),
    userAgent: z.string().min(1).optional(),
    tlsSkipped: z.enum(TLS_REFETCH_SKIPS).optional(),
    // The capture engine's fields (schema 6), described at their schemas
    // above. Each is OMITTED when absent, never null, so every entry written
    // without them keeps its canonical body and chain hash. `transactionRecordHash`
    // and `pdfHash` anchor the two files as `screenshotHash` anchors the
    // screenshot. `boundTls` sits beside `tls`, never inside it: it is the
    // browser's report on the connection that served the main document, and
    // `tls` is a re-fetch made after the capture was stored.
    inventory: CaptureInventorySchema.optional(),
    scrollToLoad: ScrollToLoadRecordSchema.optional(),
    transactionRecordHash: sha256HexField.optional(),
    boundTls: BoundTlsSchema.optional(),
    boundTlsAbsent: z.enum(BOUND_TLS_ABSENCES).optional(),
    pdfHash: sha256HexField.optional(),
    // Link Capture provenance (ADR-0040), schema-6 fields: the Capture whose
    // stored page held the link, that Capture's Content Hash, and the link's
    // address, which `url` does not keep when a redirect intervened. OMITTED
    // when absent, so an entry without them keeps its canonical body.
    linkedFromCaptureId: z.string().min(1).optional(),
    linkedFromContentHash: sha256HexField.optional(),
    linkHref: z.string().min(1).optional(),
    // The launched browser's fields (schema 7, decision D12 of
    // docs/specs/2026-10-10-capture-engine-launched-browser-design.md):
    // `browserProduct` and `browserVersion` are the two halves of the
    // `product` string `Browser.getVersion` reports, and `browserFamily` the
    // product the engine launched. `passiveRule` is which rule took a
    // `launched-passive` Capture; no Selector id, name or pattern goes on the
    // entry. OMITTED when absent, so an entry without them keeps its body.
    browserProduct: z.string().min(1).optional(),
    browserVersion: z.string().min(1).optional(),
    browserFamily: z.enum(BROWSER_FAMILIES).optional(),
    passiveRule: z.enum(PASSIVE_CAPTURE_RULES).optional(),
    // How the engine connected to the browser (schema 8, ADR-0034 as amended
    // on 2026-12-01): `pipe` or `port`. OMITTED when absent, so an entry
    // without it keeps its body.
    browserConnection: z.enum(BROWSER_CONNECTIONS).optional(),
    // The capture time the extension claims, as it sent it (schema 8, #931).
    // A claim, not a time this app vouches for, so its form is not checked:
    // refusing an odd one would report a genuine entry as broken. No build
    // writes it yet (#2704). OMITTED when absent, so an entry without it
    // keeps its body.
    claimedTimestamp: z.string().min(1).optional(),
    personaId: personaIdField.optional(),
    personaLabel: personaLabelField.optional(),
    sizeBytes: z.number(),
    operatorId: z.string(),
    operatorName: z.string(),
    toolVersion: z.string(),
    index: z.number().int().nonnegative(),
    prevHash: z.string(),
    schemaVersion: schemaVersionField('capture'),
    signature: z.string().optional(),
    entryHash: z.string()
  })
  .strict()
  // A schema-2 reader's strict capture shape has no `exhibitNumber`, so an
  // entry carrying one below version 3 would read there as a broken chain
  // rather than "verifier too old" (X25). The same rule `subject` and
  // `memberCode` follow.
  .refine(...readerGate(CAPTURE_RULES.exhibitNumber))
  // The same rule for the Egress fields: a schema-4 reader's strict capture
  // shape has none of them, so it meets them as "verifier too old" only under
  // a stamp of 5.
  .refine(...readerGate(CAPTURE_RULES.egress))
  // A label names an Egress, so a label without a kind contradicts itself.
  // `tlsSkipped` deliberately needs no kind: an extension capture's page loads
  // in the Operator's own browser, not through the Egress, while its re-fetch
  // is still skipped (ADR-0032). A distributed verifier cannot be recalled, so
  // it must not refuse that shape before the writer (#1695) settles it.
  .refine((entry) => entry.egressLabel === undefined || entry.egressKind !== undefined, {
    message: '`egressLabel` requires `egressKind`',
    path: ['egressLabel']
  })
  .refine((entry) => entry.tlsSkipped === undefined || entry.tls === undefined, {
    message: '`tlsSkipped` and `tls` cannot both be present',
    path: ['tlsSkipped']
  })
  // The same rule for the capture engine's fields: a schema-5 reader's strict
  // capture shape has none of them.
  .refine(...readerGate(CAPTURE_RULES.captureEngine))
  // The shapes across the capture engine's fields that contradict themselves;
  // the MHTML counts and the Scroll-to-load record carry refines of their own.
  // A released verifier cannot be recalled, so no other rule is added: none
  // ties a capture engine field to a Capture Method, except the scroll lock of
  // a `companion` Capture, which a maintainer ruling adds below. The recapture
  // and duplicate links are tied to theirs, at the end of this schema, which
  // says why that is safe.
  .refine(
    (entry) =>
      (entry.transactionRecordHash !== undefined) ===
      (entry.inventory?.transactionRecord.present === true),
    {
      message:
        '`transactionRecordHash` requires `inventory`, and is present exactly when ' +
        '`inventory.transactionRecord.present` is true',
      path: ['transactionRecordHash']
    }
  )
  .refine((entry) => (entry.pdfHash !== undefined) === (entry.inventory?.pdf.present === true), {
    message:
      '`pdfHash` requires `inventory`, and is present exactly when `inventory.pdf.present` is true',
    path: ['pdfHash']
  })
  // `screenshotHash` is present exactly when `inventory.screenshot.present` is
  // true (the Companion design, D17). One refine for each direction, so a
  // present screenshot without its hash keeps the message it had before the
  // screenshot could be absent.
  .refine(
    (entry) => entry.inventory?.screenshot.present !== true || entry.screenshotHash !== undefined,
    { message: '`inventory` requires `screenshotHash`', path: ['screenshotHash'] }
  )
  .refine(
    (entry) => entry.inventory?.screenshot.present !== false || entry.screenshotHash === undefined,
    {
      message: '`screenshotHash` requires `inventory.screenshot.present` to be true',
      path: ['screenshotHash']
    }
  )
  .refine((entry) => entry.boundTls === undefined || entry.boundTlsAbsent === undefined, {
    message: '`boundTls` and `boundTlsAbsent` cannot both be present',
    path: ['boundTlsAbsent']
  })
  // The same version rule for the link provenance fields (ADR-0040).
  .refine(...readerGate(CAPTURE_RULES.linkProvenance))
  // All three or none: an id without the hash loses the binding to the
  // source's bytes, and a hash without the address loses what was linked.
  .refine((entry) => [0, 3].includes(carriedFieldCount(CAPTURE_RULES.linkProvenance, entry)), {
    message:
      '`linkedFromCaptureId`, `linkedFromContentHash` and `linkHref` must be present together',
    path: ['linkedFromCaptureId']
  })
  // The same version rule for the launched browser's values, the two Capture
  // Methods and the stage-2 inventory values included: a schema-6 reader's
  // strict capture shape has none of them. No refine ties a value to a
  // Capture Method, as for the capture engine's fields, because a Duplicate
  // re-anchors its source's facts under its own method.
  .refine(...readerGate(CAPTURE_RULES.launchedBrowser))
  // A version names nothing without its product, the rule `egressLabel`
  // follows. A product without a version does not contradict itself, so it is
  // admitted (first-slice D2). The family is the engine's own fact and stands
  // apart.
  .refine((entry) => entry.browserVersion === undefined || entry.browserProduct !== undefined, {
    message: '`browserVersion` requires `browserProduct`',
    path: ['browserVersion']
  })
  // A passive rule on any other method contradicts itself (maintainer ruling,
  // 2026-10-31); a Duplicate re-anchors its source's rule under its own method.
  .refine(
    (entry) =>
      entry.passiveRule === undefined ||
      entry.method === 'launched-passive' ||
      entry.method === 'duplicate',
    {
      message: '`passiveRule` requires method `launched-passive` or `duplicate`',
      path: ['passiveRule']
    }
  )
  // The same version rule for the browser connection: a schema-7 reader's
  // strict capture shape has no `browserConnection`. No refine ties it to a
  // Capture Method, for the reason the launched browser's values give.
  .refine(...readerGate(CAPTURE_RULES.browserConnection))
  // The same version rule for the claimed time: a schema-7 reader's strict
  // capture shape has no `claimedTimestamp`.
  .refine(...readerGate(CAPTURE_RULES.claimedTime))
  // The same version rule for the companion values: a schema-7 reader's strict
  // capture shape has neither the method nor the two absent forms.
  .refine(...readerGate(CAPTURE_RULES.companion))
  // The same version rule for a screenshot with highlights: a schema-8 reader's
  // strict screenshot part has no `highlights`.
  .refine(...readerGate(CAPTURE_RULES.highlights))
  // A `companion` Capture never lifts the scroll lock (the Companion design,
  // D9), so a record saying it did is refused, whether or not the phase was
  // requested (maintainer ruling on #2378, 2026-12-09).
  .refine(
    (entry) => entry.method !== 'companion' || entry.scrollToLoad?.scrollLockLifted !== true,
    {
      message: 'method `companion` requires `scrollToLoad.scrollLockLifted` to be false',
      path: ['scrollToLoad', 'scrollLockLifted']
    }
  )
  .refine(...readerGate(CAPTURE_RULES.persona))
  .refine(personaLabelNeedsId.check, personaLabelNeedsId.issue)
  // The recapture and duplicate links name the method that makes them (#1000),
  // at every schema version. They are ungated because no release writes a
  // refused shape on any path it takes on its own (the survey and tag check in
  // pull request 2180). The one shape a release could sign through a
  // hand-typed console call, an empty recapture link, reads as no link and
  // still verifies. A background Capture without a link is a first-time one
  // (Add URLs, a Link Capture) and is not refused.
  .refine((entry) => !hasRecaptureLink(entry) || entry.method === 'background', {
    message: '`supersedesCaptureId` requires method `background`',
    path: ['supersedesCaptureId']
  })
  .refine((entry) => duplicateFieldCount(entry) === 0 || entry.method === 'duplicate', {
    message: '`duplicateOfCaptureId` and `duplicatedAt` require method `duplicate`',
    path: ['method']
  })
  .refine((entry) => duplicateFieldCount(entry) !== 1, {
    message: '`duplicateOfCaptureId` and `duplicatedAt` must be present together',
    path: ['duplicateOfCaptureId']
  })
  .refine((entry) => entry.method !== 'duplicate' || duplicateFieldCount(entry) !== 0, {
    message: 'method `duplicate` requires `duplicateOfCaptureId` and `duplicatedAt`',
    path: ['duplicateOfCaptureId']
  })

// v1.0.1-beta.12 to beta.26 signed `supersedesCaptureId: ''` when a console
// call handed the recapture queue one, so '' is no link rather than a refusal.
function hasRecaptureLink(entry: { supersedesCaptureId?: string }): boolean {
  return entry.supersedesCaptureId !== undefined && entry.supersedesCaptureId !== ''
}

function duplicateFieldCount(entry: {
  duplicateOfCaptureId?: unknown
  duplicatedAt?: unknown
}): number {
  const { duplicateOfCaptureId, duplicatedAt } = entry
  return [duplicateOfCaptureId, duplicatedAt].filter((field) => field !== undefined).length
}

// Deletion of an anchored Exhibit. `captureId` and `contentHash` accept ANY
// Exhibit id and Content Hash from schema v3 on, not only a Capture's
// (ADR-0023, X29) — a Capture is one kind of Exhibit and its Exhibit id IS its
// capture id, so the field keeps its name: renaming it would fork the shape and
// break the canonical bodies (and therefore the chain hashes) of every deletion
// entry already written.
const ManifestDeletionEntrySchema = z
  .object({
    type: z.literal('deletion'),
    captureId: z.string(),
    caseId: z.string(),
    timestamp: z.string(),
    contentHash: z.string(),
    operatorId: z.string(),
    operatorName: z.string(),
    toolVersion: z.string(),
    reason: z.string().optional(),
    index: z.number().int().nonnegative(),
    prevHash: z.string(),
    schemaVersion: schemaVersionField('deletion'),
    signature: z.string().optional(),
    entryHash: z.string()
  })
  .strict()

// Append-only timestamp anchor introduced in schema v2. References an anchored
// entry's contentHash; the trusted-time token (RFC 3161) is attached later by
// #120 — this schema only lets the entry round-trip and keep the chain valid.
// From v3 the referenced hash is ANY Exhibit's Content Hash, not only a
// Capture's (ADR-0023, X26): committing an Exhibit runs the same RFC 3161 path
// as ingesting a Capture, so Trusted Time is uniform across kinds. The field
// keeps its `captureContentHash` name for the same hash-stability reason as the
// deletion entry above.
const ManifestTimestampEntrySchema = z
  .object({
    type: z.literal('timestamp'),
    caseId: z.string(),
    captureContentHash: z.string(),
    // What the stamped hash is (schema 4). `content` binds an Exhibit's Content
    // Hash, the only form before Shared Cases; `entry` binds a Manifest Entry's
    // Entry Hash, written for a `merge` entry on receipt (design decision 15).
    // A reader takes it over any earlier entry, as a chain anchor (#586).
    // OMITTED when `content`, never written as such, so every schema-2 and
    // schema-3 token keeps its canonical body and chain hash. A reader treats
    // absence as `content`.
    subject: z.enum(['content', 'entry']).optional(),
    timestamp: z.string(),
    tsaToken: z.string().optional(),
    operatorId: z.string(),
    operatorName: z.string(),
    toolVersion: z.string(),
    index: z.number().int().nonnegative(),
    prevHash: z.string(),
    schemaVersion: schemaVersionField('timestamp'),
    signature: z.string().optional(),
    entryHash: z.string()
  })
  .strict()
  // A schema-3 reader's strict timestamp shape has no `subject`, so an entry
  // carrying one below version 4 would read there as a broken chain rather
  // than "verifier too old" (ADR-0023, X25). Refused here for the same reason.
  .refine(...readerGate(TIMESTAMP_RULES.subject))

// Signed audit record of an evidence-package export (#124). schemaVersion is
// pinned >=2 so the entry MUST carry a signature, matching the timestamp entry.
// `packageHash` is computed over evidence.json's artifact list by the recipe
// owned by packageHash() in src/shared/verify/packageHash.ts.
// `verificationResult` is a fixed integer+boolean shape so it serializes
// canonically and stays stable under hashing+signing.
const ManifestExportVerificationResultSchema = z
  .object({
    overallValid: z.boolean(),
    captureCount: z.number().int().nonnegative(),
    verifiedCount: z.number().int().nonnegative(),
    tamperedCount: z.number().int().nonnegative(),
    missingCount: z.number().int().nonnegative()
  })
  .strict()

const ManifestExportEntrySchema = z
  .object({
    type: z.literal('export'),
    caseId: z.string(),
    timestamp: z.string(),
    operatorId: z.string(),
    operatorName: z.string(),
    toolVersion: z.string(),
    packageHash: z.string(),
    verificationResult: ManifestExportVerificationResultSchema,
    // Selection scope (#398, ADR-0009). Present-means-selection: a case-scoped
    // export OMITS both keys (never null/''/[]), so legacy and case-scoped
    // entries keep identical canonical bodies and chain hashes. Both MUST stay
    // `.optional()` with NO `.default()`: a required key makes every legacy
    // export entry fail this .strict() schema ('Invalid entry shape'), and a
    // default reaches readers unhashed (ManifestEntrySchema says why) and
    // breaks every export-entry.json without the key, whose check re-hashes
    // the parsed output ('export-entry.json entry hash mismatch').
    scope: z.literal('selection').optional(),
    captureIds: z.array(z.string()).optional(),
    // Export class (#399, ADR-0010). Present-means-working-copy: an evidence
    // export OMITS the key — never null, never 'evidence' — under the same
    // omit-when-absent discipline as `scope` above, and for the same reasons
    // it must stay `.optional()` with NO `.default()`.
    exportClass: z.literal('working-copy').optional(),
    index: z.number().int().nonnegative(),
    prevHash: z.string(),
    schemaVersion: schemaVersionField('export'),
    signature: z.string().optional(),
    entryHash: z.string()
  })
  .strict()

export const ArchiveVerificationResultSchema = z
  .object({
    overallValid: z.boolean(),
    chainValid: z.boolean(),
    chainReason: z.string().optional(),
    artifactCount: z.number().int().nonnegative(),
    artifactFailureCount: z.number().int().nonnegative(),
    captureCount: z.number().int().nonnegative(),
    captureHashFailureCount: z.number().int().nonnegative()
  })
  .strict()

// Signed audit record of a case-archive export (.birdbrain). `packageHash` is
// computed over package.json's artifact list by the recipe owned by
// packageHash() in src/shared/verify/packageHash.ts.
const ManifestArchiveExportEntrySchema = z
  .object({
    type: z.literal('archive-export'),
    caseId: z.string(),
    timestamp: z.string(),
    operatorId: z.string(),
    operatorName: z.string(),
    toolVersion: z.string(),
    packageHash: z.string(),
    index: z.number().int().nonnegative(),
    prevHash: z.string(),
    schemaVersion: schemaVersionField('archive-export'),
    signature: z.string().optional(),
    entryHash: z.string()
  })
  .strict()

// Signed genesis-of-custody record appended when a case archive is imported.
// Continues the source chain (prevHash = source head). sourcePublicKeyPem is
// the key that signed every entry BEFORE this one (back to the previous import
// boundary) — verify-core switches keys at these entries.
const ManifestImportEntrySchema = z
  .object({
    type: z.literal('import'),
    caseId: z.string(),
    sourceCaseId: z.string(),
    sourceInstallationId: z.string(),
    sourcePublicKeyPem: z.string(),
    packageHash: z.string(),
    idMapSha256: z.string(),
    verificationResult: ArchiveVerificationResultSchema,
    timestamp: z.string(),
    operatorId: z.string(),
    operatorName: z.string(),
    toolVersion: z.string(),
    index: z.number().int().nonnegative(),
    prevHash: z.string(),
    schemaVersion: schemaVersionField('import'),
    signature: z.string().optional(),
    entryHash: z.string()
  })
  .strict()

// --- Schema v3: Exhibits (ADR-0023) ---------------------------------------
//
// An Exhibit is the unit of evidence and a Capture is one kind of Exhibit, so
// `capture` entries keep their shape (X24) — `textHash` and `screenshotHash`
// included, with only the optional `exhibitNumber` added by X46 — and this
// entry anchors every Exhibit that is NOT a Capture.
//
// `kind` and `origin` are open strings, deliberately NOT enums. A verifier's
// vocabulary must not decide whether a chain verifies: an entry naming a kind
// this build has never heard of is an entry from a newer writer, and rejecting
// its shape would report a valid chain as broken — the false accusation X25
// exists to prevent. The hash and signature cover the string either way, so
// integrity is unaffected. The writer's vocabulary is fixed at commit-time by
// the app (X43), not here.
const ManifestExhibitEntrySchema = z
  .object({
    type: z.literal('exhibit'),
    exhibitId: z.string(),
    caseId: z.string(),
    kind: z.string().min(1),
    origin: z.string().min(1),
    name: z.string(),
    // Sequential integer assigned at commit and never reused (X18). Recorded
    // here so a citation ("Exhibit 7") is verifiable from the chain. In a
    // Shared Case the sequence is per member and the citation is
    // `<memberCode>-<exhibitNumber>`.
    exhibitNumber: z.number().int().positive(),
    // The Member Code of the member that committed this Exhibit (schema 4).
    // OMITTED means "the chain's own writer", whose code the Owner's
    // `member-add` for that writer carries — which keeps every schema-3 entry
    // valid and gives a single-member Case the same rule as a shared one. Never
    // `.default()` (ManifestEntrySchema says why).
    memberCode: memberCodeField.optional(),
    // The Persona fields (schema 7), described at the capture entry above.
    personaId: personaIdField.optional(),
    personaLabel: personaLabelField.optional(),
    // Storage-root-relative path of the stored bytes (`{caseId}/...`), the
    // same form `derivation.outputPath` and the `exhibits` row record.
    path: z.string(),
    contentHash: z.string(),
    sizeBytes: z.number(),
    timestamp: z.string(),
    operatorId: z.string(),
    operatorName: z.string(),
    toolVersion: z.string(),
    index: z.number().int().nonnegative(),
    prevHash: z.string(),
    schemaVersion: schemaVersionField('exhibit'),
    signature: z.string().optional(),
    entryHash: z.string()
  })
  .strict()
  // Same rule as `subject` on a timestamp: a schema-3 reader has no
  // `memberCode`, so the field is only ever valid on an entry stamped 4.
  .refine(...readerGate(EXHIBIT_RULES.memberCode))
  .refine(...readerGate(EXHIBIT_RULES.persona))
  .refine(personaLabelNeedsId.check, personaLabelNeedsId.issue)

// The parameters that determined a derivation's output bytes (#1319); a
// thumbnail's are `ThumbnailParameters` in thumbnails.ts. One flat map for
// every derivation rather than keys per derivation, and open keys for the
// reason `kind` is an open string: a parameter this build has not heard of is
// from a newer writer. Keys are ASCII names and numbers integers because
// canonicalStringify's hash relies on both (canonicalJson.ts).
const DerivationParametersSchema = z.record(
  z.string().regex(/^[A-Za-z][A-Za-z0-9]*$/),
  z.union([z.string(), z.number().int()])
)

export type DerivationParameters = z.infer<typeof DerivationParametersSchema>

// One Derived File computed from an Exhibit (X17): extracted text, a thumbnail,
// a PDF metadata sidecar, an enrichment transform's output (`transform:<name>`,
// X42). A Manifest Entry cannot be amended once written, so a derivation that
// runs after its parent's ingest has nowhere in the parent's entry to be
// anchored and gets its own entry — which is also what makes one shape cover
// derivations computed at ingest and years later alike.
const ManifestDerivationEntrySchema = z
  .object({
    type: z.literal('derivation'),
    caseId: z.string(),
    // The Exhibit this was computed from, bound by BOTH its id and the Content
    // Hash the derivation ran over: the id alone would not say which bytes.
    parentExhibitId: z.string(),
    parentContentHash: z.string(),
    // Open string for the same reason `kind` is (see above).
    derivation: z.string().min(1),
    // Version of the tool that produced the output — the app's own version when
    // the derivation is computed in-app, an external tool's when it is not
    // (X23). Distinct from the entry-wide `toolVersion`, which always records
    // the Birdbrain build that wrote the entry.
    derivationToolVersion: z.string(),
    // OMITTED on entries written before #1319, which recorded none. Schema 3
    // is amended in place rather than bumped, as X46 amended `capture`, and
    // never `.default()` (ManifestEntrySchema says why).
    derivationParameters: DerivationParametersSchema.optional(),
    outputHash: z.string(),
    outputPath: z.string(),
    timestamp: z.string(),
    operatorId: z.string(),
    operatorName: z.string(),
    toolVersion: z.string(),
    index: z.number().int().nonnegative(),
    prevHash: z.string(),
    schemaVersion: schemaVersionField('derivation'),
    signature: z.string().optional(),
    entryHash: z.string()
  })
  .strict()

// One assignment in the one-time renumber (X18). `manifestIndex` present means
// the Capture is anchored by the entry at that index; OMITTED means it has no
// Manifest Entry at all — a pre-v11 `html` Capture, numbered after every
// anchored Capture in capture order (X41). Present-means-anchored keeps the
// unanchored case explicit in the chain: the number is a citation aid there and
// never an anchoring claim.
const ManifestRenumberAssignmentSchema = z
  .object({
    exhibitId: z.string(),
    exhibitNumber: z.number().int().positive(),
    manifestIndex: z.number().int().nonnegative().optional()
  })
  .strict()

// The one-time assignment of Exhibit Numbers to Captures that predate them
// (X18). Written once per Case by the migration, so the assignment is itself in
// the chain and a citation cannot be re-derived differently later.
const ManifestRenumberEntrySchema = z
  .object({
    type: z.literal('renumber'),
    caseId: z.string(),
    assignments: z.array(ManifestRenumberAssignmentSchema),
    timestamp: z.string(),
    operatorId: z.string(),
    operatorName: z.string(),
    toolVersion: z.string(),
    index: z.number().int().nonnegative(),
    prevHash: z.string(),
    schemaVersion: schemaVersionField('renumber'),
    signature: z.string().optional(),
    entryHash: z.string()
  })
  .strict()

// --- Schema v4: Shared Cases -----------------------------------------------
//
// A Shared Case is a set of member chains, one per installation, plus `merge`
// entries that name other members' heads
// (docs/specs/2026-09-19-collaborative-cases-design.md). Membership is written
// by the Owner alone; verify-core builds the roster from the Owner's chain and
// verifies each remote chain under the key its `member-add` carries
// (`verifySharedCase`). Every type here is `.strict()` and pinned at 4.

// One member joining the Case. The first one, written when the Case becomes
// shared, names the Owner itself and fixes the Owner's Member Code. `nodeId` is
// the transport identity a stolen invite cannot replay without the signing key.
const ManifestMemberAddEntrySchema = z
  .object({
    type: z.literal('member-add'),
    caseId: z.string(),
    memberInstallationId: z.string().min(1),
    memberPublicKeyPem: z.string().min(1),
    memberCode: memberCodeField,
    memberOperatorName: z.string(),
    nodeId: z.string(),
    role: z.enum(['owner', 'member']),
    timestamp: z.string(),
    operatorId: z.string(),
    operatorName: z.string(),
    toolVersion: z.string(),
    index: z.number().int().nonnegative(),
    prevHash: z.string(),
    schemaVersion: schemaVersionField('member-add'),
    signature: z.string().optional(),
    entryHash: z.string()
  })
  .strict()

// The Owner ending a member's participation. Entries of that member the Owner
// had not merged before this one are reported by verification, not accepted.
const ManifestMemberRevokeEntrySchema = z
  .object({
    type: z.literal('member-revoke'),
    caseId: z.string(),
    memberInstallationId: z.string().min(1),
    timestamp: z.string(),
    operatorId: z.string(),
    operatorName: z.string(),
    toolVersion: z.string(),
    index: z.number().int().nonnegative(),
    prevHash: z.string(),
    schemaVersion: schemaVersionField('member-revoke'),
    signature: z.string().optional(),
    entryHash: z.string()
  })
  .strict()

// One remote chain state a sync session brought in: the head the receiver now
// holds for that member, bound by index AND hash so a later rewrite of the
// remote chain cannot satisfy the reference.
const ManifestMergeHeadSchema = z
  .object({
    installationId: z.string().min(1),
    index: z.number().int().nonnegative(),
    entryHash: z.string(),
    entriesReceived: z.number().int().positive()
  })
  .strict()

// The receipt for work received from other members (design decision 14). Any
// member writes it. Verification checks that every head it names
// exists in that member's chain with that hash; a head that is absent or
// differs is `merge-head-mismatch`.
const ManifestMergeEntrySchema = z
  .object({
    type: z.literal('merge'),
    caseId: z.string(),
    heads: z.array(ManifestMergeHeadSchema).min(1),
    timestamp: z.string(),
    operatorId: z.string(),
    operatorName: z.string(),
    toolVersion: z.string(),
    index: z.number().int().nonnegative(),
    prevHash: z.string(),
    schemaVersion: schemaVersionField('merge'),
    signature: z.string().optional(),
    entryHash: z.string()
  })
  .strict()

// The Owner excluding another member's Exhibit from the Case's exports. The
// Exhibit's entry stays in its author's chain and the exclusion is listed, so
// verification annotates it and the pass outcome is unchanged.
const ManifestExcludeEntrySchema = z
  .object({
    type: z.literal('exclude'),
    caseId: z.string(),
    exhibitId: z.string(),
    authorInstallationId: z.string().min(1),
    reason: z.string().optional(),
    timestamp: z.string(),
    operatorId: z.string(),
    operatorName: z.string(),
    toolVersion: z.string(),
    index: z.number().int().nonnegative(),
    prevHash: z.string(),
    schemaVersion: schemaVersionField('exclude'),
    signature: z.string().optional(),
    entryHash: z.string()
  })
  .strict()

// --- Schema v8: the trusted timestamping switch ----------------------------
//
// The state of the timestamping switch from this entry on, written when it
// differs from the last state the chain records (#586,
// docs/specs/2026-10-02-chain-head-anchoring-design.md, "Recording the
// timestamping switch"). A chain with none reads as on. It is the operator's
// statement of why a span has no anchors, and only an anchor over it fixes when
// it was made (chainAnchors.ts). No build writes one yet.
const ManifestTimestampingEntrySchema = z
  .object({
    type: z.literal('timestamping'),
    caseId: z.string(),
    enabled: z.boolean(),
    timestamp: z.string(),
    operatorId: z.string(),
    operatorName: z.string(),
    toolVersion: z.string(),
    index: z.number().int().nonnegative(),
    prevHash: z.string(),
    schemaVersion: schemaVersionField('timestamping'),
    signature: z.string().optional(),
    entryHash: z.string()
  })
  .strict()

// No field of a member schema may carry a `.default()`. Readers use this
// schema's output as the entry, but the chain walk hashes the line as written
// (#1674), so an injected value would reach them without the signed hash
// covering it.
export const ManifestEntrySchema = z.discriminatedUnion('type', [
  ManifestCaptureEntrySchema,
  ManifestDeletionEntrySchema,
  ManifestTimestampEntrySchema,
  ManifestExportEntrySchema,
  ManifestArchiveExportEntrySchema,
  ManifestImportEntrySchema,
  ManifestExhibitEntrySchema,
  ManifestDerivationEntrySchema,
  ManifestRenumberEntrySchema,
  ManifestMemberAddEntrySchema,
  ManifestMemberRevokeEntrySchema,
  ManifestMergeEntrySchema,
  ManifestExcludeEntrySchema,
  ManifestTimestampingEntrySchema
])

export type ManifestEntry = z.infer<typeof ManifestEntrySchema>

// Every entry type THIS build knows, derived from the union above so the two
// can never drift. Verify-core screens an entry's `type` against this set
// before parsing it, so a type from a newer writer is reported as "verifier too
// old" instead of failing the strict parse as a malformed shape (X25).
export const MANIFEST_ENTRY_TYPES: ReadonlySet<string> = new Set(
  ManifestEntrySchema.options.map((option) => option.shape.type.value)
)

// --- Evidence package index (evidence.json) -------------------------------

// The `schemaVersion` buildEvidenceZip stamps into evidence.json. v2 added the
// `exhibits` list (#1494), v3 `verificationMaterials.tsaRoots` (#587).
// Bump it whenever the index shape changes.
//
// Defined here rather than in constants.ts so it sits beside the schema whose
// version it names. Not an import boundary: build-verifier.mjs aliases all of
// @shared/* into the bundle (its one rule is no electron and no src/main), and
// @shared/verify/manifestChain.ts already reaches @shared/constants directly.
export const EVIDENCE_INDEX_SCHEMA_VERSION = 3

// The first index version whose writer always sealed the package with a signed
// `export-entry.json`, so an index at or above it with no entry beside it
// states a removed file rather than an age (#853). v1 covers both the pre-#398
// packages that ship no entry and the post-#398 ones that do, which is why the
// era gate can only be lenient below this number.
//
// FROZEN at 2 and deliberately NOT `EVIDENCE_INDEX_SCHEMA_VERSION`: the two
// were equal when the gate shipped, but they answer different questions. The
// writer version moves with the index shape, and following it would walk the
// cutoff up with every bump — a v3 writer would push this to 3 and hand back
// the exact hole the gate closed, since a v2 package stripped of its entry
// would fall into the lenient branch again. Only ever lower this if a version
// below 2 is later proved to have always sealed an entry.
export const EXPORT_ENTRY_REQUIRED_SCHEMA_VERSION = 2

// `evidence.json` is the UNSIGNED convenience index emitted by buildEvidenceZip.
// Only `manifest.jsonl` is signed, so the standalone verifier (#122) treats this
// index as untrusted: it parses it for structure, then reconciles every field
// against the verified chain (§7.4/§7.5 of the verifier design). This schema is
// deliberately permissive about fields the verifier does not consume (it does
// not `.strict()`) so adding informational keys to the export never breaks
// verification; it pins only what §7 reads — the manifest head, the per-capture
// ids/paths/hashes, and the artifact digests.
const EvidenceArtifactSchema = z.object({
  path: z.string(),
  sha256: z.string(),
  sizeBytes: z.number().int().nonnegative()
})

const EvidenceCaptureSchema = z.object({
  id: z.string(),
  mhtmlPath: z.string().nullable().optional(),
  mhtmlSha256: z.string().nullable().optional(),
  screenshotPath: z.string().nullable().optional(),
  screenshotSha256: z.string().nullable().optional(),
  textSha256: z.string().nullable().optional(),
  timestampTokenPaths: z.array(z.string())
})

// One Derived File as the index lists it, nested under the Exhibit it was
// computed from (#1156). It carries no Exhibit Number: a Derived File is cited
// by its parent and its derivation, never numbered of its own (X31).
const EvidenceDerivedFileSchema = z.object({
  derivation: z.string(),
  contentHash: z.string(),
  path: z.string().nullable()
})

// One Exhibit of any kind (ADR-0023). `exhibits` is additive: `captures` keeps
// its shape and its rows, so a verifier built before this list existed reads
// the same package it always did. The kind vocabulary is an open string here
// for the same reason it is on the manifest entry — an index naming a kind this
// build has not heard of is an index from a newer writer, not a malformed one.
const EvidenceExhibitSchema = z.object({
  id: z.string(),
  kind: z.string(),
  origin: z.string(),
  exhibitNumber: z.number().int().positive(),
  name: z.string(),
  contentHash: z.string(),
  // Package-relative path of the enclosed bytes, null when the package does not
  // enclose them (the file was unreadable at export time, and the warnings
  // block counts it).
  path: z.string().nullable(),
  // Where the package encloses this Exhibit's RFC 3161 token, when one is
  // enclosed. A locating hint only, like the capture row's: the verifier
  // byte-binds whatever it finds to the token the signed entry carries, so the
  // path carries no security weight. Optional for an index written before the
  // field existed.
  timestampTokenPaths: z.array(z.string()).optional(),
  derivedFiles: z.array(EvidenceDerivedFileSchema)
})

export const EvidencePackageSchema = z.object({
  // 1: `captures` only. 2: the additive `exhibits` list below, which the
  // verifier reconciles against the chain exactly as it reconciles `captures`.
  // 3: `verificationMaterials.tsaRoots`.
  schemaVersion: z.number().int().positive(),
  verificationMaterials: z.object({
    manifestPath: z.string(),
    // Head index/hash are null for an empty manifest; the verifier cross-checks
    // them against the verified chain's last entry (§7.4).
    manifestHeadIndex: z.number().int().nonnegative().nullable(),
    manifestHeadHash: z.string().nullable(),
    signingPublicKeyPath: z.string(),
    // Packages before #579 shipped one mixed `tsa-ca-chain.pem`; later ones ship
    // a self-signed anchor (null when `tsa-root.pem` is not enclosed) and the deduped
    // chain-building material separately.
    tsaCaChainPath: z.string().optional(),
    tsaRootPath: z.string().nullable().optional(),
    tsaRootSha256: z.string().nullable().optional(),
    // Every enclosed root (#587). It informs only: a verifier takes the file names
    // and the fingerprints from its own list (`KNOWN_TSA_SERVICES`).
    tsaRoots: z
      .array(z.object({ service: z.string(), path: z.string(), sha256: z.string() }))
      .optional(),
    tsaIntermediatesPath: z.string().optional()
  }),
  captures: z.array(EvidenceCaptureSchema),
  // Optional so a schemaVersion 1 package — every package written before
  // #1156 — still parses. The verifier requires it from schemaVersion 2 on,
  // where its absence is an edited index rather than an older writer.
  exhibits: z.array(EvidenceExhibitSchema).optional(),
  artifacts: z.array(EvidenceArtifactSchema)
})

export type EvidencePackage = z.infer<typeof EvidencePackageSchema>

// --- Working Copy marker (WORKING-COPY.json) ------------------------------

// A Working Copy export (#399, ADR-0010) self-identifies through this marker at
// the package root. It is UNSIGNED and confers nothing: the verifier reads it
// only when `manifest.jsonl` is absent, to report "not a verifiable object"
// instead of FAIL — a present manifest is always verified, so a planted marker
// can never silence a chain. Defined here (not in constants.ts) so it sits
// beside the marker schema it names.
export const WORKING_COPY_MARKER_FILENAME = 'WORKING-COPY.json'

// Deliberately non-strict, pinning only what the verifier branches on: future
// informational keys must not turn an honest marker unreadable for
// already-distributed verifier binaries.
export const WorkingCopyMarkerSchema = z.object({
  exportClass: z.literal('working-copy')
})

// --- Annotation layers: annotations.shapes_json ---------------------------
//
// What this version can draw, one member for each kind of `AnnotationShape`. A
// layer reaches it as text an earlier or later version wrote, or another member
// sent. Sizes may be zero or negative, `fill` may be absent, and a key not
// named here is allowed. `z.number()` refuses NaN and the infinities, which
// JSON stores as null.

const annotationBox = { x: z.number(), y: z.number(), w: z.number(), h: z.number() }

export const AnnotationShapeSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('draw'),
    id: z.string(),
    points: z
      .array(z.number())
      .min(6)
      .max(2 * MAX_STROKE_POINTS)
      .refine((points) => points.length % 2 === 0),
    stroke: z.string().regex(/^#[\da-f]{6}$/i),
    strokeWidth: z.number().int().min(1).max(10)
  }),
  z.object({
    kind: z.literal('label'),
    id: z.string(),
    x: z.number(),
    y: z.number(),
    text: z
      .string()
      .refine((value) => value.trim().length > 0)
      .refine((value) => !XML_FORBIDDEN.test(value), 'holds a character XML forbids'),
    color: z.string().regex(/^#[\da-f]{6}$/i),
    size: z.enum(['S', 'M', 'L']),
    wrapWidth: z.number().min(MIN_LABEL_WIDTH).optional()
  }),
  z.object({
    kind: z.literal('rect'),
    id: z.string(),
    ...annotationBox,
    stroke: z.string(),
    strokeWidth: z.number(),
    fill: z.string().optional()
  }),
  z.object({
    kind: z.literal('arrow'),
    id: z.string(),
    x1: z.number(),
    y1: z.number(),
    x2: z.number(),
    y2: z.number(),
    stroke: z.string(),
    strokeWidth: z.number()
  }),
  z.object({
    kind: z.literal('highlight'),
    id: z.string(),
    ...annotationBox,
    color: z.string()
  }),
  z.object({
    kind: z.literal('redact'),
    id: z.string(),
    ...annotationBox,
    mode: z.literal('solid')
  }),
  z.object({
    kind: z.literal('pin'),
    id: z.string(),
    x: z.number(),
    y: z.number(),
    number: z.number(),
    pinId: z.string()
  })
]) satisfies z.ZodType<AnnotationShape>

// --- Settings file --------------------------------------------------------

// The one definition of a usable TSA endpoint, shared by the lenient load path,
// the strict edit path and the Settings pane: a parseable http(s) URL. Returns
// the trimmed URL, or null when the value is not one.
export function parseTsaUrl(value: string): string | null {
  const trimmed = value.trim()
  try {
    const { protocol } = new URL(trimmed)
    return protocol === 'http:' || protocol === 'https:' ? trimmed : null
  } catch {
    return null
  }
}

// `tsaUrl` is a trust-boundary value handed straight to fetch(). Normalize it on
// load so a hand-edited or legacy settings file can't push a whitespace or
// non-http(s) endpoint into the timestamp worker. Crucially this NEVER throws —
// invalid input is coerced to the DigiCert default — so an only-tsaUrl-invalid
// file doesn't fail safeParse and reset every other setting to defaults.
function normalizeTsaUrl(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) return DEFAULT_TSA_URL
  return parseTsaUrl(value) ?? DEFAULT_TSA_URL
}

// An edit is refused instead (#1522): coercing it would move an operator who
// mistyped their own authority back to the default without a word. An empty
// value still stores the default.
const TsaUrlEditSchema = z.string().transform((value, ctx) => {
  if (!value.trim()) return DEFAULT_TSA_URL
  const url = parseTsaUrl(value)
  if (url === null) {
    ctx.addIssue({ code: 'custom', message: 'not an http:// or https:// address' })
    return z.NEVER
  }
  return url
})

// A self-hosted relay for Shared Case sync (#1809): an http(s) URL, or '' for
// the default public relays. Returns the trimmed value, or null when it is
// neither. A stored value is not coerced on load: a relay the Operator chose
// that no longer parses stops sync rather than falling back to the public
// relays (irohTransport.ts).
export function parseRelayUrl(value: string): string | null {
  const trimmed = value.trim()
  if (trimmed === '') return ''
  return parseTsaUrl(trimmed)
}

const RelayUrlEditSchema = z.string().transform((value, ctx) => {
  const url = parseRelayUrl(value)
  if (url === null) {
    ctx.addIssue({ code: 'custom', message: 'not an http:// or https:// address' })
    return z.NEVER
  }
  return url
})

export type ProxyUrlParse = { ok: true; url: string } | { ok: false; reason: string }

// The one definition of a usable Egress proxy address (ADR-0032 rule 2), shared
// by the settings load and edit paths and the Settings pane. SOCKS5 or HTTP only:
// SOCKS4 resolves site names on this computer, and `socks://` is SOCKS4 to
// Chromium. No user name or password, because Chromium cannot log in to a SOCKS5
// proxy and Birdbrain stores no passwords. The address is returned as
// `scheme://host:port`, the form Chromium's proxy rules take.
// A host name of dot-separated labels, a dotted IPv4 address with each part in
// range, or a bracketed IPv6 address. Chromium turns an out-of-range address into
// an empty proxy list, which fails without naming the proxy.
function isProxyHost(hostname: string): boolean {
  if (/^\[[0-9a-f:.]+\]$/i.test(hostname)) return true
  const labels = hostname.split('.')
  if (!labels.every((part) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(part))) return false
  if (!/^[0-9]+$/.test(labels[labels.length - 1])) return true
  return labels.length === 4 && labels.every((part) => /^[0-9]+$/.test(part) && Number(part) <= 255)
}

export function parseProxyUrl(value: string): ProxyUrlParse {
  const trimmed = value.trim()
  if (!trimmed) return { ok: false, reason: 'Enter the proxy address, as socks5://host:port.' }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, reason: 'Not a proxy address. Use socks5://host:port or http://host:port.' }
  }
  const { protocol, username, password, hostname, port, pathname, search, hash } = parsed
  if (protocol === 'socks4:' || protocol === 'socks4a:' || protocol === 'socks:') {
    return { ok: false, reason: 'SOCKS4 resolves site names on this computer. Use socks5://.' }
  }
  if (protocol !== 'socks5:' && protocol !== 'http:') {
    return { ok: false, reason: 'Use a socks5:// or http:// proxy address.' }
  }
  if (username || password) {
    return {
      ok: false,
      reason: 'A proxy that needs a login is not supported. Remove the user name and password.'
    }
  }
  if (!hostname) return { ok: false, reason: 'The proxy address names no host.' }
  // A host name or an IP address and nothing else. Chromium's proxy rules read `=`
  // and `;` as rule syntax, so `socks5://http=x;y:9050` would read there as "no
  // proxy for http" while the setting said Tor.
  if (!isProxyHost(hostname)) {
    return { ok: false, reason: 'The proxy host must be a host name or an IP address.' }
  }
  // `URL` drops a scheme's default port, so `http://proxy:80` arrives with none.
  const effectivePort = port || (protocol === 'http:' ? '80' : '')
  if (!effectivePort) {
    return { ok: false, reason: 'Add the proxy port, as in socks5://127.0.0.1:9050.' }
  }
  if ((pathname && pathname !== '/') || search || hash) {
    return { ok: false, reason: 'A proxy address is only scheme://host:port.' }
  }
  return { ok: true, url: `${protocol}//${hostname}:${effectivePort}` }
}

const ProxyUrlSchema = z.string().transform((value, ctx) => {
  const result = parseProxyUrl(value)
  if (!result.ok) {
    ctx.addIssue({ code: 'custom', message: result.reason })
    return z.NEVER
  }
  return result.url
})

// The Egress an edit may store. A stored Egress that no longer parses is never
// coerced to a working one: the loader reads it as unavailable (settings.ts).
export const EgressSettingSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('direct') }),
  z.object({ kind: z.literal('proxy'), proxyUrl: ProxyUrlSchema, label: z.string().trim() }),
  z.object({
    kind: z.literal('tor'),
    // Tor listens for SOCKS5 only.
    proxyUrl: ProxyUrlSchema.refine((url) => url.startsWith('socks5://'), {
      message: 'Tor takes a socks5:// address.'
    }),
    label: z.string().trim()
  })
])

// On load, also the unavailable marker, which a save over an unparseable file can
// write back. It stays until the Operator chooses an Egress.
export const StoredEgressSchema = z.union([
  EgressSettingSchema,
  z.object({ kind: z.literal('unavailable') })
])

export const BirdbrainSettingsSchema = z.object({
  captureScreenshots: z.boolean(),
  dedupeWindowSeconds: z.number(),
  ignoredUrlPatterns: z.array(z.string()),
  storagePath: z.string(),
  // Lenient, like the launched browser keys below: a value that is not text reads as no change.
  pendingStoragePath: z.string().catch('').optional().default(''),
  theme: z.enum(['dark', 'light']),
  reduceMotion: z.boolean(),
  density: z.enum(UI_DENSITIES).optional().default(DEFAULT_UI_DENSITY),
  operatorName: z.string(),
  operatorRole: z.string().default(''),
  operatorOrganization: z.string().default(''),
  tsaUrl: z.preprocess(normalizeTsaUrl, z.string()).optional().default(DEFAULT_TSA_URL),
  // Strict boolean, unlike `tsaUrl` above: a non-boolean here is a value nothing
  // should coerce, because both coercions are wrong. Coercing to true would
  // overturn an operator's opt-out; coercing to false would silently stop
  // timestamping an operator who never asked for that. The loader instead keeps
  // an explicit `false` across the whole-file fallback — see getSettings (#1169).
  tsaEnabled: z.boolean().optional().default(true),
  autoCaptureMode: z.enum(['auto', 'notify', 'per-case']),
  lastActiveCaseId: z.string().nullable(),
  // 'selectors' and 'tags' are gone as routes (#400/#700) but are still in
  // settings files written before this release, so they stay in the enum:
  // dropping them would fail the whole settings parse on upgrade. They are
  // mapped to 'signals' on read — see useSessionRestore.
  lastActiveSection: z
    .enum(['overview', 'captures', 'selectors', 'notes', 'tags', 'signals', 'settings', 'data'])
    .optional()
    .default('captures'),
  hasCompletedOnboarding: z.boolean().optional().default(false),
  detailsPanelCollapsed: z.boolean().optional().default(false),
  custodySectionOpen: z.boolean().optional().default(false),
  tooltipsSeen: z.record(z.string(), z.boolean()).optional().default({}),
  // Coach-mark tour state (#404). `onboardingChapters` records which chapters
  // have run so none auto-fires twice; `isFreshInstall` is latched once at
  // first launch (see initSettings) and is what confines auto-firing to new
  // installs. Both are optional-with-default, so a settings file written
  // before this release loads unchanged.
  onboardingChapters: z.record(z.string(), z.boolean()).optional().default({}),
  isFreshInstall: z.boolean().optional().default(false),
  // Latched once the bundled demonstration Case Archive has been offered to
  // this install (#405), whether the import succeeded or not, so a build with a
  // broken fixture does not retry the same missing file on every launch. Read
  // by `seedDemoCaseIfNeeded` and nowhere else, and that has one caller —
  // startup. Replaying the tour imports nothing. Not the only thing standing
  // between an install and a second copy either: this write can fail, and the
  // two database probes in `seedDemoCaseIfNeeded` are what hold when it does
  // (#1301, #1333).
  demoCaseSeeded: z.boolean().optional().default(false),
  // Lenient: a value that does not parse reads as none, rather than failing the whole file
  // over to the defaults.
  launchedBrowserExecutable: z.string().catch('').optional().default(''),
  launchedBrowserVersions: z.record(z.string(), z.string()).catch({}).optional().default({}),
  releaseChannel: z.enum(['stable', 'beta']).optional().default('stable'),
  autoCheckForUpdates: z.boolean().optional().default(true),
  egress: StoredEgressSchema.optional().default({ kind: 'direct' }),
  sharingRelayUrl: z.string().optional().default(''),
  vpnWarningMutedNetworks: z.array(z.string()).optional().default([])
})

// Used on load: user may have an older settings file missing newer keys, so
// every field is optional and the result is merged over defaults in the loader.
// Keys the schema no longer declares, such as the retired AI analysis fields,
// are stripped rather than rejected, so an older file still parses.
export const PartialBirdbrainSettingsSchema = BirdbrainSettingsSchema.partial()

// Used on edit: the load schema with `tsaUrl` strict (see TsaUrlEditSchema), and an
// Egress the Operator chose, never the unavailable marker. The launched browser keys are
// stripped: main spawns the chosen executable, so only the main process sets them. So is the
// storage folder that waits for a restart, which main sets once it has checked the folder.
export const SettingsUpdateSchema = PartialBirdbrainSettingsSchema.omit({
  pendingStoragePath: true,
  launchedBrowserExecutable: true,
  launchedBrowserVersions: true
}).extend({
  tsaUrl: TsaUrlEditSchema.optional().default(DEFAULT_TSA_URL),
  egress: EgressSettingSchema.optional(),
  sharingRelayUrl: RelayUrlEditSchema.optional()
})
