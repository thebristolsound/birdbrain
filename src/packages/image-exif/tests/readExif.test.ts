import { describe, expect, it } from 'vitest'
import { readExif as readFile } from '../index'
import type { ExifReading, ExifResult } from '../types'
import {
  jpegWith,
  makeExif,
  PHOTO,
  pngWith,
  TAG,
  tiffWith,
  webpWith,
  type ExifTables,
  type ExifValue
} from '../../../../tests/helpers/makeExif'

type Recorded = 'fields' | 'tiffPage'
type Shown = Omit<ExifReading, Recorded>

// What the Data screen shows of a reading. The last group here is about the rest of it.
function readExif(file: Buffer): Shown | Exclude<ExifResult, ExifReading> {
  const result = readFile(file)
  if (result.status !== 'read') return result
  const { status, make, model, taken, location, partial } = result
  return { status, make, model, taken, location, partial }
}

const FULL: Shown = {
  status: 'read',
  make: 'Acme',
  model: 'Model One',
  taken: { text: '2024:05:01 10:20:30', standard: true, offset: { text: '+02:00' } },
  location: {
    latitude: [51, 28, 40.12],
    latitudeRef: 'N',
    longitude: [0, 0, 5.31],
    longitudeRef: 'W'
  },
  partial: false
}

const read = (tables: ExifTables, bigEndian = false) =>
  readExif(jpegWith(makeExif(tables, bigEndian)))

function reading(tables: ExifTables): Shown {
  const result = read(tables)
  if (result.status !== 'read') throw new Error(`not read: ${result.status}`)
  return result
}

const taken = (text: ExifValue, offset?: ExifValue) => {
  const photo = { [TAG.taken]: text }
  return reading({ photo: offset === undefined ? photo : { ...photo, [TAG.offset]: offset } }).taken
}

const location = (changes: Record<number, ExifValue | undefined>) => {
  const gps = Object.entries({ ...PHOTO.gps, ...changes }).filter(([, value]) => value)
  return reading({ gps: Object.fromEntries(gps) as Record<number, ExifValue> }).location
}

// A WebP whose picture, of odd length, lacks its padding byte.
function unpaddedWebp(block: Buffer | null): Buffer {
  const file = webpWith(block)
  const pad = 12 + 8 + 5
  const out = Buffer.concat([file.subarray(0, pad), file.subarray(pad + 1)])
  out.writeUInt32LE(out.length - 8, 4)
  return out
}

describe('readExif', () => {
  const block = makeExif(PHOTO)
  const start = Buffer.from([0xff, 0xd8])

  it.each([
    ['a JPEG', jpegWith(block)],
    ['a PNG', pngWith(block)],
    ['a PNG that holds it after the picture', pngWith(block, {}, true)],
    [
      'a JPEG with fill bytes before the segment that holds it',
      Buffer.concat([start, Buffer.from([0xff, 0xff, 0xff]), jpegWith(block).subarray(2)])
    ],
    ['a WebP', webpWith(block)],
    [
      'a WebP that writes the JPEG header too',
      webpWith(Buffer.from(`Exif\0\0${block.toString('latin1')}`, 'latin1'))
    ],
    ['a TIFF', block],
    ['a TIFF in the other byte order', makeExif(PHOTO, true)],
    ['a JPEG in the other byte order', jpegWith(makeExif(PHOTO, true))]
  ])('reads the camera, date and location from %s', (_, file) => {
    expect(readExif(file)).toEqual(FULL)
  })

  it.each([
    ['a JPEG', jpegWith(null)],
    ['a PNG', pngWith(null)],
    ['a WebP', webpWith(null)],
    [
      'a WebP with an EXIF chunk after the end it states',
      Buffer.concat([webpWith(null), webpWith(block).subarray(webpWith(null).length)])
    ],
    ['a WebP whose last chunk lacks its padding byte', unpaddedWebp(null)],
    [
      'a TIFF that describes only its picture',
      makeExif({ image: { [TAG.orientation]: { type: 3, count: 1, bytes: Buffer.from([1, 0]) } } })
    ],
    ['a GIF', Buffer.from('GIF89a\0\0\0\0\0\0', 'latin1')],
    ['a BMP', Buffer.from('BM\0\0\0\0\0\0\0\0\0\0', 'latin1')]
  ])('says %s has no EXIF data', (_, file) => {
    expect(readExif(file)).toEqual({ status: 'none' })
  })

  it('tells EXIF data without these fields from no EXIF data', () => {
    const empty = { make: null, model: null, taken: null, location: null, partial: false }
    expect(read({ image: {} })).toEqual({ status: 'read', ...empty })
    // A TIFF that links to a table of its own for EXIF or GPS data has some, and so does one that
    // holds another date.
    const otherDates = [TAG.dateTime, TAG.digitized].map((tag) => ({
      image: { [tag]: '2024:01:01 10:00:00' }
    }))
    for (const tables of [{ photo: {} }, { gps: {} }, ...otherDates]) {
      expect(readExif(makeExif(tables))).toEqual({ status: 'read', ...empty })
    }
  })

  describe('of a TIFF with several pages', () => {
    const picture: ExifTables = {
      image: { [TAG.orientation]: { type: 3, count: 1, bytes: Buffer.from([1, 0]) } }
    }
    const dated: ExifTables = { image: { [TAG.dateTime]: '2024:01:01 10:00:00' } }
    const lostGps: ExifTables = {
      image: { [TAG.gps]: { type: 4, count: 1, bytes: Buffer.alloc(4, 0x7f) } }
    }
    const nothing = { make: null, model: null, taken: null, location: null, partial: false }

    it.each([false, true])('reads the first page that has these fields, big-endian %s', (big) => {
      const other: ExifTables = {
        image: { [TAG.make]: 'Other', [TAG.taken]: '2020:01:01 00:00:00' }
      }
      const file = tiffWith([picture, dated, PHOTO, other], big)
      const before = Buffer.from(file)
      expect(readExif(file)).toEqual(FULL)
      expect(file.equals(before)).toBe(true)
    })

    it('does not add a field from another page', () => {
      const camera = { image: PHOTO.image }
      expect(readExif(tiffWith([camera, { photo: PHOTO.photo }]))).toEqual({
        ...FULL,
        taken: null,
        location: null
      })
    })

    it('says there is no EXIF data only when no page has any', () => {
      expect(readExif(tiffWith([picture, picture, picture]))).toEqual({ status: 'none' })
      for (const pages of [
        [picture, dated],
        [dated, picture]
      ]) {
        expect(readExif(tiffWith(pages))).toEqual({ status: 'read', ...nothing })
      }
    })

    it('says so when a page could not be read', () => {
      const unreadable = { status: 'unreadable' }
      expect(readExif(tiffWith([lostGps, dated]))).toEqual(unreadable)
      expect(readExif(tiffWith([dated, lostGps]))).toEqual(unreadable)
      expect(readExif(tiffWith([lostGps, PHOTO]))).toEqual({ ...FULL, partial: true })
      const first = tiffWith([picture]).length
      const file = tiffWith([picture, PHOTO])
      // Cut inside the link to the second page, before its table, and inside it.
      for (const end of [first - 2, first, first + 10]) {
        expect(readExif(file.subarray(0, end))).toEqual(unreadable)
      }
    })

    it('reads 1,000 pages, and never says that a file with more has none', () => {
      const pages = Array.from({ length: 999 }, () => picture)
      expect(readExif(tiffWith([...pages, PHOTO]))).toEqual(FULL)
      expect(readExif(tiffWith([...pages, picture]))).toEqual({ status: 'none' })
      expect(readExif(tiffWith([...pages, picture, PHOTO]))).toEqual({ status: 'unreadable' })
    })

    it('ends when the links between pages form a loop', () => {
      const file = tiffWith([picture, picture])
      file.writeUInt32LE(8, file.length - 4)
      expect(readExif(file)).toEqual({ status: 'unreadable' })
    })
  })

  // The second table of a photo's EXIF data describes its small preview, not the photo.
  it('does not take the preview in a JPEG for a page', () => {
    const file = jpegWith(tiffWith([{ image: {} }, PHOTO]))
    expect(readExif(file)).toMatchObject({ status: 'read', make: null, taken: null })
  })

  describe('of a damaged file', () => {
    const overlongWebp = webpWith(block)
    overlongWebp.writeUInt32LE(overlongWebp.length, 16)

    it.each([
      ['a JPEG cut before its picture', jpegWith(null).subarray(0, 40)],
      [
        'a JPEG with something else where a segment starts',
        Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 2]), Buffer.alloc(40)])
      ],
      ['a PNG cut before its end', pngWith(null).subarray(0, -12)],
      ['a PNG cut inside its EXIF data', pngWith(block).subarray(0, 100)],
      ['a WebP shorter than it says', webpWith(null).subarray(0, -6)],
      ['a WebP with EXIF data and a picture length past its end', overlongWebp],
      ['a WebP with EXIF data and no padding byte before it', unpaddedWebp(block)],
      ['a file of no known format', Buffer.from('%PDF-1.7 and more')],
      ['a RIFF file that is no WebP', Buffer.from('RIFF\x04\0\0\0WAVE', 'latin1')],
      ['an empty file', Buffer.alloc(0)],
      [
        'EXIF data that starts with no byte order',
        jpegWith(Buffer.from('XX*\0\x08\0\0\0\0\0\0\0', 'latin1'))
      ],
      ['a first table cut off', jpegWith(block.subarray(0, 30))]
    ])('says nothing was read from %s', (_, file) => {
      expect(readExif(file)).toEqual({ status: 'unreadable' })
    })

    it('refuses PNG data that fails its checksum', () => {
      const file = pngWith(block)
      file[file.indexOf('Acme')] = 'B'.charCodeAt(0)
      expect(readExif(file)).toEqual({ status: 'unreadable' })
    })

    // ImageMagick wrote EXIF data this way before PNG had a chunk for it.
    it.each([
      ['zTXt', 'exif'],
      ['tEXt', 'exif'],
      ['zTXt', 'APP1']
    ])('does not say a PNG with EXIF data as text in %s, named %s, has none', (type, name) => {
      const text = Buffer.from(`Raw profile type ${name}\0\0`, 'latin1')
      expect(readExif(pngWith(null, { [type]: text }))).toEqual({ status: 'unreadable' })
      expect(readExif(pngWith(block, { [type]: text }))).toEqual(FULL)
      const other = Buffer.from('Comment\0Raw profile type exif\0', 'latin1')
      expect(readExif(pngWith(null, { [type]: other }))).toEqual({ status: 'none' })
    })

    it('keeps what it read when a later table is cut off, and says a part is missing', () => {
      const gpsTable = makeExif({ image: PHOTO.image, photo: PHOTO.photo }).length + 12
      expect(readExif(jpegWith(block.subarray(0, gpsTable + 20)))).toEqual({
        ...FULL,
        location: null,
        partial: true
      })
    })

    it('says a cut-off table with nothing before it cannot be read', () => {
      const dated = makeExif({ photo: PHOTO.photo })
      expect(readExif(jpegWith(dated.subarray(0, 40)))).toEqual({ status: 'unreadable' })
    })

    // exif-reader gives "Mod" for this one.
    it('shows no text that runs past the end of the data', () => {
      const cut = makeExif({ image: PHOTO.image })
      expect(readExif(jpegWith(cut.subarray(0, cut.indexOf('Model') + 3)))).toMatchObject({
        make: 'Acme',
        model: null,
        partial: true
      })
    })

    it('takes a field of another type, or far too long, as one it cannot read', () => {
      const number: ExifValue = { type: 3, count: 1, bytes: Buffer.from([7, 0]) }
      const other = { make: 'Acme', model: null, partial: true }
      const withModel = (value: ExifValue) =>
        read({ image: { ...PHOTO.image, [TAG.model]: value } })
      expect(withModel(number)).toMatchObject(other)
      expect(withModel('M'.repeat(1_000))).toMatchObject(other)
      expect(withModel('M'.repeat(999))).toMatchObject({ model: 'M'.repeat(999), partial: false })
    })
  })

  describe('of the camera', () => {
    const make = (value: ExifValue) =>
      reading({ image: { [TAG.make]: value, [TAG.model]: 'One' } }).make

    it('reads text that is not ASCII, and marks bytes that are no text', () => {
      expect(make('Кодак 写真')).toBe('Кодак 写真')
      expect(make({ type: 2, count: 6, bytes: Buffer.from('Caf\xe9!\0', 'latin1') })).toBe(
        'Caf\ufffd!'
      )
    })

    it('drops padding, and leaves a blank name out', () => {
      expect(make('Acme   ')).toBe('Acme')
      expect(make('Acme\0junk')).toBe('Acme')
      expect(make('   ')).toBeNull()
      expect(make('')).toBeNull()
    })
  })

  describe('of the date', () => {
    it('gives the date as written, with its offset only when the file has one', () => {
      const text = '2024:02:29 23:59:59'
      expect(taken(text, '-03:30')).toEqual({ text, standard: true, offset: { text: '-03:30' } })
      expect(taken(text)).toEqual({ text, standard: true, offset: null })
      expect(taken(text, '   :  ')).toEqual({ text, standard: true, offset: null })
    })

    describe('with an offset that cannot be read', () => {
      const text = '2024:01:01 10:00:00'
      const unreadable = { taken: { text, standard: true, offset: 'unreadable' }, partial: true }

      it('says so when the offset has another type', () => {
        const offset: ExifValue = { type: 3, count: 1, bytes: Buffer.from([7, 0]) }
        expect(reading({ photo: { [TAG.taken]: text, [TAG.offset]: offset } })).toMatchObject(
          unreadable
        )
      })

      it('says so when the data ends inside the offset', () => {
        const dated = makeExif({ photo: { [TAG.taken]: text, [TAG.offset]: '+02:00' } })
        const cut = dated.subarray(0, dated.indexOf('+02:00') + 3)
        expect(readExif(jpegWith(cut))).toMatchObject(unreadable)
      })

      it('says so when the table that could hold it is cut off', () => {
        const whole = makeExif({ image: { [TAG.taken]: text }, photo: PHOTO.photo })
        const cut = whole.subarray(0, whole.indexOf(text) + text.length + 5)
        expect(readExif(jpegWith(cut))).toMatchObject(unreadable)
      })
    })

    it.each([
      ['a JPEG', jpegWith],
      ['a TIFF', (tiff: Buffer) => tiff]
    ])('finds the date and its offset in the first table of %s', (_, file) => {
      const other = { [TAG.taken]: '2020:01:01 00:00:00', [TAG.offset]: '+09:00' }
      expect(readExif(file(makeExif({ image: PHOTO.photo })))).toMatchObject({
        taken: FULL.taken,
        partial: false
      })
      // The table for EXIF data goes before it.
      expect(readExif(file(makeExif({ image: other, photo: PHOTO.photo })))).toMatchObject({
        taken: FULL.taken
      })
    })

    it.each([
      '2024:05:01 10:20',
      '2024/05/01 10:20:30',
      '2024:05:01T10:20:30',
      '2024:05:01 10:20:30+02:00',
      'May 2024',
      // Not checked, so one that does not exist shows as well.
      '2023-13-01 10:00:00',
      '0000:00:00'
    ])('gives %j as written, and says it is not in the EXIF layout', (text) => {
      expect(taken(text)).toEqual({ text, standard: false, offset: null })
    })

    it.each([
      '0000:00:00 00:00:00',
      '0000:01:01 00:00:00',
      '    :  :     :  :  ',
      '',
      '2023:13:01 10:00:00',
      '2023:02:29 10:00:00',
      '2023:02:01 24:00:00',
      '2023:02:01 10:60:00'
    ])('says %j is not a valid date', (text) => {
      expect(taken(text, '+02:00')).toBe('invalid')
    })

    // The library reads month 13 as the January that follows, a date this file does hold.
    it('is not misled by another date in the file', () => {
      const image = { [TAG.dateTime]: '2024:01:01 10:00:00' }
      const photo = { [TAG.taken]: '2023:13:01 10:00:00' }
      expect(reading({ image, photo }).taken).toBe('invalid')
    })

    it('does not take the date the file was changed as the date taken', () => {
      const image = { ...PHOTO.image, [TAG.dateTime]: '2024:01:01 10:00:00' }
      expect(reading({ image }).taken).toBeNull()
    })
  })

  describe('of the location', () => {
    it.each([
      ['N', 'E'],
      ['N', 'W'],
      ['S', 'E'],
      ['S', 'W']
    ])('keeps the direction letters %s and %s', (latitudeRef, longitudeRef) => {
      expect(
        location({ [TAG.latitudeRef]: latitudeRef, [TAG.longitudeRef]: longitudeRef })
      ).toEqual({ ...(FULL.location as object), latitudeRef, longitudeRef })
    })

    const at = (degrees: number, minutes = 0, seconds = 0): ExifValue => [
      [degrees, 1],
      [minutes, 1],
      [seconds, 1]
    ]

    it.each<[string, Record<number, ExifValue | undefined>]>([
      ['no latitude', { [TAG.latitude]: undefined }],
      ['no longitude', { [TAG.longitude]: undefined }],
      ['no latitude letter', { [TAG.latitudeRef]: undefined }],
      ['no longitude letter', { [TAG.longitudeRef]: undefined }],
      ['the letters the wrong way round', { [TAG.latitudeRef]: 'E', [TAG.longitudeRef]: 'N' }],
      ['a blank letter', { [TAG.latitudeRef]: '' }],
      ['a latitude over 90 degrees', { [TAG.latitude]: at(90, 0, 1) }],
      ['a longitude over 180 degrees', { [TAG.longitude]: at(180, 0, 1) }],
      ['60 minutes', { [TAG.latitude]: at(51, 60) }],
      ['60 seconds', { [TAG.longitude]: at(0, 0, 60) }],
      [
        '0/0 for seconds',
        {
          [TAG.latitude]: [
            [51, 1],
            [28, 1],
            [0, 0]
          ]
        }
      ],
      [
        '1/0 for degrees',
        {
          [TAG.latitude]: [
            [1, 0],
            [28, 1],
            [0, 1]
          ]
        }
      ],
      ['degrees alone', { [TAG.latitude]: [[51, 1]] }],
      [
        'a negative number',
        {
          [TAG.latitude]: {
            type: 10,
            count: 3,
            bytes: Buffer.from(new Int32Array([-51, 1, 0, 1, 0, 1]).buffer)
          }
        }
      ]
    ])('says a location with %s is incomplete', (_, changes) => {
      expect(location(changes)).toBe('incomplete')
    })

    it('takes a location at the limits, and one at zero', () => {
      expect(location({ [TAG.latitude]: at(90), [TAG.longitude]: at(180) })).toMatchObject({
        latitude: [90, 0, 0],
        longitude: [180, 0, 0]
      })
      expect(location({ [TAG.latitude]: at(0), [TAG.longitude]: at(0) })).toMatchObject({
        latitude: [0, 0, 0]
      })
    })

    it('leaves out GPS data that names no place', () => {
      const version: ExifValue = { type: 1, count: 4, bytes: Buffer.from([2, 3, 0, 0]) }
      expect(reading({ image: PHOTO.image, gps: { 0: version } }).location).toBeNull()
    })
  })

  // Every cut and every changed byte of a small file, so no damage to one ends the process.
  it('answers a file cut or changed at any byte, and never with a wrong shape', () => {
    const statuses = new Set<string>()
    for (const file of [jpegWith(block), pngWith(block), webpWith(block), block]) {
      for (let at = 0; at < file.length; at += 1) {
        statuses.add(readExif(file.subarray(0, at)).status)
        for (const value of [0, 0xff]) {
          const changed = Buffer.from(file)
          changed[at] = value
          statuses.add(readExif(changed).status)
        }
      }
    }
    expect([...statuses].sort()).toEqual(['none', 'read', 'unreadable'])
  })

  // What a commit signs, so each value is the file's own and nothing is worked out.
  describe('the fields as the file writes them', () => {
    const fieldsOf = (file: Buffer): ExifReading['fields'] => {
      const result = readFile(file)
      if (result.status !== 'read') throw new Error(`not read: ${result.status}`)
      return result.fields
    }
    const written = (tables: ExifTables) => fieldsOf(jpegWith(makeExif(tables)))
    const ALL = {
      Make: 'Acme',
      Model: 'Model One',
      DateTimeOriginal: '2024:05:01 10:20:30',
      OffsetTimeOriginal: '+02:00',
      GPSLatitudeRef: 'N',
      GPSLatitude: PHOTO.gps[TAG.latitude],
      GPSLongitudeRef: 'W',
      GPSLongitude: PHOTO.gps[TAG.longitude]
    }

    it.each([false, true])('gives all of them, big-endian %s', (big) => {
      expect(fieldsOf(jpegWith(makeExif(PHOTO, big)))).toEqual(ALL)
    })

    it('leaves out a field the file does not have, and no other', () => {
      expect(written({ image: PHOTO.image })).toEqual({ Make: 'Acme', Model: 'Model One' })
      expect(written({ gps: { [TAG.latitudeRef]: 'N' } })).toEqual({ GPSLatitudeRef: 'N' })
      expect(written({ image: {} })).toEqual({})
    })

    it('keeps padding, a blank value and a date that does not exist', () => {
      const image = { [TAG.make]: 'Acme  ', [TAG.model]: '' }
      const photo = { [TAG.taken]: '0000:00:00 00:00:00', [TAG.offset]: '   :  ' }
      expect(written({ image, photo })).toEqual({
        Make: 'Acme  ',
        Model: '',
        DateTimeOriginal: '0000:00:00 00:00:00',
        OffsetTimeOriginal: '   :  '
      })
    })

    it('keeps the fractions of a location, also those with no value', () => {
      const latitude: ExifValue = [
        [1, 3],
        [0, 0],
        [4_294_967_295, 0]
      ]
      expect(written({ gps: { ...PHOTO.gps, [TAG.latitude]: latitude } })).toMatchObject({
        GPSLatitude: latitude
      })
    })

    it('keeps text in UTF-8, with its byte order mark, and ends it at a null byte', () => {
      expect(written({ image: { [TAG.make]: '\ufeffКодак\0junk' } })).toEqual({
        Make: '\ufeffКодак'
      })
    })

    const number: ExifValue = { type: 3, count: 1, bytes: Buffer.from([7, 0]) }
    it.each<[string, ExifTables]>([
      [
        'bytes that are no text',
        { image: { [TAG.make]: { type: 2, count: 5, bytes: Buffer.from('Caf\xe9\0', 'latin1') } } }
      ],
      ['a camera of another type', { image: { ...PHOTO.image, [TAG.model]: number } }],
      ['degrees alone', { gps: { ...PHOTO.gps, [TAG.latitude]: [[51, 1]] } }],
      ['a location of another type', { gps: { ...PHOTO.gps, [TAG.longitude]: number } }],
      [
        'a location of a type EXIF does not have',
        { gps: { [TAG.latitude]: { ...number, type: 13 } } }
      ]
    ])('gives none when one of them has %s', (_, tables) => {
      expect(written(tables)).toBe('unreadable')
    })

    it('gives none when the data ends inside a location', () => {
      const whole = makeExif({ image: PHOTO.image, gps: PHOTO.gps })
      const file = jpegWith(whole.subarray(0, -1))
      expect(readFile(file)).toMatchObject({ location: 'incomplete', fields: 'unreadable' })
    })

    it('keeps the camera for the screen when the data ends inside the last entry', () => {
      const gps = { [TAG.latitudeRef]: 'N', [TAG.longitudeRef]: 'W' }
      const whole = makeExif({ image: PHOTO.image, gps })
      // Half of the last entry, and the four bytes that end the table, are gone.
      const cut = whole.subarray(0, -6 - 4)
      expect(readFile(jpegWith(cut))).toMatchObject({
        make: 'Acme',
        location: 'incomplete',
        fields: 'unreadable'
      })
    })

    it('gives none when one of two values cannot be read', () => {
      const photo = { [TAG.taken]: '2024:05:01 10:20:30' }
      expect(written({ image: { [TAG.taken]: number }, photo })).toBe('unreadable')
    })

    // The model under the tag of the make, so the table has two of them.
    const twice = (tables: ExifTables, from: number, to: number): Buffer => {
      const block = makeExif(tables)
      const tag = (value: number) => Buffer.from([value & 0xff, value >> 8])
      const at = block.indexOf(tag(from), 10)
      tag(to).copy(block, at)
      return jpegWith(block)
    }

    it('gives none when the file has two values for one of them', () => {
      expect(fieldsOf(twice({ image: PHOTO.image }, TAG.model, TAG.make))).toBe('ambiguous')
      const same = { [TAG.make]: 'Acme', [TAG.model]: 'Acme' }
      expect(fieldsOf(twice({ image: same }, TAG.model, TAG.make))).toEqual({ Make: 'Acme' })
    })

    it('does not join the date of one table to the time zone of another', () => {
      const image = { [TAG.taken]: '2020:01:01 00:00:00', [TAG.offset]: '+09:00' }
      const photo = { [TAG.taken]: '2024:05:01 10:20:30' }
      expect(written({ image, photo })).toBe('ambiguous')
      const agreed = { [TAG.taken]: image[TAG.taken] }
      expect(written({ image, photo: agreed })).toEqual({
        DateTimeOriginal: '2020:01:01 00:00:00',
        OffsetTimeOriginal: '+09:00'
      })
      expect(written({ photo: { [TAG.offset]: '+09:00' } })).toEqual({
        OffsetTimeOriginal: '+09:00'
      })
    })

    it.each([
      ['a JPEG', jpegWith],
      ['a TIFF', (tiff: Buffer) => tiff]
    ])('does not join them either when each table of %s has only one', (_, file) => {
      const date = { [TAG.taken]: '2024:05:01 10:20:30' }
      const zone = { [TAG.offset]: '+09:00' }
      expect(fieldsOf(file(makeExif({ image: date, photo: zone })))).toBe('ambiguous')
      expect(fieldsOf(file(makeExif({ image: zone, photo: date })))).toBe('ambiguous')
    })

    it('gives none when the file links to two tables for a location', () => {
      const tables = { image: { [TAG.photo]: { type: 4, count: 1, bytes: Buffer.alloc(4, 1) } } }
      expect(fieldsOf(twice({ ...tables, gps: PHOTO.gps }, TAG.photo, TAG.gps))).toBe('ambiguous')
    })

    it('takes two links to one table for one link', () => {
      const file = twice({ photo: {}, gps: PHOTO.gps }, TAG.photo, TAG.gps)
      const last = file.lastIndexOf(Buffer.from([0x25, 0x88, 4, 0]))
      const first = file.indexOf(Buffer.from([0x25, 0x88, 4, 0]))
      expect(first).toBeLessThan(last)
      expect(fieldsOf(file)).toBe('ambiguous')
      file.copy(file, first, last, last + 12)
      const { GPSLatitudeRef, GPSLatitude, GPSLongitudeRef, GPSLongitude } = ALL
      expect(fieldsOf(file)).toEqual({ GPSLatitudeRef, GPSLatitude, GPSLongitudeRef, GPSLongitude })
    })

    // A later page is read from a copy whose bytes 4 to 7 link to it, which the file does not say.
    describe.each([false, true])('with an offset into the header, big-endian %s', (big) => {
      const number = (value: number): Buffer => {
        const bytes = Buffer.alloc(4)
        if (big) bytes.writeUInt32BE(value)
        else bytes.writeUInt32LE(value)
        return bytes
      }
      // The entry of the first tag with this type and count, made to point into the header.
      const pointed = (file: Buffer, tag: number, type: number, count: number, to: number) => {
        const entry = Buffer.alloc(4)
        if (big) entry.writeUInt32BE(tag * 0x10000 + type)
        else entry.writeUInt32LE(type * 0x10000 + tag)
        const at = file.indexOf(Buffer.concat([entry, number(count)]))
        expect(at).toBeGreaterThan(0)
        number(to).copy(file, at + 8)
        return file
      }

      it.each([1, 4, 7])('gives no location from offset %i', (to) => {
        for (const pages of [[PHOTO], [{ image: {} }, PHOTO]]) {
          const file = pointed(tiffWith(pages, big), TAG.latitude, 5, 3, to)
          expect(readFile(file)).toMatchObject({
            make: 'Acme',
            location: 'incomplete',
            fields: 'unreadable',
            tiffPage: pages.length
          })
        }
      })

      it('gives no text from it', () => {
        const file = pointed(tiffWith([{ image: {} }, PHOTO], big), TAG.model, 2, 10, 4)
        expect(readFile(file)).toMatchObject({ model: null, partial: true, fields: 'unreadable' })
      })

      it.each([
        ['EXIF', TAG.photo, { taken: null }],
        ['GPS', TAG.gps, { location: null }]
      ])('reads no %s table from it', (_name, tag, lost) => {
        const file = pointed(tiffWith([{ image: {} }, PHOTO], big), tag, 4, 1, 4)
        expect(readFile(file)).toMatchObject({ ...lost, partial: true })
      })

      it('follows no link that is not a whole number in its entry', () => {
        // One fraction, which exif-reader works out from the eight bytes it points to.
        const link: ExifValue = { type: 5, count: 1, bytes: Buffer.concat([number(8), number(1)]) }
        const image = { ...PHOTO.image, [TAG.gps]: link }
        expect(readFile(tiffWith([{ image: {} }, { image }], big))).toMatchObject({
          make: 'Acme',
          partial: true
        })
      })
    })

    it('gives none of a later page when an earlier one is not clear', () => {
      const first = twice({ image: { [TAG.make]: 'Acme', [TAG.model]: '' } }, TAG.model, TAG.make)
      expect(readFile(first)).toMatchObject({ make: null, fields: 'ambiguous' })
      const pages = [{ image: { [TAG.make]: 'Acme', [TAG.model]: '' } }, PHOTO]
      const file = tiffWith(pages)
      Buffer.from([TAG.make & 0xff, TAG.make >> 8]).copy(file, 8 + 2 + 12)
      expect(readFile(file)).toMatchObject({ ...FULL, fields: 'ambiguous', tiffPage: 2 })
      const alone = tiffWith(pages.slice(0, 1))
      Buffer.from([TAG.make & 0xff, TAG.make >> 8]).copy(alone, 8 + 2 + 12)
      expect(readFile(alone)).toMatchObject({ status: 'read', make: null, fields: 'ambiguous' })
    })

    it('never gives some of them as all of them from a file that is cut off', () => {
      let whole = 0
      for (const file of [jpegWith(block), pngWith(block), webpWith(block), block]) {
        for (let end = 0; end <= file.length; end += 1) {
          const result = readFile(file.subarray(0, end))
          if (result.status !== 'read' || result.partial || typeof result.fields === 'string') {
            continue
          }
          expect(result.fields).toEqual(ALL)
          whole += 1
        }
      }
      expect(whole).toBeGreaterThanOrEqual(4)
    })

    it('names the page of a TIFF that they come from', () => {
      const picture: ExifTables = { image: { [TAG.orientation]: number } }
      expect(readFile(tiffWith([picture, PHOTO]))).toMatchObject({ fields: ALL, tiffPage: 2 })
      expect(readFile(makeExif(PHOTO))).toMatchObject({ fields: ALL, tiffPage: 1 })
      expect(readFile(jpegWith(block))).toMatchObject({ tiffPage: null })
    })
  })
})
