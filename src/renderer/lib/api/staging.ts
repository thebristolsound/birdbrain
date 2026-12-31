import { queryOptions, useMutation, useQueryClient } from '@tanstack/react-query'
import type {
  CaseInventory,
  StagingCommitResult,
  StagingDiscardResult,
  StagingFile,
  StagingToolReportResult
} from '@shared/types'
import { NO_OPERATOR_NAME } from '@shared/constants'
import { commitNotice, refusalNotice } from '@renderer/lib/commitNotice'
import { queryKeys } from '@renderer/lib/api/keys'
import { notify } from '@renderer/lib/notify'
import { birdbrain } from '@renderer/lib/birdbrain'

// Main names the file that stopped an upload, the reason and the files pooled before it. Any other
// failure of the call keeps the general sentence.
function uploadFailure(err: unknown): string {
  const named = err instanceof Error && 'code' in err && err.code === 'STAGING_UPLOAD_FAILED'
  return named ? err.message : "Couldn't add files to the staging pool."
}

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
    onError: (err) => notify.error(uploadFailure(err), { code: 'mutation.failed', cause: err }),
    meta: { toast: false }
  })

  const commit = useMutation<StagingCommitResult, unknown, string[]>({
    mutationFn: (stagingIds) => birdbrain.staging.commit(caseId, stagingIds),
    onSuccess: ({ outcomes }) => {
      const inventory = queryClient.getQueryData<CaseInventory>(queryKeys.exhibitInventory(caseId))
      // A refetch while the files were read already lists them under their Exhibit ids.
      const nameOf = ({ stagingId, exhibitId }: { stagingId: string; exhibitId?: string }) =>
        inventory?.rows.find(({ id }) => id === stagingId || id === exhibitId)?.name
      const notice = commitNotice(outcomes, nameOf)
      const refusal = refusalNotice(outcomes, nameOf)
      invalidateInventory()
      queryClient.invalidateQueries({ queryKey: queryKeys.manifestSnapshot(caseId) })
      for (const outcome of outcomes) {
        if (outcome.status === 'refused' && UNREADABLE.has(outcome.reason)) {
          queryClient.invalidateQueries({
            queryKey: queryKeys.stagingToolReport(caseId, outcome.stagingId)
          })
        }
        // An Exhibit opened while its file was still being recorded shows the preview.
        if (outcome.status === 'committed' && outcome.toolReport) {
          queryClient.invalidateQueries({
            queryKey: queryKeys.exhibitToolReport(caseId, outcome.exhibitId)
          })
        }
      }
      // The refusal names something the operator can act on, so it is said (X47).
      if (outcomes.some((o) => o.status === 'refused' && o.reason === 'operator_name_required')) {
        notify.warn(NO_OPERATOR_NAME)
      }
      if (refusal) {
        notify.warn(refusal.title, {
          description: refusal.description,
          code: 'staging.commit_failed'
        })
      }
      if (!notice) return
      const { level, title, description } = notice
      if (level === 'warn') {
        notify.warn(title, { description, code: 'exhibits.derivation_failed' })
      } else {
        notify[level](title, { description, wrap: true })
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
