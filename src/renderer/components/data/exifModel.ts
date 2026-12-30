import type { StoredExifResult } from '@shared/ipc'
import { countText } from '@renderer/components/data/mhtmlPartsModel'
import type {
  ExifDate,
  ExifLocation,
  ExifReading,
  GpsAngle
} from '../../../packages/image-exif/types'

// The words of the EXIF section in Properties (#47). The data is read from the stored file for
// this showing, so nothing here says that it is stored, signed or verified.

export const EXIF_HEADING = 'EXIF data, stated in the file and not checked by Birdbrain'

/** Why there is nothing to show, or null when there is. */
export function exifNotice(result: StoredExifResult): string | null {
  switch (result.status) {
    case 'read':
      return exifRows(result).length === 0
        ? 'The file has EXIF data, but no camera, date taken or location was found in it. Other dates, such as when the file was changed or digitized, are not shown here.'
        : null
    case 'none':
      return 'No EXIF data was found in this file.'
    case 'unreadable':
      return 'EXIF data could not be read from this file. It may be damaged, cut off, or in a form Birdbrain does not read, so it may hold EXIF data that is not shown here.'
    case 'not-found':
      return 'This file is no longer in the Case.'
    case 'missing':
      return result.path === null
        ? 'No stored file is recorded for this row, so its EXIF data was not read.'
        : `The stored file is not on disk at ${result.path}, so its EXIF data was not read.`
    case 'changed':
      return 'The stored file no longer has the SHA-256 recorded for it, so its EXIF data was not read.'
    case 'too-large':
      return `The stored file is ${countText(result.size)} bytes, over the ${countText(result.limit)}-byte limit for reading EXIF data.`
    case 'timeout':
      return `The reader did not finish in ${result.seconds} seconds and was stopped.`
    case 'crashed':
      return "The reader stopped before it had read this file's EXIF data."
  }
}

// Fractions such as 4012/100 do not come out whole, and the sixth decimal of a second is
// a thirtieth of a millimeter.
const written = (value: number): string => String(Number(value.toFixed(6)))

const degrees = ([deg, min, sec]: GpsAngle): number => deg + min / 60 + sec / 3600

function locationText({ latitude, latitudeRef, longitude, longitudeRef }: ExifLocation): string {
  const recorded = ([deg, min, sec]: GpsAngle): string =>
    `${written(deg)}° ${written(min)}′ ${written(sec)}″`
  const north = degrees(latitude) * (latitudeRef === 'S' ? -1 : 1)
  const east = degrees(longitude) * (longitudeRef === 'W' ? -1 : 1)
  return (
    `${recorded(latitude)} ${latitudeRef}, ${recorded(longitude)} ${longitudeRef} ` +
    `(${north.toFixed(6)}, ${east.toFixed(6)})`
  )
}

function dateText({ text, standard, offset }: ExifDate): string {
  const parts = [text]
  if (offset === 'unreadable') parts.push('time zone could not be read')
  else if (offset !== null) parts.push(`offset ${offset.text}`)
  // Text in another layout can hold a time zone of its own.
  else if (standard) parts.push('no time zone recorded')
  if (!standard) parts.push('not in the EXIF date format')
  return parts.join(', ')
}

/** One row for each field the file records. The date is as the file writes it, never converted. */
export function exifRows({
  make,
  model,
  taken,
  location
}: ExifReading): [label: string, value: string][] {
  const rows: [string, string][] = []
  if (make !== null) rows.push(['Camera make', make])
  if (model !== null) rows.push(['Camera model', model])
  if (taken !== null) {
    rows.push(['Date taken', taken === 'invalid' ? 'recorded, not a valid date' : dateText(taken)])
  }
  if (location === 'incomplete') {
    rows.push(['Location', 'recorded, incomplete or out of range'])
  } else if (location !== null) {
    rows.push(['Location', locationText(location)])
  }
  return rows
}
