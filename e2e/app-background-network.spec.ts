import { test, expect, launchBirdbrain, readyPage } from './fixtures/electronApp'
import { createCase, mhtmlPage, seedCapture, serverToken } from './fixtures/seed'
import { access, mkdtemp, readFile, readdir, rm, writeFile } from 'fs/promises'
import { createServer } from 'http'
import { createServer as createTcpServer, type AddressInfo } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import type { ElectronApplication, Page } from '@playwright/test'
// @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
import { prepareProfile } from '../scripts/dev-seed/profile.mjs'
import { createStoredZip } from '@main/services/zip'
import { readStoredZip } from '@main/services/zipRead'
import { LEGACY_HTML_PARTITION, MHTML_PARTITION, WAYBACK_PARTITION } from '@shared/constants'

// What Chromium sends on its own, outside every request filter and session proxy (#2592, #935).
// The witness is Chromium's network log, recorded from process start. A zero in it counts only
// beside a control: traffic the test causes itself, in the same process and the same log.

type NetLog = {
  constants?: { logEventTypes?: Record<string, number> }
  events?: { type: number; params?: Record<string, unknown> }[]
}

/**
 * The `param` of every event of one type in a finished network log. Throws, with a message for
 * each case, when the log is missing, broken, or does not hold the control's own traffic.
 */
async function logged(
  path: string,
  eventType: string,
  param: 'host' | 'url',
  isControl: (value: string) => boolean
): Promise<string[]> {
  const text = await readFile(path, 'utf-8').catch(() => {
    throw new Error(`there is no network log at ${path}`)
  })
  let log: NetLog
  try {
    log = JSON.parse(text)
  } catch (err) {
    throw new Error(`the network log does not parse: ${err}`, { cause: err })
  }
  if (!log?.events?.length) throw new Error('the network log holds no events')
  const type = log.constants?.logEventTypes?.[eventType]
  if (typeof type !== 'number') throw new Error(`the network log does not know ${eventType}`)
  const values = log.events
    .filter((event) => event.type === type)
    .map(({ params }) => params?.[param])
    .filter((value) => typeof value === 'string')
  if (!values.some(isControl)) {
    throw new Error(`the network log holds no ${eventType} event of the control`)
  }
  return values
}

/** A port on loopback that nothing listens on. */
async function closedPort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  await new Promise((resolve) => server.close(resolve))
  return port
}

/** A profile whose settings start no request of the app's own: no timestamps, no update check. */
async function quietProfile(root: string, settings: object = {}): Promise<string> {
  const profile = await mkdtemp(join(root, 'profile-'))
  await prepareProfile(profile, { operatorName: 'E2E Test Operator' })
  const file = join(profile, 'settings.json')
  const saved = JSON.parse(await readFile(file, 'utf-8'))
  await writeFile(
    file,
    JSON.stringify({ ...saved, tsaEnabled: false, autoCheckForUpdates: false, ...settings })
  )
  return profile
}

function launchLogged(profile: string, logPath: string): Promise<ElectronApplication> {
  return launchBirdbrain(profile, { BIRDBRAIN_E2E_SHARING_OFF: '1' }, [`--log-net-log=${logPath}`])
}

const isDictionary = (url: string): boolean => new URL(url).pathname.endsWith('.bdic')

async function dictionaryFiles(profile: string): Promise<string[]> {
  return (await readdir(profile, { recursive: true })).filter((name) => name.endsWith('.bdic'))
}

/** An empty dictionary server. It answers 404, so the control stores no file. */
async function startDictionaryServer() {
  const requests: string[] = []
  const server = createServer((req, res) => {
    requests.push(req.url ?? '')
    res.writeHead(404).end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
  return { origin, requests, stop: () => new Promise((resolve) => server.close(resolve)) }
}

async function typeMisspelledNote(page: Page): Promise<void> {
  await createCase(page, 'Spelling')
  await page.click('button[aria-label="Notes"]')
  await page.getByTestId('notes-new-button').click()
  const body = page.getByTestId('note-body-input')
  await body.click()
  await body.pressSequentially('Ths sentense has mispelled words ')
  await expect(body).toContainText('Ths sentense has mispelled words')
}

test.describe('spelling dictionary', () => {
  let dir: string
  let server: Awaited<ReturnType<typeof startDictionaryServer>>

  test.beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'birdbrain-dictionary-'))
    server = await startDictionaryServer()
  })

  test.afterEach(async () => {
    await server.stop()
    await rm(dir, { recursive: true, force: true })
  })

  // One launch: type in a note, wait, then have a test session ask the loopback server for a
  // dictionary. French, because the locale's own dictionary may be stored already.
  async function dictionaryRequests(profile: string, logPath: string, egressKind: string) {
    const app = await launchLogged(profile, logPath)
    let languages: Record<string, string[]>
    try {
      const page = await readyPage(app)
      const egress = await page.evaluate(async () => {
        const w = window as unknown as {
          birdbrain: { settings: { get: () => Promise<{ egress: { kind: string } }> } }
        }
        return (await w.birdbrain.settings.get()).egress.kind
      })
      expect(egress).toBe(egressKind)
      await typeMisspelledNote(page)
      await page.waitForTimeout(5000)
      languages = await app.evaluate(
        ({ session }, partitions) =>
          Object.fromEntries([
            ['default session', session.defaultSession.getSpellCheckerLanguages()],
            ...partitions.map((name) => [
              name,
              session.fromPartition(name).getSpellCheckerLanguages()
            ])
          ]),
        [MHTML_PARTITION, LEGACY_HTML_PARTITION, WAYBACK_PARTITION, 'dictionary-probe']
      )
      const asked = server.requests.length
      await app.evaluate(({ session }, origin) => {
        const control = session.fromPartition('dictionary-control')
        control.setSpellCheckerDictionaryDownloadURL(origin)
        control.setSpellCheckerLanguages(['fr'])
      }, server.origin)
      await expect
        .poll(() => server.requests.slice(asked).some((url) => url.endsWith('.bdic')), {
          message: 'the control asks the loopback server for a dictionary',
          timeout: 15000
        })
        .toBe(true)
    } finally {
      // Chromium finishes the log as it exits.
      await app.close()
    }
    const isControl = (url: string) => url.startsWith(server.origin) && isDictionary(url)
    const urls = await logged(logPath, 'URL_REQUEST_START_JOB', 'url', isControl)
    return {
      requests: urls.filter((url) => isDictionary(url) && !isControl(url)),
      files: await dictionaryFiles(profile),
      languages
    }
  }

  const NOTHING = {
    requests: [],
    files: [],
    languages: {
      'default session': [],
      [MHTML_PARTITION]: [],
      [LEGACY_HTML_PARTITION]: [],
      [WAYBACK_PARTITION]: [],
      'dictionary-probe': []
    }
  }

  test('no session asks for a dictionary with a direct Egress, at the first or second launch', async () => {
    test.setTimeout(120000)
    const profile = await quietProfile(dir)
    expect(await dictionaryFiles(profile)).toEqual([])
    const first = await dictionaryRequests(profile, join(dir, 'first.json'), 'direct')
    expect(first).toEqual(NOTHING)
    // Electron fills an empty language list again at each launch.
    const second = await dictionaryRequests(profile, join(dir, 'second.json'), 'direct')
    expect(second).toEqual(NOTHING)
  })

  test('no session asks for a dictionary with the Egress on a proxy', async () => {
    test.setTimeout(120000)
    const proxyUrl = `http://127.0.0.1:${await closedPort()}`
    const profile = await quietProfile(dir, { egress: { kind: 'proxy', proxyUrl, label: '' } })
    expect(await dictionaryFiles(profile)).toEqual([])
    const run = await dictionaryRequests(profile, join(dir, 'proxy.json'), 'proxy')
    expect(run).toEqual(NOTHING)
  })
})

type HintedWindow = 'viewer' | 'render' | 'archive' | 'control'

const HINTED_DOMAIN = 'background-network.invalid'

// One host for each window, hint and frame, so a lookup names what caused it.
function hint(rel: string, frame: string, where: HintedWindow): string {
  return `<link rel="${rel}" href="http://${frame}.${rel}.${where}.${HINTED_DOMAIN}/">`
}

/** A page with both hints in the document and in each kind of frame that needs no request. */
function hintedPage(where: HintedWindow, loopback: string): string {
  const hints = (frame: string) =>
    hint('dns-prefetch', frame, where) +
    hint('preconnect', frame, where) +
    `<link rel="preconnect" href="${loopback}">`
  const data = (frame: string) => `data:text/html,${encodeURIComponent(hints(frame))}`
  return `<!doctype html><html><head><title>${where} page</title>
<meta http-equiv="x-dns-prefetch-control" content="on">
${hints('page')}</head><body><p>STORED TEXT</p>
<iframe src="${data('data')}"></iframe>
<iframe srcdoc='${hints('srcdoc')}'></iframe>
<iframe sandbox srcdoc='${hints('sandbox')}'></iframe>
<iframe sandbox="allow-scripts" src="${data('sandboxed-data')}"></iframe>
</body></html>`
}

/** A loopback server that counts connections, whether or not they ask for anything. */
async function startConnectionCounter() {
  let connections = 0
  const server = createTcpServer((socket) => {
    connections += 1
    socket.on('error', () => {})
    socket.destroy()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
    connections: () => connections,
    stop: () => new Promise((resolve) => server.close(resolve))
  }
}

/** The title of the page in the viewer's guest and the kinds of its frames, once there is one. */
async function guestPage(app: ElectronApplication) {
  return app.evaluate(({ webContents }) => {
    const guest = webContents.getAllWebContents().find((wc) => wc.getType() === 'webview')
    if (!guest || guest.isLoading()) return null
    const frames = guest.mainFrame.framesInSubtree.map(({ url }) => url.split(/[:,]/)[0])
    return { title: guest.getTitle(), frames }
  })
}

/**
 * Loads `file` in a window with the web preferences of a background render
 * (backgroundRenderer.ts) on a fresh partition, and returns the kinds of its frames.
 */
async function loadInRenderWindow(
  app: ElectronApplication,
  file: string,
  additionalArguments?: string[]
) {
  return app.evaluate(
    async ({ BrowserWindow }, { file, additionalArguments }) => {
      const win = new BrowserWindow({
        show: false,
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          partition: `hinted-${Date.now()}`,
          backgroundThrottling: false,
          offscreen: true,
          ...(additionalArguments ? { additionalArguments } : {})
        }
      })
      await win.loadFile(file)
      const frames = win.webContents.mainFrame.framesInSubtree
      return {
        title: win.webContents.getTitle(),
        frames: frames.map(({ url }) => url.split(/[:,]/)[0])
      }
    },
    { file, additionalArguments }
  )
}

const LOADED_FRAMES = ['file', 'data', 'about', 'about', 'data']

// Exports the Case, turns its one MHTML Capture into a pre-v11 HTML Capture that holds `html`,
// and imports the result: the way a legacy Capture still arrives (#1708).
async function importAsLegacy(
  app: ElectronApplication,
  page: Page,
  caseId: string,
  archivePath: string,
  html: string
): Promise<string> {
  type Bridge = {
    birdbrain: {
      cases: {
        exportArchive: (caseId: string) => Promise<unknown>
        importArchive: (path: string, overrideTamper: boolean) => Promise<{ newCaseId: string }>
      }
    }
  }
  await app.evaluate(({ dialog }, path) => {
    dialog.showSaveDialog = () => Promise.resolve({ canceled: false, filePath: path })
  }, archivePath)
  await page.evaluate(
    (id) => (window as unknown as Bridge).birdbrain.cases.exportArchive(id),
    caseId
  )
  const entries = readStoredZip(await readFile(archivePath))
  const data = JSON.parse(entries.get('data.json')!.toString('utf-8'))
  const [capture] = data.captures as Record<string, unknown>[]
  Object.assign(capture, { format: 'html', mhtml_path: null, html_path: null })
  const out: { name: string; data: string | Buffer }[] = [...entries]
    .filter(([name]) => name !== `files/${capture.id}.mhtml`)
    .map(([name, bytes]) => ({
      name,
      data: name === 'data.json' ? JSON.stringify(data, null, 2) : bytes
    }))
  out.push({ name: `files/${capture.id}.html`, data: html })
  await writeFile(archivePath, createStoredZip(out))
  return page.evaluate(
    async (path) =>
      (await (window as unknown as Bridge).birdbrain.cases.importArchive(path, true)).newCaseId,
    archivePath
  )
}

async function openOnlyCapture(page: Page, caseId: string): Promise<void> {
  // The seed and the import went round the renderer, so a reload reads the Case fresh.
  await page.reload()
  await page.waitForSelector('[data-testid="app-ready"]', { timeout: 15000 })
  await page.evaluate((id) => {
    window.location.hash = `/cases/${id}/captures`
  }, caseId)
  const rows = page.getByTestId('capture-item')
  await expect(rows).toHaveCount(1, { timeout: 15000 })
  await rows.first().click()
  await page.getByRole('tab', { name: 'Page', exact: true }).click()
}

test.describe('network hints in a stored page', () => {
  let dir: string
  let counter: Awaited<ReturnType<typeof startConnectionCounter>>

  test.beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'birdbrain-hints-'))
    counter = await startConnectionCounter()
  })

  test.afterEach(async () => {
    await counter.stop()
    await rm(dir, { recursive: true, force: true })
  })

  async function writePage(where: HintedWindow): Promise<string> {
    const file = join(dir, `${where}.html`)
    await writeFile(file, hintedPage(where, counter.origin))
    return file
  }

  // The last window of a launch, with prefetching on. A window's own arguments do not reach the
  // process its sandboxed frames run in, so the app's switch goes too.
  async function openControl(app: ElectronApplication, page: Page): Promise<void> {
    await app.evaluate(({ app }) => app.commandLine.removeSwitch('blink-settings'))
    const loaded = await loadInRenderWindow(app, await writePage('control'), [
      '--blink-settings=dnsPrefetchingEnabled=true'
    ])
    expect(loaded, 'the page with the hints loads in the control window').toEqual({
      title: 'control page',
      frames: LOADED_FRAMES
    })
    await page.waitForTimeout(2000)
  }

  /** The hinted hosts Chromium looked up, by window, each cut to its frame and hint. */
  async function hintedLookups(logPath: string): Promise<Record<HintedWindow, string[]>> {
    // The log names a host with its scheme.
    const urls = await logged(logPath, 'HOST_RESOLVER_MANAGER_JOB', 'host', (url) =>
      url.endsWith(`.dns-prefetch.control.${HINTED_DOMAIN}`)
    )
    const from = (where: HintedWindow) => {
      const suffix = `.${where}.${HINTED_DOMAIN}`
      const own = urls.filter((url) => url.endsWith(suffix))
      return [
        ...new Set(own.map((url) => url.replace(/^\w+:\/\//, '').slice(0, -suffix.length)))
      ].sort()
    }
    return {
      viewer: from('viewer'),
      render: from('render'),
      archive: from('archive'),
      control: from('control')
    }
  }

  test('cause no lookup and no connection from the viewer or a background render', async () => {
    test.setTimeout(120000)
    const logPath = join(dir, 'net-log.json')
    const app = await launchLogged(await quietProfile(dir), logPath)
    let preconnects: string[]
    let connectionsFromHints: number
    try {
      const page = await readyPage(app)
      const sourceId = await createCase(page, 'Hinted source')
      const url = 'https://legacy.invalid/page'
      await seedCapture(page, sourceId, await serverToken(page), {
        slug: 'hinted',
        url,
        mhtml: mhtmlPage(url, '<html><body>placeholder</body></html>')
      })
      const caseId = await importAsLegacy(
        app,
        page,
        sourceId,
        join(dir, 'legacy.birdbrain'),
        hintedPage('viewer', counter.origin)
      )
      await app.evaluate(({ session }, partition) => {
        const urls: string[] = []
        Object.assign(globalThis, { preconnects: urls })
        session.fromPartition(partition).on('preconnect', (_event, url) => urls.push(url))
      }, LEGACY_HTML_PARTITION)
      await openOnlyCapture(page, caseId)
      await expect(page.getByTestId('legacy-html-viewer')).toBeVisible({ timeout: 15000 })
      await expect
        .poll(() => guestPage(app), {
          message: 'the page with the hints loads in the viewer',
          timeout: 15000
        })
        .toEqual({ title: 'viewer page', frames: LOADED_FRAMES })

      const rendered = await loadInRenderWindow(app, await writePage('render'))
      expect(rendered, 'the page with the hints loads in the render window').toEqual({
        title: 'render page',
        frames: LOADED_FRAMES
      })
      await page.waitForTimeout(2000)
      await openControl(app, page)

      preconnects = await app.evaluate(
        () => (globalThis as unknown as { preconnects: string[] }).preconnects
      )
      connectionsFromHints = counter.connections()
      // The counter does count a preconnect that the app itself makes.
      await app.evaluate(({ session }, url) => {
        session.fromPartition('preconnect-control').preconnect({ url, numSockets: 1 })
      }, counter.origin)
      await expect
        .poll(() => counter.connections(), {
          message: 'session.preconnect() reaches the loopback server',
          timeout: 15000
        })
        .toBeGreaterThan(connectionsFromHints)
    } finally {
      await app.close()
    }

    const { control, viewer, render } = await hintedLookups(logPath)
    expect(preconnects).toContain(counter.origin)
    expect({ viewer, render, connectionsFromHints }).toEqual({
      viewer: [],
      render: [],
      connectionsFromHints: 0
    })
    // Every kind of frame looks its host up with prefetching on, and `preconnect` never does.
    expect(control).toEqual([
      'data.dns-prefetch',
      'page.dns-prefetch',
      'sandbox.dns-prefetch',
      'sandboxed-data.dns-prefetch',
      'srcdoc.dns-prefetch'
    ])
  })

  // A guard, not a proof of the switch: Chromium ignores both hints in an archive document.
  test('cause no lookup from an MHTML Capture', async () => {
    test.setTimeout(120000)
    const logPath = join(dir, 'net-log.json')
    const app = await launchLogged(await quietProfile(dir), logPath)
    try {
      const page = await readyPage(app)
      const caseId = await createCase(page, 'Hinted archive')
      const url = 'https://archive.invalid/page'
      await seedCapture(page, caseId, await serverToken(page), {
        slug: 'hinted-archive',
        url,
        mhtml: mhtmlPage(url, hintedPage('archive', counter.origin))
      })
      await openOnlyCapture(page, caseId)
      await expect
        .poll(async () => (await guestPage(app))?.title, {
          message: 'the archive with the hints loads in the viewer',
          timeout: 15000
        })
        .toBe('archive page')
      await openControl(app, page)
    } finally {
      await app.close()
    }
    expect((await hintedLookups(logPath)).archive).toEqual([])
    expect(counter.connections()).toBe(0)
  })
})

test.describe('the network log as a witness', () => {
  test('a log that cannot back a zero fails, each kind with its own message', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'birdbrain-net-log-'))
    const path = join(dir, 'log.json')
    const read = () => logged(path, 'JOB', 'host', (host) => host === 'control.invalid')
    const constants = { logEventTypes: { JOB: 7 } }
    const job = (host: string) => ({ type: 7, params: { host } })
    try {
      await expect(access(path)).rejects.toThrow()
      await expect(read()).rejects.toThrow('there is no network log')
      for (const [content, message] of [
        ['', 'does not parse'],
        ['{"constants":{},"events":[', 'does not parse'],
        [JSON.stringify({ constants }), 'holds no events'],
        [JSON.stringify({ constants, events: [] }), 'holds no events'],
        [JSON.stringify({ constants: {}, events: [job('control.invalid')] }), 'does not know JOB'],
        [
          JSON.stringify({ constants, events: [job('other.invalid')] }),
          'no JOB event of the control'
        ]
      ]) {
        await writeFile(path, content)
        await expect(read()).rejects.toThrow(message)
      }
      await writeFile(path, JSON.stringify({ constants, events: [job('control.invalid')] }))
      expect(await read()).toEqual(['control.invalid'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
