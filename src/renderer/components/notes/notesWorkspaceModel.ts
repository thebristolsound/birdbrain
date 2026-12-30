import type { JSONContent } from '@tiptap/core'
import type { Node as PMNode } from '@tiptap/pm/model'
import type { CaptureDeletion, Note } from '@shared/types'
import {
  extractNoteMentions,
  noteDocToText,
  MENTION_TARGET_TYPES,
  type NoteMention,
  type MentionTargetType
} from '@shared/noteDoc'
import { mentionedNote, noteLabel } from '@renderer/components/notes/mention/mentionModel'

// What names a row of the Notes list: the note's id, marked for a pin's own copy, beside which a
// Note of another author can hold the same id.
export const copyRowKey = (pinId: string): string => `copy:${pinId}`
export const rowKey = (note: Note): string => (note.pin?.copy ? copyRowKey(note.id) : note.id)

/** Another member's note, or a pin's own copy: only its author can change it (#2540, #2771). */
export const isReadOnlyNote = (note: Pick<Note, 'author' | 'pin'>): boolean =>
  note.author !== undefined || note.pin?.readOnly === true

export type NoteSort = 'newest' | 'oldest' | 'title'
export type NoteDateFilter = 'all' | 'today' | '7days'
// Every note, or only the Notes behind pins (#2540).
export type NoteKindFilter = 'all' | 'pins'

export function noteMentions(bodyDoc?: string): NoteMention[] {
  if (!bodyDoc) return []
  try {
    return extractNoteMentions(bodyDoc)
  } catch {
    return []
  }
}

/**
 * The mentions in a live editor document, walked in place: the workspace's
 * context rail reads this on every transaction, so it must not serialize.
 */
export function editorMentions(doc: PMNode): NoteMention[] {
  const mentions: NoteMention[] = []
  doc.descendants((node) => {
    if (node.type.name !== 'mention') return true
    mentions.push({
      targetType: node.attrs.targetType as MentionTargetType,
      targetId: node.attrs.targetId as string,
      label: typeof node.attrs.label === 'string' ? node.attrs.label : ''
    })
    return false
  })
  return mentions
}

export function usedNoteTags(notes: Note[]): NoteMention[] {
  const tags = new Map<string, NoteMention>()
  notes.forEach((note) =>
    noteMentions(note.bodyDoc).forEach((mention) => {
      if (mention.targetType === 'tag') tags.set(mention.targetId, mention)
    })
  )
  return [...tags.values()].sort((a, b) => a.label.localeCompare(b.label))
}

export function filterNotes(
  notes: Note[],
  sort: NoteSort,
  tagId: string,
  date: NoteDateFilter,
  now = Date.now(),
  kind: NoteKindFilter = 'all'
): Note[] {
  const maxAge = date === 'today' ? 86400000 : date === '7days' ? 604800000 : Infinity
  return notes
    .filter(
      (note) =>
        (kind === 'all' || note.pin !== undefined) &&
        now - Date.parse(note.createdAt) < maxAge &&
        (!tagId ||
          noteMentions(note.bodyDoc).some((m) => m.targetType === 'tag' && m.targetId === tagId))
    )
    .sort((a, b) =>
      sort === 'title'
        ? noteLabel(a, '').localeCompare(noteLabel(b, ''))
        : (sort === 'oldest' ? 1 : -1) * a.createdAt.localeCompare(b.createdAt)
    )
}

/**
 * What a note's link to its Capture points at: nothing, a Capture some Case
 * holds, one no Case holds, or not known yet. A note keeps its link to a
 * Capture deleted from a Shared Case as its author signed it (#1877), so the
 * screens show that link as a deleted Capture. Read through the Mention
 * resolver, over the same cached Capture list a Mention chip reads; a Capture
 * that list lacks is deleted only once `held` says no Case holds it, the rule
 * notes.md follows.
 */
export type NoteCaptureLink = 'none' | 'loading' | 'live' | 'deleted'

export type NoteCaptureHeld = 'loading' | 'held' | 'gone'

export function noteCaptureLink(
  note: Pick<Note, 'captureId'>,
  resolve: (type: MentionTargetType, id: string) => { status: 'loading' | 'resolved' | 'missing' },
  held: NoteCaptureHeld = 'loading'
): NoteCaptureLink {
  if (!note.captureId) return 'none'
  const { status } = resolve('capture', note.captureId)
  if (status !== 'missing') return status === 'resolved' ? 'live' : 'loading'
  return held === 'held' ? 'live' : held === 'gone' ? 'deleted' : 'loading'
}

export function noteSource(
  note: Note,
  link: NoteCaptureLink = note.captureId ? 'live' : 'none'
): string {
  if (link === 'deleted') return 'Deleted capture'
  if (!note.captureId || !note.sourceUrl) return 'No linked capture'
  try {
    return new URL(note.sourceUrl).host
  } catch {
    return note.sourceUrl
  }
}

export function noteAge(timestamp: string, now = Date.now()): string {
  const minutes = Math.max(0, Math.floor((now - Date.parse(timestamp)) / 60000))
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  return `${Math.floor(hours / 24)}d ago`
}

/** List snippets are text, so rich formatting cannot change their two-line height. */
export function noteSnippet(
  note: Note,
  resolve: (type: MentionTargetType, id: string) => { label: string | null }
): string {
  if (!note.bodyDoc) return note.body
  try {
    const doc = JSON.parse(note.bodyDoc) as JSONContent
    const visit = (node: JSONContent) => {
      if (
        node.type === 'mention' &&
        node.attrs &&
        MENTION_TARGET_TYPES.includes(node.attrs.targetType)
      ) {
        node.attrs.label =
          resolve(node.attrs.targetType, node.attrs.targetId).label || node.attrs.label
      }
      node.content?.forEach(visit)
    }
    visit(doc)
    return noteDocToText(doc)
  } catch {
    return note.body
  }
}

// The same absolute day the rest of the app prints, pinned to UTC so it reads the same on every
// machine.
const DELETION_DAY = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  timeZone: 'UTC'
})

/** The approved sentence for a Capture deleted from under a pin note it kept (#2540). */
export function captureDeletionText(deletion: CaptureDeletion | undefined): string {
  const day = deletion ? new Date(deletion.timestamp) : null
  if (!deletion?.operatorName || !day || Number.isNaN(day.getTime())) {
    return 'Capture deleted. The note is kept.'
  }
  return `${deletion.operatorName} deleted this Capture on ${DELETION_DAY.format(day)}. The note is kept.`
}

/** One line of the banner over a note: the pin note it is about, unless it is this note. */
export interface DeletedCaptureNotice {
  key: string
  mention: string | null
  text: string
}

/**
 * The deleted Captures a note has to say were deleted: its own, when it is a pin note whose
 * Capture was deleted, and that of each pin note it mentions whose Capture was deleted (#2540).
 */
export function deletedCaptureNotices(
  note: Note,
  mentions: NoteMention[],
  notes: Note[],
  deletions: CaptureDeletion[]
): DeletedCaptureNotice[] {
  const byCapture = new Map(deletions.map((d) => [d.captureId, d]))
  const notices: DeletedCaptureNotice[] = []
  if (note.pin?.captureDeleted) {
    notices.push({
      key: note.id,
      mention: null,
      text: captureDeletionText(byCapture.get(note.pin.captureId))
    })
  }
  const seen = new Set([note.id])
  for (const m of mentions) {
    if (m.targetType !== 'note' || seen.has(m.targetId)) continue
    seen.add(m.targetId)
    const target = mentionedNote(notes, m.targetId)
    if (!target?.pin?.captureDeleted) continue
    notices.push({
      key: target.id,
      mention: `@${noteLabel(target)}`,
      text: captureDeletionText(byCapture.get(target.pin.captureId))
    })
  }
  return notices
}
