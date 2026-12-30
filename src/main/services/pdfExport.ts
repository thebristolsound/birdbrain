import { app, BrowserWindow, session } from 'electron'
import type { WebContents } from 'electron'
import { pathToFileURL } from 'url'
import type { Capture, HashVerification } from '@shared/types'
import { recordedHttpStatus } from '@shared/httpStatus'
import type { EntryTimeLimit } from '@shared/verify/entryTimeLimits'
import type { TrustedTimeResult } from '@shared/verify/trustedTime'
import {
  TRUSTED_TIME_UNRECORDED_STAMPED_AT,
  timeLimitStatement,
  timesDisagree,
  trustedTimeAttestingParty,
  trustedTimeLabel
} from '@shared/trustedTimeDisclosure'

// Total budget for load + inject + print. The load reads one local file and
// waits for no site: isExportRequestAllowed refuses every other request.
const RENDER_TIMEOUT_MS = 45_000
// Brief settle after the cover injection so layout is final before printing.
const POST_INJECT_SETTLE_MS = 300
// Desktop-typical render width (FireShot captures at the live browser window,
// almost always ~1920). Wider than the 1280 capture viewport on purpose: less
// line-wrapping keeps very long pages shorter, which matters because the whole
// document must fit under the 200-inch PDF page ceiling after scaling.
const RENDER_WIDTH_PX = 1920
const RENDER_HEIGHT_PX = 1080
const CSS_PX_PER_INCH = 96
// PDF (and Acrobat) cap page dimensions at 200×200 inches. Content taller than
// that paginates into successive full-height pages instead of being scaled.
const MAX_PAGE_INCHES = 200
// FireShot-parity: output is scaled to fit A4 paper width (its PDFs are 595pt
// wide regardless of capture width). Besides matching the client's expected
// look, the downscale packs ~1.6× more content under the 200-inch page ceiling,
// which keeps very long pages (30k+ px) on a single continuous page.
const PAGE_WIDTH_INCHES = 8.27
// Chromium's Page.printToPDF accepts scale in [0.1, 2].
const MIN_PRINT_SCALE = 0.1
const MAX_PRINT_SCALE = 2
// The trusted-time row leads with the shared axis label (report.html renders
// the same one), then adds this artifact's own one-line explanation. Only the
// label and the token-fallback phrases are shared; the explanation deliberately
// is not, so this comment claims no more than that. 'none' is the honest floor
// — genuinely unstamped and absent-from-the-manifest are indistinguishable from
// the manifest alone, and both mean the printed capture time is the operator's
// local clock — so it is stated, never omitted.
// Never "a token was requested": the manifest records tokens, not requests, and
// an installation can decline trusted timestamping outright (#1169), in which
// case no request was made for any capture it holds. "None that attests this
// Capture's Content Hash" rather than a flat "holds none", because a token
// that does not parse or that attests other bytes resolves 'pending' too and
// stays in the manifest.
const TRUSTED_TIME_PENDING_DETAIL =
  "the Manifest holds none that attests this Capture's Content Hash, and does not record " +
  'whether one was requested'
const TRUSTED_TIME_NONE_DETAIL = 'no RFC 3161 token is retained for this capture'

// The result of the last integrity check, in words. The stored values stay as
// they are (package format). 'missing' also covers a file that is there and
// cannot be read, 'chain-broken' a whole chain that does not hold the Capture,
// and 'verifier-too-old' must not blame the build that prints it, because a
// newer one can print what an older one stored.
const INTEGRITY_CHECK_TEXT: Record<HashVerification['status'], string> = {
  verified: 'matches the recorded hash',
  tampered: 'changed since capture',
  missing: 'a stored file was missing or could not be read',
  'chain-broken': 'chain check failed',
  legacy: 'legacy record, not re-hashed',
  'verifier-too-old':
    'no result: the Manifest holds an entry from a newer Birdbrain than the one that checked it'
}

// Says "recorded for" the stored page file, not that the hash is the file's: the
// export does not hash the file, so it cannot speak for one that changed.
const ABOUT_THIS_PDF =
  `Printed from the stored page file when this PDF was exported, in a window ${RENDER_WIDTH_PX} ` +
  'pixels wide, with scripts off and no request to any site, so content that the stored file ' +
  'does not hold is missing. This PDF is not in the Manifest. The Content Hash above was ' +
  "recorded for the stored page file. It is not this PDF's hash."

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function formatTimestamp(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return `${date.toISOString()} (${date.toLocaleString()})`
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

// The "after" limit of a Capture with no token (#798). A PDF travels without the package, so it
// says where the check is and that this file does not hold the token.
function formatTimeLimit(limit: EntryTimeLimit | null): string {
  if (limit === null) return ''
  return (
    `. ${timeLimitStatement(limit, formatTimestamp)} The ${timesDisagree(limit) ? 'tokens are' : 'token is'} not in this ` +
    "PDF, and this PDF has not checked the authority's signature. VERIFY.md, in an Evidence " +
    'Package exported from this Case, gives that check.'
  )
}

// Renders the manifest-resolved trusted-time axis as one plain-string row value. `limit` is
// printed only where no token attests the Capture itself.
function formatTrustedTime(resolved: TrustedTimeResult, limit: EntryTimeLimit | null): string {
  const label = trustedTimeLabel(resolved)
  switch (resolved.trustedTime) {
    case 'rfc3161': {
      const who = trustedTimeAttestingParty(resolved)
      const when = resolved.stampedAt
        ? formatTimestamp(resolved.stampedAt)
        : TRUSTED_TIME_UNRECORDED_STAMPED_AT
      return (
        `${label}: the retained token states, as the assertion of ${who}, that this Capture's ` +
        `Content Hash existed no later than ${when}. The token is not in this PDF, and this PDF ` +
        "has not checked the authority's signature."
      )
    }
    case 'pending':
      return `${label}: ${TRUSTED_TIME_PENDING_DETAIL}${formatTimeLimit(limit)}`
    case 'none':
    default:
      return `${label}: ${TRUSTED_TIME_NONE_DETAIL}${formatTimeLimit(limit)}`
  }
}

// Label/value pairs for the cover page, in display order. Values are plain
// strings — the injection script renders them via textContent, so a hostile
// page title can't smuggle markup into the cover.
//
// `trustedTime` is resolved from the case manifest by the caller and passed in.
// The captures.trustedTimeStatus mirror is deliberately NOT read here: it is
// rebuildable convenience state that can disagree with the tokens actually
// retained, and this PDF is designed to leave the machine (#509).
//
// `backgroundPersonaLabel` comes from the signed entry in the same way, and is null when there is
// no Persona to name. The label on the Capture row is not read here either (#543). `timeLimit` comes
// from the chain around that entry, and is null when no token comes before it (#798).
export function buildPdfMetadataRows(
  capture: Capture,
  trustedTime: TrustedTimeResult,
  backgroundPersonaLabel: string | null,
  timeLimit: EntryTimeLimit | null
): [string, string][] {
  const rows: [string, string][] = []
  const add = (label: string, value: string | number | undefined | null): void => {
    if (value === undefined || value === null || value === '') return
    rows.push([label, String(value)])
  }

  add('Title', capture.title)
  add('URL', capture.url)
  add('Captured at', formatTimestamp(capture.timestamp))
  add('Capture ID', capture.id)
  add('Case ID', capture.caseId)
  add('Format', capture.format === 'mhtml' ? 'MHTML archive' : 'HTML page')
  add('Method', capture.method)
  if (backgroundPersonaLabel !== null) {
    add('Persona', `${backgroundPersonaLabel}, persona session used`)
  }
  add('HTTP status', recordedHttpStatus(capture.httpStatus))
  add('Content Hash (SHA-256)', capture.hash)
  add('Size', capture.sizeBytes !== undefined ? formatBytes(capture.sizeBytes) : undefined)
  add('Browser', capture.browserVersion)
  add('User agent', capture.userAgent)
  add(
    'Operator',
    capture.operatorName && capture.operatorId
      ? `${capture.operatorName} (${capture.operatorId})`
      : capture.operatorName || capture.operatorId
  )
  add('Tool version', capture.toolVersion)
  add('Extension version', capture.extensionVersion)
  if (capture.lastVerifiedStatus) {
    // The column is plain text, so a value this build does not know prints as it is.
    const status = INTEGRITY_CHECK_TEXT[capture.lastVerifiedStatus] ?? capture.lastVerifiedStatus
    // "checked at", not "at": the time is the verification run, and a bare "at"
    // reads as a second capture time beside the "Captured at" row.
    add(
      'Integrity check',
      capture.lastVerifiedAt
        ? `${status}; checked at ${formatTimestamp(capture.lastVerifiedAt)}`
        : status
    )
  }
  add('Trusted time', formatTrustedTime(trustedTime, timeLimit))
  add('PDF exported at', formatTimestamp(new Date().toISOString()))
  add('About this PDF', ABOUT_THIS_PDF)
  return rows
}

// Builds the metadata-header injection script. Everything is inline-styled so
// the captured page's own CSS can't restyle the header, and every value lands
// via textContent (never innerHTML). The PDF is a single continuous page
// (FireShot-style), so the header sits at the very top of it rather than on a
// separate cover sheet — no forced page break.
function coverInjectionScript(rows: [string, string][]): string {
  return `(() => {
    const rows = ${JSON.stringify(rows)}
    const doc = document
    const cover = doc.createElement('div')
    cover.id = 'birdbrain-pdf-cover'
    cover.setAttribute('style', [
      'all: initial',
      'display: block',
      'box-sizing: border-box',
      'width: 100%',
      'padding: 24px 24px 28px',
      'font-family: Arial, Helvetica, sans-serif',
      'color: #111',
      'background: #fff',
      'border-bottom: 2px solid #111',
      'margin-bottom: 16px'
    ].join('; '))

    const heading = doc.createElement('div')
    heading.setAttribute('style',
      'all: initial; display: block; font-family: Arial, Helvetica, sans-serif; ' +
      'font-size: 32px; font-weight: bold; color: #111; margin-bottom: 3px')
    heading.textContent = 'Capture report'
    cover.appendChild(heading)

    const rule = doc.createElement('div')
    rule.setAttribute('style',
      'all: initial; display: block; height: 3px; background: #111; margin: 12px 0 20px')
    cover.appendChild(rule)

    for (const [label, value] of rows) {
      const row = doc.createElement('div')
      row.setAttribute('style',
        'all: initial; display: block; margin-bottom: 10px; ' +
        'font-family: Arial, Helvetica, sans-serif')
      const labelEl = doc.createElement('div')
      labelEl.setAttribute('style',
        'all: initial; display: block; font-family: Arial, Helvetica, sans-serif; ' +
        'font-size: 14px; font-weight: bold; color: #666; text-transform: uppercase; ' +
        'letter-spacing: 0.8px')
      labelEl.textContent = label
      const valueEl = doc.createElement('div')
      valueEl.setAttribute('style',
        'all: initial; display: block; font-family: Arial, Helvetica, sans-serif; ' +
        'font-size: 19px; color: #111; overflow-wrap: anywhere; line-height: 1.35')
      valueEl.textContent = value
      row.appendChild(labelEl)
      row.appendChild(valueEl)
      cover.appendChild(row)
    }

    const target = doc.body || doc.documentElement
    target.insertBefore(cover, target.firstChild)
    return true
  })()`
}

const EXPORT_PARTITION = 'pdf-export'

// The file URL of the Capture being rendered, null between jobs. The request
// filter reads it, so no job can load a file another job was given.
let artifactUrl: string | null = null

// The decoded path of a file URL on this machine, or null for any other URL. A
// file URL that names a host (`file://host/share`, or `file:////host/share`) is
// an SMB request on Windows, so it has no local path here. The drive letter is
// upper-cased because Chromium reports it that way however the path wrote it.
function localFilePath(url: string): string | null {
  if (!/^file:\/\/\//i.test(url)) return null
  try {
    const path = decodeURIComponent(new URL(url).pathname)
    if (path.startsWith('//')) return null
    return path.replace(/^\/[a-z]:/, (drive) => drive.toUpperCase())
  } catch {
    return null
  }
}

// Whether the export window may load `url` while it renders `artifact`. It may
// load the stored Capture's own file, and `data:` URLs, whose bytes are part of
// that file. Everything else is refused, whatever its scheme: a remote resource
// was never in the Capture, and neither was another file on this computer that
// a stored page happens to name. An MHTML part is read from the archive without
// a request, so it needs no entry.
export function isExportRequestAllowed(url: string, artifact: string | null): boolean {
  if (/^data:/i.test(url)) return true
  if (artifact === null) return false
  const path = localFilePath(url)
  return path !== null && path === localFilePath(artifact)
}

// Sets up the export session before a window can load anything on it. Safe to
// repeat: each call replaces the handlers the last one installed.
function prepareExportSession(): void {
  const exportSession = session.fromPartition(EXPORT_PARTITION)
  exportSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
  exportSession.webRequest.onBeforeRequest(({ url }, callback) =>
    callback({ cancel: !isExportRequestAllowed(url, artifactUrl) })
  )
  // Renders the stored page as if it sat in a sandboxed frame, for two reasons. A
  // `<meta http-equiv="refresh">` then does nothing, where a refused navigation
  // would replace the page with an empty error document. And the page's own
  // sandboxed frames stay in the page's process: Chromium otherwise gives them
  // another one, which does not receive the window's additionalArguments.
  exportSession.webRequest.onHeadersReceived(({ responseHeaders }, callback) =>
    callback({
      responseHeaders: { ...responseHeaders, 'Content-Security-Policy': ['sandbox'] }
    })
  )
  // A new session downloads its spelling dictionary when this computer has none,
  // and that download does not pass the filter above. No languages, no download.
  exportSession.setSpellCheckerLanguages([])
}

// The export window is created once and REUSED for every PDF job, never
// destroyed between jobs. This is deliberate: destroying a window that hosted
// an MHTML document poisons the next MHTML load in a fresh window (ERR_FAILED,
// sometimes a hard renderer crash — reproduced on Electron 39/Windows), while
// repeated loads in the same window work reliably. The window sits on
// about:blank between jobs, and closes itself when the last real app window
// goes away so it can't hold up window-all-closed quit or confuse macOS
// activate.
let sharedWin: BrowserWindow | null = null
let lifecycleHooked = false
const hookedWindows = new WeakSet<BrowserWindow>()
// PDF jobs share one window, so they must run one at a time.
let jobChain: Promise<unknown> = Promise.resolve()

// When the last real app window closes, the hidden export window must go too —
// otherwise it keeps window-all-closed from ever firing (blocking quit on
// Windows/Linux) and makes macOS activate think a window still exists.
function hookWindowClosed(win: BrowserWindow): void {
  if (win === sharedWin || hookedWindows.has(win)) return
  hookedWindows.add(win)
  win.on('closed', () => {
    // Deferred so getAllWindows() reflects the removal of the closing window.
    setImmediate(() => {
      if (!sharedWin || sharedWin.isDestroyed()) return
      const others = BrowserWindow.getAllWindows().filter((w) => w !== sharedWin)
      if (others.length === 0) {
        const doomed = sharedWin
        sharedWin = null
        doomed.destroy()
      }
    })
  })
}

function getExportWindow(): BrowserWindow {
  if (sharedWin && !sharedWin.isDestroyed()) return sharedWin

  prepareExportSession()
  const win = new BrowserWindow({
    show: false,
    width: RENDER_WIDTH_PX,
    height: RENDER_HEIGHT_PX,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      // In-memory session (no persist: prefix); shared across jobs because the
      // session is fixed at webContents creation and the window is reused.
      partition: EXPORT_PARTITION,
      backgroundThrottling: false,
      // WebRTC and WebTransport reach the network without passing the request
      // filter, and only a script can start them. The viewer runs no scripts in
      // a stored page either. The cover injection goes through CDP, which works
      // with this off.
      javascript: false,
      // `<link rel="dns-prefetch">` sends a DNS query that the filter never sees
      // and a proxy does not stop. This Blink setting turns it off, for the
      // process that renders the stored page and all its frames.
      additionalArguments: ['--blink-settings=dnsPrefetchingEnabled=false']
    }
  })
  const wc = win.webContents
  wc.setWindowOpenHandler(() => ({ action: 'deny' }))
  wc.setAudioMuted(true)
  sharedWin = win

  if (!lifecycleHooked) {
    lifecycleHooked = true
    app.on('browser-window-created', (_event, created) => hookWindowClosed(created))
  }
  for (const existing of BrowserWindow.getAllWindows()) hookWindowClosed(existing)

  return win
}

async function runPdfJob(
  capture: Capture,
  artifactAbsPath: string,
  trustedTime: TrustedTimeResult,
  backgroundPersonaLabel: string | null,
  timeLimit: EntryTimeLimit | null
): Promise<Buffer> {
  const win = getExportWindow()
  const wc: WebContents = win.webContents

  let deadlineTimer: NodeJS.Timeout | undefined
  const deadline = new Promise<never>((_, reject) => {
    deadlineTimer = setTimeout(
      () => reject(new Error(`PDF export timed out after ${RENDER_TIMEOUT_MS}ms`)),
      RENDER_TIMEOUT_MS
    )
  })

  async function render(): Promise<Buffer> {
    artifactUrl = pathToFileURL(artifactAbsPath).toString()
    await wc.loadURL(artifactUrl)

    // Chromium loads MHTML documents with page scripting disabled, which also
    // blocks webContents.executeJavaScript. DevTools-protocol evaluation is
    // exempt (same mechanism the DevTools console uses on saved pages), so the
    // cover is injected via CDP for both formats.
    wc.debugger.attach('1.3')
    const evaluated = (await wc.debugger.sendCommand('Runtime.evaluate', {
      expression: coverInjectionScript(
        buildPdfMetadataRows(capture, trustedTime, backgroundPersonaLabel, timeLimit)
      ),
      returnByValue: true
    })) as { exceptionDetails?: { text?: string; exception?: { description?: string } } }
    if (evaluated.exceptionDetails) {
      const detail =
        evaluated.exceptionDetails.exception?.description ??
        evaluated.exceptionDetails.text ??
        'unknown error'
      throw new Error(`Could not add the details header to the PDF: ${detail}`)
    }

    await sleep(POST_INJECT_SETTLE_MS)

    // FireShot-style output: render with SCREEN styles (not print stylesheets,
    // which many sites use to strip or reflow content) onto one continuous PDF
    // page sized to the full document, so nothing is chopped by Letter-size
    // pagination. The emulated media persists through Chromium's print pipeline
    // (same trick as Puppeteer's emulateMediaType('screen') + pdf()).
    await wc.debugger.sendCommand('Emulation.setEmulatedMedia', { media: 'screen' })

    const metrics = (await wc.debugger.sendCommand('Page.getLayoutMetrics')) as {
      cssContentSize?: { width: number; height: number }
    }
    const contentWidthPx = Math.max(RENDER_WIDTH_PX, Math.ceil(metrics.cssContentSize?.width ?? 0))
    const contentHeightPx = Math.max(1, Math.ceil(metrics.cssContentSize?.height ?? 0))
    // Fit the full content width onto A4-width paper; height follows the same
    // scale (+0.1in slack so sub-pixel rounding can't spill a trailing page).
    const scale = Math.min(
      MAX_PRINT_SCALE,
      Math.max(MIN_PRINT_SCALE, PAGE_WIDTH_INCHES / (contentWidthPx / CSS_PX_PER_INCH))
    )
    const height = Math.min(MAX_PAGE_INCHES, (contentHeightPx / CSS_PX_PER_INCH) * scale + 0.1)

    return wc.printToPDF({
      printBackground: true,
      preferCSSPageSize: false,
      scale,
      pageSize: { width: PAGE_WIDTH_INCHES, height },
      margins: { top: 0, bottom: 0, left: 0, right: 0 }
    })
  }

  const rendering = render()
  try {
    return await Promise.race([rendering, deadline])
  } catch (err) {
    // Swallow the eventual settlement of a timed-out render so it can't become
    // an unhandled rejection; the loadURL below cancels its in-flight work.
    rendering.catch(() => {})
    throw err
  } finally {
    clearTimeout(deadlineTimer)
    artifactUrl = null
    try {
      if (wc.debugger.isAttached()) wc.debugger.detach()
    } catch {
      // webContents already destroyed — its debugger went with it.
    }
    // Park on about:blank between jobs: releases the artifact file handle and
    // drops page content, and cancels a wedged in-flight load after a timeout.
    if (!wc.isDestroyed()) wc.loadURL('about:blank').catch(() => {})
  }
}

// Renders a capture artifact to a PDF buffer with a metadata cover page
// prepended. The artifact loads in a locked-down hidden window with the same
// hostile-page posture as the background renderer: sandboxed, isolated, no
// node, in-memory session, every permission and popup denied. Unlike that
// renderer it reaches no network (ADR-0068): prepareExportSession and the window's
// webPreferences say how each way out is closed.
//
// `trustedTime`, `backgroundPersonaLabel` and `timeLimit` are required rather than defaulted:
// this module renders a Capture and imports nothing from @main/services, so the
// caller owns the manifest reads and the compiler forbids a call site that
// silently skips one.
export function renderCapturePdf(
  capture: Capture,
  artifactAbsPath: string,
  trustedTime: TrustedTimeResult,
  backgroundPersonaLabel: string | null,
  timeLimit: EntryTimeLimit | null
): Promise<Buffer> {
  const run = jobChain
    .catch(() => {})
    .then(() => runPdfJob(capture, artifactAbsPath, trustedTime, backgroundPersonaLabel, timeLimit))
  jobChain = run.catch(() => {})
  return run
}
