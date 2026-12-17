import { test, expect } from './fixtures/electronApp'
import { createCase, mhtmlPage, seedCapture, serverToken } from './fixtures/seed'
import { createSocket } from 'dgram'
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { createServer, type AddressInfo, type Socket as TcpSocket } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import { pathToFileURL } from 'url'
import type { ElectronApplication, Page } from '@playwright/test'
import { createStoredZip } from '@main/services/zip'
import { readStoredZip } from '@main/services/zipRead'

// Making a PDF of a stored Capture reaches no network (#2340). The unit tests show what the
// request filter decides; only a real window shows that nothing else in Chromium goes round it.
// Two witnesses: servers on loopback that record every connection, whatever it says, and
// Chromium's network log, which also shows a DNS query for a host that does not exist.

type Bridge = {
  birdbrain: {
    captures: {
      list: (caseId: string) => Promise<{ id: string; format: string }[]>
      downloadPdf: (captureId: string) => Promise<string | null>
    }
    cases: {
      exportArchive: (caseId: string) => Promise<unknown>
      importArchive: (path: string, overrideTamper: boolean) => Promise<{ newCaseId: string }>
    }
  }
}

type Witness = { origin: string; contacts: string[]; stop: () => Promise<void> }

async function startWitness(): Promise<Witness> {
  const contacts: string[] = []
  const sockets = new Set<TcpSocket>()
  const tcp = createServer((socket) => {
    sockets.add(socket)
    // Recorded on connect, so a connection that asks for nothing still counts.
    const contact = contacts.push('TCP connection') - 1
    socket.on('error', () => {})
    socket.on('data', (bytes) => {
      contacts[contact] = bytes.toString('latin1').split('\r\n')[0]
      const body = '<p>REMOTE CONTENT</p>'
      socket.end(
        'HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nConnection: close\r\n' +
          `Content-Length: ${body.length}\r\n\r\n${body}`
      )
    })
  })
  await new Promise<void>((resolve) => tcp.listen(0, '127.0.0.1', resolve))
  const { port } = tcp.address() as AddressInfo
  // The same port number over UDP, so one address in the page reaches both.
  const udp = createSocket('udp4')
  udp.on('message', () => contacts.push('UDP packet'))
  await new Promise<void>((resolve) => udp.bind(port, '127.0.0.1', resolve))
  const stop = async (): Promise<void> => {
    udp.close()
    for (const socket of sockets) socket.destroy()
    await new Promise((resolve) => tcp.close(resolve))
  }
  return { origin: `127.0.0.1:${port}`, contacts, stop }
}

const HINTED_DOMAIN = 'pdf-export.invalid'

// Ways a stored page can reach the network without a person clicking: elements, styles, hints,
// frames, a page and a frame that move themselves, and scripts. A service worker is left out: on
// Electron 45 registering one from a `file:` page kills the renderer, with or without the filter.
function pageReaching(origin: string, localFile: string): string {
  const url = (path: string) => `http://${origin}/${path}`
  const hint = (frame: string) =>
    `<link rel="dns-prefetch" href="http://${frame}.${HINTED_DOMAIN}/">`
  return `<!doctype html><html><head><title>Legacy</title>
<meta http-equiv="refresh" content="0;url=${url('page-refresh')}">
<meta http-equiv="x-dns-prefetch-control" content="on">
${hint('page')}
<link rel="preconnect" href="${url('')}">
<link rel="preload" as="image" href="${url('preload')}">
<link rel="prefetch" href="${url('prefetch')}">
<link rel="icon" href="${url('icon')}">
<link rel="stylesheet" href="${url('stylesheet')}">
<style>
  @import "${url('import')}";
  @font-face { font-family: remote; src: url(${url('font')}) }
  body { font-family: remote; background-image: url(${url('background')}) }
</style></head><body>
<h1>STORED TEXT</h1>
<a href="http://link.${HINTED_DOMAIN}/">a link</a>
<img src="${url('image')}" width="40" height="40">
<video src="${url('video')}" poster="${url('poster')}"></video>
<object data="${url('object')}"></object>
<iframe src="${url('frame')}"></iframe>
<iframe src="${pathToFileURL(localFile).toString()}"></iframe>
<iframe src="data:text/html,${encodeURIComponent(`${hint('data')}<p>DATA FRAME</p>`)}"></iframe>
<iframe srcdoc='${hint('srcdoc')}<p>SRCDOC FRAME</p>
  <meta http-equiv="refresh" content="0;url=${url('frame-refresh')}">'></iframe>
<iframe sandbox srcdoc='${hint('sandbox')}<p>SANDBOXED FRAME</p>'></iframe>
<iframe sandbox="allow-scripts" src="data:text/html,${encodeURIComponent(hint('sandboxed-data'))}"></iframe>
<script>
  const attempt = (start) => { try { start() } catch {} }
  attempt(() => new WebSocket('ws://${origin}/websocket'))
  attempt(() => fetch('${url('fetch')}', { mode: 'no-cors' }).catch(() => {}))
  attempt(() => navigator.sendBeacon('${url('beacon')}', 'x'))
  attempt(() => new WebTransport('https://${origin}/webtransport').ready.catch(() => {}))
  attempt(() => {
    const peer = new RTCPeerConnection({ iceServers: [{ urls: 'stun:${origin}' }] })
    peer.createDataChannel('x')
    peer.createOffer().then((offer) => peer.setLocalDescription(offer))
  })
</script></body></html>`
}

async function exportPdf(
  electronApp: ElectronApplication,
  page: Page,
  captureId: string,
  filePath: string
): Promise<string> {
  await electronApp.evaluate(({ dialog }, path) => {
    dialog.showSaveDialog = () => Promise.resolve({ canceled: false, filePath: path })
  }, filePath)
  const saved = await page.evaluate(
    (id) => (window as unknown as Bridge).birdbrain.captures.downloadPdf(id),
    captureId
  )
  expect(saved).toBe(filePath)
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const document = await getDocument({ data: new Uint8Array(await readFile(filePath)) }).promise
  const texts: string[] = []
  for (let n = 1; n <= document.numPages; n++) {
    const { items } = await (await document.getPage(n)).getTextContent()
    texts.push(...items.map((item) => ('str' in item ? item.str : '')))
  }
  await document.destroy()
  return texts.join(' ')
}

// The hinted hosts Chromium looked up. Its log covers every session in the app, so the page
// hints at a domain nothing else asks for; the servers above witness the page's other requests.
async function hintedLookups(logPath: string): Promise<string[]> {
  const log = JSON.parse(await readFile(logPath, 'utf-8')) as {
    constants: { logEventTypes: Record<string, number> }
    events: { type: number; params?: { host?: string } }[]
  }
  const lookup = log.constants.logEventTypes.HOST_RESOLVER_MANAGER_JOB
  // A renamed event type would otherwise read as no lookup.
  expect(typeof lookup).toBe('number')
  return log.events
    .filter(({ type, params }) => type === lookup && params?.host?.includes(HINTED_DOMAIN))
    .map(({ params }) => params!.host!)
    .sort()
}

// Turns the archive's one MHTML capture into a pre-v11 HTML capture. No producer writes that
// format any more; a case archive from an older install is how one still arrives (#1708).
async function rewriteAsLegacy(archivePath: string, html: string): Promise<void> {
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
}

test.describe('PDF export network isolation', () => {
  let dir: string
  let witness: Witness

  test.beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'birdbrain-pdf-network-'))
    witness = await startWitness()
  })

  test.afterEach(async () => {
    await witness.stop()
    await rm(dir, { recursive: true, force: true })
  })

  test('prints a legacy HTML Capture with the content it holds and contacts nothing', async ({
    electronApp,
    page
  }) => {
    test.setTimeout(180000)
    const localFile = join(dir, 'local.html')
    await writeFile(localFile, '<p>ANOTHER LOCAL FILE</p>')

    const sourceCaseId = await createCase(page, 'Legacy source')
    const sourceId = await seedCapture(page, sourceCaseId, await serverToken(page), {
      slug: 'legacy',
      mhtml: mhtmlPage('https://example.com/legacy', '<html><body>SOURCE CAPTURE</body></html>')
    })
    const archivePath = join(dir, 'legacy.birdbrain')
    await electronApp.evaluate(({ dialog }, path) => {
      dialog.showSaveDialog = () => Promise.resolve({ canceled: false, filePath: path })
    }, archivePath)
    await page.evaluate(
      (id) => (window as unknown as Bridge).birdbrain.cases.exportArchive(id),
      sourceCaseId
    )
    await rewriteAsLegacy(archivePath, pageReaching(witness.origin, localFile))
    const legacy = await page.evaluate(async (path) => {
      const { birdbrain } = window as unknown as Bridge
      const { newCaseId } = await birdbrain.cases.importArchive(path, true)
      return (await birdbrain.captures.list(newCaseId))[0]
    }, archivePath)
    expect(legacy.format).toBe('html')

    // An MHTML export on each side, because every export reuses one window.
    const before = await exportPdf(electronApp, page, sourceId, join(dir, 'before.pdf'))
    expect(before).toContain('SOURCE CAPTURE')
    const logPath = join(dir, 'net-log.json')
    await electronApp.evaluate(
      ({ session }, path) => session.fromPartition('pdf-export').netLog.startLogging(path),
      logPath
    )
    const started = Date.now()
    const text = await exportPdf(electronApp, page, legacy.id, join(dir, 'legacy.pdf'))
    const elapsedMs = Date.now() - started
    // Long enough for a lookup or a retry the export did not wait for.
    await page.waitForTimeout(1500)
    await electronApp.evaluate(({ session }) =>
      session.fromPartition('pdf-export').netLog.stopLogging()
    )

    expect({
      contacts: [...witness.contacts].sort(),
      lookups: await hintedLookups(logPath)
    }).toEqual({ contacts: [], lookups: [] })
    for (const stored of ['STORED TEXT', 'DATA FRAME', 'SRCDOC FRAME', 'SANDBOXED FRAME']) {
      expect(text).toContain(stored)
    }
    expect(text).not.toContain('REMOTE CONTENT')
    expect(text).not.toContain('ANOTHER LOCAL FILE')
    // Refused requests are answered at once. The render timeout is 45 seconds.
    expect(elapsedMs).toBeLessThan(20000)

    const after = await exportPdf(electronApp, page, sourceId, join(dir, 'after.pdf'))
    expect(after).toContain('SOURCE CAPTURE')
  })

  test('prints a self-contained MHTML Capture with its own image and frame', async ({
    electronApp,
    page
  }) => {
    test.setTimeout(120000)
    const pageUrl = 'https://self-contained.example/page'
    const boundary = '----MultipartBoundary--pdf----'
    const part = (type: string, ids: string[], body: string) =>
      [`--${boundary}`, `Content-Type: ${type}`, ...ids, '', body].join('\r\n')
    const mhtml = [
      'From: <Saved by Blink>',
      `Snapshot-Content-Location: ${pageUrl}`,
      'MIME-Version: 1.0',
      `Content-Type: multipart/related; type="text/html"; boundary="${boundary}"`,
      '',
      part(
        'text/html; charset="UTF-8"',
        [`Content-Location: ${pageUrl}`],
        '<html><body><h1>ARCHIVED TEXT</h1>' +
          '<img src="https://self-contained.example/image.svg">' +
          '<iframe src="cid:frame-1@mhtml.blink"></iframe>' +
          `<img src="http://${witness.origin}/not-in-the-archive"></body></html>`
      ),
      part(
        'image/svg+xml',
        ['Content-Location: https://self-contained.example/image.svg'],
        '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="60">' +
          '<text x="5" y="40">ARCHIVED IMAGE</text></svg>'
      ),
      part('text/html', ['Content-ID: <frame-1@mhtml.blink>'], '<p>ARCHIVED FRAME</p>'),
      `--${boundary}--`,
      ''
    ].join('\r\n')

    const caseId = await createCase(page, 'MHTML PDF')
    const captureId = await seedCapture(page, caseId, await serverToken(page), {
      slug: 'self-contained',
      url: pageUrl,
      mhtml
    })
    const text = await exportPdf(electronApp, page, captureId, join(dir, 'mhtml.pdf'))

    for (const archived of ['ARCHIVED TEXT', 'ARCHIVED IMAGE', 'ARCHIVED FRAME']) {
      expect(text).toContain(archived)
    }
    expect(witness.contacts).toEqual([])
  })
})
