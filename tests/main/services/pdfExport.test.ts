import { describe, it, expect, beforeEach, vi } from 'vitest'

// The render path drives a hidden BrowserWindow over the DevTools protocol, so
// Electron is replaced by a fake window whose webContents records the CDP calls.
// That is what lets the injected cover script be inspected without Chromium.
// Built in vi.hoisted because pdfExport imports 'electron' during module init,
// before the test body's own declarations exist.
const electronFake = vi.hoisted(() => {
  const loadURL = vi.fn()
  const sendCommand = vi.fn()
  const printToPDF = vi.fn()
  const detach = vi.fn()
  type RequestHandler = (
    details: { url: string },
    callback: (response: { cancel: boolean }) => void
  ) => void
  type HeadersHandler = (
    details: { responseHeaders: Record<string, string[]> },
    callback: (response: { responseHeaders: Record<string, string[]> }) => void
  ) => void
  const exportSession = {
    setPermissionRequestHandler: vi.fn(),
    setSpellCheckerLanguages: vi.fn(),
    webRequest: {
      onBeforeRequest: vi.fn<(handler: RequestHandler) => void>(),
      onHeadersReceived: vi.fn<(handler: HeadersHandler) => void>()
    }
  }
  const fromPartition = vi.fn<(partition: string) => typeof exportSession>(() => exportSession)
  const windows: FakeBrowserWindow[] = []

  class FakeBrowserWindow {
    static getAllWindows(): FakeBrowserWindow[] {
      return []
    }
    destroyed = false
    constructor(readonly options: { webPreferences: Record<string, unknown> }) {
      windows.push(this)
    }
    webContents = {
      setWindowOpenHandler: vi.fn(),
      setAudioMuted: vi.fn(),
      loadURL,
      debugger: { attach: vi.fn(), isAttached: () => true, detach, sendCommand },
      printToPDF,
      isDestroyed: () => false
    }
    on = vi.fn()
    isDestroyed(): boolean {
      return this.destroyed
    }
    destroy = vi.fn()
  }

  return {
    app: { on: vi.fn() },
    BrowserWindow: FakeBrowserWindow,
    loadURL,
    sendCommand,
    printToPDF,
    detach,
    exportSession,
    fromPartition,
    windows
  }
})

vi.mock('electron', () => ({
  app: electronFake.app,
  BrowserWindow: electronFake.BrowserWindow,
  session: { fromPartition: electronFake.fromPartition }
}))

import {
  buildPdfMetadataRows,
  isExportRequestAllowed,
  renderCapturePdf
} from '@main/services/pdfExport'
import type { Capture, TrustedTime } from '@shared/types'
import type { EntryTimeLimit } from '@shared/verify/entryTimeLimits'
import type { TrustedTimeResult } from '@shared/verify/trustedTime'
import { TRUSTED_TIME_LABELS, TRUSTED_TIME_UNNAMED_TSA } from '@shared/trustedTimeDisclosure'

const CAPTURE: Capture = {
  id: 'cap-1',
  caseId: 'case-1',
  url: 'https://example.com/a',
  title: 'Example',
  hash: 'a'.repeat(64),
  timestamp: '2026-08-17T10:00:00.000Z',
  createdAt: '2026-08-17T10:00:00.000Z',
  format: 'mhtml',
  method: 'extension'
}

function rowValue(rows: [string, string][], label: string): string | undefined {
  return rows.find(([rowLabel]) => rowLabel === label)?.[1]
}

// Renders the cover rows for a capture whose DB mirror holds `mirror` and whose
// manifest resolves to `resolved`, and returns the Trusted time row.
function trustedTimeRow(
  mirror: TrustedTime | undefined,
  resolved: TrustedTimeResult,
  limit: EntryTimeLimit | null = null
): string {
  const rows = buildPdfMetadataRows(
    { ...CAPTURE, trustedTimeStatus: mirror },
    resolved,
    null,
    limit
  )
  const row = rowValue(rows, 'Trusted time')
  expect(row).toBeDefined()
  return row as string
}

describe('buildPdfMetadataRows — trusted time (#509)', () => {
  it('prints the manifest answer, not the captures.trustedTimeStatus mirror', () => {
    // Known answer: the mirror claims an RFC 3161 token the manifest does not
    // have. The manifest is authoritative, so the row must disclose the
    // local-clock floor and the mirror's claim must not survive anywhere in it.
    const row = trustedTimeRow('rfc3161', { trustedTime: 'none' })

    expect(row).toBe('Local clock only: no RFC 3161 token is retained for this capture')
    expect(row).not.toContain('rfc3161')
  })

  it('prints the manifest answer when the mirror understates it', () => {
    // The inverse disagreement: a stale 'none' mirror against a manifest that
    // does hold a token. The mirror must not suppress the disclosure either.
    const row = trustedTimeRow('none', {
      trustedTime: 'rfc3161',
      tsaName: 'tsa.example.net',
      stampedAt: '2026-08-17T10:00:04.000Z'
    })

    expect(row).toContain('RFC 3161 token retained')
    expect(row).toContain('tsa.example.net')
    expect(row).toContain('2026-08-17T10:00:04.000Z')
  })

  it('names the TSA and the asserted time for a stamped capture', () => {
    const row = trustedTimeRow(undefined, {
      trustedTime: 'rfc3161',
      tsaName: 'freetsa.org',
      stampedAt: '2026-08-17T10:00:04.000Z'
    })

    // The asserted time is rendered like every other timestamp on the cover:
    // ISO first, operator-local rendering in parentheses after it.
    expect(row).toContain(
      'RFC 3161 token retained: the retained token states, as the assertion of freetsa.org, ' +
        "that this Capture's Content Hash existed no later than 2026-08-17T10:00:04.000Z ("
    )
    expect(row).toMatch(
      /\)\. The token is not in this PDF, and this PDF has not checked the authority's signature\.$/
    )
  })

  it('says the TSA identity is unrecorded when the token carries none (#519)', () => {
    // Known answer: the row must not name this install's configured authority —
    // the token may be foreign (archive import) or predate a settings change.
    const row = trustedTimeRow(undefined, { trustedTime: 'rfc3161' })

    expect(row).toBe(
      'RFC 3161 token retained: the retained token states, as the assertion of an RFC 3161 ' +
        "authority whose identity is not recorded in the retained token, that this Capture's " +
        'Content Hash existed no later than the time recorded in the retained token. The token ' +
        "is not in this PDF, and this PDF has not checked the authority's signature."
    )
    expect(row).toContain(TRUSTED_TIME_UNNAMED_TSA)
    expect(row).not.toContain('configured')
  })

  it('discloses a pending stamp with its own label, not the none label (#519)', () => {
    const row = trustedTimeRow('rfc3161', { trustedTime: 'pending' })

    expect(row).toBe(
      "Local clock — no RFC 3161 token: the Manifest holds none that attests this Capture's " +
        'Content Hash, and does not record whether one was requested'
    )
    expect(row.startsWith(TRUSTED_TIME_LABELS.none)).toBe(false)
  })

  // Neither the label nor the detail may assert that a token was ever asked for,
  // or that one is on its way. The manifest records tokens, not requests, and
  // since #1169 an installation can decline trusted timestamping outright — in
  // which case no request was made for any capture the package holds, and the
  // old 'token pending' phrasing was simply false for all of them.
  it('does not claim a token was requested or is coming for a capture that carries none (#1169)', () => {
    for (const resolved of [{ trustedTime: 'pending' }, { trustedTime: 'none' }] as const) {
      const row = trustedTimeRow('rfc3161', resolved)
      expect(row).not.toMatch(/was requested but/i)
      expect(row).not.toMatch(/awaiting/i)
      expect(row).not.toMatch(/pending/i)
    }
  })

  it('leads every row with the label report.html uses for the same axis (#519)', () => {
    // The two operator-facing artifacts share one label vocabulary; this pins
    // that the PDF actually renders it rather than a paraphrase.
    const cases: TrustedTimeResult[] = [
      { trustedTime: 'rfc3161', tsaName: 'tsa.example.net', stampedAt: '2026-08-17T10:00:04.000Z' },
      { trustedTime: 'pending' },
      { trustedTime: 'none' }
    ]
    for (const resolved of cases) {
      const row = trustedTimeRow(undefined, resolved)
      expect(row.startsWith(`${TRUSTED_TIME_LABELS[resolved.trustedTime]}: `)).toBe(true)
    }
  })

  it('always emits the row — an unresolvable axis is stated, never omitted', () => {
    // resolveTrustedTime answers 'none' both for a genuinely unstamped capture
    // and for one absent from the manifest entirely. Neither may print nothing:
    // an omitted row reads as "nothing to disclose".
    const rows = buildPdfMetadataRows(
      { ...CAPTURE, trustedTimeStatus: undefined },
      {
        trustedTime: 'none'
      },
      null,
      null
    )

    expect(rows.filter(([label]) => label === 'Trusted time')).toHaveLength(1)
  })
})

describe('buildPdfMetadataRows — the time limit of a Capture with no token (#798)', () => {
  const LIMIT: EntryTimeLimit = {
    stampedAt: '2026-08-17T09:00:04.000Z',
    tsaName: 'freetsa.org',
    stampIndex: 2
  }

  it.each(['pending', 'none'] as const)('follows the %s label and statement', (trustedTime) => {
    const without = trustedTimeRow(undefined, { trustedTime })
    const row = trustedTimeRow(undefined, { trustedTime }, LIMIT)

    expect(row.startsWith(`${without}. `)).toBe(true)
    // The rendering in the operator's own time zone depends on the machine.
    expect(row.slice(without.length).replace(/Z \([^)]*\)/, 'Z (LOCAL)')).toBe(
      ". This Capture's Manifest Entry was signed no earlier than 2026-08-17T09:00:04.000Z " +
        '(LOCAL), the time freetsa.org states in the token of Manifest Entry #2. This dates the ' +
        'entry, not the moment the page loaded. The token is not in this PDF, and this PDF has ' +
        "not checked the authority's signature. VERIFY.md, in an Evidence Package exported from " +
        'this Case, gives that check.'
    )
  })

  // #587
  it('names every token where the services that stamped one entry differ', () => {
    const { stampedAt } = LIMIT
    const later = { stampedAt: '2026-08-17T10:00:04.000Z', tsaName: 'DigiCert', stampIndex: 3 }
    const row = trustedTimeRow(
      undefined,
      { trustedTime: 'none' },
      { ...LIMIT, group: { targetIndex: 1, times: [LIMIT, later] } }
    )

    expect(row).toContain(`freetsa.org states ${stampedAt}`)
    expect(row).toContain(`DigiCert states ${later.stampedAt}`)
    expect(row).not.toContain('signed no earlier than')
    expect(row).toContain('The tokens are not in this PDF')
  })

  it('is not printed for a stamped Capture', () => {
    const stamped: TrustedTimeResult = {
      trustedTime: 'rfc3161',
      tsaName: 'freetsa.org',
      stampedAt: '2026-08-17T10:00:04.000Z'
    }

    expect(trustedTimeRow(undefined, stamped, LIMIT)).toBe(trustedTimeRow(undefined, stamped))
  })
})

describe('buildPdfMetadataRows — integrity check (#1662)', () => {
  const rowsFor = (status: string, lastVerifiedAt?: string): [string, string][] =>
    buildPdfMetadataRows(
      { ...CAPTURE, lastVerifiedStatus: status as Capture['lastVerifiedStatus'], lastVerifiedAt },
      { trustedTime: 'none' },
      null,
      null
    )

  it.each([
    ['verified', 'matches the recorded hash'],
    ['tampered', 'changed since capture'],
    ['missing', 'a stored file was missing or could not be read'],
    ['chain-broken', 'chain check failed'],
    ['legacy', 'legacy record, not re-hashed'],
    [
      'verifier-too-old',
      'no result: the Manifest holds an entry from a newer Birdbrain than the one that checked it'
    ]
  ])('states a stored %s in words, with the time as the time of the check', (status, text) => {
    expect(rowValue(rowsFor(status), 'Integrity check')).toBe(text)

    const rows = rowsFor(status, '2026-08-18T09:00:00.000Z')
    const row = rowValue(rows, 'Integrity check')
    expect(row?.startsWith(`${text}; checked at 2026-08-18T09:00:00.000Z (`)).toBe(true)
    expect(rowValue(rows, 'Verification')).toBeUndefined()
  })

  it('prints a stored value that is not a known status as it is', () => {
    // The column is plain text, and a newer build can store a status this one does not know.
    expect(rowValue(rowsFor('not-a-status'), 'Integrity check')).toBe('not-a-status')
  })

  it('has no row for a Capture that was never checked', () => {
    const rows = buildPdfMetadataRows(CAPTURE, { trustedTime: 'none' }, null, null)
    expect(rowValue(rows, 'Integrity check')).toBeUndefined()
  })
})

describe('buildPdfMetadataRows — what the PDF is', () => {
  it('ends with what the PDF was printed from and what the hash above covers', () => {
    const rows = buildPdfMetadataRows(CAPTURE, { trustedTime: 'none' }, null, null)

    expect(rows.at(-1)).toEqual([
      'About this PDF',
      'Printed from the stored page file when this PDF was exported, in a window 1920 pixels ' +
        'wide, with scripts off and no request to any site, so content that the stored file does ' +
        'not hold is missing. This PDF is not in the Manifest. The Content Hash above was ' +
        "recorded for the stored page file. It is not this PDF's hash."
    ])
    expect(rows.at(-2)?.[0]).toBe('PDF exported at')
  })

  it('names the hash as the Content Hash of the Capture', () => {
    const rows = buildPdfMetadataRows(CAPTURE, { trustedTime: 'none' }, null, null)

    expect(rowValue(rows, 'Content Hash (SHA-256)')).toBe(CAPTURE.hash)
    expect(rowValue(rows, 'SHA-256')).toBeUndefined()
  })
})

describe('buildPdfMetadataRows — extension version (#726)', () => {
  it('prints the release string the capture recorded, unchanged', () => {
    const rows = buildPdfMetadataRows(
      { ...CAPTURE, extensionVersion: '1.0.1-beta.26' },
      { trustedTime: 'none' },
      null,
      null
    )

    expect(rowValue(rows, 'Extension version')).toBe('1.0.1-beta.26')
  })
})

describe('buildPdfMetadataRows — the Persona of a background Capture (#543)', () => {
  // The row holds another label, as Settings -> Database can make it.
  const background: Capture = {
    ...CAPTURE,
    method: 'background',
    personaId: 'p-forged',
    personaLabel: 'Forged Desk',
    operatorName: 'Test Operator'
  }

  it('prints the label it is given after the Method, and the Operator beside it', () => {
    const rows = buildPdfMetadataRows(background, { trustedTime: 'none' }, 'Harbor Desk', null)
    const method = rows.findIndex(([label]) => label === 'Method')

    expect(rows[method]).toEqual(['Method', 'background'])
    expect(rows[method + 1]).toEqual(['Persona', 'Harbor Desk, persona session used'])
    expect(rowValue(rows, 'Operator')).toBe('Test Operator')
    expect(JSON.stringify(rows)).not.toContain('Forged Desk')
  })

  it('prints no Persona row without a label, whatever the Capture row says', () => {
    const rows = buildPdfMetadataRows(background, { trustedTime: 'none' }, null, null)

    expect(rowValue(rows, 'Persona')).toBeUndefined()
    expect(JSON.stringify(rows)).not.toContain('Forged Desk')
  })
})

describe('renderCapturePdf — cover injection (#509)', () => {
  beforeEach(() => {
    electronFake.loadURL.mockResolvedValue(undefined)
    electronFake.printToPDF.mockResolvedValue(Buffer.from('%PDF-1.4'))
    electronFake.sendCommand.mockReset()
    electronFake.sendCommand.mockImplementation((method: string) =>
      method === 'Page.getLayoutMetrics' ? { cssContentSize: { width: 1920, height: 4000 } } : {}
    )
  })

  // Reads the cover script that was actually evaluated in the render window —
  // the last point at which the disclosure can still be wrong.
  function injectedCoverScript(): string {
    const call = electronFake.sendCommand.mock.calls.find(
      ([method]) => method === 'Runtime.evaluate'
    )
    expect(call).toBeDefined()
    return (call![1] as { expression: string }).expression
  }

  it('injects the manifest-resolved axis, so the mirror never reaches the PDF', async () => {
    const pdf = await renderCapturePdf(
      { ...CAPTURE, trustedTimeStatus: 'rfc3161' },
      '/tmp/does-not-need-to-exist.mhtml',
      { trustedTime: 'none' },
      null,
      null
    )

    expect(pdf.toString()).toBe('%PDF-1.4')
    const script = injectedCoverScript()
    expect(script).toContain('Local clock only: no RFC 3161 token is retained for this capture')
    expect(script).not.toContain('rfc3161')
  })

  it('injects the Persona it is given (#543)', async () => {
    await renderCapturePdf(
      { ...CAPTURE, method: 'background' },
      '/tmp/cap.mhtml',
      { trustedTime: 'none' },
      'Harbor Desk',
      null
    )

    expect(injectedCoverScript()).toContain('["Persona","Harbor Desk, persona session used"]')
  })

  it('injects the retained token details when the manifest holds one', async () => {
    await renderCapturePdf(
      { ...CAPTURE, trustedTimeStatus: 'none' },
      '/tmp/cap.mhtml',
      {
        trustedTime: 'rfc3161',
        tsaName: 'tsa.example.net',
        stampedAt: '2026-08-17T10:00:04.000Z'
      },
      null,
      null
    )

    const script = injectedCoverScript()
    expect(script).toContain('RFC 3161 token retained')
    expect(script).toContain('tsa.example.net')
  })

  it('heads the PDF in sentence case, as report.html heads itself', async () => {
    await renderCapturePdf(CAPTURE, '/tmp/cap.mhtml', { trustedTime: 'none' }, null, null)

    const script = injectedCoverScript()
    expect(script).toContain("'Capture report'")
    expect(script).not.toContain('Capture Report')
  })

  it('fails the export with a readable reason when the header cannot be added', async () => {
    electronFake.sendCommand.mockImplementation((method: string) =>
      method === 'Runtime.evaluate' ? { exceptionDetails: { text: 'Uncaught' } } : {}
    )

    await expect(
      renderCapturePdf(CAPTURE, '/tmp/cap.mhtml', { trustedTime: 'none' }, null, null)
    ).rejects.toThrow(/^Could not add the details header to the PDF: Uncaught$/)
  })
})

describe('isExportRequestAllowed (#2340)', () => {
  const ARTIFACT = 'file:///home/op/cases/case-1/cap%20%231.html'

  it('allows the stored file and data: URLs', () => {
    expect(isExportRequestAllowed(ARTIFACT, ARTIFACT)).toBe(true)
    expect(isExportRequestAllowed('data:text/html,%3Cp%3Eframe%3C/p%3E', ARTIFACT)).toBe(true)
    expect(isExportRequestAllowed('DATA:text/html,x', ARTIFACT)).toBe(true)
  })

  it('compares decoded paths, so a different percent-encoding is the same file', () => {
    expect(isExportRequestAllowed('file:///c/%5Ba%5D%7E.html', 'file:///c/[a]~.html')).toBe(true)
  })

  it('reads a Windows drive letter in either case as the same drive', () => {
    const lower = 'file:///c:/Cases/cap.html'
    expect(isExportRequestAllowed('file:///C:/Cases/cap.html', lower)).toBe(true)
    expect(isExportRequestAllowed('file:///D:/Cases/cap.html', lower)).toBe(false)
  })

  it.each([
    'http://example.com/a.png',
    'https://example.com/a.png',
    'ws://example.com/',
    'wss://example.com/',
    'ftp://example.com/a.png',
    'blob:null/0a1b',
    'about:blank',
    'cid:frame-1@mhtml.blink',
    'chrome://version',
    'filesystem:file:///temporary/a.html',
    'javascript:void(0)',
    '',
    'not a url'
  ])('refuses %s', (url) => {
    expect(isExportRequestAllowed(url, ARTIFACT)).toBe(false)
  })

  it.each([
    'file:///home/op/cases/case-1/other.html',
    'file:///home/op/cases/case-1/',
    'file:///home/op/cases/case-1/cap%20%231.html/../other.html',
    'file:///etc/hostname',
    'file:///home/op/%E0%A4%A'
  ])('refuses another local file: %s', (url) => {
    expect(isExportRequestAllowed(url, ARTIFACT)).toBe(false)
  })

  it.each([
    'file://evil.test/share/cap.html',
    'file:////evil.test/share/cap.html',
    'file:///\\evil.test/share/cap.html',
    'file://user:pw@evil.test/share/cap.html',
    'file://localhost/share/cap.html'
  ])('refuses a file URL that names a host, even as the stored file: %s', (url) => {
    expect(isExportRequestAllowed(url, ARTIFACT)).toBe(false)
    expect(isExportRequestAllowed(url, url)).toBe(false)
    expect(isExportRequestAllowed(url, 'file:///share/cap.html')).toBe(false)
  })

  it('refuses every file URL when no Capture is being rendered', () => {
    expect(isExportRequestAllowed(ARTIFACT, null)).toBe(false)
  })
})

describe('renderCapturePdf — network isolation (#2340)', () => {
  const { exportSession, loadURL, windows } = electronFake

  beforeEach(() => {
    // The module keeps its window between jobs. Destroying the last one makes the next job
    // create another, as it would after the app's last window closed.
    for (const win of windows) win.destroyed = true
    vi.clearAllMocks()
    electronFake.sendCommand.mockImplementation((method: string) =>
      method === 'Page.getLayoutMetrics' ? { cssContentSize: { width: 1920, height: 4000 } } : {}
    )
    electronFake.printToPDF.mockResolvedValue(Buffer.from('%PDF-1.4'))
    loadURL.mockResolvedValue(undefined)
  })

  const render = (path: string) =>
    renderCapturePdf(CAPTURE, path, { trustedTime: 'none' }, null, null)

  /** Asks the installed filter about one request, as Chromium would. */
  function isCancelled(url: string): boolean {
    const [handler] = exportSession.webRequest.onBeforeRequest.mock.lastCall!
    let cancel: boolean | undefined
    handler({ url }, (response) => (cancel = response.cancel))
    expect(cancel).toBeDefined()
    return cancel!
  }

  it('installs the filter on the window’s own session before anything loads', async () => {
    const created = windows.length
    await render('/cases/a.html')

    expect(electronFake.fromPartition).toHaveBeenCalledWith('pdf-export')
    expect(windows[created].options.webPreferences.partition).toBe('pdf-export')
    expect(exportSession.webRequest.onBeforeRequest).toHaveBeenCalledTimes(1)
    const [filtered] = exportSession.webRequest.onBeforeRequest.mock.invocationCallOrder
    const [loaded] = loadURL.mock.invocationCallOrder
    expect(filtered).toBeLessThan(loaded)
  })

  it('installs it again for a window created after the first one closed', async () => {
    const created = windows.length
    await render('/cases/a.html')
    await render('/cases/b.html')
    expect(windows).toHaveLength(created + 1)

    windows[created].destroyed = true
    vi.clearAllMocks()
    await render('/cases/c.html')

    expect(windows).toHaveLength(created + 2)
    expect(exportSession.webRequest.onBeforeRequest).toHaveBeenCalledTimes(1)
    const [filtered] = exportSession.webRequest.onBeforeRequest.mock.invocationCallOrder
    expect(filtered).toBeLessThan(loadURL.mock.invocationCallOrder[0])
  })

  it('lets each job load its own file only, and nothing once it has finished', async () => {
    const answers: Record<string, boolean> = {}
    loadURL.mockImplementation(async (url: string) => {
      if (url === 'about:blank') return
      answers[url] = isCancelled(url)
      answers.other = isCancelled('file:///cases/other.html')
      answers.remote = isCancelled('https://example.com/a.png')
    })
    await render('/cases/a.html')
    await render('/cases/b.html')

    expect(Object.entries(answers).map(([url, cancel]) => [url.slice(-6), cancel])).toEqual([
      ['a.html', false],
      ['other', true],
      ['remote', true],
      ['b.html', false]
    ])
    expect(isCancelled('file:///cases/b.html')).toBe(true)
  })

  // Each of these closes a path to the network that the request filter cannot see. What they do
  // in a real window is e2e/pdf-export-network.spec.ts's to show.
  it('turns off scripts, DNS prefetch and the dictionary download, and sandboxes the page', async () => {
    const created = windows.length
    await render('/cases/a.html')

    const { webPreferences } = windows[created].options
    expect(webPreferences.javascript).toBe(false)
    expect(webPreferences.additionalArguments).toEqual([
      '--blink-settings=dnsPrefetchingEnabled=false'
    ])
    expect(exportSession.setSpellCheckerLanguages).toHaveBeenCalledWith([])

    const [handler] = exportSession.webRequest.onHeadersReceived.mock.lastCall!
    const answer = vi.fn()
    handler({ responseHeaders: { 'Content-Type': ['text/html'] } }, answer)
    expect(answer).toHaveBeenCalledWith({
      responseHeaders: { 'Content-Type': ['text/html'], 'Content-Security-Policy': ['sandbox'] }
    })
  })
})
