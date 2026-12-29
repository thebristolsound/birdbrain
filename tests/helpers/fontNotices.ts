import { readFileSync } from 'fs'
import { brotliDecompressSync } from 'zlib'

const NAME_TABLE = 5
const GLYF_AND_LOCA = [10, 11]
const CUSTOM_TAG = 63
const COPYRIGHT_ID = 0
const MACINTOSH = 1

/** The copyright notice a WOFF2 font carries in its own name table (name ID 0). */
export function fontCopyright(path: string): string {
  const font = readFileSync(path)
  if (font.toString('latin1', 0, 4) !== 'wOF2') throw new Error(`${path} is not a WOFF2 font`)
  let at = 48
  const uintBase128 = () => {
    let value = 0
    let byte: number
    do {
      byte = font[at++]
      value = value * 128 + (byte & 127)
    } while (byte & 128)
    return value
  }
  // Tables follow one another in the decompressed data in directory order, at their
  // transformed length. glyf and loca count as transformed at every version but 3.
  let nameStart = -1
  let offset = 0
  for (let i = 0; i < font.readUInt16BE(12); i++) {
    const flags = font[at++]
    const tag = flags & 63
    if (tag === CUSTOM_TAG) at += 4
    const length = uintBase128()
    const version = flags >> 6
    const transformed = GLYF_AND_LOCA.includes(tag) ? version !== 3 : version !== 0
    if (tag === NAME_TABLE) nameStart = offset
    offset += transformed ? uintBase128() : length
  }
  if (nameStart < 0) throw new Error(`${path} has no name table`)

  const table = brotliDecompressSync(font.subarray(at, at + font.readUInt32BE(20))).subarray(
    nameStart
  )
  for (let i = 0; i < table.readUInt16BE(2); i++) {
    const record = 6 + i * 12
    if (table.readUInt16BE(record + 6) !== COPYRIGHT_ID) continue
    const start = table.readUInt16BE(4) + table.readUInt16BE(record + 10)
    const raw = Buffer.from(table.subarray(start, start + table.readUInt16BE(record + 8)))
    return table.readUInt16BE(record) === MACINTOSH
      ? raw.toString('latin1')
      : raw.swap16().toString('utf16le')
  }
  throw new Error(`${path} carries no copyright notice`)
}
