export const queryKeys = {
  cases: ['cases'] as const,
  session: ['session'] as const,
  case: (id: string) => ['cases', id] as const,
  caseAutoCapturePolicy: (id: string) => ['cases', id, 'autoCapturePolicy'] as const,
  caseUnreviewed: (id: string, rareLimit: number) =>
    ['cases', id, 'unreviewed', rareLimit] as const,
  recentActivity: (limit: number) => ['cases', 'recentActivity', limit] as const,
  // Prefix over every page size, for invalidating the feed without knowing it.
  recentActivityAll: ['cases', 'recentActivity'] as const,
  captures: (caseId: string) => ['captures', caseId] as const,
  captureContent: (captureId: string, type: 'html' | 'png' | 'txt') =>
    ['captures', 'content', captureId, type] as const,
  captureThumbnail: (captureId: string) => ['captures', 'thumbnail', captureId] as const,
  captureMhtmlUrl: (captureId: string) => ['captures', 'mhtmlUrl', captureId] as const,
  captureHtmlUrl: (captureId: string) => ['captures', 'htmlUrl', captureId] as const,
  captureLinks: (captureId: string) => ['captures', 'links', captureId] as const,
  captureMhtmlParts: (captureId: string) => ['captures', 'mhtmlParts', captureId] as const,
  captureMethodFactsAll: ['captures', 'methodFacts'] as const,
  captureMethodFacts: (captureId: string) => ['captures', 'methodFacts', captureId] as const,
  captureTrustedTime: (captureId: string) => ['captures', 'trustedTime', captureId] as const,
  captureHeld: (captureId: string) => ['captures', 'held', captureId] as const,
  captureMatchingSelectorsForCase: (caseId: string) =>
    ['captures', 'matchingSelectors', caseId] as const,
  captureCounts: ['captureCounts'] as const,
  captureFavorites: (caseId: string) => ['captures', 'favorites', caseId] as const,
  // Prefixes over every query text. The field search is not under the first: its second element is
  // 'fields', not the Case.
  searchAll: (caseId: string) => ['search', caseId] as const,
  fieldSearchAll: (caseId: string) => ['search', 'fields', caseId] as const,
  search: (caseId: string, query: string) => ['search', caseId, query] as const,
  fieldSearch: (caseId: string, query: string) => ['search', 'fields', caseId, query] as const,
  // Prefix over every tag read. A write to a tag itself (create, update, delete,
  // merge) invalidates it; no query registers under it, so a write to one note's
  // or one capture's tags can name `tagsList` without staling the rest (#876).
  tags: ['tags'] as const,
  tagsList: ['tags', 'list'] as const,
  tagsForCapture: (captureId: string) => ['tags', 'capture', captureId] as const,
  tagCountForCase: (caseId: string) => ['tags', 'caseCount', caseId] as const,
  tagUsageCounts: (caseId: string) => ['tags', 'usageCounts', caseId] as const,
  tagCaptureMatrix: (caseId: string) => ['tags', 'captureMatrix', caseId] as const,
  // Prefix over every case and tag set, for invalidating the capture list's
  // tag filter after a membership write without knowing what it is narrowed by.
  tagCapturesWithAnyAll: ['tags', 'capturesWithAnyTag'] as const,
  tagCapturesWithAny: (caseId: string, tagIds: string[]) =>
    ['tags', 'capturesWithAnyTag', caseId, ...tagIds] as const,
  // How many of a selection carry each tag (#665). The ids are sorted into the
  // key so the same set reached in a different click order is one cache entry,
  // and nested as one array segment so the prefix below stays two elements.
  tagSelectionCountsAll: ['tags', 'selectionCounts'] as const,
  tagSelectionCounts: (caseId: string, captureIds: string[]) =>
    ['tags', 'selectionCounts', caseId, [...captureIds].sort()] as const,
  // The tags of every note in a case (#859). A note tag write names the note and
  // not its case, so it invalidates the prefix.
  noteTagsAll: ['tags', 'noteTags'] as const,
  noteTagsForCase: (caseId: string) => ['tags', 'noteTags', caseId] as const,
  personas: ['persona'] as const,
  personaStorageState: ['persona', 'storageState'] as const,
  keptSignIns: ['persona', 'keptSignIns'] as const,
  // Outside the 'persona' prefix, so that an import does not read the browser again.
  browserImport: ['persona', 'browserImport'] as const,
  // The launched browser (#1831).
  launchedBrowserStatus: ['launchedBrowser', 'status'] as const,
  launchedBrowsers: ['launchedBrowser', 'list'] as const,
  chosenBrowserRefusal: ['launchedBrowser', 'chosenRefusal'] as const,
  leftoverBrowsers: ['launchedBrowser', 'leftovers'] as const,
  launchedBrowserPopOut: ['launchedBrowser', 'popOut'] as const,
  selectors: (caseId: string) => ['selectors', caseId] as const,
  selectorMatchCounts: (caseId: string) => ['selectors', 'matchCounts', caseId] as const,
  selectorCoverage: (caseId: string) => ['selectors', 'coverage', caseId] as const,
  selectorCaptureMatrix: (caseId: string) => ['selectors', 'captureMatrix', caseId] as const,
  selectorLatestRescans: (caseId: string) => ['selectors', 'latestRescan', caseId] as const,
  // Keyed by the pattern too: a record belongs to the pattern its rescan ran with (#1136).
  selectorLatestRescan: (caseId: string, selectorId: string, pattern: string, isRegex: boolean) =>
    ['selectors', 'latestRescan', caseId, selectorId, pattern, isRegex] as const,
  selectorMatchingCapturesAll: (caseId: string) =>
    ['selectors', 'matchingCaptures', caseId] as const,
  selectorMatchingCaptures: (caseId: string, selectorIds: string[]) =>
    ['selectors', 'matchingCaptures', caseId, ...selectorIds] as const,
  todos: (caseId: string) => ['todos', caseId] as const,
  notes: (caseId: string) => ['notes', caseId] as const,
  noteCount: (caseId: string) => ['notes', 'count', caseId] as const,
  notesSearch: (caseId: string, query: string) => ['notes', 'search', caseId, query] as const,
  // Under the note search's prefix, so whatever makes one stale makes the other stale too.
  pinNoteSearch: (caseId: string, query: string, opening: number) =>
    ['notes', 'search', caseId, 'pins', query, opening] as const,
  noteReferenceEdges: (caseId: string) => ['notes', 'referenceEdges', caseId] as const,
  captureDeletions: (caseId: string) => ['notes', 'captureDeletions', caseId] as const,
  extractedDataCategories: (caseId: string) => ['extractedData', 'categories', caseId] as const,
  extractedDataSubcategories: (caseId: string, category: string) =>
    ['extractedData', 'subcategories', caseId, category] as const,
  extractedDataItems: (caseId: string, category: string, subcategory: string) =>
    ['extractedData', 'items', caseId, category, subcategory] as const,
  extractedDataCount: (caseId: string) => ['extractedData', 'count', caseId] as const,
  extractedDataSearch: (caseId: string, query: string) =>
    ['extractedData', 'search', caseId, query] as const,
  annotationsAll: ['annotations'] as const,
  annotations: (captureId: string) => ['annotations', captureId] as const,
  // The Exhibit model's read paths (ADR-0023). One inventory per case, one
  // manifest snapshot per case; a verify result is keyed per Exhibit so the
  // Integrity Exceptions view can read the latest outcome without a refetch.
  exhibitInventory: (caseId: string) => ['exhibits', 'inventory', caseId] as const,
  exhibitVerification: (caseId: string, exhibitId: string) =>
    ['exhibits', 'verification', caseId, exhibitId] as const,
  storedImage: (caseId: string, id: string) => ['exhibits', 'image', caseId, id] as const,
  storedPdf: (caseId: string, id: string) => ['exhibits', 'pdf', caseId, id] as const,
  storedPdfVersions: (caseId: string, id: string) =>
    ['exhibits', 'pdf-versions', caseId, id] as const,
  storedPdfFiles: (caseId: string, id: string) => ['exhibits', 'pdf-files', caseId, id] as const,
  storedExif: (caseId: string, id: string) => ['exhibits', 'exif', caseId, id] as const,
  // A committed attachment read as a tool report (#2299), as `stagingToolReport` is below.
  exhibitToolReport: (caseId: string, exhibitId: string) =>
    ['exhibits', 'toolReport', caseId, exhibitId] as const,
  manifestSnapshot: (caseId: string) => ['manifest', 'snapshot', caseId] as const,
  // A pooled file read as a tool report (#2443): one reading per pooled row.
  stagingToolReport: (caseId: string, stagingId: string) =>
    ['staging', 'toolReport', caseId, stagingId] as const,
  // Shared Case reads (#1514). The roster and the sync state are keyed per
  // Case so a sharing event can refetch one Case's screens; the invite
  // preview is keyed by the pasted string, which never leaves this process.
  sharingMembers: (caseId: string) => ['sharing', 'members', caseId] as const,
  sharingSyncState: (caseId: string) => ['sharing', 'syncState', caseId] as const,
  sharingAvailable: ['sharing', 'available'] as const,
  sharingInvitePreview: (invite: string) => ['sharing', 'invitePreview', invite] as const,
  // Case investigation (engine plan, E10). Each family is keyed per Case, so a write can
  // invalidate one Case's reads by prefix.
  investigationRevision: (caseId: string) => ['investigation', 'revision', caseId] as const,
  investigationView: (caseId: string) => ['investigation', 'view', caseId] as const,
  investigationSpans: (caseId: string) => ['investigation', 'span', caseId] as const,
  investigationSpan: (caseId: string, spanId: string) =>
    ['investigation', 'span', caseId, spanId] as const,
  investigationCheck: (caseId: string, spanId: string) =>
    ['investigation', 'check', caseId, spanId] as const,
  investigationChangesAll: (caseId: string) => ['investigation', 'changes', caseId] as const,
  investigationChanges: (caseId: string, runId: string) =>
    ['investigation', 'changes', caseId, runId] as const,
  ownIdentifiers: (caseId: string) => ['investigation', 'ownIdentifiers', caseId] as const,
  waybackLookup: (captureId: string) => ['wayback', 'lookup', captureId] as const,
  waybackLinkLookup: (captureId: string, url: string) =>
    ['wayback', 'linkLookup', captureId, url] as const,
  waybackPins: (captureId: string) => ['wayback', 'pins', captureId] as const,
  waybackCasePins: (caseId: string) => ['wayback', 'casePins', caseId] as const,
  settings: ['settings'] as const,
  identity: ['identity'] as const,
  appVersion: ['appVersion'] as const,
  exportPreflight: (caseId: string, captureIds?: string[]) =>
    ['export', 'preflight', caseId, captureIds ?? null] as const,
  recaptureQueue: ['recaptureQueue'] as const,
  // Under recaptureQueue's prefix, so a cancel, retry or resume reads this list again too.
  waitingJobs: (caseId: string) => ['recaptureQueue', 'waiting', caseId] as const,
  // The status popover's Batches and their rows (#2124), under the same prefix for the same reason.
  backgroundBatches: ['recaptureQueue', 'batches'] as const,
  // The same list, read when a job ends to see if its Batch has. Apart, so that the read never joins
  // one of the popover's that began before the end.
  batchEnds: ['recaptureQueue', 'batchEnds'] as const,
  batchJobsAll: ['recaptureQueue', 'batchJobs'] as const,
  batchJobs: (batchId: string) => ['recaptureQueue', 'batchJobs', batchId] as const,
  vpnStatus: ['egress', 'vpnStatus'] as const,
  pairing: ['pairing'] as const,
  diagnostics: ['diagnostics'] as const,
  unreconciledDeletions: ['diagnostics', 'unreconciledDeletions'] as const,
  storageProbe: ['diagnostics', 'storageProbe'] as const,
  dbStats: ['db', 'stats'] as const,
  dbSnapshots: ['db', 'snapshots'] as const,
  dbIsOpen: ['db', 'isOpen'] as const,
  dbTableRows: (table: string, offset: number, limit: number) =>
    ['db', 'tableRows', table, offset, limit] as const
}
