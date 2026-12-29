// A running copy of the built app, driven through the calls its own screens make.
//
// Each copy has a throwaway profile and a capture port of its own. The copies reach each other
// through the loopback bridge (src/main/services/sharing/loopbackTransport.ts), a folder both
// read, so a run needs no internet and never contacts a relay. The bridge works in an unpackaged
// build only.

import { _electron } from '@playwright/test'
import { Blob } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { appendFile, mkdir, mkdtemp, readdir, readFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { prepareProfile, profileLaunch } from '../dev-seed/profile.mjs'

const freePort = () =>
  new Promise((done, fail) => {
    const server = createServer()
    server.once('error', fail)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => done(port))
    })
  })

const wait = (ms) => new Promise((done) => setTimeout(done, ms))

const BOUNDARY = '----MultipartBoundary--stress----'

const mhtml = (url, title) =>
  [
    'From: <Saved by Blink>',
    `Snapshot-Content-Location: ${url}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/related; type="text/html"; boundary="${BOUNDARY}"`,
    '',
    `--${BOUNDARY}`,
    'Content-Type: text/html; charset="UTF-8"',
    'Content-Transfer-Encoding: binary',
    `Content-Location: ${url}`,
    '',
    `<html><head><title>${title}</title></head><body>${title}</body></html>`,
    `--${BOUNDARY}--`,
    ''
  ].join('\r\n')

function unzip(zip, dir) {
  // bsdtar, which Windows ships as `tar`, reads zips; GNU tar does not.
  const [tool, args] =
    process.platform === 'win32'
      ? [
          join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe'),
          ['-xf', zip, '-C', dir]
        ]
      : ['unzip', ['-oq', zip, '-d', dir]]
  const { status, error, stderr } = spawnSync(tool, args, { encoding: 'utf-8' })
  if (status !== 0) throw new Error(`${tool} could not unpack ${zip}: ${error ?? stderr}`)
}

export class AppCopy {
  constructor({ code, root, workDir, bridge, verifier, onTrouble }) {
    Object.assign(this, { code, root, workDir, bridge, verifier, onTrouble })
    this.exports = 0
    this.opened = false
    this.lost = false
  }

  async prepare() {
    this.dir = await mkdtemp(join(this.workDir, `${this.code}-`))
    this.port = await freePort()
    await prepareProfile(this.dir, {
      operatorName: `Operator ${this.code}`,
      completedOnboarding: true
    })
  }

  /** Opens the profile, giving up on a copy that is not ready in time. */
  async start() {
    const { args, env } = profileLaunch(this.dir)
    this.app = await _electron.launch({
      args: ['.', ...args],
      cwd: this.root,
      env: {
        ...process.env,
        ...env,
        BIRDBRAIN_CAPTURE_SERVER_PORT: String(this.port),
        BIRDBRAIN_E2E_SHARING_BRIDGE: this.bridge,
        BIRDBRAIN_E2E_SHARING_OFF: '0',
        BIRDBRAIN_E2E_VPN: 'seen'
      }
    })
    this.ending = false
    this.app.once('close', () => {
      if (this.ending) return
      this.lost = this.opened
      this.onTrouble(`${this.code} closed by itself`)
    })
    this.page = await this.app.firstWindow()
    this.page.on('pageerror', (error) =>
      this.onTrouble(`${this.code} logged an uncaught error in its window: ${error.message}`)
    )
    this.page.on('crash', () => this.onTrouble(`the window of ${this.code} crashed`))
    await this.page.waitForSelector('[data-testid="app-ready"]', { timeout: 60_000 })
    this.token = (await readFile(join(this.dir, 'server-token'), 'utf-8')).trim()
    this.opened = true
  }

  api(method, ...args) {
    return this.page.evaluate(
      ([method, args]) => {
        const [area, name] = method.split('.')
        return globalThis.birdbrain[area][name](...args)
      },
      [method, args]
    )
  }

  /** Posts a page to the copy's Capture Server, the way the extension does. */
  async capture(caseId, slug) {
    const url = `https://example.com/${slug}`
    const form = new globalThis.FormData()
    const fields = {
      source: 'manual',
      caseId,
      url,
      title: slug,
      timestamp: new Date().toISOString(),
      textContent: slug,
      extensionVersion: '0.1.0',
      browserVersion: 'Chrome/120',
      userAgent: 'Mozilla/5.0'
    }
    for (const [name, value] of Object.entries(fields)) form.append(name, value)
    form.append('mhtml', new Blob([mhtml(url, slug)], { type: 'multipart/related' }), 'page.mhtml')
    const response = await fetch(`http://127.0.0.1:${this.port}/api/captures`, {
      method: 'POST',
      body: form,
      headers: { 'X-Birdbrain-Token': this.token }
    })
    const answer = await response.json()
    if (answer.status !== 'ok') throw new Error(`capture refused: ${JSON.stringify(answer)}`)
    return answer.captureId
  }

  /** Ends the process with no chance to clean up, then opens the same profile again. */
  async killAndRestart(delayMs) {
    await wait(delayMs)
    this.ending = true
    const closed = new Promise((done) => this.app.once('close', done))
    this.app.process().kill('SIGKILL')
    await closed
    try {
      await this.start()
    } catch (error) {
      this.lost = true
      this.onTrouble(`${this.code} did not open again after it was killed: ${error.message}`)
      throw error
    }
  }

  /** Exports the Case as an Evidence Package and runs the standalone verifier's code on it. */
  async verifyExport(caseId) {
    const base = join(this.workDir, `${this.code}-package-${++this.exports}`)
    const filePath = `${base}.zip`
    await this.app.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = () => Promise.resolve({ canceled: false, filePath })
    }, filePath)
    try {
      await this.api('export.generateReport', caseId, {
        format: 'zip',
        exportClass: 'evidence',
        include: {
          captures: true,
          screenshots: true,
          auditTrail: true,
          notes: true,
          annotations: 'none'
        },
        outputPath: ''
      })
    } catch (error) {
      return { exitCode: 1, detail: `the export was refused: ${error.message}` }
    }
    if (!existsSync(filePath)) return { exitCode: 1, detail: 'the export wrote no file' }
    await mkdir(base)
    unzip(filePath, base)
    const { status, stdout, stderr } = spawnSync(process.execPath, [this.verifier, base], {
      encoding: 'utf-8'
    })
    return { exitCode: status ?? 1, detail: `${stdout}${stderr}`.trim() }
  }

  /** Adds a byte to a Capture's stored page, for the self-test. */
  async damageCapture(caseId, captureId) {
    const dir = join(this.dir, 'captures', caseId)
    const file = (await readdir(dir, { recursive: true })).find(
      (name) => name.includes(captureId) && name.endsWith('.mhtml')
    )
    if (!file) throw new Error(`found no stored page for capture ${captureId} in ${dir}`)
    await appendFile(join(dir, file), ' ')
  }

  async memoryMb() {
    const kilobytes = await this.app.evaluate(({ app }) =>
      app.getAppMetrics().reduce((sum, { memory }) => sum + memory.workingSetSize, 0)
    )
    return Math.round(kilobytes / 1024)
  }

  /** Quits the app, or kills it when it does not quit, as with a native dialog open. */
  async close() {
    this.ending = true
    if (!this.app) return
    const closed = this.app.close().then(
      () => true,
      () => true
    )
    if (!(await Promise.race([closed, wait(10_000)]))) this.kill()
  }

  kill() {
    this.ending = true
    try {
      this.app?.process().kill('SIGKILL')
    } catch {
      // Already gone: Playwright drops its handle on a closed app.
    }
  }
}
