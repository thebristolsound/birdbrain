import { createHash, createSign, generateKeyPairSync } from 'crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { tmpdir } from 'os'
import { Readable } from 'stream'
import sharp from 'sharp'
import type { AnnotationShape, Exhibit, ExportOptions } from '@shared/types'
import { closeDatabase, getDb, initDatabase } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { upsertCaseMember } from '@main/services/db/caseMemberRepo'
import { readRow } from '@main/services/db/workingRowRepo'
import { ensureCaseDir, getStorageRoot, initStorage } from '@main/services/storage'
import { initManifest } from '@main/services/manifest'
import { commitStagedFiles, uploadToStaging } from '@main/services/staging'
import { getExhibit } from '@main/services/db/exhibitRepo'
import { createCaptureLifecycle, ingestMhtmlCapture } from '@main/services/captureLifecycle'
import { createSelectorLifecycle } from '@main/services/selectorLifecycle'
import { saveAnnotations, upsertPin } from '@main/services/annotations'
import { generateReport } from '@main/services/export'
import { exportCaseArchive, importCaseArchive } from '@main/services/caseArchive'
import { runExhibitBackfill } from '@main/services/exhibitBackfill'
import { initSettings, updateSettings } from '@main/services/settings'
import {
  getInstallationId,
  initInstallationId,
  resetInstallationId
} from '@main/services/installationId'
import { getPublicKeyPem, initSigningKey, resetSigningKey } from '@main/services/signingKey'
import { rowDigest } from '@main/services/sharing/workingRows'
import { readStoredZip } from '@main/services/zipRead'
import { verifyEvidencePackage } from '@shared/verify/evidencePackage'

// A Case with signed Captures, each with a white screenshot, that this installation ("Test
// Operator") and any number of members annotate, exported through generateReport and read back.

export const SIZE = 100
export const WHITE = [255, 255, 255]
export const BLACK = [0, 0, 0]

type KeyPair = { publicKey: string; privateKey: string }
type Pixel = (x: number, y: number) => number[]

const newPair = (): KeyPair =>
  generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  })

/** The colors of a PNG, by pixel. */
export async function pixelsOf(png: Buffer): Promise<Pixel> {
  const { data, info } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true })
  return (x, y) => {
    const at = (y * info.width + x) * info.channels
    return [...data.subarray(at, at + 3)]
  }
}

export async function annotatedCase() {
  const tempDir = mkdtempSync(join(tmpdir(), 'bb-annotated-case-'))
  initStorage(join(tempDir, 'captures'))
  await initDatabase(':memory:')
  resetInstallationId()
  initInstallationId(tempDir)
  await initSigningKey(tempDir, { confirmUnprotectedKey: () => true })
  initSettings(tempDir)
  updateSettings({ operatorName: 'Test Operator', operatorRole: '', operatorOrganization: '' })
  let caseId = createCase({ name: 'Annotated' }).id
  ensureCaseDir(caseId)
  initManifest(join(getStorageRoot(), caseId))
  const screenshot = await sharp({
    create: { width: SIZE, height: SIZE, channels: 3, background: '#ffffff' }
  })
    .png()
    .toBuffer()
  const lifecycle = createCaptureLifecycle({
    selectorLifecycle: createSelectorLifecycle({ emitRematched: () => {} })
  })
  const keys = new Map<string, KeyPair>()
  let exported = 0

  async function addCapture(title: string): Promise<string> {
    const { capture } = await ingestMhtmlCapture({
      caseId,
      url: `https://example.com/${title.toLowerCase().replaceAll(' ', '-')}`,
      title,
      timestamp: '2026-12-18T09:00:00.000Z',
      stream: Readable.from([
        Buffer.from(`<html><body>${title}</body></html>`)
      ]) as unknown as ReadableStream<Uint8Array>,
      textContent: title,
      headers: {},
      browserVersion: '',
      userAgent: '',
      httpStatus: 200,
      extensionVersion: '',
      operatorId: getInstallationId(),
      operatorName: 'Test Operator',
      toolVersion: '0.1.0',
      screenshot
    })
    return capture.id
  }

  /** Uploads an image and commits it as an Exhibit, as the Data screen does. */
  async function addImage(name: string, bytes: Buffer): Promise<Exhibit> {
    const dir = mkdtempSync(join(tempDir, 'upload-'))
    writeFileSync(join(dir, name), bytes)
    const [row] = await uploadToStaging(caseId, [join(dir, name)])
    const [outcome] = (await commitStagedFiles(caseId, [row.id])).outcomes
    if (outcome.status !== 'committed') throw new Error(`not committed: ${outcome.status}`)
    const exhibit = getExhibit(outcome.exhibitId)!
    if (exhibit.kind !== 'image') throw new Error(`${name} was committed as ${exhibit.kind}`)
    return exhibit
  }

  /**
   * A layer on an image as sync or an archive leaves it: a member's, signed by them, or, for a null
   * `author`, one with none.
   */
  function receiveOnImage(
    exhibitId: string,
    author: string | null,
    shapes: readonly unknown[] | string,
    drawnOn: { width: number; height: number } = { width: SIZE, height: SIZE }
  ): void {
    getDb()
      .prepare(
        `INSERT INTO exhibit_annotations (exhibit_id, schema_version, shapes_json, image_width,
           image_height, updated_at, updated_by, author_installation_id)
         VALUES (?, 1, ?, ?, ?, '2026-12-17T10:00:00.000Z', NULL, ?)`
      )
      .run(
        exhibitId,
        typeof shapes === 'string' ? shapes : JSON.stringify(shapes),
        drawnOn.width,
        drawnOn.height,
        author
      )
    if (author !== null) signAs('exhibit_annotations', { exhibit_id: exhibitId }, author, 10)
  }

  /** Puts these people on the Case roster: the first is the Owner, who added the rest in order. */
  function roster(all: ReadonlyArray<{ id: string; name: string }>): void {
    for (const [index, { id, name }] of all.entries()) {
      const pair = newPair()
      keys.set(id, pair)
      upsertCaseMember({
        caseId,
        installationId: id,
        publicKeyPem: id === getInstallationId() ? getPublicKeyPem() : pair.publicKey,
        memberCode: `M${index}`,
        operatorName: name,
        nodeId: `node-${index}`,
        role: index === 0 ? 'owner' : 'member',
        addedAtIndex: index,
        revokedAtIndex: null
      })
    }
  }

  /** Puts this installation, as the Owner, and the members named on the Case roster. */
  function share(...members: Array<{ id: string; name: string }>): void {
    roster([{ id: getInstallationId(), name: 'Test Operator' }, ...members])
  }

  // Signs a row as `author` signs it on its own copy.
  function signAs(
    table: 'annotations' | 'annotation_pins' | 'exhibit_annotations' | 'notes',
    key: Record<string, string>,
    author: string,
    version: number
  ): void {
    const row = readRow(table, key, author)
    if (!row) throw new Error(`no ${table} row of ${author}`)
    const digest = rowDigest({
      table,
      author,
      version,
      caseId,
      deletedAt: row.deletedAt,
      fields: row.fields
    })
    const signature = createSign('sha256')
      .update(digest)
      .sign((keys.get(author) ?? newPair()).privateKey, 'base64')
    const [column] = Object.keys(key)
    const where = `${column} = @${column}`
    getDb()
      .prepare(
        `UPDATE ${table} SET version = @version, row_signature = @signature
          WHERE ${where} AND author_installation_id = @author`
      )
      .run({ ...key, version, signature, author })
  }

  /** A member's layer and pins as sync applies them. `pins` are the notes, by pin number. */
  function receive(
    captureId: string,
    author: string,
    shapes: readonly unknown[] | string,
    pins: Record<number, string> = {}
  ): void {
    getDb()
      .prepare(
        `INSERT INTO annotations (capture_id, schema_version, shapes_json, image_width,
           image_height, updated_at, updated_by, author_installation_id)
         VALUES (?, 1, ?, ?, ?, '2026-12-17T10:00:00.000Z', NULL, ?)`
      )
      .run(
        captureId,
        typeof shapes === 'string' ? shapes : JSON.stringify(shapes),
        SIZE,
        SIZE,
        author
      )
    signAs('annotations', { capture_id: captureId }, author, 10)
    for (const [number, body] of Object.entries(pins)) {
      const id = pinIdOf(captureId, author, Number(number))
      getDb()
        .prepare(
          `INSERT INTO annotation_pins (id, capture_id, number, body, created_at, updated_at,
             author_installation_id)
           VALUES (?, ?, ?, ?, '2026-12-17T10:00:00.000Z', '2026-12-17T10:00:00.000Z', ?)`
        )
        .run(id, captureId, Number(number), body, author)
      signAs('annotation_pins', { id }, author, 10 + Number(number))
    }
  }

  /** The Note of a member's pin as sync applies it (#2540), live or deleted. */
  function receiveNote(
    captureId: string,
    author: string,
    number: number,
    body: string,
    deletedAt: string | null = null
  ): void {
    const id = pinIdOf(captureId, author, number)
    getDb()
      .prepare(
        `INSERT INTO notes (id, case_id, capture_id, title, body, created_at, updated_at,
           author_installation_id, deleted_at)
         VALUES (?, ?, ?, '', ?, '2026-12-17T10:00:00.000Z', '2026-12-17T10:00:00.000Z', ?, ?)`
      )
      .run(id, caseId, captureId, body, author, deletedAt)
    signAs('notes', { id }, author, 30 + number)
  }

  /** A member's deletion of a pin as sync applies it. */
  function deletePin(captureId: string, author: string, number: number): void {
    getDb()
      .prepare("UPDATE annotation_pins SET deleted_at = '2026-12-17T11:00:00.000Z' WHERE id = ?")
      .run(pinIdOf(captureId, author, number))
    signAs('annotation_pins', { id: pinIdOf(captureId, author, number) }, author, 20)
  }

  /** Makes a member's stored layer one this version cannot read. */
  function corrupt(captureId: string, author: string): void {
    getDb()
      .prepare(
        "UPDATE annotations SET shapes_json = '{}' WHERE capture_id = ? AND author_installation_id = ?"
      )
      .run(captureId, author)
  }

  /** Replaces the shapes of an author's stored layer, as they were before it arrived here. */
  function setShapes(captureId: string, author: string, shapes: readonly unknown[]): void {
    const { changes } = getDb()
      .prepare(
        'UPDATE annotations SET shapes_json = ? WHERE capture_id = ? AND author_installation_id = ?'
      )
      .run(JSON.stringify(shapes), captureId, author)
    if (changes !== 1) throw new Error(`no layer of ${author}`)
  }

  /** Makes this installation's layer name its pins by ids that no record has. */
  function renameDrawnPins(captureId: string): void {
    const row = getDb()
      .prepare(
        'SELECT shapes_json FROM annotations WHERE capture_id = ? AND author_installation_id IS NULL'
      )
      .pluck()
      .get(captureId) as string
    const shapes = (JSON.parse(row) as AnnotationShape[]).map((shape) =>
      shape.kind === 'pin' ? { ...shape, pinId: `before-${shape.pinId}` } : shape
    )
    getDb()
      .prepare(
        'UPDATE annotations SET shapes_json = ? WHERE capture_id = ? AND author_installation_id IS NULL'
      )
      .run(JSON.stringify(shapes), captureId)
  }

  const pinIdOf = (captureId: string, author: string, number: number): string =>
    `${author}-${captureId}-${number}`

  /** A member's pin as their layer draws it. */
  const memberPin = (
    captureId: string,
    author: string,
    number: number,
    x: number,
    y: number
  ): AnnotationShape => ({
    kind: 'pin',
    id: `s-${author}-${number}`,
    pinId: pinIdOf(captureId, author, number),
    number,
    x,
    y
  })

  /** Drops a pin of this installation's, and returns it as the layer draws it. */
  function ownPin(captureId: string, body: string, x: number, y: number): AnnotationShape {
    const pin = upsertPin({ captureId, body })
    return { kind: 'pin', id: `s-${pin.id}`, pinId: pin.id, number: pin.number, x, y }
  }

  const save = (captureId: string, shapes: AnnotationShape[]): void => {
    saveAnnotations({ captureId, shapes, imageWidth: SIZE, imageHeight: SIZE })
  }

  async function exportAs(options: Partial<ExportOptions> = {}): Promise<string> {
    const outputPath = join(tempDir, `export-${++exported}.zip`)
    await generateReport(
      caseId,
      {
        format: 'zip',
        exportClass: 'evidence',
        include: {
          captures: true,
          screenshots: true,
          auditTrail: true,
          notes: false,
          annotations: 'burned'
        },
        outputPath,
        ...options
      },
      lifecycle
    )
    return outputPath
  }

  /** Exports a zip, unpacks it, and has Package Verification read it. */
  async function exportZip(options: Partial<ExportOptions> = {}) {
    const outputPath = await exportAs(options)
    const zip = readStoredZip(readFileSync(outputPath))
    const dir = `${outputPath}-unpacked`
    for (const [name, bytes] of zip) {
      mkdirSync(dirname(join(dir, name)), { recursive: true })
      writeFileSync(join(dir, name), bytes)
    }
    return { zip, verified: verifyEvidencePackage(dir) }
  }

  /**
   * Exports the Case as a Case Archive and imports it, here or on another installation. The imported
   * Case is the one exported from then on. `as` is the id of the other installation, for one that is
   * a member already. It arrives beside the original, whose ids the import then replaces, or, when
   * `alone`, where nothing holds them, as on another machine: the Captures and pins keep their ids.
   */
  async function arrive({
    elsewhere,
    as,
    alone = false
  }: {
    elsewhere: boolean
    as?: string
    alone?: boolean
  }): Promise<string> {
    const archive = join(tempDir, `case-${++exported}.birdbrain`)
    await exportCaseArchive(caseId, archive)
    if (elsewhere) {
      const other = mkdtempSync(join(tempDir, 'other-'))
      resetInstallationId()
      resetSigningKey()
      if (as) writeFileSync(join(other, 'installation-id'), as)
      initInstallationId(other)
      await initSigningKey(other, { confirmUnprotectedKey: () => true })
    }
    if (alone) {
      closeDatabase()
      initStorage(mkdtempSync(join(tempDir, 'captures-')))
      await initDatabase(':memory:')
    }
    caseId = (await importCaseArchive(archive)).newCaseId
    return caseId
  }

  function close(): void {
    closeDatabase()
    resetInstallationId()
    rmSync(tempDir, { recursive: true, force: true })
  }

  return {
    tempDir,
    get caseId() {
      return caseId
    },
    screenshot,
    screenshotHash: createHash('sha256').update(screenshot).digest('hex'),
    addCapture,
    addImage,
    receiveOnImage,
    deleteCapture: (captureId: string) => lifecycle.delete(captureId),
    share,
    roster,
    receive,
    receiveNote,
    deletePin,
    corrupt,
    setShapes,
    renameDrawnPins,
    memberPin,
    ownPin,
    save,
    exportAs,
    exportHtml: async (options: Partial<ExportOptions> = {}) =>
      readStoredZip(readFileSync(await exportAs(options)))
        .get('report.html')!
        .toString('utf-8'),
    exportZip,
    arrive,
    // Adds each Capture's anchored thumbnail, as the app does when it starts.
    addThumbnails: () => runExhibitBackfill({ toolVersion: '0.1.0' }),
    close
  }
}

export type AnnotatedCase = Awaited<ReturnType<typeof annotatedCase>>

/** The exhibit images a report reproduces, in its order. */
export function reportImages(html: string): Buffer[] {
  return [...html.matchAll(/data:image\/png;base64,([A-Za-z0-9+/=]+)" alt="Exhibit/g)].map(
    ([, base64]) => Buffer.from(base64, 'base64')
  )
}

/** The rows of each legend in a report, as [number, marker color, author, note]. */
export function legendRows(html: string): string[][] {
  return [...html.matchAll(/<table class="pins">.*?<\/table>/gs)]
    .flatMap(([table]) => [
      ...table.matchAll(/<tr><td>(.*?)<\/td><td>(.*?)<\/td><td>(.*?)<\/td><\/tr>/gs)
    ])
    .map(([, marker, author, note]) => [
      marker.match(/<text[^>]*>([^<]*)</)![1],
      marker.match(/<path[^>]*fill="([^"]*)"/)![1],
      textOf(author).trim(),
      note
    ])
}

/** The words a reader sees. */
export const textOf = (html: string): string =>
  html
    .replace(/<style>[\s\S]*?<\/style>/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
