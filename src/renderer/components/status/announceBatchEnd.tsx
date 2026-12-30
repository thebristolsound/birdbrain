import type { BackgroundBatch } from '@shared/ipc'
import { notify } from '@renderer/lib/notify'
import { addNewFailures, setStatusPopover } from '@renderer/stores/statusStore'
import { batchEndText } from '@renderer/components/status/backgroundJobsModel'
import { WarningRing } from '@renderer/components/status/WarningRing'

/** Says once that a Batch ended with failures, and marks the status control (#2124, frame 4). */
export function announceBatchEnd(batch: BackgroundBatch): void {
  addNewFailures(batch)
  const { title, description } = batchEndText(batch)
  notify.attention(title, {
    description,
    wrap: true,
    icon: <WarningRing />,
    // Two Batches can end with the same counts.
    key: `${batch.batchId} ${batch.endedAt}`,
    action: { label: 'Show', onClick: show }
  })
}

function show(): void {
  // The toaster gives focus back to where it was before the press as soon as focus leaves it. That
  // must come first, or it would take focus from the popover, which closes when focus leaves it.
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
  setStatusPopover(true)
}
