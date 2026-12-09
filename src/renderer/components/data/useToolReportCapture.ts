import { useState } from 'react'
import type { EnqueueResult } from '@shared/ipc'
import { useRecaptureMutations } from '@renderer/lib/api/recapture'

export interface ToolReportCapture {
  // The queue's answer to the row's last Capture, with main's reason for each rejection.
  sent: EnqueueResult | null
  // The row's own Capture is waiting on the VPN warning or on main.
  sending: boolean
  send: (urls: string[], onQueued: () => void) => void
}

type RowId = string | null

// Capture from the Tool report tab (#2443), held by the Data screen and not by the tab: the
// strip unmounts the tab when the Operator opens another of the row's tabs, and main's reasons
// have to outlive it. Selecting another row drops the answers already in. The one enqueue
// mutation reports only its latest call, so each send keeps its own promise and its row: a
// Capture from another row neither disables this row's nor drops its answer.
export function useToolReportCapture(caseId: string, rowId: RowId): ToolReportCapture {
  const { enqueue } = useRecaptureMutations(caseId)
  const [answers, setAnswers] = useState<ReadonlyMap<RowId, EnqueueResult>>(() => new Map())
  const [pending, setPending] = useState<ReadonlySet<RowId>>(() => new Set())
  const [answerRow, setAnswerRow] = useState(rowId)
  if (rowId !== answerRow) {
    setAnswerRow(rowId)
    setAnswers(new Map())
  }
  return {
    sent: answers.get(rowId) ?? null,
    sending: pending.has(rowId),
    send: (urls, onQueued) => {
      const sender = rowId
      const settle = () =>
        setPending((rows) => {
          const next = new Set(rows)
          next.delete(sender)
          return next
        })
      setPending((rows) => new Set(rows).add(sender))
      // The mutation cache reports a failure, and a stop at the VPN warning is none.
      void enqueue.mutateAsync({ urls }).then((sent) => {
        settle()
        setAnswers((current) => new Map(current).set(sender, sent))
        onQueued()
      }, settle)
    }
  }
}
