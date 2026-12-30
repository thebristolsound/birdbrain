import type { DerivationRefusal, StagingCommitOutcome } from '@shared/types'
import { NO_OPERATOR_NAME } from '@shared/constants'

// What a commit says of the PDFs whose text or metadata was not stored and signed (#1190).

const REASONS: Record<DerivationRefusal, string> = {
  'exhibit-unconfirmed': 'The Manifest could not confirm the committed file.',
  'already-recorded': 'A signed entry for it is there already.',
  operator_name_required: NO_OPERATOR_NAME,
  password: 'The reader needed a password.',
  damaged: 'The reader could not open the file as a PDF.',
  'too-large': 'The file is over the size the reader takes.',
  changed: 'The stored file did not have the SHA-256 that was signed.',
  missing: 'The stored file was not on disk.',
  timeout: 'The reader did not finish in time and was stopped.',
  crashed: 'The reader stopped before it was done.',
  'no-text': 'No text was read, as from a scan.',
  incomplete: 'The reader could not read all of it, so it was left unsigned.',
  unstorable: 'The text has characters that the stored file cannot keep.',
  failed: 'An error stopped it, and the log names it.'
}

const NAMES: Record<string, string> = { text: 'text', 'pdf-metadata': 'metadata' }

const NAMED = 3

export interface DerivationNotice {
  title: string
  description: string
  /** Whether anything but a PDF without text, as a scan, is behind it. */
  failed: boolean
}

function nameList(names: string[]): string {
  const more = names.length - NAMED
  return `${names.slice(0, NAMED).join(', ')}${more > 0 ? ` and ${more} more` : ''}`
}

/** One notice for the whole commit, or null when nothing is missing. */
export function derivationNotice(
  outcomes: StagingCommitOutcome[],
  nameOf: (ids: { stagingId: string; exhibitId: string }) => string | undefined
): DerivationNotice | null {
  const lacking = outcomes.flatMap((outcome) => {
    if (outcome.status !== 'committed') return []
    const missing = (outcome.derivations ?? []).filter((d) => d.status === 'not-recorded')
    return missing.length > 0 ? [{ name: nameOf(outcome) ?? 'the PDF', missing }] : []
  })
  if (lacking.length === 0) return null

  const byReason = new Map<DerivationRefusal, string[]>()
  for (const { name, missing } of lacking) {
    for (const reason of new Set(missing.map((d) => d.reason))) {
      byReason.set(reason, [...(byReason.get(reason) ?? []), name])
    }
  }
  const failed = [...byReason.keys()].some((reason) => reason !== 'no-text')
  if (lacking.length === 1) {
    const [{ name, missing }] = lacking
    const what = missing.map((d) => NAMES[d.derivation] ?? d.derivation).join(' and ')
    const why = [...byReason.keys()].map((reason) => REASONS[reason]).join(' ')
    return {
      title: `The ${what} of ${name} ${missing.length === 1 ? 'was' : 'were'} not recorded`,
      description: `${why} The PDF is committed.`,
      failed
    }
  }
  const why = [...byReason].map(([reason, names]) => `${nameList(names)}: ${REASONS[reason]}`)
  return {
    title: `Text or metadata of ${lacking.length} PDFs was not recorded`,
    description: `${why.join(' ')} The PDFs are committed.`,
    failed
  }
}
