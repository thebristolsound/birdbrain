import { spawnSync } from 'child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { ensureCaseDir, initStorage } from '@main/services/storage'
import { closeDatabase, getDb, initDatabase } from '@main/services/db/core'
import { createCase, deleteCase } from '@main/services/db/caseRepo'
import { cleanOrphans, findOrphans } from '@main/services/db/dbAdmin'
import { listDerivedFilesForCase } from '@main/services/db/derivedFileRepo'
import { getExhibit, listExhibits } from '@main/services/db/exhibitRepo'
import { exportCaseArchive, importCaseArchive } from '@main/services/caseArchive'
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
import { createExifReader, type ExifReader } from '@main/services/exifReader/processClient'
import { recordExifDerivations } from '@main/services/exifReader/derivations'
import { readStoredZip } from '@main/services/zipRead'
import { MANIFEST_SCHEMA_VERSION } from '@shared/constants'
import type { DerivationOutcome, DerivationRefusal, StagingCommitOutcome } from '@shared/types'
import { verifyEvidencePackage } from '@shared/verify/evidencePackage'
import * as verify from '@shared/verify'
import type { ExifReading } from '../../../../src/packages/image-exif/types'
import { fakeExifFork } from '../../../helpers/inProcessExifReader'
import { HAS_JQ } from '../../../helpers/jq'
import {
  jpegWith,
  makeExif,
  PHOTO,
  pngWith,
  TAG,
  tiffWith,
  webpWith,
  type ExifTables
} from '../../../helpers/makeExif'
import { sha256 } from '../../../helpers/makePdf'
import { HAS_OPENSSL } from '../../../helpers/openssl'
import { HAS_VERIFIER_BINARY, VERIFIER_BINARY_PATH } from '../../../helpers/verifierBinary'
import { runVerifyScript } from '../../../helpers/verifyScript'

vi.mock('@shared/verify', { spy: true })
vi.setConfig({ testTimeout: 60_000 })

const IMAGE = jpegWith(makeExif(PHOTO))

// The known answer (ADR-0004): the exact bytes of the file, written out by hand, and their SHA-256.
const EXIF = `{
  "format": "birdbrain-exif",
  "formatVersion": 1,
  "fields": {
    "Make": "Acme",
    "Model": "Model One",
    "DateTimeOriginal": "2024:05:01 10:20:30",
    "OffsetTimeOriginal": "+02:00",
    "GPSLatitudeRef": "N",
    "GPSLatitude": [
      [
        51,
        1
      ],
      [
        28,
        1
      ],
      [
        4012,
        100
      ]
    ],
    "GPSLongitudeRef": "W",
    "GPSLongitude": [
      [
        0,
        1
      ],
      [
        0,
        1
      ],
      [
        531,
        100
      ]
    ]
  }
}
`
const EXIF_SHA256 = 'fc05a123748028cc73a2b7ef08e8a62905d31af976444df6c32d0193d98c61ac'

const PARAMETERS = {
  exifReaderVersion: '2.0.3',
  formatVersion: 1,
  accuracy: 'not-checked',
  completeness: 'not-established',
  fieldsRead:
    'Make, Model, DateTimeOriginal, OffsetTimeOriginal, GPSLatitudeRef, GPSLatitude, GPSLongitudeRef, GPSLongitude',
  leavesOut:
    'every other EXIF field, the same fields in any other table (such as one for a thumbnail) or EXIF block or TIFF page, text after a null byte, XMP, IPTC',
  encoding: 'UTF-8'
}

const RECORDED: DerivationOutcome[] = [{ derivation: 'exif', status: 'recorded' }]
const refused = (reason: DerivationRefusal): DerivationOutcome[] => [
  { derivation: 'exif', status: 'not-recorded', reason }
]

describe('recordExifDerivations (#47)', () => {
  let tempDir: string
  let storageRoot: string
  let caseId: string
  let reader: ExifReader

  async function commit(files: Buffer[] = [IMAGE], name = 'a.jpg') {
    const sources = files.map((bytes, i) => {
      const source = join(tempDir, `${i}-${name}`)
      writeFileSync(source, bytes)
      return source
    })
    const pooled = await uploadToStaging(caseId, sources)
    const { outcomes } = await commitStagedFiles(
      caseId,
      pooled.map(({ id }) => id)
    )
    return outcomes
  }

  const idOf = (outcome: StagingCommitOutcome): string => {
    if (outcome.status !== 'committed') throw new Error(`not committed: ${outcome.status}`)
    return outcome.exhibitId
  }

  const derivationsOf = async (
    outcomes: StagingCommitOutcome[],
    by: ExifReader | undefined = reader
  ): Promise<DerivationOutcome[] | undefined> => {
    const [outcome] = await recordExifDerivations(caseId, outcomes, by)
    return outcome.status === 'committed' ? outcome.derivations : undefined
  }

  const caseDir = (): string => join(storageRoot, caseId)
  const entries = (type?: string): Record<string, unknown>[] =>
    readManifestSnapshot(caseDir()).entries.filter((entry) => !type || entry.type === type)
  const stored = (path: string): string => join(storageRoot, path)

  // The image stays committed: its row, file and entry are there, and nothing else is.
  function expectOnlyTheImage(id: string): void {
    expect(entries().map(({ type }) => type)).toEqual(['exhibit'])
    expect(verifyManifestChain(caseDir()).valid).toBe(true)
    expect(listDerivedFilesForCase(caseId)).toEqual([])
    const { path } = getExhibit(id)!
    expect(readdirSync(dirname(stored(path!)))).toEqual([expect.stringContaining(id)])
  }

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-exif-derivations-'))
    storageRoot = join(tempDir, 'captures')
    mkdirSync(storageRoot)
    initStorage(storageRoot)
    await initDatabase(':memory:')
    initSettings(tempDir)
    updateSettings({ operatorName: 'Test Operator', operatorRole: '', operatorOrganization: '' })
    resetInstallationId()
    initInstallationId(tempDir)
    caseId = createCase({ name: 'Images' }).id
    ensureCaseDir(caseId)
    initManifest(caseDir())
    reader = createExifReader({ entryPath: 'x', fork: fakeExifFork().fork })
  })

  afterEach(() => {
    closeDatabase()
    resetInstallationId()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('known answer: signs what a committed photo states, byte for byte', async () => {
    const outcomes = await commit()
    const id = idOf(outcomes[0])
    expect(await derivationsOf(outcomes)).toEqual(RECORDED)

    const [exhibit, exif, ...more] = entries()
    expect(more).toEqual([])
    expect(exhibit).toMatchObject({ type: 'exhibit', exhibitId: id, contentHash: sha256(IMAGE) })
    expect(exif).toMatchObject({
      schemaVersion: 3,
      type: 'derivation',
      caseId,
      parentExhibitId: id,
      parentContentHash: sha256(IMAGE),
      derivation: 'exif',
      derivationToolVersion: resolveToolVersion(),
      outputHash: EXIF_SHA256,
      outputPath: join(dirname(exhibit.path as string), `${id}_exif.json`),
      operatorId: getInstallationId(),
      operatorName: 'Test Operator'
    })
    expect(exif.derivationParameters).toEqual(PARAMETERS)
    expect(MANIFEST_SCHEMA_VERSION).toBe(9)
    expect(verifyManifestChain(caseDir()).valid).toBe(true)
    expect(readFileSync(stored(exif.outputPath as string))).toEqual(Buffer.from(EXIF))
    expect(listDerivedFilesForCase(caseId)).toMatchObject([
      { exhibitId: id, derivation: 'exif', contentHash: EXIF_SHA256, manifestSeq: 1 }
    ])
  })

  it('puts the file in an Evidence Package that passes the app, the standalone verifier and verify.sh', async () => {
    const outcomes = await commit()
    const id = idOf(outcomes[0])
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
    const packaged = join(unpacked, 'images', `${id}_exif.json`)
    expect(readFileSync(packaged, 'utf-8')).toBe(EXIF)

    const verified = verifyEvidencePackage(unpacked)
    expect(verified.pass).toBe(true)
    // The other files of a Case without Timestamps all pass, so this one was checked.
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
      expect(run.stdout).toContain(`[PASS] derivation exif of ${id}`)
    }
    writeFileSync(packaged, EXIF.replace('Acme', 'Acne'))
    expect(verifyEvidencePackage(unpacked).pass).toBe(false)
    expect(script()).not.toBe(0)
    expect(standalone()?.status).not.toBe(0)
  })

  it('signs a date that does not exist and half a location as the file writes them', async () => {
    const photo = { [TAG.taken]: '0000:00:00 00:00:00' }
    const gps = {
      [TAG.latitudeRef]: 'N',
      [TAG.latitude]: [
        [0, 0],
        [0, 0],
        [0, 0]
      ] as [0, 0][]
    }
    expect(await derivationsOf(await commit([jpegWith(makeExif({ photo, gps }))]))).toEqual(
      RECORDED
    )
    const [{ outputPath }] = entries('derivation')
    const { fields } = JSON.parse(readFileSync(stored(outputPath as string), 'utf-8'))
    expect(fields).toEqual({
      DateTimeOriginal: '0000:00:00 00:00:00',
      GPSLatitudeRef: 'N',
      GPSLatitude: gps[TAG.latitude]
    })
  })

  it('names the page of a TIFF in the entry', async () => {
    const outcomes = await commit([tiffWith([{ image: {} }, PHOTO])], 'a.tif')
    expect(await derivationsOf(outcomes)).toEqual(RECORDED)
    expect(entries('derivation')[0]).toMatchObject({
      derivationParameters: { ...PARAMETERS, tiffPage: 2 },
      outputHash: EXIF_SHA256
    })
  })

  // `leavesOut` says that these fields are not taken from any other table, block or page.
  const other: ExifTables = {
    image: { [TAG.make]: 'Other', [TAG.model]: 'Two' },
    photo: { [TAG.taken]: '2020:01:01 00:00:00', [TAG.offset]: '-05:00' },
    gps: { ...PHOTO.gps, [TAG.latitudeRef]: 'S' }
  }
  const withThumbnail = tiffWith([PHOTO, other])
  it.each<[string, Buffer, object?]>([
    ['the thumbnail table of a JPEG', jpegWith(withThumbnail)],
    ['the thumbnail table of a PNG', pngWith(withThumbnail)],
    ['the thumbnail table of a WebP', webpWith(withThumbnail)],
    ['a later page of a TIFF', withThumbnail, { tiffPage: 1 }],
    [
      'the table for EXIF data, where no camera belongs',
      jpegWith(makeExif({ ...PHOTO, photo: { ...other.image, ...PHOTO.photo } }))
    ],
    [
      'the second EXIF block of a JPEG',
      // Without the 14 bytes of the first one's picture, which ends the search for a block.
      Buffer.concat([IMAGE.subarray(0, -14), jpegWith(makeExif(other)).subarray(2)])
    ]
  ])('signs the first values when others are in %s', async (_name, bytes, page = {}) => {
    expect(await derivationsOf(await commit([bytes]))).toEqual(RECORDED)
    expect(entries('derivation')).toMatchObject([
      { derivationParameters: { ...PARAMETERS, ...page }, outputHash: EXIF_SHA256 }
    ])
  })

  it.each([
    ['no EXIF data', jpegWith(null)],
    ['a format that has none', Buffer.from('GIF89a\0\0\0\0\0\0', 'latin1')],
    ['only another date', jpegWith(makeExif({ image: { [TAG.dateTime]: '2024:01:01 10:00:00' } }))],
    ['a blank camera name', jpegWith(makeExif({ image: { [TAG.make]: '  ' } }))]
  ])('commits an image with %s quietly', async (_name, bytes) => {
    const outcomes = await commit([bytes])
    expect(await recordExifDerivations(caseId, outcomes, reader)).toEqual(outcomes)
    expectOnlyTheImage(idOf(outcomes[0]))
  })

  // Two entries for the make: the second one's tag is that of the model.
  const twoMakes = (first: string, second: string): Buffer => {
    const made = makeExif({ image: { [TAG.make]: first, [TAG.model]: second } })
    made.writeUInt16LE(TAG.make, 8 + 2 + 12)
    return made
  }
  // The last of two links to GPS data leads to the empty table for EXIF data.
  const twoLocations = makeExif({ photo: {}, gps: PHOTO.gps })
  twoLocations.writeUInt16LE(TAG.gps, 8 + 2)
  const links = [18, 30].map((at) => twoLocations.readUInt32LE(at))
  twoLocations.writeUInt32LE(links[1], 18)
  twoLocations.writeUInt32LE(links[0], 30)

  const block = makeExif(PHOTO)
  const date = { [TAG.taken]: '2024:05:01 10:20:30' }
  const zone = { [TAG.offset]: '+09:00' }
  it.each<[string, Buffer, DerivationRefusal]>([
    ['EXIF data that is cut off', jpegWith(block.subarray(0, 30)), 'unreadable'],
    ['a file cut before its end', pngWith(null).subarray(0, -12), 'unreadable'],
    ['a location that is cut off', jpegWith(block.subarray(0, -1)), 'incomplete'],
    [
      'a table that is cut off',
      jpegWith(block.subarray(0, makeExif({ ...PHOTO, gps: undefined }).length + 30)),
      'incomplete'
    ],
    [
      'two dates taken',
      jpegWith(makeExif({ ...PHOTO, image: { [TAG.taken]: '2020:01:01 00:00:00' } })),
      'ambiguous'
    ],
    [
      'a date whose time zone is only in another table',
      jpegWith(makeExif({ image: zone, photo: date })),
      'ambiguous'
    ],
    [
      'a time zone whose date is only in another table',
      jpegWith(makeExif({ image: date, photo: zone })),
      'ambiguous'
    ],
    [
      'two time zones and no date, camera or location',
      jpegWith(makeExif({ image: zone, photo: { [TAG.offset]: '+02:00' } })),
      'ambiguous'
    ],
    ['a camera name and then a blank one', jpegWith(twoMakes('Acme Corp', '  ')), 'ambiguous'],
    ['a blank camera name and then another', jpegWith(twoMakes('  ', 'Acme Corp')), 'ambiguous'],
    ['the same in a TIFF', twoMakes('Acme Corp', '  '), 'ambiguous'],
    ['a location and then an empty table for one', jpegWith(twoLocations), 'ambiguous']
  ])('signs nothing for %s, and says why', async (_name, bytes, reason) => {
    const outcomes = await commit([bytes])
    expect(await derivationsOf(outcomes)).toEqual(refused(reason))
    expectOnlyTheImage(idOf(outcomes[0]))
  })

  // The later page is read from a copy with bytes 4 to 7 changed, and those are not the file's.
  it.each([false, true])('signs no value from the header of a TIFF, big-endian %s', async (big) => {
    const file = tiffWith([{ image: {} }, PHOTO], big)
    const entry = big ? [0, 2, 0, 5, 0, 0, 0, 3] : [2, 0, 5, 0, 3, 0, 0, 0]
    const at = file.indexOf(Buffer.from(entry)) + 8
    if (big) file.writeUInt32BE(4, at)
    else file.writeUInt32LE(4, at)
    const outcomes = await commit([file], 'a.tif')
    expect(await derivationsOf(outcomes)).toEqual(refused('incomplete'))
    expectOnlyTheImage(idOf(outcomes[0]))
  })

  // The two can differ: a page before the one read was damaged, for example.
  it('does not sign a partial reading whose fields are all there', async () => {
    const reading: ExifReading = {
      status: 'read',
      make: 'Acme',
      model: null,
      taken: null,
      location: null,
      partial: true,
      fields: { Make: 'Acme' },
      tiffPage: 2
    }
    expect(await derivationsOf(await commit(), { read: async () => reading })).toEqual(
      refused('incomplete')
    )
  })

  // The row is no authority on what the bytes should be.
  it('signs nothing for bytes the signed entry does not name, whatever the row says', async () => {
    const outcomes = await commit()
    const id = idOf(outcomes[0])
    const other = pngWith(block)
    writeFileSync(stored(getExhibit(id)!.path!), other)
    getDb().prepare('UPDATE exhibits SET content_hash = ? WHERE id = ?').run(sha256(other), id)
    expect(await derivationsOf(outcomes)).toEqual(refused('changed'))
    expectOnlyTheImage(id)
  })

  it('gives the reader the signed hash and path, and the 100 MB limit', async () => {
    const outcomes = await commit()
    const { path } = getExhibit(idOf(outcomes[0]))!
    const read = vi.fn<ExifReader['read']>(async () => ({ status: 'crashed' }))
    await derivationsOf(outcomes, { read })
    expect(read.mock.calls).toEqual([
      [{ absolutePath: stored(path!), contentHash: sha256(IMAGE), maxFileBytes: 100 * 1024 * 1024 }]
    ])
  })

  it.each<[Awaited<ReturnType<ExifReader['read']>>]>([
    [{ status: 'too-large', size: 2, limit: 1 }],
    [{ status: 'timeout', seconds: 30 }],
    [{ status: 'crashed' }]
  ])('leaves the image committed and says why: %o', async (answer) => {
    const outcomes = await commit()
    expect(await derivationsOf(outcomes, { read: async () => answer })).toEqual(
      refused(answer.status as 'crashed')
    )
    expectOnlyTheImage(idOf(outcomes[0]))
  })

  it('leaves the image committed when the read rejects, and when there is no reader', async () => {
    const outcomes = await commit()
    const id = idOf(outcomes[0])
    const logged = vi.spyOn(logger, 'error').mockReturnValue('')
    const rejecting: ExifReader = { read: () => Promise.reject(new Error('stopped')) }
    expect(await derivationsOf(outcomes, rejecting)).toEqual(refused('failed'))
    expect(logged.mock.calls.map(([, code]) => code)).toEqual(['exhibits.derivation_failed'])
    logged.mockRestore()
    expect(await recordExifDerivations(caseId, outcomes, undefined)).toMatchObject([
      { status: 'committed', derivations: refused('failed') }
    ])
    expectOnlyTheImage(id)
    rmSync(stored(getExhibit(id)!.path!))
    expect(await derivationsOf(outcomes)).toEqual(refused('missing'))
  })

  it('leaves the image committed when the file cannot be written', async () => {
    const outcomes = await commit()
    const folder = dirname(stored(getExhibit(idOf(outcomes[0]))!.path!))
    writeFileSync(join(folder, `${idOf(outcomes[0])}_exif.json`), 'someone else wrote this')
    expect(await derivationsOf(outcomes)).toEqual(refused('failed'))
    expect(entries('derivation')).toEqual([])
  })

  it('signs nothing for an image that another member committed', async () => {
    const outcomes = await commit()
    const id = idOf(outcomes[0])
    const read = vi.fn<ExifReader['read']>()
    getDb().prepare("UPDATE exhibits SET author_installation_id = 'peer' WHERE id = ?").run(id)
    expect(await derivationsOf(outcomes, { read })).toEqual(refused('exhibit-unconfirmed'))
    expect(read).not.toHaveBeenCalled()
    expectOnlyTheImage(id)
  })

  // An ordinary import keeps no author on the row, so only the signed entry tells whose it is.
  it('signs nothing for an image that a Case Archive brought from another installation', async () => {
    await commit()
    const archive = join(tempDir, 'case.birdbrain')
    await exportCaseArchive(caseId, archive)
    deleteCase(caseId)
    resetInstallationId()
    initInstallationId(mkdtempSync(join(tempDir, 'importer-')))
    caseId = (await importCaseArchive(archive)).newCaseId
    const [row] = listExhibits(caseId)
    expect(row).toMatchObject({ kind: 'image', authorInstallationId: null })
    expect(verifyManifestChain(caseDir()).valid).toBe(true)
    const read = vi.fn<ExifReader['read']>()
    const committed: StagingCommitOutcome[] = [
      { stagingId: 's', status: 'committed', exhibitId: row.id, exhibitNumber: 1 }
    ]
    expect(await derivationsOf(committed, { read })).toEqual(refused('exhibit-unconfirmed'))
    expect(read).not.toHaveBeenCalled()
    expect(entries('derivation')).toEqual([])
  })

  it('adds nothing to a commit of another kind of file, or to one that did not commit', async () => {
    const refusal: StagingCommitOutcome = { stagingId: 's', status: 'refused', reason: 'missing' }
    const [zip] = await commit([Buffer.from('PK\u0003\u0004')], 'a.zip')
    const read = vi.fn<ExifReader['read']>()
    expect(await recordExifDerivations(caseId, [refusal, zip], { read })).toEqual([refusal, zip])
    expect(read).not.toHaveBeenCalled()
  })

  it('answers for each image of a commit, and checks the chain no more often for many', async () => {
    const outcomes = await commit([IMAGE, jpegWith(null), jpegWith(block.subarray(0, 30)), IMAGE])
    const checks = vi.mocked(verify.verifyManifestChainText)
    checks.mockClear()
    expect(await recordExifDerivations(caseId, outcomes, reader)).toEqual([
      { ...outcomes[0], derivations: RECORDED },
      outcomes[1],
      { ...outcomes[2], derivations: refused('unreadable') },
      { ...outcomes[3], derivations: RECORDED }
    ])
    // Once to find what to read, and once more before signing.
    expect(checks).toHaveBeenCalledTimes(2)
    expect(entries('derivation').map(({ parentExhibitId }) => parentExhibitId)).toEqual([
      idOf(outcomes[0]),
      idOf(outcomes[3])
    ])
  })

  it('keeps the file from orphan cleanup, even with no database row', async () => {
    const outcomes = await commit()
    await derivationsOf(outcomes)
    const [{ outputPath }] = entries('derivation')
    getDb().prepare('DELETE FROM derived_files').run()
    const report = findOrphans()
    expect(report).toEqual({ dbOrphans: [], fileOrphans: [], unsettledCases: [] })
    const listed = { ...report, fileOrphans: [outputPath as string] }
    expect(cleanOrphans(listed).filesRemoved).toBe(0)
    expect(readFileSync(stored(outputPath as string), 'utf-8')).toBe(EXIF)
  })
})
