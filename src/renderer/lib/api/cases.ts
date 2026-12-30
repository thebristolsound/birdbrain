import { queryOptions, useMutation, useQueryClient } from '@tanstack/react-query'
import type { CreateCaseParams, SetAutoCapturePolicyParams, UpdateCaseParams } from '@shared/ipc'
import type { ArchiveInspectReport, EncryptedArchive } from '@shared/types'
import { RECENT_ACTIVITY_LIMIT } from '@shared/constants'
import { queryKeys } from '@renderer/lib/api/keys'
import { birdbrain } from '@renderer/lib/birdbrain'
import { notify } from '@renderer/lib/notify'
import { dropCaseFailures } from '@renderer/stores/statusStore'

// Opens a file dialog and verifies the chosen archive without importing it;
// null means the operator cancelled. Nothing is written, so there is nothing
// to invalidate.
export function inspectCaseArchive(): Promise<ArchiveInspectReport | EncryptedArchive | null> {
  return birdbrain.cases.inspectArchive()
}

// Verifies an encrypted archive without importing it. A plain call and not a mutation, because
// React Query keeps a mutation's variables, and one of them would be the passphrase.
export function openEncryptedCaseArchive(
  archivePath: string,
  passphrase: string
): Promise<ArchiveInspectReport> {
  return birdbrain.cases.openEncryptedArchive(archivePath, passphrase)
}

export const casesQueryOptions = queryOptions({
  queryKey: queryKeys.cases,
  queryFn: () => birdbrain.cases.list()
})

export const caseQueryOptions = (id: string) =>
  queryOptions({
    queryKey: queryKeys.case(id),
    queryFn: () => birdbrain.cases.get(id)
  })

// The dashboard's cross-case activity feed (#403). `refetchOnMount: 'always'`
// overrides the client's 30s staleTime: returning to the dashboard after
// capturing is exactly when the feed is read, and a stale-but-fresh-enough
// cache would show the operator a feed missing the work they just did.
export const recentActivityQueryOptions = (limit: number = RECENT_ACTIVITY_LIMIT) =>
  queryOptions({
    queryKey: queryKeys.recentActivity(limit),
    queryFn: () => birdbrain.cases.recentActivity(limit),
    refetchOnMount: 'always'
  })

// The case's auto-capture exclusion policy (#400). Its own key rather than a
// field on the case: the policy is written by one card on one screen, and
// folding it into `cases` would invalidate every dashboard card on each edit.
export const caseAutoCapturePolicyQueryOptions = (caseId: string) =>
  queryOptions({
    queryKey: queryKeys.caseAutoCapturePolicy(caseId),
    queryFn: () => birdbrain.cases.getAutoCapturePolicy(caseId),
    enabled: !!caseId
  })

// The next save replaces the whole policy, so the one this save stored goes into the cache at
// once: a re-read that fails would otherwise leave the older list there with no sign of it.
// The Case comes from the save, because the card can show another one by the time it returns.
export function useCaseAutoCapturePolicyMutation() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (params: SetAutoCapturePolicyParams) =>
      birdbrain.cases.setAutoCapturePolicy(params),
    onSuccess: (saved, { caseId }) => {
      const { queryKey } = caseAutoCapturePolicyQueryOptions(caseId)
      queryClient.setQueryData(queryKey, saved)
      return queryClient.invalidateQueries({ queryKey })
    },
    meta: { action: 'save auto-capture exclusions' }
  })
}

// The unreviewed view (docs/plans/2026-10-09-case-retrieval-first-slice.md, D8). Notes,
// Selectors, ingest and field builds change what it lists from other screens, and none of
// them invalidates this key, so each mount reads again instead of trusting the cache. A
// new limit keeps the same Case's last answer on screen until its own arrives.
export const unreviewedCapturesQueryOptions = (caseId: string, rareLimit: number) =>
  queryOptions({
    queryKey: queryKeys.caseUnreviewed(caseId, rareLimit),
    queryFn: () => birdbrain.cases.listUnreviewed(caseId, rareLimit),
    staleTime: 0,
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[1] === caseId ? previous : undefined
  })

// Builds link and header search records for the Case's Captures that have none, or
// that an older extractor built (docs/plans/2026-10-09-case-retrieval-first-slice.md,
// D5). Nothing reads them yet, so there is no cache to invalidate.
export function useEnsureCaseSearchFieldsMutation() {
  return useMutation({
    mutationFn: (caseId: string) => birdbrain.cases.ensureSearchFields(caseId),
    meta: { action: "index this case's links and headers for search" }
  })
}

// The Case itself is gone after this failure.
const leftFiles = (err: unknown): err is Error =>
  err instanceof Error && 'code' in err && err.code === 'CASE_FILES_LEFT'

// Main names the folder a delete left behind. Any other failure keeps the general sentence.
function deleteFailure(err: unknown): string {
  return leftFiles(err) ? err.message : "Couldn't delete case."
}

export function useCasesMutations() {
  const queryClient = useQueryClient()

  const create = useMutation({
    mutationFn: (params: CreateCaseParams) => birdbrain.cases.create(params),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.cases }),
    meta: { action: 'create case' }
  })

  const update = useMutation({
    mutationFn: (params: UpdateCaseParams) => birdbrain.cases.update(params),
    onSuccess: (_data, vars) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.cases })
      queryClient.invalidateQueries({ queryKey: queryKeys.case(vars.id) })
    },
    meta: { action: 'update case' }
  })

  const remove = useMutation({
    mutationFn: (id: string) => birdbrain.cases.delete(id),
    // The queue too: the Case's held background jobs go with it, and the status control reads
    // the held count only on a capture event or while something is pending. On failure as well,
    // since a delete that left files behind still removed the Case.
    onSettled: (_data, err, id) => {
      if (!err || leftFiles(err)) dropCaseFailures(id)
      return Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.cases }),
        queryClient.invalidateQueries({ queryKey: queryKeys.recaptureQueue })
      ])
    },
    onError: (err) => notify.error(deleteFailure(err), { code: 'mutation.failed', cause: err }),
    meta: { toast: false }
  })

  // The tour's "Delete demo case" ending (#405). Separate from `remove`
  // because it also drops the tags only the demo carries; main refuses any
  // case that is not flagged as the demonstration case.
  const removeDemo = useMutation({
    // That refusal is a resolved `false`, not a rejection, so left as-is it
    // reaches onSuccess and a refused delete is indistinguishable from a
    // completed one — on a path that also removes artifacts from disk. Raised
    // here it takes the ordinary mutation failure toast instead.
    mutationFn: async (id: string) => {
      const removed = await birdbrain.cases.deleteDemo(id)
      if (!removed) throw new Error('Not a demonstration case')
      return removed
    },
    // Tags too, unlike the ordinary delete: this path also drops the demo's own
    // tag rows, and tags are global, so a picker still holding the cached list
    // would offer one whose row is gone and fail its foreign-key write. The queue
    // as for the ordinary delete: the Case's held background jobs go with it.
    onSuccess: (_data, id) => {
      dropCaseFailures(id)
      return Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.cases }),
        queryClient.invalidateQueries({ queryKey: queryKeys.tags }),
        queryClient.invalidateQueries({ queryKey: queryKeys.recaptureQueue })
      ])
    },
    meta: { action: 'delete demo case' }
  })

  const exportArchive = useMutation({
    mutationFn: ({ caseId, passphrase }: { caseId: string; passphrase?: string }) =>
      birdbrain.cases.exportArchive(caseId, passphrase),
    // The variables can hold a passphrase, so they go within about a second of the export's end or
    // of the dialog closing, whichever is later, and not after five minutes. Not 0 as below: the
    // dialog can close while its export runs, and React Query would then look again every few
    // milliseconds until the export ends.
    gcTime: 1000,
    meta: { action: 'export case archive' }
  })

  const importArchive = useMutation({
    mutationFn: (params: { archivePath: string; overrideTamper: boolean; passphrase?: string }) =>
      birdbrain.cases.importArchive(params.archivePath, params.overrideTamper, params.passphrase),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.cases }),
    // The variables can hold a passphrase, so they go when the import dialog does and not five
    // minutes later.
    gcTime: 0,
    meta: { action: 'import case archive' }
  })

  return { create, update, remove, removeDemo, exportArchive, importArchive }
}
