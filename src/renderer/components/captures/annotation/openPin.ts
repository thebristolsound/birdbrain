import type { NotePin } from '@shared/types'
import { useAppStore } from '@renderer/stores/appStore'
import { usePinFocusStore } from '@renderer/components/captures/annotation/pinFocusStore'

// Opens what a pin is on with that pin selected and in view, for a pin reached from outside its
// screen: a pin note in Notes (#2540), a pin note search result (#2548). A Capture opens on its
// Screenshot view, and an image Exhibit in its editor on the Data screen (#2552). Returns the route
// the caller navigates to; the viewer takes the request once its layer loads, and shows its
// annotations again if they were hidden.
export function choosePin(pin: Pick<NotePin, 'captureId' | 'onImage'>, pinId: string) {
  const app = useAppStore.getState()
  usePinFocusStore.getState().choose(pin.captureId, pinId, true)
  if (pin.onImage) {
    app.openImageExhibit(pin.captureId)
    return '/cases/$caseId/data' as const
  }
  app.setSelectedCaptureId(pin.captureId)
  app.setActiveViewerTab('screenshot')
  return '/cases/$caseId/captures' as const
}
