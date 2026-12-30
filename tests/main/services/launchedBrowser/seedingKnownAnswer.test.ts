import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChildProcess } from 'child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'fs'
import { createServer, type Server } from 'http'
import type { Socket } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import type { Session } from 'electron'
import { readWarc, type WarcRecord } from '../../../../src/packages/transaction-record/warcReader'
import { CREDENTIAL_MARKER } from '../../../../src/packages/transaction-record/writer'
import type { BrowserFamily, EgressSetting, PersonaImportResult } from '@shared/types'
import { closeDatabase, initDatabase } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { getCapture } from '@main/services/db/captureRepo'
import { createPersona } from '@main/services/db/personaRepo'
import { initManifest } from '@main/services/manifest'
import { ensureCaseDir, initStorage } from '@main/services/storage'
import { initSettings, updateSettings } from '@main/services/settings'
import { initInstallationId, resetInstallationId } from '@main/services/installationId'
import {
  createCaptureLifecycle,
  type LaunchedAdmissionRequest
} from '@main/services/captureLifecycle'
import { createSelectorLifecycle } from '@main/services/selectorLifecycle'
import { createSessionService } from '@main/services/session'
import { importCookies } from '@main/services/persona/personaSessions'
import { createCdpClient, type CdpClient } from '@main/services/launchedBrowser/cdpClient'
import { LAUNCHED_BROWSER_COMMANDS } from '@main/services/launchedBrowser/commands'
import { createLaunchedCaptures } from '@main/services/launchedBrowser/captures'
import { launchBrowser, type LaunchedBrowser } from '@main/services/launchedBrowser/launcher'
import { personaProfileDir } from '@main/services/launchedBrowser/profiles'
import { seedPersonaProfile } from '@main/services/launchedBrowser/seeding'
import {
  createLaunchedBrowserService,
  type LaunchedBrowserService
} from '@main/services/launchedBrowser/service'
import { processesNaming } from '../../../helpers/browserProcesses'
import {
  buildSuiteLaunchArgs,
  COMMAND_LINE_FORMS,
  INVENTED_SWITCH,
  NEVER_SENT,
  PINNED_BROWSER,
  PINNED_VERSION,
  realBrowserSkipReason,
  suiteSpawn,
  withSwitches,
  writeLauncher
} from '../../../helpers/launchedBrowserSuite'
import { startSocks5Fixture } from '../../../helpers/socks5Fixture'

// The known answers of a Persona's cookie import seeding its launched-browser profile (#1833;
// spec, "Cookie seeding from the Persona import"), against the pinned Chrome for Testing build
// under xvfb-run. The import is the real one on a stand-in partition; the seeding launch is the
// real service's, with the suite's spawn and a host rule that sends every name to the loopback
// fixture. A browser launched under each profile afterwards reads the fixture, which keeps the
// cookie values it receives in memory only. Without the build, or outside xvfb-run, the suite
// reports itself skipped and says why.

const skipReason = realBrowserSkipReason()
const FAMILY: BrowserFamily = 'chrome-for-testing'
const BROWSER = {
  family: FAMILY,
  label: 'Google Chrome for Testing',
  executablePath: PINNED_BROWSER ?? ''
}
const DIRECT: EgressSetting = { kind: 'direct' }
const LAUNCH_MS = 60_000
// Every host name resolves to the loopback fixture, so `example.com` and its subdomain are two
// sites on one server. The suite's launches carry it; no shipped list does.
const SUITE_ARGS = withSwitches(buildSuiteLaunchArgs, ['--host-resolver-rules=MAP * 127.0.0.1'])

// Known marker values, searched for afterwards; none is a real credential.
const DOMAIN_VALUE = 'SEED-DOMAIN-4b7e'
const HOST_ONLY_VALUE = 'SEED-HOSTONLY-c21a'
const REFUSED_VALUE = 'SEED-REFUSED-9d03'
const NONE_VALUE = 'SEED-NONE-5e8f'
const LAX_VALUE = 'SEED-LAX-0a6b'
const MARKERS = [DOMAIN_VALUE, HOST_ONLY_VALUE, REFUSED_VALUE, NONE_VALUE, LAX_VALUE]
const EXPIRY = 4102444800
// A Netscape export: a cookie for example.com and its subdomains, written with no leading period
// so Birdbrain adds it (line 2), one for example.com alone (line 3), and a `__Host-` cookie with a
// domain, which the browser cannot make (line 4).
const COOKIE_FILE = [
  '# Netscape HTTP Cookie File',
  `example.com\tTRUE\t/\tFALSE\t${EXPIRY}\tsid\t${DOMAIN_VALUE}`,
  `example.com\tFALSE\t/\tFALSE\t${EXPIRY}\tpref\t${HOST_ONLY_VALUE}`,
  `.example.com\tTRUE\t/\tTRUE\t${EXPIRY}\t__Host-refused\t${REFUSED_VALUE}`,
  ''
].join('\n')

interface EchoRequest {
  host: string
  path: string
  // Name to value, held in this process only.
  cookies: Map<string, string>
}

interface EchoFixture {
  port: number
  requests: EchoRequest[]
  close: () => Promise<void>
}

function parseCookieHeader(header: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>()
  for (const pair of (header ?? '').split(';')) {
    const at = pair.indexOf('=')
    if (at > 0) cookies.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim())
  }
  return cookies
}

// A loopback server that serves one page at `/echo` and records the cookies of every request.
async function startEchoFixture(): Promise<EchoFixture> {
  const requests: EchoRequest[] = []
  const sockets = new Set<Socket>()
  const server: Server = createServer((request, response) => {
    const path = (request.url ?? '/').split('?')[0]
    requests.push({
      host: request.headers.host ?? '',
      path,
      cookies: parseCookieHeader(request.headers.cookie)
    })
    if (path !== '/echo') {
      response.writeHead(204)
      response.end()
      return
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end('<!doctype html><meta charset="utf-8"><title>Echo</title><p>Echo</p>')
  })
  server.on('connection', (socket: Socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no TCP address')
  return {
    port: address.port,
    requests,
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy()
        server.close(() => resolve())
      })
  }
}

async function waitFor<T>(
  read: () => T | null | undefined | false | Promise<T | null | undefined | false>,
  what: string,
  timeoutMs = 15_000
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

function filesUnder(dir: string, skip: readonly string[]): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (skip.includes(path)) return []
    return statSync(path).isDirectory() ? filesUnder(path, skip) : [path]
  })
}

function header({ http }: WarcRecord, name: string): string[] {
  return (http?.headers ?? [])
    .filter(([field]) => field.toLowerCase() === name)
    .map(([, value]) => value)
}

interface SeedingSpawn {
  args: readonly string[]
  child: ChildProcess
}

interface Harness {
  service: LaunchedBrowserService
  spawns: SeedingSpawn[]
  clients: CdpClient[]
  sessionActive: () => boolean
}

describe.skipIf(skipReason !== null)(
  `Persona profile seeding known answers, Chrome for Testing ${PINNED_VERSION}` +
    (skipReason ? ` (skipped: ${skipReason})` : ''),
  () => {
    let root: string
    let sessionData: string
    let inputDir: string
    let cookieFile: string
    let caseId: string
    let echo: EchoFixture
    let harborDesk: string
    let quayOffice: string
    let imported: PersonaImportResult
    // Each argument any log call received, as text.
    const logged: string[] = []
    const launched: LaunchedBrowser[] = []
    const admitted: LaunchedAdmissionRequest[] = []
    const seedingClients: CdpClient[] = []

    const record = (...args: unknown[]): string => {
      logged.push(
        ...args.map((arg) => (arg instanceof Error ? `${arg.message} ${arg.stack}` : String(arg)))
      )
      return String(args[1])
    }
    const log = { info: record, warn: record, error: record }

    function harness(egress: EgressSetting): Harness {
      const spawns: SeedingSpawn[] = []
      const clients: CdpClient[] = []
      const session = createSessionService()
      const service = createLaunchedBrowserService({
        session,
        sessionDataPath: sessionData,
        readSettings: () => ({ operatorName: 'Known Answer', egress }),
        saveVersion: () => {},
        subscribeEgressChange: () => () => {},
        log,
        // A seeding run starts no other launch.
        launch: async () => {
          throw new Error('the seeding suite launched a browser for a Capture Session')
        },
        seed: (request) =>
          seedPersonaProfile(request, {
            buildArgs: SUITE_ARGS,
            spawn: (command, args, options) => {
              const child = suiteSpawn(command, args, options) as ChildProcess
              spawns.push({ args, child })
              return child
            },
            connect: (options) => {
              const client = createCdpClient(options)
              clients.push(client)
              seedingClients.push(client)
              return client
            }
          })
      })
      return { service, spawns, clients, sessionActive: () => session.snapshot().sessionActive }
    }

    // A stand-in for the Persona's Electron partition: it takes every cookie and keeps none.
    const partition = {
      cookies: { set: async () => {}, flushStore: async () => {} }
    } as unknown as Session

    async function launchUnder(personaId: string | undefined): Promise<LaunchedBrowser> {
      const browser = await launchBrowser(
        { browser: BROWSER, egress: { kind: 'direct' }, sessionDataPath: sessionData, personaId },
        { spawn: suiteSpawn, buildArgs: SUITE_ARGS }
      )
      launched.push(browser)
      return browser
    }

    // The first tab goes to `url` from its page; the engine's command list has no navigation.
    async function open(browser: LaunchedBrowser, url: string): Promise<EchoRequest> {
      const before = echo.requests.length
      await browser.firstTab.session.send('Runtime.evaluate', {
        expression: `location.href = ${JSON.stringify(url)}`
      })
      const { host, pathname } = new URL(url)
      return waitFor(
        () => echo.requests.slice(before).find((req) => req.host === host && req.path === pathname),
        `${url} to be requested`
      )
    }

    const site = (host: string): string => `http://${host}:${echo.port}/echo`

    beforeAll(async () => {
      root = mkdtempSync(join(tmpdir(), 'bb-seeding-ka-'))
      sessionData = join(root, 'sessionData')
      inputDir = join(root, 'input')
      mkdirSync(inputDir)
      cookieFile = join(inputDir, 'cookies.txt')
      writeFileSync(cookieFile, COOKIE_FILE)
      initStorage(join(root, 'captures'))
      await initDatabase(':memory:')
      resetInstallationId()
      initInstallationId(root)
      initSettings(root)
      updateSettings({ operatorName: 'Known Answer', operatorRole: '', operatorOrganization: '' })
      caseId = createCase({ name: 'Seeding known answers', description: '' }).id
      ensureCaseDir(caseId)
      initManifest(join(root, 'captures', caseId))
      harborDesk = createPersona({ label: 'Harbor Desk' }).id
      quayOffice = createPersona({ label: 'Quay Office' }).id
      echo = await startEchoFixture()
    })

    afterAll(async () => {
      for (const browser of launched) browser.kill()
      await Promise.all(launched.map(({ exited }) => exited))
      await waitFor(() => processesNaming(sessionData).length === 0, 'the browsers to exit')
      await echo?.close()
      closeDatabase()
      if (root) rmSync(root, { recursive: true, force: true })
    }, 30_000)

    describe('an import for Harbor Desk, then a browser on each profile', () => {
      let seeding: Harness
      let browserProcessExited: boolean | undefined

      beforeAll(async () => {
        seeding = harness(DIRECT)
        imported = await importCookies(harborDesk, cookieFile, {
          fromPartition: () => partition,
          seedProfiles: async (cookies) => {
            const result = await seeding.service.seedPersonaProfiles(harborDesk, [BROWSER], cookies)
            const [spawned] = seeding.spawns
            browserProcessExited = spawned
              ? spawned.child.exitCode !== null || spawned.child.signalCode !== null
              : undefined
            return result
          }
        })
      }, LAUNCH_MS)

      it("fills the partition and Harbor Desk's profile, and counts the cookie the browser refused", () => {
        expect(imported).toMatchObject({ accepted: 3, rejected: [] })
        expect(imported.profiles).toEqual({
          state: 'seeded',
          stores: [
            {
              family: FAMILY,
              label: 'Google Chrome for Testing',
              state: 'seeded',
              accepted: 2,
              rejected: [{ line: 4, reason: 'rejected-by-session' }]
            }
          ]
        })
      })

      it("starts one windowless launch on Harbor Desk's profile, with sync and password saving off", () => {
        const profileDir = personaProfileDir(sessionData, harborDesk, FAMILY)
        expect(seeding.spawns).toHaveLength(1)
        const [{ args }] = seeding.spawns
        expect(args).toEqual(
          SUITE_ARGS({ profileDir, egress: { kind: 'direct' }, windowless: true })
        )
        expect(args.at(-1)).toBe('--no-startup-window')
        expect(args).not.toContain('about:blank')
        expect(args).toContain('--disable-sync')
        const preferences = JSON.parse(
          readFileSync(join(profileDir, 'Default', 'Preferences'), 'utf8')
        ) as Record<string, unknown>
        // The browser rewrote the file it was given, and kept the preference.
        expect(Object.keys(preferences).length).toBeGreaterThan(1)
        expect(preferences.credentials_enable_service).toBe(false)
      })

      it('sends the version, one cookie per command and the close, and opens no page', () => {
        expect(seeding.clients).toHaveLength(1)
        expect(seeding.clients[0].commandLog()).toEqual([
          'Browser.getVersion',
          'SystemInfo.getProcessInfo',
          'Storage.setCookies',
          'Storage.setCookies',
          'Storage.setCookies',
          'Browser.close'
        ])
        expect(echo.requests).toEqual([])
        expect(seeding.sessionActive()).toBe(false)
        expect(seeding.service.status()).toEqual({ state: 'none' })
      })

      it('has let the browser process exit by the time the import returns', () => {
        expect(browserProcessExited).toBe(true)
      })

      it(
        "sends the seeded cookies in Harbor Desk's first request, and its Capture holds the marker in their place",
        async () => {
          await waitFor(
            () => processesNaming(personaProfileDir(sessionData, harborDesk, FAMILY)).length === 0,
            'the seeding browser to exit'
          )
          const lifecycle = createCaptureLifecycle({
            selectorLifecycle: createSelectorLifecycle({ emitRematched: () => {} }),
            egressIsDirect: () => true,
            fetchTlsCertChain: async () => null
          })
          const captures = createLaunchedCaptures({
            sink: {
              screenLaunched: (id, url, committedUrl) =>
                lifecycle.screenLaunched(id, url, committedUrl),
              abandonedLaunched: (url) => lifecycle.abandonedLaunched(url),
              admit: (request) => {
                admitted.push(request)
                return lifecycle.admit(request)
              }
            },
            activeCaseId: () => caseId,
            birdbrainVersion: 'known-answer',
            citationOf: (id) => getCapture(id)?.exhibitCitation ?? '',
            onChange: () => {},
            log
          })
          captures.setEgress({ kind: 'direct' })
          const browser = await launchBrowser(
            {
              browser: BROWSER,
              egress: { kind: 'direct' },
              sessionDataPath: sessionData,
              personaId: harborDesk,
              hooks: { onRecordedSession: captures.onRecordedSession }
            },
            { spawn: suiteSpawn, buildArgs: SUITE_ARGS }
          )
          launched.push(browser)
          captures.attach(browser.client, browser.identity, browser.firstTab, browser.connection)
          try {
            const first = await open(browser, site('example.com'))
            expect(echo.requests[0]).toBe(first)
            expect(first.cookies).toEqual(
              new Map([
                ['sid', DOMAIN_VALUE],
                ['pref', HOST_ONLY_VALUE]
              ])
            )

            const tab = browser.firstTab.targetId
            await waitFor(
              () =>
                captures.decorate([{ targetId: tab, title: '', url: '' }])[0].refusal === undefined,
              'the page to commit'
            )
            expect(await captures.capture(tab, { scrollToLoad: false })).toMatchObject({
              state: 'captured'
            })
            const { transactionRecord } = admitted.at(-1) as LaunchedAdmissionRequest
            const records = readWarc(transactionRecord as Buffer)
            const request = records.find(
              (r) =>
                r.warc('WARC-Type') === 'request' &&
                r.warc('WARC-Target-URI') === site('example.com')
            )
            expect(request).toBeDefined()
            expect(header(request as WarcRecord, 'cookie')).toEqual([CREDENTIAL_MARKER])
            const inflated = records.map((r) => r.inflated.toString('latin1')).join('')
            for (const marker of MARKERS) expect(inflated).not.toContain(marker)

            // A cookie for example.com and its subdomains reaches the subdomain; the host-only
            // one does not.
            const sub = await open(browser, site('sub.example.com'))
            expect(sub.cookies).toEqual(new Map([['sid', DOMAIN_VALUE]]))
          } finally {
            captures.dispose()
            await browser.stop()
          }
        },
        LAUNCH_MS
      )

      it(
        "sends none of Harbor Desk's cookies from Quay Office's profile or a throwaway one",
        async () => {
          for (const personaId of [quayOffice, undefined]) {
            const browser = await launchUnder(personaId)
            try {
              const request = await open(browser, site('example.com'))
              expect(request.cookies).toEqual(new Map())
              expect((await open(browser, site('sub.example.com'))).cookies).toEqual(new Map())
            } finally {
              await browser.stop()
            }
          }
        },
        LAUNCH_MS
      )
    })

    it(
      'starts no seeding launch, and says why, when the proxy accepts no connection',
      async () => {
        const stopped = await startSocks5Fixture()
        await stopped.close()
        const before = echo.requests.length
        const h = harness({ kind: 'proxy', proxyUrl: stopped.url, label: 'SOCKS5 fixture' })
        const result = await importCookies(quayOffice, cookieFile, {
          fromPartition: () => partition,
          seedProfiles: (cookies) => h.service.seedPersonaProfiles(quayOffice, [BROWSER], cookies)
        })
        expect(result.profiles).toEqual({
          state: 'not-seeded',
          reason: 'not-started',
          message: expect.stringContaining(stopped.url)
        })
        expect(h.spawns).toEqual([])
        expect(echo.requests.length).toBe(before)
      },
      LAUNCH_MS
    )

    it(
      'counts a SameSite=None cookie without Secure refused, and the profile never sends it',
      async () => {
        const pierSide = createPersona({ label: 'Pier Side' }).id
        const h = harness(DIRECT)
        const cookie = (line: number, name: string, value: string) => ({
          line,
          name,
          value,
          domain: '.example.com',
          hostOnly: false,
          path: '/',
          secure: false,
          httpOnly: false,
          expirationDate: EXPIRY
        })
        const result = await h.service.seedPersonaProfiles(
          pierSide,
          [BROWSER],
          [
            { ...cookie(1, 'cross', NONE_VALUE), sameSite: 'no_restriction' },
            { ...cookie(2, 'lax', LAX_VALUE), sameSite: 'lax' }
          ]
        )
        expect(result).toEqual({
          state: 'seeded',
          stores: [
            {
              family: FAMILY,
              label: 'Google Chrome for Testing',
              state: 'seeded',
              accepted: 1,
              rejected: [{ line: 1, reason: 'rejected-by-session' }]
            }
          ]
        })
        expect(h.clients[0].commandLog()).toEqual([
          'Browser.getVersion',
          'SystemInfo.getProcessInfo',
          'Storage.setCookies',
          'Browser.close'
        ])
        await waitFor(
          () => processesNaming(personaProfileDir(sessionData, pierSide, FAMILY)).length === 0,
          'the seeding browser to exit'
        )
        const browser = await launchUnder(pierSide)
        try {
          const request = await open(browser, site('example.com'))
          expect(request.cookies).toEqual(new Map([['lax', LAX_VALUE]]))
        } finally {
          await browser.stop()
        }
      },
      LAUNCH_MS
    )

    describe.each(COMMAND_LINE_FORMS)('with the command line %s', (form, busAddress) => {
      beforeEach(() => vi.stubEnv('DBUS_SESSION_BUS_ADDRESS', busAddress))
      afterEach(() => vi.unstubAllEnvs())

      it(
        "fills a profile through a browser that runs with Birdbrain's arguments and nothing else",
        async () => {
          const persona = createPersona({ label: `Tide Gate ${form}` }).id
          const result = await importCookies(persona, cookieFile, {
            fromPartition: () => partition,
            seedProfiles: (cookies) =>
              harness(DIRECT).service.seedPersonaProfiles(persona, [BROWSER], cookies)
          })
          expect(result.profiles).toMatchObject({ stores: [{ state: 'seeded', accepted: 2 }] })
        },
        LAUNCH_MS
      )

      it.each(['in its place', 'as its child'] as const)(
        'writes no cookie through a launcher that adds a switch and starts the browser %s',
        async (starts) => {
          const persona = createPersona({ label: `Lock Gate ${form} ${starts}` }).id
          const h = harness(DIRECT)
          const executablePath = writeLauncher(join(root, `launcher ${starts}`), starts)
          const result = await importCookies(persona, cookieFile, {
            fromPartition: () => partition,
            seedProfiles: (cookies) =>
              h.service.seedPersonaProfiles(persona, [{ ...BROWSER, executablePath }], cookies)
          })
          expect(result.profiles).toEqual({
            state: 'seeded',
            stores: [
              {
                family: FAMILY,
                label: 'Google Chrome for Testing',
                state: 'failed',
                message:
                  'Google Chrome for Testing started with more than the switches Birdbrain set: ' +
                  `${INVENTED_SWITCH}. Birdbrain closed it. Choose the browser program itself in ` +
                  'Settings → Capture, not a launcher that adds switches.'
              }
            ]
          })
          expect(h.clients[0].commandLog()).toEqual([
            'Browser.getVersion',
            'SystemInfo.getProcessInfo',
            'Browser.close'
          ])
          const profileDir = personaProfileDir(sessionData, persona, FAMILY)
          await waitFor(() => processesNaming(profileDir).length === 0, 'the browser to exit')
          expect(existsSync(profileDir)).toBe(true)
        },
        LAUNCH_MS
      )
    })

    describe('after every run above', () => {
      it('sent no seeding command outside the list, and none the engine must never send', () => {
        const sent = new Set(seedingClients.flatMap((client) => client.commandLog()))
        expect(seedingClients.length).toBeGreaterThan(0)
        for (const method of sent) expect(LAUNCHED_BROWSER_COMMANDS).toContain(method)
        for (const method of [...NEVER_SENT, 'Target.createTarget', 'Page.navigate']) {
          expect(sent.has(method as never)).toBe(false)
        }
      })

      it('left no seeded value in a log line or in a file outside the browser profiles', () => {
        // The browser profiles hold the cookies, as they must; the input file is the Operator's.
        const files = filesUnder(root, [join(sessionData, 'launched-browsers'), inputDir])
        expect(files.length).toBeGreaterThan(0)
        const haystacks = [
          ...logged,
          JSON.stringify(imported),
          ...files.map((path) => readFileSync(path).toString('latin1'))
        ]
        for (const marker of MARKERS) {
          for (const haystack of haystacks) expect(haystack).not.toContain(marker)
        }
      })
    })
  }
)
