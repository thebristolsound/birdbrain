import type { UseNavigateResult } from '@tanstack/react-router'
import type { DeepLinkTarget } from '@shared/ipc'
import { useAppStore } from '@renderer/stores/appStore'

// Opens what a birdbrain:// link names. `navigate` is passed in because the root route's own hook
// calls this, and importing the router here would close an import cycle.
export async function followDeepLink(
  target: DeepLinkTarget,
  navigate: UseNavigateResult<string>
): Promise<void> {
  if (target === 'settings-operator') {
    await navigate({ to: '/settings', search: { section: 'operator' } })
    return
  }
  if (typeof target !== 'object') {
    await navigate({ to: target === 'settings' ? '/settings' : '/' })
    return
  }
  await navigate({
    to: '/cases/$caseId/captures',
    params: { caseId: target.caseId },
    search: { captureId: target.captureId }
  })
  useAppStore.getState().setSelectedCaptureId(target.captureId)
}
