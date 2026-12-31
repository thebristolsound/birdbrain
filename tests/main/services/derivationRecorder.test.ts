import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { ensureCaseDir, initStorage } from '@main/services/storage'
import { closeDatabase, getDb, initDatabase } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { listDerivedFilesForCase } from '@main/services/db/derivedFileRepo'
import { getExhibit } from '@main/services/db/exhibitRepo'
import {
  recordDerivations,
  signedExhibits,
  type DerivedOutput
} from '@main/services/derivationRecorder'
import { commitStagedFiles, uploadToStaging } from '@main/services/staging'
import {
  appendManifestEntry,
  initManifest,
  readManifestSnapshot,
  verifyManifestChain,
  withManifestSlot
} from '@main/services/manifest'
import {
  getInstallationId,
  initInstallationId,
  resetInstallationId
} from '@main/services/installationId'
import { logger } from '@main/services/logger'
import { initSettings, updateSettings } from '@main/services/settings'
import { sha256 } from '../../helpers/makePdf'

const disk = vi.hoisted(() => ({
  truncateFails: false,
  synced: [] as string[],
  // Runs once the output is on disk and before it is signed.
  afterSync: undefined as undefined | ((path: string) => void)
}))

vi.mock('fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('fs')>()
  const truncateSync: typeof fs.truncateSync = (...args) => {
    if (disk.truncateFails) throw new Error('EIO')
    fs.truncateSync(...args)
  }
  return { ...fs, truncateSync }
})

vi.mock('fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('fs/promises')>()
  const open: typeof fs.open = async (...args) => {
    const handle = await fs.open(...args)
    const sync = handle.sync.bind(handle)
    handle.sync = async () => {
      await sync()
      disk.synced.push(String(args[0]))
      disk.afterSync?.(String(args[0]))
    }
    return handle
  }
  return { ...fs, open }
})

const FILE = Buffer.from('any file')

const output = (derivation: string, fileName = `${derivation}.txt`): DerivedOutput => ({
  derivation,
  fileName,
  bytes: Buffer.from(`${derivation} bytes`),
  parameters: { reader: '1.0', pages: 2 }
})

describe('recordDerivations (#1190)', () => {
  let tempDir: string
  let storageRoot: string
  let caseId: string
  let exhibitId: string
  let folder: string

  const caseDir = (): string => join(storageRoot, caseId)
  const manifest = (): string => readFileSync(join(caseDir(), 'manifest.jsonl'), 'utf-8')
  const inFolder = (): string[] => readdirSync(folder).sort()
  const record = async (outputs: DerivedOutput[], contentHash = sha256(FILE)) =>
    (await recordDerivations(caseId, [{ exhibitId, contentHash, outputs }]))[0]

  async function commit(): Promise<string> {
    const source = join(tempDir, 'a.bin')
    writeFileSync(source, FILE)
    const [pooled] = await uploadToStaging(caseId, [source])
    const { outcomes } = await commitStagedFiles(caseId, [pooled.id])
    if (outcomes[0].status !== 'committed') throw new Error('not committed')
    return outcomes[0].exhibitId
  }

  const refuseRow = (): unknown =>
    getDb().exec(
      `CREATE TRIGGER refuse BEFORE INSERT ON derived_files WHEN NEW.derivation = 'one'
       BEGIN SELECT RAISE(ABORT, 'refused'); END`
    )

  // Nothing but the committed file and its entry is left behind.
  function expectUntouched(before: string): void {
    expect(manifest()).toBe(before)
    expect(listDerivedFilesForCase(caseId)).toEqual([])
    expect(inFolder()).toEqual([`${exhibitId}.bin`])
  }

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-recorder-'))
    storageRoot = join(tempDir, 'captures')
    mkdirSync(storageRoot)
    initStorage(storageRoot)
    await initDatabase(':memory:')
    initSettings(tempDir)
    updateSettings({ operatorName: 'Test Operator' })
    resetInstallationId()
    initInstallationId(tempDir)
    caseId = createCase({ name: 'Files' }).id
    ensureCaseDir(caseId)
    initManifest(caseDir())
    exhibitId = await commit()
    folder = dirname(join(storageRoot, getExhibit(exhibitId)!.path!))
  })

  afterEach(() => {
    disk.truncateFails = false
    disk.synced = []
    disk.afterSync = undefined
    closeDatabase()
    resetInstallationId()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('stores each output beside the Exhibit and signs one entry for it, in order', async () => {
    expect(await record([output('one'), output('two')])).toEqual([
      { derivation: 'one', status: 'recorded' },
      { derivation: 'two', status: 'recorded' }
    ])
    const { entries } = readManifestSnapshot(caseDir())
    expect(entries.slice(1)).toMatchObject(
      ['one', 'two'].map((derivation) => ({
        type: 'derivation',
        parentExhibitId: exhibitId,
        parentContentHash: sha256(FILE),
        derivation,
        derivationParameters: { reader: '1.0', pages: 2 },
        outputHash: sha256(Buffer.from(`${derivation} bytes`))
      }))
    )
    expect(readFileSync(join(folder, 'one.txt'), 'utf-8')).toBe('one bytes')
    expect(verifyManifestChain(caseDir()).valid).toBe(true)
  })

  it('has the output kept through a power loss before it signs the entry', async () => {
    disk.synced = []
    const signed: number[] = []
    disk.afterSync = () => signed.push(readManifestSnapshot(caseDir()).entries.length)
    await record([output('one')])
    const expected = [join(folder, 'one.txt'), ...(process.platform === 'win32' ? [] : [folder])]
    expect(disk.synced).toEqual(expected)
    expect(signed).toEqual(expected.map(() => 1))
  })

  // An orphan cleanup, or a delete of the Case, does not wait for this Case's turn.
  it.each<[string, (file: string) => unknown]>([
    ['the output changes', (file) => writeFileSync(file, 'other bytes')],
    ['the output is deleted', (file) => rmSync(file)],
    ['the Exhibit is deleted', () => getDb().prepare('DELETE FROM exhibits').run()]
  ])('signs nothing when %s before the entry is written', async (_name, change) => {
    const before = manifest()
    const logged = vi.spyOn(logger, 'error').mockReturnValue('')
    disk.afterSync = (path) => path.endsWith('one.txt') && change(path)
    // An entry that was written could not be taken back.
    disk.truncateFails = true
    expect(await record([output('one')])).toEqual([
      { derivation: 'one', status: 'not-recorded', reason: 'failed' }
    ])
    expectUntouched(before)
    expect(logged.mock.calls.map(([, code]) => code)).toEqual(['exhibits.derivation_failed'])
    logged.mockRestore()
  })

  // As a crash between the entry and its row leaves it.
  it('puts back the lost rows of an Exhibit, and signs nothing for them', async () => {
    await record([output('one'), output('two')])
    const rows = listDerivedFilesForCase(caseId).map((row) => ({ ...row, id: '' }))
    const before = manifest()
    getDb().prepare('DELETE FROM derived_files').run()
    expect(await record([output('one')])).toEqual([{ derivation: 'one', status: 'recorded' }])
    expect(await record([output('two')])).toMatchObject([{ reason: 'already-recorded' }])
    expect(listDerivedFilesForCase(caseId).map((row) => ({ ...row, id: '' }))).toEqual(rows)
    expect(manifest()).toBe(before)
  })

  it('refuses a second record of a derivation, and one without its row or file too', async () => {
    await record([output('one')])
    const before = manifest()
    const refusal = [{ derivation: 'one', status: 'not-recorded', reason: 'already-recorded' }]
    expect(await record([output('one', 'other.txt')])).toEqual(refusal)
    // As a crash between the entry and its row would leave it.
    getDb().prepare('DELETE FROM derived_files').run()
    rmSync(join(folder, 'one.txt'))
    expect(await record([output('one')])).toEqual(refusal)
    expect(await record([output('one', 'other.txt')])).toEqual(refusal)
    expect(manifest()).toBe(before)
    expect(inFolder()).toEqual([`${exhibitId}.bin`])
  })

  it('records nothing when the bytes read were not the ones the signed entry names', async () => {
    const before = manifest()
    expect(await record([output('one')], sha256(Buffer.from('other')))).toEqual([
      { derivation: 'one', status: 'not-recorded', reason: 'exhibit-unconfirmed' }
    ])
    expectUntouched(before)
  })

  it('answers for each of several Exhibits, and one refused does not stop the rest', async () => {
    const [second, third] = [await commit(), await commit()]
    const from = (id: string, contentHash = sha256(FILE)) => ({
      exhibitId: id,
      contentHash,
      outputs: [output('one', `${id}_one.txt`)]
    })
    const recorded = [{ derivation: 'one', status: 'recorded' }]
    expect(
      await recordDerivations(caseId, [
        from(exhibitId),
        from(second, sha256(Buffer.from('other'))),
        from(third)
      ])
    ).toEqual([
      recorded,
      [{ derivation: 'one', status: 'not-recorded', reason: 'exhibit-unconfirmed' }],
      recorded
    ])
    const signed = readManifestSnapshot(caseDir()).entries.filter((e) => e.type === 'derivation')
    expect(signed.map((e) => e.parentExhibitId)).toEqual([exhibitId, third])
    expect(verifyManifestChain(caseDir()).valid).toBe(true)
  })

  it('records nothing without an operator name', async () => {
    updateSettings({ operatorName: ' ' })
    const before = manifest()
    expect(await record([output('one')])).toEqual([
      { derivation: 'one', status: 'not-recorded', reason: 'operator_name_required' }
    ])
    expectUntouched(before)
  })

  it('takes the entry back off the chain and the file away when the row fails', async () => {
    refuseRow()
    const before = manifest()
    expect(await record([output('one')])).toEqual([
      { derivation: 'one', status: 'not-recorded', reason: 'failed' }
    ])
    expectUntouched(before)
    // One that fails does not stop the ones after it.
    expect(await record([output('one'), output('two')])).toMatchObject([
      { status: 'not-recorded' },
      { status: 'recorded' }
    ])
    expect(verifyManifestChain(caseDir()).valid).toBe(true)
  })

  // As a crash before the entry leaves it.
  it.each([
    ['whole', 'one bytes'],
    ['cut short', 'one by'],
    ['of the same length', 'one BYTES']
  ])('records over what a stopped recording left, %s', async (_name, left) => {
    writeFileSync(join(folder, 'one.txt'), left)
    disk.synced = []
    expect(await record([output('one')])).toEqual([{ derivation: 'one', status: 'recorded' }])
    expect(disk.synced[0]).toBe(join(folder, 'one.txt'))
    expect(readFileSync(join(folder, 'one.txt'), 'utf-8')).toBe('one bytes')
    expect(inFolder()).toEqual([`${exhibitId}.bin`, 'one.txt'].sort())
    expect(readManifestSnapshot(caseDir()).entries.at(-1)).toMatchObject({
      derivation: 'one',
      outputHash: sha256(Buffer.from('one bytes'))
    })
  })

  it.each<[string, () => unknown]>([
    [
      'a row records',
      () =>
        getDb()
          .prepare('UPDATE exhibits SET path = ?')
          .run(join(caseId, 'attachments', 'one.txt'))
    ],
    [
      'an entry signs',
      () => {
        appendManifestEntry(caseDir(), {
          type: 'derivation',
          caseId,
          parentExhibitId: 'another',
          parentContentHash: 'a'.repeat(64),
          derivation: 'one',
          derivationToolVersion: '0.1.0',
          outputHash: 'b'.repeat(64),
          outputPath: join(caseId, 'attachments', 'one.txt'),
          timestamp: '2026-04-05T12:00:00.000Z',
          operatorId: getInstallationId(),
          operatorName: 'Test Operator',
          toolVersion: '0.1.0'
        })
      }
    ],
    [
      'an entry could have signed that the Manifest lost',
      () =>
        getDb()
          .prepare(
            `INSERT INTO derived_files
               (id, exhibit_id, derivation, tool_version, content_hash, path, created_at, manifest_seq)
             VALUES ('x', ?, 'lost', '1', 'c', 'nowhere', '2026', 9)`
          )
          .run(exhibitId)
    ]
  ])('leaves a file of that name alone when %s', async (_name, claim) => {
    const left = join(folder, 'one.txt')
    writeFileSync(left, 'someone else wrote this')
    claim()
    const before = manifest()
    expect(await record([output('one')])).toMatchObject([{ reason: 'failed' }])
    expect(manifest()).toBe(before)
    expect(readFileSync(left, 'utf-8')).toBe('someone else wrote this')
  })

  it('refuses a folder with the name, and leaves it', async () => {
    mkdirSync(join(folder, 'one.txt'))
    expect(await record([output('one')])).toMatchObject([{ reason: 'failed' }])
    expect(existsSync(join(folder, 'one.txt'))).toBe(true)
  })

  it('takes a file name and no path', async () => {
    const before = manifest()
    expect(await record([output('one', '../one.txt')])).toMatchObject([{ reason: 'failed' }])
    expect(existsSync(join(folder, '..', 'one.txt'))).toBe(false)
    expectUntouched(before)
  })

  it('waits for its turn on the Case, and then looks at the Exhibit again', async () => {
    let release = (): void => {}
    const held = withManifestSlot(caseDir(), () => new Promise<void>((done) => (release = done)))
    const recording = record([output('one')])
    await Promise.resolve()
    getDb().prepare('DELETE FROM exhibits WHERE id = ?').run(exhibitId)
    const before = manifest()
    release()
    await held
    expect(await recording).toMatchObject([{ reason: 'exhibit-unconfirmed' }])
    expectUntouched(before)
  })

  it('keeps the file when its entry could not be taken back off the chain', async () => {
    refuseRow()
    disk.truncateFails = true
    expect(await record([output('one')])).toMatchObject([{ reason: 'failed' }])
    expect(readManifestSnapshot(caseDir()).entries.at(-1)).toMatchObject({ derivation: 'one' })
    expect(readFileSync(join(folder, 'one.txt'), 'utf-8')).toBe('one bytes')
  })

  describe('signedExhibits', () => {
    const signedExhibit = () => signedExhibits(caseId, [exhibitId]).get(exhibitId)

    it('gives the hash and path of the signed entry, not those of the row', () => {
      const { path } = getExhibit(exhibitId)!
      getDb().prepare("UPDATE exhibits SET content_hash = 'x', path = 'y'").run()
      expect(signedExhibit()).toEqual({
        signedId: exhibitId,
        signerId: getInstallationId(),
        contentHash: sha256(FILE),
        sizeBytes: FILE.length,
        path
      })
    })

    it.each([
      ['an unknown Exhibit', "UPDATE exhibits SET id = 'other'"],
      ['another member', "UPDATE exhibits SET author_installation_id = 'peer'"],
      ['a row that names no entry', 'UPDATE exhibits SET manifest_seq = NULL'],
      ['a row that names no line', 'UPDATE exhibits SET manifest_seq = 7']
    ])('gives nothing for %s', (_name, change) => {
      getDb().prepare(change).run()
      expect(signedExhibit()).toBeUndefined()
    })

    // Each entry verifies, and the row points at it.
    it.each<[string, Partial<{ exhibitId: string; caseId: string; operatorId: string }>]>([
      ['of another Exhibit', { exhibitId: 'other' }],
      ['of another Case', { caseId: 'other' }],
      ['another installation signed', { operatorId: 'other' }]
    ])('gives nothing for an entry %s', (_name, change) => {
      const append = (entry: object): number =>
        appendManifestEntry(caseDir(), {
          type: 'exhibit',
          exhibitId,
          caseId,
          kind: 'attachment',
          origin: 'manual-upload',
          name: 'a.bin',
          exhibitNumber: 1,
          path: getExhibit(exhibitId)!.path!,
          contentHash: sha256(FILE),
          sizeBytes: FILE.length,
          timestamp: '2026-04-05T12:00:00.000Z',
          operatorId: getInstallationId(),
          operatorName: 'Test Operator',
          toolVersion: '0.1.0',
          ...entry
        }).index
      const pointAt = (index: number): unknown =>
        getDb().prepare('UPDATE exhibits SET manifest_seq = ?').run(index)
      pointAt(append({}))
      expect(signedExhibit()).toBeDefined()
      pointAt(append(change))
      expect(signedExhibit()).toBeUndefined()
      // No import brought this entry, so accepting imported Exhibits does not accept it either.
      expect(signedExhibits(caseId, [exhibitId], undefined, { imported: true }).size).toBe(0)
    })

    it('gives nothing on a chain that does not verify', () => {
      writeFileSync(
        join(caseDir(), 'manifest.jsonl'),
        manifest().replace('Test Operator', 'Someone')
      )
      expect(signedExhibit()).toBeUndefined()
    })
  })
})
