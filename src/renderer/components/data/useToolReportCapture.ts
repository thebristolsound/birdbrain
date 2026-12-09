import { useState } from 'react'
import type { EnqueueResult } from '@shared/ipc'
import { useRecaptureMutations } from '@renderer/lib/api/recapture'

export interface ToolReportCapture {
  // The queue's answer to the row's last Capture, with main's reason for each rejection.
  sent: EnqueueResult | null
  sending: boolean
  send: (urls: string[], onQueued: () => void) => void
}

// Capture from the Tool report tab (#2443), held by the Data screen and not by the tab: the
// strip unmounts the tab when the Operator opens another of the row's tabs, and the mutation
// drops a per-call callback whose component has gone, with main's reasons in it. Selecting
// another row drops the answer.
export function useToolReportCapture(caseId: string, rowId: string | null): ToolReportCapture {
  const { enqueue } = useRecaptureMutations(caseId)
  const [answer, setAnswer] = useState<{ rowId: string | null; sent: EnqueueResult } | null>(null)
  const [answerRow, setAnswerRow] = useState(rowId)
  if (rowId !== answerRow) {
    setAnswerRow(rowId)
    setAnswer(null)
  }
  return {
    sent: answer?.rowId === rowId ? answer.sent : null,
    sending: enqueue.isPending,
    send: (urls, onQueued) =>
      enqueue.mutate(
        { urls },
        {
          onSuccess: (sent) => {
            setAnswer({ rowId, sent })
            onQueued()
          }
        }
      )
  }
}
