/* global document, chrome */
// Screenshots of the built extension in a real Chromium, against a stand-in for the app.
//
// The built code runs unchanged. Chromium resolves every address to the stand-in, so the
// extension's requests go there and a running Birdbrain is never asked. Two things stand in for
// browser chrome that no page can reach: a menu item is fired in the service worker, and the
// popup opens as a tab that is told which tab it was opened over.
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL, URL } from 'node:url'
import { parseArgs } from 'node:util'

const SITE = 'http://news.example/lisbon-port-notice'
const PAGE = `<!doctype html><title>Port notice</title>
<style>body{font:18px/1.6 sans-serif;margin:80px auto;max-width:640px}</style>
<h1>Port notice</h1><p>The vessel <b id="name">Marisol</b> left berth 4 at 06:10.</p>`
const CASE = { id: 'case-1', name: 'Lisbon port notices' }
export const PAIRING = {
  pairingId: 'stand-in',
  secret: 'A'.repeat(43) + '=',
  pairedAt: '2026-01-01T00:00:00.000Z'
}
const POPUP_SIZE = { width: 480, height: 700 }
const SESSION_ROUTE = '/api/pairing/session'

const answers = (theme, protocol) => ({
  '/api/status': {
    running: true,
    paired: true,
    protocol,
    serverToken: 'stand-in',
    activeCase: CASE,
    sessionActive: false,
    captureCount: 0,
    autoCaptureMode: 'off',
    cases: [CASE],
    ignoredUrlPatterns: [],
    effectiveIgnoredUrlPatterns: [],
    captureScreenshots: true,
    dedupeWindowSeconds: 0,
    theme
  },
  '/api/cases': [{ ...CASE, type: 'custom', captureCount: 3 }],
  '/api/selectors/active': [],
  '/api/selectors': { status: 'ok' },
  '/api/captures/lookup': { found: false, canonicalUrl: SITE, capture: null },
  '/api/captures': {
    status: 'ok',
    captureId: 'capture-1',
    hash: 'a'.repeat(64),
    manifestIndex: 4,
    source: 'manual',
    screenshotStatus: 'stored'
  },
  '/api/captures/card': {
    ...{ caseId: CASE.id, captureId: 'capture-1', caseName: CASE.name, title: 'Port notice' },
    ...{ format: 'mhtml', hash: 'a'.repeat(64), manifestIndex: 4, tags: [] }
  },
  '/api/tags/apply': {
    ...{ status: 'ok', captureId: 'capture-1', captured: true, screenshotStatus: 'stored' },
    tag: { id: 'tag-1', name: 'marisol' }
  }
})

// Each value is `hold` (never answer), `drop` (close the connection), an error status, or JSON:
// an object merges over the default answer, an array replaces it.
export function withOverrides(defaults, overrides) {
  const table = { ...defaults }
  for (const override of overrides) {
    const [, path, value] = /^([^=]+)=(.+)$/s.exec(override) ?? []
    if (!Object.hasOwn(table, path)) {
      throw new Error(`--answer names no route of the stand-in: ${override}`)
    }
    if (value === 'hold' || value === 'drop') table[path] = value
    else if (/^[45]\d\d$/.test(value)) table[path] = Number(value)
    else {
      const body = JSON.parse(value)
      if (typeof body !== 'object' || body === null) {
        throw new Error(`--answer takes hold, drop, an error status or JSON: ${override}`)
      }
      if (Array.isArray(body) !== Array.isArray(defaults[path])) {
        throw new Error(`--answer must keep the default answer an array or an object: ${override}`)
      }
      table[path] = Array.isArray(body) ? body : { ...defaults[path], ...body }
    }
  }
  return table
}

export async function serve(table, offline, pairing) {
  const requested = new Set()
  const waiting = []
  const unknown = []
  const server = createServer(async (request, response) => {
    const { pathname } = new URL(request.url, SITE)
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    if (!pathname.startsWith('/api/')) {
      response.setHeader('content-type', 'text/html')
      return response.end(pathname === new URL(SITE).pathname ? PAGE : '')
    }
    if (offline) return request.socket.destroy()
    let answer = served.table[pathname]
    if (pathname === SESSION_ROUTE && pairing) {
      answer = await pairing(JSON.parse(chunks.map(String).join('')))
    }
    requested.add(pathname)
    waiting.splice(0).forEach((check) => check())
    if (answer === undefined) unknown.push(`${request.method} ${pathname}`)
    if (answer === 'hold') return
    if (answer === 'drop') return request.socket.destroy()
    response.statusCode = answer === undefined ? 404 : typeof answer === 'number' ? answer : 200
    response.setHeader('content-type', 'application/json')
    const failed = response.statusCode !== 200
    response.end(JSON.stringify(failed ? { error: 'stand-in' } : answer))
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const served = {
    table,
    port: server.address().port,
    unknown,
    // Requests answered before this were served the other table, so they say nothing of this one.
    override(table) {
      served.table = table
      requested.clear()
    },
    unused: (overrides) =>
      overrides.map((override) => override.split('=')[0]).filter((path) => !requested.has(path)),
    async waitFor(path) {
      const limit = Date.now() + 20_000
      while (!requested.has(path)) {
        if (Date.now() > limit) throw new Error(`the extension never asked for ${path}`)
        await new Promise((done) => {
          waiting.push(done)
          setTimeout(done, 1000)
        })
      }
    },
    close() {
      server.closeAllConnections()
      server.close()
    }
  }
  return served
}

// What the app in that tree answers, and its half of the paired session (#2379), both from the module
// the app and the extension share there. A tree from before pairing has neither.
export async function appOf(repo, theme) {
  const file = join(repo, 'src/shared/companionPairing.ts')
  if (!existsSync(file)) return { defaults: answers(theme), session: null }
  const shared = await import(pathToFileURL(file).href)
  const key = await shared.importPairingSecret(PAIRING.secret)
  return {
    defaults: answers(theme, shared.COMPANION_PROTOCOL),
    async session({ pairingId, nonce }) {
      const nonces = { pairingId, companionNonce: nonce, appNonce: shared.randomNonce() }
      return { nonce: nonces.appNonce, proof: await shared.proveSession(key, 'app', nonces) }
    }
  }
}

const inTab = (h, func) =>
  h.worker.evaluate(
    `(async () => {
      const [tab] = await chrome.tabs.query({ url: ${JSON.stringify(SITE)} })
      const target = { tabId: tab.id }
      const [{ result }] = await chrome.scripting.executeScript({ target, func: ${func} })
      return result
    })()`
  )

const fireMenu = (h, menuItemId, info = {}) =>
  h.worker.evaluate(
    async ([info, url]) => {
      const [tab] = await chrome.tabs.query({ url })
      chrome.contextMenus.onClicked.dispatch(info, tab)
    },
    [{ menuItemId, ...info }, SITE]
  )

async function openSite(h) {
  const page = await h.newPage({ width: 1024, height: 640 })
  await page.goto(SITE)
  // The first archive after a browser start can come back unreadable (#2726), and a build from
  // before that fix then shows a failure no one asked for. This one is thrown away.
  await h.worker.evaluate(async (url) => {
    const [tab] = await chrome.tabs.query({ url })
    await chrome.pageCapture.saveAsMHTML({ tabId: tab.id })
  }, SITE)
  return page
}

async function openPopup(h) {
  const tab = await h.worker.evaluate(async (url) => (await chrome.tabs.query({ url }))[0], SITE)
  const page = await h.newPage(POPUP_SIZE)
  await page.addInitScript((tab) => {
    chrome.tabs.query = (query, callback) => callback(tab ? [tab] : [])
  }, tab)
  await page.goto(`chrome-extension://${h.id}/popup.html`)
  return page
}

// Every scenario returns its page and `shown`, which is asked again once the shot is taken: the
// extension takes some messages away after a few seconds.
async function whenVisible(page, locator) {
  await locator.waitFor()
  return { page, shown: () => locator.isVisible() }
}

// Runs in the page. A toast with a spinner is still working, and is the final state only when its
// request is held.
const toastSettled = (held) => {
  const toast = document.getElementById('birdbrain-capture-toast')?.shadowRoot
  return !!toast?.querySelector('.toast.visible') && (held || !toast.querySelector('.spinner'))
}

async function menuResult(h, menuItemId, route, info) {
  const page = await openSite(h)
  await fireMenu(h, menuItemId, info)
  const held = h.table[route] === 'hold'
  // Only a changed status may keep the request from being sent.
  if (held || !h.statusOverridden) await h.server.waitFor(route)
  await page.waitForFunction(toastSettled, held)
  return { page, shown: () => page.evaluate(toastSettled, held) }
}

// `mode` is the choice on the options page. A tree from before that choice ignores it and shows the
// bar. An unpaired or closed app shows no bar, or a greyed-out one in such a tree.
async function openSelectionBar(h, mode = 'expanded', buttons = '[data-action="tag"]:enabled') {
  await h.worker.evaluate((mode) => chrome.storage.local.set({ birdbrainSelectionBar: mode }), mode)
  const page = await openSite(h)
  await page.locator('#name').dblclick()
  const shown = () => barShows(h, buttons)
  try {
    await page.locator('#birdbrain-selection-bar').waitFor({ state: 'attached', timeout: 10_000 })
  } catch {
    // Reported below, with the likely reason.
  }
  if (!(await shown())) {
    throw new Error('the selection bar did not show: the extension did not accept the stand-in')
  }
  await settleBar(h)
  return { page, shown }
}

// Runs in the content script's world, the only page code that can open the bar's closed root.
const barRoot = `const host = document.getElementById('birdbrain-selection-bar')
  const root = host && chrome.dom.openOrClosedShadowRoot(host)`

const barShows = (h, selector) =>
  inTab(
    h,
    `() => {
      ${barRoot}
      return !!root?.querySelector(${JSON.stringify(selector)})
    }`
  )

// Playwright's `animations: 'disabled'` does not reach a closed root, so the bar would be shot
// part way through fading in.
const settleBar = (h) =>
  inTab(
    h,
    `() => {
      ${barRoot}
      for (const animation of root.getAnimations({ subtree: true })) {
        if (animation.effect.getTiming().iterations !== Infinity) animation.finish()
      }
    }`
  )

const SCENARIOS = {
  popup: {
    offline: true,
    async open(h) {
      const page = await openPopup(h)
      const name = 'Retry connection'
      return whenVisible(page, page.getByRole('button', { name, exact: true }))
    }
  },
  options: {
    offline: true,
    async open(h) {
      const page = await h.newPage(POPUP_SIZE)
      await page.goto(`chrome-extension://${h.id}/options.html`)
      return whenVisible(page, page.getByRole('heading', { name: 'Birdbrain', exact: true }))
    }
  },
  'popup-connected': {
    async open(h) {
      await openSite(h)
      const page = await openPopup(h)
      // Every settled popup has the options button. Only a connected one has the other.
      const name = h.statusOverridden ? 'Extension options' : 'Switch in app'
      return whenVisible(page, page.getByRole('button', { name, exact: true }))
    }
  },
  'popup-capturing': {
    answers: ['/api/captures=hold'],
    async open(h) {
      await openSite(h)
      await fireMenu(h, 'birdbrain-capture-full-page')
      await h.server.waitFor('/api/captures')
      const page = await openPopup(h)
      return whenVisible(page, page.getByRole('button', { name: 'Stop capture', exact: true }))
    }
  },
  'menu-capture': {
    open: (h) => menuResult(h, 'birdbrain-capture-full-page', '/api/captures')
  },
  'menu-selector': {
    open: (h) =>
      menuResult(h, 'birdbrain-create-selector', '/api/selectors', { selectionText: 'Marisol' })
  },
  'selection-icon': {
    open: (h) => openSelectionBar(h, 'icon', '[data-action="open"]')
  },
  'selection-bar': {
    open: (h) => openSelectionBar(h)
  },
  'selection-tag': {
    // The bar is raised on a working connection, so an override shows as the button's result.
    overrideLate: true,
    async open(h) {
      const { page } = await openSelectionBar(h)
      h.server.override(h.table)
      const box = await inTab(
        h,
        `() => {
          ${barRoot}
          return root.querySelector('[data-action="tag"]').getBoundingClientRect().toJSON()
        }`
      )
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
      // The bar keeps its spinner while a request the tag waits for is held. It does not wait for
      // the selector list.
      const held = Object.keys(h.table).filter(
        (path) => h.table[path] === 'hold' && path !== '/api/selectors/active'
      )
      for (const path of held) await h.server.waitFor(path)
      const shown = () => barShows(h, held.length > 0 ? '.spinner' : '.result .message')
      for (const limit = Date.now() + 20_000; !(await shown());) {
        if (Date.now() > limit) throw new Error('the selection bar never showed a result')
        await new Promise((done) => setTimeout(done, 100))
      }
      // A changed answer may end the tag before it is sent.
      if (!h.overridden) await h.server.waitFor('/api/tags/apply')
      await settleBar(h)
      return { page, shown }
    }
  }
}

// A real menu click grants activeTab, which a dispatched one cannot, so without this every
// Capture would report that its screenshot failed. Only a copy of the build gets it.
function copyBuild(repo, target) {
  cpSync(join(repo, 'extension/dist'), target, { recursive: true })
  const file = join(target, 'manifest.json')
  const manifest = JSON.parse(readFileSync(file, 'utf8'))
  manifest.host_permissions.push('<all_urls>')
  writeFileSync(file, JSON.stringify(manifest))
  return target
}

async function shoot(name, { repo, output, label, theme, overrides }) {
  const { chromium } = createRequire(join(repo, 'package.json'))('@playwright/test')
  const scenario = SCENARIOS[name]
  const { defaults, session } = await appOf(repo, theme)
  const table = withOverrides(defaults, [...(scenario.answers ?? []), ...overrides])
  const file = join(output, `${name}-${label}.png`)
  rmSync(file, { force: true })
  const server = await serve(scenario.overrideLate ? defaults : table, scenario.offline, session)
  const temporary = mkdtempSync(join(tmpdir(), 'birdbrain-extension-'))
  const clean = () => rmSync(temporary, { recursive: true, force: true })
  // Playwright ends the process on Ctrl+C, which skips the finally below.
  process.once('exit', clean)
  let context
  try {
    const dist = copyBuild(repo, join(temporary, 'dist'))
    context = await chromium.launchPersistentContext(join(temporary, 'profile'), {
      executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium',
      headless: true,
      ignoreDefaultArgs: ['--disable-extensions'],
      colorScheme: theme,
      timezoneId: 'UTC',
      timeout: 30_000,
      args: [
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        `--host-resolver-rules=MAP * 127.0.0.1:${server.port}`,
        `--disable-extensions-except=${dist}`,
        `--load-extension=${dist}`
      ]
    })
    const worker =
      context.serviceWorkers()[0] ??
      (await context.waitForEvent('serviceworker', { timeout: 15_000 }))
    const id = new URL(worker.url()).host
    if (session) {
      await worker.evaluate((p) => chrome.storage.local.set({ birdbrainPairing: p }), PAIRING)
    }
    // The worker's first poll can run before the pairing is stored, and the next is 30 s away.
    // This message polls now and answers once the status has landed.
    if (!scenario.offline && typeof server.table['/api/status'] === 'object') {
      const page = await context.newPage()
      await page.goto(`chrome-extension://${id}/options.html`)
      await page.evaluate(() => chrome.runtime.sendMessage({ type: 'CASE_ACTIVATED' }))
      await page.close()
    }
    const { page, shown } = await scenario.open({
      worker,
      server,
      id,
      table,
      overridden: overrides.length > 0,
      statusOverridden: table['/api/status'] !== defaults['/api/status'],
      async newPage(viewport) {
        const page = await context.newPage()
        await page.setViewportSize(viewport)
        return page
      }
    })
    const image = await page.screenshot({ animations: 'disabled' })
    if (!(await shown())) throw new Error(`${name} was gone before its shot was taken`)
    if (server.unknown.length) throw new Error('the extension asked for an unknown route')
    const [unused] = server.unused(overrides)
    if (unused) throw new Error(`--answer ${unused} had no effect: ${name} never asked for it`)
    writeFileSync(file, image)
    process.stdout.write(`${file}\n`)
  } catch (error) {
    // Named here because a missing answer often shows first as a wait that times out.
    if (server.unknown.length === 0) throw error
    throw new Error(`${name}: the stand-in has no answer for ${server.unknown}`, { cause: error })
  } finally {
    try {
      await context?.close()
    } finally {
      server.close()
      clean()
      process.off('exit', clean)
    }
  }
}

const USAGE = `usage: node scripts/agent-pipeline/extension-worker.mjs --output <dir> --label <name>
  [--repo <worktree>] [--theme dark|light] [--answer <route>=hold|drop|<status>|<json>]... <scenario>...
scenarios: ${Object.keys(SCENARIOS).join(', ')}`

export async function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      repo: { type: 'string', default: process.cwd() },
      output: { type: 'string' },
      label: { type: 'string' },
      theme: { type: 'string', default: 'dark' },
      answer: { type: 'string', multiple: true, default: [] }
    }
  })
  const { label = '', theme, answer: overrides } = values
  const known = positionals.every((name) => Object.hasOwn(SCENARIOS, name))
  if (
    !values.output ||
    !/^[a-z0-9-]+$/.test(label) ||
    !['dark', 'light'].includes(theme) ||
    positionals.length === 0 ||
    !known
  ) {
    throw new Error(USAGE)
  }
  withOverrides(answers(theme), overrides)
  const closed = positionals.find((name) => SCENARIOS[name].offline)
  if (closed && overrides.length > 0) {
    throw new Error(`--answer cannot change ${closed}: it shows the app closed`)
  }
  const repo = resolve(values.repo)
  for (const file of ['background.js', 'content.js', 'manifest.json']) {
    if (!existsSync(join(repo, 'extension/dist', file))) {
      throw new Error(`${repo}/extension/dist/${file} is missing: run pnpm build:extension there`)
    }
  }
  const output = resolve(values.output)
  mkdirSync(output, { recursive: true })
  for (const name of positionals) await shoot(name, { repo, output, label, theme, overrides })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv.slice(2))
}
