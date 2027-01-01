// Typed IPC channel definitions
// Every IPC call between renderer and main process goes through these channels

import type {
  ActiveCaseSelectors,
  AnnotationPin,
  AnnotationShape,
  AnnotationsBundle,
  ArchiveInspectReport,
  EncryptedArchive,
  CaseWaybackRef,
  WaybackRef,
  BirdbrainSettings,
  BrowserImportProfile,
  BrowserImportSite,
  BugReportInput,
  BugReportResult,
  Capture,
  CaptureLinks,
  CaptureMethodRead,
  MhtmlPartsListing,
  CaptureAnnotations,
  CaptureEvent,
  Case,
  CaseAutoCapturePolicy,
  CaseInventory,
  ExhibitToolReportResult,
  ExhibitVerification,
  StagingCommitResult,
  StagingDiscardResult,
  StagingFile,
  StagingToolReportResult,
  ToolReportRecording,
  DiagnosticsSnapshot,
  UndrawnCapture,
  UnreconciledDeletionReport,
  StorageProbeReport,
  ExportOptions,
  ExportDialogPreflight,
  ExtractedDataCategory,
  ExtractedDataItem,
  ExtractedDataSearch,
  ExtractedDataSubcategory,
  FieldHitCheck,
  FieldSearchResult,
  HashVerification,
  LaunchedBrowserLeftover,
  LaunchedBrowserOption,
  LaunchedBrowserLaunchOptions,
  LaunchedBrowserStatus,
  LogCode,
  LogContextKey,
  LogEntry,
  LogLevel,
  MentionTargetType,
  Note,
  NoteTag,
  NoteTagMember,
  NoteBacklink,
  NoteBacklinkCount,
  NoteReference,
  NoteReferenceEdge,
  CaptureDeletion,
  OperatorIdentity,
  RecentActivityEvent,
  Selector,
  SelectorOrigin,
  SelectorRescan,
  SessionRecord,
  Tag,
  Todo,
  UnreviewedCaptures,
  UpdateStatus,
  WaybackLookupResult,
  WaybackSnapshot,
  KnownEgress,
  KeptSignIn,
  Persona,
  PersonaBrowserImportResult,
  PersonaImportResult,
  PersonaStorageState,
  SyncState,
  CaseMember,
  SharingChangedEvent,
  SharingInvite,
  SharingInvitePreview,
  SharingJoinProgressEvent,
  SharingJoinResult,
  SharingMembers,
  SharingSyncOutcome,
  SharingExclusion
} from '@shared/types'
import type { CaseManifestSnapshot } from '@shared/manifestSnapshot'
import type {
  AddSubjectParams,
  CaseChange,
  CaseRevision,
  ChooseSubjectParams,
  ClaimCheck,
  DecideJointParams,
  DecideSpanParams,
  InvestigationView,
  KeepSubjectParams,
  MarkOwnIdentifierParams,
  OwnIdentifierEntry,
  RunProgressEvent,
  RunRequest,
  SetCopyMarkParams,
  SetSourceClassParams,
  SetWithheldParams,
  SpanDetail,
  UnmarkOwnIdentifierParams
} from '@shared/investigation'
import type { ExifResult } from '../packages/image-exif/types'
import type { PdfFilesResult, PdfResult, PdfVersions } from '../packages/pdf-document/types'

export const IPC_CHANNELS = {
  // Cases
  CASES_LIST: 'cases:list',
  CASES_GET: 'cases:get',
  CASES_CREATE: 'cases:create',
  CASES_UPDATE: 'cases:update',
  CASES_DELETE: 'cases:delete',
  CASES_DELETE_DEMO: 'cases:deleteDemo',
  CASES_EXPORT_ARCHIVE: 'cases:exportArchive',
  CASES_INSPECT_ARCHIVE: 'cases:inspectArchive',
  CASES_OPEN_ENCRYPTED_ARCHIVE: 'cases:openEncryptedArchive',
  CASES_IMPORT_ARCHIVE: 'cases:importArchive',
  CASES_RECENT_ACTIVITY: 'cases:recentActivity',
  CASES_GET_AUTO_CAPTURE_POLICY: 'cases:getAutoCapturePolicy',
  CASES_SET_AUTO_CAPTURE_POLICY: 'cases:setAutoCapturePolicy',
  CASES_ENSURE_SEARCH_FIELDS: 'cases:ensureSearchFields',
  CASES_SEARCH_FIELDS: 'cases:searchFields',
  CASES_CHECK_FIELD_HIT: 'cases:checkFieldHit',
  CASES_LIST_UNREVIEWED: 'cases:listUnreviewed',

  // Captures
  CAPTURES_LIST: 'captures:list',
  CAPTURES_GET: 'captures:get',
  CAPTURES_DELETE: 'captures:delete',
  CAPTURES_GET_CONTENT: 'captures:getContent',
  CAPTURES_GET_THUMBNAIL: 'captures:getThumbnail',
  CAPTURES_MATCHING_SELECTORS_FOR_CASE: 'captures:matchingSelectorsForCase',
  CAPTURES_DOWNLOAD: 'captures:download',
  CAPTURES_DOWNLOAD_PDF: 'captures:downloadPdf',
  CAPTURES_DOWNLOAD_SCREENSHOT: 'captures:downloadScreenshot',
  CAPTURES_OPEN_EXTERNAL: 'captures:openExternal',
  CAPTURES_COUNTS_BY_CASE: 'captures:countsByCase',
  CAPTURES_TOGGLE_FAVORITE: 'captures:toggleFavorite',
  CAPTURES_IS_FAVORITE: 'captures:isFavorite',
  CAPTURES_LIST_FAVORITES: 'captures:listFavorites',
  CAPTURES_VERIFY: 'captures:verify',
  CAPTURES_GET_MHTML_URL: 'captures:getMhtmlUrl',
  CAPTURES_GET_HTML_URL: 'captures:getHtmlUrl',
  CAPTURES_GET_LINKS: 'captures:getLinks',
  CAPTURES_LIST_MHTML_PARTS: 'captures:listMhtmlParts',
  CAPTURES_GET_METHOD_FACTS: 'captures:getMethodFacts',
  CAPTURES_TRUSTED_TIME: 'captures:trustedTime',
  CAPTURES_DELETE_MANY: 'captures:deleteMany',
  CAPTURES_DUPLICATE: 'captures:duplicate',
  CAPTURES_SET_FAVORITE_MANY: 'captures:setFavoriteMany',

  // Recapture
  RECAPTURE_ENQUEUE: 'recapture:enqueue',
  RECAPTURE_QUEUE_STATUS: 'recapture:queueStatus',
  RECAPTURE_ENQUEUE_CAPTURES: 'recapture:enqueueCaptures',
  RECAPTURE_LIST_JOBS: 'recapture:listJobs',
  RECAPTURE_LIST_BATCHES: 'recapture:listBatches',
  RECAPTURE_RESUME: 'recapture:resume',
  RECAPTURE_DISMISS: 'recapture:dismiss',
  RECAPTURE_CANCEL: 'recapture:cancel',
  RECAPTURE_RETRY: 'recapture:retry',
  // A Background Job's state, sent each time it changes.
  RECAPTURE_JOB: 'event:recaptureJob',

  // Tags
  TAGS_LIST: 'tags:list',
  TAGS_CREATE: 'tags:create',
  TAGS_UPDATE: 'tags:update',
  TAGS_DELETE: 'tags:delete',
  TAGS_ADD_TO_CAPTURE: 'tags:addToCapture',
  TAGS_REMOVE_FROM_CAPTURE: 'tags:removeFromCapture',
  TAGS_GET_FOR_CAPTURE: 'tags:getForCapture',
  TAGS_COUNT_FOR_CASE: 'tags:countForCase',
  TAGS_USAGE_COUNTS_FOR_CASE: 'tags:usageCountsForCase',
  TAGS_CAPTURE_MATRIX: 'tags:captureMatrix',
  TAGS_ADD_TO_CAPTURES: 'tags:addToCaptures',
  TAGS_REMOVE_FROM_CAPTURES: 'tags:removeFromCaptures',
  TAGS_COUNTS_FOR_CAPTURES: 'tags:countsForCaptures',
  TAGS_FIND_OR_CREATE: 'tags:findOrCreate',
  TAGS_APPLY_TO_NOTE: 'tags:applyToNote',
  TAGS_REMOVE_FROM_NOTE: 'tags:removeFromNote',
  TAGS_RESTORE_TO_NOTE: 'tags:restoreToNote',
  TAGS_GET_FOR_NOTE: 'tags:getForNote',
  TAGS_NOTE_TAGS_FOR_CASE: 'tags:noteTagsForCase',
  TAGS_MERGE: 'tags:merge',
  TAGS_CAPTURES_WITH_ANY_TAG: 'tags:capturesWithAnyTag',
  // Personas (#1497). `persona:import` takes a persona id and opens the
  // native file dialog in main: the file path never crosses IPC from the
  // renderer and the file contents never cross it at all.
  PERSONAS_LIST: 'persona:list',
  PERSONAS_CREATE: 'persona:create',
  PERSONAS_UPDATE: 'persona:update',
  PERSONAS_DELETE: 'persona:delete',
  PERSONAS_IMPORT: 'persona:import',
  PERSONAS_BROWSER_PROFILES: 'persona:browserProfiles',
  PERSONAS_BROWSER_SITES: 'persona:browserSites',
  PERSONAS_IMPORT_FROM_BROWSER: 'persona:importFromBrowser',
  PERSONAS_STORAGE_STATE: 'persona:storageState',
  PERSONAS_DESCRIBE: 'persona:describe',
  PERSONAS_KEPT_SIGN_INS: 'persona:keptSignIns',
  PERSONAS_CLEAR_KEPT_SIGN_IN: 'persona:clearKeptSignIn',

  // Session (renderer-side session control; the extension drives HTTP)
  SESSION_SNAPSHOT: 'session:snapshot',
  SESSION_ACTIVATE_CASE: 'session:activateCase',
  SESSION_START: 'session:start',
  SESSION_STOP: 'session:stop',

  // Pairing with the browser extension (#2379)
  PAIRING_STATE: 'pairing:state',
  PAIRING_SHOW_CODE: 'pairing:showCode',
  PAIRING_REMOVE: 'pairing:remove',

  // The launched browser (#1831). A launch takes an executable path, and main starts it only
  // when `list` would list it. `chooseExecutable` opens the file dialog in main, so the
  // Operator's pick never arrives as a path from the renderer.
  LAUNCHED_BROWSER_LIST: 'launchedBrowser:list',
  LAUNCHED_BROWSER_CHOOSE_EXECUTABLE: 'launchedBrowser:chooseExecutable',
  LAUNCHED_BROWSER_CHOSEN_REFUSAL: 'launchedBrowser:chosenRefusal',
  LAUNCHED_BROWSER_STATUS: 'launchedBrowser:status',
  LAUNCHED_BROWSER_LAUNCH: 'launchedBrowser:launch',
  LAUNCHED_BROWSER_CANCEL_LAUNCH: 'launchedBrowser:cancelLaunch',
  LAUNCHED_BROWSER_END_SESSION: 'launchedBrowser:endSession',
  LAUNCHED_BROWSER_CHECK_LEFTOVERS: 'launchedBrowser:checkLeftovers',
  // The Capture Session panel in a window of its own (`1g`). Main opens it only beside an open
  // browser, and closes it when that browser closes or the main window does.
  LAUNCHED_BROWSER_POP_OUT: 'launchedBrowser:popOut',
  LAUNCHED_BROWSER_SHOW_POP_OUT: 'launchedBrowser:showPopOut',
  LAUNCHED_BROWSER_DOCK: 'launchedBrowser:dock',
  LAUNCHED_BROWSER_POP_OUT_STATE: 'launchedBrowser:popOutState',
  // A clicked Capture of one tab in the launched browser (#1832).
  LAUNCHED_BROWSER_CAPTURE: 'launchedBrowser:capture',

  // Search
  SEARCH: 'search:query',

  // Settings
  SETTINGS_GET: 'settings:get',
  SETTINGS_UPDATE: 'settings:update',
  SETTINGS_RESET: 'settings:reset',
  SETTINGS_GET_IDENTITY: 'settings:getIdentity',
  SETTINGS_CHOOSE_STORAGE_PATH: 'settings:chooseStoragePath',

  // Export
  EXPORT_PREFLIGHT: 'export:preflight',
  EXPORT_GENERATE: 'export:generate',

  // Selectors
  SELECTORS_LIST: 'selectors:list',
  SELECTORS_GET: 'selectors:get',
  SELECTORS_CREATE: 'selectors:create',
  SELECTORS_UPDATE: 'selectors:update',
  SELECTORS_RESCAN: 'selectors:rescan',
  SELECTORS_LATEST_RESCAN: 'selectors:latestRescan',
  SELECTORS_DELETE: 'selectors:delete',
  SELECTORS_LIST_ACTIVE: 'selectors:listActive',
  SELECTORS_MATCH_COUNTS: 'selectors:matchCounts',
  SELECTORS_MATCHING_CAPTURES: 'selectors:matchingCaptures',
  SELECTORS_COVERAGE: 'selectors:coverage',
  SELECTORS_CAPTURE_MATRIX: 'selectors:captureMatrix',
  SELECTORS_BULK_CREATE: 'selectors:bulkCreate',
  SELECTORS_EXPORT_MATCHES: 'selectors:exportMatches',

  // To-do items (#41)
  TODOS_LIST: 'todos:list',
  TODOS_CREATE: 'todos:create',
  TODOS_UPDATE: 'todos:update',
  TODOS_DELETE: 'todos:delete',

  // Notes
  NOTES_LIST: 'notes:list',
  NOTES_GET: 'notes:get',
  NOTES_CREATE: 'notes:create',
  NOTES_UPDATE: 'notes:update',
  NOTES_DELETE: 'notes:delete',
  NOTES_COUNT: 'notes:count',
  NOTES_SEARCH: 'notes:search',
  NOTES_REFERENCES: 'notes:references',
  NOTES_BACKLINKS: 'notes:backlinks',
  NOTES_BACKLINK_COUNTS: 'notes:backlinkCounts',
  NOTES_REFERENCE_EDGES: 'notes:referenceEdges',
  NOTES_CAPTURE_DELETIONS: 'notes:captureDeletions',
  NOTES_SEARCH_PINS: 'notes:searchPins',

  // Wayback Machine corroboration
  WAYBACK_LOOKUP: 'wayback:lookup',
  WAYBACK_LOOKUP_LINK: 'wayback:lookupLink',
  WAYBACK_LOOKUP_LINKS: 'wayback:lookupLinks',
  WAYBACK_CANCEL_LOOKUP_LINKS: 'wayback:cancelLookupLinks',
  WAYBACK_LIST: 'wayback:list',
  WAYBACK_LIST_FOR_CASE: 'wayback:listForCase',
  WAYBACK_PIN: 'wayback:pin',
  WAYBACK_UNPIN: 'wayback:unpin',

  // Extracted Data
  EXTRACTED_DATA_CATEGORIES: 'extractedData:categories',
  EXTRACTED_DATA_SUBCATEGORIES: 'extractedData:subcategories',
  EXTRACTED_DATA_ITEMS: 'extractedData:items',
  EXTRACTED_DATA_COUNT: 'extractedData:count',
  EXTRACTED_DATA_SEARCH: 'extractedData:search',
  EXTRACTED_DATA_REPROCESS: 'extractedData:reprocess',

  // Annotations
  ANNOTATIONS_GET: 'annotations:get',
  ANNOTATIONS_SAVE: 'annotations:save',
  ANNOTATIONS_DELETE: 'annotations:delete',
  ANNOTATIONS_UPSERT_PIN: 'annotations:upsertPin',
  ANNOTATIONS_DELETE_PIN: 'annotations:deletePin',
  ANNOTATIONS_RESTORE_PIN: 'annotations:restorePin',

  // Extension
  EXTENSION_PATH: 'extension:path',
  EXTENSION_OPEN_FOLDER: 'extension:openFolder',

  // Shell
  SHELL_SHOW_ITEM_IN_FOLDER: 'shell:showItemInFolder',
  SHELL_OPEN_PATH: 'shell:openPath',

  // Clipboard. Only for a copy made while a page viewer holds the focus (#915); the renderer's
  // own `navigator.clipboard` serves every other one.
  CLIPBOARD_WRITE_TEXT: 'clipboard:writeText',

  // Exhibits (ADR-0023). Read paths only in this cut: Captures are the sole
  // populated kind, and commit/discard arrive with the Staging Pool.
  EXHIBITS_INVENTORY: 'exhibits:inventory',
  EXHIBITS_VERIFY: 'exhibits:verify',
  // Read-only: an image Exhibit's or pooled image's stored file, for the Data screen (#2551).
  EXHIBITS_READ_IMAGE: 'exhibits:readImage',
  // Copies an Exhibit's stored file to a path picked in the save dialog (#1194).
  EXHIBITS_SAVE_COPY: 'exhibits:saveCopy',
  // Read-only: the text and metadata of a document Exhibit or a pooled PDF (#1190).
  EXHIBITS_READ_PDF: 'exhibits:readPdf',
  // Read-only: the earlier versions such a PDF holds, and the files packed in it (#1191).
  EXHIBITS_READ_PDF_VERSIONS: 'exhibits:readPdfVersions',
  EXHIBITS_READ_PDF_FILES: 'exhibits:readPdfFiles',
  // Read-only: the camera, date and location in an image Exhibit or a pooled image (#47).
  EXHIBITS_READ_EXIF: 'exhibits:readExif',
  // Read-only: a committed attachment read as a tool report (#2299).
  EXHIBITS_READ_TOOL_REPORT: 'exhibits:readToolReport',
  // Reads it again in main, and stores and signs the list. The file's own bytes decide.
  EXHIBITS_RECORD_TOOL_REPORT: 'exhibits:recordToolReport',

  // Manifest
  MANIFEST_SNAPSHOT: 'manifest:snapshot',

  // Shared Cases (#1512, #1810). The sync state is what the last sessions
  // left in the Case's file; the rest are the invite, join and roster
  // commands the members screens call. Every refusal arrives as an
  // IpcFailure whose code is a SharingErrorCode. The scheduler is SC-9's.
  SHARING_GET_SYNC_STATE: 'sharing:getSyncState',
  SHARING_CREATE_INVITE: 'sharing:createInvite',
  SHARING_CANCEL_INVITE: 'sharing:cancelInvite',
  SHARING_READ_INVITE: 'sharing:readInvite',
  SHARING_JOIN: 'sharing:join',
  SHARING_APPROVE_JOIN: 'sharing:approveJoin',
  SHARING_DECLINE_JOIN: 'sharing:declineJoin',
  SHARING_REVOKE: 'sharing:revoke',
  SHARING_EXCLUDE_EXHIBIT: 'sharing:excludeExhibit',
  SHARING_SYNC_NOW: 'sharing:syncNow',
  SHARING_GET_MEMBERS: 'sharing:getMembers',
  // The transport (#1809): whether the native binding loads on this computer,
  // and the relay sync uses.
  SHARING_IS_AVAILABLE: 'sharing:isAvailable',
  SHARING_SET_RELAY_URL: 'sharing:setRelayUrl',
  SHARING_CHANGED: 'event:sharingChanged',
  SHARING_JOIN_PROGRESS: 'event:sharingJoinProgress',

  // Case investigation (engine plan, E10). The fake engine answers these in unpackaged builds
  // until each real brief replaces its channels, and CI-V5 removes it (ruling 63).
  INVESTIGATION_GET_REVISION: 'investigation:getRevision',
  INVESTIGATION_GET_VIEW: 'investigation:getView',
  INVESTIGATION_GET_SPAN: 'investigation:getSpan',
  INVESTIGATION_CHECK_SPAN: 'investigation:checkSpan',
  INVESTIGATION_START_RUN: 'investigation:startRun',
  INVESTIGATION_CANCEL_RUN: 'investigation:cancelRun',
  INVESTIGATION_GET_CHANGES: 'investigation:getChanges',
  INVESTIGATION_DECIDE_JOINT: 'investigation:decideJoint',
  INVESTIGATION_DECIDE_SPAN: 'investigation:decideSpan',
  INVESTIGATION_CHOOSE_SUBJECT: 'investigation:chooseSubject',
  INVESTIGATION_ADD_SUBJECT: 'investigation:addSubject',
  INVESTIGATION_KEEP_SUBJECT: 'investigation:keepSubject',
  INVESTIGATION_SET_SOURCE_CLASS: 'investigation:setSourceClass',
  INVESTIGATION_SET_COPY_MARK: 'investigation:setCopyMark',
  INVESTIGATION_SET_WITHHELD: 'investigation:setWithheld',
  INVESTIGATION_LIST_OWN_IDENTIFIERS: 'investigation:listOwnIdentifiers',
  INVESTIGATION_MARK_OWN_IDENTIFIER: 'investigation:markOwnIdentifier',
  INVESTIGATION_UNMARK_OWN_IDENTIFIER: 'investigation:unmarkOwnIdentifier',

  // Staging Pool (ADR-0024). Upload lands bytes outside the chain; commit is
  // the only route by which a pooled file becomes an Exhibit.
  STAGING_UPLOAD: 'staging:upload',
  STAGING_COMMIT: 'staging:commit',
  STAGING_DISCARD: 'staging:discard',
  // Read-only: re-hashes a pooled file and reads it as a tool report (#2419).
  STAGING_READ_TOOL_REPORT: 'staging:readToolReport',

  // App
  APP_GET_VERSION: 'app:getVersion',
  APP_TAKE_DEEP_LINK: 'app:takeDeepLink',
  APP_NOTE_UNSAVED: 'app:noteUnsaved',
  APP_NOTES_SAVED: 'app:notesSaved',

  // Diagnostics
  DIAGNOSTICS_GET: 'diagnostics:get',
  DIAGNOSTICS_LOG: 'diagnostics:log',
  DIAGNOSTICS_RECENT: 'diagnostics:recent',
  DIAGNOSTICS_REVEAL_LOG: 'diagnostics:revealLog',
  DIAGNOSTICS_EXPORT_LOGS: 'diagnostics:exportLogs',
  DIAGNOSTICS_OPEN_STORAGE_ROOT: 'diagnostics:openStorageRoot',
  DIAGNOSTICS_LAST_SESSION: 'diagnostics:lastSession',
  DIAGNOSTICS_CREATE_REPORT: 'diagnostics:createReport',
  // Deliberately NOT folded into diagnostics:get — the panel polls that every
  // 2s, and this scan reads and signature-verifies every case manifest on the
  // main process. On demand only (#622).
  DIAGNOSTICS_UNRECONCILED_DELETIONS: 'diagnostics:unreconciledDeletions',
  // Also off the poll: it writes to and fsyncs the storage folder, which can be a
  // slow or network volume (#1184).
  DIAGNOSTICS_PROBE_STORAGE_ROOT: 'diagnostics:probeStorageRoot',
  LOG_ENTRY: 'event:logEntry',

  // Updates (update delivery)
  UPDATES_GET_STATUS: 'updates:getStatus',
  UPDATES_CHECK: 'updates:check',
  UPDATES_DOWNLOAD: 'updates:download',
  UPDATES_INSTALL: 'updates:install',

  // The VPN check (ADR-0032): the top-bar indicator, and the warning before a
  // Case's first contact with a site while the Egress is Direct.
  EGRESS_VPN_STATUS: 'egress:vpnStatus',
  EGRESS_CHECK_VPN_WARNING: 'egress:checkVpnWarning',
  EGRESS_ANSWER_VPN_WARNING: 'egress:answerVpnWarning',

  // Events (main -> renderer)
  EXPORT_PROGRESS: 'event:exportProgress',
  NEW_CAPTURE: 'event:newCapture',
  SESSION_STATE_CHANGED: 'event:sessionStateChanged',
  EXTENSION_CONNECTION: 'event:extensionConnection',
  PAIRING_CHANGED: 'event:pairingChanged',
  EXTENSION_ATTACH: 'event:extensionAttach',
  SELECTOR_REMATCHED: 'event:selector:rematched',
  DEEP_LINK_NAVIGATE: 'event:deepLinkNavigate',
  SAVE_NOTES: 'event:saveNotes',
  ARCHIVE_PROGRESS: 'event:archiveProgress',
  UPDATE_STATUS: 'event:updateStatus',
  GUEST_FRAME_REPLACED: 'event:guestFrameReplaced',
  GUEST_MOUSE_DOWN: 'event:guestMouseDown',
  GUEST_MOUSE_UP: 'event:guestMouseUp',
  GUEST_FIND_PINS: 'event:guestFindPins',
  GUEST_COPY_URL: 'event:guestCopyUrl',
  WEBVIEW_REQUESTS_BLOCKED: 'event:webviewRequestsBlocked',
  INVESTIGATION_PROGRESS: 'event:investigationProgress',
  WAYBACK_LINK_PROGRESS: 'event:waybackLinkProgress',
  LAUNCHED_BROWSER_STATUS_CHANGED: 'event:launchedBrowserStatus',
  LAUNCHED_BROWSER_POP_OUT_CHANGED: 'event:launchedBrowserPopOut',
  // The capture shortcut found more than one tab it could take, or none (#1832).
  LAUNCHED_BROWSER_PICK_TAB: 'event:launchedBrowserPickTab',

  // Capture pipeline observability
  CAPTURE_ACTIVITY: 'event:captureActivity',
  CAPTURES_TEST_PIPELINE: 'captures:testPipeline',
  CAPTURES_TEST_HTTP: 'captures:testHttp',

  // Database Admin
  DB_STATS: 'db:stats',
  DB_TABLE_ROWS: 'db:tableRows',
  DB_CREATE_ROW: 'db:createRow',
  DB_UPDATE_ROW: 'db:updateRow',
  DB_DELETE_ROW: 'db:deleteRow',
  DB_VACUUM: 'db:vacuum',
  DB_REBUILD_FTS: 'db:rebuildFts',
  DB_INTEGRITY_CHECK: 'db:integrityCheck',
  DB_PURGE_ARCHIVED: 'db:purgeArchived',
  DB_FIND_ORPHANS: 'db:findOrphans',
  DB_CLEAN_ORPHANS: 'db:cleanOrphans',
  DB_FIND_DRIFTED_NOTES: 'db:findDriftedNotes',
  DB_REPAIR_DRIFTED_NOTES: 'db:repairDriftedNotes',
  DB_BACKUP: 'db:backup',
  DB_RESTORE: 'db:restore',
  DB_SNAPSHOTS: 'db:snapshots',
  DB_RESTORE_SNAPSHOT: 'db:restoreSnapshot',
  DB_IS_OPEN: 'db:isOpen',
  DB_QUIT: 'db:quit',
  // The startup recovery window (#1739). Live only while that window is open:
  // once the app has started, every one of them refuses.
  DB_RECOVERY_STATE: 'dbRecovery:state',
  DB_RECOVERY_KEEP_UNREADABLE: 'dbRecovery:keepUnreadable',
  DB_RECOVERY_RESTORE: 'dbRecovery:restore',
  DB_RECOVERY_START_AS_IS: 'dbRecovery:startAsIs',
  DB_RECOVERY_START_EMPTY: 'dbRecovery:startEmpty',
  DB_RECOVERY_OPEN_COPIES_FOLDER: 'dbRecovery:openCopiesFolder',
  DB_RECOVERY_OPEN_DATA_FOLDER: 'dbRecovery:openDataFolder',
  DB_RECOVERY_QUIT: 'dbRecovery:quit',
  DB_EXPORT_TABLE: 'db:exportTable'
} as const

export type IpcChannel = (typeof IPC_CHANNELS)[keyof typeof IPC_CHANNELS]

// How a refused call reaches the renderer, on every invoke channel: the
// preload's unwrapIpc rejects with this plain object, because the context
// bridge drops every property of an Error except its message. The renderer's
// bridge adapter (src/renderer/lib/birdbrain.ts) turns it back into an Error
// that keeps the code.
export interface IpcRefusal {
  message: string
  code?: string
}

// Event payload types (main -> renderer)
export interface ExportProgressEvent {
  caseId: string
  step: string
  percent: number
}

// Result of an export:generate invocation. `canceled` is true when the user
// dismissed the native save dialog (no file written); `filePath` is the saved
// path on success. `undrawn` is set, and no file is written, when annotations on
// those Captures cannot be drawn and the options did not accept exporting
// without them (#2550).
export interface ExportResult {
  canceled: boolean
  filePath?: string
  undrawn?: UndrawnCapture[]
}

// Progress updates for cases:exportArchive / cases:importArchive. `caseId` is
// only present for export (the source case); import has no case until it
// completes, so it's omitted there.
export interface ArchiveProgressEvent {
  caseId?: string
  step: string
  percent: number
}

// Result of a cases:exportArchive invocation. `canceled` is true when the user
// dismissed the native save dialog (no file written); `filePath` is the saved
// path on success.
export interface ArchiveExportResult {
  canceled: boolean
  filePath?: string
}

// A browser whose copy of the extension is paired with this app (#2379). The secret stays in main.
export interface PairedBrowser {
  id: string
  /** The product name the extension reported when it paired. */
  browser: string
  pairedAt: string
  lastUsedAt: string
}

export interface PairingState {
  /** The one-time code on show, or null when there is none to type. */
  code: { digits: string; expiresAt: string } | null
  /** What ended the last code, other than its time running out. In memory only. */
  lastCode: { outcome: 'used'; browser: string; at: string } | { outcome: 'refused' } | null
  pairings: PairedBrowser[]
}

// Session snapshot pushed whenever capture session state changes.
export interface SessionStateEvent {
  sessionActive: boolean
  activeCaseId: string | null
  captureCount: number
}

// Whether the Capture Session panel is in its own window (#1831), pushed when it pops out or docks.
export interface LaunchedBrowserPopOutEvent {
  poppedOut: boolean
}

// Extension reachability, pushed when the companion extension connects or drops, and when a
// connected extension reports another version.
export interface ExtensionConnectionEvent {
  connected: boolean
  /** The version the extension reported on its status check, or null when it reported none. */
  version: string | null
  /** This app's version, which the extension it bundles is stamped with at build. */
  appVersion: string
}

// Whether this computer's route to the internet runs through a tunnel adapter
// (ADR-0032). Read from the routing table only; no Manifest Entry or capture row
// records it.
export interface VpnStatus {
  vpnSeen: boolean
}

// The Case a contact belongs to. A Wayback lookup names only its Capture, and
// main resolves the Case from it.
export type VpnWarningTarget = { caseId: string } | { captureId: string }

// 'site' covers a Recapture, an added URL and a Wayback lookup; 'session' is the start of a
// Capture Session (ADR-0032 rule 3). Each is warned once per Case, so a site warning does
// not stand in for the session warning's caveat about the browser's route.
export type VpnWarningOccasion = 'site' | 'session'

// `canMute` is false when Birdbrain could not read the router's hardware address,
// so it has no network to stop warning on.
export interface VpnWarningCheck {
  caseId: string
  warn: boolean
  canMute: boolean
  // An opaque reference to the network a warning was raised on, absent where it could not be
  // read. Two checks that give the same reference saw the same network.
  network?: string
}

export type VpnWarningChoice = 'continue' | 'mute-network'

export interface VpnWarningAnswer {
  caseId: string
  occasion: VpnWarningOccasion
  choice: VpnWarningChoice
  // The reference of the network the Operator was shown. Where it is given, main mutes only
  // when the warning it holds for this Case and occasion was raised on that network.
  network?: string
}

// A subframe of an evidence guest committed a second document (#1708). Chromium
// serves an MHTML iframe's navigations from the archive without consulting the
// navigation guard, so this is how the viewer learns a stored frame was swapped.
export interface GuestFrameReplacedEvent {
  guestWebContentsId: number
}

// A mouse button went down in the stored-page viewer's guest (#1708). Input inside a
// <webview> never reaches the embedding document, so this is how that document learns
// of a click there. `button` is null when Electron reports none.
export type GuestMouseButton = 'left' | 'middle' | 'right'

export interface GuestMouseDownEvent {
  guestWebContentsId: number
  button: GuestMouseButton | null
}

// The keys that turn a click into another gesture, such as opening a new tab.
export type GuestKeyModifier = 'shift' | 'control' | 'alt' | 'meta'

// The release that pairs with a press, so the viewer can tell a click on a link from
// a drag off it or a modified click (#1735).
export interface GuestMouseUpEvent {
  guestWebContentsId: number
  button: GuestMouseButton | null
  clickCount: number
  modifiers: GuestKeyModifier[]
}

// The keys of the pin note search went down in a guest (#2548), where no document of the app sees
// them.
export interface GuestFindPinsEvent {
  guestWebContentsId: number
}

// The copy keys went down in a guest with nothing selected there (#915), so the Capture's stored
// URL is what the window around it copies.
export interface GuestCopyUrlEvent {
  guestWebContentsId: number
}

// How many of a guest's requests its partition's allow-list has refused since the guest was
// created (#898). A count and nothing else: no address, host or path of a refused request.
export interface WebviewRequestsBlockedEvent {
  guestWebContentsId: number
  count: number
}

export type StoredImageRefusal =
  // No Exhibit or pooled file with this id in the Case.
  | { reason: 'not-found' }
  // No file at the row's path. Null when the row records no path.
  | { reason: 'missing'; path: string | null }
  // The stored bytes start as none of the formats an `image` row can hold.
  | { reason: 'not-an-image' }
  | { reason: 'unsupported-format'; format: 'TIFF' }
  | { reason: 'too-large'; size: number; limit: number }

// A stored image for the Data screen's Image tab (#2551). `read` says the bytes were read and
// start as a format the app displays: not that they decode, and not that they match the digest.
export type StoredImageResult =
  { status: 'read'; dataUrl: string } | { status: 'refused'; refusal: StoredImageRefusal }

export type StoredPdfRefusal =
  // No Exhibit or pooled file with this id in the Case.
  | { status: 'not-found' }
  // No file at the row's path. Null when the row records no path.
  | { status: 'missing'; path: string | null }
  // The file no longer has the hash its row records, so it was not parsed.
  | { status: 'changed' }
  | { status: 'too-large'; size: number; limit: number }
  | { status: 'timeout'; seconds: number }
  // The process reading it ended without an answer.
  | { status: 'crashed' }

// A stored PDF for the Data screen's PDF tab (#1190): what the reader made of the file, or why it
// made nothing.
export type StoredPdfResult = PdfResult | StoredPdfRefusal

// The same PDF's earlier versions and packed files (#1191). Each is a read of its own, so the text
// shows whatever becomes of these.
export type StoredPdfVersionsResult = PdfVersions | StoredPdfRefusal
export type StoredPdfFilesResult = PdfFilesResult | StoredPdfRefusal

// The EXIF reader (#47) gives no answer for the same reasons.
export type StoredExifRefusal = StoredPdfRefusal

// A stored image's EXIF data for the Data screen's Properties tab (#47): what the reader made of
// the file, or why it made nothing.
export type StoredExifResult = ExifResult | StoredExifRefusal

// 'error' covers a pass that threw and one that stopped because every selector it
// was matching had its pattern or regex flag edited.
export type SelectorRematchedStatus = 'done' | 'error'

export interface SelectorRematchedEvent {
  // Unique to the pass that emitted this. Several passes can cover one selector at
  // once, so `selectorIds` does not say which of them finished.
  passId: string
  selectorIds: string[]
  caseId: string
  status: SelectorRematchedStatus
}

// What the extension attach routes wrote, pushed after the write commits
// (#852). Those routes go straight to the repos, so a renderer looking at the
// case never learns the row exists — this names what changed so the caches the
// write bypassed can be refetched. `kind` is what was attached, not how: both
// routes may have ingested a capture first, and that arrives separately as
// NEW_CAPTURE.
export type ExtensionAttachKind = 'tag' | 'note'

export interface ExtensionAttachEvent {
  kind: ExtensionAttachKind
  caseId: string
  captureId: string
}

// Deep-link (birdbrain://) navigation targets pushed from main to the renderer
export type DeepLinkTarget =
  'dashboard' | 'settings' | 'settings-operator' | { caseId: string; captureId: string }

// Payload types for IPC calls
export interface CreateCaseParams {
  name: string
  description?: string
  type?: 'crypto' | 'malware' | 'fraud' | 'custom'
}

export interface UpdateCaseParams {
  id: string
  name?: string
  description?: string
  // Whitespace-only clears to NULL in the repo — absent means "leave as is".
  caseNumber?: string
  archived?: boolean
}

// The whole policy, not a delta: the exclusion list is edited as a set and a
// partial write has no meaning for it. Kept off UpdateCaseParams so the write
// never touches the case's updated_at (see caseRepo.setAutoCapturePolicy).
export interface SetAutoCapturePolicyParams extends CaseAutoCapturePolicy {
  caseId: string
}

export interface CreateTagParams {
  name: string
  color?: string
}

export interface UpdateTagParams {
  id: string
  name?: string
  color?: string
}

export interface CreatePersonaParams {
  label: string
  notes?: string
}

export interface UpdatePersonaParams {
  id: string
  label?: string
  notes?: string
}

// Either the picked sites, as `persona:browserSites` names them, or every site of the profile.
// Main refuses every site unless the Operator stated that the profile serves this Persona alone.
export type ImportFromBrowserParams = { personaId: string; profileId: string } & (
  { sites: string[] } | { everySite: true; profileServesPersonaAlone: boolean }
)

// What `persona:describe` returns about a Persona's cookie store: numbers
// only, so no cookie's name or value crosses the channel.
export interface PersonaCookieSummary {
  count: number
  // Seconds since the epoch, the unit of Electron's `expirationDate`; null
  // when no cookie carries one.
  earliestExpiry: number | null
}

export interface CaptureTagParams {
  captureId: string
  tagId: string
}

export interface NoteTagParams {
  noteId: string
  tagId: string
}

/**
 * Apply a tag to a note by NAME (#391): the selection flow derives a name from
 * the passage and has no way to know whether that tag already exists. Main
 * resolves it create-or-reuse (ruling R15), so the renderer never races two
 * lookups against a UNIQUE constraint. The note header's picker sends the id of
 * a tag it lists instead (#2284): main looks a name up among this installation's
 * tags only, so another member's tag sent by name would become a second tag.
 */
export type ApplyTagToNoteParams = { noteId: string } & (
  { name: string; tagId?: undefined } | { tagId: string; name?: undefined }
)

/**
 * `captureId` is the capture the tag ALSO landed on (ruling R15), or undefined
 * when the note is anchored to nothing, or when its anchored capture has since
 * been deleted. It is reported rather than assumed so the renderer's
 * confirmation says what actually happened instead of what the caller hoped
 * for.
 */
export interface ApplyTagToNoteResult {
  tag: Tag
  captureId?: string
}

/** What `tags:removeFromNote` did, for the notice that says it (#2284). */
export interface RemoveTagFromNoteResult {
  /** False when this installation had no application of the tag on the note. */
  removed: boolean
  /** The members whose own application keeps the tag on the note. */
  others: NoteTagMember[]
  /** The note's Capture, when it still carries the tag. Removing never changes it. */
  captureId?: string
  /** The Capture the note names is gone. */
  captureDeleted: boolean
}

/**
 * Merge tag `sourceId` into tag `targetId` (#828): every capture and note
 * carrying the source ends up carrying the target, and the source is deleted,
 * in one transaction. Tags are app-global — the table has no case_id — so the
 * merge reaches every case that used the source tag, not only the one it was
 * invoked from.
 */
export interface MergeTagsParams {
  sourceId: string
  targetId: string
}

/**
 * `captureLinks`/`noteLinks` are the target's POST-merge totals across all
 * cases, for the same app-global reason. They are not counts for the invoking
 * case, and the renderer must not present them as such next to the Signals
 * screen's per-case numbers.
 */
export interface MergeTagsResult {
  target: Tag
  captureLinks: number
  noteLinks: number
}

export interface CreateSelectorParams {
  caseId: string
  pattern: string
  isRegex?: boolean
  label?: string
  origin?: SelectorOrigin
  /**
   * Whether the selector watches future captures. Omitted means enabled, which
   * is the DDL default every pre-#391 call site relied on; the note selection
   * flow passes it explicitly because its confirm popover offers the choice.
   */
  enabled?: boolean
}

export interface UpdateSelectorParams {
  id: string
  pattern?: string
  isRegex?: boolean
  enabled?: boolean
  label?: string
}

export interface CreateTodoParams {
  caseId: string
  text: string
}

/** Names at least one of the two; what it omits stays as it is. */
export interface UpdateTodoParams {
  id: string
  text?: string
  completed?: boolean
}

/**
 * `body` and `bodyDoc` are alternatives, not a pair. Pass `bodyDoc` and main
 * derives `body` from it; pass `body` alone and the note is plain text. A
 * renderer-computed `body` is never stored alongside a `bodyDoc`, so the two
 * columns cannot drift apart.
 */
export interface CreateNoteParams {
  caseId: string
  captureId?: string
  title?: string
  body?: string
  bodyDoc?: string
  /** Serialized anchor payload. Validated in main; omit for an unanchored note. */
  anchor?: string
  sourceUrl?: string
  screenshotPath?: string
}

/**
 * `anchor` is three-valued on update: omitted leaves the stored anchor alone,
 * a string replaces it, and `null` clears it. Absent and cleared must be
 * distinguishable, or a title-only edit would silently unanchor the note.
 */
export interface UpdateNoteParams {
  id: string
  title?: string
  body?: string
  bodyDoc?: string
  anchor?: string | null
}

/**
 * Backlink lookups are case-scoped through the referring notes: the target id
 * alone would also surface notes from other cases that mention a global tag.
 */
export interface NoteBacklinksParams {
  caseId: string
  targetType: MentionTargetType
  targetId: string
}

// A link in a stored page, looked up against the time that page was captured (#1737).
export interface LookupWaybackLinkParams {
  captureId: string
  url: string
}

// `countIsMinimum`: archive.org may hold versions the answer does not count, because the
// lookup reached its row limit or dropped a row it could not read.
export interface WaybackLinkLookupResult extends WaybackLookupResult {
  countIsMinimum: boolean
}

// Every listed link of a stored page (#1738). `urls` is the list the confirmation showed,
// which main sends whole or refuses whole. `egress` is the route the confirmation stated,
// and main sends nothing while the Egress setting differs from it.
export interface LookupWaybackLinksParams {
  captureId: string
  urls: string[]
  egress: KnownEgress
}

// Why a batch ended before its last address: the Operator cancelled, archive.org answered
// 429 or 503, or the Egress setting no longer matched the confirmed route.
export type WaybackLinkBatchStop = 'cancelled' | 'rate-limited' | 'route-changed'

export interface WaybackLinkBatchResult {
  answered: number
  failed: number
  notChecked: number
  stopped: WaybackLinkBatchStop | null
  /** The HTTP status that stopped a rate-limited batch. */
  status?: number
}

// One address of a running batch, keyed by Capture id and address. `not-checked` returns
// an address to its earlier state: archive.org refused it with 429 or 503.
export type WaybackLinkProgressEvent = { captureId: string; url: string } & (
  | { state: 'checking' }
  | { state: 'answered'; result: WaybackLinkLookupResult }
  | { state: 'failed'; error: string }
  | { state: 'not-checked' }
)

export interface PinWaybackSnapshotParams {
  captureId: string
  snapshot: WaybackSnapshot
  checkedAt: string
}

export interface SaveAnnotationsParams {
  // The Capture whose screenshot is annotated, or the image Exhibit (#2552): the id says which.
  captureId: string
  shapes: AnnotationShape[]
  imageWidth: number
  imageHeight: number
}

export interface UpsertAnnotationPinParams {
  // As in SaveAnnotationsParams: a Capture's id or an image Exhibit's.
  captureId: string
  id?: string
  // Plain text, used when no document is given.
  body: string
  // The note as a document, with its Mentions (#2540). It wins over `body`, and the pin's own
  // copy is the plain text derived from it.
  bodyDoc?: string
}

export interface BulkCreateSelectorsParams {
  caseId: string
  selectors: Array<{ pattern: string; isRegex: boolean; label?: string; origin?: SelectorOrigin }>
}

// --- Database Admin ---

export interface DbStats {
  schemaVersion: number
  dbFileSize: number
  walFileSize: number
  tables: Array<{ name: string; rowCount: number }>
}

export interface DbTableRowsParams {
  table: string
  offset: number
  limit: number
}

export interface DbTableRowsResult {
  rows: Record<string, unknown>[]
  total: number
  columns: Array<{ name: string; type: string; pk: boolean }>
}

export interface DbRowIdentifier {
  table: string
  pk: Record<string, string>
}

export interface DbCreateRowParams {
  table: string
  data: Record<string, unknown>
}

export interface DbUpdateRowParams {
  table: string
  pk: Record<string, string>
  data: Record<string, unknown>
}

export interface DbExportTableParams {
  table: string
  format: 'csv' | 'json'
}

/**
 * A copy of the database on disk: taken before a schema update (#413), or of
 * the database a restore replaced (#1740). `fromVersion` is the schema the copy
 * holds; `toVersion` is the schema the app was about to migrate it to, so a
 * tester can tell which upgrade a snapshot belongs to, and null for a
 * before-restore copy.
 *
 * No `path`: `fileName` is the only handle the renderer needs (and the only
 * one `db:restoreSnapshot` accepts), and the absolute path would disclose the
 * profile location to the window. The main process keeps it on `StoredSnapshot`
 * in `db/dbSnapshots.ts`.
 */
export interface DbSnapshot {
  fileName: string
  kind: 'pre-migration' | 'before-restore'
  fromVersion: number
  toVersion: number | null
  createdAt: string
  sizeBytes: number
}

export interface DbRestoreSnapshotParams {
  fileName: string
}

// `savedCopy` names the before-restore copy the restore saved, which Undo
// restore passes back to `db:restoreSnapshot`. Null when no database was open
// to copy.
export type DbRestoreResult =
  { restored: true; savedCopy: string | null } | DbRestoreNotOpenedResult

// The file was replaced and could not be opened, so the app has no database open (#2431). A
// result, not a refusal: an `IpcRefusal` cannot carry the name of the copy that undoes it.
export interface DbRestoreNotOpenedResult {
  restored: true
  openFailed: true
  savedCopy: string | null
}

/**
 * What the startup recovery window (#1739) shows when the database file is
 * present and cannot be read, or is gone while a snapshot of it is stored (#429).
 * Unlike `DbSnapshot` it carries a path: the window names the file the operator
 * has to keep. `databasePath` is for display, with the home folder shortened to `~`.
 */
export interface DbRecoveryState {
  databasePath: string
  snapshots: DbSnapshot[]
  copiesFolderExists: boolean
  // Set on a launch that found no database file, while there still is none.
  databaseMissing?: true
  // Set when a restore ended a recovery on an earlier launch, which is then why the
  // window opened. `keptCopyPath` is the copy that restore kept, shortened for display,
  // or null when the marker does not name one; `keptCopyFound` is whether it is there
  // and can be opened. `database` is what the startup check makes of the file now.
  earlierFailure?: {
    keptCopyPath: string | null
    keptCopyFound: boolean
    database: 'reads' | 'unreadable' | 'missing'
  }
}

export type DbRecoveryCopyFailure = 'disk-full' | 'no-permission' | 'unknown'

// `snapshot_refused`: the chosen copy cannot be read, and nothing was copied
// or replaced. `copy_failed`: the unreadable file, or a log left where the file is
// gone, could not be copied to the snapshot folder, and nothing was replaced.
// `kept` is also the answer when there was nothing to copy.
export type DbRecoveryKeepResult =
  | { status: 'kept' }
  | { status: 'snapshot_refused' }
  | { status: 'copy_failed'; cause: DbRecoveryCopyFailure }
  // The file passes the startup check now: nothing was replaced, and the app
  // starts on it. The call that answers this before staging copies nothing. A
  // copy an earlier call made stays, as does the one a restore made before it
  // staged the snapshot and found this.
  | { status: 'readable' }
  // A restore of this launch got as far as replacing files and failed there, or
  // left a file that failed the startup check. The file may be changed, and may
  // pass the check: a failed restore can remove the write-ahead log that made it
  // unreadable. Every call after that restore answers this and touches no file.
  // The marker that restore wrote beside the database makes the next launch open
  // the recovery window whatever the file is; a marker that could not be written
  // is logged. `keptCopyPath` is the copy that restore kept of the file as it
  // was, shortened for display as `databasePath` is. With no database file to keep
  // it is the kept log, or null when there was none, and no marker is written: the
  // next launch goes by what it finds.
  | { status: 'ended'; keptCopyPath: string | null }

// `restore_failed`: what was there when the restore began was copied first and that copy is
// kept. A file that appeared, or bytes that changed, while the snapshot was staged were not.
// The restore stopped before it removed or replaced a file, so it can be tried again.
export type DbRecoveryRestoreResult =
  | { status: 'restored' }
  | { status: 'restore_failed' }
  | Exclude<DbRecoveryKeepResult, { status: 'kept' }>

// The answer to starting on the file as it is, which the window offers only after a
// restore ended a recovery on an earlier launch (`not_offered` otherwise). `started`:
// nothing was replaced and the app starts on the file. `unreadable`: the file fails
// the startup check now, and nothing was changed.
export type DbRecoveryStartResult =
  | { status: 'started' }
  | { status: 'not_offered' }
  | { status: 'unreadable' }
  | Extract<DbRecoveryKeepResult, { status: 'ended' }>

// The answer to starting with an empty database, which exists only on a launch that found the
// database file gone, or that follows a restore that ended a recovery and still has a stored
// snapshot (`not_offered` otherwise). `started`: the app creates a new database next.
// `file_present`: a file is there now, and nothing was changed.
// `copy_failed`: a leftover log could not be kept, or changed after it was kept, and none was
// removed.
export type DbRecoveryEmptyStartResult =
  | { status: 'started' }
  | { status: 'file_present' }
  | { status: 'not_offered' }
  | Extract<DbRecoveryKeepResult, { status: 'readable' | 'copy_failed' | 'ended' }>

export interface OrphanReport {
  dbOrphans: Array<{
    table: string
    id: string
    caseId: string
    missingPaths: string[]
  }>
  fileOrphans: string[]
  // The Cases, by directory, that hold files no record names and whose chains do not settle whether
  // a signed entry names them. None of those files is in `fileOrphans`.
  unsettledCases: string[]
}

// Notes whose stored plain text or references no longer match their document (#662).
export interface NoteDriftReport {
  // Notes the repair would change.
  drifted: Array<{ id: string; caseId: string }>
  // Notes the repair cannot change. `id` is null for a row stored with no id (#689).
  unrepairable: Array<{ id: string | null; caseId: string }>
  // Notes of Shared Cases that differ, which are left as they are.
  inSharedCases: number
}

export interface NoteRepairResult {
  notesRepaired: number
  // Cases left unchanged because one of their Notes cannot be read.
  casesSkipped: number
}

export interface SaveCaptureParams {
  caseId: string
  url: string
  title: string
  html: string
  screenshot?: string // base64
  timestamp: string
  headers?: Record<string, string>
  textContent?: string
}

// --- Batch capture operations (#394) ---
//
// Contract: docs/specs/2026-08-19-batch-ops-interface-brief.md. Every batch
// payload names the case its ids must belong to; an id whose row lives in a
// different case fails the whole call (BATCH_CROSS_CASE) before anything is
// written, while a stale (not_found) id is tolerated and reported.

export interface CaptureBatchPayload {
  caseId: string
  captureIds: string[]
}

// Batch delete is prefix-commit over the manifest chain: entries for the ids
// before the first failure are committed, the failing entry is rolled back,
// and everything after it is never attempted. Each outcome says which of those
// a given id was; there is no batch-level entry and no atomicity claim.
// `rolled_back.error` is the fault's name and errno code only, never a path.
// A legacy html capture whose unlink threw is also `rolled_back` (stage
// `artifacts`, files + row intact) even though it had no entry to roll back.
export type BatchDeleteOutcome =
  | { captureId: string; status: 'deleted' }
  | { captureId: string; status: 'deleted_unmanifested' }
  | { captureId: string; status: 'rolled_back'; stage: 'artifacts' | 'db'; error: string }
  | { captureId: string; status: 'not_attempted' }
  | {
      captureId: string
      status: 'rejected'
      // operator_name_required: no operator name is set, so no `deletion` entry can be
      // signed (X47). unconfirmed_id: no signed record of the Case confirms the id the entry
      // would name the Capture by (ADR-0059). Either way nothing was written and the Capture is
      // intact.
      reason: 'not_found' | 'duplicate' | 'not_author' | 'operator_name_required' | 'unconfirmed_id'
    }

// A single delete (`captures:delete`). `deleted` false with no reason: there was no row to
// delete, or the Capture is another member's. With a reason: refused before anything was
// written, as `BatchDeleteOutcome` states it.
export type CaptureDeleteResult =
  { deleted: true } | { deleted: false; reason?: 'operator_name_required' | 'unconfirmed_id' }

// What a Case search field pass did with each Exhibit: built fields from its stored
// files, did not find its stored page, or failed.
export interface FieldBuildSummary {
  indexed: number
  noSource: number
  failed: number
}

// The rebuild in Settings -> Database: the Extracted Text and Notes indexes, then the
// Case search field records (ADR-0044).
export interface DbRebuildFtsResult {
  rowsIndexed: number
  textsHealed: number
  fieldExhibitsIndexed: number
  fieldExhibitsNoSource: number
  fieldExhibitsFailed: number
}

export interface BatchDeleteResult {
  // Exactly one per requested id, in input order.
  outcomes: BatchDeleteOutcome[]
  // deleted ∪ deleted_unmanifested.
  deletedIds: string[]
  // rolled_back ∪ not_attempted — the retry payload. Rejected ids are excluded.
  failedIds: string[]
  // The rolled_back id, when there is one.
  haltedAt?: string
  manifest: {
    // Chain length before the batch.
    baseIndex: number
    // count(status === 'deleted'): the entries the chain now holds for this batch.
    committedEntries: number
  }
}

export interface BatchCountResult {
  affected: number
}

// Why a duplicate was refused (#827). Refusal is an outcome, not a fault: each
// reason names something the operator can act on, and none of them leaves a
// partial capture behind.
// - not_found: the source row is gone (another window deleted it).
// - operator_name_required: the same gate ingest applies — a signed entry with
//   no operator named is a weaker record than any capture the app can produce.
// - not_verified: the source does not currently verify (`detail` carries the
//   HashVerification status). Duplicating a legacy, missing, tampered or
//   chain-broken capture would mint a fresh, internally consistent entry for
//   bytes that no longer stand up — laundering.
// - copy_mismatch: the copy on disk does not hash to the source's content hash,
//   so the source changed between verification and copy. Nothing is written.
export type DuplicateCaptureRefusal =
  'not_found' | 'operator_name_required' | 'not_verified' | 'copy_mismatch'

export type DuplicateCaptureResult =
  | { status: 'duplicated'; capture: Capture }
  | { status: 'rejected'; reason: DuplicateCaptureRefusal; detail?: string }

// --- Recapture (background capture queue) ---

export interface RecaptureQueueStatus {
  // `queued + running`, which the capture status button reads.
  pending: number
  queued: number
  running: number
  // Jobs waiting for the Operator to resume their Batch, in total and by Batch, oldest Batch
  // first: those an earlier session left queued, and those a restore brought back queued.
  held: number
  heldBatches: HeldBatch[]
  concurrency: number
  activeUrl: string | null
}

export interface HeldBatch {
  batchId: string
  caseId: string
  caseName: string
  held: number
}

// The states of a `background_jobs` row (docs/specs/2026-11-09-batch-capture-throughput-design.md,
// "States"). `held` is a job an earlier session or a restored copy left queued, which runs only
// once its Batch resumes.
export type BackgroundJobState =
  'queued' | 'held' | 'running' | 'stored' | 'skipped' | 'failed' | 'cancelled'

// The part of a running job's work it is in, from the render's steps and then the ingest.
export type BackgroundJobPhase =
  'loading' | 'scrolling' | 'settling' | 'artifacts' | 'transaction-record' | 'pdf' | 'ingesting'

// Where a `queued` job waits. While a job of its site runs, `ahead` counts that job and the queued
// ones of the site before it. Otherwise `inLine` is its place, from 1, among all queued jobs in
// the order the queue looks at them. A job behind a busy site is passed over, so a later one can
// start first.
export type BackgroundJobPlace = { site: string; ahead: number } | { inLine: number }

export interface BackgroundJobView {
  jobId: string
  batchId: string
  caseId: string
  url: string
  state: BackgroundJobState
  // While `running`, and the phase reached on a job that `failed` with the kind `timeout`.
  phase?: BackgroundJobPhase
  // Only on a `queued` job, and only in a `recapture:listJobs` answer for one Batch.
  place?: BackgroundJobPlace
  attempts: number
  queuedAt: string
  startedAt?: string
  finishedAt?: string
  // Only when `stored`: the id names a Capture only once one was stored under it.
  captureId?: string
  failureKind?: string
  error?: string
  warning?: string
  supersedesCaptureId?: string
  linkedFrom?: LinkedFrom
  // The Persona the job was queued with. Absent for a job with none.
  personaId?: string
}

// What queued a Batch: pasted addresses, a Recapture of one or more Captures, or Capture link.
export type BackgroundBatchKind = 'pasted' | 'recapture' | 'link'

// One Batch that has rows, in any state. The counts cover the rows it still has: a dismissed job,
// or a stored one past its retention, is in none of them.
export interface BackgroundBatch {
  batchId: string
  caseId: string
  caseName: string
  kind: BackgroundBatchKind
  counts: Record<BackgroundJobState, number>
  // Only while a job of the Batch is `held`: `restore` when a restore in this run of the app brought
  // one of them back, one that was not held just before it, and `close` when each has waited since
  // the app last closed.
  heldSince?: 'close' | 'restore'
  // The latest end among the rows it still has, once none is queued, held or running. It moves back
  // when the job that ended last is dismissed.
  endedAt?: string
}

export type RecaptureListJobsQuery = { caseId: string } | { batchId: string }

// One job or one Batch. `recapture:dismiss` deletes only the target's `failed`, `skipped` and
// `cancelled` rows.
export type RecaptureJobTarget = { jobId: string } | { batchId: string }

// `recapture:retry` queues only the target's `failed` and `cancelled` rows, and with `failedOnly`
// only the Batch's `failed` ones.
export type RecaptureRetryTarget = { jobId: string } | { batchId: string; failedOnly?: boolean }

// `cancelled` counts the jobs cancel ended or is ending; `refused` counts the running jobs it named
// but could not stop, because each one's render had already returned its page or been ended.
export interface RecaptureCancelResult {
  cancelled: number
  refused: number
}

// `batchId` names the call; `jobIds` are its accepted jobs, in the order they were queued.
export interface EnqueueResult {
  batchId: string
  accepted: number
  jobIds: string[]
  rejected: Array<{ url: string; reason: string }>
  // Set only when the whole call was refused because its Persona was deleted: the sentence the
  // Operator reads, which is also every rejection's reason. Absent on every other answer.
  personaDeleted?: string
}

// What Capture link names (ADR-0040): the viewed Capture and the link's address, exactly as
// the menu read it. Never the Content Hash, which main reads from the source's signed entry.
export interface LinkedFrom {
  captureId: string
  linkHref: string
}

export interface RecaptureEnqueuePayload {
  urls: string[]
  caseId: string
  supersedesCaptureId?: string
  // Set by Capture link only. The queue then takes exactly one URL, equal to `linkHref`.
  linkedFrom?: LinkedFrom
  // The Persona every job of the call renders under. Refused together with `linkedFrom`.
  personaId?: string
}

// `recapture:enqueueCaptures` alone reads `personaId`, which covers every Capture of the call.
export type RecaptureCapturesPayload = CaptureBatchPayload & { personaId?: string }

// Result of the capture-pipeline and HTTP self-tests. `error` carries the
// failure reason when `success` is false.
export interface SelfTestResult {
  success: boolean
  durationMs: number
  error?: string
}

// The renderer's half of the logging contract. Codes and context keys are the
// same unions the main process enforces, so a mistake is a compile error in
// the renderer and a dropped entry in main — never a leak. There is no
// free-form text field, and `error` is a bare allowlisted class name: the
// renderer holds page titles, case names and URLs, so nothing that could carry
// them is given a place to sit.
export interface RendererLogPayload {
  level: LogLevel
  code: LogCode
  context?: Partial<Record<LogContextKey, string | number | boolean | null>>
  error?: string
}

// --- Invoke contract --------------------------------------------------------
//
// One entry per invoke channel: the argument tuple the renderer sends and the
// value the handler resolves to (before the { ok, data } envelope is applied).
// This is the single source of truth — `handle()` constrains a handler's
// signature by its channel, so a handler that drifts from its entry is a
// compile error rather than a runtime surprise. The preload bridge and the
// `window.birdbrain` type are built from it too (birdbrainApi.ts).
//
// All invoke channels live in this map; `handle()` is keyed by ContractedChannel, so missing entries are
// compile errors.
export interface IpcInvokeContract {
  'cases:list': { args: []; result: Case[] }
  'cases:get': { args: [id: string]; result: Case | undefined }
  'cases:create': { args: [params: CreateCaseParams]; result: Case }
  'cases:update': { args: [params: UpdateCaseParams]; result: Case | undefined }
  // Removes the Case's rows, then its directory (#816). Rejects with code
  // CASE_FILES_LEFT, naming the directory, when the rows went and it did not.
  'cases:delete': { args: [id: string]; result: boolean }
  // Removes the seeded demonstration case and its artifacts (#405, W19).
  // Separate from cases:delete because it also drops the tags only the demo
  // carries. Refuses any case that is not flagged `is_demo`, returning false.
  'cases:deleteDemo': { args: [id: string]; result: boolean }
  // With a passphrase, the file is the same archive encrypted in the age format (ADR-0071). An
  // empty one is refused with code EMPTY_PASSPHRASE.
  'cases:exportArchive': {
    args: [caseId: string, passphrase?: string]
    result: ArchiveExportResult
  }
  // Null when the file picker was cancelled. An encrypted archive is answered as that and nothing
  // more, and `cases:openEncryptedArchive` then gives its report.
  'cases:inspectArchive': { args: []; result: ArchiveInspectReport | EncryptedArchive | null }
  // Refused with a code when the passphrase gives no archive: `passphrase-or-header`, where another
  // try can help, and `contents`, `unsupported-lock` or `encrypted-again`, where none can. A file
  // that decrypts to something this build cannot report on rejects with no code, and so does one
  // that there is too little free memory to decrypt.
  'cases:openEncryptedArchive': {
    args: [archivePath: string, passphrase: string]
    result: ArchiveInspectReport
  }
  // The passphrase is for an encrypted archive only. It decrypts the file again, so it is refused
  // as `cases:openEncryptedArchive` is when the file no longer opens.
  'cases:importArchive': {
    args: [archivePath: string, overrideTamper: boolean, passphrase?: string]
    result: { newCaseId: string }
  }
  'cases:recentActivity': { args: [limit?: number]; result: RecentActivityEvent[] }
  'cases:getAutoCapturePolicy': { args: [caseId: string]; result: CaseAutoCapturePolicy }
  'cases:setAutoCapturePolicy': {
    args: [params: SetAutoCapturePolicyParams]
    result: CaseAutoCapturePolicy
  }
  // Builds link and header search records for the Case's Captures that lack them
  // (docs/plans/2026-10-09-case-retrieval-first-slice.md, D5).
  'cases:ensureSearchFields': { args: [caseId: string]; result: FieldBuildSummary }
  // Searches the Case's link and header records (the same plan, D6).
  'cases:searchFields': { args: [caseId: string, query: string]; result: FieldSearchResult }
  // Checks one field record against the stored files (the same plan, D7).
  'cases:checkFieldHit': { args: [fieldId: number]; result: FieldHitCheck }
  // The Case's unreviewed Captures in the view's four groups (the same plan, D8).
  'cases:listUnreviewed': {
    args: [caseId: string, rareLimit: number]
    result: UnreviewedCaptures
  }

  'captures:list': { args: [caseId: string]; result: Capture[] }
  'captures:get': { args: [id: string]; result: Capture | undefined }
  'captures:delete': { args: [id: string]; result: CaptureDeleteResult }
  'captures:getContent': {
    args: [captureId: string, type: 'html' | 'png' | 'txt']
    result: string | null
  }
  'captures:getThumbnail': { args: [captureId: string]; result: string | null }
  'captures:matchingSelectorsForCase': {
    args: [caseId: string]
    result: Record<string, Selector[]>
  }
  'captures:download': { args: [captureId: string]; result: string | null }
  'captures:downloadPdf': { args: [captureId: string]; result: string | null }
  'captures:downloadScreenshot': { args: [captureId: string]; result: string | null }
  'captures:openExternal': { args: [url: string]; result: void }
  'captures:countsByCase': { args: []; result: Record<string, number> }
  'captures:toggleFavorite': { args: [captureId: string]; result: boolean }
  'captures:isFavorite': { args: [captureId: string]; result: boolean }
  'captures:listFavorites': { args: [caseId: string]; result: string[] }
  'captures:verify': { args: [captureId: string]; result: HashVerification }
  'captures:getMhtmlUrl': { args: [captureId: string]; result: string | null }
  'captures:getHtmlUrl': { args: [captureId: string]; result: string | null }
  'captures:getLinks': { args: [captureId: string]; result: CaptureLinks | null }
  'captures:listMhtmlParts': { args: [captureId: string]; result: MhtmlPartsListing | null }
  'captures:getMethodFacts': { args: [captureId: string]; result: CaptureMethodRead | null }
  'captures:trustedTime': {
    args: [captureId: string]
    result: Pick<HashVerification, 'trustedTime' | 'tsaName' | 'stampedAt'> | null
  }
  'captures:testPipeline': { args: []; result: SelfTestResult }
  'captures:testHttp': { args: []; result: SelfTestResult }
  'captures:deleteMany': { args: [payload: CaptureBatchPayload]; result: BatchDeleteResult }
  'captures:duplicate': { args: [captureId: string]; result: DuplicateCaptureResult }
  'captures:setFavoriteMany': {
    args: [payload: CaptureBatchPayload & { favorite: boolean }]
    result: BatchCountResult
  }

  'recapture:enqueue': { args: [payload: RecaptureEnqueuePayload]; result: EnqueueResult }
  'recapture:queueStatus': { args: []; result: RecaptureQueueStatus }
  'recapture:enqueueCaptures': {
    args: [payload: RecaptureCapturesPayload]
    result: EnqueueResult
  }
  'recapture:listJobs': { args: [query: RecaptureListJobsQuery]; result: BackgroundJobView[] }
  'recapture:listBatches': { args: []; result: BackgroundBatch[] }
  'recapture:resume': {
    args: [payload: { batchId: string }]
    result: { resumed: number; reason?: string }
  }
  'recapture:dismiss': { args: [target: RecaptureJobTarget]; result: { dismissed: number } }
  'recapture:cancel': { args: [target: RecaptureJobTarget]; result: RecaptureCancelResult }
  'recapture:retry': {
    args: [target: RecaptureRetryTarget]
    result: { retried: number; reason?: string }
  }

  'tags:list': { args: []; result: Tag[] }
  'tags:create': { args: [params: CreateTagParams]; result: Tag }
  'tags:update': { args: [params: UpdateTagParams]; result: Tag | undefined }
  'tags:delete': { args: [id: string]; result: boolean }
  'tags:addToCapture': { args: [params: CaptureTagParams]; result: void }
  'tags:removeFromCapture': { args: [params: CaptureTagParams]; result: void }
  'tags:getForCapture': { args: [captureId: string]; result: Tag[] }
  'tags:countForCase': { args: [caseId: string]; result: number }
  'tags:usageCountsForCase': { args: [caseId: string]; result: Record<string, number> }
  'tags:captureMatrix': { args: [caseId: string, limit: number]; result: Record<string, string[]> }
  'tags:addToCaptures': {
    args: [payload: CaptureBatchPayload & { tagId: string }]
    result: BatchCountResult
  }
  'tags:removeFromCaptures': {
    args: [payload: CaptureBatchPayload & { tagId: string }]
    result: BatchCountResult
  }
  // tagId -> how many of these captures carry it (#665). A tag no selected
  // capture carries is absent, not zero.
  'tags:countsForCaptures': {
    args: [payload: CaptureBatchPayload]
    result: Record<string, number>
  }
  // Create-or-reuse by name (#665). `tags:create` is create-only and fails
  // with TAG_NAME_TAKEN on a taken name, so a picker that lets the operator
  // type a name has to resolve the collision in main rather than race a
  // client-side lookup (#811).
  'tags:findOrCreate': { args: [params: CreateTagParams]; result: Tag }
  'tags:applyToNote': { args: [params: ApplyTagToNoteParams]; result: ApplyTagToNoteResult }
  'tags:removeFromNote': { args: [params: NoteTagParams]; result: RemoveTagFromNoteResult }
  // Undo of a removal: this installation's application again, and nothing on the Capture (#2284).
  'tags:restoreToNote': { args: [params: NoteTagParams]; result: void }
  'tags:getForNote': { args: [noteId: string]; result: Tag[] }
  // noteId -> its tags and who applied each, for every tagged note in the case
  // (#859, #2284). A note with no tag is absent.
  'tags:noteTagsForCase': { args: [caseId: string]; result: Record<string, NoteTag[]> }
  'tags:merge': { args: [params: MergeTagsParams]; result: MergeTagsResult }
  // Union, not intersection: the ids of every capture in the case carrying any
  // of these tags (#918). Unbounded, unlike `tags:captureMatrix`.
  'tags:capturesWithAnyTag': { args: [caseId: string, tagIds: string[]]; result: string[] }
  'persona:list': { args: []; result: Persona[] }
  'persona:create': { args: [params: CreatePersonaParams]; result: Persona }
  'persona:update': { args: [params: UpdatePersonaParams]; result: Persona | undefined }
  'persona:delete': { args: [id: string]; result: boolean }
  // null when the operator cancelled the file dialog.
  'persona:import': { args: [personaId: string]; result: PersonaImportResult | null }
  // The import from an installed browser (#2947): its profiles, the sites of one, and the import of
  // picked sites. No path, cookie name or cookie value crosses.
  'persona:browserProfiles': { args: []; result: BrowserImportProfile[] }
  'persona:browserSites': { args: [profileId: string]; result: BrowserImportSite[] }
  'persona:importFromBrowser': {
    args: [params: ImportFromBrowserParams]
    result: PersonaBrowserImportResult
  }
  'persona:storageState': { args: []; result: PersonaStorageState }
  'persona:describe': { args: [personaId: string]; result: PersonaCookieSummary }
  // The sign-ins whose Persona has no row, and the clear of one (#2637). The clear is refused for
  // an id that is not on the list.
  'persona:keptSignIns': { args: []; result: KeptSignIn[] }
  'persona:clearKeptSignIn': { args: [personaId: string]; result: void }

  'selectors:list': { args: [caseId: string]; result: Selector[] }
  'selectors:get': { args: [id: string]; result: Selector | undefined }
  'selectors:create': { args: [params: CreateSelectorParams]; result: Selector }
  'selectors:update': { args: [params: UpdateSelectorParams]; result: Selector | undefined }
  // The id of the backfill pass once it is scheduled — not once it has finished.
  // The pass ending is the `event:selector:rematched` push whose `passId` is this
  // id; null means the selector id was unknown, so no pass was scheduled and no
  // event will ever arrive.
  'selectors:rescan': { args: [id: string]; result: string | null }
  // The last rescan the Operator started that ran with the Selector's present pattern (#1136), or
  // null when there is none.
  'selectors:latestRescan': { args: [selectorId: string]; result: SelectorRescan | null }
  'selectors:delete': { args: [id: string]; result: boolean }
  'selectors:listActive': { args: []; result: ActiveCaseSelectors[] }
  'selectors:matchCounts': { args: [caseId: string]; result: Record<string, number> }
  'selectors:matchingCaptures': {
    args: [caseId: string, selectorIds: string[]]
    result: string[]
  }
  'selectors:coverage': { args: [caseId: string]; result: { matched: number; total: number } }
  'selectors:captureMatrix': {
    args: [caseId: string, limit: number]
    result: Record<string, string[]>
  }
  'selectors:bulkCreate': { args: [params: BulkCreateSelectorsParams]; result: Selector[] }
  'selectors:exportMatches': {
    args: [caseId: string, selectorId?: string]
    result: { exported: boolean; path?: string }
  }

  // A Case's to-do list, open items first (#41). An update or a delete of an item that is gone is
  // refused with NOT_FOUND.
  'todos:list': { args: [caseId: string]; result: Todo[] }
  'todos:create': { args: [params: CreateTodoParams]; result: Todo }
  'todos:update': { args: [params: UpdateTodoParams]; result: Todo }
  'todos:delete': { args: [id: string]; result: void }

  'notes:list': { args: [caseId: string]; result: Note[] }
  'notes:get': { args: [id: string]; result: Note | undefined }
  'notes:create': { args: [params: CreateNoteParams]; result: Note }
  'notes:update': { args: [params: UpdateNoteParams]; result: Note | undefined }
  'notes:delete': { args: [id: string]; result: boolean }
  'notes:count': { args: [caseId: string]; result: number }
  'notes:search': { args: [caseId: string, query: string]; result: Note[] }
  'notes:references': { args: [noteId: string]; result: NoteReference[] }
  'notes:backlinks': { args: [params: NoteBacklinksParams]; result: NoteBacklink[] }
  'notes:backlinkCounts': { args: [caseId: string]; result: NoteBacklinkCount[] }
  'notes:referenceEdges': { args: [caseId: string]; result: NoteReferenceEdge[] }
  // Who deleted each Capture of a Case, from the signed chains (#2540).
  'notes:captureDeletions': { args: [caseId: string]; result: CaptureDeletion[] }
  // The pin notes of a Case that hold a text, grouped by Capture (#2548).
  'notes:searchPins': { args: [caseId: string, query: string]; result: Note[] }

  'session:snapshot': { args: []; result: SessionStateEvent }
  'session:activateCase': { args: [caseId: string]; result: SessionStateEvent }
  'session:start': { args: []; result: SessionStateEvent }
  'session:stop': { args: []; result: SessionStateEvent }

  'pairing:state': { args: []; result: PairingState }
  'pairing:showCode': { args: []; result: PairingState }
  'pairing:remove': { args: [id: string]; result: PairingState }

  'launchedBrowser:list': { args: []; result: LaunchedBrowserOption[] }
  // null when the Operator cancelled the file dialog.
  'launchedBrowser:chooseExecutable': { args: []; result: LaunchedBrowserOption | null }
  // Why the executable saved in Settings is not listed, when it is a browser Birdbrain does not
  // support; null otherwise.
  'launchedBrowser:chosenRefusal': { args: []; result: string | null }
  'launchedBrowser:status': { args: []; result: LaunchedBrowserStatus }
  // `options.connection` is the pipe or port mode (ADR-0034, amended 2026-12-01). A launch that
  // joins a running Capture Session must ask for that session's connection, and name its
  // passive rule. With `options.personaId` the browser runs on that Persona's browser profile;
  // without, on a throwaway one. With `options.passive` it takes passive Captures by that rule
  // (#600); a value that is not a rule is refused.
  'launchedBrowser:launch': {
    args: [executablePath: string, options: LaunchedBrowserLaunchOptions]
    result: LaunchedBrowserStatus
  }
  // Stops a launch that is still starting; the launch then fails as BROWSER_LAUNCH_CANCELLED.
  'launchedBrowser:cancelLaunch': { args: []; result: LaunchedBrowserStatus }
  // Ends the Capture Session, and settles once the browser has exited or Birdbrain has given up.
  'launchedBrowser:endSession': { args: []; result: LaunchedBrowserStatus }
  // Rechecks the browsers left running from an earlier run.
  'launchedBrowser:checkLeftovers': { args: []; result: LaunchedBrowserLeftover[] }
  // true once the panel is out; false while no launched browser is open.
  'launchedBrowser:popOut': { args: []; result: boolean }
  'launchedBrowser:showPopOut': { args: []; result: void }
  'launchedBrowser:dock': { args: []; result: void }
  'launchedBrowser:popOutState': { args: []; result: boolean }
  // A clicked Capture of one tab; resolves with the status that holds its progress. Refused,
  // with a code, when no browser is open or the platform offers no launched Capture.
  'launchedBrowser:capture': {
    args: [targetId: string, request: { scrollToLoad: boolean }]
    result: LaunchedBrowserStatus
  }

  'search:query': { args: [caseId: string, query: string]; result: Capture[] }

  'settings:get': { args: []; result: BirdbrainSettings }
  'settings:update': { args: [partial: Partial<BirdbrainSettings>]; result: BirdbrainSettings }
  'settings:reset': { args: []; result: BirdbrainSettings }
  'settings:getIdentity': { args: []; result: OperatorIdentity }
  'settings:chooseStoragePath': { args: []; result: string | null }

  'export:preflight': {
    args: [caseId: string, captureIds?: string[]]
    result: ExportDialogPreflight
  }
  'export:generate': { args: [caseId: string, options: ExportOptions]; result: ExportResult }

  'wayback:lookup': { args: [captureId: string]; result: WaybackLookupResult }
  'wayback:lookupLink': {
    args: [params: LookupWaybackLinkParams]
    result: WaybackLinkLookupResult
  }
  'wayback:lookupLinks': {
    args: [params: LookupWaybackLinksParams]
    result: WaybackLinkBatchResult
  }
  'wayback:cancelLookupLinks': { args: [captureId: string]; result: boolean }
  'wayback:list': { args: [captureId: string]; result: WaybackRef[] }
  'wayback:listForCase': { args: [caseId: string]; result: CaseWaybackRef[] }
  'wayback:pin': { args: [params: PinWaybackSnapshotParams]; result: WaybackRef }
  'wayback:unpin': { args: [refId: string]; result: boolean }

  'annotations:get': { args: [captureId: string]; result: AnnotationsBundle }
  // Null when the save left this installation with no layer, as one with no shapes does.
  'annotations:save': { args: [params: SaveAnnotationsParams]; result: CaptureAnnotations | null }
  'annotations:delete': { args: [captureId: string]; result: void }
  'annotations:upsertPin': { args: [params: UpsertAnnotationPinParams]; result: AnnotationPin }
  'annotations:deletePin': { args: [pinId: string, captureId: string]; result: void }
  'annotations:restorePin': {
    args: [pinId: string, captureId: string]
    result: AnnotationPin
  }

  'extractedData:categories': { args: [caseId: string]; result: ExtractedDataCategory[] }
  'extractedData:subcategories': {
    args: [caseId: string, category: string]
    result: ExtractedDataSubcategory[]
  }
  'extractedData:items': {
    args: [caseId: string, category: string, subcategory: string]
    result: ExtractedDataItem[]
  }
  'extractedData:count': { args: [caseId: string]; result: number }
  'extractedData:search': {
    args: [caseId: string, query: string]
    result: ExtractedDataSearch
  }
  'extractedData:reprocess': {
    args: [caseId: string]
    result: { processed: number; failed: string[] }
  }

  'db:stats': { args: []; result: DbStats }
  'db:tableRows': { args: [params: DbTableRowsParams]; result: DbTableRowsResult }
  'db:createRow': { args: [params: DbCreateRowParams]; result: Record<string, unknown> }
  'db:updateRow': { args: [params: DbUpdateRowParams]; result: boolean }
  'db:deleteRow': { args: [params: DbRowIdentifier]; result: boolean }
  'db:vacuum': { args: []; result: { freedBytes: number } }
  'db:rebuildFts': { args: []; result: DbRebuildFtsResult }
  'db:integrityCheck': { args: []; result: { ok: boolean; issues: string[] } }
  'db:purgeArchived': { args: []; result: { casesDeleted: number; capturesDeleted: number } }
  'db:findOrphans': { args: []; result: OrphanReport }
  'db:cleanOrphans': {
    args: [report: OrphanReport]
    result: { dbRecordsRemoved: number; filesRemoved: number }
  }
  'db:findDriftedNotes': { args: []; result: NoteDriftReport }
  'db:repairDriftedNotes': { args: []; result: NoteRepairResult }
  'db:backup': { args: []; result: { path: string } | null }
  'db:restore': { args: []; result: DbRestoreResult | { restored: false } }
  'db:snapshots': { args: []; result: DbSnapshot[] }
  'db:restoreSnapshot': {
    args: [params: DbRestoreSnapshotParams]
    result: DbRestoreResult
  }
  // False when a restore left the app running with no database open.
  'db:isOpen': { args: []; result: boolean }
  'db:quit': { args: []; result: void }
  'dbRecovery:state': { args: []; result: DbRecoveryState }
  'dbRecovery:keepUnreadable': { args: [fileName: string]; result: DbRecoveryKeepResult }
  'dbRecovery:restore': { args: [fileName: string]; result: DbRecoveryRestoreResult }
  'dbRecovery:startAsIs': { args: []; result: DbRecoveryStartResult }
  'dbRecovery:startEmpty': { args: []; result: DbRecoveryEmptyStartResult }
  'dbRecovery:openCopiesFolder': { args: []; result: void }
  'dbRecovery:openDataFolder': { args: []; result: void }
  'dbRecovery:quit': { args: []; result: void }
  'db:exportTable': { args: [params: DbExportTableParams]; result: { path: string } | null }

  'shell:showItemInFolder': { args: [path: string]; result: void }
  'shell:openPath': { args: [path: string]; result: void }

  'clipboard:writeText': { args: [text: string]; result: void }

  'extension:path': { args: []; result: string }
  'extension:openFolder': { args: []; result: void }

  'exhibits:inventory': { args: [caseId: string]; result: CaseInventory }
  'exhibits:verify': { args: [caseId: string, exhibitId: string]; result: ExhibitVerification }
  // `id` is an Exhibit's or a pooled file's. Main resolves the path from that row.
  'exhibits:readImage': { args: [caseId: string, id: string]; result: StoredImageResult }
  // The path written, or null when the dialog was canceled.
  'exhibits:saveCopy': { args: [caseId: string, exhibitId: string]; result: string | null }
  'exhibits:readPdf': { args: [caseId: string, id: string]; result: StoredPdfResult }
  'exhibits:readPdfVersions': {
    args: [caseId: string, id: string]
    result: StoredPdfVersionsResult
  }
  'exhibits:readPdfFiles': { args: [caseId: string, id: string]; result: StoredPdfFilesResult }
  'exhibits:readExif': { args: [caseId: string, id: string]; result: StoredExifResult }
  'exhibits:readToolReport': {
    args: [caseId: string, exhibitId: string]
    result: ExhibitToolReportResult
  }
  'exhibits:recordToolReport': {
    args: [caseId: string, exhibitId: string]
    result: ToolReportRecording
  }

  'manifest:snapshot': { args: [caseId: string]; result: CaseManifestSnapshot }

  'sharing:getSyncState': { args: [caseId: string]; result: SyncState }
  // `ownerMemberCode` is read on the first invite for a Case only, when the
  // Owner's own member-add is written.
  'sharing:createInvite': {
    args: [caseId: string, ownerMemberCode?: string]
    result: SharingInvite
  }
  'sharing:cancelInvite': { args: [caseId: string, inviteId: string]; result: void }
  'sharing:readInvite': { args: [invite: string]; result: SharingInvitePreview }
  'sharing:join': { args: [invite: string]; result: SharingJoinResult }
  'sharing:approveJoin': {
    args: [caseId: string, requestId: string, memberCode: string]
    result: CaseMember
  }
  'sharing:declineJoin': { args: [caseId: string, requestId: string]; result: void }
  'sharing:revoke': { args: [caseId: string, installationId: string]; result: CaseMember }
  'sharing:excludeExhibit': {
    args: [caseId: string, exhibitId: string, reason?: string]
    result: SharingExclusion
  }
  'sharing:syncNow': { args: [caseId: string]; result: SharingSyncOutcome[] }
  'sharing:getMembers': { args: [caseId: string]; result: SharingMembers }
  'sharing:isAvailable': { args: []; result: boolean }
  // An http(s) URL, or '' for the default public relays. Refuses
  // `relay-url-invalid`; the next transport start uses the stored value.
  'sharing:setRelayUrl': { args: [relayUrl: string]; result: void }

  // Case investigation (engine plan, E10); served by the fake engine in unpackaged builds.
  'investigation:getRevision': { args: [caseId: string]; result: CaseRevision }
  'investigation:getView': { args: [caseId: string]; result: InvestigationView }
  'investigation:getSpan': { args: [caseId: string, spanId: string]; result: SpanDetail }
  'investigation:checkSpan': { args: [caseId: string, spanId: string]; result: ClaimCheck }
  // Resolves the run id once the run starts; the outcome is the run's last progress event.
  'investigation:startRun': { args: [request: RunRequest]; result: string }
  'investigation:cancelRun': { args: [caseId: string, runId: string]; result: void }
  'investigation:getChanges': { args: [caseId: string, runId: string]; result: CaseChange[] }
  'investigation:decideJoint': { args: [params: DecideJointParams]; result: CaseRevision }
  'investigation:decideSpan': { args: [params: DecideSpanParams]; result: CaseRevision }
  'investigation:chooseSubject': { args: [params: ChooseSubjectParams]; result: CaseRevision }
  'investigation:addSubject': { args: [params: AddSubjectParams]; result: CaseRevision }
  'investigation:keepSubject': { args: [params: KeepSubjectParams]; result: CaseRevision }
  'investigation:setSourceClass': { args: [params: SetSourceClassParams]; result: CaseRevision }
  'investigation:setCopyMark': { args: [params: SetCopyMarkParams]; result: CaseRevision }
  'investigation:setWithheld': { args: [params: SetWithheldParams]; result: CaseRevision }
  'investigation:listOwnIdentifiers': { args: [caseId: string]; result: OwnIdentifierEntry[] }
  'investigation:markOwnIdentifier': {
    args: [params: MarkOwnIdentifierParams]
    result: CaseRevision
  }
  'investigation:unmarkOwnIdentifier': {
    args: [params: UnmarkOwnIdentifierParams]
    result: CaseRevision
  }

  // The open-file dialog lives in the handler; an empty list is a cancel.
  'staging:upload': { args: [caseId: string]; result: StagingFile[] }
  'staging:commit': { args: [caseId: string, stagingIds: string[]]; result: StagingCommitResult }
  'staging:discard': {
    args: [caseId: string, stagingIds: string[]]
    result: StagingDiscardResult
  }
  'staging:readToolReport': {
    args: [caseId: string, stagingId: string]
    result: StagingToolReportResult
  }

  'app:getVersion': { args: []; result: string }
  // The deep link that came in before the main window could follow one, given once. From this call
  // on, main sends that window each new one as event:deepLinkNavigate.
  'app:takeDeepLink': { args: []; result: DeepLinkTarget | null }
  // Whether a note on the main window's page has text that is not stored yet (#650).
  'app:noteUnsaved': { args: [unsaved: boolean]; result: void }
  // The answer to event:saveNotes: whether every note is stored now.
  'app:notesSaved': { args: [requestId: number, saved: boolean]; result: void }
  'diagnostics:get': { args: []; result: DiagnosticsSnapshot }
  'diagnostics:log': { args: [payload: RendererLogPayload]; result: string }
  'diagnostics:recent': { args: [limit: number]; result: LogEntry[] }
  'diagnostics:revealLog': { args: []; result: void }
  'diagnostics:exportLogs': { args: []; result: { path: string } | null }
  'diagnostics:openStorageRoot': { args: []; result: void }
  'diagnostics:lastSession': { args: []; result: SessionRecord | null }
  'diagnostics:createReport': {
    args: [input: BugReportInput]
    result: BugReportResult | null
  }
  'diagnostics:unreconciledDeletions': { args: []; result: UnreconciledDeletionReport }
  'diagnostics:probeStorageRoot': { args: []; result: StorageProbeReport }

  'updates:getStatus': { args: []; result: UpdateStatus }
  'updates:check': { args: []; result: UpdateStatus }
  'updates:download': { args: []; result: void }
  'updates:install': { args: []; result: void }

  'egress:vpnStatus': { args: []; result: VpnStatus }
  'egress:checkVpnWarning': {
    args: [target: VpnWarningTarget, occasion: VpnWarningOccasion]
    result: VpnWarningCheck
  }
  'egress:answerVpnWarning': { args: [answer: VpnWarningAnswer]; result: void }
}

export type ContractedChannel = keyof IpcInvokeContract

// --- Refusal codes ----------------------------------------------------------
//
// The codes a channel's callers read through refusalCode() below. A refusal's
// code reaches the renderer on every channel (IpcRefusal above), but
// refusalCode() reports only a code named here, typed as the channel's union,
// so a branch on its result for a code this table does not name fails to
// compile. A code no caller reads needs no entry. The sharing channels refuse
// with SHARING_ERROR_CODES (types.ts), which the sharing screens read with
// their own sharingErrorCode.
export const IPC_REFUSALS = {
  'cases:openEncryptedArchive': ['passphrase-or-header'],
  'persona:import': ['PERSONA_COOKIE_FILE_UNSUPPORTED', 'PERSONA_BROWSER_OPEN'],
  'persona:browserSites': [
    'SOURCE_BROWSER_RUNNING',
    'COOKIE_STORE_UNREADABLE',
    'SOURCE_PROFILE_UNKNOWN'
  ],
  'persona:importFromBrowser': [
    'SOURCE_BROWSER_RUNNING',
    'COOKIE_STORE_UNREADABLE',
    'SOURCE_PROFILE_UNKNOWN',
    'NO_SITE_PICKED',
    'SITE_UNKNOWN',
    'KEY_REFUSED',
    'KEYRING_LOCKED',
    'KEY_MISSING',
    'KEYRING_UNAVAILABLE',
    'PROFILE_NOT_STATED_SOLE',
    'PERSONA_BROWSER_OPEN',
    'PERSONA_PROFILE_IN_USE'
  ],
  'persona:delete': ['PERSONA_BROWSER_OPEN', 'PERSONA_PROFILE_IN_USE'],
  'persona:clearKeptSignIn': ['PERSONA_BROWSER_OPEN', 'PERSONA_PROFILE_IN_USE'],
  'launchedBrowser:launch': [
    'BROWSER_NOT_FOUND',
    'BROWSER_UNRECOGNIZED',
    'BROWSER_BELOW_FLOOR',
    'BROWSER_NO_CONNECTION',
    'BROWSER_ALREADY_RUNNING',
    'BROWSER_LAUNCH_CANCELLED',
    'BROWSER_PORT_NOT_OURS',
    'BROWSER_SWITCHES_ADDED',
    'BROWSER_SWITCHES_UNCHECKED',
    'BROWSER_CONNECTION_MISMATCH',
    'PERSONA_NOT_FOUND',
    'PERSONA_PROFILE_IN_USE',
    'EGRESS_PROXY_UNREACHABLE',
    'EGRESS_PROXY_INVALID',
    'EGRESS_WEBRTC_CANDIDATE',
    'EGRESS_WEBRTC_UNCHECKED',
    'EGRESS_BYPASS',
    'EGRESS_UNWATCHED',
    'EGRESS_UNAVAILABLE'
  ]
} as const satisfies { readonly [C in ContractedChannel]?: readonly string[] }

export type RefusingChannel = keyof typeof IPC_REFUSALS
export type RefusalCode<C extends RefusingChannel> = (typeof IPC_REFUSALS)[C][number]

// The code of a refused call, when the table names it for this channel.
// Undefined for any other rejection, so a caller that names refusals falls
// back to the message.
export function refusalCode<C extends RefusingChannel>(
  err: unknown,
  channel: C
): RefusalCode<C> | undefined {
  const code = (err as { code?: unknown } | null)?.code
  const named: readonly string[] = IPC_REFUSALS[channel]
  return typeof code === 'string' && named.includes(code) ? (code as RefusalCode<C>) : undefined
}

// Every declared channel is either an invoke channel with a contract entry or a
// main→renderer event. A new IPC_CHANNELS entry that is neither makes this type
// non-empty, and the assignment below fails to compile.
type UndeclaredChannel = Exclude<IpcChannel, ContractedChannel | IpcEventChannel>
type AssertNever<T extends never> = T
export type ChannelsAreExhaustive = AssertNever<UndeclaredChannel>

// The other direction: every contract entry has its IPC_CHANNELS constant. The
// bridge type is built from the contracts and the bridge object from
// IPC_CHANNELS, so an entry with no constant would be a typed method that does
// not exist at runtime.
type ChannelWithNoConstant = Exclude<ContractedChannel | IpcEventChannel, IpcChannel>
export type ContractIsDeclared = AssertNever<ChannelWithNoConstant>

// --- Event contract ---------------------------------------------------------
//
// Main → renderer pushes, kept separate from the invoke map: these carry a
// single payload and have no reply. The preload subscribe helpers derive their
// callback types from here.
export interface IpcEventContract {
  'event:exportProgress': ExportProgressEvent
  'event:archiveProgress': ArchiveProgressEvent
  // A quit or a close of the window waits for the answer, app:notesSaved.
  'event:saveNotes': { requestId: number }
  'event:newCapture': Capture
  'event:sessionStateChanged': SessionStateEvent
  'event:extensionConnection': ExtensionConnectionEvent
  'event:pairingChanged': PairingState
  'event:extensionAttach': ExtensionAttachEvent
  'event:captureActivity': CaptureEvent
  'event:recaptureJob': BackgroundJobView
  'event:selector:rematched': SelectorRematchedEvent
  'event:deepLinkNavigate': DeepLinkTarget
  'event:updateStatus': UpdateStatus
  'event:guestFrameReplaced': GuestFrameReplacedEvent
  'event:guestMouseDown': GuestMouseDownEvent
  'event:guestMouseUp': GuestMouseUpEvent
  'event:guestFindPins': GuestFindPinsEvent
  'event:guestCopyUrl': GuestCopyUrlEvent
  'event:webviewRequestsBlocked': WebviewRequestsBlockedEvent
  'event:logEntry': LogEntry
  // Shared Cases (#1810): any invite, pending join or roster change in a
  // Case, and each step of a join in flight.
  'event:sharingChanged': SharingChangedEvent
  'event:sharingJoinProgress': SharingJoinProgressEvent
  'event:investigationProgress': RunProgressEvent
  'event:waybackLinkProgress': WaybackLinkProgressEvent
  'event:launchedBrowserStatus': LaunchedBrowserStatus
  'event:launchedBrowserPopOut': LaunchedBrowserPopOutEvent
  // The capture shortcut found more than one tab it could take, or none.
  'event:launchedBrowserPickTab': null
}

export type IpcEventChannel = keyof IpcEventContract
