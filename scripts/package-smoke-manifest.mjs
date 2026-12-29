// What scripts/package-smoke.mjs checks on disk after the packaged app took its Capture. Apart
// from that script because it runs on import, so a test cannot load it
// (tests/packageSmokeManifest.test.ts covers this module).
//
// Every absence is a failure with its own message: a missing or empty Manifest must never read
// as one with nothing wrong in it.

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

function readEntries(path) {
  if (!existsSync(path)) throw new Error(`no Manifest at ${path}`)
  const lines = readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
  if (lines.length === 0) throw new Error(`the Manifest at ${path} is empty`)
  return lines.map((line, index) => {
    try {
      return JSON.parse(line)
    } catch {
      throw new Error(`line ${index + 1} of the Manifest at ${path} is not JSON`)
    }
  })
}

/**
 * Returns the `capture` entry the Case folder's Manifest holds for `url`, having matched the
 * page archive on disk against the entry's contentHash. The chain and its signatures are the
 * standalone verifier's to check, not this function's.
 *
 * @param {string} caseDir
 * @param {string} url
 */
export function checkCaptureRecord(caseDir, url) {
  const path = join(caseDir, 'manifest.jsonl')
  const entries = readEntries(path)
  const captures = entries.filter((entry) => entry.type === 'capture')
  if (captures.length === 0) {
    const found = entries.map((entry) => entry.type).join(', ')
    throw new Error(`the Manifest at ${path} holds no capture entry (found: ${found})`)
  }
  const entry = captures.find((capture) => capture.url === url)
  if (!entry) {
    const found = captures.map((capture) => capture.url).join(', ')
    throw new Error(`no capture entry for ${url} (found: ${found})`)
  }
  for (const field of ['captureId', 'contentHash']) {
    if (!entry[field]) throw new Error(`the capture entry for ${url} has no ${field}`)
  }
  const archive = join(caseDir, `${entry.captureId}.mhtml`)
  if (!existsSync(archive)) throw new Error(`no page archive at ${archive}`)
  const actual = createHash('sha256').update(readFileSync(archive)).digest('hex')
  if (actual !== entry.contentHash) {
    throw new Error(
      `the page archive ${archive} does not match the contentHash of its entry (${actual}, not ${entry.contentHash})`
    )
  }
  return entry
}

/**
 * Unpacks an Evidence Package into `dir`, for the verifier, which reads a folder. The app stores
 * every file uncompressed (src/main/services/zip.ts), so this needs no unzip tool on the runner.
 *
 * @param {string} zipPath
 * @param {string} dir
 */
export function unpackPackage(zipPath, dir) {
  const LOCAL_FILE_HEADER = 0x04034b50
  const zip = readFileSync(zipPath)
  let offset = 0
  let files = 0
  while (offset + 30 <= zip.length && zip.readUInt32LE(offset) === LOCAL_FILE_HEADER) {
    const nameEnd = offset + 30 + zip.readUInt16LE(offset + 26)
    const name = zip.toString('utf8', offset + 30, nameEnd)
    if (zip.readUInt16LE(offset + 8) !== 0) throw new Error(`${name} in ${zipPath} is compressed`)
    const start = nameEnd + zip.readUInt16LE(offset + 28)
    const end = start + zip.readUInt32LE(offset + 18)
    const path = join(dir, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, zip.subarray(start, end))
    offset = end
    files += 1
  }
  if (files === 0) throw new Error(`no files in the package at ${zipPath}`)
}
