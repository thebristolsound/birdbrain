import { MAX_RECORDS, MAX_STORED_RECORDS_BYTES } from './limits'
import { decodeUtf8 } from './text'
import type {
  AdapterDescription,
  DecodedRecords,
  ToolReportRecord,
  ToolReportSuccess
} from './types'

const ADAPTER_KEYS = ['id', 'version', 'tool', 'identifierKind']
const RECORD_KEYS = ['site', 'address', 'identifier', 'line']
const IDENTIFIER_KINDS = ['handle', 'mail-address']

const encoder = new TextEncoder()

// The stored form: UTF-8 JSON with no whitespace and the keys in the order written here,
// so one reading always gives the same bytes.
export function encodeRecords({ adapter, records }: ToolReportSuccess): Uint8Array {
  const { id, version, tool, identifierKind } = adapter
  return encoder.encode(
    JSON.stringify({
      adapter: { id, version, tool, identifierKind },
      records: records.map(({ site, address, identifier, line }) => ({
        site,
        address,
        identifier,
        line
      }))
    })
  )
}

const failed = (cause: string): DecodedRecords => ({
  ok: false,
  error: { kind: 'invalid-stored-records', message: `The stored record list ${cause}.` }
})

// A plain object holding exactly `keys`: a missing key and an unknown key both fail.
function hasExactly(value: unknown, keys: string[]): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const own = Object.keys(value)
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key))
}

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1

const isText = (value: unknown): value is string => typeof value === 'string' && value !== ''

const isTextOrNull = (value: unknown): value is string | null =>
  value === null || typeof value === 'string'

function isAdapter(value: unknown): value is AdapterDescription {
  return (
    hasExactly(value, ADAPTER_KEYS) &&
    isText(value.id) &&
    isCount(value.version) &&
    isText(value.tool) &&
    IDENTIFIER_KINDS.includes(value.identifierKind as string)
  )
}

function isRecord(value: unknown): value is ToolReportRecord {
  return (
    hasExactly(value, RECORD_KEYS) &&
    typeof value.site === 'string' &&
    isTextOrNull(value.address) &&
    isTextOrNull(value.identifier) &&
    isCount(value.line)
  )
}

export function decodeRecords(bytes: Uint8Array): DecodedRecords {
  if (bytes.length > MAX_STORED_RECORDS_BYTES) {
    return failed(`is ${bytes.length} bytes, over the ${MAX_STORED_RECORDS_BYTES} bytes one may be`)
  }
  const text = decodeUtf8(bytes)
  if (text === null) return failed('is not valid UTF-8')
  let stored: unknown
  try {
    stored = JSON.parse(text)
  } catch {
    return failed('is not valid JSON')
  }
  if (!hasExactly(stored, ['adapter', 'records'])) {
    return failed('is not an object holding an adapter and its records')
  }
  const { adapter, records } = stored
  if (!isAdapter(adapter)) return failed('holds an adapter description with invalid fields')
  if (!Array.isArray(records)) return failed('holds no list of records')
  if (records.length > MAX_RECORDS) return failed(`holds more than ${MAX_RECORDS} records`)
  const list: unknown[] = records
  const bad = list.findIndex((record) => !isRecord(record))
  if (bad !== -1) return failed(`holds invalid fields in record ${bad + 1}`)
  return { ok: true, adapter, records: list.filter(isRecord) }
}
