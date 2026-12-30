import {
  keepPreviousData,
  queryOptions,
  useMutation,
  useQueryClient,
  type QueryClient
} from '@tanstack/react-query'
import type { CreateNoteParams, UpdateNoteParams } from '@shared/ipc'
import { queryKeys } from '@renderer/lib/api/keys'
import { birdbrain } from '@renderer/lib/birdbrain'

export const notesQueryOptions = (caseId: string) =>
  queryOptions({
    queryKey: queryKeys.notes(caseId),
    queryFn: () => birdbrain.notes.list(caseId),
    enabled: !!caseId
  })

export const noteCountQueryOptions = (caseId: string) =>
  queryOptions({
    queryKey: queryKeys.noteCount(caseId),
    queryFn: () => birdbrain.notes.count(caseId),
    enabled: !!caseId
  })

export const notesSearchQueryOptions = (caseId: string, query: string) =>
  queryOptions({
    queryKey: queryKeys.notesSearch(caseId, query),
    queryFn: () => birdbrain.notes.search(caseId, query),
    enabled: !!caseId && query.trim().length > 0
  })

// The pin notes of a Case that hold the text, grouped by Capture (#2548). The last results stay up
// while the next ones are read, so the list does not blink at each key. They are read again each
// time the search opens: a member's pin note can arrive by sync without this window's knowing. The
// opening is in the key, because a closed panel holds its rows until its exit animation ends, and
// the same text opened again by then would show them.
export const pinNoteSearchQueryOptions = (caseId: string, query: string, opening: number) =>
  queryOptions({
    queryKey: queryKeys.pinNoteSearch(caseId, query, opening),
    queryFn: () => birdbrain.notes.searchPins(caseId, query),
    enabled: !!caseId && query !== '',
    placeholderData: keepPreviousData,
    staleTime: 0,
    // Not kept, so a text searched before never shows its old rows as this search's answer.
    gcTime: 0
  })

// The edge list behind the Overview backlink map (#402).
export const noteReferenceEdgesQueryOptions = (caseId: string) =>
  queryOptions({
    queryKey: queryKeys.noteReferenceEdges(caseId),
    queryFn: () => birdbrain.notes.referenceEdges(caseId),
    enabled: !!caseId
  })

// Who deleted each Capture of a Case and when, for the notes a deletion kept (#2540). Read again
// for each note opened.
export const captureDeletionsQueryOptions = (caseId: string) =>
  queryOptions({
    queryKey: queryKeys.captureDeletions(caseId),
    queryFn: () => birdbrain.notes.captureDeletions(caseId),
    enabled: !!caseId,
    refetchOnMount: 'always'
  })

// Everything a note write stales for one case: the list, the count badge, any
// open note search, and the backlink map. Module-level so the extension-attach
// listener invalidates the same list the mutations do rather than a copy of
// it (#852).
export function invalidateNoteQueries(client: QueryClient, caseId: string): void {
  client.invalidateQueries({ queryKey: queryKeys.notes(caseId) })
  client.invalidateQueries({ queryKey: queryKeys.noteCount(caseId) })
  client.invalidateQueries({ queryKey: ['notes', 'search', caseId] })
  // Listed explicitly: `queryKeys.notes(caseId)` is ['notes', caseId], which
  // does not prefix-match ['notes', 'referenceEdges', caseId]. Every
  // note-body write rewrites the references index, so the map stales with it.
  client.invalidateQueries({ queryKey: queryKeys.noteReferenceEdges(caseId) })
}

// A deleted Capture's notes name and link to it differently, and in a Shared Case its pins' Notes
// say who deleted it (#2540).
export function invalidateNotesOfDeletedCaptures(client: QueryClient, caseId: string): void {
  invalidateNoteQueries(client, caseId)
  client.invalidateQueries({ queryKey: queryKeys.captureDeletions(caseId) })
}

export function useNotesMutations(caseId: string) {
  const queryClient = useQueryClient()

  const invalidateForCase = () => invalidateNoteQueries(queryClient, caseId)
  // A pin's Note and the pin's copy are written together (#2540), so the pin is read again too.
  const invalidatePinOf = (noteId: string) => {
    const notes = queryClient.getQueryData(notesQueryOptions(caseId).queryKey)
    const pin = notes?.find((n) => n.id === noteId)?.pin
    if (pin) void queryClient.invalidateQueries({ queryKey: queryKeys.annotations(pin.captureId) })
  }

  const create = useMutation({
    mutationFn: (params: CreateNoteParams) => birdbrain.notes.create(params),
    onSuccess: invalidateForCase,
    meta: { action: 'create note' }
  })

  const update = useMutation({
    mutationFn: (params: UpdateNoteParams) => birdbrain.notes.update(params),
    onSuccess: (_note, params) => {
      invalidatePinOf(params.id)
      invalidateForCase()
    },
    meta: { action: 'save note' }
  })

  const remove = useMutation({
    mutationFn: (id: string) => birdbrain.notes.delete(id),
    onSuccess: (_result, id) => {
      invalidatePinOf(id)
      invalidateForCase()
    },
    meta: { action: 'delete note' }
  })

  return { create, update, remove }
}
