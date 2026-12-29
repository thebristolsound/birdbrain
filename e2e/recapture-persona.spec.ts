import { test, expect } from './fixtures/electronApp'
import { startSocks5Proxy, type Socks5Proxy } from './fixtures/socks5Proxy'
import { createServer, type Server } from 'http'
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { type AddressInfo } from 'net'
import { join } from 'path'
import { tmpdir } from 'os'
import type { ElectronApplication, Page } from '@playwright/test'
import type { BirdbrainAPI } from '@shared/birdbrainApi'
import type { BackgroundJobView } from '@shared/ipc'
import type { Capture } from '@shared/types'

// A background Capture rendered on a Persona's session (#2404, slice 2 of #1499), under a real
// Electron: the page gets the Persona's imported cookie and the Capture is stamped with the
// Persona, another Persona and no Persona get no cookie, the HTTP cache and a page's service
// worker answer nothing, the session follows the Egress on every render, permissions read as
// denied and a popup opens nothing, and a delete waits for the render it stops. The last three
// tests queue through the screens (#2420): the paste dialog, and the Recapture dialog from the
// selection bar, the details menu and the row menu. The others queue through the bridge.

type Win = { birdbrain: BirdbrainAPI }

const COOKIE = 'bb_persona=harbor-desk-cookie'
const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64'
)

// Writes the `Cookie` header the server received into the body, with what the page itself
// reads of two permissions and of a popup it tries to open.
const cookiePage = (cookie: string): string => `<!doctype html><html><head>
<title>Persona Cookie Fixture</title></head><body><h1>Persona cookie fixture</h1>
<p>COOKIE-HEADER=[${cookie}]</p><img src="/pixel.png" alt=""><pre id="out"></pre>
<script>
  const out = document.getElementById('out')
  const write = (line) => { out.textContent += line + '\\n' }
  write('NOTIFICATION-API=' + Notification.permission)
  navigator.permissions.query({ name: 'geolocation' }).then(
    (status) => write('GEOLOCATION-QUERY=' + status.state),
    (err) => write('GEOLOCATION-QUERY=error:' + err.name)
  )
  write('POPUP=' + (window.open('/popup') === null ? 'blocked' : 'opened'))
</script></body></html>`

const CACHEABLE_PAGE = `<!doctype html><html><head><title>Persona Cache Fixture</title></head>
<body><h1>Cacheable fixture page</h1><img src="/cached.png" alt=""></body></html>`

const WORKER_PAGE = `<!doctype html><html><head><title>Persona Worker Fixture</title></head>
<body><h1>FROM-THE-SERVER</h1><pre id="out"></pre><script>
  const out = document.getElementById('out')
  navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready).then(
    () => { out.textContent = 'WORKER-REGISTERED' },
    (err) => { out.textContent = 'WORKER-ERROR ' + err.name }
  )
</script></body></html>`

// Answers its own document without the network once it controls a page.
const WORKER = `self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()))
self.addEventListener('fetch', (event) => {
  if (event.request.mode !== 'navigate') return
  event.respondWith(new Response(
    '<!doctype html><title>Persona Worker Fixture</title><body><h1>FROM-THE-WORKER</h1></body>',
    { headers: { 'content-type': 'text/html' } }
  ))
})`

const SLOW_MS = 8_000

interface Seen {
  url: string
  cookie: string
  remotePort: number
}

test.describe('Recapture on a Persona session', () => {
  let server: Server
  let port: number
  let baseUrl: string
  let proxy: Socks5Proxy
  let tempDir: string
  let cookieFile: string
  const seen: Seen[] = []

  const requestsFor = (path: string, from = 0): Seen[] =>
    seen.slice(from).filter(({ url }) => url === path)

  test.beforeAll(async () => {
    server = createServer((req, res) => {
      const url = req.url ?? ''
      const cookie = req.headers.cookie ?? ''
      seen.push({ url, cookie, remotePort: req.socket.remotePort ?? 0 })
      const cached = { 'cache-control': 'public, max-age=3600' }
      if (url === '/filters.txt') {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('###persona-consent-wall\n')
      } else if (url === '/pixel.png') {
        res.writeHead(200, { 'content-type': 'image/png' })
        res.end(PIXEL)
      } else if (url === '/cached.png') {
        res.writeHead(200, { 'content-type': 'image/png', ...cached })
        res.end(PIXEL)
      } else if (url === '/cacheable') {
        res.writeHead(200, { 'content-type': 'text/html', ...cached })
        res.end(CACHEABLE_PAGE)
      } else if (url === '/worker') {
        res.writeHead(200, { 'content-type': 'text/html' })
        res.end(WORKER_PAGE)
      } else if (url === '/sw.js') {
        res.writeHead(200, { 'content-type': 'text/javascript' })
        res.end(WORKER)
      } else if (url === '/slow') {
        // The document arrives, and one image holds the render in its network idle wait.
        res.writeHead(200, { 'content-type': 'text/html' })
        res.end(
          '<!doctype html><title>Persona Slow Fixture</title><h1>Slow</h1><img src="/held.png">'
        )
      } else if (url === '/held.png') {
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'image/png' })
          res.end(PIXEL)
        }, SLOW_MS)
      } else {
        res.writeHead(200, { 'content-type': 'text/html' })
        res.end(cookiePage(cookie))
      }
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    ;({ port } = server.address() as AddressInfo)
    baseUrl = `http://127.0.0.1:${port}`
    proxy = await startSocks5Proxy((host, to) => host === '127.0.0.1' && to === port)

    tempDir = await mkdtemp(join(tmpdir(), 'birdbrain-persona-e2e-'))
    cookieFile = join(tempDir, 'cookies.json')
    const [name, value] = COOKIE.split('=')
    await writeFile(
      cookieFile,
      JSON.stringify([
        {
          domain: '127.0.0.1',
          hostOnly: true,
          httpOnly: true,
          name,
          value,
          path: '/',
          sameSite: 'lax',
          secure: false,
          session: false,
          expirationDate: 4102444800
        }
      ])
    )
    // Set before the app launches: the fixture is on 127.0.0.1 (#1726), and the consent filter
    // list comes from it too, so a render records Consent Suppression without the network.
    process.env.BIRDBRAIN_E2E_ALLOW_LOOPBACK = '1'
    process.env.BIRDBRAIN_CONSENT_LISTS = `${baseUrl}/filters.txt`
  })

  test.afterAll(async () => {
    delete process.env.BIRDBRAIN_E2E_ALLOW_LOOPBACK
    delete process.env.BIRDBRAIN_CONSENT_LISTS
    await proxy.close()
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(tempDir, { recursive: true, force: true })
  })

  async function newCase(page: Page, name: string): Promise<string> {
    return page.evaluate(
      async (caseName) =>
        (await (window as unknown as Win).birdbrain.cases.create({ name: caseName })).id,
      name
    )
  }

  // A Persona with the fixture cookie imported, the file chosen by answering the open dialog.
  async function personaWithCookie(
    electronApp: ElectronApplication,
    page: Page,
    label: string
  ): Promise<string> {
    await electronApp.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths: [path] })
    }, cookieFile)
    return page.evaluate(async (personaLabel) => {
      const { birdbrain } = window as unknown as Win
      const { id } = await birdbrain.persona.create({ label: personaLabel })
      const imported = await birdbrain.persona.import(id)
      if (imported?.accepted !== 1) throw new Error(`import accepted ${imported?.accepted}`)
      return id
    }, label)
  }

  async function newPersona(page: Page, label: string): Promise<string> {
    return page.evaluate(
      async (personaLabel) =>
        (await (window as unknown as Win).birdbrain.persona.create({ label: personaLabel })).id,
      label
    )
  }

  const listJobs = (page: Page, batchId: string): Promise<BackgroundJobView[]> =>
    page.evaluate(
      (id) => (window as unknown as Win).birdbrain.recapture.listJobs({ batchId: id }),
      batchId
    )

  // Queues one address, with or without a Persona, and returns its job once it has ended.
  async function render(
    page: Page,
    caseId: string,
    path: string,
    personaId?: string
  ): Promise<BackgroundJobView> {
    const batchId = await page.evaluate(
      async ({ id, url, persona }) => {
        const { birdbrain } = window as unknown as Win
        const result = await birdbrain.recapture.enqueue({
          caseId: id,
          urls: [url],
          ...(persona ? { personaId: persona } : {})
        })
        if (result.accepted !== 1) throw new Error(JSON.stringify(result.rejected))
        return result.batchId
      },
      { id: caseId, url: `${baseUrl}${path}`, persona: personaId }
    )
    await expect
      .poll(async () => (await listJobs(page, batchId))[0].state, { timeout: 120_000 })
      .not.toMatch(/^(queued|running)$/)
    return (await listJobs(page, batchId))[0]
  }

  const captureOf = (page: Page, captureId: string): Promise<Capture | undefined> =>
    page.evaluate((id) => (window as unknown as Win).birdbrain.captures.get(id), captureId)

  const textOf = async (page: Page, captureId: string): Promise<string> =>
    (await page.evaluate(
      (id) => (window as unknown as Win).birdbrain.captures.getContent(id, 'txt'),
      captureId
    )) ?? ''

  async function entryOf(
    page: Page,
    caseId: string,
    captureId: string
  ): Promise<Record<string, unknown>> {
    const { storagePath } = await page.evaluate(() =>
      (window as unknown as Win).birdbrain.settings.get()
    )
    const entries = (await readFile(join(storagePath, caseId, 'manifest.jsonl'), 'utf-8'))
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    const entry = entries.find((e) => e.type === 'capture' && e.captureId === captureId)
    expect(entry, captureId).toBeDefined()
    return entry!
  }

  const setEgress = (page: Page, egress: object): Promise<unknown> =>
    page.evaluate(
      (value) => (window as unknown as Win).birdbrain.settings.update({ egress: value } as never),
      egress
    )

  test('sends the Persona its cookie and stamps the Capture, and sends no one else the cookie', async ({
    electronApp,
    page
  }) => {
    test.setTimeout(300_000)
    const caseId = await newCase(page, 'Persona Cookie E2E')
    const harbor = await personaWithCookie(electronApp, page, 'Harbor Desk')
    const other = await newPersona(page, 'Night Shift')

    // Under the Persona the cookie was imported for.
    const from = seen.length
    const stamped = await render(page, caseId, '/cookies', harbor)
    expect(stamped).toMatchObject({ state: 'stored', personaId: harbor })
    expect(requestsFor('/cookies', from).map(({ cookie }) => cookie)).toEqual([COOKIE])
    const text = await textOf(page, stamped.captureId!)
    expect(text).toContain(`COOKIE-HEADER=[${COOKIE}]`)
    // The permissions the page reads, and its popup.
    expect(text).toContain('NOTIFICATION-API=denied')
    expect(text).toContain('GEOLOCATION-QUERY=denied')
    expect(text).toContain('POPUP=blocked')
    expect(requestsFor('/popup', from)).toEqual([])

    const row = await captureOf(page, stamped.captureId!)
    expect(row).toMatchObject({
      method: 'background',
      personaId: harbor,
      personaLabel: 'Harbor Desk',
      consentSuppression: 'filter-list'
    })
    const entry = await entryOf(page, caseId, stamped.captureId!)
    expect(entry).toMatchObject({
      method: 'background',
      personaId: harbor,
      personaLabel: 'Harbor Desk',
      consentSuppression: 'filter-list',
      schemaVersion: 7
    })
    // The cookie's value is in the page the site served, and nowhere in the signed entry.
    expect(JSON.stringify(entry)).not.toContain('harbor-desk-cookie')

    // Under another Persona, then under none: the same address gets no cookie.
    for (const personaId of [other, undefined]) {
      const mark = seen.length
      const job = await render(page, caseId, '/cookies', personaId)
      expect(job.state).toBe('stored')
      expect(requestsFor('/cookies', mark).map(({ cookie }) => cookie)).toEqual([''])
      expect(await textOf(page, job.captureId!)).toContain('COOKIE-HEADER=[]')
      const jobEntry = await entryOf(page, caseId, job.captureId!)
      if (personaId) {
        expect(jobEntry).toMatchObject({ personaId: other, personaLabel: 'Night Shift' })
      } else {
        expect(job).not.toHaveProperty('personaId')
        expect(jobEntry).not.toHaveProperty('personaId')
        expect(jobEntry).not.toHaveProperty('personaLabel')
        expect(jobEntry.schemaVersion).toBe(6)
        const plain = await captureOf(page, job.captureId!)
        expect(plain?.personaId).toBeUndefined()
        expect(plain?.personaLabel).toBeUndefined()
      }
    }

    // One Persona for a call that recaptures several Captures stamps each.
    const sources = [stamped.captureId!, (await render(page, caseId, '/cookies?second')).captureId!]
    const mark = seen.length
    const batchId = await page.evaluate(
      async ({ id, captureIds, persona }) => {
        const { birdbrain } = window as unknown as Win
        const result = await birdbrain.recapture.enqueueCaptures({
          caseId: id,
          captureIds,
          personaId: persona
        })
        if (result.accepted !== captureIds.length) throw new Error(JSON.stringify(result.rejected))
        return result.batchId
      },
      { id: caseId, captureIds: sources, persona: harbor }
    )
    await expect
      .poll(async () => (await listJobs(page, batchId)).map(({ state }) => state), {
        timeout: 240_000
      })
      .toEqual(['stored', 'stored'])
    const recaptures = await listJobs(page, batchId)
    // Two jobs under one Persona, on one session: never at once.
    const [first, second] = recaptures
    expect(Date.parse(second.startedAt!)).toBeGreaterThanOrEqual(Date.parse(first.finishedAt!))
    for (const job of recaptures) {
      expect(await entryOf(page, caseId, job.captureId!)).toMatchObject({
        personaId: harbor,
        personaLabel: 'Harbor Desk',
        consentSuppression: 'filter-list'
      })
      expect(await textOf(page, job.captureId!)).toContain(`COOKIE-HEADER=[${COOKIE}]`)
    }
    const documents = seen.slice(mark).filter(({ url }) => url.startsWith('/cookies'))
    expect(documents.map(({ cookie }) => cookie)).toEqual([COOKIE, COOKIE])
  })

  test('reaches the server on every render, past the HTTP cache and a service worker', async ({
    electronApp,
    page
  }) => {
    test.setTimeout(300_000)
    const caseId = await newCase(page, 'Persona Cache E2E')
    // The import opens the Persona's partition first, as it would in a real run.
    const harbor = await personaWithCookie(electronApp, page, 'Harbor Desk')

    const from = seen.length
    const first = await render(page, caseId, '/cacheable', harbor)
    const second = await render(page, caseId, '/cacheable', harbor)
    expect([first.state, second.state]).toEqual(['stored', 'stored'])
    expect(requestsFor('/cacheable', from)).toHaveLength(2)
    expect(requestsFor('/cached.png', from)).toHaveLength(2)
    for (const job of [first, second]) {
      const { inventory } = await entryOf(page, caseId, job.captureId!)
      expect(inventory).toMatchObject({ transactionRecord: { present: true, cached: 0 } })
    }

    // The first render leaves a registered worker that would answer the next document.
    const mark = seen.length
    const registering = await render(page, caseId, '/worker', harbor)
    expect(await textOf(page, registering.captureId!)).toContain('WORKER-REGISTERED')
    const again = await render(page, caseId, '/worker', harbor)
    expect(again.state).toBe('stored')
    expect(requestsFor('/worker', mark)).toHaveLength(2)
    const text = await textOf(page, again.captureId!)
    expect(text).toContain('FROM-THE-SERVER')
    expect(text).not.toContain('FROM-THE-WORKER')
    // The cookie is still there after both clears.
    expect(requestsFor('/worker', mark).map(({ cookie }) => cookie)).toEqual([COOKIE, COOKIE])
  })

  test('follows the Egress on each render, from the proxy to Direct and back', async ({
    electronApp,
    page
  }) => {
    test.setTimeout(300_000)
    const caseId = await newCase(page, 'Persona Egress E2E')
    const harbor = await personaWithCookie(electronApp, page, 'Harbor Desk')
    const proxied = {
      kind: 'proxy',
      proxyUrl: `socks5://127.0.0.1:${proxy.port}`,
      label: 'E2E SOCKS'
    }
    const throughProxy = ({ remotePort }: Seen): boolean => proxy.outboundPorts.has(remotePort)
    const pageRequests = (from: number): Seen[] =>
      seen.slice(from).filter(({ url }) => url === '/cookies' || url === '/pixel.png')

    await setEgress(page, proxied)
    let mark = seen.length
    const viaProxy = await render(page, caseId, '/cookies', harbor)
    expect(viaProxy.state).toBe('stored')
    expect(pageRequests(mark).map(throughProxy)).toEqual([true, true])
    expect(await entryOf(page, caseId, viaProxy.captureId!)).toMatchObject({
      egressKind: 'proxy',
      egressLabel: 'E2E SOCKS',
      personaId: harbor
    })

    // Direct: the session still held the proxy, and the proxy sees nothing of this render.
    await setEgress(page, { kind: 'direct' })
    mark = seen.length
    const connects = proxy.connects.length
    const direct = await render(page, caseId, '/cookies', harbor)
    expect(direct.state).toBe('stored')
    expect(pageRequests(mark).map(throughProxy)).toEqual([false, false])
    expect(proxy.connects).toHaveLength(connects)
    const directEntry = await entryOf(page, caseId, direct.captureId!)
    expect(directEntry).not.toHaveProperty('egressKind')
    expect(directEntry).not.toHaveProperty('egressLabel')
    expect(directEntry.personaId).toBe(harbor)

    // And back: the target sees no direct request from the render.
    await setEgress(page, proxied)
    mark = seen.length
    const back = await render(page, caseId, '/cookies', harbor)
    expect(back.state).toBe('stored')
    expect(pageRequests(mark).map(throughProxy)).toEqual([true, true])
    expect(await entryOf(page, caseId, back.captureId!)).toMatchObject({ egressKind: 'proxy' })
  })

  test('a delete stops the render on the session, waits for it, and leaves no cookie', async ({
    electronApp,
    page
  }) => {
    test.setTimeout(180_000)
    const caseId = await newCase(page, 'Persona Delete E2E')
    const harbor = await personaWithCookie(electronApp, page, 'Harbor Desk')
    const cookiesHeld = (): Promise<number> =>
      electronApp.evaluate(
        async ({ session }, partition) =>
          (await session.fromPartition(partition, { cache: false }).cookies.get({})).length,
        `persist:persona-${harbor}`
      )
    expect(await cookiesHeld()).toBe(1)

    const mark = seen.length
    const { batchId } = await page.evaluate(
      ({ id, url, persona }) =>
        (window as unknown as Win).birdbrain.recapture.enqueue({
          caseId: id,
          urls: [url, `${url}?next`],
          personaId: persona
        }),
      { id: caseId, url: `${baseUrl}/slow`, persona: harbor }
    )
    // The page has its cookie and is waiting on its image.
    await expect.poll(() => requestsFor('/held.png', mark).length, { timeout: 60_000 }).toBe(1)
    expect((await listJobs(page, batchId)).map(({ state }) => state)).toEqual(['running', 'queued'])

    const states = await page.evaluate(
      async ({ persona, batch }) => {
        const { birdbrain } = window as unknown as Win
        const deleted = await birdbrain.persona.delete(persona)
        // Read as the delete resolves: the render it stopped has already ended.
        const jobs = await birdbrain.recapture.listJobs({ batchId: batch })
        return { deleted, running: jobs[0] }
      },
      { persona: harbor, batch: batchId }
    )
    expect(states.deleted).toBe(true)
    expect(states.running).toMatchObject({
      state: 'cancelled',
      error:
        'This job was stopped because Harbor Desk was being deleted or was no longer in the database. Nothing was stored.'
    })
    expect(await cookiesHeld()).toBe(0)

    // The job that waited behind it never rendered: no second request, and its row says why.
    await expect
      .poll(async () => (await listJobs(page, batchId))[1].state, { timeout: 30_000 })
      .toBe('skipped')
    expect((await listJobs(page, batchId))[1]).toMatchObject({
      failureKind: 'persona-gone',
      error:
        'Harbor Desk was deleted, so this attempt was stopped before it sent anything to the site.'
    })
    expect(seen.slice(mark).filter(({ url }) => url.startsWith('/slow'))).toHaveLength(1)
    expect(await cookiesHeld()).toBe(0)

    // A later call under the deleted Persona is refused with the sentence the dialog shows.
    const refused = await page.evaluate(
      ({ id, url, persona }) =>
        (window as unknown as Win).birdbrain.recapture.enqueue({
          caseId: id,
          urls: [url],
          personaId: persona
        }),
      { id: caseId, url: `${baseUrl}/cookies`, persona: harbor }
    )
    expect(refused).toMatchObject({
      accepted: 0,
      rejected: [
        {
          reason:
            'Harbor Desk was deleted, so nothing was queued. Choose another Persona or none, then capture again.'
        }
      ]
    })
  })

  // Through the New Case form, as the specs that drive the Captures screen do.
  async function caseOnScreen(page: Page, name: string): Promise<string> {
    await page.evaluate(() => {
      window.location.hash = '/cases/new?blank=true'
    })
    await page.waitForSelector('[data-testid="case-name-input"]', { timeout: 10_000 })
    await page.fill('[data-testid="case-name-input"]', name)
    await page.click('[data-testid="case-create-btn"]')
    await page.waitForURL(/#\/cases\/.+\/overview/, { timeout: 10_000 })
    return page.url().match(/cases\/([^/]+)/)![1]
  }

  const showCaptures = (page: Page, caseId: string): Promise<void> =>
    page.evaluate((id) => {
      window.location.hash = `/cases/${id}/captures`
    }, caseId)

  // The Case's jobs once `count` of them exist and every one has ended.
  async function endedJobs(
    page: Page,
    caseId: string,
    count: number
  ): Promise<BackgroundJobView[]> {
    const all = (): Promise<BackgroundJobView[]> =>
      page.evaluate(
        (id) => (window as unknown as Win).birdbrain.recapture.listJobs({ caseId: id }),
        caseId
      )
    const ended = ({ state }: BackgroundJobView): boolean => !/^(queued|running)$/.test(state)
    await expect
      .poll(async () => (await all()).filter(ended).length, { timeout: 240_000 })
      .toBe(count)
    return all()
  }

  test('the paste dialog captures as the chosen Persona, which stamps the Capture and gets the cookie', async ({
    electronApp,
    page
  }) => {
    test.setTimeout(180_000)
    const caseId = await caseOnScreen(page, 'Persona Paste E2E')
    const harbor = await personaWithCookie(electronApp, page, 'Harbor Desk')
    await showCaptures(page, caseId)

    const from = seen.length
    await page.click('[data-testid="capture-menu-btn"]')
    await page.waitForSelector('[data-testid="add-urls-input"]', { timeout: 10_000 })
    await page.fill('[data-testid="add-urls-input"]', `${baseUrl}/pasted`)
    const picker = page.getByTestId('add-urls-persona')
    await expect(picker).toHaveValue('none')
    await picker.selectOption({ label: 'Harbor Desk' })
    await expect(page.getByTestId('add-urls-persona-consequence')).toContainText(
      'the cookies Harbor Desk holds for it'
    )
    await page.click('[data-testid="add-urls-submit"]')

    const [job] = await endedJobs(page, caseId, 1)
    expect(job).toMatchObject({ state: 'stored', personaId: harbor })
    expect(requestsFor('/pasted', from).map(({ cookie }) => cookie)).toEqual([COOKIE])
    expect(await captureOf(page, job.captureId!)).toMatchObject({
      method: 'background',
      personaId: harbor,
      personaLabel: 'Harbor Desk'
    })
    expect(await entryOf(page, caseId, job.captureId!)).toMatchObject({
      personaId: harbor,
      personaLabel: 'Harbor Desk'
    })

    // Capture details name the Persona the render used.
    await page.getByTestId('capture-item').first().click()
    const personaRow = page.getByTestId('capture-details-persona')
    await expect(personaRow).toContainText('Harbor Desk')
    await expect(personaRow).toContainText('persona session used')
  })

  test('the selection bar recaptures two selected Captures as one Persona, each with the cookie', async ({
    electronApp,
    page
  }) => {
    test.setTimeout(300_000)
    const caseId = await caseOnScreen(page, 'Persona Selection E2E')
    const harbor = await personaWithCookie(electronApp, page, 'Harbor Desk')
    const sources = [
      (await render(page, caseId, '/selected-a')).captureId!,
      (await render(page, caseId, '/selected-b')).captureId!
    ]
    await electronApp.windows()[0].setViewportSize({ width: 1400, height: 900 })
    await showCaptures(page, caseId)

    const rows = page.getByTestId('capture-item')
    await expect(rows).toHaveCount(2, { timeout: 15_000 })
    await rows.first().hover()
    await rows.first().getByTestId('capture-select-checkbox').click()
    await rows.nth(1).click({ modifiers: ['ControlOrMeta'] })
    const bar = page.getByTestId('capture-selection-bar')
    await expect(bar.getByText('2 selected')).toBeVisible()

    const from = seen.length
    await bar.getByTitle('Recapture with Persona…').click()
    const dialog = page.getByTestId('recapture-persona-dialog')
    await expect(dialog.getByTestId('recapture-persona-subtitle')).toHaveText(
      '2 Captures · 127.0.0.1'
    )
    await dialog.getByRole('radio', { name: /^Harbor Desk/ }).check()
    await expect(dialog.getByTestId('recapture-persona-consequence')).toHaveText(
      'Each site, and any site it embeds or redirects to, can receive the cookies Harbor Desk ' +
        'holds for it. A sent request cannot be taken back.'
    )
    await dialog.getByRole('button', { name: 'Recapture as Harbor Desk' }).click()
    await expect(dialog.getByTestId('recapture-persona-result')).toHaveText(
      '2 queued as Harbor Desk'
    )

    const recaptures = (await endedJobs(page, caseId, 4)).filter(({ supersedesCaptureId }) =>
      sources.includes(supersedesCaptureId ?? '')
    )
    expect(recaptures.map(({ supersedesCaptureId }) => supersedesCaptureId).sort()).toEqual(
      [...sources].sort()
    )
    for (const job of recaptures) {
      expect(job).toMatchObject({ state: 'stored', personaId: harbor })
      expect(await captureOf(page, job.captureId!)).toMatchObject({
        method: 'background',
        personaId: harbor,
        personaLabel: 'Harbor Desk',
        supersedesCaptureId: job.supersedesCaptureId
      })
      expect(await entryOf(page, caseId, job.captureId!)).toMatchObject({
        personaId: harbor,
        personaLabel: 'Harbor Desk'
      })
      expect(await textOf(page, job.captureId!)).toContain(`COOKIE-HEADER=[${COOKIE}]`)
    }
    for (const path of ['/selected-a', '/selected-b']) {
      expect(requestsFor(path, from).map(({ cookie }) => cookie)).toEqual([COOKIE])
    }
  })

  // #1499 asks for a stored, stamped Capture from each of the three places, not the one above.
  test('the details menu and the row menu each recapture their Capture as the Persona, with the cookie', async ({
    electronApp,
    page
  }) => {
    test.setTimeout(300_000)
    const caseId = await caseOnScreen(page, 'Persona Menus E2E')
    const harbor = await personaWithCookie(electronApp, page, 'Harbor Desk')
    const fromDetails = (await render(page, caseId, '/from-details')).captureId!
    const fromRow = (await render(page, caseId, '/from-row')).captureId!
    await electronApp.windows()[0].setViewportSize({ width: 1400, height: 900 })
    await showCaptures(page, caseId)
    const row = (id: string) =>
      page.locator(`[data-testid="capture-item"][data-capture-id="${id}"]`)
    const dialog = page.getByTestId('recapture-persona-dialog')

    async function sendAsHarbor(): Promise<void> {
      await expect(dialog.getByTestId('recapture-persona-subtitle')).toContainText('127.0.0.1')
      await dialog.getByRole('radio', { name: /^Harbor Desk/ }).check()
      await dialog.getByRole('button', { name: 'Recapture as Harbor Desk' }).click()
      await expect(dialog.getByTestId('recapture-persona-result')).toHaveText(
        '1 queued as Harbor Desk'
      )
      await dialog.getByRole('button', { name: 'Close' }).click()
      await expect(dialog).toBeHidden()
    }

    const from = seen.length
    await row(fromDetails).click()
    await page.click('[data-testid="capture-details-actions-btn"]')
    await page.click('[data-testid="capture-details-recapture-persona-btn"]')
    await sendAsHarbor()
    await endedJobs(page, caseId, 3)

    await row(fromRow).click({ button: 'right' })
    await page.getByTestId('context-menu-item-capture-recapture-persona').click()
    await sendAsHarbor()

    const jobs = await endedJobs(page, caseId, 4)
    const places = [
      [fromDetails, '/from-details'],
      [fromRow, '/from-row']
    ] as const
    for (const [source, path] of places) {
      const job = jobs.find(({ supersedesCaptureId }) => supersedesCaptureId === source)
      expect(job, path).toMatchObject({ state: 'stored', personaId: harbor })
      expect(await captureOf(page, job!.captureId!)).toMatchObject({
        method: 'background',
        personaId: harbor,
        personaLabel: 'Harbor Desk',
        supersedesCaptureId: source
      })
      expect(await entryOf(page, caseId, job!.captureId!)).toMatchObject({
        personaId: harbor,
        personaLabel: 'Harbor Desk'
      })
      expect(requestsFor(path, from).map(({ cookie }) => cookie)).toEqual([COOKIE])
    }
  })
})
