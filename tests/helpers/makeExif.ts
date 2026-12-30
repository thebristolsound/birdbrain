import { crc32 } from 'zlib'

// Builds EXIF blocks and the smallest image files that hold them (#47). The files have the
// structure of their format and no picture that decodes.

type Rational = [numerator: number, denominator: number]
/** Text, fractions, or a value written as it is under any type. */
export type ExifValue = string | Rational[] | { type: number; count: number; bytes: Buffer }

export interface ExifTables {
  image?: Record<number, ExifValue>
  photo?: Record<number, ExifValue>
  gps?: Record<number, ExifValue>
}

export const TAG = {
  make: 0x010f,
  model: 0x0110,
  orientation: 0x0112,
  dateTime: 0x0132,
  photo: 0x8769,
  gps: 0x8825,
  taken: 0x9003,
  digitized: 0x9004,
  offset: 0x9011,
  latitudeRef: 1,
  latitude: 2,
  longitudeRef: 3,
  longitude: 4
} as const

export function makeExif(tables: ExifTables, bigEndian = false): Buffer {
  return tiffWith([tables], bigEndian)
}

/** A TIFF file with a page for each set of tables. An EXIF block is one with a single page. */
export function tiffWith(pages: ExifTables[], bigEndian = false): Buffer {
  const u16 = (value: number): Buffer => {
    const out = Buffer.alloc(2)
    if (bigEndian) out.writeUInt16BE(value)
    else out.writeUInt16LE(value)
    return out
  }
  const u32 = (value: number): Buffer => {
    const out = Buffer.alloc(4)
    if (bigEndian) out.writeUInt32BE(value)
    else out.writeUInt32LE(value)
    return out
  }
  const encoded = (value: ExifValue): { type: number; count: number; bytes: Buffer } => {
    if (typeof value === 'string') {
      const bytes = Buffer.from(`${value}\0`, 'utf8')
      return { type: 2, count: bytes.length, bytes }
    }
    if (!Array.isArray(value)) return value
    return { type: 5, count: value.length, bytes: Buffer.concat(value.flat().map(u32)) }
  }
  // A table at `offset` with its link to the next, then the values too long for their entries.
  const table = (entries: [tag: number, value: ExifValue][], offset: number, next = 0): Buffer => {
    let after = offset + 2 + entries.length * 12 + 4
    const rows: Buffer[] = []
    const values: Buffer[] = []
    for (const [tag, value] of entries) {
      const { type, count, bytes } = encoded(value)
      const inline = bytes.length <= 4
      rows.push(
        Buffer.concat([
          u16(tag),
          u16(type),
          u32(count),
          inline ? Buffer.concat([bytes, Buffer.alloc(4 - bytes.length)]) : u32(after)
        ])
      )
      if (inline) continue
      values.push(bytes)
      after += bytes.length
    }
    return Buffer.concat([u16(entries.length), ...rows, u32(next), ...values])
  }
  const entriesOf = (values: Record<number, ExifValue> = {}): [number, ExifValue][] =>
    Object.entries(values).map(([tag, value]) => [Number(tag), value])
  const pointer = (to: number): ExifValue => ({ type: 4, count: 1, bytes: u32(to) })

  const page = (tables: ExifTables, at: number, last: boolean): Buffer => {
    const image = (photoAt: number, gpsAt: number, next: number): Buffer =>
      table(
        [
          ...entriesOf(tables.image),
          ...(tables.photo ? [[TAG.photo, pointer(photoAt)] as [number, ExifValue]] : []),
          ...(tables.gps ? [[TAG.gps, pointer(gpsAt)] as [number, ExifValue]] : [])
        ],
        at,
        next
      )
    const photoAt = at + image(0, 0, 0).length
    const photo = tables.photo ? table(entriesOf(tables.photo), photoAt) : Buffer.alloc(0)
    const gpsAt = photoAt + photo.length
    const gps = tables.gps ? table(entriesOf(tables.gps), gpsAt) : Buffer.alloc(0)
    return Buffer.concat([image(photoAt, gpsAt, last ? 0 : gpsAt + gps.length), photo, gps])
  }

  const parts = [Buffer.from(bigEndian ? 'MM' : 'II', 'latin1'), u16(42), u32(8)]
  let at = 8
  for (const [index, tables] of pages.entries()) {
    const part = page(tables, at, index === pages.length - 1)
    parts.push(part)
    at += part.length
  }
  return Buffer.concat(parts)
}

/** A phone's photo: camera, date with its offset, and the Royal Observatory in Greenwich. */
export const PHOTO: Required<ExifTables> = {
  image: { [TAG.make]: 'Acme', [TAG.model]: 'Model One' },
  photo: { [TAG.taken]: '2024:05:01 10:20:30', [TAG.offset]: '+02:00' },
  gps: {
    [TAG.latitudeRef]: 'N',
    [TAG.latitude]: [
      [51, 1],
      [28, 1],
      [4012, 100]
    ],
    [TAG.longitudeRef]: 'W',
    [TAG.longitude]: [
      [0, 1],
      [0, 1],
      [531, 100]
    ]
  }
}

function segment(marker: number, data: Buffer): Buffer {
  const head = Buffer.from([0xff, marker, 0, 0])
  head.writeUInt16BE(data.length + 2, 2)
  return Buffer.concat([head, data])
}

const JFIF = segment(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'latin1'))
const XMP = segment(0xe1, Buffer.from('http://ns.adobe.com/xap/1.0/\0<x/>', 'latin1'))

export function jpegWith(block: Buffer | null): Buffer {
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    JFIF,
    XMP,
    ...(block ? [segment(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), block]))] : []),
    segment(0xda, Buffer.alloc(6)),
    Buffer.from([0x12, 0x34, 0xff, 0xd9])
  ])
}

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const out = Buffer.alloc(body.length + 8)
  out.writeUInt32BE(data.length, 0)
  body.copy(out, 4)
  out.writeUInt32BE(crc32(body), body.length + 4)
  return out
}

/** `more` adds chunks by type before the picture. `late` puts the block after the picture, where the PNG format allows it too. */
export function pngWith(
  block: Buffer | null,
  more: Record<string, Buffer> = {},
  late = false
): Buffer {
  const exif = block ? [chunk('eXIf', block)] : []
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0])),
    ...Object.entries(more).map(([type, data]) => chunk(type, data)),
    ...(late ? [] : exif),
    chunk('IDAT', Buffer.alloc(3)),
    ...(late ? exif : []),
    chunk('IEND', Buffer.alloc(0))
  ])
}

export function webpWith(block: Buffer | null): Buffer {
  const riff = (type: string, data: Buffer): Buffer => {
    const size = Buffer.alloc(4)
    size.writeUInt32LE(data.length)
    return Buffer.concat([
      Buffer.from(type, 'latin1'),
      size,
      data,
      // A chunk of odd length is padded to an even one.
      Buffer.alloc(data.length % 2)
    ])
  }
  return riff(
    'RIFF',
    Buffer.concat([
      Buffer.from('WEBP', 'latin1'),
      riff('VP8L', Buffer.alloc(5)),
      ...(block ? [riff('EXIF', block)] : [])
    ])
  )
}
