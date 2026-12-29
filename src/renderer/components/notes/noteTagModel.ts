import type { NoteTag, NoteTagMember, Tag } from '@shared/types'
import type { RemoveTagFromNoteResult } from '@shared/ipc'

// What the tags in a note's header say and do (#2284), apart from drawing them.

const list = new Intl.ListFormat('en', { type: 'conjunction' })

// Two members the roster does not hold read as one 'another member'.
const nameMembers = (others: NoteTagMember[]): string[] => [
  ...new Set(others.map(({ name }) => name ?? 'another member'))
]

/** Who applied a tag, for its pill; null when this Operator alone did. */
export function appliedBy({ own, others }: Pick<NoteTag, 'own' | 'others'>): string | null {
  if (others.length === 0) return null
  return `Applied by ${list.format([...(own ? ['you'] : []), ...nameMembers(others)])}`
}

/** What a typed name means: a tag listed in the picker, a name for main to resolve, or nothing. */
export type TypedTag =
  | { do: 'nothing' }
  | { do: 'refuse'; tag: Tag }
  | { do: 'apply'; params: { tagId: string } | { name: string } }

/**
 * A name this Operator has on the note already is refused, also when another listed tag has it: that
 * one can still be picked. Main looks a name up among this installation's tags only, so a name that
 * one listed tag has is sent as that tag's id: by name, another member's tag would get a second one
 * beside it. Several tags of the name go by name: main takes this installation's own, and creates
 * one when none of them is. An exact spelling comes before one that differs in case, as in main.
 */
export function typedTag(typed: string, listed: Tag[], applied: Tag[]): TypedTag {
  const name = typed.trim()
  if (!name) return { do: 'nothing' }
  const exact = (tag: Tag) => tag.name === name
  const loose = (tag: Tag) => tag.name.toLowerCase() === name.toLowerCase()
  for (const same of [exact, loose]) {
    const held = applied.find(same)
    if (held) return { do: 'refuse', tag: held }
    const matches = listed.filter(same)
    if (matches.length === 1) return { do: 'apply', params: { tagId: matches[0].id } }
    if (matches.length > 1) return { do: 'apply', params: { name } }
  }
  return { do: 'apply', params: { name } }
}

export interface RemovalNotice {
  tone: 'success' | 'info'
  title: string
  description?: string
}

/** The notice after a removal. `captureName` names the Capture that keeps the tag. */
export function removalNotice(
  tagName: string,
  result: RemoveTagFromNoteResult,
  captureName: string
): RemovalNotice {
  const { removed, others, captureId, captureDeleted } = result
  if (!removed) {
    return { tone: 'info', title: `Your ${tagName} tag was already off this Note` }
  }
  if (others.length > 0) {
    const names = nameMembers(others)
    const they = names.length === 1 && others[0].name !== null ? names[0] : 'they'
    return {
      tone: 'info',
      title: `Removed your ${tagName} tag from this Note`,
      description: `The tag stays, because ${list.format(names)} applied it too. Only ${they} can remove theirs.`
    }
  }
  return {
    tone: 'success',
    title: `Removed ${tagName} from this Note`,
    description: captureId
      ? `${captureName} keeps the tag.`
      : captureDeleted
        ? 'Its Capture was deleted, so nothing else changed.'
        : undefined
  }
}

export const NOT_SAVED = 'Birdbrain could not save the change. Try again.'

/** What was deleted, when main refused the write of a note's tag for that; null for a failure. */
export function whatIsGone(err: unknown): string | null {
  const code = err instanceof Error && 'code' in err ? err.code : undefined
  if (code === 'NOTE_NOT_FOUND') return 'The Note was deleted.'
  if (code === 'TAG_NOT_FOUND') return 'The tag was deleted.'
  return null
}
