import { spawnSync } from 'child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { ensureCaseDir, initStorage } from '@main/services/storage'
import { closeDatabase, getDb, initDatabase } from '@main/services/db/core'
import { createCase, deleteCase } from '@main/services/db/caseRepo'
import { exportCaseArchive, importCaseArchive } from '@main/services/caseArchive'
import { listDerivedFilesForCase } from '@main/services/db/derivedFileRepo'
import { getExhibit, listExhibits } from '@main/services/db/exhibitRepo'
import { createCaptureLifecycle } from '@main/services/captureLifecycle'
import { createSelectorLifecycle } from '@main/services/selectorLifecycle'
import { commitStagedFiles, uploadToStaging } from '@main/services/staging'
import { generateReport } from '@main/services/export'
import { initManifest, readManifestSnapshot, verifyManifestChain } from '@main/services/manifest'
import {
  getInstallationId,
  initInstallationId,
  resetInstallationId
} from '@main/services/installationId'
import { logger } from '@main/services/logger'
import { initSettings, updateSettings } from '@main/services/settings'
import { resolveToolVersion } from '@main/services/toolVersion'
import { createPdfReader, type PdfReader } from '@main/services/pdfReader/processClient'
import { recordPdfDerivations } from '@main/services/pdfReader/derivations'
import { readStoredZip } from '@main/services/zipRead'
import { MANIFEST_SCHEMA_VERSION } from '@shared/constants'
import type { DerivationOutcome, StagingCommitOutcome } from '@shared/types'
import { verifyEvidencePackage } from '@shared/verify/evidencePackage'
import type { PdfReading } from '../../../../src/packages/pdf-document/types'
import { fakePdfFork } from '../../../helpers/inProcessPdfReader'
import { HAS_JQ } from '../../../helpers/jq'
import { flate, makePdf, sha256, textPage } from '../../../helpers/makePdf'
import { HAS_OPENSSL } from '../../../helpers/openssl'
import { HAS_VERIFIER_BINARY, VERIFIER_BINARY_PATH } from '../../../helpers/verifierBinary'
import { runVerifyScript } from '../../../helpers/verifyScript'

vi.setConfig({ testTimeout: 60_000 })

const PDF = makePdf({
  pages: [textPage('First', 'line two'), textPage(), textPage('Caf\\351')],
  info: "/Title (Ledger) /CreationDate (D:20260102030405+01'00') /CaseRef (X-1)",
  catalog: '/Lang (en-GB)'
})

// The known answers (ADR-0004): the exact bytes of both files, written out by hand, and their
// SHA-256.
const TEXT = 'First\nline two\f\fCaf\u00e9'
const TEXT_SHA256 = 'c34470adb81cdc8f99fac2bef411c91991be2e25efb206cc54f91893e28a3bfd'
const METADATA = `{
  "format": "birdbrain-pdf-metadata",
  "formatVersion": 1,
  "info": [
    {
      "name": "Title",
      "value": "Ledger",
      "custom": false
    },
    {
      "name": "CreationDate",
      "value": "D:20260102030405+01'00'",
      "custom": false
    },
    {
      "name": "CaseRef",
      "value": "X-1",
      "custom": true
    }
  ],
  "language": "en-GB",
  "repairedXmp": null
}
`
const METADATA_SHA256 = '969d56937b633ba34019ee59fa1f2974ba0c3ab1884c518394854a410eff3cc3'

const METADATA_READ = {
  info: [],
  fieldsLeftOut: false,
  language: null,
  xmp: null,
  cut: false,
  damaged: false
}

const RECORDED: DerivationOutcome[] = [
  { derivation: 'text', status: 'recorded' },
  { derivation: 'pdf-metadata', status: 'recorded' }
]

const refused = (
  reason: Extract<DerivationOutcome, { status: 'not-recorded' }>['reason'],
  derivations = ['text', 'pdf-metadata']
): DerivationOutcome[] =>
  derivations.map((derivation) => ({ derivation, status: 'not-recorded', reason }))

describe('recordPdfDerivations (#1190)', () => {
  let tempDir: string
  let storageRoot: string
  let caseId: string
  let reader: PdfReader

  async function commit(bytes: Buffer = PDF, name = 'a.pdf'): Promise<StagingCommitOutcome[]> {
    const source = join(tempDir, name)
    writeFileSync(source, bytes)
    const pooled = await uploadToStaging(caseId, [source])
    const { outcomes } = await commitStagedFiles(
      caseId,
      pooled.map(({ id }) => id)
    )
    return outcomes
  }

  const idOf = ([outcome]: StagingCommitOutcome[]): string => {
    if (outcome.status !== 'committed') throw new Error(`not committed: ${outcome.status}`)
    return outcome.exhibitId
  }

  const derivationsOf = async (
    outcomes: StagingCommitOutcome[],
    by: PdfReader | undefined = reader
  ): Promise<DerivationOutcome[] | undefined> => {
    const [outcome] = await recordPdfDerivations(caseId, outcomes, by)
    return outcome.status === 'committed' ? outcome.derivations : undefined
  }

  const caseDir = (): string => join(storageRoot, caseId)
  const entries = (type?: string): Record<string, unknown>[] =>
    readManifestSnapshot(caseDir()).entries.filter((entry) => !type || entry.type === type)
  const stored = (path: string): string => join(storageRoot, path)
  const files = (dir = caseDir()): string[] =>
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .sort()

  // The PDF stays committed: its row, file and entry are there, and nothing else is.
  function expectOnlyThePdf(id: string): void {
    expect(entries().map(({ type }) => type)).toEqual(['exhibit'])
    expect(verifyManifestChain(caseDir()).valid).toBe(true)
    expect(listDerivedFilesForCase(caseId)).toEqual([])
    expect(getExhibit(id)).toBeDefined()
    expect(files()).toEqual([`${id}.pdf`, 'manifest.jsonl'])
  }

  // A reader that answers with this reading, or with the usual one changed.
  const answering = (change: Partial<PdfReading>): PdfReader => ({
    read: async () => ({
      status: 'read',
      pageCount: 1,
      pages: ['Text'],
      lastPageCut: false,
      missingCharacterMaps: [],
      repaired: false,
      incompletePages: [],
      metadata: METADATA_READ,
      facts: null,
      ...change
    })
  })
  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-pdf-derivations-'))
    storageRoot = join(tempDir, 'captures')
    mkdirSync(storageRoot)
    initStorage(storageRoot)
    await initDatabase(':memory:')
    initSettings(tempDir)
    updateSettings({ operatorName: 'Test Operator', operatorRole: '', operatorOrganization: '' })
    resetInstallationId()
    initInstallationId(tempDir)
    caseId = createCase({ name: 'PDFs' }).id
    ensureCaseDir(caseId)
    initManifest(caseDir())
    reader = createPdfReader({ entryPath: 'x', fork: fakePdfFork().fork })
  })

  afterEach(() => {
    closeDatabase()
    resetInstallationId()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('known answer: signs the text and the metadata of a committed PDF, byte for byte', async () => {
    const outcomes = await commit()
    const id = idOf(outcomes)
    expect(await derivationsOf(outcomes)).toEqual(RECORDED)

    const [exhibit, text, metadata] = entries()
    const folder = dirname(exhibit.path as string)
    const common = {
      schemaVersion: 3,
      type: 'derivation',
      caseId,
      parentExhibitId: id,
      parentContentHash: sha256(PDF),
      derivationToolVersion: resolveToolVersion(),
      operatorId: getInstallationId(),
      operatorName: 'Test Operator',
      toolVersion: resolveToolVersion()
    }
    expect(exhibit).toMatchObject({ type: 'exhibit', exhibitId: id, contentHash: sha256(PDF) })
    expect(text).toMatchObject({
      ...common,
      derivation: 'text',
      derivationParameters: {
        unpdfVersion: '3.1.1',
        completeness: 'not-established',
        leavesOut:
          'form values, annotations, text in images, text outside the visible area of a page',
        encoding: 'UTF-8',
        pageSeparator: 'U+000C',
        pageCount: 3
      },
      outputHash: TEXT_SHA256,
      outputPath: join(folder, `${id}_text.txt`)
    })
    expect(metadata).toMatchObject({
      ...common,
      derivation: 'pdf-metadata',
      derivationParameters: {
        unpdfVersion: '3.1.1',
        completeness: 'not-established',
        encoding: 'UTF-8'
      },
      outputHash: METADATA_SHA256,
      outputPath: join(folder, `${id}_metadata.json`)
    })
    expect(MANIFEST_SCHEMA_VERSION).toBe(9)
    expect(verifyManifestChain(caseDir()).valid).toBe(true)

    expect(readFileSync(stored(text.outputPath as string))).toEqual(Buffer.from(TEXT))
    expect(readFileSync(stored(metadata.outputPath as string))).toEqual(Buffer.from(METADATA))
    expect(listDerivedFilesForCase(caseId)).toMatchObject([
      { exhibitId: id, derivation: 'pdf-metadata', contentHash: METADATA_SHA256, manifestSeq: 2 },
      { exhibitId: id, derivation: 'text', contentHash: TEXT_SHA256, manifestSeq: 1 }
    ])
  })

  it('puts both files in an Evidence Package that passes the app, the standalone verifier and verify.sh', async () => {
    const outcomes = await commit()
    const id = idOf(outcomes)
    await derivationsOf(outcomes)
    const outputPath = join(tempDir, 'evidence.zip')
    await generateReport(
      caseId,
      {
        format: 'zip',
        include: {
          captures: true,
          screenshots: true,
          auditTrail: true,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath
      },
      createCaptureLifecycle({
        selectorLifecycle: createSelectorLifecycle({ emitRematched: () => {} })
      })
    )
    const unpacked = join(tempDir, 'unpacked')
    for (const [name, data] of readStoredZip(readFileSync(outputPath))) {
      mkdirSync(dirname(join(unpacked, name)), { recursive: true })
      writeFileSync(join(unpacked, name), data)
    }
    expect(readFileSync(join(unpacked, 'documents', `${id}_text.txt`), 'utf-8')).toBe(TEXT)
    expect(readFileSync(join(unpacked, 'documents', `${id}_metadata.json`), 'utf-8')).toBe(METADATA)

    const verified = verifyEvidencePackage(unpacked)
    expect(verified.pass).toBe(true)
    // The other files of a Case without Timestamps all pass, so both of these were checked.
    expect(verified.checks.filter(({ status }) => status !== 'pass')).toMatchObject([
      { name: `exhibit ${id} timestamp`, status: 'skip' }
    ])
    const script = (): number | null =>
      HAS_OPENSSL && HAS_JQ ? runVerifyScript(unpacked).status : null
    // CI builds this program before it runs the tests.
    const standalone = () =>
      HAS_VERIFIER_BINARY
        ? spawnSync(VERIFIER_BINARY_PATH, [unpacked], { encoding: 'utf-8' })
        : null
    expect([0, null]).toContain(script())
    const run = standalone()
    if (run) {
      expect(run.status, run.stdout + run.stderr).toBe(0)
      expect(run.stdout).toContain(`[PASS] derivation text of ${id}`)
      expect(run.stdout).toContain(`[PASS] derivation pdf-metadata of ${id}`)
    }
    writeFileSync(join(unpacked, 'documents', `${id}_text.txt`), `${TEXT}.`)
    expect(verifyEvidencePackage(unpacked).pass).toBe(false)
    expect(script()).not.toBe(0)
    expect(standalone()?.status).not.toBe(0)
  })

  // The row is no authority on what the bytes should be.
  it('signs nothing for bytes the signed entry does not name, whatever the row says', async () => {
    const outcomes = await commit()
    const id = idOf(outcomes)
    const other = makePdf({ pages: [textPage('Other')] })
    writeFileSync(stored(getExhibit(id)!.path!), other)
    getDb().prepare('UPDATE exhibits SET content_hash = ? WHERE id = ?').run(sha256(other), id)
    expect(await derivationsOf(outcomes)).toEqual(refused('changed'))
    expectOnlyThePdf(id)
  })

  it('signs only the metadata of a scan', async () => {
    const outcomes = await commit(makePdf({ pages: [textPage(), textPage()], info: '/Title (S)' }))
    expect(await derivationsOf(outcomes)).toEqual([
      { derivation: 'text', status: 'not-recorded', reason: 'no-text' },
      { derivation: 'pdf-metadata', status: 'recorded' }
    ])
    expect(entries('derivation').map(({ derivation }) => derivation)).toEqual(['pdf-metadata'])
  })

  it('does not sign the text of a PDF with a damaged page, and signs its metadata', async () => {
    const page = flate(textPage('Second'), (bytes) => bytes.fill(0, 0, 2))
    const outcomes = await commit(makePdf({ pages: [textPage('First'), page] }))
    expect(await derivationsOf(outcomes)).toEqual([
      { derivation: 'text', status: 'not-recorded', reason: 'incomplete' },
      { derivation: 'pdf-metadata', status: 'recorded' }
    ])
  })

  it.each<[string, Partial<PdfReading>, string]>([
    ['a page that could not be read', { pageCount: 2, pages: ['a', null] }, 'incomplete'],
    ['pages the limit left unread', { pageCount: 2, pages: ['a'] }, 'incomplete'],
    ['a last page cut short', { lastPageCut: true }, 'incomplete'],
    ['a missing character map', { missingCharacterMaps: ['UniJIS-UTF16-H'] }, 'incomplete'],
    ['damage on a page', { incompletePages: [1] }, 'incomplete'],
    ['blank pages where damage was met', { pages: [''], incompletePages: [1] }, 'incomplete'],
    ['a form feed inside a page', { pages: ['a\fb'] }, 'unstorable'],
    ['half of a surrogate pair', { pages: ['a\ud800'] }, 'unstorable']
  ])('does not sign text with %s', async (_name, change, reason) => {
    expect(await derivationsOf(await commit(), answering(change))).toEqual([
      { derivation: 'text', status: 'not-recorded', reason },
      { derivation: 'pdf-metadata', status: 'recorded' }
    ])
  })

  it.each<[string, PdfReading['metadata']]>([
    ['it could not read', null],
    ['a limit cut', { ...METADATA_READ, cut: true }],
    ['with a field left out', { ...METADATA_READ, fieldsLeftOut: true }],
    ['it met damage in', { ...METADATA_READ, damaged: true }]
  ])('does not sign metadata %s', async (_name, metadata) => {
    expect(await derivationsOf(await commit(), answering({ metadata }))).toEqual([
      { derivation: 'text', status: 'recorded' },
      { derivation: 'pdf-metadata', status: 'not-recorded', reason: 'incomplete' }
    ])
  })

  it('signs neither from a file opened past damage', async () => {
    const outcomes = await commit()
    expect(await derivationsOf(outcomes, answering({ repaired: true }))).toEqual(
      refused('incomplete')
    )
    expectOnlyThePdf(idOf(outcomes))
  })

  it('stores a character pair, and half of one in the metadata as an escape', async () => {
    const outcomes = await commit()
    const metadata = { ...METADATA_READ, xmp: 'x\ud800' }
    const by = answering({ pages: ['\u{1f426}'], metadata })
    expect(await derivationsOf(outcomes, by)).toEqual(RECORDED)
    const [text, json] = entries('derivation').map(({ outputPath }) =>
      readFileSync(stored(outputPath as string), 'utf-8')
    )
    expect(text).toBe('\u{1f426}')
    expect(json).toContain('"repairedXmp": "x\\ud800"')
  })

  // The reader reports none of this as missing, so the entry has to.
  it('leaves form values out of the text, and the signed entry says so', async () => {
    const field =
      '<< /Type /Annot /Subtype /Widget /FT /Tx /T (name) /V (typed value) /Rect [72 600 300 620] >>'
    const outcomes = await commit(
      makePdf({
        pages: [textPage('Name:')],
        catalog: `/AcroForm << /Fields [${field}] >>`,
        page: `/Annots [${field}]`
      })
    )
    expect(await derivationsOf(outcomes)).toEqual(RECORDED)
    const [text] = entries('derivation')
    expect(readFileSync(stored(text.outputPath as string), 'utf-8')).toBe('Name:')
    expect(text.derivationParameters).toMatchObject({
      leavesOut: expect.stringMatching(/^form values, annotations, /)
    })
  })

  it('gives the reader the signed hash and path, and the 100 MB limit', async () => {
    const outcomes = await commit()
    const { path } = getExhibit(idOf(outcomes))!
    const read = vi.fn<PdfReader['read']>(async () => ({ status: 'crashed' }))
    await derivationsOf(outcomes, { read })
    expect(read.mock.calls).toEqual([
      [{ absolutePath: stored(path!), contentHash: sha256(PDF), maxFileBytes: 100 * 1024 * 1024 }]
    ])
  })

  it.each<[Awaited<ReturnType<PdfReader['read']>>]>([
    [{ status: 'password' }],
    [{ status: 'damaged' }],
    [{ status: 'too-large', size: 2, limit: 1 }],
    [{ status: 'timeout', seconds: 60 }],
    [{ status: 'crashed' }]
  ])('leaves the PDF committed and says why: %o', async (answer) => {
    const outcomes = await commit()
    expect(await derivationsOf(outcomes, { read: async () => answer })).toEqual(
      refused(answer.status as 'password')
    )
    expectOnlyThePdf(idOf(outcomes))
  })

  it('leaves the PDF committed when the read rejects, and when there is no reader', async () => {
    const outcomes = await commit()
    const logged = vi.spyOn(logger, 'error').mockReturnValue('')
    const rejecting: PdfReader = { read: () => Promise.reject(new Error('stopped')) }
    expect(await derivationsOf(outcomes, rejecting)).toEqual(refused('failed'))
    expect(logged.mock.calls.map(([, code]) => code)).toEqual(['exhibits.derivation_failed'])
    logged.mockRestore()
    expect(await recordPdfDerivations(caseId, outcomes, undefined)).toMatchObject([
      { status: 'committed', derivations: refused('failed') }
    ])
    expectOnlyThePdf(idOf(outcomes))
    rmSync(stored(getExhibit(idOf(outcomes))!.path!))
    expect(await derivationsOf(outcomes)).toEqual(refused('missing'))
  })

  it('signs nothing for a PDF that another member committed', async () => {
    const outcomes = await commit()
    const id = idOf(outcomes)
    const read = vi.fn<PdfReader['read']>()
    getDb().prepare("UPDATE exhibits SET author_installation_id = 'peer' WHERE id = ?").run(id)
    expect(await derivationsOf(outcomes, { read })).toEqual(refused('exhibit-unconfirmed'))
    expect(read).not.toHaveBeenCalled()
    expectOnlyThePdf(id)
  })

  // An ordinary import keeps no author on the row, so only the signed entry tells whose it is.
  it('signs nothing for a PDF that a Case Archive brought from another installation', async () => {
    const id = idOf(await commit())
    const archive = join(tempDir, 'case.birdbrain')
    await exportCaseArchive(caseId, archive)
    deleteCase(caseId)
    resetInstallationId()
    initInstallationId(mkdtempSync(join(tempDir, 'importer-')))
    caseId = (await importCaseArchive(archive)).newCaseId
    const [row] = listExhibits(caseId)
    expect(row).toMatchObject({ kind: 'document', authorInstallationId: null })
    const entry = entries('exhibit')[0]
    expect(entry).toMatchObject({ exhibitId: id, operatorId: expect.any(String) })
    expect(entry.operatorId).not.toBe(getInstallationId())
    expect(verifyManifestChain(caseDir()).valid).toBe(true)

    const read = vi.fn<PdfReader['read']>()
    const committed: StagingCommitOutcome[] = [
      { stagingId: 's', status: 'committed', exhibitId: row.id, exhibitNumber: 1 }
    ]
    expect(await derivationsOf(committed, { read })).toEqual(refused('exhibit-unconfirmed'))
    expect(read).not.toHaveBeenCalled()
    expect(entries('derivation')).toEqual([])
  })

  it('signs nothing on a Manifest that does not verify', async () => {
    const outcomes = await commit()
    const path = join(caseDir(), 'manifest.jsonl')
    const edited = readFileSync(path, 'utf-8').replace('Test Operator', 'Someone')
    writeFileSync(path, edited)
    expect(await derivationsOf(outcomes)).toEqual(refused('exhibit-unconfirmed'))
    expect(readFileSync(path, 'utf-8')).toBe(edited)
  })

  it('adds nothing to a commit of another kind of file, or to one that did not commit', async () => {
    const refusal: StagingCommitOutcome = { stagingId: 's', status: 'refused', reason: 'missing' }
    const [zip] = await commit(Buffer.from('PK\u0003\u0004'), 'a.zip')
    const read = vi.fn<PdfReader['read']>()
    expect(await recordPdfDerivations(caseId, [refusal, zip], { read })).toEqual([refusal, zip])
    expect(read).not.toHaveBeenCalled()
  })

  it('leaves the PDF committed when its Manifest cannot be read', async () => {
    const outcomes = await commit()
    rmSync(join(caseDir(), 'manifest.jsonl'))
    mkdirSync(join(caseDir(), 'manifest.jsonl'))
    expect(await derivationsOf(outcomes)).toEqual(refused('failed'))
    expect(getExhibit(idOf(outcomes))).toBeDefined()
  })

  it('records several PDFs of one commit, each under its own Exhibit', async () => {
    const outcomes = [...(await commit()), ...(await commit(PDF, 'b.pdf'))]
    const recorded = await recordPdfDerivations(caseId, outcomes, reader)
    expect(recorded).toEqual(outcomes.map((outcome) => ({ ...outcome, derivations: RECORDED })))
    const parents = entries('derivation').map(({ parentExhibitId }) => parentExhibitId)
    expect(parents.sort()).toEqual([0, 0, 1, 1].map((n) => idOf([outcomes[n]])).sort())
    expect(verifyManifestChain(caseDir()).valid).toBe(true)
  })
})
