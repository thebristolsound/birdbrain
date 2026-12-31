import { readCsvRow } from './csv'
import { MAX_RECORDS, invalidRecord, recordLimit } from './limits'
import { CR, LF, decodeUtf8, isBlank } from './text'
import type { Adapter, ToolReportRecord } from './types'

const HEADER = 'username,name,url_main,url_user,exists,http_status,response_time_s'
const COLUMNS = 7
// The text of Sherlock's `QueryStatus`, which is what the `exists` column holds.
const STATUSES = new Set(['Claimed', 'Available', 'Unknown', 'Illegal', 'WAF'])

// Where the rows start when the first line is Sherlock's header, byte for byte.
function rowsOffset(bytes: Uint8Array): number | null {
  const lf = bytes.indexOf(LF)
  const lineEnd = lf === -1 ? bytes.length : lf
  const end = lf > 0 && bytes[lf - 1] === CR ? lf - 1 : lineEnd
  if (end !== HEADER.length) return null
  for (let i = 0; i < end; i += 1) {
    if (bytes[i] !== HEADER.charCodeAt(i)) return null
  }
  return lf === -1 ? bytes.length : lf + 1
}

export const sherlockCsv: Adapter = {
  description: { id: 'sherlock-csv', version: 1, tool: 'Sherlock', identifierKind: 'handle' },
  read(bytes) {
    const offset = rowsOffset(bytes)
    if (offset === null) return null
    const records: ToolReportRecord[] = []
    let pos = offset
    // The header is line 1.
    let nextLine = 2
    while (pos < bytes.length) {
      const line = nextLine
      const row = readCsvRow(bytes, pos, line, COLUMNS)
      if ('error' in row) return invalidRecord(line, row.error)
      const { cells } = row
      pos = row.next
      nextLine = row.nextLine
      if (cells.length !== COLUMNS) {
        return invalidRecord(
          line,
          `the row has ${cells.length} cells where the header has ${COLUMNS}`
        )
      }
      const text: string[] = []
      for (const cell of cells) {
        const decoded = decodeUtf8(cell)
        if (decoded === null) return invalidRecord(line, 'a cell is not valid UTF-8')
        text.push(decoded)
      }
      const [username, name, , urlUser, exists] = text
      if (!STATUSES.has(exists)) {
        return invalidRecord(line, 'the "exists" cell is not a status Sherlock writes')
      }
      if (exists !== 'Claimed') continue
      const mapped = { username, name, url_user: urlUser }
      for (const [column, value] of Object.entries(mapped)) {
        if (isBlank(value)) return invalidRecord(line, `the "${column}" cell is blank`)
      }
      records.push({ site: name, address: urlUser, identifier: username, similar: null, line })
      if (records.length > MAX_RECORDS) return recordLimit()
    }
    return records
  }
}
