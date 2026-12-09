import { CR, LF } from './text'

const QUOTE = 0x22
const COMMA = 0x2c

export type CsvRow =
  // `next` and `nextLine` are where the following row starts.
  { cells: Uint8Array[]; next: number; nextLine: number } | { error: string }

function unescapeQuotes(content: Uint8Array, doubled: number): Uint8Array {
  if (doubled === 0) return content
  const out = new Uint8Array(content.length - doubled)
  let at = 0
  for (let i = 0; i < content.length; i += 1) {
    out[at] = content[i]
    at += 1
    if (content[i] === QUOTE) i += 1
  }
  return out
}

// Reads the row that starts at byte `start`, on physical line `startLine`. It splits on the
// commas, quotes and row endings of the CSV standard (RFC 4180), also takes a bare line
// feed as a row ending, and keeps every other byte of a cell, control bytes included.
// It works on bytes, since each delimiter is one ASCII byte that UTF-8 uses for nothing
// else, and the caller decodes the cells. A line feed advances the line count wherever it
// sits, so a quoted field that spans lines moves the next row's line. `columns` is the
// header's cell count: the row is refused at the comma that would start one cell more.
export function readCsvRow(
  bytes: Uint8Array,
  start: number,
  startLine: number,
  columns: number
): CsvRow {
  let pos = start
  let line = startLine
  if (bytes[pos] === LF || (bytes[pos] === CR && bytes[pos + 1] === LF)) {
    return { error: 'the line is blank' }
  }
  const cells: Uint8Array[] = []
  for (;;) {
    if (bytes[pos] === QUOTE) {
      let end = pos + 1
      let doubled = 0
      while (end < bytes.length) {
        if (bytes[end] === QUOTE) {
          if (bytes[end + 1] !== QUOTE) break
          doubled += 1
          end += 1
        } else if (bytes[end] === LF) {
          line += 1
        }
        end += 1
      }
      if (end >= bytes.length) return { error: 'a quoted field is never closed' }
      cells.push(unescapeQuotes(bytes.subarray(pos + 1, end), doubled))
      pos = end + 1
    } else {
      let end = pos
      while (end < bytes.length && bytes[end] !== COMMA && bytes[end] !== LF) {
        if (bytes[end] === CR) break
        if (bytes[end] === QUOTE) return { error: 'a quote sits inside an unquoted field' }
        end += 1
      }
      cells.push(bytes.subarray(pos, end))
      pos = end
    }
    if (bytes[pos] === COMMA) {
      if (cells.length === columns) {
        return { error: `the row has more than ${columns} cells where the header has ${columns}` }
      }
      pos += 1
      continue
    }
    if (pos === bytes.length) return { cells, next: pos, nextLine: line }
    if (bytes[pos] === LF) return { cells, next: pos + 1, nextLine: line + 1 }
    if (bytes[pos] === CR && bytes[pos + 1] === LF) {
      return { cells, next: pos + 2, nextLine: line + 1 }
    }
    return {
      error:
        bytes[pos] === CR
          ? 'a carriage return is not followed by a line feed'
          : 'text follows the closing quote of a field'
    }
  }
}
