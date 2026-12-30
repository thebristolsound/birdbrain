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

  it('fails on a package with a compressed file in it, and names the file', () => {
    const zip = createStoredZip([{ name: 'manifest.jsonl', data: '{}\n' }])
    const METHOD_OFFSET = 8
    const DEFLATE = 8
    zip.writeUInt16LE(DEFLATE, METHOD_OFFSET)
    writeFileSync(zipPath(), zip)
    expect(() => unpackPackage(zipPath(), target())).toThrow(
      `manifest.jsonl in ${zipPath()} is compressed`
    )
  })

  it('fails on a file with no zip entry in it, and writes nothing', () => {
    writeFileSync(zipPath(), 'not a zip')
    expect(() => unpackPackage(zipPath(), target())).toThrow(/^no files in the package at /)
    expect(existsSync(target())).toBe(false)
  })
})
