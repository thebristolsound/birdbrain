import { resolve } from 'path'
import { logger } from '@main/services/logger'
import {
  getDefaultSettings,
  getSettings,
  setStorageFolders,
  type StorageFolders
} from '@main/services/settings'
import { getStorageRoot, initStorage } from '@main/services/storage'
import { checkStorageFolder } from '@main/services/storageFolderCheck'

// A change of storage folder takes effect at the next start (#2338). Until then the old folder
// takes every write, so a Capture can land there after the check that let the change through.
// The new folder waits in a setting of its own, and startup checks it once more.

function isFolderInUse(configured: string): boolean {
  return resolve(configured || getDefaultSettings().storagePath) === resolve(getStorageRoot())
}

// The settings that choosing `path` leads to. Throws a `StorageFolderRefusal` when the folder
// lacks a Case folder of the one in use, or when Cases can be in a configured folder that did not
// open: to replace that setting would leave them behind.
export async function chooseStorageFolder(path: string): Promise<StorageFolders> {
  const next = path || getDefaultSettings().storagePath
  const { storagePath } = getSettings()
  const configured = storagePath || getDefaultSettings().storagePath
  if (await checkStorageFolder(next, configured)) {
    return { storagePath: path, pendingStoragePath: '' }
  }
  return {
    // When the configured folder did not open, startup fell back to another. The check compared
    // with that one, so the next start has to open it to compare again.
    storagePath: isFolderInUse(storagePath) ? storagePath : getStorageRoot(),
    pendingStoragePath: next
  }
}

/**
 * Opens the storage folder that waits for a restart, when it still holds every Case folder. When
 * it does not, the folder in use stays and a notice says so. Runs at start, after `initStorage`
 * and before anything writes to the storage folder. Never throws.
 */
export async function openPendingStorageFolder(): Promise<void> {
  const { storagePath, pendingStoragePath } = getSettings()
  // After a fallback the change waits for a start that opens the folder it was compared with.
  if (!pendingStoragePath || !isFolderInUse(storagePath)) return
  const current = getStorageRoot()
  try {
    await checkStorageFolder(pendingStoragePath)
    initStorage(pendingStoragePath)
    setStorageFolders({ storagePath: pendingStoragePath, pendingStoragePath: '' })
  } catch (err) {
    initStorage(current)
    logger.warn('app', 'app.storage_change_refused', undefined, err)
    try {
      setStorageFolders({ storagePath, pendingStoragePath: '' })
    } catch {
      // The settings file takes no write. The change still waits, and the next start tries again.
    }
  }
}
