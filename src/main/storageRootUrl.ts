import { pathToFileURL } from 'url'
import { getStorageRoot } from '@main/services/storage'

// The storage root as a file URL, for the evidence viewers' attach check (#896, #953). Kept
// out of index.ts so it is reachable by tests, for the reason windowSize.ts gives.
//
// Null if storage is not initialised, so a throw cannot escape the attach handler before it
// refuses; attach then admits only the partition's own prefix. The root is read as a Windows
// path only on `win32`, so a network-share root becomes `file://host/share/...`; `platform`
// defaults to the host's, and a test passes one to pin both readings on any host.
export function storageRootUrl(platform: NodeJS.Platform = process.platform): string | null {
  try {
    return pathToFileURL(getStorageRoot(), { windows: platform === 'win32' }).href
  } catch {
    return null
  }
}
