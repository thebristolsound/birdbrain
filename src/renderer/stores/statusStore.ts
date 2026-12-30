import { create } from 'zustand'
import type { BackgroundBatch } from '@shared/ipc'

// The top bar's status popover, and what its closed control still has to say (#2124): the notice
// of a Batch that ended with failures opens the popover from outside it, and the control keeps a
// ring and a count until the Operator has opened it.

interface StatusState {
  popoverOpen: boolean
  // By Batch: the failures it ended with while the popover was closed.
  newFailures: Readonly<Record<string, { caseId: string; count: number }>>
}

export const useStatusStore = create<StatusState>(() => ({ popoverOpen: false, newFailures: {} }))

/** Opening the popover shows the Background Jobs list, so no failure is new after it. */
export function setStatusPopover(open: boolean): void {
  useStatusStore.setState(open ? { popoverOpen: true, newFailures: {} } : { popoverOpen: false })
}

export function addNewFailures({ batchId, caseId, counts }: BackgroundBatch): void {
  useStatusStore.setState(({ popoverOpen, newFailures }) =>
    popoverOpen
      ? {}
      : { newFailures: { ...newFailures, [batchId]: { caseId, count: counts.failed } } }
  )
}

/** Its Background Jobs went with a deleted Case, so the list holds nothing to look at. */
export function dropCaseFailures(caseId: string): void {
  useStatusStore.setState(({ newFailures }) => ({
    newFailures: Object.fromEntries(
      Object.entries(newFailures).filter(([, entry]) => entry.caseId !== caseId)
    )
  }))
}
