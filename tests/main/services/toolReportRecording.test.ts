import { spawnSync } from 'child_process'
import { createHash } from 'crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'fs'
import { tmpdir } from 'os'
import { basename, dirname, join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { exportCaseArchive, importCaseArchive } from '@main/services/caseArchive'
import { createCaptureLifecycle } from '@main/services/captureLifecycle'
import { closeDatabase, getDb, initDatabase } from '@main/services/db/core'
import { createCase, deleteCase } from '@main/services/db/caseRepo'
import { cleanOrphans, findOrphans } from '@main/services/db/dbAdmin'
import { listDerivedFilesForCase } from '@main/services/db/derivedFileRepo'
import { getExhibit, listExhibits } from '@main/services/db/exhibitRepo'
import { recordDerivations } from '@main/services/derivationRecorder'
import { derivationsOf, restoreDerivedFiles } from '@main/services/derivedFileRecovery'
import * as exhibitService from '@main/services/exhibits'
import { generateReport } from '@main/services/export'
import {
  getInstallationId,
  initInstallationId,
  resetInstallationId
} from '@main/services/installationId'
import { logger } from '@main/services/logger'
import {
  appendManifestEntry,
  readManifestSnapshot,
  verifyManifestChain,
  withManifestSlot
} from '@main/services/manifest'
import { createSelectorLifecycle } from '@main/services/selectorLifecycle'
import { initSettings, updateSettings } from '@main/services/settings'
import { commitStagedFiles, uploadToStaging } from '@main/services/staging'
import { ensureCaseDir, initStorage } from '@main/services/storage'
import { readExhibitReport } from '@main/services/toolReportReading'
import { recordCommittedReports, recordToolReports } from '@main/services/toolReportRecording'
import { resolveToolVersion } from '@main/services/toolVersion'
import { readStoredZip } from '@main/services/zipRead'
import { MANIFEST_SCHEMA_VERSION } from '@shared/constants'
import type { ExportOptions, StagingCommitOutcome } from '@shared/types'
import * as verify from '@shared/verify'
import { verifyEvidencePackage } from '@shared/verify/evidencePackage'
import * as toolReport from '../../../src/packages/tool-report/index'
import { HAS_JQ } from '../../helpers/jq'
import { HAS_OPENSSL } from '../../helpers/openssl'
import { HAS_VERIFIER_BINARY, VERIFIER_BINARY_PATH } from '../../helpers/verifierBinary'
import { runVerifyScript } from '../../helpers/verifyScript'

vi.mock('@shared/verify', { spy: true })
vi.mock('@main/services/exhibits', { spy: true })
vi.mock('../../../src/packages/tool-report/index', { spy: true })
vi.setConfig({ testTimeout: 60_000 })

const FIXTURES = join(__dirname, '../../../src/packages/tool-report/tests/fixtures')
const MAIGRET = readFileSync(join(FIXTURES, 'maigret-0.6.7-ndjson.json'))
const SHERLOCK = readFileSync(join(FIXTURES, 'sherlock-0.16.2.csv'))
const SHERLOCK_HEADER = 'username,name,url_main,url_user,exists,http_status,response_time_s\n'

const sha256 = (bytes: string | Buffer): string => createHash('sha256').update(bytes).digest('hex')

// The known answer (ADR-0004): the exact stored list, written out by hand, and its SHA-256.
const RECORDS =
  '{"adapter":{"id":"maigret-ndjson","version":1,"tool":"Maigret","identifierKind":"handle"},' +
  '"records":[' +
  '{"site":"ExampleForum","address":"https://forum.example/members/fixture_handle_01",' +
  '"identifier":"fixture_handle_01","similar":false,"line":1},' +
  '{"site":"ExampleCode","address":"https://code.example/fixture_handle_01",' +
  '"identifier":"fixture_handle_01","similar":false,"line":2},' +
  '{"site":"ExamplePhotos","address":"https://photos.example/u/fixture_handle_01",' +
  '"identifier":"fixture_handle_01","similar":false,"line":3}]}'
const RECORDS_SHA256 = '23554289e20ce083ad250cd30975c233a95dcad529a34d65c64cbc446909107d'

const MAIGRET_V1 = {
  id: 'maigret-ndjson',
  version: 1,
  tool: 'Maigret',
  identifierKind: 'handle'
} as const
const RECORDED = { status: 'recorded', adapter: MAIGRET_V1, recordCount: 3 }

// The output's name, worked out here from the design's four values and not by the code under test.
const recordsPath = (signer: string, signedId: string, version = 1): string =>
  `attachments/tool-report-${sha256(`["${signer}","${signedId}","maigret-ndjson",${version}]`)}.records.json`

describe('recording a committed tool report (#2299)', () => {
  let tempDir: string
  let storageRoot: string
  let caseId: string

  const caseDir = (id = caseId): string => join(storageRoot, id)
  const manifest = (id = caseId): string =>
    readFileSync(join(caseDir(id), 'manifest.jsonl'), 'utf-8')
  const entries = (type?: string, id = caseId): Record<string, unknown>[] =>
    readManifestSnapshot(caseDir(id)).entries.filter((entry) => !type || entry.type === type)
  const stored = (path: string): string => join(storageRoot, path)
  const outputOf = (exhibitId: string, signer = getInstallationId()): string =>
    join(caseDir(), recordsPath(signer, exhibitId))
  const record = async (exhibitId: string, id = caseId) =>
    (await recordToolReports(id, [exhibitId])).get(exhibitId)

  async function commitAll(
    files: Record<string, Buffer | string>
  ): Promise<StagingCommitOutcome[]> {
    const sources = Object.entries(files).map(([name, bytes]) => {
      writeFileSync(join(tempDir, name), bytes)
      return join(tempDir, name)
    })
    const pooled = await uploadToStaging(caseId, sources)
    return (
      await commitStagedFiles(
        caseId,
        pooled.map(({ id }) => id)
      )
    ).outcomes
  }

  const idOf = (outcome: StagingCommitOutcome): string => {
    if (outcome.status !== 'committed') throw new Error(`not committed: ${outcome.status}`)
    return outcome.exhibitId
  }

  async function commit(bytes: Buffer | string = MAIGRET, name = 'report.json'): Promise<string> {
    return idOf((await commitAll({ [name]: bytes }))[0])
  }

  // As a correction of the adapter in a later build.
  function correctAdapter(): void {
    const correct = (report: toolReport.ToolReport): toolReport.ToolReport =>
      report.ok ? { ...report, adapter: { ...report.adapter, version: 2 } } : report
    vi.mocked(toolReport.listAdapters).mockReturnValue([{ ...MAIGRET_V1, version: 2 }])
    vi.mocked(toolReport.readToolReport).mockImplementation((bytes) => correct(readOriginal(bytes)))
  }
  let readOriginal: typeof toolReport.readToolReport

  // An entry for a reading of the Exhibit, with no row: a stored list, unless `change` says
  // otherwise.
  const signReading = (id: string, change: object = {}): number =>
    appendManifestEntry(caseDir(), {
      type: 'derivation',
      caseId,
      parentExhibitId: id,
      parentContentHash: sha256(MAIGRET),
      derivation: 'transform:maigret-ndjson.v1',
      derivationToolVersion: '9.0.0',
      derivationParameters: {},
      outputHash: RECORDS_SHA256,
      outputPath: join(caseId, 'attachments', 'list.json'),
      timestamp: '2027-01-01T00:00:00.000Z',
      operatorId: getInstallationId(),
      operatorName: 'Test Operator',
      toolVersion: '9.0.0',
      ...change
    }).index

  const refuseRow = (): unknown =>
    getDb().exec(
      `CREATE TRIGGER refuse BEFORE INSERT ON derived_files
       BEGIN SELECT RAISE(ABORT, 'refused'); END`
    )

  async function exportPackage(options: Partial<ExportOptions> = {}): Promise<string> {
    const outputPath = join(tempDir, 'evidence.zip')
    rmSync(outputPath, { force: true })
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
        outputPath,
        ...options
      },
      createCaptureLifecycle({
        selectorLifecycle: createSelectorLifecycle({ emitRematched: () => {} })
      })
    )
    const unpacked = mkdtempSync(join(tempDir, 'unpacked-'))
    for (const [name, data] of readStoredZip(readFileSync(outputPath))) {
      mkdirSync(dirname(join(unpacked, name)), { recursive: true })
      writeFileSync(join(unpacked, name), data)
    }
    return unpacked
  }

  const packagedLists = (unpacked: string): string[] =>
    readdirSync(join(unpacked, 'attachments')).filter((name) => name.startsWith('tool-report-'))

  beforeEach(async () => {
    const actual = await vi.importActual<typeof toolReport>(
      '../../../src/packages/tool-report/index'
    )
    readOriginal = actual.readToolReport
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-report-recording-'))
    storageRoot = join(tempDir, 'captures')
    initStorage(storageRoot)
    await initDatabase(':memory:')
    initSettings(tempDir)
    updateSettings({ operatorName: 'Test Operator', operatorRole: '', operatorOrganization: '' })
    resetInstallationId()
    initInstallationId(tempDir)
    caseId = createCase({ name: 'Reports' }).id
    ensureCaseDir(caseId)
  })

  afterEach(() => {
    vi.mocked(toolReport.readToolReport).mockReset()
    vi.mocked(toolReport.listAdapters).mockReset()
    vi.restoreAllMocks()
    closeDatabase()
    resetInstallationId()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('known answer: signs the list of a committed Maigret report, byte for byte, once', async () => {
    const id = await commit()
    expect(await record(id)).toEqual(RECORDED)

    const [exhibit, reading, ...more] = entries()
    expect(more).toEqual([])
    const outputPath = join(caseId, ...recordsPath(getInstallationId(), id).split('/'))
    expect(reading).toMatchObject({
      schemaVersion: 3,
      type: 'derivation',
      caseId,
      parentExhibitId: id,
      parentContentHash: '08ab025ea4ab40308f512d7717c2fdb7ab67ee34d7ec0aa8ab633ab3aec3f1a7',
      derivation: 'transform:maigret-ndjson.v1',
      derivationToolVersion: resolveToolVersion(),
      outputHash: RECORDS_SHA256,
      outputPath,
      operatorId: getInstallationId(),
      operatorName: 'Test Operator'
    })
    expect(reading.derivationParameters).toEqual({})
    expect(exhibit.contentHash).toBe(reading.parentContentHash)
    expect(MANIFEST_SCHEMA_VERSION).toBe(9)
    expect(verifyManifestChain(caseDir()).valid).toBe(true)
    expect(readFileSync(stored(outputPath), 'utf-8')).toBe(RECORDS)
    expect(listDerivedFilesForCase(caseId)).toMatchObject([
      { exhibitId: id, contentHash: RECORDS_SHA256, path: outputPath, manifestSeq: 1 }
    ])

    const before = manifest()
    expect(await record(id)).toEqual({ status: 'unrecorded', reason: 'already-recorded' })
    expect(manifest()).toBe(before)
    expect(readdirSync(join(caseDir(), 'attachments'))).toHaveLength(2)
  })

  it('signs once for two requests that start together', async () => {
    const id = await commit()
    const answers = await Promise.all([record(id), record(id)])
    expect(answers).toHaveLength(2)
    expect(answers).toContainEqual(RECORDED)
    expect(answers).toContainEqual({ status: 'unrecorded', reason: 'already-recorded' })
    expect(entries('derivation')).toHaveLength(1)
    expect(listDerivedFilesForCase(caseId)).toHaveLength(1)
    expect(readFileSync(outputOf(id), 'utf-8')).toBe(RECORDS)
  })

  it('answers for each file of one commit, and checks the chain no more often for many', async () => {
    const outcomes = await commitAll({
      'maigret.json': MAIGRET,
      'sherlock.csv': SHERLOCK,
      'none.csv': SHERLOCK_HEADER,
      'plain.txt': 'some text',
      'blank.json': '\n',
      'page.pdf': '%PDF-1.7\n',
      'damaged.json': MAIGRET.toString('utf-8').replace('"Claimed"', '"Available"')
    })
    const checks = vi.mocked(verify.verifyManifestChainText)
    checks.mockClear()
    const answered = await recordCommittedReports(caseId, outcomes)
    // Once to find what to read, and once more before signing.
    expect(checks).toHaveBeenCalledTimes(2)
    const sherlock = { id: 'sherlock-csv', version: 1 }
    expect(answered).toMatchObject([
      { toolReport: RECORDED },
      { toolReport: { status: 'recorded', adapter: sherlock } },
      { toolReport: { status: 'recorded', adapter: sherlock, recordCount: 0 } },
      { toolReport: { status: 'unread', refusal: { kind: 'unknown-format' } } },
      { toolReport: { status: 'unread', refusal: { kind: 'unknown-format' } } },
      { status: 'committed' },
      { toolReport: { status: 'unread', refusal: { kind: 'invalid-record', line: 1 } } }
    ])
    expect(answered[5]).toEqual(outcomes[5])
    expect(entries('derivation').map(({ parentExhibitId }) => parentExhibitId)).toEqual(
      outcomes.slice(0, 3).map(idOf)
    )
  })

  it('reads nothing for a commit of no attachment, or for a file that was refused', async () => {
    const [pdf] = await commitAll({ 'page.pdf': '%PDF-1.7\n' })
    const refusal: StagingCommitOutcome = { stagingId: 's', status: 'refused', reason: 'missing' }
    const checks = vi.mocked(verify.verifyManifestChainText)
    checks.mockClear()
    expect(await recordCommittedReports(caseId, [pdf, refusal])).toEqual([pdf, refusal])
    expect(checks).not.toHaveBeenCalled()
  })

  describe('leaves the file committed and records nothing', () => {
    async function expectNothing(id: string, answer: object, change: () => unknown) {
      change()
      const before = manifest()
      const logged = vi.spyOn(logger, 'warn').mockReturnValue('')
      expect(await record(id)).toMatchObject(answer)
      expect(manifest()).toBe(before)
      expect(listDerivedFilesForCase(caseId)).toEqual([])
      expect(getExhibit(id)).toBeDefined()
      return logged.mock.calls.map(([, code, context]) => [code, context?.errorCode])
    }

    it('for a file that changed or is gone, and logs why', async () => {
      const id = await commit()
      const file = stored(getExhibit(id)!.path!)
      expect(
        await expectNothing(id, { status: 'unchecked', reason: 'changed' }, () =>
          writeFileSync(file, SHERLOCK)
        )
      ).toEqual([['exhibits.report_unchecked', 'CHANGED']])
      await expectNothing(id, { status: 'unchecked', reason: 'missing' }, () => rmSync(file))
    })

    it('when the chain does not verify, or the read throws', async () => {
      const id = await commit()
      const { path } = getExhibit(id)!
      writeFileSync(join(tempDir, 'outside'), MAIGRET)
      await expectNothing(id, { status: 'unchecked', reason: 'failed' }, () =>
        getDb().prepare('UPDATE exhibits SET path = ?').run(join('..', 'outside'))
      )
      getDb().prepare('UPDATE exhibits SET path = ?').run(path)
      await expectNothing(id, { status: 'unchecked', reason: 'unverified' }, () =>
        writeFileSync(
          join(caseDir(), 'manifest.jsonl'),
          manifest().replace('Test Operator', 'Someone')
        )
      )
    })

    it('over the signed size limit, with the file unread', async () => {
      const id = await commit(Buffer.alloc(33_554_433, 0x61), 'large.bin')
      const openReportFile = vi.fn()
      const logged = vi.spyOn(logger, 'warn').mockReturnValue('')
      const answers = await recordToolReports(caseId, [id], { openReportFile })
      expect(answers.get(id)).toMatchObject({ status: 'unread', refusal: { kind: 'size-limit' } })
      expect(openReportFile).not.toHaveBeenCalled()
      expect(logged.mock.calls[0][2]).toMatchObject({ errorCode: 'TOO_LARGE' })
    })

    it('without an Operator name', async () => {
      const id = await commit()
      await expectNothing(id, { status: 'unrecorded', reason: 'operator_name_required' }, () =>
        updateSettings({ operatorName: '  ' })
      )
      expect(readdirSync(join(caseDir(), 'attachments'))).toHaveLength(1)
    })

    it('when the row or the output cannot be written', async () => {
      const id = await commit()
      vi.spyOn(logger, 'error').mockReturnValue('')
      await expectNothing(id, { status: 'unrecorded', reason: 'failed' }, refuseRow)
      getDb().exec('DROP TRIGGER refuse')
      await expectNothing(id, { status: 'unrecorded', reason: 'failed' }, () =>
        mkdirSync(outputOf(id))
      )
    })

    it("for another member's Exhibit, whose file it does not read", async () => {
      const id = await commit()
      const openReportFile = vi.fn()
      getDb().prepare("UPDATE exhibits SET author_installation_id = 'peer'").run()
      const before = manifest()
      const answers = await recordToolReports(caseId, [id], { openReportFile })
      expect(answers.get(id)).toEqual({ status: 'unrecorded', reason: 'other-member' })
      expect(openReportFile).not.toHaveBeenCalled()
      expect(manifest()).toBe(before)
    })
  })

  describe('after a stop', () => {
    // What a stop between the entry and its row leaves: everything but the row.
    async function lostRow(): Promise<string> {
      const id = await commit()
      expect(await record(id)).toEqual(RECORDED)
      getDb().prepare('DELETE FROM derived_files').run()
      return id
    }

    it('before the entry, records over what was left when asked again', async () => {
      const id = await commit()
      writeFileSync(outputOf(id), RECORDS.slice(0, 40))
      expect(findOrphans().fileOrphans).toHaveLength(1)
      expect(await record(id)).toEqual(RECORDED)
      expect(entries('derivation')).toHaveLength(1)
      expect(readFileSync(outputOf(id), 'utf-8')).toBe(RECORDS)
      expect(findOrphans().fileOrphans).toEqual([])
    })

    it('before the entry, exports a package without the file, and it verifies', async () => {
      const id = await commit()
      writeFileSync(outputOf(id), RECORDS)
      const unpacked = await exportPackage()
      expect(packagedLists(unpacked)).toEqual([])
      expect(verifyEvidencePackage(unpacked).pass).toBe(true)
    })

    it('before the row, puts the row back when asked again, and signs nothing', async () => {
      const id = await lostRow()
      const before = manifest()
      expect(await record(id)).toEqual(RECORDED)
      expect(manifest()).toBe(before)
      expect(listDerivedFilesForCase(caseId)).toMatchObject([{ exhibitId: id, manifestSeq: 1 }])
    })

    it('before the row, still shows the recorded list', async () => {
      const id = await lostRow()
      expect(await readExhibitReport(caseId, id)).toMatchObject({ status: 'recorded' })
      expect(listDerivedFilesForCase(caseId)).toEqual([])
    })

    it('before the row, puts it back for an export, whose package verifies', async () => {
      const id = await lostRow()
      const unpacked = await exportPackage()
      expect(packagedLists(unpacked)).toHaveLength(1)
      expect(verifyEvidencePackage(unpacked).pass).toBe(true)
      expect(listDerivedFilesForCase(caseId)).toMatchObject([{ exhibitId: id, manifestSeq: 1 }])
      expect(entries('derivation')).toHaveLength(1)
    })

    it('before the row, puts it back for a Working Copy, which stays marked', async () => {
      const id = await lostRow()
      const unpacked = await exportPackage({ exportClass: 'working-copy' })
      const [name, ...more] = packagedLists(unpacked)
      expect(more).toEqual([])
      expect(readFileSync(join(unpacked, 'attachments', name), 'utf-8')).toBe(RECORDS)
      expect(verifyEvidencePackage(unpacked).pass).toBe(false)
      expect(listDerivedFilesForCase(caseId)).toMatchObject([{ exhibitId: id, manifestSeq: 1 }])
    })

    it('puts no row back for an Exhibit the export leaves out', async () => {
      await lostRow()
      const other = await commit(SHERLOCK, 'other.csv')
      await exportPackage({ captureIds: [other] })
      expect(listDerivedFilesForCase(caseId)).toEqual([])
    })

    it.each<[string, (file: string) => unknown]>([
      ['changed', (file) => writeFileSync(file, RECORDS.replace('ExampleForum', 'ExampleOther'))],
      ['is gone', (file) => rmSync(file)]
    ])('puts no row back when the file %s, and says so in the log', async (_name, change) => {
      const id = await lostRow()
      change(outputOf(id))
      const before = manifest()
      const logged = vi.spyOn(logger, 'warn').mockReturnValue('')
      expect(await record(id)).toEqual({ status: 'unrecorded', reason: 'already-recorded' })
      expect(manifest()).toBe(before)
      expect(listDerivedFilesForCase(caseId)).toEqual([])
      expect(logged.mock.calls.map(([, code]) => code)).toEqual(['exhibits.derivation_unrecovered'])
    })

    // A package without the file its chain requires could only fail verification.
    it.each<[string, (file: string) => unknown]>([
      ['changed', (file) => writeFileSync(file, RECORDS.replace('ExampleForum', 'ExampleOther'))],
      ['is gone', (file) => rmSync(file)]
    ])('writes no Evidence Package when the file %s, but a Working Copy', async (_name, change) => {
      const id = await lostRow()
      const other = await commit(SHERLOCK, 'other.csv')
      const file = outputOf(id)
      change(file)
      const signed = manifest()
      const warned = vi.spyOn(logger, 'warn').mockReturnValue('')
      const noted = vi.spyOn(logger, 'info').mockReturnValue('')
      const unrecovered = ['exhibits', 'exhibits.derivation_unrecovered', { exhibitId: id }]
      await expect(exportPackage()).rejects.toThrow(
        'The export stopped at "report.json" (Exhibit 1), and no file was written. A signed ' +
          `record names a file read from it, attachments/${basename(file)}, which is missing or ` +
          'has changed since. Put the original file back, or export a Working Copy, which leaves ' +
          'it out. If another member added this Exhibit and the file has not arrived yet, sync ' +
          'the Case.'
      )
      expect(manifest()).toBe(signed)
      expect(listDerivedFilesForCase(caseId)).toEqual([])
      // The error says it, and a warning in the log would be a second notice (mainLogBridge.ts).
      expect(warned).not.toHaveBeenCalled()
      expect(noted.mock.calls).toEqual([unrecovered])
      const copy = await exportPackage({ exportClass: 'working-copy' })
      expect(packagedLists(copy)).toEqual([])
      const marker: unknown = JSON.parse(readFileSync(join(copy, 'WORKING-COPY.json'), 'utf-8'))
      expect(marker).toMatchObject({ contents: { missingDerivedFileCount: 1 } })
      expect(warned.mock.calls).toEqual([unrecovered])
      expect(verifyEvidencePackage(await exportPackage({ captureIds: [other] })).pass).toBe(true)
    })

    // Each entry is signed, names the Exhibit's own id, and gives the hash of the file it names.
    it.each<[string, (other: string) => object]>([
      ['is for other bytes of the Exhibit', () => ({ parentContentHash: 'f'.repeat(64) })],
      ['names another Case', () => ({ caseId: 'another-case' })],
      [
        'names a file in another folder',
        () => {
          const outputPath = join(caseId, 'documents', 'list.json')
          mkdirSync(dirname(stored(outputPath)), { recursive: true })
          writeFileSync(stored(outputPath), RECORDS)
          return { outputPath }
        }
      ],
      [
        'names the file of another Exhibit',
        (other) => ({ outputPath: getExhibit(other)!.path!, outputHash: sha256(SHERLOCK) })
      ]
    ])('puts no row back for an entry that %s', async (_name, change) => {
      const id = await commit()
      const other = await commit(SHERLOCK, 'other.csv')
      writeFileSync(join(caseDir(), 'attachments', 'list.json'), RECORDS)
      signReading(id, change(other))
      const logged = vi.spyOn(logger, 'warn').mockReturnValue('')
      const row = getExhibit(id)!
      expect(restoreDerivedFiles(caseId, [row])).toEqual({ restored: [], lost: [] })
      expect(listDerivedFilesForCase(caseId)).toEqual([])
      expect(logged.mock.calls.map(([, code]) => code)).toEqual(['exhibits.derivation_unrecovered'])
      signReading(id)
      expect(restoreDerivedFiles(caseId, [row]).restored).toEqual(['attachments/list.json'])
    })

    it('passes over an entry that is malformed, and keeps the one beside it', async () => {
      const id = await commit()
      signReading(id)
      const [entry] = entries('derivation')
      const malformed = { ...entry, outputHash: undefined }
      expect(derivationsOf([malformed, entry], id)).toEqual([entry])
    })

    it('puts back one row for two entries of one file, from the newest', async () => {
      const id = await commit()
      writeFileSync(join(caseDir(), 'attachments', 'list.json'), RECORDS)
      signReading(id)
      const newest = signReading(id)
      expect(restoreDerivedFiles(caseId, [getExhibit(id)!]).restored).toEqual([
        'attachments/list.json'
      ])
      expect(listDerivedFilesForCase(caseId)).toMatchObject([{ manifestSeq: newest }])
    })

    it('does not call a file lost that an older entry matches', async () => {
      const id = await commit()
      writeFileSync(join(caseDir(), 'attachments', 'list.json'), RECORDS)
      const older = signReading(id)
      signReading(id, { outputHash: 'e'.repeat(64) })
      expect(restoreDerivedFiles(caseId, [getExhibit(id)!])).toEqual({
        restored: ['attachments/list.json'],
        lost: []
      })
      expect(listDerivedFilesForCase(caseId)).toMatchObject([{ manifestSeq: older }])
    })

    it('names a lost file once when two entries name it', async () => {
      const id = await commit()
      signReading(id)
      signReading(id)
      expect(restoreDerivedFiles(caseId, [getExhibit(id)!])).toEqual({
        restored: [],
        lost: [{ exhibitId: id, path: 'attachments/list.json' }]
      })
    })

    it('puts no row back on a chain that does not verify', async () => {
      const row = getExhibit(await lostRow())!
      writeFileSync(
        join(caseDir(), 'manifest.jsonl'),
        manifest().replace('Test Operator', 'Someone')
      )
      expect(restoreDerivedFiles(caseId, [row]).restored).toEqual([])
    })
  })

  describe('the reading the tab shows', () => {
    it('is the stored list, and the report is not read again', async () => {
      const id = await commit()
      expect(await readExhibitReport(caseId, id)).toMatchObject({
        status: 'report',
        recording: 'possible'
      })
      await record(id)
      rmSync(stored(getExhibit(id)!.path!))
      const [reading] = entries('derivation')
      expect(await readExhibitReport(caseId, id)).toEqual({
        status: 'recorded',
        report: { ok: true, adapter: MAIGRET_V1, records: JSON.parse(RECORDS).records },
        recordedAt: reading.timestamp,
        earlierVersion: null,
        newerVersion: null
      })
    })

    it.each<[string, (file: string) => unknown]>([
      ['list-changed', (file) => writeFileSync(file, `${RECORDS} `)],
      ['list-missing', (file) => rmSync(file)]
    ])('is refused as %s, and no preview takes its place', async (reason, change) => {
      const id = await commit()
      await record(id)
      change(outputOf(id))
      expect(await readExhibitReport(caseId, id)).toEqual({ status: 'refused', reason })
    })

    it('is refused when the list is in another form, or of another adapter than the entry', async () => {
      const id = await commit()
      const sign = (derivation: string, name: string, text: string): void => {
        const outputPath = join(caseId, 'attachments', name)
        writeFileSync(stored(outputPath), text)
        signReading(id, { derivation, outputHash: sha256(text), outputPath })
      }
      const unreadable = { status: 'refused', reason: 'list-unreadable' }
      sign('transform:maigret-ndjson.v7', 'a.json', RECORDS)
      expect(await readExhibitReport(caseId, id)).toEqual(unreadable)
      sign('transform:maigret-ndjson.v1', 'b.json', '{"format":2}')
      expect(await readExhibitReport(caseId, id)).toEqual(unreadable)
    })

    it('offers a corrected adapter, whose reading is added beside the first', async () => {
      const id = await commit()
      await record(id)
      correctAdapter()
      expect(await readExhibitReport(caseId, id)).toMatchObject({
        status: 'recorded',
        report: { adapter: { version: 1 } },
        newerVersion: 2
      })
      const first = readFileSync(outputOf(id), 'utf-8')
      expect(await record(id)).toMatchObject({ status: 'recorded', adapter: { version: 2 } })
      expect(entries('derivation').map(({ derivation }) => derivation)).toEqual([
        'transform:maigret-ndjson.v1',
        'transform:maigret-ndjson.v2'
      ])
      expect(readFileSync(outputOf(id), 'utf-8')).toBe(first)
      expect(existsSync(join(caseDir(), recordsPath(getInstallationId(), id, 2)))).toBe(true)
      expect(await readExhibitReport(caseId, id)).toMatchObject({
        report: { adapter: { version: 2 } },
        earlierVersion: 1,
        newerVersion: null
      })
      expect(verifyEvidencePackage(await exportPackage()).pass).toBe(true)
    })
  })

  describe('a Case Archive', () => {
    async function reimport(asAnother = false): Promise<string> {
      const archive = join(tempDir, 'case.birdbrain')
      await exportCaseArchive(caseId, archive)
      if (asAnother) {
        deleteCase(caseId)
        resetInstallationId()
        initInstallationId(mkdtempSync(join(tempDir, 'importer-')))
      }
      return (await importCaseArchive(archive)).newCaseId
    }

    // The source Case is still here, so the import gives its Exhibit a new id.
    it.each([
      ['an import that renamed the Exhibit', false],
      ['an import by another installation', true]
    ])('keeps the reading, and restores its row, in %s', async (_name, asAnother) => {
      const source = await commit()
      await record(source)
      caseId = await reimport(asAnother)
      const [imported] = listExhibits(caseId)
      expect(imported.id === source).toBe(asAnother)
      expect(await readExhibitReport(caseId, imported.id)).toMatchObject({ status: 'recorded' })
      expect(await record(imported.id)).toMatchObject({ reason: 'already-recorded' })

      const rows = listDerivedFilesForCase(caseId).map((row) => ({ ...row, id: '' }))
      expect(rows).toHaveLength(1)
      getDb().prepare('DELETE FROM derived_files WHERE exhibit_id = ?').run(imported.id)
      const unpacked = await exportPackage()
      expect(packagedLists(unpacked)).toHaveLength(1)
      expect(verifyEvidencePackage(unpacked).pass).toBe(true)
      expect(listDerivedFilesForCase(caseId).map((row) => ({ ...row, id: '' }))).toEqual(rows)
    })

    it.each([
      ['the import renamed', false],
      ['another installation signed', true]
    ])(
      'has a new reading name an Exhibit %s by its signed id and signer',
      async (_n, asAnother) => {
        const source = await commit()
        const signer = getInstallationId()
        caseId = await reimport(asAnother)
        const [imported] = listExhibits(caseId)
        expect(await readExhibitReport(caseId, imported.id)).toMatchObject({
          recording: 'possible'
        })
        expect(await record(imported.id)).toEqual(RECORDED)
        const [reading] = entries('derivation')
        expect(reading).toMatchObject({
          caseId,
          parentExhibitId: source,
          operatorId: getInstallationId(),
          outputPath: join(caseId, ...recordsPath(signer, source).split('/'))
        })
        expect(exhibitService.verifyCaseDerivedFiles(caseId).get(imported.id)).toMatchObject([
          { status: 'verified' }
        ])
        expect(await readExhibitReport(caseId, imported.id)).toMatchObject({ status: 'recorded' })
        expect(verifyEvidencePackage(await exportPackage()).pass).toBe(true)
      }
    )

    // The recorder's own check (ADR-0059), whatever its caller read before.
    it.each<[string, (id: string) => unknown, boolean?]>([
      ['the map that renames it is gone', () => rmSync(join(caseDir(), 'import-id-map.json'))],
      [
        'the map that renames it was edited',
        (id) =>
          writeFileSync(
            join(caseDir(), 'import-id-map.json'),
            readFileSync(join(caseDir(), 'import-id-map.json'), 'utf-8').replace(id, 'edited')
          )
      ],
      [
        'it was renamed to the id of another entry',
        (id) =>
          appendManifestEntry(caseDir(), {
            type: 'exhibit',
            exhibitId: id,
            caseId,
            kind: 'attachment',
            origin: 'manual-upload',
            name: 'other.json',
            exhibitNumber: 9,
            path: join(caseId, 'attachments', 'other.json'),
            contentHash: 'a'.repeat(64),
            sizeBytes: 1,
            timestamp: '2027-01-01T00:00:00.000Z',
            operatorId: getInstallationId(),
            operatorName: 'Test Operator',
            toolVersion: '9.0.0'
          })
      ],
      [
        'its row is in another Case',
        () =>
          getDb()
            .prepare('UPDATE exhibits SET case_id = ? WHERE case_id = ?')
            .run(createCase({ name: 'Other' }).id, caseId),
        true
      ]
    ])(
      'signs nothing for an imported Exhibit when %s',
      async (_name, change, asAnother = false) => {
        const source = await commit()
        caseId = await reimport(asAnother)
        const [{ id }] = listExhibits(caseId)
        expect(id === source).toBe(asAnother)
        change(id)
        const before = manifest()
        const from = {
          exhibitId: id,
          contentHash: sha256(MAIGRET),
          outputs: [
            { derivation: 'one', fileName: 'one.json', bytes: Buffer.from('one'), parameters: {} }
          ]
        }
        expect(await recordDerivations(caseId, [from], undefined, { imported: true })).toEqual([
          [{ derivation: 'one', status: 'not-recorded', reason: 'exhibit-unconfirmed' }]
        ])
        expect(manifest()).toBe(before)
        expect(existsSync(join(caseDir(), 'attachments', 'one.json'))).toBe(false)
      }
    )
  })

  describe('orphan cleanup', () => {
    it('keeps the file with no row, whatever an edited or old report lists', async () => {
      const id = await commit()
      await record(id)
      getDb().prepare('DELETE FROM derived_files').run()
      const report = findOrphans()
      expect(report).toEqual({ dbOrphans: [], fileOrphans: [], unsettledCases: [] })
      const listed = join(caseId, ...recordsPath(getInstallationId(), id).split('/'))
      expect(cleanOrphans({ ...report, fileOrphans: [listed] }).filesRemoved).toBe(0)
      expect(readFileSync(outputOf(id), 'utf-8')).toBe(RECORDS)
    })

    // The report was made while a stopped recording's file was there, and is used after a new one.
    it('keeps a file that was recorded since the report was made', async () => {
      const id = await commit()
      writeFileSync(outputOf(id), RECORDS)
      const report = findOrphans()
      expect(report.fileOrphans).toHaveLength(1)
      await record(id)
      expect(cleanOrphans(report).filesRemoved).toBe(0)
      expect(existsSync(outputOf(id))).toBe(true)
    })

    // Cleanup runs in one turn, so it falls before the recording's last look or after its entry.
    it('that runs while a recording waits leaves a whole reading or none', async () => {
      const id = await commit()
      writeFileSync(outputOf(id), RECORDS)
      const report = findOrphans()
      let release = (): void => {}
      const held = withManifestSlot(caseDir(), () => new Promise<void>((done) => (release = done)))
      const recording = record(id)
      await new Promise((done) => setTimeout(done, 20))
      expect(cleanOrphans(report).filesRemoved).toBe(1)
      release()
      await held
      expect(await recording).toEqual(RECORDED)
      expect(readFileSync(outputOf(id), 'utf-8')).toBe(RECORDS)
    })
  })

  describe('an export', () => {
    it('packs the list, and all three verifiers check it', async () => {
      const id = await commit()
      await record(id)
      const unpacked = await exportPackage()
      const [name] = packagedLists(unpacked)
      const packaged = join(unpacked, 'attachments', name)
      expect(readFileSync(packaged, 'utf-8')).toBe(RECORDS)

      const verified = verifyEvidencePackage(unpacked)
      expect(verified.pass).toBe(true)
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
        expect(run.stdout).toContain(`[PASS] derivation transform:maigret-ndjson.v1 of ${id}`)
      }
      writeFileSync(packaged, RECORDS.replace('ExampleForum', 'ExampleOther'))
      expect(verifyEvidencePackage(unpacked).pass).toBe(false)
      expect(script()).not.toBe(0)
      expect(standalone()?.status).not.toBe(0)
    })

    // The rows were once listed before the export's first wait, and its snapshot taken after.
    it('packs a reading that arrives while it prepares', async () => {
      await commit()
      vi.mocked(exhibitService.verifyExhibit).mockImplementationOnce(async (inCase, exhibitId) => {
        expect(await record(exhibitId)).toEqual(RECORDED)
        return exhibitService.verifyExhibit(inCase, exhibitId)
      })
      const unpacked = await exportPackage()
      expect(entries().map(({ type }) => type)).toEqual(['exhibit', 'derivation', 'export'])
      expect(packagedLists(unpacked)).toHaveLength(1)
      expect(verifyEvidencePackage(unpacked).pass).toBe(true)
    })

    it('writes no package when a recorded list is gone', async () => {
      const id = await commit()
      await record(id)
      rmSync(outputOf(id))
      await expect(exportPackage()).rejects.toThrow()
    })

    // As for any other stored file that no longer has its signed hash.
    it('packs a recorded list that was changed, and the package fails verification', async () => {
      const id = await commit()
      await record(id)
      const changed = RECORDS.replace('ExampleForum', 'ExampleOther')
      writeFileSync(outputOf(id), changed)
      const unpacked = await exportPackage()
      const [name] = packagedLists(unpacked)
      expect(readFileSync(join(unpacked, 'attachments', name), 'utf-8')).toBe(changed)
      const { pass, checks } = verifyEvidencePackage(unpacked)
      expect(pass).toBe(false)
      expect(checks.filter(({ status }) => status === 'fail')).toMatchObject([
        { name: `derivation transform:maigret-ndjson.v1 of ${id}` }
      ])
    })
  })
})
