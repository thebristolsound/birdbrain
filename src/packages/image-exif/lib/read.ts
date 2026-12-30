import parseExif from 'exif-reader'
import {
  EXIF_FIELDS,
  type ExifDate,
  type ExifFields,
  type ExifFraction,
  type ExifLocation,
  type ExifReading,
  type ExifResult,
  type GpsAngle
} from '../types'
import { findExifBlock } from './block'

const TAG = {
  Make: 0x010f,
  Model: 0x0110,
  DateTimeOriginal: 0x9003,
  OffsetTimeOriginal: 0x9011,
  GPSLatitudeRef: 1,
  GPSLatitude: 2,
  GPSLongitudeRef: 3,
  GPSLongitude: 4
} as const
type TextField = Exclude<keyof typeof TAG, 'GPSLatitude' | 'GPSLongitude'>
const DIGITIZED = 0x9004
const PHOTO_TABLE = 0x8769
const GPS_TABLE = 0x8825

// Longer than a camera names itself. A damaged length can claim the rest of a 100 MB file.
const MAX_TEXT = 1_000

const TEXT = 2
const FRACTION = 5

/** One of the block's tables: where it starts, and what exif-reader made of it. */
interface Table {
  at: number
  values: Record<string, unknown>
}

/** What a table holds for one tag: `bytes` is null when they are not all there, or too many. */
interface Entry {
  type: number
  bytes: Buffer | null
}

// Every entry a table has for a tag, from the block itself. exif-reader has read the table by now,
// but keeps only the last of several, turns a date that does not exist into another day, and gives
// text that runs past the end of the block as if it were whole.
function entriesOf(
  block: Buffer,
  start: number,
  bigEndian: boolean,
  table: number,
  tag: number
): Entry[] {
  const u16 = (at: number) => (bigEndian ? block.readUInt16BE(at) : block.readUInt16LE(at))
  const u32 = (at: number) => (bigEndian ? block.readUInt32BE(at) : block.readUInt32LE(at))
  const found: Entry[] = []
  const end = table + 2 + u16(table) * 12
  for (let entry = table + 2; entry < end; entry += 12) {
    if (u16(entry) !== tag) continue
    // The block can end inside the last entry.
    if (entry + 12 > block.length) {
      found.push({ type: 0, bytes: null })
      continue
    }
    const type = u16(entry + 2)
    const length = u32(entry + 4) * (type === FRACTION ? 8 : 1)
    const at = length <= 4 ? entry + 8 : start + u32(entry + 8)
    const whole = length <= MAX_TEXT && at + length <= block.length
    found.push({ type, bytes: whole ? block.subarray(at, at + length) : null })
  }
  return found
}

// Text ends at its first null byte.
function textBytes({ type, bytes }: Entry): Buffer | null {
  if (type !== TEXT || bytes === null) return null
  const end = bytes.indexOf(0)
  return end === -1 ? bytes : bytes.subarray(0, end)
}

function exactText(entry: Entry): string | null {
  const bytes = textBytes(entry)
  const text = bytes?.toString('utf8')
  // A byte that is not UTF-8 reads as U+FFFD, which the file does not say.
  return text !== undefined && bytes?.equals(Buffer.from(text, 'utf8')) ? text : null
}

function exactFractions({ type, bytes }: Entry, bigEndian: boolean): ExifFraction[] | null {
  if (type !== FRACTION || bytes?.length !== 24) return null
  const u32 = (at: number) => (bigEndian ? bytes.readUInt32BE(at) : bytes.readUInt32LE(at))
  return [0, 8, 16].map((at) => [u32(at), u32(at + 4)])
}

// A blank date has the layout's colons and spaces, or nothing.
const BLANK_DATE = /^[\s:]*$/
const DATE = /^(\d{4}):(\d\d):(\d\d) (\d\d:\d\d:\d\d)$/

// Whether a date in the EXIF layout exists: not month 13, 24:00, or all zeros.
function exists([, year, month, day, time]: RegExpExecArray): boolean {
  if (year === '0000') return false
  const iso = `${year}-${month}-${day}T${time}.000Z`
  const date = new Date(iso)
  return !Number.isNaN(date.getTime()) && date.toISOString() === iso
}

// Zero divided by zero is how a file writes a part it does not know, and reads as NaN.
function angle(value: unknown, most: number): GpsAngle | null {
  if (!Array.isArray(value) || value.length !== 3) return null
  const [degrees, minutes, seconds] = value as (number | null)[]
  const inRange = (part: number | null): part is number =>
    part !== null && Number.isFinite(part) && part >= 0
  if (!inRange(degrees) || !inRange(minutes) || !inRange(seconds)) return null
  if (minutes >= 60 || seconds >= 60) return null
  if (degrees + minutes / 60 + seconds / 3600 > most) return null
  return [degrees, minutes, seconds]
}

function readBlock(block: Buffer, isTiff: boolean): ExifResult {
  const parsed = parseExif(block)
  const { bigEndian } = parsed
  // Every offset in the block counts from its byte order mark.
  const start = block.toString('latin1', 0, 4) === 'Exif' ? 6 : 0
  const firstTable = bigEndian ? block.readUInt32BE(start + 4) : block.readUInt32LE(start + 4)
  // exif-reader gives null for a table that is cut off.
  if (!parsed.Image) return { status: 'unreadable' }
  const image: Table = { at: start + firstTable, values: { ...parsed.Image } }
  const { ExifTag, GPSTag } = image.values

  let partial = false
  const linked = (pointer: unknown, values: object | null | undefined): Table | null => {
    if (pointer === undefined) return null
    if (values) return { at: start + (pointer as number), values: { ...values } }
    partial = true
    return null
  }
  const photo = linked(ExifTag, parsed.Photo)
  const photoLost = partial
  const gps = linked(GPSTag, parsed.GPSInfo)

  // The field from the first of the tables that has it: undefined when none does, null when it
  // cannot be read. exif-reader keeps a tag it does not expect in a table under its number.
  const text = (name: TextField, ...tables: (Table | null)[]): string | null | undefined => {
    const table = tables.find((one) => one && (name in one.values || TAG[name] in one.values))
    if (!table) return undefined
    // The last of several, as exif-reader takes. A byte that is not UTF-8 shows as U+FFFD.
    const last = entriesOf(block, start, bigEndian, table.at, TAG[name]).at(-1)
    const bytes = last ? textBytes(last) : null
    if (bytes === null) partial = true
    return bytes && bytes.toString('utf8').trim()
  }

  // A TIFF file can hold the date and its offset in the first table.
  const offset = (): ExifDate['offset'] => {
    const recorded = text('OffsetTimeOriginal', photo, image)
    if (recorded === null || (recorded === undefined && photoLost)) return 'unreadable'
    // A camera that does not know the offset leaves out its digits.
    return recorded !== undefined && /\w/.test(recorded) ? { text: recorded } : null
  }

  const date = (): ExifDate | 'invalid' | null => {
    const taken = text('DateTimeOriginal', photo, image) ?? null
    if (taken === null) return null
    const zone = offset()
    const parts = DATE.exec(taken)
    if (parts ? !exists(parts) : BLANK_DATE.test(taken)) return 'invalid'
    return { text: taken, standard: parts !== null, offset: zone }
  }

  const location = (): ExifLocation | 'incomplete' | null => {
    const has = (name: string): boolean => gps !== null && name in gps.values
    if (!['GPSLatitude', 'GPSLatitudeRef', 'GPSLongitude', 'GPSLongitudeRef'].some(has)) return null
    const latitude = angle(gps?.values.GPSLatitude, 90)
    const latitudeRef = text('GPSLatitudeRef', gps)
    const longitude = angle(gps?.values.GPSLongitude, 180)
    const longitudeRef = text('GPSLongitudeRef', gps)
    if (!latitude || (latitudeRef !== 'N' && latitudeRef !== 'S')) return 'incomplete'
    if (!longitude || (longitudeRef !== 'E' && longitudeRef !== 'W')) return 'incomplete'
    return { latitude, latitudeRef, longitude, longitudeRef }
  }

  const exactFields = (): ExifReading['fields'] => {
    const everywhere = (tag: number, tables: (Table | null)[]): Entry[] =>
      tables.flatMap((table) => (table ? entriesOf(block, start, bigEndian, table.at, tag) : []))
    // exif-reader follows the last of several links, so the others were not read.
    if ([PHOTO_TABLE, GPS_TABLE].some((tag) => everywhere(tag, [image]).length > 1)) {
      return 'conflicting'
    }
    const exact: ExifFields = {}
    for (const name of EXIF_FIELDS) {
      const tables = name.startsWith('GPS')
        ? [gps]
        : name === 'Make' || name === 'Model'
          ? [image]
          : [photo, image]
      const values = everywhere(TAG[name], tables).map((entry) =>
        name === 'GPSLatitude' || name === 'GPSLongitude'
          ? exactFractions(entry, bigEndian)
          : exactText(entry)
      )
      if (values.length === 0) continue
      const [value] = values
      if (value === null || values.includes(null)) return 'unreadable'
      if (new Set(values.map((one) => JSON.stringify(one))).size > 1) return 'conflicting'
      exact[name] = value
    }
    return exact
  }

  const shown = {
    make: text('Make', image) || null,
    model: text('Model', image) || null,
    taken: date(),
    location: location()
  }
  if (Object.values(shown).every((field) => field === null)) {
    if (partial) return { status: 'unreadable' }
    // Every TIFF has the first table. Without these fields, these links, and the dates the file was
    // changed or digitized, it says no more than what the picture is.
    const otherDate = 'DateTime' in image.values || DIGITIZED in image.values
    if (isTiff && !photo && !gps && !otherDate) return { status: 'none' }
  }
  return { status: 'read', ...shown, partial, fields: exactFields(), tiffPage: null }
}

// More than a scanned document has. The links between pages can also form a loop.
const MAX_PAGES = 1_000

// Each page of a TIFF file has tables of its own. The first page that states a camera, date taken
// or location gives them all, so that no page's date shows beside the place of another.
function readTiff(file: Buffer): ExifResult {
  const bigEndian = file[0] === 0x4d
  const u16 = (at: number) => (bigEndian ? file.readUInt16BE(at) : file.readUInt16LE(at))
  const u32 = (at: number) => (bigEndian ? file.readUInt32BE(at) : file.readUInt32LE(at))
  let block = file
  let table = u32(4)
  let without: ExifResult = { status: 'none' }
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const result = readBlock(block, true)
    if (result.status === 'read') {
      result.tiffPage = page
      const { make, model, taken, location } = result
      if ([make, model, taken, location].some((field) => field !== null)) {
        return { ...result, partial: result.partial || without.status === 'unreadable' }
      }
    }
    // What could not be read outweighs EXIF data without these fields, and that outweighs none.
    if (result.status === 'unreadable' || without.status === 'none') without = result
    // A table that is cut off has no link to read, which throws.
    table = u32(table + 2 + u16(table) * 12)
    if (table === 0) return without
    // exif-reader reads the page that the header points to, so point a copy's at the next one.
    if (block === file) block = Buffer.from(file)
    if (bigEndian) block.writeUInt32BE(table, 4)
    else block.writeUInt32LE(table, 4)
  }
  return { status: 'unreadable' }
}

/**
 * Reads the camera, date and location from the EXIF data of a JPEG, PNG, WebP or TIFF file. No
 * picture is decoded and nothing is fetched. What it returns is what the file says: only the
 * form is checked, never whether it is true.
 */
export function readExif(file: Buffer): ExifResult {
  const block = findExifBlock(file)
  if (block === 'none') return { status: 'none' }
  if (block === 'unreadable') return { status: 'unreadable' }
  try {
    return block === file ? readTiff(file) : readBlock(block, false)
  } catch {
    return { status: 'unreadable' }
  }
}
