import type { CaptureMethod } from '@shared/types'

// What a capture's method is called on screen. 'extension' has no label because
// it is the operator-witnessed baseline every other method departs from; the
// ones that do carry one must never be readable as an ordinary capture —
// 'background' saw the page without an operator watching, 'duplicate' (#827)
// saw nothing at all, and 'launched' was taken in a browser Birdbrain launched,
// whose records differ from an extension Capture's (#1816).
export const CAPTURE_METHOD_LABELS: Partial<Record<CaptureMethod, string>> = {
  background: 'Background',
  duplicate: 'Duplicate',
  launched: 'Launched browser'
}
