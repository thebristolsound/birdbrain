import type { ToolReportRefusal } from './types'

// Just under the size at which JSON.parse of nested brackets ends the Electron process: it
// refuses 33,554,432 "[" bytes and crashes on 34,000,000 (Electron 45.2.3 on Linux).
export const MAX_REPORT_BYTES = 33_554_432
export const MAX_RECORDS = 25_000
// An upper bound on the bytes the stored form of a built-in adapter's reading takes: JSON
// escaping writes one report byte as six at most, and 80 bytes a record cover its keys,
// its mark, its line number and the adapter description.
export const MAX_STORED_RECORDS_BYTES = 6 * MAX_REPORT_BYTES + 80 * MAX_RECORDS

export function invalidRecord(line: number, cause: string): ToolReportRefusal {
  return { kind: 'invalid-record', message: `Line ${line}: ${cause}.`, line }
}

export function recordLimit(): ToolReportRefusal {
  return {
    kind: 'record-limit',
    message: `The report holds more than ${MAX_RECORDS} records, the most a reading keeps.`
  }
}
