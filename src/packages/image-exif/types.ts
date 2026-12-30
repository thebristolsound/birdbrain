// Entry point for the types alone, so code that only shows a reading loads no EXIF library.

/**
 * The version of the library that reads the tables. A signed `derivation` entry carries it, and
 * tests/exifLibrary.test.ts holds it to the version installed.
 */
export const EXIF_READER_VERSION = '2.0.3'

/** The fields read, by the names the EXIF standard gives them. */
export const EXIF_FIELDS = [
  'Make',
  'Model',
  'DateTimeOriginal',
  'OffsetTimeOriginal',
  'GPSLatitudeRef',
  'GPSLatitude',
  'GPSLongitudeRef',
  'GPSLongitude'
] as const

export type ExifFraction = [numerator: number, denominator: number]

/** Each field the file has, as it writes it: text up to its first null byte, or three fractions. */
export type ExifFields = Partial<Record<(typeof EXIF_FIELDS)[number], string | ExifFraction[]>>

/** Degrees, minutes and seconds, each as the file records it. */
export type GpsAngle = [degrees: number, minutes: number, seconds: number]

export interface ExifLocation {
  latitude: GpsAngle
  latitudeRef: 'N' | 'S'
  longitude: GpsAngle
  longitudeRef: 'E' | 'W'
}

export interface ExifDate {
  /** The date and time as the file writes them. */
  text: string
  /** Whether that is the EXIF layout, `YYYY:MM:DD HH:MM:SS`. In any other, it is not checked. */
  standard: boolean
  /** The offset from UTC the file records for that time, or null when it records none. */
  offset: { text: string } | 'unreadable' | null
}

/**
 * What an image's EXIF data says of the camera, the date and the place. Null is not recorded. Of a
 * TIFF file with several pages, it is the first page that has any of them.
 */
export interface ExifReading {
  status: 'read'
  make: string | null
  model: string | null
  /** `invalid` is a blank date, or one in the EXIF layout that does not exist. */
  taken: ExifDate | 'invalid' | null
  location: ExifLocation | 'incomplete' | null
  /** Whether a part that could hold one of these fields is there and could not be read. */
  partial: boolean
  /**
   * The same fields with nothing worked out, for a stored copy. `unreadable` when one of them
   * cannot be given as the file writes it. `ambiguous` when it is not clear which values are meant:
   * two different ones for a field, links to two tables of one kind, or a date in one table and
   * its time zone only in another. In a TIFF file it can also be a page before this one.
   */
  fields: ExifFields | 'unreadable' | 'ambiguous'
  /** The page of a TIFF file that all of this comes from, counted from 1. Null for other files. */
  tiffPage: number | null
}

export type ExifResult =
  | ExifReading
  /** The file was read to where its EXIF data would be, on each page of a TIFF, and has none. */
  | { status: 'none' }
  /** EXIF data that cannot be read, or a file too damaged to say whether it has any. */
  | { status: 'unreadable' }
