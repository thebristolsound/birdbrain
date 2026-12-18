import { useAppStore } from '@renderer/stores/appStore'
import { usePinFocusStore } from '@renderer/components/captures/annotation/pinFocusStore'

// Opens a Capture on its Screenshot view with one pin selected and in view, for a pin reached from
// outside the Captures screen: a pin note in Notes (#2540), a pin note search result (#2548). The
// caller then navigates to the Captures route; the viewer takes the request once its layer loads.
export function choosePinOnScreenshot(captureId: string, pinId: string): void {
  const app = useAppStore.getState()
  app.setSelectedCaptureId(captureId)
  app.setActiveViewerTab('screenshot')
  usePinFocusStore.getState().choose(captureId, pinId)
}
