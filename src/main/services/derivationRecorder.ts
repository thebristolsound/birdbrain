import { createHash } from 'crypto'
import { readFileSync } from 'fs'
import { lstat, open, readFile, rm } from 'fs/promises'
import { basename, dirname, join } from 'path'
import { ManifestEntrySchema, type DerivationParameters } from '@shared/schemas'
import type { DerivationOutcome, DerivationRefusal } from '@shared/types'
import { caseIdResolver, rowDescriber } from '@main/services/captureLifecycle'
import { defaultCaptureStore, type CaptureStore } from '@main/services/captureStore'
import { hasDerivation, insertDerivedFile, isRecordedPath } from '@main/services/db/derivedFileRepo'
import { getExhibit } from '@main/services/db/exhibitRepo'
import { logUnrecovered, restoreDerivedFiles } from '@main/services/derivedFileRecovery'
import { getInstallationId } from '@main/services/installationId'
import { logger } from '@main/services/logger'
import { ident } from '@main/services/logSafe'
import {
  readCaseChains,
  readManifestSnapshot,
  withManifestEntry,
  withManifestSlot,
  type CaseChains
} from '@main/services/manifest'
import { trimmedOperatorName } from '@main/services/operatorName'
import { signedFileLookup } from '@main/services/signedFiles'
import { resolveToolVersion } from '@main/services/toolVersion'
import { inCasePath } from '../../packages/evidence-package-layout/index'

// The one recorder of a derivation, at a commit or when the Operator asks (#1190, #2299): it stores
// what was computed from an Exhibit as a Derived File, and signs a `derivation` entry for it. The
// Exhibit is one this installation committed or, when the caller allows it, one that a Case Archive
// brought into this Case. The caller computes the bytes. "Committing the file anchors its records"
// in docs/specs/2026-11-28-osint-tool-adapter-design.md lists what a recorder has to hold.

export interface DerivedOutput {
  /** The Derivation's name, as the signed entry gives it. */
  derivation: string
  /**
   * The file's name, beside the Exhibit's own. An Evidence Package places a Derived File by its
   * name alone, so it must be one no other file of the Case has.
   */
  fileName: string
  bytes: Buffer
  /** What determined the bytes, for a reader of the signed entry. */
  parameters: DerivationParameters
}

/** What the signed `exhibit` entry of an Exhibit says of it. */
export interface SignedExhibit {
  /** The id a `derivation` entry names the Exhibit by, which an import can have renamed here. */
  signedId: string
  /** The installation that signed the entry. */
  signerId: string
  contentHash: string
  sizeBytes: number
  /** Relative to the storage root. */
  path: string
}

/** Which Exhibits may be the parent of a new entry. */
export interface ParentScope {
  /**
   * Accept one that a Case Archive brought into this Case, too: its entry is on this Case's own
   * chain, before the `import` entry that names who signed it.
   */
  imported?: boolean
}

// Who signed a line of this Case's own chain: the installation the next `import` entry took the
// chain from, or this one when none follows.
function signerAt(chains: CaseChains, index: number): string {
  const imported = chains.own.imports.find((entry) => entry.index > index)
  return imported?.sourceInstallationId ?? getInstallationId()
}

/**
 * The verified `exhibit` entry on this Case's own chain for each of these Exhibits, by id: one this
 * installation signed or, when `scope` accepts those, one that came with a Case Archive, whoever
 * signed it. An Exhibit without such an entry is left out, as is another member's, and so are all
 * of them when the chain does not verify. Nothing here is taken from the database row but the place
 * to look. The chain is verified once, which takes longer the more entries it holds.
 */
export function signedExhibits(
  caseId: string,
  exhibitIds: string[],
  store: CaptureStore = defaultCaptureStore,
  scope: ParentScope = {},
  chains: CaseChains = readCaseChains(store.caseDir(caseId))
): Map<string, SignedExhibit> {
  const signed = new Map<string, SignedExhibit>()
  const { entries, chain } = chains.own
  if (!chain.valid) return signed
  const describes = rowDescriber(store.caseDir(caseId), chains.own)
  const confirmed = caseIdResolver(store.caseDir(caseId), chains)
  for (const exhibitId of exhibitIds) {
    const row = getExhibit(exhibitId)
    if (!row || row.authorInstallationId !== null || row.manifestSeq === null) continue
    const parsed = ManifestEntrySchema.safeParse(entries[row.manifestSeq])
    if (!parsed.success || parsed.data.type !== 'exhibit') continue
    const entry = parsed.data
    const own =
      entry.exhibitId === exhibitId &&
      entry.caseId === caseId &&
      entry.operatorId === getInstallationId()
    const signerId = signerAt(chains, row.manifestSeq)
    const imported = (): boolean =>
      scope.imported === true &&
      row.caseId === caseId &&
      entry.operatorId === signerId &&
      describes({ caseId: entry.caseId, rowId: entry.exhibitId }, row) &&
      confirmed(row) === entry.exhibitId
    if (!own && !imported()) continue
    signed.set(exhibitId, {
      signedId: entry.exhibitId,
      signerId: own ? getInstallationId() : signerId,
      contentHash: entry.contentHash,
      sizeBytes: entry.sizeBytes,
      // The entry of an imported file keeps the source Case's id at the front.
      path: own ? entry.path : join(caseId, ...inCasePath(entry.path).split('/'))
    })
  }
  return signed
}

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')

// A file system that keeps no such record of a directory, as some network shares, answers so.
const NO_DIRECTORY_SYNC = new Set(['EINVAL', 'ENOTSUP', 'EOPNOTSUPP'])

// Asks the system to keep the new file's name through a power loss, as the design's table states
// for each platform. Windows takes no such request for a directory.
async function syncDirectory(path: string): Promise<void> {
  if (process.platform === 'win32') return
  const handle = await open(path, 'r')
  try {
    await handle.sync()
  } catch (err) {
    if (!NO_DIRECTORY_SYNC.has((err as NodeJS.ErrnoException).code ?? '')) throw err
  } finally {
    await handle.close()
  }
}

// Whether what a stopped recording left at the output's path is the whole output. Throws for
// anything there that is not a plain file, which no recording leaves.
async function isWholeLeftover(path: string, bytes: Buffer): Promise<boolean> {
  const found = await lstat(path)
  if (!found.isFile()) throw new Error('The name of the Derived File is not that of a file')
  return found.size === bytes.length && (await readFile(path)).equals(bytes)
}

interface Recording {
  caseId: string
  exhibitId: string
  exhibit: SignedExhibit
  operatorName: string
  store: CaptureStore
}

async function recordOne(recording: Recording, output: DerivedOutput): Promise<DerivationOutcome> {
  const { caseId, exhibitId, exhibit, operatorName, store } = recording
  const { derivation, fileName, bytes, parameters } = output
  if (fileName !== basename(fileName)) throw new Error('A Derived File name is not a file name')
  const refuse = (reason: DerivationRefusal): DerivationOutcome => ({
    derivation,
    status: 'not-recorded',
    reason
  })
  const caseDir = store.caseDir(caseId)
  const outputPath = join(dirname(exhibit.path), fileName)
  const inCase = inCasePath(outputPath)
  if (hasDerivation(exhibitId, derivation)) return refuse('already-recorded')
  const isSigned = (names: (entry: Record<string, unknown>) => boolean): boolean =>
    readManifestSnapshot(caseDir).entries.some((e) => e.type === 'derivation' && names(e))
  // An entry can stand without its row, as a crash between the two leaves it. It is a reading that
  // was recorded, so nothing is signed again: its row is put back when its file is still the one
  // it names.
  if (isSigned((e) => e.parentExhibitId === exhibit.signedId && e.derivation === derivation)) {
    const row = getExhibit(exhibitId)
    const { restored, lost } = row
      ? restoreDerivedFiles(caseId, [row], store)
      : { restored: [], lost: [] }
    for (const { exhibitId } of lost) logUnrecovered('warn', exhibitId)
    return restored.includes(inCase)
      ? { derivation, status: 'recorded' }
      : refuse('already-recorded')
  }

  const target = store.resolveAbsolute(outputPath)
  const taken = await lstat(target).then(
    () => true,
    (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return false
      throw err
    }
  )
  // A recording that stopped before its entry leaves a file that nothing names, and it is used
  // again. Any other file of this name stays, and so does one when no verified chain settles it.
  if (
    isSigned((e) => inCasePath(String(e.outputPath)) === inCase) ||
    isRecordedPath(outputPath) ||
    (taken && signedFileLookup(caseDir, caseId)(inCase) !== 'unsigned')
  ) {
    throw new Error('Another file of the Case has the name of the Derived File')
  }
  const whole = taken && (await isWholeLeftover(target, bytes))
  if (taken && !whole) await rm(target)
  // `wx` fails when the name is taken, so what is removed below is only ever this output. Windows
  // flushes a file only through a handle that may write to it.
  const handle = await open(target, whole ? 'r+' : 'wx')
  try {
    try {
      if (!whole) await handle.writeFile(bytes)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await syncDirectory(dirname(target))

    // From here to the row nothing else runs in this process: `withManifestEntry` appends, and
    // calls back, before it first waits. So the file and the Exhibit are looked at once more, as
    // an orphan cleanup or a delete of the Case does not wait for this Case's slot.
    const outputHash = sha256(bytes)
    if (sha256(readFileSync(target)) !== outputHash) {
      throw new Error('The stored Derived File does not have the bytes that were written')
    }
    if (!getExhibit(exhibitId)) throw new Error('The Exhibit was removed')
    const timestamp = new Date().toISOString()
    const toolVersion = resolveToolVersion()
    await withManifestEntry(
      caseDir,
      {
        type: 'derivation',
        caseId,
        parentExhibitId: exhibit.signedId,
        parentContentHash: exhibit.contentHash,
        derivation,
        derivationToolVersion: toolVersion,
        derivationParameters: parameters,
        outputHash,
        outputPath,
        timestamp,
        operatorId: getInstallationId(),
        operatorName,
        toolVersion
      },
      (appended) => {
        insertDerivedFile({
          exhibitId,
          derivation,
          toolVersion,
          contentHash: outputHash,
          path: outputPath,
          createdAt: timestamp,
          manifestSeq: appended.index
        })
      }
    )
  } catch (err) {
    // Unless the entry stands, because taking it back off the chain is what failed.
    if (!isSigned((e) => e.outputPath === outputPath)) await rm(target, { force: true })
    throw err
  }
  return { derivation, status: 'recorded' }
}

/** An Exhibit, and what was computed from it. */
export interface DerivedFrom {
  exhibitId: string
  /** The SHA-256 of the bytes the outputs were computed from. */
  contentHash: string
  outputs: DerivedOutput[]
}

/**
 * Stores each output beside its Exhibit and signs one `derivation` entry for it, in the order
 * given, and answers for each Exhibit in turn. When `contentHash` is not the one in an Exhibit's
 * verified entry, nothing is stored or signed for that Exhibit. The chain is verified once for all
 * of them. Never rejects. An output that fails says so, leaves no file and no entry, and does not
 * stop the ones after it.
 *
 * An output that an earlier call signed is not signed again. When only its database row was lost,
 * the row is put back and the output answers `recorded`.
 */
export async function recordDerivations(
  caseId: string,
  parents: DerivedFrom[],
  store: CaptureStore = defaultCaptureStore,
  scope: ParentScope = {}
): Promise<DerivationOutcome[][]> {
  const refuse = ({ outputs }: DerivedFrom, reason: DerivationRefusal): DerivationOutcome[] =>
    outputs.map(({ derivation }) => ({ derivation, status: 'not-recorded', reason }))
  const failed = (exhibitId: string, err: unknown): void => {
    logger.error('exhibits', 'exhibits.derivation_failed', { exhibitId: ident(exhibitId) }, err)
  }
  try {
    return await withManifestSlot(store.caseDir(caseId), async () => {
      const operatorName = trimmedOperatorName()
      if (!operatorName) return parents.map((from) => refuse(from, 'operator_name_required'))
      const signed = signedExhibits(
        caseId,
        parents.map(({ exhibitId }) => exhibitId),
        store,
        scope
      )
      const answers: DerivationOutcome[][] = []
      for (const from of parents) {
        const { exhibitId, contentHash, outputs } = from
        const exhibit = signed.get(exhibitId)
        if (exhibit?.contentHash !== contentHash) {
          answers.push(refuse(from, 'exhibit-unconfirmed'))
          continue
        }
        const recording = { caseId, exhibitId, exhibit, operatorName, store }
        const outcomes: DerivationOutcome[] = []
        for (const output of outputs) {
          try {
            outcomes.push(await recordOne(recording, output))
          } catch (err) {
            failed(exhibitId, err)
            const { derivation } = output
            outcomes.push({ derivation, status: 'not-recorded', reason: 'failed' })
          }
        }
        answers.push(outcomes)
      }
      return answers
    })
  } catch (err) {
    return parents.map((from) => {
      failed(from.exhibitId, err)
      return refuse(from, 'failed')
    })
  }
}
