import { useState } from 'react'
import { useExhibitsMutations } from '@renderer/lib/api/exhibits'
import { unrecordedReason } from '@renderer/components/data/toolReportModel'

export interface ToolReportRecorder {
  // Reads the selected Exhibit again in main, and stores and signs its list.
  record: () => void
  pending: boolean
  // Why the last request for this Exhibit came to nothing.
  failure: string | null
}

// Read as tool report and Read with a newer adapter (#2299), held by the Data screen: Properties
// and the Tool report tab both offer it, and the strip unmounts the one not shown.
export function useToolReportRecorder(
  caseId: string,
  exhibitId: string | null
): ToolReportRecorder {
  const { recordToolReport } = useExhibitsMutations(caseId)
  const [failure, setFailure] = useState<{ exhibitId: string; message: string } | null>(null)
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set())
  // Selecting another row drops the answer, as the tab drops a Capture's.
  if (failure !== null && failure.exhibitId !== exhibitId) setFailure(null)

  function record() {
    if (exhibitId === null || pending.has(exhibitId)) return
    setFailure(null)
    setPending((current) => new Set(current).add(exhibitId))
    const settle = () =>
      setPending((current) => {
        const next = new Set(current)
        next.delete(exhibitId)
        return next
      })
    // The mutation cache reports a call that failed.
    void recordToolReport.mutateAsync(exhibitId).then((result) => {
      settle()
      const reason = unrecordedReason(result)
      if (reason !== null) setFailure({ exhibitId, message: `${reason} Nothing was recorded.` })
    }, settle)
  }

  return {
    record,
    pending: exhibitId !== null && pending.has(exhibitId),
    failure: failure?.message ?? null
  }
}
