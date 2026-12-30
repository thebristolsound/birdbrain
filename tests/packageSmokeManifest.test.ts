import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createHash } from 'crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createStoredZip } from '@main/services/zip'
import {
  checkCaptureRecord,
  unpackPackage
  // @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
} from '../scripts/package-smoke-manifest.mjs'

const URL_UNDER_TEST = 'http://smoke-page.test:4000/page'
const ARCHIVE = 'MIME-Version: 1.0\r\n\r\n<h1>Packaged smoke page</h1>'
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

const captureEntry = {
  type: 'capture',
  captureId: 'capture-1',
  url: URL_UNDER_TEST,
  contentHash: sha256(ARCHIVE)
}
const otherEntry = { type: 'timestamp', captureId: 'capture-1' }

let dir: string

const writeManifest = (...entries: object[]) =>
  writeFileSync(
    join(dir, 'manifest.jsonl'),
    entries.map((entry) => `${JSON.stringify(entry)}\n`).join('')
  )
const check = () => checkCaptureRecord(dir, URL_UNDER_TEST)

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'package-smoke-manifest-'))
  writeFileSync(join(dir, 'capture-1.mhtml'), ARCHIVE)
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('the Manifest check of the package smoke test', () => {
  it('passes a Manifest whose capture entry matches the page archive on disk', () => {
    writeManifest(captureEntry, otherEntry)
    expect(check()).toEqual(captureEntry)
  })

  it('fails when there is no Manifest', () => {
    expect(check).toThrow(/^no Manifest at .*manifest\.jsonl$/)
  })

  it.each(['', '\n \n'])('fails on a Manifest with no entry in it (%j)', (text) => {
    writeFileSync(join(dir, 'manifest.jsonl'), text)
    expect(check).toThrow(/^the Manifest at .* is empty$/)
  })

  it('fails on a line that is not JSON, and says which', () => {
    writeFileSync(join(dir, 'manifest.jsonl'), `${JSON.stringify(captureEntry)}\n{"type":`)
    expect(check).toThrow(/^line 2 of the Manifest at .* is not JSON$/)
  })

  it('fails when no entry is a capture entry', () => {
    writeManifest(otherEntry)
    expect(check).toThrow(/^the Manifest at .* holds no capture entry \(found: timestamp\)$/)
  })

  it('fails when the capture entry names another address', () => {
    writeManifest({ ...captureEntry, url: 'http://smoke-page.test:4000/other' })
    expect(check).toThrow(
      `no capture entry for ${URL_UNDER_TEST} (found: http://smoke-page.test:4000/other)`
    )
  })

  it('fails when the page archive has one changed byte', () => {
    writeManifest(captureEntry)
    writeFileSync(join(dir, 'capture-1.mhtml'), ARCHIVE.replace('smoke', 'smokf'))
    expect(check).toThrow(/^the page archive .* does not match the contentHash of its entry/)
  })

  it('fails when the page archive is missing', () => {
    writeManifest(captureEntry)
    rmSync(join(dir, 'capture-1.mhtml'))
    expect(check).toThrow(/^no page archive at .*capture-1\.mhtml$/)
  })

  it.each(['captureId', 'contentHash'])('fails when the capture entry has no %s', (field) => {
    writeManifest({ ...captureEntry, [field]: undefined })
    expect(check).toThrow(`the capture entry for ${URL_UNDER_TEST} has no ${field}`)
  })
})

describe('unpacking the Evidence Package for the verifier', () => {
  const zipPath = () => join(dir, 'evidence.zip')
  const target = () => join(dir, 'package')

  it('writes every file of a package the app wrote', () => {
    writeFileSync(
      zipPath(),
      createStoredZip([
        { name: 'manifest.jsonl', data: '{}\n' },
        { name: 'captures/one/page.mhtml', data: ARCHIVE }
      ])
    )
    unpackPackage(zipPath(), target())
    expect(readFileSync(join(target(), 'manifest.jsonl'), 'utf8')).toBe('{}\n')
    expect(readFileSync(join(target(), 'captures/one/page.mhtml'), 'utf8')).toBe(ARCHIVE)
  })

  // Offsets of a zip's fixed fields: an entry of the directory, and the record that ends it.
  const DIRECTORY_END_SIZE = 22
  const directoryAt = (zip: Buffer) => zip.readUInt32LE(zip.length - 6)
  const twoFiles = () =>
    createStoredZip([
      { name: 'manifest.jsonl', data: '{}\n' },
      { name: 'captures/one/page.mhtml', data: ARCHIVE }
    ])
  const unpack = (zip: Buffer | string) => {
    writeFileSync(zipPath(), zip)
    return () => unpackPackage(zipPath(), target())
  }

  it('fails on a package with a compressed file in it, and names the file', () => {
    const zip = twoFiles()
    const METHOD_OFFSET = 10
    const DEFLATE = 8
    zip.writeUInt16LE(DEFLATE, directoryAt(zip) + METHOD_OFFSET)
    expect(unpack(zip)).toThrow(`manifest.jsonl in ${zipPath()} is compressed`)
  })

  it('fails on a package cut off after its files, though every file is there', () => {
    const zip = twoFiles()
    expect(unpack(zip.subarray(0, directoryAt(zip)))).toThrow(
      `no zip directory at the end of ${zipPath()}: it is cut short or is not a zip`
    )
    expect(existsSync(target())).toBe(false)
  })

  it('fails on a package that lost its last byte', () => {
    const zip = twoFiles()
    expect(unpack(zip.subarray(0, zip.length - 1))).toThrow(/^no zip directory at the end of /)
  })

  it('fails when the directory is not as long as the zip says', () => {
    const zip = twoFiles()
    const sizeAt = zip.length - DIRECTORY_END_SIZE + 12
    zip.writeUInt32LE(zip.readUInt32LE(sizeAt) - 1, sizeAt)
    expect(unpack(zip)).toThrow(
      `the zip directory of ${zipPath()} does not have the size it states`
    )
  })

  it('fails when the directory gives an uncompressed file two sizes', () => {
    const zip = twoFiles()
    const UNCOMPRESSED_SIZE_OFFSET = 24
    zip.writeUInt32LE(1, directoryAt(zip) + UNCOMPRESSED_SIZE_OFFSET)
    expect(unpack(zip)).toThrow(
      `manifest.jsonl in ${zipPath()} is uncompressed but states two sizes`
    )
  })

  it('fails when the directory lists fewer files than it states', () => {
    const zip = twoFiles()
    zip.writeUInt16LE(3, zip.length - DIRECTORY_END_SIZE + 10)
    expect(unpack(zip)).toThrow(`the zip directory of ${zipPath()} lacks entry 3 of 3`)
  })

  it('fails when the directory lists more files than it states', () => {
    const zip = twoFiles()
    zip.writeUInt16LE(1, zip.length - DIRECTORY_END_SIZE + 10)
    expect(unpack(zip)).toThrow(
      `the zip directory of ${zipPath()} holds more than the 1 files it states`
    )
  })

  it.each([
    ['checksum', 14],
    ['size', 18],
    ['name', 30]
  ])('fails when the %s in front of a file is not the one in the directory', (_field, at) => {
    const zip = twoFiles()
    zip.writeUInt8(zip.readUInt8(at) ^ 1, at)
    expect(unpack(zip)).toThrow(
      `manifest.jsonl in ${zipPath()} does not match its entry in the zip directory`
    )
  })

  it('fails when a file the directory lists is not where it says', () => {
    const zip = twoFiles()
    const LOCAL_HEADER_OFFSET = 42
    zip.writeUInt32LE(5, directoryAt(zip) + LOCAL_HEADER_OFFSET)
    expect(unpack(zip)).toThrow(
      `manifest.jsonl is in the directory of ${zipPath()} but not in the zip`
    )
  })

  it('fails when one byte of a file changed, and names the file', () => {
    const zip = twoFiles()
    zip.write('smokf', zip.indexOf('smoke'))
    expect(unpack(zip)).toThrow(
      `captures/one/page.mhtml in ${zipPath()} does not match its checksum`
    )
  })

  it('fails on a zip with no file in it', () => {
    expect(unpack(createStoredZip([]))).toThrow(/^no files in the package at /)
  })

  it.each(['', 'not a zip', 'not a zip, but longer than the record that ends one'])(
    'fails on a file that is not a zip, and writes nothing (%j)',
    (text) => {
      expect(unpack(text)).toThrow(/^no zip directory at the end of /)
      expect(existsSync(target())).toBe(false)
    }
  )
})
