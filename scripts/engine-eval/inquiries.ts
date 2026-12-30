/** The runs the evaluation asks of an engine (engine plan, E15), as the engine's own requests. */

import type { RunRequest } from '@shared/investigation'
import type { EvalVariant, NoteId, SubjectId } from './planted'

export type RunKey = 'I1' | 'I2' | 'I3' | 'I4' | 'N1' | 'N2'

/** The Subjects each run starts from, by seed id. */
export const STARTING_SUBJECTS: Record<RunKey, SubjectId[]> = {
  I1: ['calloway', 'sato', 'ferryman'],
  I2: ['article'],
  I3: ['vessel', 'company-agent', 'company-owner'],
  I4: ['hale'],
  N1: ['calloway'],
  N2: ['ferryman']
}
export const RUN_KEYS = Object.keys(STARTING_SUBJECTS) as RunKey[]

/**
 * The six requests for one built Case. The Subject ids in them are the seed's, since the build
 * stores no Subject. `notes` gives each Note's id and its body as stored.
 */
export function runRequests(
  variant: EvalVariant,
  built: { caseId: string; notes: Record<NoteId, { id: string; body: string }> }
): Record<RunKey, RunRequest> {
  const { caseId } = built
  const inquiry = (run: keyof EvalVariant['inquiries']): RunRequest => ({
    caseId,
    from: 'inquiry',
    inquiry: variant.inquiries[run],
    startingSubjectIds: STARTING_SUBJECTS[run]
  })
  const noteClaim = (run: 'N1' | 'N2', noteId: NoteId): RunRequest => {
    const { id, body } = built.notes[noteId]
    const { passage } = variant.notes[noteId]
    const start = passage ? body.indexOf(passage) : -1
    if (!passage || start === -1) throw new Error(`Note ${noteId} does not hold its passage`)
    return {
      caseId,
      from: 'note-claim',
      noteId: id,
      passage: { start, end: start + passage.length },
      subjectIds: STARTING_SUBJECTS[run]
    }
  }
  return {
    I1: inquiry('I1'),
    I2: inquiry('I2'),
    I3: inquiry('I3'),
    I4: inquiry('I4'),
    N1: noteClaim('N1', 'unsupported-claim'),
    N2: noteClaim('N2', 'withheld-quote')
  }
}
