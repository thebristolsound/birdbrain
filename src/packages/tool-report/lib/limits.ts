import type { ToolReportRefusal } from './types'

export const MAX_REPORT_BYTES = 33_554_432
export const MAX_RECORDS = 25_000
// The most bytes the stored form of a built-in adapter's reading takes: JSON escaping
// writes one report byte as six at most, and 64 bytes a record cover its keys, its line
// number and the adapter description.
export const MAX_STORED_RECORDS_BYTES = 6 * MAX_REPORT_BYTES + 64 * MAX_RECORDS

export function invalidRecord(line: number, cause: string): ToolReportRefusal {
  return { kind: 'invalid-record', message: `Line ${line}: ${cause}.`, line }
}

export function recordLimit(): ToolReportRefusal {
  return {
    kind: 'record-limit',
    message: `The report holds more than ${MAX_RECORDS} records, the most a reading keeps.`
  }
}
