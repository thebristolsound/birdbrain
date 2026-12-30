import { queryOptions, useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query'
import type { Capture } from '@shared/types'
import type {
  ApplyTagToNoteParams,
  BatchCountResult,
  CreateTagParams,
  MergeTagsParams,
  NoteTagParams,
  UpdateTagParams
} from '@shared/ipc'
import { queryKeys } from '@renderer/lib/api/keys'
import { SIGNAL_COVERAGE_CAPTURES } from '@shared/constants'
import { birdbrain } from '@renderer/lib/birdbrain'

export const tagsQueryOptions = queryOptions({
  queryKey: queryKeys.tagsList,
  queryFn: () => birdbrain.tags.list()
})

export const tagsForCaptureQueryOptions = (captureId: string) =>
  queryOptions({
    queryKey: queryKeys.tagsForCapture(captureId),
    queryFn: () => birdbrain.tags.getForCapture(captureId),
    enabled: !!captureId
  })

// The tags of every note in the case and who applied each, by note id (#859). One
// read for the case, so the Notes screen does not ask once for each note.
export const noteTagsForCaseQueryOptions = (caseId: string) =>
  queryOptions({
    queryKey: queryKeys.noteTagsForCase(caseId),
    queryFn: () => birdbrain.tags.noteTagsForCase(caseId),
    enabled: !!caseId
  })

export const tagCountForCaseQueryOptions = (caseId: string) =>
  queryOptions({
    queryKey: queryKeys.tagCountForCase(caseId),
    queryFn: () => birdbrain.tags.countForCase(caseId),
    enabled: !!caseId
  })

export const tagUsageCountsForCaseQueryOptions = (caseId: string) =>
  queryOptions({
    queryKey: queryKeys.tagUsageCounts(caseId),
    queryFn: () => birdbrain.tags.usageCountsForCase(caseId),
    enabled: !!caseId
  })

// Which of the most recent captures carry each tag (#400). The tag half of the
// Signals coverage strip.
export const tagCaptureMatrixQueryOptions = (caseId: string) =>
  queryOptions({
    queryKey: queryKeys.tagCaptureMatrix(caseId),
    queryFn: () => birdbrain.tags.captureMatrix(caseId, SIGNAL_COVERAGE_CAPTURES),
    enabled: !!caseId
  })

// The ids of every capture in the case carrying any of these tags (#918),
// backing the capture list's tag filter. A query rather than a one-shot read
// so a membership write refreshes it through `invalidateTagCounts` below;
// `useTagFilters` publishes the result into the app store.
export const tagCapturesWithAnyQueryOptions = (caseId: string, tagIds: string[]) =>
  queryOptions({
    queryKey: queryKeys.tagCapturesWithAny(caseId, tagIds),
    queryFn: () => birdbrain.tags.capturesWithAnyTag(caseId, tagIds),
    enabled: !!caseId && tagIds.length > 0
  })

// How many of a selection carry each tag (#665), backing the batch picker's
// none/partial/all indicator. One read for the whole selection rather than a
// `tagsForCapture` per row, which is 500 invokes at the batch bound.
export const tagSelectionCountsQueryOptions = (caseId: string, captureIds: string[]) =>
  queryOptions({
    queryKey: queryKeys.tagSelectionCounts(caseId, captureIds),
    queryFn: () => birdbrain.tags.countsForCaptures({ caseId, captureIds }),
    enabled: !!caseId && captureIds.length > 0
  })

// Every read derived from tag membership: the Signals coverage strip, both
// count badges, the capture list's tag filter and the batch picker's
// indicator.
export function invalidateTagCounts(client: QueryClient): void {
  client.invalidateQueries({ queryKey: ['tags', 'usageCounts'] })
  client.invalidateQueries({ queryKey: ['tags', 'caseCount'] })
  client.invalidateQueries({ queryKey: ['tags', 'captureMatrix'] })
  client.invalidateQueries({ queryKey: queryKeys.tagCapturesWithAnyAll })
  client.invalidateQueries({ queryKey: queryKeys.tagSelectionCountsAll })
}

// What an extension `POST /api/tags/apply` stales in an open case (#852): every
// tag read. The route is find-or-create then attach, and creating a name can
// restore a deleted tag, which then shows again on every capture and note that
// kept it. The event names the capture and carries no tag id, so the renderer
// cannot tell a restored tag from an existing one, and the capture goes unread.
export const invalidateAfterTagApply: (client: QueryClient, captureId: string) => void = (
  client
) => {
  client.invalidateQueries({ queryKey: queryKeys.tags })
}

// Whether the cached tag list shows this tag already existed. The list leaves
// deleted tags out, so a tag that was just created or restored is not in it. A
// list that was never read, or that is waiting for a refetch, proves nothing.
function listVouchesForTag(client: QueryClient, tagId: string): boolean {
  const list = client.getQueryState(tagsQueryOptions.queryKey)
  if (!list || list.isInvalidated) return false
  return list.data?.some((tag) => tag.id === tagId) ?? false
}

// `toast: false` is for a caller that reports these failures itself (#868). It is
// per hook instance, so the other callers keep the global notice.
export function useTagsMutations(caseId?: string, { toast }: { toast?: false } = {}) {
  const queryClient = useQueryClient()

  const invalidateCounts = () => invalidateTagCounts(queryClient)

  const create = useMutation({
    mutationFn: (params: CreateTagParams) => birdbrain.tags.create(params),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.tags }),
    meta: { action: 'create tag', toast }
  })

  const update = useMutation({
    mutationFn: (params: UpdateTagParams) => birdbrain.tags.update(params),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.tags }),
    meta: { action: 'update tag', toast }
  })

  const remove = useMutation({
    mutationFn: (id: string) => birdbrain.tags.delete(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.tags })
      invalidateCounts()
    },
    meta: { action: 'delete tag', toast }
  })

  const addToCapture = useMutation({
    mutationFn: ({ captureId, tagId }: { captureId: string; tagId: string }) =>
      birdbrain.tags.addToCapture({ captureId, tagId }),
    onSuccess: (_data, vars) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.tagsForCapture(vars.captureId) })
      invalidateCounts()
    },
    meta: { action: 'add tag to capture', toast }
  })

  const removeFromCapture = useMutation({
    mutationFn: ({ captureId, tagId }: { captureId: string; tagId: string }) =>
      birdbrain.tags.removeFromCapture({ captureId, tagId }),
    onSuccess: (_data, vars) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.tagsForCapture(vars.captureId) })
      invalidateCounts()
    },
    meta: { action: 'remove tag from capture', toast }
  })

  // Batch tag-apply (#394). Needs the hook's caseId for the same-case guard;
  // calling it without one is a programming error, surfaced as a rejection.
  const addToCaptures = useMutation<
    BatchCountResult,
    unknown,
    { captureIds: string[]; tagId: string }
  >({
    mutationFn: ({ captureIds, tagId }) => {
      if (!caseId) return Promise.reject(new Error('useTagsMutations(caseId) required'))
      return birdbrain.tags.addToCaptures({ caseId, captureIds, tagId })
    },
    onSuccess: (_data, vars) => {
      for (const id of vars.captureIds) {
        queryClient.invalidateQueries({ queryKey: queryKeys.tagsForCapture(id) })
      }
      invalidateCounts()
    },
    meta: { action: 'add tag to captures', toast }
  })

  // Batch untag (#665), the counterpart of addToCaptures above and with the
  // same caseId requirement, since it runs the same same-case guard.
  const removeFromCaptures = useMutation<
    BatchCountResult,
    unknown,
    { captureIds: string[]; tagId: string }
  >({
    mutationFn: ({ captureIds, tagId }) => {
      if (!caseId) return Promise.reject(new Error('useTagsMutations(caseId) required'))
      return birdbrain.tags.removeFromCaptures({ caseId, captureIds, tagId })
    },
    onSuccess: (_data, vars) => {
      for (const id of vars.captureIds) {
        queryClient.invalidateQueries({ queryKey: queryKeys.tagsForCapture(id) })
      }
      invalidateCounts()
    },
    meta: { action: 'remove tag from captures', toast }
  })

  // Create-or-reuse by name (#665). Separate from `create` rather than
  // replacing it: `create` is the Signals screen's explicit new-tag action,
  // where naming an existing tag is an error worth showing, while a picker
  // that also filters by the typed name wants the existing tag back.
  const findOrCreate = useMutation({
    mutationFn: (params: CreateTagParams) => birdbrain.tags.findOrCreate(params),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.tags }),
    meta: { action: 'create tag', toast }
  })

  // Note-level tag apply (#391). A name is resolved create-or-reuse in main, so a
  // caller that has only a name never has to decide whether the tag it is about
  // to name already exists; the note header's picker sends the id of a tag it
  // lists (#2284). The capture and membership invalidations are conditional on
  // what main reports it actually did: an unanchored note touches no capture, and
  // the counts and the matrix read capture tags only.
  // That scope holds only for a tag that already existed: a created or restored
  // one is a write to the tag itself, so it stales every tag read.
  const applyToNote = useMutation({
    mutationFn: (params: ApplyTagToNoteParams) => birdbrain.tags.applyToNote(params),
    onSuccess: (data) => {
      if (!listVouchesForTag(queryClient, data.tag.id)) {
        queryClient.invalidateQueries({ queryKey: queryKeys.tags })
        return
      }
      queryClient.invalidateQueries({ queryKey: queryKeys.noteTagsAll })
      queryClient.invalidateQueries({ queryKey: queryKeys.tagsList })
      if (data.captureId) {
        queryClient.invalidateQueries({ queryKey: queryKeys.tagsForCapture(data.captureId) })
        invalidateCounts()
      }
    },
    meta: { action: 'apply tag to note', toast }
  })

  // Taking a tag off a note, and the Undo of it (#2284). Neither touches the
  // note's Capture nor the tag itself, so the counts and the per-capture lists
  // stay as they are.
  const invalidateNoteTags = () => {
    queryClient.invalidateQueries({ queryKey: queryKeys.noteTagsAll })
    queryClient.invalidateQueries({ queryKey: queryKeys.tagsList })
  }

  const removeFromNote = useMutation({
    mutationFn: (params: NoteTagParams) => birdbrain.tags.removeFromNote(params),
    onSuccess: invalidateNoteTags,
    meta: { action: 'remove tag from note', toast }
  })

  const restoreToNote = useMutation({
    mutationFn: (params: NoteTagParams) => birdbrain.tags.restoreToNote(params),
    onSuccess: invalidateNoteTags,
    meta: { action: 'put tag back on note', toast }
  })

  // Merge source into target (#828). One prefix invalidation: every tag query
  // key starts with 'tags' (list, per-capture, note tags, counts, matrix), and
  // a merge is app-global — it can touch any capture or note in any case — so
  // scoping tighter would mean enumerating rows only main knows it rewrote.
  const merge = useMutation({
    mutationFn: (params: MergeTagsParams) => birdbrain.tags.merge(params),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.tags }),
    meta: { action: 'merge tags', toast }
  })

  return {
    create,
    update,
    remove,
    addToCapture,
    removeFromCapture,
    addToCaptures,
    removeFromCaptures,
    findOrCreate,
    applyToNote,
    removeFromNote,
    restoreToNote,
    merge
  }
}

// Read at action time; the coverage strip is intentionally capped and cannot
// define an export's scope. The case's full capture list also excludes stale IDs.
export async function getCapturesForTag(caseId: string, tagId: string): Promise<Capture[]> {
  const [ids, captures] = await Promise.all([
    birdbrain.tags.capturesWithAnyTag(caseId, [tagId]),
    birdbrain.captures.list(caseId)
  ])
  const included = new Set(ids)
  return captures.filter((capture) => included.has(capture.id))
}
