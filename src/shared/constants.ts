export const CAPTURE_SERVER_PORT = 19845
export const CAPTURE_SERVER_BASE_URL = `http://127.0.0.1:${CAPTURE_SERVER_PORT}`

// The Companion's extension ID, which Chrome derives from `key` in extension/manifest.json. The
// Capture Server answers no other extension. tests/extension/extensionId.test.ts holds the two
// together.
export const COMPANION_EXTENSION_ID = 'nkkknkknebhibogjccgibjdojpgofonh'

// Hard cap on MHTML upload size (bytes). 200 MB matches UI guidance in settings.
export const MAX_MHTML_SIZE = 200 * 1024 * 1024

// Hard cap on screenshot upload size (bytes): the capture server drops a
// screenshot whose *encoded PNG* exceeds this.
export const MAX_SCREENSHOT_SIZE = 100 * 1024 * 1024

// The Transaction Record's budget (docs/plans/2026-10-10-capture-engine-first-slice.md, open
// question 3): the `maxTotalBufferSize` and `maxResourceBufferSize` every recording session is
// sent, the cap on body bytes a render holds across its sessions (D17, item 7), and the largest
// decoded body it keeps. The inventory signs both, so a change needs no schema step.
export const TRANSACTION_RECORD_TOTAL_BYTES = 50_000_000
export const TRANSACTION_RECORD_RESOURCE_BYTES = 10_000_000

// The Network events a render's Transaction Record holds at most, by count and by the length of
// their JSON. Past either, the record is absent as `failed` and the Capture stores. Not signed.
export const TRANSACTION_RECORD_MAX_EVENTS = 25_000
export const TRANSACTION_RECORD_MAX_EVENT_BYTES = 25_000_000

// The background render's PDF bounds (docs/plans/2026-10-10-capture-engine-first-slice.md, step
// 10). `printToPDF` hands the whole file to the main process as one Buffer, so the render skips
// the print for a page taller than MAX_PDF_CONTENT_HEIGHT_PX CSS pixels and discards a PDF over
// MAX_PDF_SIZE bytes; either records the PDF absent as `failed`, and the Capture stores. The
// validation record gives the fixture sizes behind both values. Neither is signed.
export const MAX_PDF_SIZE = 100 * 1024 * 1024
export const MAX_PDF_CONTENT_HEIGHT_PX = 50_000

// Budget the extension spends on a full-page screenshot before it stops adding
// slices (bytes). Measured on the *raw RGBA bitmap*, which is a different
// quantity from MAX_SCREENSHOT_SIZE above — a bitmap this large is ~25
// megapixels and PNG-encodes to single-digit MB, so fitting this budget says
// nothing about fitting the upload cap, and lowering the upload cap must not
// silently shrink the captured area. Same value today, deliberately not the
// same constant.
export const MAX_SCREENSHOT_BITMAP_BYTES = 100 * 1024 * 1024

// How long the capture server refuses a repeat manual capture of the same
// case+URL. Short by design — it exists to swallow double-clicks, not to
// deduplicate a session (that is dedupeWindowSeconds below).
export const MANUAL_DEDUPE_WINDOW_MS = 5_000

// Default session dedupe window (seconds) — how long the same URL was skipped
// on the auto-capture paths. Settings seeds from it and the capture server
// sends the configured value on /api/status; nothing applies it, because the
// extension's auto-capture code, its only consumer, is removed (#2377).
export const DEFAULT_DEDUPE_WINDOW_SECONDS = 60

// Upper bound on ids in one batch capture operation (#394). The snapshot query
// binds one parameter per id, so this keeps a batch well under SQLite's bound-
// parameter limit; the action bar itself is sized for 2–50.
export const MAX_BATCH_CAPTURE_IDS = 500

// Dashboard cross-case activity feed (#403). The default is what the feed asks
// for; the maximum is what the repository will serve however large a limit the
// caller passes, so the query stays bounded no matter what reaches the channel.
export const RECENT_ACTIVITY_LIMIT = 10
export const MAX_RECENT_ACTIVITY_LIMIT = 50

// Signals coverage strip (#400): how many of the most recent captures each
// selector or tag row draws a cell for. The card caption states the number, so
// the two must not drift — both read this. Also the SQL bound, so the matrix
// query stays the same size whatever the case holds.
export const SIGNAL_COVERAGE_CAPTURES = 24

// How many of the most recent captures a newly created selector is backfilled
// over (selectorLifecycle). Shared rather than main-only because the note
// editor's Selector popover states the bound to the operator, and a coverage
// claim that drifts from the code behind it is worse than no claim (#391).
// Only a semantics change on an existing selector rescans without this bound.
export const RETRO_MAX_CAPTURES = 500

// The one sentence for an action refused because no Operator name is saved (#2361, ruling 1). A
// notice that opens another way replaces the leading "No " and keeps the rest.
export const NO_OPERATOR_NAME = 'No Operator name. Set one in Settings → Operator.'

// Audit manifest filename, written alongside captures in each case directory.
export const MANIFEST_FILENAME = 'manifest.jsonl'

// Id-collision remap written into a case directory by archive import, and
// anchored by its `idMapSha256` in that import's signed manifest entry. Named
// here rather than in caseArchive because duplication reads it back to resolve
// a source installation's entry ids onto the local rows (#827).
export const IMPORT_ID_MAP_FILENAME = 'import-id-map.json'

// The id maps of the earlier imports in a Case's chain, kept beside its own
// map so a row renamed at any of them still binds to its entries (#1017).
// Each is named `<idMapSha256>.json`, by the digest its signed `import` entry
// records, in the case directory and in a Case Archive alike.
export const IMPORT_ID_MAPS_DIRECTORY = 'import-id-maps'

// The highest manifest entry schema version this build can READ. Bump whenever
// the manifest entry schema changes (a new entry type, a new required field).
// v3 adds the `exhibit`, `derivation` and `renumber` entry types and the
// "verifier too old" outcome (ADR-0023, X25). v4 adds the Shared Case entry
// types `member-add`, `member-revoke`, `merge` and `exclude`, the optional
// `memberCode` on `exhibit` and the optional `subject` on `timestamp`
// (docs/specs/2026-09-19-collaborative-cases-design.md). v5 adds the optional
// Egress fields on `capture` (ADR-0032, #1694): `egressKind`, `egressLabel`,
// `userAgent` and `tlsSkipped`. v6 adds the capture engine's optional fields
// on `capture` (docs/plans/2026-10-10-capture-engine-first-slice.md, D1):
// `inventory`, `scrollToLoad`, `transactionRecordHash`, `boundTls`,
// `boundTlsAbsent` and `pdfHash`, and the link provenance fields (ADR-0040):
// `linkedFromCaptureId`, `linkedFromContentHash` and `linkHref`. v7 adds the
// launched browser's values on `capture`
// (docs/specs/2026-10-10-capture-engine-launched-browser-design.md, "Manifest,
// schema, and verifier"): the Capture Methods `launched` and
// `launched-passive`, `browserProduct`, `browserVersion`, `browserFamily`,
// `passiveRule`, the inventory reasons `page-not-recorded`,
// `back-forward-cache` and `not-taken-passive`, and the Transaction Record
// part's `servedByServiceWorker`, `requestBodiesWithheld` and
// `httpCacheDisabled`; and the Persona fields `personaId` and `personaLabel`
// on `capture` and `exhibit` (ADR-0030). v8 adds the optional
// `browserConnection` on `capture`, `pipe` or `port` (ADR-0034, amended
// 2026-12-01), which a launched browser in port mode must state, and the
// optional `claimedTimestamp` on `capture`, the time the extension claims
// (#931), and the `timestamping` entry type, the state of the trusted
// timestamping switch (#586), neither of which any build writes yet. v9 adds
// `highlights` to the inventory's present screenshot part on `capture`: the
// picture shows the Case's Selector highlights (#2952). No build writes it yet.
//
// A per-entry `schemaVersion` is the MINIMUM reader version that entry needs,
// NOT this constant: appendManifestEntry stamps each entry from the per-type
// map in manifest.ts, so a build that reads 3 keeps writing 2 on the entry
// shapes a schema-2 verifier can still read. That separation is what lets this
// reader ship before anything writes a v3 entry — a distributed verifier must
// never meet a version it cannot read before it has had the chance to update.
export const MANIFEST_SCHEMA_VERSION = 9

// Default RFC 3161 trusted-timestamp authority (#120, decision D6/#112).
// DigiCert's unauthenticated endpoint: no account/API key, and its root is
// ubiquitous in OS and court trust stores. Configurable in Settings; free TSAs
// (e.g. freetsa.org) are a documented dev/test fallback only.
export const DEFAULT_TSA_URL = 'http://timestamp.digicert.com'

// The two local SOCKS ports Tor listens on, offered as presets for the Tor Egress
// (ADR-0032 rule 6). Birdbrain does not run Tor; the Operator's own Tor does.
export const TOR_PROXY_PRESETS = [
  { name: 'Tor Browser', proxyUrl: 'socks5://127.0.0.1:9150' },
  { name: 'Tor service', proxyUrl: 'socks5://127.0.0.1:9050' }
] as const

// GitHub repository that hosts Birdbrain releases, the source repository
// (ADR-0047). The updater service builds release-page URLs from this for the
// "View release" notify action, and it mirrors the electron-builder `publish`
// target in package.json. Builds up to 1.0.1-beta.22 read the feed of
// thebristolsound/birdbrain-releases instead.
export const GITHUB_REPO_SLUG = 'thebristolsound/birdbrain'
export const GITHUB_RELEASES_URL = `https://github.com/${GITHUB_REPO_SLUG}/releases`

// <webview> partitions, shared so the renderer's attribute and the main-process
// policy that hardens it cannot drift apart. The partition is the discriminator
// the policy keys on (src/main/webviewPolicy.ts), so a renderer naming one the
// policy does not know refuses to attach rather than falling through to a
// default.
export const MHTML_PARTITION = 'mhtml-sandbox'
export const WAYBACK_PARTITION = 'wayback-replay'
// Pre-v11 `format: 'html'` captures (#906). Its own partition rather than a second
// tenant on the MHTML one: the two artefacts are stored and read differently and a
// future divergence in either policy should not have to be untangled first.
export const LEGACY_HTML_PARTITION = 'legacy-html-sandbox'

// The only URL prefix a Wayback replay guest may load or navigate to.
export const WAYBACK_REPLAY_PREFIX = 'https://web.archive.org/web/'

// The bundled demonstration Case Archive (#405). It ships as an ordinary
// chain-verified .birdbrain archive under resources/ (electron-builder copies
// it into the packaged app's resources directory alongside the extension) and
// is imported through the normal inspect/import path on first launch.
export const DEMO_CASE_ARCHIVE_FILENAME = 'demo-case.birdbrain'

// The attribution baked into the fixture and recorded on its import custody
// entry (#405, R7/Q3). A fixed string on BOTH sides: the machine that built the
// archive contributes no operator identity to it, and the operator-name gate
// that protects real archives stays intact rather than being relaxed for the
// seeding path.
export const DEMO_CASE_OPERATOR_NAME = 'Birdbrain demo fixture'
