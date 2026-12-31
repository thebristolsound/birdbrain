import { MAX_RECORDS, MAX_STORED_RECORDS_BYTES } from './limits'
import { decodeUtf8 } from './text'
import type {
  AdapterDescription,
  DecodedRecords,
  ToolReportRecord,
  ToolReportSuccess
} from './types'

const ADAPTER_KEYS = ['id', 'version', 'tool', 'identifierKind']
const RECORD_KEYS = ['site', 'address', 'identifier', 'similar', 'line']
const IDENTIFIER_KINDS = ['handle', 'mail-address']

const encoder = new TextEncoder()

// The stored form: UTF-8 JSON with no whitespace and the keys in the order written here,
// so one reading always gives the same bytes.
export function encodeRecords({ adapter, records }: ToolReportSuccess): Uint8Array {
  const { id, version, tool, identifierKind } = adapter
  return encoder.encode(
    JSON.stringify({
      adapter: { id, version, tool, identifierKind },
      records: records.map(({ site, address, identifier, similar, line }) => ({
        site,
        address,
        identifier,
        similar,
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
    (value.similar === null || typeof value.similar === 'boolean') &&
    isCount(value.line)
  )
}

// The stored form nests three deep: the outer object, the list of records, a record.
const STORED_DEPTH = 3
// The commas of a full list: one before `records`, three in the adapter description, and
// five for each record less the one no last record has.
const MAX_STORED_COMMAS = 5 * MAX_RECORDS + 3

const QUOTE = 0x22
const COMMA = 0x2c
const OPEN_LIST = 0x5b
const BACKSLASH = 0x5c
const CLOSE_LIST = 0x5d
const OPEN_OBJECT = 0x7b
const CLOSE_OBJECT = 0x7d

// 1 for each byte that changes nothing outside a string, so the pass spends one lookup on it.
const PLAIN = new Uint8Array(256).fill(1)
for (const byte of [QUOTE, COMMA, OPEN_LIST, CLOSE_LIST, OPEN_OBJECT, CLOSE_OBJECT]) PLAIN[byte] = 0

// Why JSON.parse must not see these bytes, or null. JSON.parse builds every value before
// the checks after it run, and bytes inside the size ceiling can hold enough values or
// nesting to end the process, so this pass counts both first and builds nothing. UTF-8
// writes no byte of a longer character below 0x80, so the bytes compared here are JSON's own.
function shapeDefect(bytes: Uint8Array): string | null {
  let depth = 0
  let commas = 0
  let inString = false
  let inList = false
  let listCommas = 0
  for (let at = 0; at < bytes.length; at += 1) {
    const byte = bytes[at]
    if (inString) {
      // A backslash escapes the byte after it, which may be a quote or another backslash.
      if (byte === BACKSLASH) at += 1
      else if (byte === QUOTE) inString = false
    } else if (PLAIN[byte] === 1) {
      continue
    } else if (byte === QUOTE) {
      inString = true
    } else if (byte === OPEN_LIST || byte === OPEN_OBJECT) {
      depth += 1
      if (depth > STORED_DEPTH) return `nests deeper than the ${STORED_DEPTH} levels one may`
      if (depth === 2) {
        inList = byte === OPEN_LIST
        listCommas = 0
      }
    } else if (byte === CLOSE_LIST || byte === CLOSE_OBJECT) {
      depth -= 1
    } else {
      // The table leaves this branch one byte, the comma. A list of the records' depth with
      // this many commas holds one element more.
      if (depth === 2 && inList) {
        listCommas += 1
        if (listCommas === MAX_RECORDS) return `holds more than ${MAX_RECORDS} records`
      }
      commas += 1
      if (commas > MAX_STORED_COMMAS) {
        return `holds more than ${MAX_STORED_COMMAS} commas between values`
      }
    }
  }
  return null
}

export function decodeRecords(bytes: Uint8Array): DecodedRecords {
  if (bytes.length > MAX_STORED_RECORDS_BYTES) {
    return failed(`is ${bytes.length} bytes, over the ${MAX_STORED_RECORDS_BYTES} bytes one may be`)
  }
  const defect = shapeDefect(bytes)
  if (defect !== null) return failed(defect)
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
  const list: unknown[] = records
  const bad = list.findIndex((record) => !isRecord(record))
  if (bad !== -1) return failed(`holds invalid fields in record ${bad + 1}`)
  return { ok: true, adapter, records: list.filter(isRecord) }
}
