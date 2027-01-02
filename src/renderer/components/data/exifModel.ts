import type { StoredExifResult } from '@shared/ipc'
import { overLimitText } from '@renderer/components/data/dataFormat'
import type {
  ExifDate,
  ExifLocation,
  ExifReading,
  GpsAngle
} from '../../../packages/image-exif/types'

// The words of the EXIF section in Details (#47). The data is read from the stored file for
// this showing, so nothing here says that it is stored, signed or verified.

export const EXIF_CAPTION =
  'Written in the file by a camera or a program. Birdbrain does not check it.'

/** Why there is nothing to show, or null when there is. */
export function exifNotice(result: StoredExifResult): string | null {
  switch (result.status) {
    case 'read':
      return exifRows(result).length === 0
        ? 'The EXIF data has no camera, date taken or location. Other EXIF fields are not shown.'
        : null
    case 'none':
      return 'No EXIF data found.'
    case 'unreadable':
      return 'The EXIF data could not be read. The file may hold some.'
    case 'not-found':
      return 'This file is no longer in the Case.'
    case 'missing':
      return result.path === null
        ? 'No stored file is recorded.'
        : `The stored file is not on disk at ${result.path}.`
    case 'changed':
      return 'The stored file does not match its recorded SHA-256, so its EXIF data was not read.'
    case 'too-large':
      return overLimitText(result.size, result.limit, 'EXIF data is read from files')
    case 'timeout':
      return `Reading took more than ${result.seconds} seconds and was stopped.`
    case 'crashed':
      return 'Reading the EXIF data failed.'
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
    rows.push([
      'Date taken',
      taken === 'invalid' ? 'Recorded, but not a valid date' : dateText(taken)
    ])
  }
  if (location === 'incomplete') {
    rows.push(['Location', 'Recorded, but incomplete or out of range'])
  } else if (location !== null) {
    rows.push(['Location', locationText(location)])
  }
  return rows
}
