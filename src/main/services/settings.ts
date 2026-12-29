import { existsSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { DEFAULT_UI_DENSITY, type BirdbrainSettings } from '@shared/types'
import {
  PartialBirdbrainSettingsSchema,
  SettingsUpdateSchema,
  StoredEgressSchema
} from '@shared/schemas'
import { DEFAULT_DEDUPE_WINDOW_SECONDS, DEFAULT_TSA_URL } from '@shared/constants'
import { logger } from '@main/services/logger'
import { validateIgnorePatternAsStored } from '@shared/urlPatterns'

let _app: typeof import('electron').app | null = null
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const electron = require('electron')
  _app = electron.app
} catch {
  /* not in Electron context (e.g. tests) */
}

// Keys the retired AI analysis feature wrote to settings.json. The schema
// strips them on read, but the file keeps them until something rewrites it,
// and `openRouterApiKey` is a live third-party credential (plain, or wrapped
// by safeStorage as `enc:<base64>`), so startup removes them explicitly.
const RETIRED_SETTINGS_KEYS = ['openRouterApiKey', 'defaultModel', 'analysisSystemPrompt'] as const

let settingsPath: string

// Choices the operator made while settings.json could not be read (#1169).
// updateSettings will not write over a file it cannot read, so without these
// the timestamping switch would be stuck in its fail-closed position until the
// file became readable. They apply for the rest of the session, including after
// the file becomes readable again, and are written out by the next save that
// succeeds; a restart before then discards them.
let unsavedChoices: Partial<BirdbrainSettings> = {}

const DEFAULT_SETTINGS: BirdbrainSettings = {
  captureScreenshots: true,
  dedupeWindowSeconds: DEFAULT_DEDUPE_WINDOW_SECONDS,
  ignoredUrlPatterns: [],
  storagePath: '',
  pendingStoragePath: '',
  theme: 'dark',
  reduceMotion: false,
  density: DEFAULT_UI_DENSITY,
  operatorName: '',
  operatorRole: '',
  operatorOrganization: '',
  tsaUrl: DEFAULT_TSA_URL,
  tsaEnabled: true,
  autoCaptureMode: 'notify',
  lastActiveCaseId: null,
  lastActiveSection: 'captures',
  hasCompletedOnboarding: false,
  detailsPanelCollapsed: false,
  custodySectionOpen: false,
  tooltipsSeen: {},
  onboardingChapters: {},
  isFreshInstall: false,
  demoCaseSeeded: false,
  launchedBrowserExecutable: '',
  launchedBrowserVersions: {},
  releaseChannel: 'stable',
  autoCheckForUpdates: true,
  egress: { kind: 'direct' },
  sharingRelayUrl: '',
  vpnWarningMutedNetworks: []
}

// A semver prerelease is signalled by a hyphen before any build-metadata `+`
// (e.g. `1.0.1-beta.11`). Beta testers install prerelease builds, so on first
// run they default to the beta channel rather than being parked on stable.
// Exported for unit testing the release-channel derivation.
export function isPrereleaseVersion(version: string): boolean {
  const core = version.split('+')[0]
  return core.includes('-')
}

export function initSettings(userDataPath: string): void {
  settingsPath = join(userDataPath, 'settings.json')
  // Set default storage path
  if (!DEFAULT_SETTINGS.storagePath) {
    DEFAULT_SETTINGS.storagePath = join(userDataPath, 'captures')
  }
  // Derive the first-run release channel from the installed build so prerelease
  // testers stay on beta. Never throws — falls back to the 'stable' default.
  try {
    const version = _app?.getVersion?.()
    if (version) {
      DEFAULT_SETTINGS.releaseChannel = isPrereleaseVersion(version) ? 'beta' : 'stable'
    }
  } catch {
    /* keep the 'stable' default */
  }
  // Latch the fresh-install determination (#404). No settings.json means this
  // launch is the first one, and only a fresh install ever auto-fires a tour
  // chapter. The determination has to be persisted here rather than re-derived
  // later, because the very next write creates the file and the signal is gone.
  // Runs last so the storagePath and releaseChannel derivations above are
  // already on DEFAULT_SETTINGS when they get written out.
  if (!existsSync(settingsPath)) {
    DEFAULT_SETTINGS.isFreshInstall = true
    try {
      writeFileSync(settingsPath, JSON.stringify(DEFAULT_SETTINGS, null, 2), 'utf-8')
    } catch (err) {
      // An unwritable userData directory is already fatal elsewhere; failing to
      // seed the file here only costs the tour, so never throw from init.
      logger.warn('settings', 'settings.fresh_install_seed_failed', undefined, err)
    }
  } else {
    removeRetiredSettings()
    logInvalidIgnorePatterns()
  }
}

// An edit can no longer store an ignored URL pattern that validateIgnorePatternAsStored
// refuses (#724), but one stored before that is kept rather than dropped. The count, never the
// patterns, is logged once per launch so the log shows the list holds such a rule. A file
// the schema rejects loads as defaults, so its patterns are not in force and are not counted.
function logInvalidIgnorePatterns(): void {
  let saved: unknown
  try {
    saved = JSON.parse(readFileSync(settingsPath, 'utf-8'))
  } catch {
    return
  }
  const parsed = PartialBirdbrainSettingsSchema.safeParse(saved)
  if (!parsed.success) return
  const { ignoredUrlPatterns = [] } = parsed.data
  const count = ignoredUrlPatterns.filter(
    (pattern) => !validateIgnorePatternAsStored(pattern).ok
  ).length
  if (count > 0) logger.warn('settings', 'settings.ignore_patterns_invalid', { count })
}

// Rewrites settings.json without the retired keys, leaving every other key as
// stored. A file that cannot be read or parsed is left alone: updateSettings
// refuses to write over an unreadable file for the same reason (#1169), and
// the next launch tries again.
function removeRetiredSettings(): void {
  let saved: unknown
  try {
    saved = JSON.parse(readFileSync(settingsPath, 'utf-8'))
  } catch {
    return
  }
  if (typeof saved !== 'object' || saved === null || Array.isArray(saved)) return
  const cleaned: Record<string, unknown> = { ...saved }
  const retired = RETIRED_SETTINGS_KEYS.filter((key) => Object.hasOwn(cleaned, key))
  if (retired.length === 0) return
  for (const key of retired) delete cleaned[key]
  try {
    writeFileSync(settingsPath, JSON.stringify(cleaned, null, 2), 'utf-8')
  } catch (err) {
    logger.warn('settings', 'settings.retired_fields_cleanup_failed', undefined, err)
  }
}

// zod 4 applies a field's `.default()` even under `.partial()`, so a parse
// fills in every key the input omitted. Keep only the keys the input carried,
// or an update of one field would reset the rest to their defaults.
function suppliedKeysOnly<T extends object>(input: object, data: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(data).filter(([key]) => Object.hasOwn(input, key))
  ) as Partial<T>
}

// Every other setting fails open to its default when the file will not load.
// The trusted-timestamping opt-out must not: falling back to the enabled default
// would put an operator who declined TSA disclosure back on the network without
// telling them, and the failure mode of the control is the whole point of it
// (#1169). Two failures, and the difference between them is whether the stored
// preference is visible at all:
//
//   - The JSON parsed but the schema rejected it. Every key is legible, so the
//     preference is known: an explicit `false` survives the fallback, and
//     anything else keeps the default, because "not off" is the only reading
//     that does not invent an intent the file does not carry.
//   - The file exists and could not be read or parsed at all. Nothing is
//     legible, so the preference is unknown rather than known-absent, and the
//     only safe reading of an unknown privacy preference is the restrictive one
//     — see the catch in getSettings().
function declinedTimestamping(saved: unknown): boolean {
  return (
    typeof saved === 'object' &&
    saved !== null &&
    (saved as { tsaEnabled?: unknown }).tsaEnabled === false
  )
}

// The Egress falls closed the same way (ADR-0032 rule 2). A file that parsed keeps
// a legible Egress, and one with no `egress` key predates the setting, so it was
// Direct. Anything else is unknown, and an unknown Egress sends nothing.
const UNAVAILABLE_EGRESS: BirdbrainSettings['egress'] = { kind: 'unavailable' }

function legibleEgress(saved: unknown): BirdbrainSettings['egress'] {
  if (typeof saved !== 'object' || saved === null || !('egress' in saved)) {
    return DEFAULT_SETTINGS.egress
  }
  const parsed = StoredEgressSchema.safeParse((saved as { egress: unknown }).egress)
  return parsed.success ? parsed.data : UNAVAILABLE_EGRESS
}

export function getSettings(): BirdbrainSettings {
  return { ...readStoredSettings(), ...unsavedChoices }
}

function readStoredSettings(): BirdbrainSettings {
  if (!settingsPath) throw new Error('Settings not initialized')
  if (!existsSync(settingsPath)) {
    return { ...DEFAULT_SETTINGS }
  }
  let raw: string
  try {
    raw = readFileSync(settingsPath, 'utf-8')
  } catch (err) {
    // The file's bytes are intact; this process cannot read them right now
    // (EACCES, EBUSY, an antivirus lock). The stored preference is unknown, so
    // the session falls closed like the parse failure below — but the decline is
    // not allowed to persist: updateSettings refuses to write over a file it
    // cannot read, so the operator's real preference is still on disk when the
    // lock clears (#1169 round-2 review). Once the operator has set the switch
    // this session, their choice governs timestamping and nothing fell closed.
    if (!('tsaEnabled' in unsavedChoices)) {
      logger.warn('settings', 'settings.unreadable_timestamping_fail_closed', undefined, err)
    }
    return { ...DEFAULT_SETTINGS, tsaEnabled: false, egress: UNAVAILABLE_EGRESS }
  }
  try {
    const saved: unknown = JSON.parse(raw)
    const parsed = PartialBirdbrainSettingsSchema.safeParse(saved)
    if (!parsed.success) {
      logger.warn('settings', 'settings.schema_invalid')
      return {
        ...DEFAULT_SETTINGS,
        tsaEnabled: !declinedTimestamping(saved),
        egress: legibleEgress(saved)
      }
    }
    return { ...DEFAULT_SETTINGS, ...suppliedKeysOnly(saved as object, parsed.data) }
  } catch {
    // A file that reads but will not parse — truncated by a kill mid-write
    // (updateSettings persists with a plain writeFileSync), trailing garbage,
    // not JSON at all. The operator's timestamping preference is unknown here,
    // not absent, so it falls closed: an activist who declined
    // must not be put back in contact with the TSA by a half-written file. Every
    // other setting still falls open, and the resulting state is visible in
    // Settings and Diagnostics and reversible with the switch.
    logger.warn('settings', 'settings.unreadable_timestamping_fail_closed')
    return { ...DEFAULT_SETTINGS, tsaEnabled: false, egress: UNAVAILABLE_EGRESS }
  }
}

// Thrown by updateSettings before anything is written, so the stored settings
// are unchanged. The settings:update handler reports it as a structured failure.
export class InvalidSettingsError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InvalidSettingsError'
  }
}

type ThemeListener = (theme: BirdbrainSettings['theme']) => void
const themeListeners = new Set<ThemeListener>()

// Fires after a write or held change moves the theme. The main window recolours its
// native chrome from this; the renderer already applied the theme itself before asking.
export function onThemeChange(listener: ThemeListener): () => void {
  themeListeners.add(listener)
  return () => {
    themeListeners.delete(listener)
  }
}

function notifyIfThemeChanged(before: BirdbrainSettings, after: BirdbrainSettings): void {
  if (before.theme === after.theme) return
  for (const listener of themeListeners) listener(after.theme)
}

type EgressListener = (egress: BirdbrainSettings['egress']) => void
const egressListeners = new Set<EgressListener>()

// Fires after a write or held change moves the Egress (ADR-0032). The sessions that
// carry the Wayback replay and update checks re-apply their proxy from this; a
// background render reads the setting when it starts.
export function onEgressChange(listener: EgressListener): () => void {
  egressListeners.add(listener)
  return () => {
    egressListeners.delete(listener)
  }
}

function notifyIfEgressChanged(before: BirdbrainSettings, after: BirdbrainSettings): void {
  if (JSON.stringify(before.egress) === JSON.stringify(after.egress)) return
  for (const listener of egressListeners) listener(after.egress)
}

function notifyChanges(before: BirdbrainSettings, after: BirdbrainSettings): void {
  notifyIfThemeChanged(before, after)
  notifyIfEgressChanged(before, after)
}

export function updateSettings(partial: Partial<BirdbrainSettings>): BirdbrainSettings {
  const parsed = SettingsUpdateSchema.safeParse(partial)
  if (!parsed.success) {
    throw new InvalidSettingsError(
      `Invalid settings: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`
    )
  }
  const refused = refusedIgnorePatterns(parsed.data.ignoredUrlPatterns)
  if (refused.length > 0) throw new InvalidSettingsError(`Invalid settings: ${refused.join('; ')}`)
  return writeSettings(suppliedKeysOnly(partial, parsed.data))
}

// The global ignore list gets the per-case list's check (#724; see validateIgnorePattern for
// why), plus surrounding whitespace (validateIgnorePatternAsStored). It applies only to
// entries the stored list does not already hold, counted per entry, so a second copy of a
// stored pattern is a new one. A pattern stored before the check is kept, and exempting it
// is what lets a list holding several be edited at all: every removal but the last leaves
// one in the list.
function refusedIgnorePatterns(patterns: string[] | undefined): string[] {
  if (!patterns) return []
  const stored = new Map<string, number>()
  for (const pattern of getSettings().ignoredUrlPatterns) {
    stored.set(pattern, (stored.get(pattern) ?? 0) + 1)
  }
  return patterns.flatMap((pattern, i) => {
    const left = stored.get(pattern) ?? 0
    if (left > 0) {
      stored.set(pattern, left - 1)
      return []
    }
    const result = validateIgnorePatternAsStored(pattern)
    return result.ok ? [] : [`ignoredUrlPatterns.${i}: ${result.reason}`]
  })
}

// The launched browser keys, which the settings edit above strips (SettingsUpdateSchema).
export function setLaunchedBrowserExecutable(executablePath: string): BirdbrainSettings {
  return writeSettings({ launchedBrowserExecutable: executablePath })
}

export function recordLaunchedBrowserVersion(
  executablePath: string,
  version: string
): BirdbrainSettings {
  const { launchedBrowserVersions } = getSettings()
  return writeSettings({
    launchedBrowserVersions: { ...launchedBrowserVersions, [executablePath]: version }
  })
}

export type StorageFolders = Pick<BirdbrainSettings, 'storagePath' | 'pendingStoragePath'>

// The storage folder and the one that waits for a restart, which the settings edit above strips.
export function setStorageFolders(folders: StorageFolders): BirdbrainSettings {
  return writeSettings(folders)
}

function writeSettings(supplied: Partial<BirdbrainSettings>): BirdbrainSettings {
  const before = getSettings()
  // Refuse to overwrite a settings file this process cannot read (#1169 round-2
  // review). The merge below is built on getSettings(), which falls back to the
  // defaults plus tsaEnabled: false when the read throws, so writing it would
  // persist an opt-out the operator never chose — and blank every other setting —
  // because of a transient lock. The change is held for the session instead (see
  // unsavedChoices). A file that will not parse is already lost and is still
  // rewritten: that is the recovery path the switch depends on.
  if (existsSync(settingsPath)) {
    try {
      readFileSync(settingsPath, 'utf-8')
    } catch (err) {
      unsavedChoices = { ...unsavedChoices, ...supplied }
      logger.warn('settings', 'settings.unreadable_write_refused', undefined, err)
      const held = getSettings()
      notifyChanges(before, held)
      return held
    }
  }
  const updated = { ...before, ...supplied }
  writeFileSync(settingsPath, JSON.stringify(updated, null, 2), 'utf-8')
  unsavedChoices = {}
  notifyChanges(before, updated)
  return updated
}

// `folders` stay as given: a change of storage folder waits for a restart (#2338).
export function resetSettings(folders?: StorageFolders): BirdbrainSettings {
  const before = getSettings()
  const defaults = { ...DEFAULT_SETTINGS, ...folders }
  writeFileSync(settingsPath, JSON.stringify(defaults, null, 2), 'utf-8')
  unsavedChoices = {}
  notifyChanges(before, defaults)
  return defaults
}

// For testing. Unsaved choices belong to the file they could not be written to.
export function setSettingsPath(path: string): void {
  settingsPath = path
  unsavedChoices = {}
}

export function getDefaultSettings(): BirdbrainSettings {
  return { ...DEFAULT_SETTINGS }
}
