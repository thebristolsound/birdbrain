import type { BrowserFamily, CookieRejection, KnownEgress } from '@shared/types'
import type { ImportedCookie } from '@main/services/persona/cookieFiles'
import {
  createCdpClient,
  DEFAULT_COMMAND_TIMEOUT_MS,
  type CdpClient,
  type CdpClientOptions
} from '@main/services/launchedBrowser/cdpClient'
import type { CdpResult, CookieParam } from '@main/services/launchedBrowser/commands'
import {
  commandLineReader,
  killRefused,
  switchesRefusal,
  type KillProcess,
  type ReadCommandLine
} from '@main/services/launchedBrowser/commandLine'
import type { FoundBrowser } from '@main/services/launchedBrowser/discovery'
import { identifyBrowser } from '@main/services/launchedBrowser/identify'
import { buildLaunchArgs, type LaunchArgsInput } from '@main/services/launchedBrowser/launchArgs'
import {
  closePipe,
  closeRefused,
  defaultSpawn,
  isReadable,
  isWritable,
  LAUNCHER_TIMEOUTS,
  within,
  type SpawnBrowser
} from '@main/services/launchedBrowser/launcher'
import { openPersonaProfile, type PersonaProfile } from '@main/services/launchedBrowser/profiles'

// The seeding launch (spec, "Cookie seeding from the Persona import"; #1833), the one launch the
// ruling of 2026-10-11 lets run outside a Capture Session. It starts the browser on the Persona's
// profile with the launch list for the Egress and `--no-startup-window`, so it opens no window and
// loads no page, checks on Linux that nothing added a switch (commandLine.ts), writes the cookies
// with `Storage.setCookies`, and ends with `Browser.close`, which writes them to disk (probe P14).
// It sends no command that reads a cookie, and it puts no cookie value in an error, a log line or
// a file.

export const SEEDING_TIMEOUTS = {
  connectMs: LAUNCHER_TIMEOUTS.connectMs,
  setCookieMs: DEFAULT_COMMAND_TIMEOUT_MS,
  closeMs: LAUNCHER_TIMEOUTS.closeMs,
  killMs: LAUNCHER_TIMEOUTS.killMs
}

export interface SeedingRequest {
  browser: Pick<FoundBrowser, 'family' | 'label' | 'executablePath'>
  egress: KnownEgress
  sessionDataPath: string
  personaId: string
  cookies: readonly ImportedCookie[]
  signal?: AbortSignal
}

export interface SeedingResult {
  accepted: number
  // The lines the browser refused, each `rejected-by-session`.
  rejected: CookieRejection[]
}

export interface SeedingDeps {
  spawn?: SpawnBrowser
  // The known-answer suite passes its own builder.
  buildArgs?: (input: LaunchArgsInput) => string[]
  // Reads the browser process's command line; null leaves it unchecked, as on Windows.
  readCommandLine?: ReadCommandLine | null
  // Ends a refused browser whose launcher takes the kill; `process.kill` by default.
  killProcess?: KillProcess
  openPersonaProfile?: (
    sessionDataPath: string,
    personaId: string,
    family: BrowserFamily
  ) => PersonaProfile
  // The known-answer suite wraps the client to read its command log.
  connect?: (options: CdpClientOptions) => CdpClient
  timeouts?: Partial<typeof SEEDING_TIMEOUTS>
}

const SAME_SITE: Readonly<Record<ImportedCookie['sameSite'], CookieParam['sameSite']>> = {
  unspecified: undefined,
  no_restriction: 'None',
  lax: 'Lax',
  strict: 'Strict'
}

/**
 * One imported cookie as `Storage.setCookies` takes it. The protocol makes a subdomain cookie only
 * from a `domain` that starts with a period, and the Netscape parser keeps `example.com` as the
 * file wrote it, so a cookie that is not host-only gets the period. A host-only cookie gets a
 * `url`, derived as `cookieUrl` (personaSessions.ts) derives Electron's, and no `domain`.
 */
export function cookieParam(cookie: ImportedCookie): CookieParam {
  const { name, value, domain, hostOnly, path, secure, httpOnly, sameSite, expirationDate } = cookie
  const host = domain.replace(/^\./, '')
  const mappedSameSite = SAME_SITE[sameSite]
  return {
    name,
    value,
    ...(hostOnly
      ? { url: `${secure ? 'https' : 'http'}://${host}${path}` }
      : { domain: `.${host}` }),
    path,
    secure,
    httpOnly,
    ...(mappedSameSite ? { sameSite: mappedSameSite } : {}),
    ...(expirationDate !== undefined ? { expires: expirationDate } : {})
  }
}

// A SameSite=None cookie without Secure: when sent for #1833, Chrome for Testing 149 took one with
// no error and never sent it on, so the profile counts it refused rather than accepted.
function neverSent({ sameSite, secure }: ImportedCookie): boolean {
  return sameSite === 'no_restriction' && !secure
}

function codedError(message: string, code: string): Error {
  return Object.assign(new Error(message), { code })
}

function codeOf(error: unknown): unknown {
  return (error as { code?: unknown } | null)?.code
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function seconds(ms: number): string {
  return `${Math.round(ms / 1000)} seconds`
}

type ProcessExit = { code: number | null; signal: NodeJS.Signals | null }

/**
 * Fills the Persona's profile for one browser with `cookies` and returns once the browser has
 * closed with exit code 0. A cookie the browser answers with an error for is counted as
 * `rejected-by-session`; any other failure kills the browser and throws.
 */
export async function seedPersonaProfile(
  request: SeedingRequest,
  deps: SeedingDeps = {}
): Promise<SeedingResult> {
  const { browser, egress, sessionDataPath, personaId, cookies, signal } = request
  const {
    spawn = defaultSpawn,
    buildArgs = buildLaunchArgs,
    readCommandLine = commandLineReader(),
    killProcess,
    openPersonaProfile: openPersona = openPersonaProfile,
    connect = createCdpClient
  } = deps
  const timeouts = { ...SEEDING_TIMEOUTS, ...deps.timeouts }
  const { label } = browser
  const cancelled = (): Error =>
    codedError(`Birdbrain stopped ${label} while it filled the profile.`, 'BROWSER_SEEDING_STOPPED')
  if (signal?.aborted) throw cancelled()

  // Made on first use with password saving off, as a launch under the Persona makes it.
  const { profileDir } = openPersona(sessionDataPath, personaId, browser.family)
  const args = buildArgs({ profileDir, egress, windowless: true })
  const child = spawn(browser.executablePath, args, {
    stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
    detached: false
  })

  let spawnError: Error | undefined
  const exited = new Promise<ProcessExit>((resolve) => {
    child.once('exit', (code, exitSignal) => resolve({ code, signal: exitSignal }))
    // A child that never started has no exit to wait for.
    child.on('error', (error) => {
      if (child.pid !== undefined) return
      spawnError = error
      resolve({ code: null, signal: null })
    })
  })
  const onAbort = (): void => {
    child.kill('SIGKILL')
  }
  signal?.addEventListener('abort', onAbort, { once: true })

  try {
    if (child.pid === undefined) {
      // Node reports a failed spawn with an 'error' event on a later tick.
      await exited
      throw codedError(
        `${label} could not be started: ${spawnError?.message ?? 'no process'}`,
        'BROWSER_SPAWN_FAILED'
      )
    }
    const [, , , toBrowser, fromBrowser] = child.stdio ?? []
    if (!isWritable(toBrowser) || !isReadable(fromBrowser)) {
      throw codedError(`${label} could not be started: no debugging pipe.`, 'BROWSER_SPAWN_FAILED')
    }
    const client = connect({ toBrowser, fromBrowser })

    let version: CdpResult<'Browser.getVersion'>
    try {
      version = await client.send('Browser.getVersion', {}, { timeoutMs: timeouts.connectMs })
    } catch (error) {
      // A browser that finds its profile in use exits without answering (P14).
      switch (codeOf(error)) {
        case 'CDP_TIMEOUT':
          throw codedError(
            `${label} did not answer within ${seconds(timeouts.connectMs)}, so Birdbrain closed it.`,
            'BROWSER_NO_CONNECTION'
          )
        case 'CDP_DISCONNECTED':
          throw codedError(`${label} quit before it answered Birdbrain.`, 'BROWSER_NO_CONNECTION')
        default:
          throw error
      }
    }
    const identification = identifyBrowser(browser, version)
    if (!identification.ok) {
      throw codedError(
        identification.message,
        identification.code === 'unrecognized' ? 'BROWSER_UNRECOGNIZED' : 'BROWSER_BELOW_FLOOR'
      )
    }

    if (readCommandLine) {
      const refusal = await switchesRefusal({
        label,
        args,
        askProcesses: async () => {
          const { processInfo } = await client.send(
            'SystemInfo.getProcessInfo',
            {},
            { timeoutMs: timeouts.connectMs }
          )
          return processInfo
        },
        readCommandLine
      })
      if (refusal) {
        const killBrowser = (): void => killRefused(refusal, args, readCommandLine, killProcess)
        await closeRefused(client, exited, timeouts.closeMs, killBrowser, signal)
        throw refusal
      }
    }

    // One cookie per command, so a refusal names its line: the browser answers a command with an
    // error when it cannot make one of the cookies it was given.
    let accepted = 0
    const rejected: CookieRejection[] = []
    for (const cookie of cookies) {
      if (neverSent(cookie)) {
        rejected.push({ line: cookie.line, reason: 'rejected-by-session' })
        continue
      }
      try {
        await client.send(
          'Storage.setCookies',
          { cookies: [cookieParam(cookie)] },
          { timeoutMs: timeouts.setCookieMs }
        )
        accepted += 1
      } catch (error) {
        if (codeOf(error) !== 'CDP_COMMAND_FAILED') {
          throw codedError(
            `Birdbrain could not fill the ${label} profile: ${messageOf(error)}`,
            'BROWSER_SEEDING_FAILED'
          )
        }
        rejected.push({ line: cookie.line, reason: 'rejected-by-session' })
      }
    }

    // The exit is the answer that counts; the reply may never come once the browser goes.
    client.send('Browser.close', {}, { timeoutMs: timeouts.closeMs }).catch(() => {})
    if (!(await within(exited, timeouts.closeMs))) {
      throw codedError(
        `${label} did not close within ${seconds(timeouts.closeMs)}, so Birdbrain killed it, ` +
          'and its profile may not hold the cookies.',
        'BROWSER_DID_NOT_CLOSE'
      )
    }
    // A stop kills the browser while it writes the cookies out, and a crash ends it the same way.
    const exit = await exited
    if (signal?.aborted || exit.code !== 0 || exit.signal !== null) {
      throw codedError(
        `${label} did not close cleanly (${exit.signal ?? `exit code ${exit.code}`}), ` +
          'and its profile may not hold the cookies.',
        'BROWSER_DID_NOT_CLOSE'
      )
    }
    return { accepted, rejected }
  } catch (error) {
    child.kill('SIGKILL')
    closePipe(child)
    if (!(await within(exited, timeouts.killMs))) {
      throw codedError(`${label} did not exit after Birdbrain killed it.`, 'BROWSER_DID_NOT_EXIT')
    }
    throw signal?.aborted ? cancelled() : error
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
}
