import type { ToolReportRefusal } from './types'

export const MAX_REPORT_BYTES = 33_554_432
export const MAX_RECORDS = 25_000

export function invalidRecord(line: number, cause: string): ToolReportRefusal {
  return { kind: 'invalid-record', message: `Line ${line}: ${cause}.`, line }
}

export function recordLimit(): ToolReportRefusal {
  return {
    kind: 'record-limit',
    message: `The report holds more than ${MAX_RECORDS} records, the most a reading keeps.`
  }
}
