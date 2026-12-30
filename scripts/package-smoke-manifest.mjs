// What scripts/package-smoke.mjs checks on disk after the packaged app took its Capture. Apart
// from that script because it runs on import, so a test cannot load it
// (tests/packageSmokeManifest.test.ts covers this module).
//
// Every absence is a failure with its own message: a missing or empty Manifest must never read
// as one with nothing wrong in it.

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { crc32 } from 'node:zlib'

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
 * It finds the files through the directory at the end of the zip, as every unzip tool does, so
 * a package that a recipient could not open fails here too. It checks each file against the
 * checksum the zip states for it.
 *
 * @param {string} zipPath
 * @param {string} dir
 */
export function unpackPackage(zipPath, dir) {
  const LOCAL_FILE_HEADER = 0x04034b50
  const DIRECTORY_ENTRY = 0x02014b50
  const DIRECTORY_END = 0x06054b50
  const zip = readFileSync(zipPath)
  const holds = (signature, at, size) =>
    at + size <= zip.length && zip.readUInt32LE(at) === signature

  const end = zip.length - 22
  if (end < 0 || !holds(DIRECTORY_END, end, 22)) {
    throw new Error(`no zip directory at the end of ${zipPath}: it is cut short or is not a zip`)
  }
  const count = zip.readUInt16LE(end + 10)
  if (count === 0) throw new Error(`no files in the package at ${zipPath}`)

  let at = zip.readUInt32LE(end + 16)
  if (at + zip.readUInt32LE(end + 12) !== end) {
    throw new Error(`the zip directory of ${zipPath} does not have the size it states`)
  }
  for (let file = 1; file <= count; file += 1) {
    if (!holds(DIRECTORY_ENTRY, at, 46)) {
      throw new Error(`the zip directory of ${zipPath} lacks entry ${file} of ${count}`)
    }
    const nameEnd = at + 46 + zip.readUInt16LE(at + 28)
    const nameBytes = zip.subarray(at + 46, nameEnd)
    const name = nameBytes.toString('utf8')
    const size = zip.readUInt32LE(at + 20)
    if (zip.readUInt16LE(at + 10) !== 0) throw new Error(`${name} in ${zipPath} is compressed`)
    if (zip.readUInt32LE(at + 24) !== size) {
      throw new Error(`${name} in ${zipPath} is uncompressed but states two sizes`)
    }
    const header = zip.readUInt32LE(at + 42)
    if (!holds(LOCAL_FILE_HEADER, header, 30)) {
      throw new Error(`${name} is in the directory of ${zipPath} but not in the zip`)
    }
    // Both records hold the same 26 bytes, from the version needed to the length of the extra
    // field, and the name. unzip tools compare them too.
    const start = header + 30 + nameBytes.length
    if (
      !zip.subarray(header + 4, header + 30).equals(zip.subarray(at + 6, at + 32)) ||
      !zip.subarray(header + 30, start).equals(nameBytes)
    ) {
      throw new Error(`${name} in ${zipPath} does not match its entry in the zip directory`)
    }
    const extra = zip.readUInt16LE(at + 30)
    const bytes = zip.subarray(start + extra, start + extra + size)
    if (crc32(bytes) !== zip.readUInt32LE(at + 16)) {
      throw new Error(`${name} in ${zipPath} does not match its checksum`)
    }
    const path = join(dir, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, bytes)
    at = nameEnd + extra + zip.readUInt16LE(at + 32)
  }
  if (at !== end) {
    throw new Error(`the zip directory of ${zipPath} holds more than the ${count} files it states`)
  }
}
