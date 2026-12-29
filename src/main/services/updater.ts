import { autoUpdater } from 'electron-updater'
import { app, type Session } from 'electron'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { proxyConfigFor } from '@main/services/egress'
import { isPrereleaseVersion } from '@main/services/settings'
import type {
  BirdbrainSettings,
  EgressSetting,
  ReleaseChannel,
  UpdateState,
  UpdateStatus
} from '@shared/types'
import { GITHUB_RELEASES_URL } from '@shared/constants'

// Update delivery. Wraps electron-updater's GitHub-provider `autoUpdater` and
// exposes a small state machine to the renderer. Downloads run only on explicit
// user action or under the auto-check policy, and only on platforms that can
// install an update (Windows NSIS, Linux AppImage, Linux deb) — everywhere else
// resolution is notify-only. Birdbrain is a forensic capture tool, so nothing
// ever restarts on its own: install happens via the explicit "Restart to
// update" action or naturally on next quit (autoInstallOnAppQuit; deb installs
// are explicit-only because they need a system password prompt). See
// docs/specs/2026-07-07-update-delivery-release-channels-design.md.

// Background check cadence: a short delay after launch, then every few hours.
const INITIAL_CHECK_DELAY_MS = 30_000
const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000

export interface UpdaterServiceDeps {
  // Broadcast a status transition to the renderer.
  emit: (status: UpdateStatus) => void
  // Current release channel, read from settings on demand.
  getChannel: () => ReleaseChannel
  // Whether background auto-checks are enabled (manual checks are always allowed).
  isAutoCheckEnabled: () => boolean
  // The Egress checks and downloads follow (ADR-0032, ruling 20 of 2026-10-10).
  getEgress: () => EgressSetting
  // The session electron-updater sends every request on. Defaults to its own
  // `netSession` (partition `electron-updater`); tests inject one.
  netSession?: () => Session
}

export interface UpdaterService {
  // Attach listeners, apply channel config, and arm the background schedule.
  start(): void
  // Latest status snapshot (renderer fetches this on mount, then listens for events).
  getStatus(): UpdateStatus
  // Run a check now. Resolves with the resulting status.
  check(): Promise<UpdateStatus>
  // Download the available update (auto-install platforms only). Progress
  // arrives via status events; resolves once the download settles.
  download(): Promise<void>
  // Quit and install a downloaded update. Only ever user-triggered.
  install(): void
  // Installs nothing for the rest of this process, at quit or on request. The downloaded file stays
  // in electron-updater's cache, where the next copy finds it. Works after dispose().
  skipInstallOnQuit(): void
  // React to a settings change: reconfigure the channel and/or reschedule checks.
  applySettingsChange(partial: Partial<BirdbrainSettings>): void
  // Tear down timers and listeners (app quit / tests).
  dispose(): void
}

// How was this Linux build installed? AppImage advertises itself via the
// APPIMAGE env var; for package installs electron-builder embeds a
// `package-type` file in the app resources, which is also what electron-updater
// reads to pick its DebUpdater. Archive installs (tar/zip) have neither.
type LinuxPackageFormat = 'appimage' | 'deb' | null

function detectLinuxPackageFormat(): LinuxPackageFormat {
  if (process.env.APPIMAGE) return 'appimage'
  try {
    const packageType = readFileSync(join(process.resourcesPath, 'package-type'), 'utf8').trim()
    if (packageType === 'deb') return 'deb'
  } catch {
    // No package-type file — not a package-manager install.
  }
  return null
}

// Can this build install an update itself, or only notify? The download/install
// path is gated on this flag; notify-only platforms surface a release link.
function detectSupportsAutoInstall(linuxFormat: LinuxPackageFormat): boolean {
  if (!app.isPackaged) return false
  switch (process.platform) {
    case 'win32':
      return true // NSIS full auto-update
    case 'linux':
      // AppImage replaces itself in place; deb installs via electron-updater's
      // DebUpdater (dpkg behind a system password prompt).
      return linuxFormat !== null
    default:
      return false // macOS blocked until Developer ID signing + notarization
  }
}

// The tag-push release workflow tags every release `v<version>`, so the release
// page for a resolved version is derivable without a metadata round-trip.
function releasePageUrl(version: string): string {
  return `${GITHUB_RELEASES_URL}/tag/v${version}`
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

interface DownloadRun {
  // Null while the download waits on the Egress.
  version: string | null
  // True from update-downloaded until downloadUpdate settles.
  arrived: boolean
}

export function createUpdaterService(deps: UpdaterServiceDeps): UpdaterService {
  const currentVersion = app.getVersion()
  const linuxFormat = process.platform === 'linux' ? detectLinuxPackageFormat() : null
  const isDebInstall = linuxFormat === 'deb'
  const supportsAutoInstall = detectSupportsAutoInstall(linuxFormat)
  // deb installs go through dpkg behind a system password prompt, so they must
  // never run implicitly at quit — only via the explicit "Restart to update".
  const installOnQuit = supportsAutoInstall && !isDebInstall
  // Only a packaged build has real release metadata to check against; in dev the
  // service stays inert (no checks, no schedule).
  const canCheck = app.isPackaged

  let status: UpdateStatus = { state: 'idle', currentVersion, supportsAutoInstall, installOnQuit }
  let initialTimer: ReturnType<typeof setTimeout> | null = null
  let intervalTimer: ReturnType<typeof setInterval> | null = null
  let listenersAttached = false
  let checkInProgress = false
  // The channel configure() last applied. `recheck` says it changed under a running
  // check, whose answer may then be for the channel the Operator left.
  let appliedChannel: ReleaseChannel | null = null
  let recheck = false
  // The downloads electron-updater holds, kept apart from `status`, which says only
  // what is on offer: a prerelease can still be downloading, or lie downloaded, after
  // the Operator has left Beta, while `status` already offers a stable release.
  //
  // The one download running, if any.
  let running: DownloadRun | null = null
  // The file a quit would install, unless `fileDropped`.
  let downloadedVersion: string | null = null
  // True from the start of a download until one finishes. electron-updater can empty its
  // cache at any point in between, so a failed download counts as having dropped the file.
  let fileDropped = false
  // Set by skipInstallOnQuit, and never cleared: the process is about to exit.
  let installSkipped = false
  // The version the Operator clicked Download for, until its download starts.
  let requestedVersion: string | null = null
  // Update traffic follows the Egress and fails closed. The proxy goes on the
  // session at start and on every change of the setting, whether or not this build
  // can check, with no direct fallback. A session the Egress has been Direct on since
  // launch is left as electron-updater made it; one that carried a proxy is reset to
  // direct. `egressApplied` is false once the session refused the change, and no
  // check or download runs then; it is a promise only while an apply is in flight.
  let netSessionTouched = false
  let egressApplied: boolean | Promise<boolean> = true
  // The Egress last put on the session, so a check notices a change of setting the
  // change event did not deliver, such as a settings file that reads again.
  let syncedKey: string | null = null

  const egressKey = (egress: EgressSetting): string =>
    egress.kind === 'direct' ? 'direct' : egress.kind === 'unavailable' ? '' : egress.proxyUrl

  // Build a status from scratch per transition so stale fields (availableVersion,
  // error, …) never leak across states.
  function base(state: UpdateState): UpdateStatus {
    return { state, currentVersion, supportsAutoInstall, installOnQuit }
  }

  function transition(next: UpdateStatus): void {
    status = next
    deps.emit(status)
  }

  // A prerelease, while the Operator is on Stable. The version text decides, because
  // the update events do not carry GitHub's own prerelease mark.
  function isOffChannel(version: string | null | undefined): boolean {
    return version != null && appliedChannel === 'stable' && isPrereleaseVersion(version)
  }

  // The only place that sets autoInstallOnAppQuit. electron-updater reads it twice:
  // right after update-downloaded, to add its quit handler, and again at quit. It
  // must be off from the start of a download until one finishes: the AppImage install
  // deletes the running app before it moves the downloaded file into place (#2680).
  function syncInstallOnQuit(): void {
    autoUpdater.autoInstallOnAppQuit =
      installOnQuit && !installSkipped && !fileDropped && !isOffChannel(downloadedVersion)
  }

  function skipInstallOnQuit(): void {
    installSkipped = true
    syncInstallOnQuit()
  }

  function attachListeners(): void {
    if (listenersAttached) return
    listenersAttached = true
    autoUpdater.on('checking-for-update', () => transition(base('checking')))
    // We read only `version`/`percent`; typing the params minimally avoids
    // depending on electron-updater's non-re-exported UpdateInfo/ProgressInfo.
    autoUpdater.on('update-available', (info: { version: string }) => {
      if (isOffChannel(info.version)) {
        // Found by a check that began on Beta, or numbered as a prerelease on Stable.
        if (status.state === 'checking' || status.state === 'available') {
          transition(base(recheck ? 'idle' : 'up-to-date'))
        }
        return
      }
      transition({
        ...base('available'),
        availableVersion: info.version,
        releaseNotesUrl: releasePageUrl(info.version)
      })
      // Auto-download when the platform can install in place AND the user has
      // background checking on — that's the "auto" in auto-update. With
      // auto-check off, downloading stays a deliberate click.
      void startDownload()
    })
    autoUpdater.on('update-not-available', () => transition(base('up-to-date')))
    autoUpdater.on('download-progress', (progress: { percent: number }) => {
      // Progress events carry no version, and a check may have found another one since.
      const version = running?.version ?? status.availableVersion
      if (isOffChannel(version)) return
      transition({
        ...base('downloading'),
        availableVersion: version,
        releaseNotesUrl: version ? releasePageUrl(version) : undefined,
        percent: progress.percent
      })
    })
    autoUpdater.on('update-downloaded', (info: { version: string }) => {
      if (running) running.arrived = true
      downloadedVersion = info.version
      fileDropped = false
      // Before this listener returns: electron-updater adds its quit handler next.
      syncInstallOnQuit()
      if (isOffChannel(info.version)) return
      transition({
        ...base('downloaded'),
        availableVersion: info.version,
        releaseNotesUrl: releasePageUrl(info.version)
      })
    })
    autoUpdater.on('error', (err) => {
      // The failure of a download Stable no longer wants must not hide what is on
      // offer. A check that fails meanwhile is still reported, by check() itself.
      if (isOffChannel(running?.version)) return
      transition({ ...base('error'), error: messageOf(err) })
    })
  }

  function configure(): void {
    autoUpdater.autoDownload = false
    appliedChannel = deps.getChannel()
    syncInstallOnQuit()
    // Channel selection rides on the GitHub prerelease flag. Set allowPrerelease
    // FIRST, then pin allowDowngrade false: electron-updater implicitly flips
    // allowDowngrade true whenever allowPrerelease is true, so the order matters.
    // `autoUpdater.channel` is intentionally never assigned — the GitHub provider
    // uses the prerelease flag, not named channel files.
    autoUpdater.allowPrerelease = appliedChannel === 'beta'
    autoUpdater.allowDowngrade = false
  }

  function syncEgress(): void {
    const egress = deps.getEgress()
    syncedKey = egressKey(egress)
    if (egress.kind === 'unavailable') {
      egressApplied = false
      transition({
        ...base('error'),
        error: 'The Egress setting could not be read. Choose an Egress in Settings → Network.'
      })
      return
    }
    if (egress.kind === 'direct' && !netSessionTouched) {
      egressApplied = true
      return
    }
    netSessionTouched = true
    const ses = deps.netSession ? deps.netSession() : autoUpdater.netSession
    const applying = ses.setProxy(proxyConfigFor(egress)).then(
      () => true,
      (err: unknown) => {
        transition({
          ...base('error'),
          error: `Update traffic could not follow the Egress: ${messageOf(err)}`
        })
        return false
      }
    )
    egressApplied = applying
    void applying.then((applied) => {
      if (egressApplied === applying) egressApplied = applied
    })
  }

  // Whether update traffic may go out: the session carries the current Egress. A
  // boolean when that is already settled, so a check goes out in the same tick.
  function egressReady(): boolean | Promise<boolean> {
    if (egressKey(deps.getEgress()) !== syncedKey) syncEgress()
    return egressApplied
  }

  // Waits on an apply, then asks egressReady again, so a check that waited on one
  // change does not go out while a later change is still applying.
  async function egressSettled(ready: false | Promise<boolean>): Promise<boolean> {
    let next: boolean | Promise<boolean> = ready
    while (next !== true) {
      if (!(await next)) return false
      next = egressReady()
    }
    return true
  }

  function clearTimers(): void {
    if (initialTimer) {
      clearTimeout(initialTimer)
      initialTimer = null
    }
    if (intervalTimer) {
      clearInterval(intervalTimer)
      intervalTimer = null
    }
  }

  function scheduleAutoChecks(): void {
    clearTimers()
    if (!canCheck || !deps.isAutoCheckEnabled()) return
    initialTimer = setTimeout(() => void check(), INITIAL_CHECK_DELAY_MS)
    intervalTimer = setInterval(() => void check(), CHECK_INTERVAL_MS)
  }

  async function check(): Promise<UpdateStatus> {
    if (!canCheck) return status
    // Short-circuit concurrent invocations (manual + scheduled can overlap).
    if (checkInProgress) return status
    checkInProgress = true
    try {
      const ready = egressReady()
      if (ready !== true && !(await egressSettled(ready))) return status
      // A channel change up to here is already in what this check asks for.
      recheck = false
      await autoUpdater.checkForUpdates()
    } catch (err) {
      // electron-updater normally emits 'error' before rejecting, which already
      // records the failure. Belt-and-braces: if a rejection arrives without a
      // prior 'error' event (e.g. a pre-emit network failure), the state won't
      // yet be 'error', so synthesize one to ensure the UI always gets feedback.
      if (status.state !== 'error') {
        transition({ ...base('error'), error: messageOf(err) })
      }
    } finally {
      checkInProgress = false
    }
    return recheck ? check() : status
  }

  // Whether the version on offer should download: the "auto" policy, or a click.
  function isDownloadWanted(): boolean {
    return (
      status.state === 'available' &&
      (deps.isAutoCheckEnabled() || requestedVersion === status.availableVersion)
    )
  }

  async function startDownload(): Promise<void> {
    // Only from a known-available update, on a platform that can install it,
    // and never twice concurrently — auto-download and a manual click can race
    // before the first progress event moves the state off 'available'.
    if (!canCheck || !supportsAutoInstall || running || !isDownloadWanted()) return
    const run: DownloadRun = { version: null, arrived: false }
    running = run
    try {
      const ready = egressReady()
      if (ready !== true && !(await egressSettled(ready))) return
      // The wait can outlast the offer: a channel change withdraws a prerelease.
      if (!isDownloadWanted()) return
      run.version = status.availableVersion ?? null
      requestedVersion = null
      fileDropped = true
      syncInstallOnQuit()
      await autoUpdater.downloadUpdate()
    } catch (err) {
      // Mirrors check(): 'error' usually fired already; synthesize one only if
      // the rejection arrived mid-download with no error event.
      if (
        !isOffChannel(run.version) &&
        (status.state === 'available' || status.state === 'downloading')
      ) {
        transition({ ...base('error'), error: messageOf(err) })
      }
    } finally {
      running = null
    }
    // A release found while this download ran could not start then. The same version
    // starts again only if its file arrived, so a download that ends with no event
    // cannot loop.
    if (run.arrived || run.version !== status.availableVersion) await startDownload()
  }

  async function download(): Promise<void> {
    if (status.state !== 'available') return
    // A click on the version already downloading asks for nothing more.
    if (running && !running.arrived && running.version === status.availableVersion) return
    requestedVersion = status.availableVersion ?? null
    await startDownload()
  }

  function install(): void {
    // Forensic safety: installing restarts the app, so it must be impossible to
    // reach without a fully downloaded update and an explicit user click.
    if (status.state !== 'downloaded' || installSkipped) return
    if (isDebInstall) {
      // isForceRunAfter relaunches the app once dpkg finishes — without it a
      // deb install would quit and leave the user to reopen Birdbrain manually.
      autoUpdater.quitAndInstall(false, true)
    } else {
      autoUpdater.quitAndInstall()
    }
  }

  function start(): void {
    attachListeners()
    configure()
    syncEgress()
    scheduleAutoChecks()
  }

  function applySettingsChange(partial: Partial<BirdbrainSettings>): void {
    if ('releaseChannel' in partial) {
      // A settings reset passes the channel whether or not it changed.
      if (checkInProgress && deps.getChannel() !== appliedChannel) recheck = true
      configure()
      // Withdraw a prerelease now: the check below may fail, or not run at all.
      if (isOffChannel(requestedVersion)) requestedVersion = null
      if (isOffChannel(status.availableVersion)) transition(base('idle'))
      void check()
    }
    if ('autoCheckForUpdates' in partial) {
      scheduleAutoChecks()
    }
    if ('egress' in partial) syncEgress()
  }

  function dispose(): void {
    clearTimers()
    autoUpdater.removeAllListeners('checking-for-update')
    autoUpdater.removeAllListeners('update-available')
    autoUpdater.removeAllListeners('update-not-available')
    autoUpdater.removeAllListeners('download-progress')
    autoUpdater.removeAllListeners('update-downloaded')
    autoUpdater.removeAllListeners('error')
    listenersAttached = false
  }

  return {
    start,
    getStatus: () => status,
    check,
    download,
    install,
    skipInstallOnQuit,
    applySettingsChange,
    dispose
  }
}
