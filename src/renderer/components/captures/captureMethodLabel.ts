import type { CaptureMethod } from '@shared/types'

// What a `launched-passive` Capture is called on screen, in ruling 47's words (#600): the
// Captured row of Capture details and the capture list's badge both print it.
export const LAUNCHED_PASSIVE_LABEL = 'Taken without a click'

// What a capture's method is called on screen. 'extension' has no label because
// it is the operator-witnessed baseline every other method departs from; the
// ones that do carry one must never be readable as an ordinary capture —
// 'background' saw the page without an operator watching, 'duplicate' (#827)
// saw nothing at all, and 'launched' was taken in a browser Birdbrain launched,
// whose records differ from an extension Capture's (#1816). 'launched-passive'
// was taken without a click, so it is never operator-witnessed. 'companion' was
// taken through the Companion in the Operator's own browser (#2380).
export const CAPTURE_METHOD_LABELS: Partial<Record<CaptureMethod, string>> = {
  background: 'Background',
  duplicate: 'Duplicate',
  launched: 'Launched browser',
  'launched-passive': LAUNCHED_PASSIVE_LABEL,
  companion: 'Companion'
}
