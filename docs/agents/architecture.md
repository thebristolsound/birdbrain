# Architecture

Electron + React 19 + TanStack Router + React Query + Chrome Extension + SQLite (better-sqlite3).

### Process model

- **Main process** (`src/main/`) - Electron main, SQLite database, Hono capture server, settings, export
- **Preload** (`src/preload/`) - IPC bridge exposing typed channels to renderer via `window.birdbrain`
- **Renderer** (`src/renderer/`) - React 19 + Tailwind v4 + Zustand + TanStack Router + React Query
- **Chrome extension** (`extension/`) - Content script + background service worker + popup that sends captures to the Hono server

Paths in this document are repository-root relative.

### Key directories

```
src/main/services/           # Main-process services: captureServer, captureStore, storage, export, pdfExport,
                             #   settings, manifest, captureLifecycle, captureRow, selectorLifecycle, recapture,
                             #   annotations, caseArchive, zip/zipRead, timestamp/trustedTime,
                             #   signingKey, certification, waybackMachine, diagnostics, updater, deepLink,
                             #   noteAnchorResolver, logSafe
src/main/services/db/        # Data access layer — see "Database" below (core, migrations, per-domain repos, dbAdmin)
src/main/services/extraction/ # Extracted-data pipeline (source, IOC adapter, sanitizer, validators)
src/main/services/pdfReader/ # Reads a stored PDF in a utility process of its own, through src/packages/pdf-document/:
                             #   its text and metadata, its earlier versions, and the files packed in it, each in
                             #   a process apart; derivations.ts makes the text and metadata a commit signs
src/main/services/derivationRecorder.ts # Stores and signs what was computed from an Exhibit, at its commit or when the Operator asks
src/main/services/derivedFileRecovery.ts # Restores the database row of a Derived File its Exhibit's author signed, when the row is lost
src/main/services/toolReportReading.ts # Reads a committed tool report, or its stored list, for the Data screen
src/main/services/toolReportRecording.ts # Stores and signs the list of a tool report, at its commit or when the Operator asks
src/main/services/exifReader/ # Reads a stored image's EXIF data in a utility process of its own, through src/packages/image-exif/;
                             #   derivations.ts makes the file a commit signs of what the image states
src/main/ipcHandlers.ts      # All IPC handler registrations
src/main/ipc/                # Handler tables by domain (handlers.ts: the table type and its registrar)
src/main/ipcWrap.ts          # handle() wrapper + IpcFailure error envelope
src/shared/types.ts          # Cross-process domain types (Case, Capture, Tag, Selector, Note, Settings, etc.)
src/shared/ipc.ts            # IPC channel definitions and payload types
src/shared/constants.ts      # Constants (CAPTURE_SERVER_PORT, MAX_MHTML_SIZE, MANIFEST_FILENAME, etc.)
src/shared/schemas.ts        # Zod schemas validating settings and imported/exported documents
src/shared/noteDoc.ts        # Rich-text note document model + body derivation
src/shared/noteAnchor.ts     # Note anchor model + text-anchor resolution
src/shared/verify/           # Evidence-package verification (canonicalJson, manifestChain, signature, timestampToken)
src/verifier/cli.ts          # Standalone verifier CLI entry point
src/packages/                # Deep-module packages (entry points at the root, lib/ and tests/ private)
src/renderer/routes/         # TanStack Router route definitions (root tree plus captures route module)
src/renderer/stores/         # Zustand stores (appStore.ts, statusStore.ts)
src/renderer/hooks/          # React hooks for theme, search, filters, viewport, favorites, session restore, server status, etc.
src/renderer/lib/            # React Query client, query/mutation factories, motion presets, formatting helpers
src/renderer/components/     # UI organized by feature — see "UI components" below
extension/src/               # Chrome extension source (background, content, popup, options, toast, utils/api, utils/headers)
tests/                       # Vitest unit tests
e2e/                         # Playwright E2E tests
docs/                        # Project decisions and contributor guides (see docs/README.md)
```

Packages are deep modules - see [src/packages/README.md](../../src/packages/README.md) before adding or importing one.

### Path aliases

- `@main/*` → `src/main/*` (main + preload)
- `@shared/*` → `src/shared/*` (all processes)
- `@renderer/*` → `src/renderer/*` (renderer only)

### IPC pattern

All renderer↔main communication uses typed IPC channels defined in `src/shared/ipc.ts`. Channels follow `domain:action` naming (e.g., `cases:create`, `selectors:create`). Event channels (main→renderer) use `event:` prefix.

**Domains** (read `IPC_CHANNELS` in `src/shared/ipc.ts` for the authoritative list): cases, captures, recapture, tags, search, settings, export, selectors, notes, wayback, extractedData, annotations, extension, shell, exhibits, manifest, staging, app, diagnostics, updates, db — plus the `event:` main→renderer channels.

The preload script exposes these via `window.birdbrain` with typed invoke/on methods. It builds that object from `IPC_CHANNELS` and names no channel, and `src/shared/birdbrainApi.ts` derives the `BirdbrainAPI` type from the contract by the same rule, naming only the channels in its exceptions table. The path comes from the channel name: `domain:action` sits at `window.birdbrain.<domain>.<action>`, an event `event:<name>` sits at `window.birdbrain.on<Name>`, and `tests/preload/bridge.test.ts` fails any other placement. A channel off that rule needs an entry in `BRIDGE_PATH_EXCEPTIONS` (`src/shared/birdbrainApi.ts`) and a matching one in that test: in its own `METHOD_NAME_EXCEPTIONS` when the method name differs from the channel's action, and in its `ROOT_LEVEL_LEAVES` when the key sits at the top level. A top-level key is a reviewed contract decision; `search` is one, so `window.birdbrain.search` is a function and holds no `search:*` channel besides `search:query`. Go-to-definition on a bridge method finds nothing, because the type renames each channel to its method; search for the channel string instead.

A handler refuses a call by throwing `IpcFailure(message, code)`. The preload rejects every refused call with a plain `{ message, code }` object, because the context bridge keeps only an Error's message. A throw that `handle()` does not turn into a refusal is a defect, and reaches the renderer as an Error with no code. The preload removes the text Electron puts before a defect's message, which is `Error invoking remote method '<channel>': ` and one class name ending in `Error`, so the renderer reads the message that was thrown. An error thrown with no message arrives as its class name. Renderer code calls invoke methods through `birdbrain` from `@renderer/lib/birdbrain`, which turns that object back into an Error that carries `.code`. ESLint fails a direct reference to `window.birdbrain` elsewhere under `src/renderer/` (dotted, computed or destructured), with two exceptions: a subscription (`window.birdbrain.on...`), which returns no promise, and the four error-reporting modules (`queryClient.ts`, `mainLogBridge.ts`, `notify.ts` and `globalErrorLog.ts` under `src/renderer/lib/`), which discard a rejection. The rule guards a convention: an indirect read such as `Reflect.get(window, 'birdbrain')` still passes. `IPC_REFUSALS` (`src/shared/ipc.ts`) names the codes read through `refusalCode(err, channel)`, which reports only the codes that table names for the channel; today that is `persona:import` and `launchedBrowser:launch`. The sharing screens read their codes with `sharingErrorCode` against `SHARING_ERROR_CODES` instead. For a new branch on a code, add the code to `IPC_REFUSALS` and read it with `refusalCode`. Nothing stops code from reading `.code` off the Error directly.

A new invoke channel touches `src/shared/ipc.ts` (the `IPC_CHANNELS` constant and its `IpcInvokeContract` entry) and its handler in the domain's module under `src/main/ipc/`. A new event touches `IPC_CHANNELS`, its `IpcEventContract` entry and the bridge test's `ROOT_LEVEL_LEAVES`.

Each domain module under `src/main/ipc/` exports a function that takes its ports (the Electron `dialog` or `shell` calls it makes, or another domain's functions) and returns an `IpcHandlers` table keyed by channel (`src/main/ipc/handlers.ts`). Each handler takes an `IpcCaller`, which sends an event to the window that made the call, and then the channel's contract arguments. `registerIpcHandlers` builds each table and passes it to `registerHandlers`. A test calls a handler from the table with fake ports and needs no Electron mock; `tests/main/ipc/revealFiles.test.ts` is the example.

### Logging

Main-process code logs through `logger` (`src/main/services/logger.ts`), whose sources, codes and context keys are closed lists in `src/shared/types.ts` (`LOG_SOURCES`, `LOG_CODES`, `LOG_CONTEXT_KEYS`). Every `error` and `warn` entry also raises a renderer toast, one per code (`src/renderer/lib/mainLogBridge.ts`), labelled from `CODE_LABELS` in `src/renderer/lib/notify.ts`, so a new code needs a label there. `logSafe.ts` checks each context value's format: `captureId`, `caseId` and `exhibitId` must be UUIDs, and a development build throws on one that is not.

### Routing

TanStack Router (`@tanstack/react-router`) with the following route tree:

```
/ → Dashboard
/settings → SettingsView
/cases/new → NewCaseWizard
/cases/$caseId → CaseWorkspace (layout with tabs)
  ├── / → redirects to /overview
  ├── /overview → CaseOverview
  ├── /captures → CaptureList + CaptureViewer (split view)
  ├── /notes → NotesOverview
  ├── /signals → SignalsOverview (selectors + tags on one screen)
  └── /data → DataExplorer
```

Root layout in `__root.tsx` renders TopBar, optional case Sidebar, main content area, CommandPalette, the coach-mark onboarding tour, and devtools in development.

### Data fetching

React Query (`@tanstack/react-query`) manages all server state. Configuration in `src/renderer/lib/`:

- `queryClient.ts` - retry=false, staleTime=30s, refetchOnWindowFocus=false
- `api/` - The query layer, one module per IPC domain: `keys.ts` holds the query key factory, and each domain module holds its typed query options and mutation hooks (useCasesMutations, useCapturesMutations, etc.) with automatic cache invalidation

### State management

Zustand store (`src/renderer/stores/appStore.ts`) for UI-only state:

- Session state (sessionActive, connectedToExtension)
- Selection state (selectedCaptureId, selectedCaptureIds)
- Search and filter state (searchQuery, activeSelectorFilters, filteredCaptureIds)
- Capture activity (captureEvents, captureStats)

`statusStore.ts` beside it holds the status popover's state, which the notice of an ended Batch and
the status control share.

### Database

SQLite via better-sqlite3. The data-access layer lives in `src/main/services/db/`:

- `core.ts` - Owns the connection. `initDatabase()` opens the file, sets the pragmas (`journal_mode = WAL`, `foreign_keys = ON`, `busy_timeout`), runs migrations, then empties the planner statistics tables (`sqlite_stat1`, `sqlite_stat4`) if they hold rows and reopens the connection, since the one that loaded them keeps their row estimates. The database runs without planner statistics: nothing keeps them current, and stale ones made a search hold the main process, so nothing gathers them with `ANALYZE` or `PRAGMA optimize`. Also exports `getDb()`, `closeDatabase()`, `withTransaction()`, the `ImportCtx` archive-import context, and `ID_PROBE_TABLES` / `hasRowWithId()` for archive-import id collision remapping.
- `migrations.ts` - The whole schema history in one `runMigrations(db)` function: a sequence of `if (version < N)` blocks, each running its DDL inside a transaction that ends by setting `db.pragma('user_version = N')`. New schema changes append a new block and bump `LATEST_SCHEMA_VERSION` in `core.ts` (`pnpm db:migration:new <slug>` does both) — that constant is the single source of truth for the current version, so read it rather than counting blocks. The generated scaffold throws until its DDL replaces the TODO.
- Per-domain repos - `caseRepo.ts`, `captureRepo.ts`, `tagRepo.ts`, `selectorRepo.ts`, `noteRepo.ts`, `noteReferenceRepo.ts`, `extractedDataRepo.ts`, `waybackRefRepo.ts`, `todoRepo.ts`. Each owns the SQL for its aggregate. `noteReferenceRepo.ts` owns the note Mention references index (`note_references`) — derived state, rewritten inside the transaction of every note-body write, never a source of truth. `todoRepo.ts` owns the to-do list of a Case (`todos`), which stays on this computer: it is never synced, archived or exported.
- `dbAdmin.ts` - Generic table browse/edit, vacuum, FTS rebuild, orphan cleanup, backup/restore, CSV export (backs Settings → Database).
- `diagnosticsRepo.ts` - Read-only DB facts for Settings → Diagnostics, including the live `user_version` alongside `LATEST_SCHEMA_VERSION`.

**Raw connection access is lint-enforced:** `eslint.config.js` restricts importing `getDb` from `@main/services/db/core` anywhere under `src/main/` outside `src/main/services/db/`. New SQL belongs in a repo module; the few legacy exceptions carry an `eslint-disable` with a reason.

**Tables and indexes:** read `migrations.ts` — it is the only place tables and indexes are declared, in chronological order. Broadly: case/capture core plus tags, selectors and selector matches, notes, favorites, capture analyses (retired: kept in the schema, no longer read or written), extracted data, annotations and annotation pins, pinned Wayback refs (table `capture_archive_refs`), capture texts, and FTS5 virtual tables shadowing captures, notes, and extracted data. Never assume a table exists because it appears in an early migration — later migrations drop and rebuild some (e.g. the v1 `entities` and `case_analyses` tables were dropped, and `captures_fts` was later dropped and recreated).

### Theme system

Light/dark theme support using CSS custom properties and Tailwind v4:

- **CSS tokens** (`src/renderer/styles/globals.css`) - `@theme` block defines semantic color variables (canvas, text, accent, border, surface, etc.) with light/dark variants via `.dark` class
- **useTheme hook** (`src/renderer/hooks/useTheme.ts`) - Manages theme state, localStorage persistence, `dark` class on `<html>`, a 240ms colour cross-fade on switch (skipped under reduced motion), and IPC sync to settings. A first run opens dark
- **Flash prevention** - Inline script in HTML prevents theme flicker on load
- **Component convention** - Prefer semantic token classes (e.g., `bg-canvas`, `text-text-primary`, `border-border`) over raw Tailwind colors; exceptions include overlays (`bg-black`) and status/severity colors (`bg-red-600`, etc.)

### Capture server

Hono HTTP server (`src/main/services/captureServer.ts`) on port 19845 receives captures from the Chrome extension. The server is transport: a capture route parses the multipart form, calls `captureLifecycle.admit`, and maps the outcome to a status code. Admission policy (operator gate, Active Case resolution, exclusion, manual dedup, screenshot cap, session count, activity events) lives in `src/main/services/captureLifecycle.ts`, so the capture-then-attach route and any future producer share one rule. A Background Job reaches the same admission without the server: `src/main/services/recapture.ts` schedules and renders, asks `captureLifecycle.screenBackground` as a job is queued and again as it starts, and hands the rendered page to `captureLifecycle.admit` with `route: 'background'`, which screens the address the render ended on, ingests, and reports the stored Capture. MHTML is the only format the extension produces; `format: 'html'` is a read-only legacy value for pre-v11 captures. Captures are stored as files on disk organized by case directory with SHA-256 hash verification and hash-chained audit manifests.

### Chrome extension

Located in `extension/src/`:

- **background.ts** - Service worker managing extension state and tab capture events
- **content.ts** - Injected into pages for HTML/screenshot capture and selector detection
- **popup/** - React-based popup UI with case selector and capture controls
- **options/** - Options page (`options.html`), opened in a tab by the popup footer gear; it pairs the
  browser with the app, and the rest of it is read-only
- **utils/api.ts** - HTTP client targeting `http://127.0.0.1:19845`
- **utils/pairing.ts** - The extension's half of pairing, and the session token `utils/api.ts` sends

Built separately via `pnpm build:extension` (uses `extension/vite.config.ts`). Both HTML entries
(`popup`, `options`) are listed in `HTML_ENTRIES` there; the `closeBundle` fixup lifts each one
from its nested Rollup path to the dist root and injects `theme-preinit.js`.

### Retired AI analysis

Birdbrain has no AI analysis. The per-capture analysis feature was removed; what remains is compatibility:

- The `capture_analyses` table stays in the schema, with no migration, so an upgraded database keeps any rows it holds. Nothing reads or writes it.
- A Case Archive still carries a `captureAnalyses` key, written empty, because releases from before the removal iterate it on import. Import ignores the key, so an older archive's analysis rows are dropped.
- `initSettings` strips the retired settings keys (`openRouterApiKey`, `defaultModel`, `analysisSystemPrompt`) from `settings.json` at startup, so an upgraded install does not keep the stored API key on disk.

### UI components

Organized by feature under `src/renderer/components/`:

- **captures/** - Capture list/viewer workflow (three resizable columns, each side one collapsible to a 40px rail), details panel/rail, CaptureRightPanel (the screen's one right panel: the details alone, or two tabs, Details and Capture Session, while a launched browser's panel shows), add-URL box, provenance, viewer tabs Screenshot/Page/Text/Wayback, forensics section, MHTML viewer, download menu, inline tag/note editing hooks, verify mutation, and the annotation editor under `captures/annotation/` (canvas, zoom/pan and editor hooks, pin popover, shape components under `annotation/shapes/`)
- **dashboard/** - Dashboard, CaseCard, CaseMenu (one menu with its items by place: the kebab on a Case card, and the Case name in the top bar, where it holds Switch Case, the sharing item, Export, Import and Case settings, with a running or stopped sync beside the name), DashboardFooter, ExtensionBanner, HeroSection, RecentCases, plus case workspace components under `dashboard/cases/` (CaseWorkspace, DataExplorer, ImportCaseDialog, NewCaseWizard)
- **data/** - The Data screen's parts (#1149, #1150): `dataTreeModel.ts`, `dataTableModel.ts`, `summaryModel.ts`, `checkState.ts` (what the last check of a file found, and the words for it) and `ledgerModel.ts` (pure models over the exhibit inventory and the manifest snapshot), `dataFormat.ts` (dates, sizes and short hashes), SummaryView (the opening view: problems, work to do and matches), DataTree, ArtifactTable, ArtifactTabs, MoreDetails (facts closed at first), the per-row tabs (PropertiesTab, ExtractedTextTab, HeadersTlsTab, ManifestLedger), DiscardStagedDialog, `useDataContextMenu.ts` (the #1151 menu targets over the same callbacks the inline controls use), and IndicatorsView (the extracted-data browser, shown for the tree's Extracted data node and its category and subcategory nodes, whose selection it shares). `dashboard/cases/DataExplorer.tsx` is the shell that mounts them
- **export/** - ExportDialog, ExportProgress, exportNotice.ts (the written-export toast), useCaseExport.ts (a Case Archive export's progress and failure, kept by Case for the Case menu and the Export dialog), exportIcon.ts (the one icon on every export control)
- **extension/** - installSteps.tsx
- **layout/** - TopBar (the only row of chrome above a screen: on Case screens the Case name opens the Case menu; on every screen the right side holds the status group, then the capture control), Sidebar (the 72px rail on Case screens and the new-Case wizard: Home and the five sections, each with its label under its icon, and Settings with the update dot at its foot; the top bar keeps its Settings gear only where no rail shows), CommandPalette, and ListColumn (the list column the Captures and Notes screens share: header, view toggle, footer and 40px rail, with `listColumnSize.ts` bounds and one collapsed flag and pixel width in `hooks/useListColumnCollapsed.ts` and `hooks/useListColumnWidth.ts`)
- **onboarding/** - The coach-mark tour: OnboardingTour (the single mount), useTourEngine, WelcomeCard, CoachMark, ScreenCard, plus the pure `tourSteps.ts` (chapters, counters, completion rules) and `tourGeometry.ts` (layout maths). `startTour(chapter)` dispatches the `birdbrain:tour` event any entry point uses
- **notes/** - AddNoteModal, NoteEditor, NotesOverview, useNoteEditor.ts
- **overview/** - CaseOverview, CaseSubhead, ActivityTimeline, MetricRow, RecentCapturesStrip, SelectorCoverageBlock, SinceLastVisitBanner, SourcesBlock, TodoBlock, VerifyBar, overviewModel.ts
- **search/** - SearchBar
- **selectors/** - CreateSelectorPopover, selectorOrigin.ts, selectorUtils.ts, useForegroundMatchPreview.ts (the Selectors screen itself moved to `signals/`)
- **settings/** - SettingsView, AppearanceConfig, CapturePreferences, DatabaseAdmin, DiagnosticsPanel, OperatorConfig, StorageConfig, UpdatesConfig, About, plus database utility views under `settings/db/`
- **signals/** - SignalsOverview (the consolidated Signals screen), AutoCaptureCard (the Case's exclusion list, as one collapsed row; the app-wide switch is in CapturePreferences), AddSelectorRow, AddTagRow, BulkImportDrawer, SignalRow, CoverageStrip, SignalDetailRail, signalsModel.ts
- **status/** - StatusGroup (the top bar's one status control: Egress, extension connection and Capture Health, over the pure `statusGroupModel.ts` and `egressText.ts`), BackgroundJobs (the status popover's list of every Batch and its jobs, with resume, cancel, retry and dismiss, over the pure `backgroundJobsModel.ts`; `followBackgroundJobs` in `lib/api/recapture.ts` reads it again from main's job events while the popover is open, and `useKeptFocus.ts` keeps keyboard focus in it), `announceBatchEnd.tsx` (the notice of a Batch that ended with failures, which `followBatchEnds` in `lib/api/recapture.ts` calls from `useServerStatus`), LaunchControl (the top bar's one capture control: at rest the filled Launch browser button, which opens the launch dialog for the Case on screen or on its Case picker where there is none, with a menu holding Paste URLs, "Start Capture Session in Chrome" for the extension's session, which passes the VPN warning and activates the Case on screen first, and the extension and Egress rows; while the extension's session records, the recording mark, which opens that menu with Stop first; while a launched browser is open or closing, or has closed with its Capture Session running, the session's control, which shows or hides the Capture Session panel on a Case and opens it as a popover elsewhere), `CaptureLog` in `CaptureHealth.tsx` (the capture log the status popover opens, with `useSelfTest`, the pipeline and HTTP test state the status group holds for it), RecordingMark (the dot, the elapsed time and the source, then "+ extension" while the extension is connected beside an open launched browser, and "into ‹Case›" when the Active Case is not the Case on screen)
- **tags/** - TagBadge
- **ui/** - Shared primitives re-exported from `ui/index.ts`: badge, button, card, context-menu, dialog, input, label, menu (the menu that opens from a button), popover, radio-group, scroll-area, section-label, skeleton, tabs, textarea, toaster
