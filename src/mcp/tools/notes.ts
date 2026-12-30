import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/server'
import * as noteRepo from '@main/services/db/noteRepo'
import * as noteReferenceRepo from '@main/services/db/noteReferenceRepo'
import * as tagRepo from '@main/services/db/tagRepo'
import { MENTION_TARGET_TYPES } from '@shared/noteDoc'
import { READ_ONLY, failure, json } from '../results'
import { WITHHELD_RULE } from '../withheld'
import { noteReader, type ReadNote } from '../withheldNotes'

// `bodyDoc` is the editor's ProseMirror JSON; `body` is the same text, plain.
// get_note returns the mentions inside it as structured references.
function plain(note: ReadNote) {
  const { id, caseId, captureId, title, body, anchor, sourceUrl, createdAt, updatedAt } = note
  return { id, caseId, captureId, title, body, anchor, sourceUrl, createdAt, updatedAt }
}

export function registerNoteTools(server: McpServer): void {
  server.registerTool(
    'list_notes',
    {
      description:
        "A Case's investigator Notes: title, plain-text body, the Capture or text span it " +
        'is anchored to, and its source URL. An anchor on a Capture withheld from analysis ' +
        'has no passage or value.',
      inputSchema: z.object({ caseId: z.string() }),
      annotations: READ_ONLY
    },
    ({ caseId }) => {
      const read = noteReader(caseId)
      return json(noteRepo.listNotes(caseId).map((note) => plain(read.note(note))))
    }
  )

  server.registerTool(
    'get_note',
    {
      description:
        'One Note with its Tags and every Capture, file, selector, Tag or Note it mentions.',
      inputSchema: z.object({ noteId: z.string() }),
      annotations: READ_ONLY
    },
    ({ noteId }) => {
      const note = noteRepo.getNote(noteId)
      if (!note) return failure(`No Note with id ${noteId}`)
      const read = noteReader(note.caseId)
      return json({
        ...plain(read.note(note)),
        tags: tagRepo.getTagsForNote(noteId),
        references: noteReferenceRepo.referencesForNote(noteId).map(read.reference)
      })
    }
  )

  server.registerTool(
    'search_notes',
    {
      description:
        "Full-text search over a Case's Notes. Uses SQLite FTS5 syntax. " + WITHHELD_RULE,
      inputSchema: z.object({ caseId: z.string(), query: z.string().min(1) }),
      annotations: READ_ONLY
    },
    ({ caseId, query }) => {
      const read = noteReader(caseId)
      return json(noteRepo.searchNotes(caseId, query).map((note) => plain(read.note(note))))
    }
  )

  server.registerTool(
    'note_backlinks',
    {
      description:
        'Every Note in a Case that mentions the given Capture, file, selector, Tag or Note. A ' +
        'file is an Exhibit that is not a Capture: its targetType is exhibit and its targetId ' +
        'is the Exhibit id.',
      inputSchema: z.object({
        caseId: z.string(),
        targetType: z.enum(MENTION_TARGET_TYPES),
        targetId: z.string()
      }),
      annotations: READ_ONLY
    },
    (params) =>
      json(noteReferenceRepo.backlinksForTarget(params).map(noteReader(params.caseId).backlink))
  )

  server.registerTool(
    'note_graph',
    {
      description:
        'Every mention edge in a Case: which Note mentions which Capture, file, selector, Tag ' +
        'or Note, and how often. A file has the targetType exhibit.',
      inputSchema: z.object({ caseId: z.string() }),
      annotations: READ_ONLY
    },
    ({ caseId }) => json(noteReferenceRepo.referenceEdgesForCase(caseId))
  )
}
