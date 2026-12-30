import { crc32 } from 'zlib'

// Finds the EXIF block in an image file (#47) from the file's own structure. sharp can give the
// block too, but misses one that a PNG holds after its picture, gives none for a TIFF, and fails
// on a file whose picture is cut off.

/** The block's bytes, `none` for a file without one, `unreadable` when that cannot be told. */
export type FoundBlock = Buffer | 'none' | 'unreadable'

const EXIF_HEADER = 'Exif\0'

function inJpeg(file: Buffer): FoundBlock {
  let at = 2
  while (at + 4 <= file.length) {
    if (file[at] !== 0xff) return 'unreadable'
    const marker = file[at + 1]
    // A marker may follow any number of 0xff bytes.
    if (marker === 0xff) {
      at += 1
      continue
    }
    // The picture starts here, and EXIF data comes before it.
    if (marker === 0xda) return 'none'
    const end = at + 2 + file.readUInt16BE(at + 2)
    const data = file.subarray(at + 4, end)
    if (marker === 0xe1 && data.toString('latin1', 0, EXIF_HEADER.length) === EXIF_HEADER) {
      return data
    }
    at = end
  }
  return 'unreadable'
}

// How ImageMagick wrote EXIF data before PNG had a chunk for it: as hexadecimal text, not read here.
const EXIF_AS_TEXT = /^Raw profile type (?:exif|APP1)\0/i

function inPng(file: Buffer): FoundBlock {
  let without: FoundBlock = 'none'
  let at = 8
  while (at + 12 <= file.length) {
    const end = at + 8 + file.readUInt32BE(at)
    const type = file.toString('latin1', at + 4, at + 8)
    if (type === 'IEND') return without
    if (type === 'eXIf') {
      const whole =
        end + 4 <= file.length && crc32(file.subarray(at + 4, end)) === file.readUInt32BE(end)
      return whole ? file.subarray(at + 8, end) : 'unreadable'
    }
    if (
      ['tEXt', 'zTXt', 'iTXt'].includes(type) &&
      EXIF_AS_TEXT.test(file.toString('latin1', at + 8, at + 32))
    ) {
      without = 'unreadable'
    }
    at = end + 4
  }
  return 'unreadable'
}

function inWebp(file: Buffer): FoundBlock {
  if (file.toString('latin1', 8, 12) !== 'WEBP') return 'unreadable'
  const fileEnd = 8 + file.readUInt32LE(4)
  let at = 12
  let end = at
  while (at + 8 <= Math.min(file.length, fileEnd)) {
    const size = file.readUInt32LE(at + 4)
    end = at + 8 + size
    if (file.toString('latin1', at, at + 4) === 'EXIF') return file.subarray(at + 8, end)
    at = end + (size % 2)
  }
  // A wrong chunk length can lead past the EXIF data, so the last chunk must end where the file
  // says it does, with or without the byte that pads an odd length.
  const whole = fileEnd <= file.length && (at === fileEnd || end === fileEnd)
  return whole ? 'none' : 'unreadable'
}

const FORMATS: { starts: string[]; find: (file: Buffer) => FoundBlock }[] = [
  { starts: ['\xff\xd8\xff'], find: inJpeg },
  { starts: ['\x89PNG\r\n\x1a\n'], find: inPng },
  { starts: ['RIFF'], find: inWebp },
  // A TIFF file has the structure of an EXIF block, and holds the same tables.
  { starts: ['II*\0', 'MM\0*'], find: (file) => file },
  // Neither GIF nor BMP has a place for EXIF data.
  { starts: ['GIF8', 'BM'], find: () => 'none' }
]

export function findExifBlock(file: Buffer): FoundBlock {
  const head = file.toString('latin1', 0, 12)
  const format = FORMATS.find(({ starts }) => starts.some((start) => head.startsWith(start)))
  return format?.find(file) ?? 'unreadable'
}
