import {
  queryOptions,
  useIsMutating,
  useMutation,
  useQueryClient,
  type QueryClient
} from '@tanstack/react-query'
import type { Capture, FieldHitCheck } from '@shared/types'
import type { BatchCountResult, BatchDeleteResult, DuplicateCaptureResult } from '@shared/ipc'
import { invalidateExtractedData } from '@renderer/lib/api/extractedData'
import { queryKeys } from '@renderer/lib/api/keys'
import { invalidateNotesOfDeletedCaptures } from '@renderer/lib/api/notes'
import { birdbrain } from '@renderer/lib/birdbrain'

export const capturesQueryOptions = (caseId: string) =>
  queryOptions({
    queryKey: queryKeys.captures(caseId),
    queryFn: () => birdbrain.captures.list(caseId),
    enabled: !!caseId
  })

export const captureCountsQueryOptions = queryOptions({
  queryKey: queryKeys.captureCounts,
  queryFn: () => birdbrain.captures.countsByCase()
})

export const captureContentQueryOptions = (captureId: string, type: 'html' | 'png' | 'txt') =>
  queryOptions({
    queryKey: queryKeys.captureContent(captureId, type),
    queryFn: () => birdbrain.captures.getContent(captureId, type),
    enabled: !!captureId
  })

export const captureThumbnailQueryOptions = (captureId: string) =>
  queryOptions({
    queryKey: queryKeys.captureThumbnail(captureId),
    queryFn: () => birdbrain.captures.getThumbnail(captureId),
    enabled: !!captureId
  })

export const captureMhtmlUrlQueryOptions = (captureId: string) =>
  queryOptions({
    queryKey: queryKeys.captureMhtmlUrl(captureId),
    queryFn: () => birdbrain.captures.getMhtmlUrl(captureId),
    enabled: !!captureId
  })

// A stored page's links (#1708). Read on every open and dropped on close: an answer
// kept by Capture id could outlive the archive it was read from.
export const captureLinksQueryOptions = (captureId: string) =>
  queryOptions({
    queryKey: queryKeys.captureLinks(captureId),
    queryFn: () => birdbrain.captures.getLinks(captureId),
    enabled: !!captureId,
    staleTime: 0,
    gcTime: 0
  })

// How a Capture was taken, as its signed entry records it (#1816). Dropped once no screen shows
// it, as the links are: an answer kept by Capture id could outlive the chain it was read from.
export const captureMethodFactsQueryOptions = (captureId: string) =>
  queryOptions({
    queryKey: queryKeys.captureMethodFacts(captureId),
    queryFn: () => birdbrain.captures.getMethodFacts(captureId),
    enabled: !!captureId,
    gcTime: 0
  })

// The trusted-time axis (#457), resolved from the manifest at each read and never kept: a token
// can arrive, or the manifest change, while no screen shows it.
export const captureTrustedTimeQueryOptions = (captureId: string) =>
  queryOptions({
    queryKey: queryKeys.captureTrustedTime(captureId),
    queryFn: () => birdbrain.captures.trustedTime(captureId),
    enabled: !!captureId,
    staleTime: 0,
    gcTime: 0
  })

// The parts of a stored MHTML (#991), for the Data screen's MHTML Parts tab. Not cached, for
// the Links tab's reason, which also keeps each part's hash computed at the read it labels.
export const captureMhtmlPartsQueryOptions = (captureId: string) =>
  queryOptions({
    queryKey: queryKeys.captureMhtmlParts(captureId),
    queryFn: () => birdbrain.captures.listMhtmlParts(captureId),
    enabled: !!captureId,
    staleTime: 0,
    gcTime: 0
  })

// Whether any Case holds a Capture, for a note link its own Case does not list
// (#1877). staleTime 0: deleting the Capture from another Case invalidates only
// that Case's list.
export const captureHeldQueryOptions = (captureId: string) =>
  queryOptions({
    queryKey: queryKeys.captureHeld(captureId),
    queryFn: async () => (await birdbrain.captures.get(captureId)) != null,
    enabled: !!captureId,
    staleTime: 0
  })

export const captureHtmlUrlQueryOptions = (captureId: string) =>
  queryOptions({
    queryKey: queryKeys.captureHtmlUrl(captureId),
    queryFn: () => birdbrain.captures.getHtmlUrl(captureId),
    enabled: !!captureId
  })

// One read for the whole Case, so a list of any length makes one call (#812). A Capture with no
// match has no key.
export const captureMatchingSelectorsForCaseQueryOptions = (caseId: string) =>
  queryOptions({
    queryKey: queryKeys.captureMatchingSelectorsForCase(caseId),
    queryFn: () => birdbrain.captures.matchingSelectorsForCase(caseId),
    enabled: !!caseId
  })

export const captureFavoritesQueryOptions = (caseId: string) =>
  queryOptions({
    queryKey: queryKeys.captureFavorites(caseId),
    queryFn: () => birdbrain.captures.listFavorites(caseId),
    enabled: !!caseId
  })

export const searchQueryOptions = (caseId: string, query: string) =>
  queryOptions({
    queryKey: queryKeys.search(caseId, query),
    queryFn: () => birdbrain.search(caseId, query),
    enabled: !!caseId && query.trim().length > 0
  })

// Link targets, image alt text and mail headers (docs/plans/2026-10-09-case-retrieval-
// first-slice.md, D6).
export const fieldSearchQueryOptions = (caseId: string, query: string) =>
  queryOptions({
    queryKey: queryKeys.fieldSearch(caseId, query),
    queryFn: () => birdbrain.cases.searchFields(caseId, query),
    enabled: !!caseId && query.trim().length > 0
  })

// Uncached counterparts to the two query factories above, for the foreground
// match preview: it walks every candidate capture's text on demand and would
// otherwise park a case's worth of capture bodies in the cache.
export function getCapture(captureId: string): Promise<Capture | undefined> {
  return birdbrain.captures.get(captureId)
}

export function listCaptures(caseId: string): Promise<Capture[]> {
  return birdbrain.captures.list(caseId)
}

export function getCaptureContent(
  captureId: string,
  type: 'html' | 'png' | 'txt'
): Promise<string | null> {
  return birdbrain.captures.getContent(captureId, type)
}

// The exact check of a field hit (docs/plans/2026-10-09-case-retrieval-first-slice.md,
// D7). Uncached: each call reads the stored files again, and the answer is never kept.
export function checkFieldHit(fieldId: number): Promise<FieldHitCheck> {
  return birdbrain.cases.checkFieldHit(fieldId)
}

// A delete or a copy here changed what a Case holds, so these reads of its Captures and their
// contents are old. Main sends no event for either, so nothing else refreshes them (#998, #1014).
function invalidateAfterCapturesChanged(client: QueryClient, caseId: string): void {
  client.invalidateQueries({ queryKey: queryKeys.captures(caseId) })
  client.invalidateQueries({ queryKey: queryKeys.captureCounts })
  client.invalidateQueries({ queryKey: queryKeys.recentActivityAll })
  // A delete signs an entry too, so the manifest grows as the inventory shrinks.
  client.invalidateQueries({ queryKey: queryKeys.exhibitInventory(caseId) })
  client.invalidateQueries({ queryKey: queryKeys.manifestSnapshot(caseId) })
  client.invalidateQueries({ queryKey: queryKeys.selectorMatchCounts(caseId) })
  client.invalidateQueries({ queryKey: queryKeys.selectorCoverage(caseId) })
  client.invalidateQueries({ queryKey: queryKeys.selectorCaptureMatrix(caseId) })
  client.invalidateQueries({ queryKey: queryKeys.selectorMatchingCapturesAll(caseId) })
  client.invalidateQueries({ queryKey: queryKeys.searchAll(caseId) })
  // The field search too. A copy's own data is extracted after this, and no event marks its end.
  invalidateExtractedData(client, caseId)
}

export function useCapturesMutations(caseId: string) {
  const queryClient = useQueryClient()

  const remove = useMutation({
    mutationFn: (id: string) => birdbrain.captures.delete(id),
    onSuccess: () => {
      invalidateAfterCapturesChanged(queryClient, caseId)
      invalidateNotesOfDeletedCaptures(queryClient, caseId)
    },
    meta: { action: 'delete capture' }
  })

  const toggleFavorite = useMutation({
    mutationFn: (captureId: string) => birdbrain.captures.toggleFavorite(captureId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.captureFavorites(caseId) })
      queryClient.invalidateQueries({ queryKey: queryKeys.captures(caseId) })
    },
    meta: { action: 'toggle favorite' }
  })

  // Batch delete (#394). The result is prefix-commit, so a partial failure is
  // still a success at the mutation level: the caller reads `failedIds` for the
  // retry payload and `deletedIds` for what actually went.
  const removeMany = useMutation<BatchDeleteResult, unknown, string[]>({
    mutationFn: (captureIds) => birdbrain.captures.deleteMany({ caseId, captureIds }),
    onSuccess: (result) => {
      // A not_found rejection means the cache showed a row that is already
      // gone (removed from another window), so it is as stale as a deletion.
      const sawStale = result.outcomes.some(
        (o) => o.status === 'rejected' && o.reason === 'not_found'
      )
      if (result.deletedIds.length === 0 && !sawStale) return
      invalidateAfterCapturesChanged(queryClient, caseId)
      queryClient.invalidateQueries({ queryKey: queryKeys.captureFavorites(caseId) })
      invalidateNotesOfDeletedCaptures(queryClient, caseId)
    },
    meta: { action: 'delete captures' }
  })

  // #827. A refusal (`status: 'rejected'`) is a resolved result, not a throw,
  // so the mutation succeeds either way and the caller reads the outcome. Only
  // a real duplicate changes the list, so only that invalidates.
  const duplicate = useMutation<DuplicateCaptureResult, unknown, string>({
    mutationFn: (captureId) => birdbrain.captures.duplicate(captureId),
    onSuccess: (result) => {
      if (result.status !== 'duplicated') return
      invalidateAfterCapturesChanged(queryClient, caseId)
      // A copy sends no new-Capture event, so nothing else reads its matches.
      queryClient.invalidateQueries({ queryKey: queryKeys.captureMatchingSelectorsForCase(caseId) })
    },
    meta: { action: 'duplicate the capture' }
  })

  const setFavoriteMany = useMutation<
    BatchCountResult,
    unknown,
    { captureIds: string[]; favorite: boolean }
  >({
    mutationFn: ({ captureIds, favorite }) =>
      birdbrain.captures.setFavoriteMany({ caseId, captureIds, favorite }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.captureFavorites(caseId) })
      queryClient.invalidateQueries({ queryKey: queryKeys.captures(caseId) })
    },
    meta: { action: 'set favorites' }
  })

  return { remove, toggleFavorite, removeMany, duplicate, setFavoriteMany }
}

// Shared by ForensicsTab and CaptureDetailsPanel, both mounted for the same
// capture at once. The panel's button runs the verify, so the result reaches the
// section through the queries refreshed below, not through the mutation's data.
export function useVerifyCapture(captureId: string, caseId: string) {
  const queryClient = useQueryClient()
  const mutationKey = ['verify-capture', captureId] as const

  const mutation = useMutation({
    mutationKey,
    mutationFn: () => birdbrain.captures.verify(captureId),
    onSuccess: () => {
      // A chain verdict can affect other Captures too. Drop the old facts while re-reading.
      queryClient.resetQueries({ queryKey: queryKeys.captureMethodFactsAll })
      // A reset also cancels a read still running, whose answer would predate this verify.
      queryClient.resetQueries({ queryKey: queryKeys.captureTrustedTime(captureId) })
      queryClient.invalidateQueries({ queryKey: queryKeys.captures(caseId) })
    }
  })

  // useIsMutating (not mutation.isPending): pending state is keyed by
  // captureId so every observer of the same capture agrees on it, not just the
  // instance that triggered it.
  const isPending = useIsMutating({ mutationKey }) > 0

  return {
    verify: () => mutation.mutate(),
    isPending,
    error: mutation.error
  }
}
