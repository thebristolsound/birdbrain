import { createHash } from 'crypto'
import { readFileSync } from 'fs'
import { open, rm } from 'fs/promises'
import { basename, dirname, join } from 'path'
import { ManifestEntrySchema, type DerivationParameters } from '@shared/schemas'
import type { DerivationOutcome, DerivationRefusal } from '@shared/types'
import { defaultCaptureStore, type CaptureStore } from '@main/services/captureStore'
import { hasDerivation, insertDerivedFile } from '@main/services/db/derivedFileRepo'
import { getExhibit } from '@main/services/db/exhibitRepo'
import { getInstallationId } from '@main/services/installationId'
import { logger } from '@main/services/logger'
import { ident } from '@main/services/logSafe'
import {
  readCaseChains,
  readManifestSnapshot,
  withManifestEntry,
  withManifestSlot
} from '@main/services/manifest'
import { trimmedOperatorName } from '@main/services/operatorName'
import { resolveToolVersion } from '@main/services/toolVersion'

// The one recorder of a derivation at commit (#1190): it stores what was computed from an Exhibit
// this installation committed as a Derived File, and signs a `derivation` entry for it. The caller
// computes the bytes. "Committing the file anchors its records" in
// docs/specs/2026-11-28-osint-tool-adapter-design.md lists what a recorder has to hold.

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

/** What the signed `exhibit` entry of an Exhibit says of its file. */
export interface SignedExhibit {
  contentHash: string
  /** Relative to the storage root. */
  path: string
}

/**
 * The verified `exhibit` entry this installation signed for each of these Exhibits, by id. One that
 * has none is left out: the Case's Manifest does not verify, or the Exhibit is another member's or
 * came with an archive. Nothing here is taken from the database row but the place to look. The
 * chain is verified once, which takes longer the more entries it holds.
 */
export function signedExhibits(
  caseId: string,
  exhibitIds: string[],
  store: CaptureStore = defaultCaptureStore
): Map<string, SignedExhibit> {
  const signed = new Map<string, SignedExhibit>()
  const { entries, chain } = readCaseChains(store.caseDir(caseId)).own
  if (!chain.valid) return signed
  for (const exhibitId of exhibitIds) {
    const row = getExhibit(exhibitId)
    if (!row || row.authorInstallationId !== null || row.manifestSeq === null) continue
    const parsed = ManifestEntrySchema.safeParse(entries[row.manifestSeq])
    if (!parsed.success || parsed.data.type !== 'exhibit') continue
    const entry = parsed.data
    if (
      entry.exhibitId !== exhibitId ||
      entry.caseId !== caseId ||
      entry.operatorId !== getInstallationId()
    ) {
      continue
    }
    signed.set(exhibitId, { contentHash: entry.contentHash, path: entry.path })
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
  // An entry can stand without its row, as a crash between the two leaves it.
  const isSigned = (names: (entry: Record<string, unknown>) => boolean): boolean =>
    readManifestSnapshot(caseDir).entries.some((e) => e.type === 'derivation' && names(e))
  if (
    hasDerivation(exhibitId, derivation) ||
    isSigned((e) => e.parentExhibitId === exhibitId && e.derivation === derivation)
  ) {
    return refuse('already-recorded')
  }

  const target = store.resolveAbsolute(outputPath)
  // Fails when the name is taken, so what is removed below is only ever this call's own file.
  const handle = await open(target, 'wx')
  try {
    try {
      await handle.writeFile(bytes)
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
        parentExhibitId: exhibitId,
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
 */
export async function recordDerivations(
  caseId: string,
  parents: DerivedFrom[],
  store: CaptureStore = defaultCaptureStore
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
        store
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
