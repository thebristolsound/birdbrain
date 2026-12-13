import { pathToFileURL } from 'url'
import { getStorageRoot } from '@main/services/storage'

// The storage root as a file URL, for the evidence viewers' attach check (#896, #953). Kept
// out of index.ts so it is reachable by tests, for the reason windowSize.ts gives.
//
// Null if storage is not initialised, so a throw cannot escape the attach handler before it
// refuses; attach then admits only the partition's own prefix. `windows` reads the root as a
// Windows path, and defaults to the host's convention, as `pathToFileURL` does when it is not
// given; a test passes true to read a network-share root on any host.
export function storageRootUrl(windows = process.platform === 'win32'): string | null {
  try {
    return pathToFileURL(getStorageRoot(), { windows }).href
  } catch {
    return null
  }
}
