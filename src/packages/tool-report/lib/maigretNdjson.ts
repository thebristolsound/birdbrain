import { MAX_RECORDS, invalidRecord, recordLimit } from './limits'
import { repeatedMember } from './repeatedMember'
import { CR, LF, decodeUtf8, isBlank } from './text'
import type { Adapter, ToolReportRecord } from './types'

const MAPPED_FIELDS = ['sitename', 'username', 'url_user'] as const
// Every member of a line this adapter reads.
const READ = new Set([
  ...MAPPED_FIELDS,
  'is_similar',
  'status',
  'status.status',
  'site',
  'site.type'
])

type JsonObject = Record<string, unknown>

// One final LF or CRLF ends the last line and adds no empty one.
function* physicalLines(bytes: Uint8Array): Generator<Uint8Array> {
  let start = 0
  while (start < bytes.length) {
    const lf = bytes.indexOf(LF, start)
    if (lf === -1) {
      yield bytes.subarray(start)
      return
    }
    yield bytes.subarray(start, lf > start && bytes[lf - 1] === CR ? lf - 1 : lf)
    start = lf + 1
  }
}

// undefined when the text is not JSON, which JSON itself can never yield.
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

// Why a line of a claimed file is not a record, or null when it is one.
function lineDefect(text: string | null, parsed: unknown): string | null {
  if (text === '') return 'the line is blank'
  if (text === null) return 'the line is not valid UTF-8'
  if (parsed === undefined) return 'the line is not valid JSON'
  if (!isObject(parsed)) return 'the line is not a JSON object'
  for (const field of MAPPED_FIELDS) {
    if (!Object.hasOwn(parsed, field)) return `the line has no "${field}" field`
    const value = parsed[field]
    if (typeof value !== 'string' || isBlank(value)) {
      return `"${field}" is not a string with at least one visible character`
    }
  }
  // True for a site Maigret searches for similar names. Every version that writes this report states
  // it on every line, so its absence is no word on the page.
  if (!Object.hasOwn(parsed, 'is_similar')) return 'the line has no "is_similar" field'
  if (typeof parsed.is_similar !== 'boolean') return '"is_similar" is not true or false'
  const { status, site } = parsed
  if (!isObject(status)) return '"status" is not an object'
  if (!Object.hasOwn(status, 'status')) return 'the line has no "status.status" field'
  if (status.status !== 'Claimed') return '"status.status" is not "Claimed"'
  // Written only for an identifier of another type, such as a Google account number, which the
  // stored list would call a handle.
  if (isObject(site) && Object.hasOwn(site, 'type') && site.type !== 'username') {
    return '"site.type" is not "username"'
  }
  const repeated = repeatedMember(text, READ)
  return repeated === null ? null : `the line states "${repeated}" more than once`
}

export const maigretNdjson: Adapter = {
  description: { id: 'maigret-ndjson', version: 1, tool: 'Maigret', identifierKind: 'handle' },
  read(bytes) {
    const records: ToolReportRecord[] = []
    let line = 0
    for (const raw of physicalLines(bytes)) {
      line += 1
      const text = decodeUtf8(raw)
      const parsed = text === null ? undefined : parseJson(text)
      // Claiming looks at the first line's `sitename` key alone, never at its value.
      if (line === 1 && !(isObject(parsed) && Object.hasOwn(parsed, 'sitename'))) return null
      const defect = lineDefect(text, parsed)
      if (defect !== null) return invalidRecord(line, defect)
      const { sitename, username, url_user: urlUser } = parsed as Record<string, string>
      const similar = (parsed as JsonObject).is_similar === true
      records.push({ site: sitename, address: urlUser, identifier: username, similar, line })
      if (records.length > MAX_RECORDS) return recordLimit()
    }
    return line === 0 ? null : records
  }
}
