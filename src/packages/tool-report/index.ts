// Entry point: the only file outside this package may import. lib/ is private.
// The package takes a report's bytes and returns data. .dependency-cruiser.cjs keeps its
// production files to imports inside the package, and eslint.config.js refuses them the
// global network functions and `process`.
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
