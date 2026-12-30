import { createHash } from 'crypto'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { signEntryHash } from '@main/services/signingKey'
import { canonicalStringify } from '@shared/verify'
import { packageHash } from '@shared/verify/packageHash'
import { EvidencePackageSchema } from '@shared/schemas'
import {
  PACKAGE_ROOT_FILES,
  TIMESTAMP_PACKAGE_DIRECTORY,
  capturePagePath
} from '../../src/packages/evidence-package-layout/index'

// Rewrites an unpacked Evidence Package into one whose Manifest Entries carry
// no signature, which needs no key, and makes the unsigned index agree, as
// whoever altered one would (#2604, #2614). verify.sh, the in-process package
// verifier and the built binary are each tested on these, so all three read
// packages made the same way.

export type Entry = Record<string, unknown>

const sha256 = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex')

export function readEntries(dir: string): Entry[] {
  return readFileSync(join(dir, PACKAGE_ROOT_FILES.manifest), 'utf-8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Entry)
}

/** The entries of `bodies` as chain lines, indexed, linked and hashed again. */
export function chainText(bodies: Entry[], signed: (body: Entry) => boolean = () => false): string {
  let prevHash = ''
  return bodies
    .map((body, index) => {
      const full: Entry = { ...body, index, prevHash }
      delete full.entryHash
      delete full.signature
      prevHash = sha256(canonicalStringify(full))
      const signature = signed(body) ? { signature: signEntryHash(prevHash) } : {}
      return `${JSON.stringify({ ...full, entryHash: prevHash, ...signature })}\n`
    })
    .join('')
}

/**
 * Writes `text` as the manifest and makes evidence.json agree with the package
 * as it now stands: the chain head, the captures still active, and each
 * artifact row's digest, with the rows of removed files dropped.
 */
export function writeManifest(dir: string, text: string, indexVersion?: number): void {
  writeFileSync(join(dir, PACKAGE_ROOT_FILES.manifest), text)
  const entries = readEntries(dir)
  const head = entries.at(-1)
  const deleted = entries.flatMap((e) => (e.type === 'deletion' ? [e.captureId] : []))
  const active = entries.flatMap((e) =>
    e.type === 'capture' && !deleted.includes(e.captureId) ? [e.captureId] : []
  )
  const path = join(dir, PACKAGE_ROOT_FILES.evidenceIndex)
  const evidence = JSON.parse(readFileSync(path, 'utf-8')) as {
    schemaVersion: number
    verificationMaterials: { manifestHeadIndex: unknown; manifestHeadHash: unknown }
    captures: Array<{ id: string }>
    exhibits?: Array<{ id: string; derivedFiles: unknown[] }>
    artifacts: Array<{ path: string; sha256: string; sizeBytes: number }>
  }
  if (indexVersion !== undefined) evidence.schemaVersion = indexVersion
  // The index owes the list from version 2, and whenever the chain holds an
  // exhibit or a derived file. A chain of captures alone anchors only its captures.
  if (!entries.some(({ type }) => type === 'exhibit' || type === 'derivation')) {
    if (evidence.schemaVersion < 2) delete evidence.exhibits
    evidence.exhibits = evidence.exhibits
      ?.filter(({ id }) => active.includes(id))
      .map((row) => ({ ...row, derivedFiles: [] }))
  }
  evidence.verificationMaterials.manifestHeadIndex = head?.index ?? null
  evidence.verificationMaterials.manifestHeadHash = head?.entryHash ?? null
  evidence.captures = evidence.captures.filter(({ id }) => active.includes(id))
  evidence.artifacts = evidence.artifacts
    .filter((artifact) => existsSync(join(dir, artifact.path)))
    .map((artifact) => {
      const bytes = readFileSync(join(dir, artifact.path))
      return { ...artifact, sha256: sha256(bytes), sizeBytes: bytes.length }
    })
  writeFileSync(path, JSON.stringify(evidence, null, 2))
}

/** Removes the export entry, which no package from before index version 2 has to hold. */
export function dropExportEntry(dir: string): void {
  rmSync(join(dir, PACKAGE_ROOT_FILES.exportEntry), { force: true })
}

/** Rewrites fields of the export entry and signs it again. */
export function resignExportEntry(dir: string, change: Entry): void {
  const path = join(dir, PACKAGE_ROOT_FILES.exportEntry)
  const body: Entry = { ...(JSON.parse(readFileSync(path, 'utf-8')) as Entry), ...change }
  delete body.entryHash
  delete body.signature
  const entryHash = sha256(canonicalStringify(body))
  writeFileSync(path, JSON.stringify({ ...body, entryHash, signature: signEntryHash(entryHash) }))
}

/** What Package Verification hashes of the index: the fields it reads of each row. */
export function hashOfIndex(dir: string): string {
  const index: unknown = JSON.parse(
    readFileSync(join(dir, PACKAGE_ROOT_FILES.evidenceIndex), 'utf-8')
  )
  return packageHash(EvidencePackageSchema.parse(index).artifacts)
}

/** Signs the export entry again over the files the index now lists. */
export function signFiles(dir: string): void {
  resignExportEntry(dir, { packageHash: hashOfIndex(dir) })
}

/** Links the export entry to the manifest head as it now stands, and signs it again. */
export function relinkExportEntry(dir: string): void {
  const head = readEntries(dir).at(-1)!
  resignExportEntry(dir, {
    index: (head.index as number) + 1,
    prevHash: head.entryHash,
    packageHash: hashOfIndex(dir)
  })
}

export function dropTimestamps(dir: string): void {
  rmSync(join(dir, TIMESTAMP_PACKAGE_DIRECTORY), { recursive: true, force: true })
}

// The fields a capture entry had before entries were signed.
const FIRST_CAPTURE_FIELDS = [
  'type',
  'captureId',
  'caseId',
  'url',
  'timestamp',
  'contentHash',
  'screenshotHash',
  'sizeBytes',
  'operatorId',
  'operatorName',
  'toolVersion'
]

/** The package's capture entry in the unsigned form of schemaVersion 1. */
export function firstFormCapture(dir: string): Entry {
  const capture = readEntries(dir).find((entry) => entry.type === 'capture')!
  return {
    ...Object.fromEntries(FIRST_CAPTURE_FIELDS.map((field) => [field, capture[field]])),
    schemaVersion: 1
  }
}

/** #2614's first forged package: the capture alone, with its page, URL and time replaced. */
export function forgeUnsignedCapture(dir: string): void {
  const page = Buffer.from('<html><body>a page Birdbrain never captured</body></html>')
  const capture = firstFormCapture(dir)
  writeFileSync(join(dir, capturePagePath(capture.captureId as string)), page)
  dropExportEntry(dir)
  dropTimestamps(dir)
  const forged = {
    ...capture,
    url: 'https://forged.example/page',
    timestamp: '2020-01-01T00:00:00.000Z',
    contentHash: sha256(page),
    sizeBytes: page.length
  }
  writeManifest(dir, chainText([forged]), 1)
}

/** What Birdbrain wrote before it signed entries: captures and a deletion, all at version 1. */
export function makePreSigningPackage(dir: string): void {
  const capture = firstFormCapture(dir)
  const { caseId, operatorId, operatorName, toolVersion } = capture
  const captureId = '0196f7a2-aaaa-bbbb-cccc-000000002614'
  const contentHash = sha256('a page deleted before the export')
  const removed: Entry = { ...capture, captureId, contentHash }
  delete removed.screenshotHash
  const deletion: Entry = {
    type: 'deletion',
    captureId,
    caseId,
    contentHash,
    timestamp: '2026-04-05T13:00:00.000Z',
    operatorId,
    operatorName,
    toolVersion,
    schemaVersion: 1
  }
  dropExportEntry(dir)
  dropTimestamps(dir)
  writeManifest(dir, chainText([removed, capture, deletion]), 1)
}
