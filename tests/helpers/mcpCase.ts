import { createHash } from 'crypto'
import { mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { Readable } from 'stream'
import { ingestMhtmlCapture } from '@main/services/captureLifecycle'
import { insertCapture } from '@main/services/db/captureRepo'
import { createCase } from '@main/services/db/caseRepo'
import { insertWithheldFlag, type WithheldFlag } from '@main/services/db/exhibitMarkRepo'
import { listExhibits } from '@main/services/db/exhibitRepo'
import { addTagToCapture, createTag } from '@main/services/db/tagRepo'
import { createSelector, matchSelectorsForCapture } from '@main/services/db/selectorRepo'
import { createNote } from '@main/services/db/noteRepo'
import { insertExtractedData } from '@main/services/db/extractedDataRepo'
import { createWaybackRef } from '@main/services/db/waybackRefRepo'
import { saveAnnotations, upsertPin } from '@main/services/annotations'
import { closeDatabase, initDatabase } from '@main/services/db/core'
import { ensureCaseDir, initStorage } from '@main/services/storage'
import { appendManifestEntry, initManifest } from '@main/services/manifest'
import { initSettings, updateSettings } from '@main/services/settings'
import { initInstallationId, resetInstallationId } from '@main/services/installationId'
import { initSigningKey, resetSigningKey } from '@main/services/signingKey'
import { commitStagedFiles, uploadToStaging } from '@main/services/staging'
import { seedMixedKindCase, type MixedKindCase } from './mixedKindCase'

// A Case with one of everything an investigator sees in the app, for the MCP
// server tests (ADR-0038). Built on the mixed-kind fixture, so its Capture,
// uploaded files and manifest are the ones the export tests verify, plus the
// analysis layer: a Tag, a matching selector, a Note that mentions the
// Capture and the document, an extracted email, a pinned Wayback snapshot, an
// annotation and a text file, and a second Capture whose body is real MHTML
// (the mixed-kind Capture's body is bare HTML, which the MHTML decoder rightly
// reads as empty).
// The caller owns the harness, as seedMixedKindCase documents.

export const MCP_PAGE_TEXT = 'extracted text'
export const MCP_TEXT_FILE = 'Witness statement, taken 2026-04-05.\n'
export const MCP_MHTML_BODY = '<html><body><p>The quoted claim</p></body></html>'

const mhtml = (url: string, html: string): string =>
  [
    'From: <Saved by Chrome>',
    'MIME-Version: 1.0',
    'Content-Type: multipart/related; boundary="BOUNDARY"; type="text/html"',
    '',
    '--BOUNDARY',
    'Content-Type: text/html; charset=utf-8',
    `Content-Location: ${url}`,
    '',
    html,
    '--BOUNDARY--',
    ''
  ].join('\r\n')

const ingestPage = (page: {
  caseId: string
  url: string
  title: string
  timestamp: string
  html: string
  textContent: string
}) => {
  const { html, ...rest } = page
  return ingestMhtmlCapture({
    ...rest,
    stream: Readable.from([
      Buffer.from(mhtml(page.url, html))
    ]) as unknown as ReadableStream<Uint8Array>,
    headers: {},
    browserVersion: '',
    userAgent: '',
    httpStatus: 200,
    extensionVersion: '',
    operatorId: 'op',
    operatorName: 'Test Operator',
    toolVersion: '0.1.0'
  })
}

export interface McpCase extends MixedKindCase {
  tagId: string
  selectorId: string
  noteId: string
  textFileId: string
  mhtmlCaptureId: string
}

export async function seedMcpCase(tempDir: string): Promise<McpCase> {
  const mixed = await seedMixedKindCase({ tempDir, name: 'MCP Case' })
  const { caseId, captureId } = mixed

  const uploads = join(tempDir, 'uploads-text')
  mkdirSync(uploads, { recursive: true })
  const textPath = join(uploads, 'statement.txt')
  writeFileSync(textPath, MCP_TEXT_FILE)
  const staged = await uploadToStaging(caseId, [textPath])
  await commitStagedFiles(
    caseId,
    staged.map((row) => row.id)
  )
  const textFileId = listExhibits(caseId).find((e) => e.name === 'statement.txt')!.id

  const tag = createTag({ name: 'Lead' })
  addTagToCapture({ captureId, tagId: tag.id })

  const selector = createSelector({ caseId, pattern: 'extracted', label: 'Keyword' })
  matchSelectorsForCapture(captureId, caseId, MCP_PAGE_TEXT)

  const note = createNote({
    caseId,
    captureId,
    title: 'First lead',
    bodyDoc: JSON.stringify({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Seen on ' },
            {
              type: 'mention',
              attrs: { targetType: 'capture', targetId: captureId, label: 'Page' }
            },
            { type: 'text', text: ' and in ' },
            {
              type: 'mention',
              attrs: { targetType: 'exhibit', targetId: mixed.document.id, label: 'old.pdf' }
            }
          ]
        }
      ]
    })
  })

  insertExtractedData(captureId, caseId, 'https://example.com/page', [
    { category: 'email', subcategory: 'address', value: 'lead@example.com' }
  ])

  createWaybackRef({
    captureId,
    snapshot: {
      timestamp: '2024-01-01T00:00:00.000Z',
      snapshotUrl: 'https://web.archive.org/web/20240101000000/https://example.com/page',
      originalUrl: 'https://example.com/page',
      statusCode: 200
    },
    checkedAt: '2026-04-05T12:10:00.000Z'
  })

  saveAnnotations({ captureId, shapes: [], imageWidth: 24, imageHeight: 24 })

  const { capture: mhtmlCapture } = await ingestPage({
    caseId,
    url: 'https://forum.example.com/post',
    title: 'Forum post',
    timestamp: '2026-04-05T12:20:00.000Z',
    html: MCP_MHTML_BODY,
    textContent: 'The quoted claim'
  })

  return {
    ...mixed,
    tagId: tag.id,
    selectorId: selector.id,
    noteId: note.id,
    textFileId,
    mhtmlCaptureId: mhtmlCapture.id
  }
}

// A whole Birdbrain data folder at `tempDir`, laid out as the app leaves it:
// `birdbrain.db` (closed), `captures/`, `settings.json` and the signing key
// files. The signing key is left unloaded, so the caller chooses how the
// server process loads it.
export async function seedMcpUserData(tempDir: string): Promise<McpCase> {
  initStorage(join(tempDir, 'captures'))
  await initDatabase(join(tempDir, 'birdbrain.db'))
  resetInstallationId()
  initInstallationId(tempDir)
  initSettings(tempDir)
  updateSettings({ operatorName: 'Test Operator' })
  resetSigningKey()
  await initSigningKey(tempDir, { confirmUnprotectedKey: () => true })
  const fixture = await seedMcpCase(tempDir)
  closeDatabase()
  resetSigningKey()
  return fixture
}

// A second Case in a data folder `seedMcpUserData` laid out, holding one Capture as a build
// before X46 left it: its `capture` entry carries no Exhibit Number and the Case has no
// `renumber` entry, so the inventory marks it unnumbered while no operator name is saved
// (X47). The folder is reopened for the write and closed again.
export async function seedCaseAwaitingRenumber(
  tempDir: string
): Promise<{ caseId: string; captureId: string }> {
  await initDatabase(join(tempDir, 'birdbrain.db'))
  await initSigningKey(tempDir, { confirmUnprotectedKey: () => true })
  const { id: caseId } = createCase({ name: 'Awaiting renumber' })
  const caseDir = ensureCaseDir(caseId)
  initManifest(caseDir)
  const captureId = 'pre-x46-capture'
  const url = 'https://example.com/pre-x46'
  const timestamp = '2026-04-05T12:30:00.000Z'
  const hash = createHash('sha256').update(captureId).digest('hex')
  const { index } = appendManifestEntry(caseDir, {
    type: 'capture',
    captureId,
    caseId,
    url,
    timestamp,
    contentHash: hash,
    sizeBytes: 1,
    operatorId: 'op',
    operatorName: 'Test Operator',
    toolVersion: '0.1.0'
  })
  insertCapture({
    id: captureId,
    caseId,
    url,
    title: 'Pre-X46',
    hash,
    timestamp,
    manifestIndex: index
  })
  closeDatabase()
  resetSigningKey()
  return { caseId, captureId }
}

// Opens the closed database in `tempDir` for writing, as the app does beside the server, and
// closes it again. The server holds no connection between calls, so a test can write between two.
export async function writeUserData<T>(tempDir: string, write: () => T | Promise<T>): Promise<T> {
  await initDatabase(join(tempDir, 'birdbrain.db'))
  try {
    return await write()
  } finally {
    closeDatabase()
  }
}

const MARK = {
  actedAt: '2026-04-05T13:00:00.000Z',
  operatorId: 'op',
  operatorName: 'Test Operator'
}

export function withhold(
  caseId: string,
  exhibitId: string,
  fields: Partial<Pick<WithheldFlag, 'holderInstallationId' | 'authorInstallationId'>> = {}
): WithheldFlag {
  return insertWithheldFlag({ ...MARK, caseId, exhibitId, action: 'set', ...fields })
}

export function clearWithheld({ caseId, exhibitId, id }: WithheldFlag): WithheldFlag {
  return insertWithheldFlag({ ...MARK, caseId, exhibitId, action: 'clear', replaces: [id] })
}

// One invented word for each piece of content an Exhibit withheld from analysis must not give.
export const MARKERS = {
  title: 'zqtitle',
  text: 'zqtext',
  html: 'zqhtml',
  file: 'zqfile',
  value: 'zqvalue',
  quote: 'zqquote',
  prefix: 'zqprefix',
  suffix: 'zqsuffix'
}

export interface MarkedExhibits {
  captureId: string
  fileId: string
  // The notes on the Capture: a text anchor, a finding anchor of each kind, one Birdbrain titled
  // from the page, one the extension's Quote action titled, and the Note of the Capture's pin.
  quoted: string
  extracted: string
  matched: string
  titled: string
  quoteTitled: string
  pin: string
  // A pin on the fixture's own Capture and a Note linked to no Capture, which both mention the
  // marked one, its pin, its titled Note, and a Note and a pin's Note since deleted.
  mentioningPin: string
  mentioning: string
}

export const paragraph = (...content: object[]): string =>
  JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content }] })
export const mention = (targetType: string, targetId: string, label: string) => ({
  type: 'mention',
  attrs: { targetType, targetId, label }
})

// A Capture and an uploaded text file whose content holds the markers, with the Notes, pins and
// Mentions the app and the extension write about such a Capture, as they write them.
export async function seedMarkedExhibits(
  tempDir: string,
  { caseId, captureId: otherId }: McpCase
): Promise<MarkedExhibits> {
  await initDatabase(join(tempDir, 'birdbrain.db'))
  await initSigningKey(tempDir, { confirmUnprotectedKey: () => true })
  const title = `The ${MARKERS.title} page`
  const url = 'https://marked.example.com/a'
  const { capture } = await ingestPage({
    caseId,
    url,
    title,
    timestamp: '2026-04-05T12:50:00.000Z',
    html: `<html><body><p>${MARKERS.html}</p></body></html>`,
    textContent: `${MARKERS.prefix} ${MARKERS.quote} ${MARKERS.suffix} ${MARKERS.text}`
  })
  const captureId = capture.id
  const filePath = join(tempDir, 'marked.txt')
  writeFileSync(filePath, MARKERS.file)
  const staged = await uploadToStaging(caseId, [filePath])
  await commitStagedFiles(
    caseId,
    staged.map((row) => row.id)
  )
  const fileId = listExhibits(caseId).find((e) => e.name === 'marked.txt')!.id

  const datum = { category: 'handle', subcategory: 'forum', value: MARKERS.value }
  insertExtractedData(captureId, caseId, url, [datum])
  const selector = createSelector({ caseId, pattern: 'suffix', label: 'Suffix' })
  matchSelectorsForCapture(captureId, caseId, MARKERS.suffix)

  const noteOn = (noteTitle: string, anchor?: object): string =>
    createNote({
      caseId,
      captureId,
      title: noteTitle,
      body: 'My reading',
      sourceUrl: url,
      ...(anchor ? { anchor: JSON.stringify({ captureId, ...anchor }) } : {})
    }).id
  const { quote, prefix, suffix } = MARKERS
  const quoted = noteOn('Quoted', { kind: 'text', quote, prefix, suffix, textOffset: 9 })
  const extracted = noteOn('Extracted', { kind: 'finding', finding: 'extractedData', ...datum })
  const matched = noteOn('Matched', {
    kind: 'finding',
    finding: 'selectorMatch',
    selectorId: selector.id
  })
  const titled = noteOn(title)
  const quoteTitled = noteOn(`Quote - ${title}`)
  const pin = upsertPin({ captureId, body: 'Look here' }).id

  const mentions = paragraph(
    { type: 'text', text: 'Compare ' },
    mention('capture', captureId, title),
    { type: 'text', text: ', ' },
    mention('note', pin, `Pin 1 \u00b7 ${title}`),
    { type: 'text', text: ' and ' },
    mention('note', titled, title),
    { type: 'text', text: '; once ' },
    mention('note', 'a-deleted-note', `Quote - ${title}`),
    { type: 'text', text: ' and ' },
    mention('note', 'a-deleted-pin', `Pin 3 \u00b7 ${title}`)
  )
  const mentioningPin = upsertPin({
    captureId: otherId,
    body: '',
    bodyDoc: mentions
  }).id
  const mentioning = createNote({ caseId, title: 'Comparison', bodyDoc: mentions }).id
  closeDatabase()
  resetSigningKey()
  return {
    captureId,
    fileId,
    quoted,
    extracted,
    matched,
    titled,
    quoteTitled,
    pin,
    mentioningPin,
    mentioning
  }
}
