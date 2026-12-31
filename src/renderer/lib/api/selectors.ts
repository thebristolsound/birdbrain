import { queryOptions, useMutation, useQueryClient } from '@tanstack/react-query'
import type {
  BulkCreateSelectorsParams,
  CreateSelectorParams,
  UpdateSelectorParams
} from '@shared/ipc'
import type { Selector } from '@shared/types'
import { queryKeys } from '@renderer/lib/api/keys'
import { SIGNAL_COVERAGE_CAPTURES } from '@shared/constants'
import { birdbrain } from '@renderer/lib/birdbrain'

export const selectorsQueryOptions = (caseId: string) =>
  queryOptions({
    queryKey: queryKeys.selectors(caseId),
    queryFn: () => birdbrain.selectors.list(caseId),
    enabled: !!caseId
  })

export const selectorMatchCountsQueryOptions = (caseId: string) =>
  queryOptions({
    queryKey: queryKeys.selectorMatchCounts(caseId),
    queryFn: () => birdbrain.selectors.matchCounts(caseId),
    enabled: !!caseId
  })

export const selectorCoverageQueryOptions = (caseId: string) =>
  queryOptions({
    queryKey: queryKeys.selectorCoverage(caseId),
    queryFn: () => birdbrain.selectors.coverage(caseId),
    enabled: !!caseId
  })

// Which of the most recent captures each selector matched (#400). Backs the
// Signals coverage strip; a selector absent from the map matched none of them.
export const selectorCaptureMatrixQueryOptions = (caseId: string) =>
  queryOptions({
    queryKey: queryKeys.selectorCaptureMatrix(caseId),
    queryFn: () => birdbrain.selectors.captureMatrix(caseId, SIGNAL_COVERAGE_CAPTURES),
    enabled: !!caseId
  })

// The last rescan the Operator started of a selector as it stands (#1136), or null.
export const selectorLatestRescanQueryOptions = (
  caseId: string,
  selectorId: string,
  pattern: string,
  isRegex: boolean
) =>
  queryOptions({
    queryKey: queryKeys.selectorLatestRescan(caseId, selectorId, pattern, isRegex),
    queryFn: () => birdbrain.selectors.latestRescan(selectorId)
  })

// Plain wrappers alongside the mutation hooks below, deliberately. Their call
// sites (SignalsOverview, NewCaseWizard) drive their own
// pending state and refresh explicitly, so routing them through
// useSelectorsMutations would add invalidation they do not do today —
// a behaviour change the design keeps out of the mechanical move. Converging
// them is a follow-up candidate, not part of #229 PR 4.
export function createSelector(params: CreateSelectorParams): Promise<Selector> {
  return birdbrain.selectors.create(params)
}

export function updateSelector(params: UpdateSelectorParams): Promise<Selector | undefined> {
  return birdbrain.selectors.update(params)
}

export function deleteSelector(id: string): Promise<boolean> {
  return birdbrain.selectors.delete(id)
}

// Writes a CSV outside the database and returns where it went; `exported:
// false` means the operator cancelled the save dialog. Scoped to one selector
// when `selectorId` is given (#400), and every selector of the case otherwise.
export function exportSelectorMatches(
  caseId: string,
  selectorId?: string
): Promise<{ exported: boolean; path?: string }> {
  return birdbrain.selectors.exportMatches(caseId, selectorId)
}

// The same write as a mutation, so that a failure reaches the operator through the app-wide
// notice when the export dialog that started it is closed (#830). It changes nothing a query reads.
export function useSaveSelectorMatches() {
  return useMutation({
    mutationFn: ({ caseId, selectorId }: { caseId: string; selectorId?: string }) =>
      exportSelectorMatches(caseId, selectorId),
    meta: { action: 'save the selector matches' }
  })
}

// The Captures a selector set matched, cached per set: the Data screen's
// Keyword Hits node (#1150, X39) filters the table to these ids and re-reads
// them on every tree click, which is what the cache identity is for. The
// capture list's selector filter reads it too (#1203).
export const selectorMatchingCapturesQueryOptions = (caseId: string, selectorIds: string[]) =>
  queryOptions({
    queryKey: queryKeys.selectorMatchingCaptures(caseId, selectorIds),
    queryFn: () => birdbrain.selectors.matchingCaptures(caseId, selectorIds),
    enabled: !!caseId && selectorIds.length > 0
  })

// Read without a cache identity: the foreground match preview wants the current
// answer for an ad-hoc selector set, not a cached one keyed by it.
export function listMatchingCaptureIds(caseId: string, selectorIds: string[]): Promise<string[]> {
  return birdbrain.selectors.matchingCaptures(caseId, selectorIds)
}

// `toast: false` is for a caller that reports these failures itself (#868). It is
// per hook instance, so the other callers keep the global notice.
export function useSelectorsMutations(caseId: string, { toast }: { toast?: false } = {}) {
  const queryClient = useQueryClient()

  const invalidateSelectorQueries = () => {
    queryClient.invalidateQueries({ queryKey: queryKeys.selectors(caseId) })
    queryClient.invalidateQueries({ queryKey: queryKeys.selectorMatchCounts(caseId) })
    queryClient.invalidateQueries({ queryKey: queryKeys.selectorCoverage(caseId) })
    queryClient.invalidateQueries({ queryKey: queryKeys.selectorCaptureMatrix(caseId) })
    queryClient.invalidateQueries({ queryKey: queryKeys.selectorMatchingCapturesAll(caseId) })
    queryClient.invalidateQueries({ queryKey: queryKeys.captureMatchingSelectorsForCase(caseId) })
  }

  const create = useMutation({
    mutationFn: (params: CreateSelectorParams) => birdbrain.selectors.create(params),
    onSuccess: invalidateSelectorQueries,
    meta: { action: 'create selector', toast }
  })

  const update = useMutation({
    mutationFn: (params: UpdateSelectorParams) => birdbrain.selectors.update(params),
    onSuccess: invalidateSelectorQueries,
    meta: { action: 'update selector', toast }
  })

  const remove = useMutation({
    mutationFn: (id: string) => birdbrain.selectors.delete(id),
    onSuccess: invalidateSelectorQueries,
    meta: { action: 'delete selector', toast }
  })

  const bulkCreate = useMutation({
    mutationFn: (params: BulkCreateSelectorsParams) => birdbrain.selectors.bulkCreate(params),
    onSuccess: invalidateSelectorQueries,
    meta: { action: 'create selectors', toast }
  })

  // Operator-invoked backfill (#829). The match counts are not refreshed here,
  // deliberately: the resolve only means the pass was scheduled, so refetching
  // now would read pre-rescan counts. The SELECTOR_REMATCHED event carries that
  // refresh once rows are actually written, the same shape
  // useRecaptureMutations.enqueue uses. The record of the rescan is written by
  // now, unfinished, so the one read before it is out of date (#1136).
  const rescan = useMutation({
    mutationFn: (id: string) => birdbrain.selectors.rescan(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.selectorLatestRescans(caseId) })
    },
    meta: { action: 'rescan selector', toast }
  })

  return { create, update, remove, bulkCreate, rescan }
}
