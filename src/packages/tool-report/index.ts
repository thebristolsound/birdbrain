// Entry point: the only file outside this package may import. lib/ is private.
// The package takes a report's bytes and returns data. .dependency-cruiser.cjs keeps its
// production files to imports inside the package, and eslint.config.js refuses them the
// bare and `globalThis.` forms of `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`
// and `process`. It does not catch `global.fetch`, `window.fetch`, `self.fetch`, or an
// aliased or destructured `globalThis`; those are left to review.
export { MAX_REPORT_BYTES, MAX_STORED_RECORDS_BYTES } from './lib/limits'
export { listAdapters, readToolReport } from './lib/reader'
export { decodeRecords, encodeRecords } from './lib/storedRecords'
export type {
  Adapter,
  AdapterDescription,
  DecodedRecords,
  ToolReport,
  ToolReportRecord,
  ToolReportRefusal,
  ToolReportSuccess
} from './lib/types'
