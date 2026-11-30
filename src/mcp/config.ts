import { existsSync, readFileSync } from 'fs'
import { join, resolve } from 'path'
import type { z } from 'zod'
import { PartialBirdbrainSettingsSchema } from '@shared/schemas'

export interface McpConfig {
  userDataPath: string
  dbPath: string
  storageRoot: string
}

// The data folder is required rather than guessed: Electron derives it from the
// app name, which differs between a dev build (`birdbrain`) and a packaged one
// (`Birdbrain`), and this process has no `app` to ask.
export function resolveConfig(argv: string[], env: NodeJS.ProcessEnv): McpConfig {
  const flag = argv.indexOf('--user-data')
  const given = flag >= 0 ? argv[flag + 1] : env.BIRDBRAIN_USER_DATA
  if (!given) {
    throw new Error(
      'No Birdbrain data folder given. Pass --user-data <path> or set BIRDBRAIN_USER_DATA.'
    )
  }
  const userDataPath = resolve(given)
  const dbPath = join(userDataPath, 'birdbrain.db')
  if (!existsSync(dbPath)) {
    throw new Error(`No Birdbrain database at ${dbPath}`)
  }
  const storageRoot = readStoragePath(userDataPath) || join(userDataPath, 'captures')
  if (!existsSync(storageRoot)) {
    throw new Error(`Birdbrain storage folder ${storageRoot} does not exist`)
  }
  return { userDataPath, dbPath, storageRoot }
}

// Reads settings.json directly: initSettings would rewrite the file (#404's
// fresh-install latch, the retired-key cleanup), and this process never writes.
// A file the app would reject, unparseable or failing the settings schema, reads
// as no saved settings, as the app's own fallback to its defaults does.
function readSavedSettings(
  userDataPath: string
): z.infer<typeof PartialBirdbrainSettingsSchema> | null {
  const settingsPath = join(userDataPath, 'settings.json')
  if (!existsSync(settingsPath)) return null
  let saved: unknown
  try {
    saved = JSON.parse(readFileSync(settingsPath, 'utf-8'))
  } catch {
    return null
  }
  const parsed = PartialBirdbrainSettingsSchema.safeParse(saved)
  return parsed.success ? parsed.data : null
}

function readStoragePath(userDataPath: string): string {
  return readSavedSettings(userDataPath)?.storagePath ?? ''
}

// The name `trimmedOperatorName` gives the app for the same file, read at each call
// because the operator can save one while the server runs. With no saved settings it
// is blank, the app's default.
export function readOperatorName(userDataPath: string): string {
  return readSavedSettings(userDataPath)?.operatorName?.trim() ?? ''
}
