import { MAX_RECORDS, MAX_REPORT_BYTES, recordLimit } from './limits'
import { maigretNdjson } from './maigretNdjson'
import { sherlockCsv } from './sherlockCsv'
import type {
  Adapter,
  AdapterDescription,
  ToolReport,
  ToolReportRecord,
  ToolReportRefusal
} from './types'

const BUILT_IN: readonly Adapter[] = [maigretNdjson, sherlockCsv]

const refuse = (refusal: ToolReportRefusal): ToolReport => ({ ok: false, refusal })

export function listAdapters(): AdapterDescription[] {
  return BUILT_IN.map(({ description }) => ({ ...description }))
}

export function readToolReport(
  bytes: Uint8Array,
  adapters: readonly Adapter[] = BUILT_IN
): ToolReport {
  if (bytes.length === 0) {
    return refuse({
      kind: 'empty-file',
      message: 'The file is empty, so nothing shows which tool wrote it.'
    })
  }
  if (bytes.length > MAX_REPORT_BYTES) {
    return refuse({
      kind: 'size-limit',
      message: `The file is ${bytes.length} bytes, over the ${MAX_REPORT_BYTES} bytes a tool report may be.`
    })
  }
  const claims: { adapter: Adapter; result: ToolReportRecord[] | ToolReportRefusal }[] = []
  for (const adapter of adapters) {
    const result = adapter.read(bytes)
    if (result !== null) claims.push({ adapter, result })
  }
  if (claims.length === 0) {
    return refuse({
      kind: 'unknown-format',
      message: 'No adapter reads this file as a tool report.'
    })
  }
  if (claims.length > 1) {
    const ids = claims.map(({ adapter }) => adapter.description.id).join(', ')
    return refuse({
      kind: 'ambiguous-format',
      message: `More than one adapter reads this file (${ids}), so it is not read.`
    })
  }
  const [{ adapter, result }] = claims
  if (!Array.isArray(result)) return refuse(result)
  // The built-in adapters stop at the limit themselves; this holds a supplied adapter to it.
  if (result.length > MAX_RECORDS) return refuse(recordLimit())
  return { ok: true, adapter: { ...adapter.description }, records: result }
}
