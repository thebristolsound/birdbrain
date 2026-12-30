#!/usr/bin/env node
/* global AbortSignal, window */
// Launch smoke for the artifact electron-builder just wrote under dist/.
//
// The pre-ship gate (docs/agents/pre-ship-validation.md, section 3)
// opens with "install -> launch" on the CI-built installer, and until now that step
// was human-run only. This script does that step by machine on the exact artifact:
// on Windows it silent-installs the NSIS .exe and launches the installed program; on
// Linux it runs the AppImage. Either way the app gets a throwaway userData directory,
// and the pass condition is the capture server answering on its port, which sits
// after the database open and migration, the signing key, and the server token in
// src/main/index.ts, so a 200 proves the packaged main process got through startup.
//
// It launches twice against the same userData directory, and the second launch is
// the point (#653): the folder the app advertises has to be at the same path after
// a quit, so <userData>/extension/manifest.json and the extension-version stamp
// have to be there after both. It does not distinguish a copy that was left alone
// from one the second launch rewrote; either way the path holds a loadable folder,
// which is what the advertised path has to do.
//
// On Linux the second launch also runs the app from a DIFFERENT directory, which is
// the condition #653 is actually about. --appimage-extract-and-run does not mount:
// AppImageKit v12's runtime (src/runtime.c:580-695, and the same literals are in the
// runtime electron-builder ships) extracts to $TMPDIR/appimage_extracted_<md5 of the
// AppImage's own bytes>. The digest is content-derived, so renaming or copying the
// artifact changes nothing — TMPDIR is the half that can differ. Each launch gets
// its own, the first one is deleted before the second starts, and the script asserts
// each launch really did extract under its own TMPDIR, so process.resourcesPath
// differed and the first launch's copy of it no longer exists. That is the mount
// churn, without FUSE. Windows has no mount and is launched twice unchanged.
//
// What it still does not prove: that Chrome's loaded extension keeps working, which
// no headless probe can show and which stays a human gate step.
//
// A third launch proves one Capture (#2285). Playwright drives the packaged app's own window
// through one background Capture of a page this script serves, and exports the Case. The
// launch passes only if the Case's Manifest holds the `capture` entry, the page archive on disk
// matches it (scripts/package-smoke-manifest.mjs) and the standalone verifier passes the
// exported package. An installed app refuses a background Capture of a local address, on
// purpose, and that stays so: the page has a made-up name that only this launch's Chromium
// resolves, to this machine (PAGE_HOST). The extension and viewing a Capture stay with the human
// checklist and the Playwright suite.
//
// Two facts about the environment this leans on: BIRDBRAIN_USER_DATA relocates
// the app's data directory, and a plaintext signing key, seeded by
// scripts/dev-seed/profile.mjs, keeps initSigningKey on its
// existing-key branch, so the #414 acknowledgement modal (which fires whenever
// safeStorage is unavailable, as it is on a headless runner) never opens.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { _electron } from '@playwright/test'
import { build as bundle } from 'esbuild'
import { prepareProfile } from './dev-seed/profile.mjs'
import { startBudget } from './package-smoke-budget.mjs'
import { checkCaptureRecord, unpackPackage } from './package-smoke-manifest.mjs'

// CAPTURE_SERVER_PORT in src/shared/constants.ts; this script cannot import TypeScript.
const PORT = 19845
const STATUS_URL = `http://127.0.0.1:${PORT}/api/status`
const BUDGET_MS = 90_000
const POLL_MS = 500
const ANSWER_MS = 10_000
// From the window opening to the verifier's answer.
const CAPTURE_BUDGET_MS = 90_000
// The workflows stop this script's step after 5 minutes, and then nothing here prints a reason or
// clears up. So every wait below also ends with this budget, which leaves 30 s for both.
const TOTAL_BUDGET_MS = 270_000
const timeLeft = startBudget(TOTAL_BUDGET_MS)

// The app reads the address's text, so a dotted name outside the private suffixes passes its
// check (src/shared/localAddress.ts). `.test` is reserved (RFC 6761): no public name server
// answers for it, so the request cannot leave this machine if the mapping below stops working.
const PAGE_HOST = 'page.birdbrain-smoke.test'

const root = process.cwd()
const { version, build } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf-8'))
const productName = build.productName
const dist = join(root, build.directories?.output ?? 'dist')

// The throwaway directories: the userData profile and, on Linux, one TMPDIR per
// launch. process.exit() skips finally blocks, so fail() clears them, not main.
const scratch = []

function scratchDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

function clearScratch() {
  // Retries: Windows holds a file for a moment after the process that had it open is killed.
  const options = { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }
  while (scratch.length) rmSync(scratch.pop(), options)
}

function fail(message) {
  console.error(`package-smoke: ${message}`)
  if (timeLeft() === 1) {
    console.error(`package-smoke: the whole test used up its ${TOTAL_BUDGET_MS}ms`)
  }
  // Last: it can throw, and the reason has to be out by then.
  clearScratch()
  process.exit(1)
}

function findArtifact(pattern) {
  if (!existsSync(dist)) fail(`no ${dist}; run pnpm package:<os> first`)
  const names = readdirSync(dist)
  const hit = names.find((n) => pattern.test(n))
  if (!hit)
    fail(`no artifact matching ${pattern} in dist/ (found: ${names.join(', ') || 'nothing'})`)
  return join(dist, hit)
}

// `false` means that something holds the port and does not answer, which is not a free port.
async function statusAnswers() {
  try {
    const res = await fetch(STATUS_URL, { signal: AbortSignal.timeout(timeLeft(ANSWER_MS)) })
    if (!res.ok) return null
    return await res.json()
  } catch (err) {
    return err.name === 'TimeoutError' ? false : null
  }
}

async function seedUserData() {
  const dir = scratchDir('birdbrain-smoke-')
  await prepareProfile(dir, { operatorName: 'Package smoke' })
  return dir
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// Returns { command, args } for the launch, having installed or unpacked as needed.
function prepareLaunch() {
  const v = escapeRegExp(version)
  if (process.platform === 'win32') {
    const installer = findArtifact(new RegExp(`^${escapeRegExp(productName)}-Setup-${v}\\.exe$`))
    console.log(`package-smoke: silent install ${installer}`)
    const install = spawnSync(installer, ['/S'], { stdio: 'inherit', timeout: timeLeft() })
    if (install.error) fail(`the installer did not finish: ${install.error.message}`)
    if (install.status !== 0) fail(`installer exited ${install.status}`)
    // A one-click NSIS build launches the app when it finishes, silent or not
    // (runAfterFinish defaults to true). That instance would own the port and
    // the real userData directory, so end it before launching the probe.
    spawnSync('taskkill', ['/IM', `${productName}.exe`, '/F', '/T'], { stdio: 'ignore' })
    const exe = join(process.env.LOCALAPPDATA ?? '', 'Programs', productName, `${productName}.exe`)
    if (!existsSync(exe)) fail(`installed executable not found at ${exe}`)
    return { command: exe, args: [] }
  }
  if (process.platform === 'linux') {
    const appImage = findArtifact(new RegExp(`^${escapeRegExp(productName)}-${v}\\.AppImage$`))
    spawnSync('chmod', ['+x', appImage])
    // --appimage-extract-and-run: no FUSE on a runner. The extracted chrome-sandbox
    // loses its setuid bit, so Chromium's SUID sandbox cannot start; --no-sandbox
    // is the documented answer and costs this probe nothing, since it asserts the
    // main process boots, not the renderer's sandbox posture.
    return { command: appImage, args: ['--appimage-extract-and-run', '--no-sandbox'] }
  }
  fail(`unsupported platform ${process.platform}; release.yml packages win32 and linux`)
}

// The AppImage runtime is the process we spawned; the Electron binary it extracts
// and runs is its child, and a signal to the runtime alone leaves that child (and
// the stdout pipe it holds) alive, so this script would never exit. Signal the
// process group on Linux and the process tree on Windows.
async function stop(child) {
  const signalGroup = (sig) => {
    try {
      process.kill(-child.pid, sig)
    } catch {
      // Already gone.
    }
  }
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/F', '/T'], { stdio: 'ignore' })
  } else {
    signalGroup('SIGTERM')
  }
  await new Promise((r) => setTimeout(r, 3000))
  if (process.platform !== 'win32') signalGroup('SIGKILL')
}

// One launch against `userData`, stopped once the server answers or the budget runs
// out. Everything the pass condition needs is read before the app is stopped —
// including the extraction directory, which the AppImage runtime removes on exit.
async function launchOnce(command, args, userData, label, appTmp) {
  const output = []
  const started = Date.now()
  const budget = timeLeft(BUDGET_MS)
  console.log(`package-smoke: ${label} launch ${command} ${args.join(' ')}`)
  const child = spawn(command, [...args, `--user-data-dir=${userData}`], {
    env: { ...process.env, BIRDBRAIN_USER_DATA: userData, ...(appTmp ? { TMPDIR: appTmp } : {}) },
    stdio: ['ignore', 'pipe', 'pipe'],
    // Own process group, so stop() can signal the whole tree (see there).
    detached: process.platform !== 'win32'
  })
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk) => output.push(chunk.toString()))
  }
  let exited = null
  child.on('exit', (code, signal) => {
    exited = { code, signal }
  })

  let status = null
  while (Date.now() - started < budget) {
    if (exited) break
    status = await statusAnswers()
    if (status) break
    await new Promise((r) => setTimeout(r, POLL_MS))
  }

  const elapsed = Date.now() - started
  const dbExists = existsSync(join(userData, 'birdbrain.db'))
  const extensionCopied = existsSync(join(userData, 'extension', 'manifest.json'))
  const stampExists = existsSync(join(userData, 'extension-version'))
  const extractedIn = appTmp
    ? readdirSync(appTmp)
        .filter((n) => n.startsWith('appimage_extracted_'))
        .map((n) => join(appTmp, n))
    : []
  // Read here: after stop() every launch has exited.
  const exitedEarly = exited
  await stop(child)
  return {
    label,
    budget,
    status,
    output,
    exited: exitedEarly,
    elapsed,
    dbExists,
    extensionCopied,
    stampExists,
    extractedIn
  }
}

function assertLaunchPassed(run, userData) {
  const { label, budget, status, output, exited, elapsed, dbExists, extensionCopied, stampExists } =
    run
  if (status && dbExists && extensionCopied && stampExists) return
  console.error(`--- app output (${label} launch, tail) ---`)
  console.error(output.join('').split('\n').slice(-40).join('\n'))
  if (exited) {
    fail(
      `${label} launch: app exited early (code ${exited.code}, signal ${exited.signal}) after ${elapsed}ms`
    )
  }
  if (!status) fail(`${label} launch: no answer from ${STATUS_URL} within ${budget}ms`)
  if (!dbExists) {
    fail(`${label} launch: server answered but ${join(userData, 'birdbrain.db')} was never created`)
  }
  if (!extensionCopied) {
    fail(
      `${label} launch: server answered but ${join(userData, 'extension', 'manifest.json')} does not exist — the bundled extension was not copied under user data (#653)`
    )
  }
  fail(
    `${label} launch: server answered but ${join(userData, 'extension-version')} does not exist — the copy was never stamped with the app version (#653)`
  )
}

// The premise of the two-launch check on Linux: each launch extracted the AppImage
// under its own TMPDIR, so the app ran from a different resources path each time and
// the first one was deleted before the second started. Asserted rather than assumed,
// because it is what the gate document claims this leg establishes.
function assertRanFromDifferentDirectories(first, second) {
  if (process.platform !== 'linux') return
  for (const run of [first, second]) {
    if (run.extractedIn.length === 0) {
      fail(
        `${run.label} launch: no appimage_extracted_* directory under its own TMPDIR, so this leg does not show the app running from a changed path (#653)`
      )
    }
  }
  const [firstDir] = first.extractedIn
  const [secondDir] = second.extractedIn
  if (firstDir === secondDir) fail(`both launches ran from ${firstDir}; the paths did not change`)
  if (existsSync(firstDir))
    fail(`${firstDir} still exists; the first launch's directory was not removed`)
  console.log(`package-smoke: ran from ${firstDir}, then ${secondDir}`)
}

// The port the previous launch held is released by the OS asynchronously, and a
// launch that bound nothing would otherwise be "proved" by that instance's own answer.
async function waitForPortFree() {
  const deadline = Date.now() + timeLeft(15_000)
  while (Date.now() < deadline) {
    if ((await statusAnswers()) === null) return
    await new Promise((r) => setTimeout(r, POLL_MS))
  }
  fail(`${STATUS_URL} is still held after the previous launch was stopped`)
}

async function servePage() {
  const requests = []
  const server = createServer((req, res) => {
    requests.push(req.url)
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<!doctype html><title>Package smoke page</title><h1>Package smoke page</h1>')
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return { url: `http://${PAGE_HOST}:${server.address().port}/page`, requests, server }
}

const tail = (text) => text.split('\n').slice(-40).join('\n')

// Takes one background Capture of `url` through the app's window and returns its Case's id.
async function captureThroughWindow(page, url) {
  await page.getByTestId('app-ready').waitFor()
  await page.evaluate(() => {
    window.location.hash = '/cases/new?blank=true'
  })
  await page.getByTestId('case-name-input').fill('Package smoke')
  await page.getByTestId('case-create-btn').click()
  await page.waitForURL(/#\/cases\/.+\/overview/)
  const caseId = page.url().match(/cases\/([^/]+)/)[1]
  await page.evaluate((id) => {
    window.smokeActivity = []
    window.birdbrain.onCaptureActivity((event) => window.smokeActivity.push(event))
    window.location.hash = `/cases/${id}/captures`
  }, caseId)
  await page.getByTestId('capture-menu-btn').click()
  await page.getByTestId('add-urls-input').fill(url)
  await page.getByTestId('add-urls-submit').click()

  // An installed app ignores the e2e VPN switch, so on a machine with no VPN the warning opens.
  const warning = page.getByTestId('vpn-warning-continue')
  const refusal = page.getByTestId('add-urls-refused').or(page.getByTestId('add-urls-rejections'))
  const ended = page.waitForFunction(
    (target) =>
      window.smokeActivity.find(
        (event) => event.url === target && event.type !== 'queued' && event.type !== 'received'
      ),
    url,
    { timeout: CAPTURE_BUDGET_MS }
  )
  const refused = refusal
    .waitFor({ timeout: CAPTURE_BUDGET_MS })
    .then(async () => Promise.reject(new Error(`not queued: ${await refusal.innerText()}`)))
  const answered = warning
    .waitFor({ timeout: CAPTURE_BUDGET_MS })
    .then(() => warning.click())
    .then(() => ended)
  const event = await (await Promise.race([ended, refused, answered])).jsonValue()
  if (event.type !== 'stored') throw new Error(`the Capture ended as ${JSON.stringify(event)}`)
  return caseId
}

// Exports the Case on screen as an Evidence Package. The save dialog is the system's own, which
// nothing here can press, so the main process answers it with `packagePath`.
async function exportThroughWindow(app, page, packagePath) {
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = () => Promise.resolve({ canceled: false, filePath })
  }, packagePath)
  await page.getByTestId('topbar-case-name').click()
  await page.getByRole('menuitem', { name: 'Export…', exact: true }).click()
  await page.getByTestId('export-submit').click()
  await page.getByText(`· ${packagePath}`).waitFor()
}

// The standalone verifier, bundled from the source and with the target of
// scripts/build-verifier.mjs and run by Node. Not that script's single-file binary: on Windows it
// starts postject through a .cmd launcher, which Node refuses to do without a shell.
async function verifyPackage(packagePath, dir, captureId) {
  const verifier = join(dir, 'verifier.cjs')
  const unpacked = join(dir, 'package')
  await bundle({
    entryPoints: [join(root, 'src', 'verifier', 'cli.ts')],
    outfile: verifier,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    alias: { '@shared': join(root, 'src', 'shared') }
  })
  unpackPackage(packagePath, unpacked)
  const { status, stdout, stderr } = spawnSync(process.execPath, [verifier, unpacked], {
    encoding: 'utf8',
    timeout: timeLeft(30_000)
  })
  if (status !== 0 || !stdout.includes('RESULT: PASS') || !stdout.includes(captureId)) {
    throw new Error(`the verifier did not pass the package (exit ${status}):\n${stdout}${stderr}`)
  }
}

async function proveCapture(app, page, { url, requests }, userData) {
  page.setDefaultTimeout(30_000)
  const caseId = await captureThroughWindow(page, url)
  if (requests.length === 0) throw new Error(`the app never asked this script for ${url}`)
  const entry = checkCaptureRecord(join(userData, 'captures', caseId), url)
  const dir = scratchDir('birdbrain-smoke-export-')
  const packagePath = join(dir, 'evidence.zip')
  await exportThroughWindow(app, page, packagePath)
  await verifyPackage(packagePath, dir, entry.captureId)
  return entry
}

// The third launch. Playwright starts it, since driving the window needs its debugging
// arguments; they come before ours, where the AppImage runtime no longer sees
// --appimage-extract-and-run, so the variable it reads instead stands in.
async function captureOnce(command, args, userData, appTmp) {
  const started = Date.now()
  const served = await servePage()
  // A launch that Playwright gives up on rejects, and so do promises of its own that nothing
  // handles, which would end this script before it stops the app and clears up.
  process.on('unhandledRejection', (err) => {
    console.error(`package-smoke: Playwright also reported: ${String(err).split('\n')[0]}`)
  })
  console.log(`package-smoke: capture launch ${command}, serving ${served.url}`)
  const app = await _electron
    .launch({
      executablePath: command,
      args: [
        ...args.filter((arg) => arg !== '--appimage-extract-and-run'),
        `--user-data-dir=${userData}`,
        `--host-resolver-rules=MAP ${PAGE_HOST} 127.0.0.1`
      ],
      env: {
        ...process.env,
        BIRDBRAIN_USER_DATA: userData,
        ...(appTmp ? { TMPDIR: appTmp, APPIMAGE_EXTRACT_AND_RUN: '1' } : {})
      },
      timeout: timeLeft(BUDGET_MS)
    })
    .catch(async (err) => {
      // Playwright is still killing the app at this point.
      await new Promise((r) => setTimeout(r, 3000))
      // Its message carries everything the app printed.
      throw new Error(`capture launch: ${tail(err.message)}`)
    })
  const child = app.process()
  const output = []
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk) => output.push(chunk.toString()))
  }
  const budget = timeLeft(CAPTURE_BUDGET_MS)
  let timer
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`not finished within ${budget}ms`)), budget)
  })
  try {
    const page = await Promise.race([app.firstWindow(), deadline])
    const entry = await Promise.race([proveCapture(app, page, served, userData), deadline])
    return { entry, url: served.url, elapsed: Date.now() - started }
  } catch (err) {
    console.error('--- app output (capture launch, tail) ---')
    console.error(tail(output.join('')))
    throw new Error(`capture launch: ${err.message}`, { cause: err })
  } finally {
    clearTimeout(timer)
    await stop(child)
    served.server.close()
  }
}

async function main() {
  if ((await statusAnswers()) !== null) {
    fail(`something already holds ${STATUS_URL}; the probe would prove nothing`)
  }

  const { command, args } = prepareLaunch()
  const userData = await seedUserData()
  // Linux only: TMPDIR is where --appimage-extract-and-run puts the app, so a
  // fresh one per launch is a fresh resources path (see the header).
  const appTmp = process.platform === 'linux' ? scratchDir('birdbrain-smoke-tmp-') : null
  const first = await launchOnce(command, args, userData, 'first', appTmp)
  assertLaunchPassed(first, userData)
  await waitForPortFree()
  if (appTmp) rmSync(appTmp, { recursive: true, force: true })
  // Same user data, a directory the first launch never ran from: the relaunch
  // the gate's section 3 checks by hand.
  const secondTmp = process.platform === 'linux' ? scratchDir('birdbrain-smoke-tmp-') : null
  const second = await launchOnce(command, args, userData, 'second', secondTmp)
  assertLaunchPassed(second, userData)
  assertRanFromDifferentDirectories(first, second)
  await waitForPortFree()
  if (secondTmp) rmSync(secondTmp, { recursive: true, force: true })
  const captureTmp = process.platform === 'linux' ? scratchDir('birdbrain-smoke-tmp-') : null
  const capture = await captureOnce(command, args, userData, captureTmp)
  console.log(
    `package-smoke: pass in ${first.elapsed}ms + ${second.elapsed}ms + ${capture.elapsed}ms; status keys: ${Object.keys(second.status).sort().join(', ')}; database created; extension folder and version stamp present after both launches; Capture ${capture.entry.captureId} of ${capture.url} matches its Manifest entry and the verifier passed the export`
  )
  clearScratch()
  // Explicit: a pipe left open by a grandchild that survived stop() must not turn
  // a pass into a hung job.
  process.exit(0)
}

main().catch((err) => fail(err instanceof Error ? (err.stack ?? err.message) : String(err)))
