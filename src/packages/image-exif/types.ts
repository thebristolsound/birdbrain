// Entry point for the types alone, so code that only shows a reading loads no EXIF library.

/** Degrees, minutes and seconds, each as the file records it. */
export type GpsAngle = [degrees: number, minutes: number, seconds: number]

export interface ExifLocation {
  latitude: GpsAngle
  latitudeRef: 'N' | 'S'
  longitude: GpsAngle
  longitudeRef: 'E' | 'W'
}

export interface ExifDate {
  /** The date and time as the file writes them, `YYYY:MM:DD HH:MM:SS`. */
  text: string
  /** The offset from UTC the file records for that time, or null when it records none. */
  offset: string | null
}

/** What an image's EXIF data says of the camera, the date and the place. Null is not recorded. */
export interface ExifReading {
  status: 'read'
  make: string | null
  model: string | null
  taken: ExifDate | 'invalid' | null
  location: ExifLocation | 'incomplete' | null
  /** Whether a part that could hold one of these fields is there and could not be read. */
  partial: boolean
}

export type ExifResult =
  | ExifReading
  /** The file was read to where its EXIF data would be, and has none. */
  | { status: 'none' }
  /** EXIF data that cannot be read, or a file too damaged to say whether it has any. */
  | { status: 'unreadable' }
