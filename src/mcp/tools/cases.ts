import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/server'
import * as activityRepo from '@main/services/db/activityRepo'
import * as caseRepo from '@main/services/db/caseRepo'
import * as captureRepo from '@main/services/db/captureRepo'
import * as extractedDataRepo from '@main/services/db/extractedDataRepo'
import * as noteRepo from '@main/services/db/noteRepo'
import * as selectorRepo from '@main/services/db/selectorRepo'
import * as tagRepo from '@main/services/db/tagRepo'
import { readCaseRevision } from '@main/services/caseRevision'
import { READ_ONLY, failure, json } from '../results'
import { withheldIn, withoutTitle } from '../withheld'
import { noteReader } from '../withheldNotes'

export function registerCaseTools(server: McpServer): void {
  server.registerTool(
    'list_cases',
    {
      description: 'List the Cases that are not archived, each with its Capture count.',
      annotations: READ_ONLY
    },
    () => {
      const counts = captureRepo.getCaptureCountsByCase()
      return json(caseRepo.listCases().map((c) => ({ ...c, captureCount: counts[c.id] ?? 0 })))
    }
  )

  server.registerTool(
    'get_case',
    {
      description:
        'One Case with the counts its overview shows: Captures, Notes, Tags in use, ' +
        'extracted data items and selector coverage. The last two leave out Captures withheld ' +
        'from analysis.',
      inputSchema: z.object({ caseId: z.string() }),
      annotations: READ_ONLY
    },
    ({ caseId }) => {
      const found = caseRepo.getCase(caseId)
      if (!found) return failure(`No Case with id ${caseId}`)
      const withheld = [...withheldIn(caseId)]
      return json({
        ...found,
        captureCount: captureRepo.getCaptureCountsByCase()[caseId] ?? 0,
        noteCount: noteRepo.getNoteCount(caseId),
        tagsInUse: Object.keys(tagRepo.getTagUsageCountsForCase(caseId)).length,
        extractedDataCount: extractedDataRepo.getExtractedDataCountForCase(caseId, withheld),
        selectorCoverage: selectorRepo.getSelectorCoverage(caseId, withheld)
      })
    }
  )

  server.registerTool(
    'recent_activity',
    {
      description:
        'The most recent Captures and Note edits across the Cases that are not archived, ' +
        'newest first. A Capture carries selectorMatchCount, the number of Selectors that ' +
        'matched it, unless it is withheld from analysis.',
      inputSchema: z.object({ limit: z.number().int().min(1).max(200).default(50) }),
      annotations: READ_ONLY
    },
    ({ limit }) => {
      const events = activityRepo.listRecentActivity(limit)
      const readers = new Map(
        [...new Set(events.map((event) => event.caseId))].map((id) => [id, noteReader(id)])
      )
      return json(
        events.map((event) => {
          const read = readers.get(event.caseId)!
          if (event.kind === 'note') {
            return { ...event, title: read.name(event.noteId) || event.title }
          }
          // The count is drawn from the page's text. JSON leaves out a key with no value.
          return read.withheld.has(event.captureId)
            ? withoutTitle({ ...event, selectorMatchCount: undefined }, true)
            : event
        })
      )
    }
  )

  server.registerTool(
    'get_case_revision',
    {
      description:
        "A Case's revision: a generation that changes when the database is restored, a " +
        'counter that every write to a Note, Selector, Extracted Data row, Exhibit or ' +
        "search index build advances, and the head of this installation's Manifest for " +
        'the Case. Read it before and after other reads; a different value means the ' +
        'records an investigation reads changed between them.',
      inputSchema: z.object({ caseId: z.string() }),
      annotations: READ_ONLY
    },
    ({ caseId }) => {
      const revision = readCaseRevision(caseId)
      if (!revision) return failure(`No Case with id ${caseId}`)
      return json(revision)
    }
  )
}
