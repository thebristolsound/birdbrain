import parseExif from 'exif-reader'
import type { ExifDate, ExifLocation, ExifResult, GpsAngle } from '../types'
import { findExifBlock } from './block'

const TAG = {
  Make: 0x010f,
  Model: 0x0110,
  DateTimeOriginal: 0x9003,
  OffsetTimeOriginal: 0x9011,
  GPSLatitudeRef: 1,
  GPSLongitudeRef: 3
}
type TextField = keyof typeof TAG

// Longer than a camera names itself. A damaged length can claim the rest of a 100 MB file.
const MAX_TEXT = 1_000

/** One of the block's tables: where it starts, and what exif-reader made of it. */
interface Table {
  at: number
  values: Record<string, unknown>
}

// The text of one field, from the bytes the table gives for it, or null when they are not all
// there. exif-reader has read the table by now, but turns a date that does not exist into another
// day, and gives text that runs past the end of the block as if it were whole.
function readText(
  block: Buffer,
  start: number,
  bigEndian: boolean,
  table: number,
  tag: number
): string | null {
  const u16 = (at: number) => (bigEndian ? block.readUInt16BE(at) : block.readUInt16LE(at))
  const u32 = (at: number) => (bigEndian ? block.readUInt32BE(at) : block.readUInt32LE(at))
  let text: string | null = null
  const end = Math.min(table + 2 + u16(table) * 12, block.length - 11)
  for (let entry = table + 2; entry < end; entry += 12) {
    if (u16(entry) !== tag) continue
    const length = u32(entry + 4)
    const at = length <= 4 ? entry + 8 : start + u32(entry + 8)
    const isText = u16(entry + 2) === 2
    const whole = isText && length <= MAX_TEXT && at + length <= block.length
    // Text ends at its first null byte. A byte that is not UTF-8 shows as U+FFFD.
    text = whole
      ? block
          .toString('utf8', at, at + length)
          .split('\0', 1)[0]
          .trim()
      : null
  }
  return text
}

const DATE = /^(\d{4}):(\d\d):(\d\d) (\d\d:\d\d:\d\d)$/

// A blank date, and a day or an hour that does not exist, are not valid.
function isDate(text: string): boolean {
  const [, year, month, day, time] = DATE.exec(text) ?? []
  if (!year || year === '0000') return false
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
  const gps = linked(GPSTag, parsed.GPSInfo)

  // Null when the table does not have the field, and when it cannot be read.
  const text = (table: Table | null, name: TextField): string | null => {
    if (!table || !(name in table.values)) return null
    const read = readText(block, start, bigEndian, table.at, TAG[name])
    if (read === null) partial = true
    return read
  }

  const date = (): ExifDate | 'invalid' | null => {
    const taken = text(photo, 'DateTimeOriginal')
    if (taken === null) return null
    const offset = text(photo, 'OffsetTimeOriginal')
    // A camera that does not know the offset leaves out its digits.
    return isDate(taken)
      ? { text: taken, offset: offset !== null && /\w/.test(offset) ? offset : null }
      : 'invalid'
  }

  const location = (): ExifLocation | 'incomplete' | null => {
    const has = (name: string): boolean => gps !== null && name in gps.values
    if (!['GPSLatitude', 'GPSLatitudeRef', 'GPSLongitude', 'GPSLongitudeRef'].some(has)) return null
    const latitude = angle(gps?.values.GPSLatitude, 90)
    const latitudeRef = text(gps, 'GPSLatitudeRef')
    const longitude = angle(gps?.values.GPSLongitude, 180)
    const longitudeRef = text(gps, 'GPSLongitudeRef')
    if (!latitude || (latitudeRef !== 'N' && latitudeRef !== 'S')) return 'incomplete'
    if (!longitude || (longitudeRef !== 'E' && longitudeRef !== 'W')) return 'incomplete'
    return { latitude, latitudeRef, longitude, longitudeRef }
  }

  const fields = {
    make: text(image, 'Make') || null,
    model: text(image, 'Model') || null,
    taken: date(),
    location: location()
  }
  if (Object.values(fields).every((field) => field === null)) {
    if (partial) return { status: 'unreadable' }
    // Every TIFF has the first table. Without these fields and links it holds only the picture's.
    if (isTiff && !photo && !gps) return { status: 'none' }
  }
  return { status: 'read', ...fields, partial }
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
    return readBlock(block, block === file)
  } catch {
    return { status: 'unreadable' }
  }
}
