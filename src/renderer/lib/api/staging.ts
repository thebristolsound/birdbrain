import { queryOptions, useMutation, useQueryClient } from '@tanstack/react-query'
import type {
  StagingCommitResult,
  StagingDiscardResult,
  StagingFile,
  StagingToolReportResult
} from '@shared/types'
import { queryKeys } from '@renderer/lib/api/keys'
import { notify } from '@renderer/lib/notify'
import { birdbrain } from '@renderer/lib/birdbrain'

const COMMIT_NEEDS_OPERATOR = 'Set an operator name in Settings before committing a pooled file'

// The read is what checks the bytes against the hash recorded on arrival, so a reading is
// stale from the moment it lands and each open of the row reads the file again (the design
// reads it whenever the preview opens). For a file within the report limit, main allocates a
// buffer one byte over that limit and parses it on the main process (#2421), so an open row
// is not read again on a window focus or a reconnect.
export function stagingToolReportQueryOptions(caseId: string, stagingId: string) {
  return queryOptions<StagingToolReportResult>({
    queryKey: queryKeys.stagingToolReport(caseId, stagingId),
    queryFn: () => birdbrain.staging.readToolReport(caseId, stagingId),
    staleTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false
  })
}

// A commit refused because the stored file changed, is missing or left the pool says the
// row's reading no longer holds; the next read shows why.
const UNREADABLE: ReadonlySet<string> = new Set(['changed', 'missing', 'not_found'])

// The Staging Pool's three writes (ADR-0024, #1148). Upload and discard touch
// the pool only, so they invalidate the inventory; commit anchors bytes, so it
// also invalidates the manifest snapshot the ledger reads.
export function useStagingMutations(caseId: string) {
  const queryClient = useQueryClient()
  const invalidateInventory = () =>
    queryClient.invalidateQueries({ queryKey: queryKeys.exhibitInventory(caseId) })

  const upload = useMutation<StagingFile[], unknown, void>({
    mutationFn: () => birdbrain.staging.upload(caseId),
    // A rejected upload can still have pooled the files before the one that
    // failed, so the inventory is refreshed on error as well as on success.
    onSettled: (staged) => {
      if (staged === undefined || staged.length > 0) invalidateInventory()
    },
    meta: { action: 'add files to the staging pool' }
  })

  const commit = useMutation<StagingCommitResult, unknown, string[]>({
    mutationFn: (stagingIds) => birdbrain.staging.commit(caseId, stagingIds),
    onSuccess: ({ outcomes }) => {
      invalidateInventory()
      queryClient.invalidateQueries({ queryKey: queryKeys.manifestSnapshot(caseId) })
      for (const outcome of outcomes) {
        if (outcome.status === 'refused' && UNREADABLE.has(outcome.reason)) {
          queryClient.invalidateQueries({
            queryKey: queryKeys.stagingToolReport(caseId, outcome.stagingId)
          })
        }
      }
      // The refusal names something the operator can act on, so it is said (X47).
      if (outcomes.some((o) => o.status === 'refused' && o.reason === 'operator_name_required')) {
        notify.warn(COMMIT_NEEDS_OPERATOR)
      }
    },
    meta: { action: 'commit pooled files' }
  })

  const discard = useMutation<StagingDiscardResult, unknown, string[]>({
    mutationFn: (stagingIds) => birdbrain.staging.discard(caseId, stagingIds),
    onSuccess: invalidateInventory,
    meta: { action: 'discard pooled files' }
  })

  return { upload, commit, discard }
}
