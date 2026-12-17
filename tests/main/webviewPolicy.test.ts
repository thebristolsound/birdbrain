/**
 * Known-answer coverage of the <webview> policy (#401).
 *
 * The Wayback compare puts two live guests on screen at once under two
 * partitions with opposite policies, and the discriminator between them is the
 * only thing standing between "the replay pane loads archive.org" and "the MHTML
 * evidence viewer will follow a link out of the artefact it was handed". Each
 * case below is an answer that must not change silently.
 *
 * `decideWebviewRequest` (#886, #810) is the same discriminator applied to every
 * request a guest issues rather than only its navigations, so the same wrong answer
 * has a second, wider way to arrive: an evidence viewer that fetches, or a replay
 * pane that reaches a host the operator never asked it to contact.
 *
 * Every answer that varies by partition is read from `PARTITION_EXPECTATIONS` and
 * asserted for each entry in `WEBVIEW_PARTITIONS` (#949). The cases that used to
 * name a partition literally are the reason a partition could be added with no
 * remote-`file:` case and no host-denial case at all: a loop over the list finds a
 * new partition, and a table it has no row in fails rather than skips it.
 */
import { pathToFileURL } from 'url'
import { describe, it, expect } from 'vitest'
import {
  allowWebviewPermission,
  decideFrameNavigation,
  decideWebviewAttach,
  decideWebviewDownload,
  decideWebviewNavigation,
  decideWebviewRequest,
  LEGACY_HTML_PARTITION,
  MHTML_PARTITION,
  resolveAttachPartition,
  sanitizeWebviewPreferences,
  WAYBACK_PARTITION,
  WAYBACK_REPLAY_PREFIX,
  webviewPolicyFor,
  WEBVIEW_PARTITIONS
} from '@main/webviewPolicy'

const REPLAY_URL = `${WAYBACK_REPLAY_PREFIX}20200114000000/https://example.com/`

/**
 * A `file:` URL is local only when its authority is empty (#904). Each of these
 * satisfied `url.startsWith('file://')` and so was allowed on `mhtml-sandbox`, whose
 * `allowedRequestHosts` is empty precisely so that nothing leaves the machine. On
 * Windows every one of them is a UNC path, which Chromium fetches over SMB and which
 * Windows authenticates to automatically — so the leak is the operator's account name
 * and a crackable NTLMv2 response, not only the fact that they are reading this page.
 *
 * The five entries are three syntaxes for one authority, not three defects: the plain
 * form (in a name, an address and an upper-cased variant), the four-slash one that
 * parses to an empty host with the target left in the path, and the credentialled one
 * that `URL` refuses to parse at all while Chromium's own parser reads a host out of it.
 */
const REMOTE_FILE_URLS: readonly string[] = [
  'file://evil.test/share/beacon.png',
  'file://192.0.2.5/s/x.css',
  'file://EVIL.TEST/share/x.png',
  'file:////evil.test/share/x.png',
  'file://user:pw@evil.test/share/x.png'
]

/**
 * The one `file:` authority `isRemoteFileUrl` does not refuse: `URL` normalises
 * `localhost`, upper-cased or percent-encoded too, away to the empty host, so the string reaches the prefix test still
 * carrying the name while parsing as local. `file://` matches it and `file:///` does
 * not, which makes it the only shape the evidence partitions' third slash decides on
 * its own — and therefore the case that fails if that narrowing is reverted on either
 * partition (#939, #1205). `pathToFileURL` never emits this form, so refusing it costs
 * the app no load.
 */
const LOCALHOST_FILE_URLS: readonly string[] = [
  'file://localhost/tmp/cap.html',
  'file://LOCALHOST/tmp/cap.html',
  'file://%6Cocalhost/tmp/cap.html',
  'file://localhost/C:/case/cap.html'
]

// #906. A pre-v11 `format: 'html'` capture is a bare HTML file that still points
// at the live origins it was taken from, so the subresource kinds below are the
// literal contents of a legacy capture rather than a generic denial list. No
// partition may reach any of them: the two evidence viewers allow no host at all,
// and on the replay pane a request the archive did not rewrite through its own host
// is by definition a live third party.
//
// None of them went out before the legacy partition existed, and the reason is
// worth writing down because it is not the one #906 assumed. The old mount was an
// `<iframe sandbox="" srcDoc>`, and `sandbox=""` governs scripts, forms and popups
// but no fetch at all — so the frame denied nothing. What denied them was
// src/renderer/index.html's CSP, under which a srcdoc document's opaque origin
// matches no source expression; measured 0 in both the dev `http://` and packaged
// `file://` shapes, and 9 for the same document with that CSP removed. That is one
// unreferenced line of HTML, maintained for the app's own assets, with no test and
// no comment recording that an evidence pane depended on it. These cases are the
// dependency replaced by something owned: the answers below are decided in
// webviewPolicy.ts and fail here if it is loosened.
const LIVE_SUBRESOURCES: readonly (readonly [string, string])[] = [
  ['https://cdn.example.test/logo.png', 'an <img> the archived page referenced'],
  ['https://cdn.example.test/site.css', 'a <link rel=stylesheet>'],
  ['https://fonts.example.test/inter.woff2', 'a web font'],
  ['https://ads.example.test/frame.html', 'a nested <iframe>'],
  ['https://media.example.test/clip.mp4', 'a <video> source'],
  ['https://cdn.example.test/app.js', 'a <script> the page would load'],
  ['https://tracker.example.test/p.gif?id=7', 'a tracking pixel, the disclosure itself'],
  ['http://cdn.example.test/logo.png', 'the same image over plaintext http'],
  ['not a url', 'something that does not parse'],
  ['', 'no url at all']
]

interface PartitionExpectation {
  /**
   * The hosts the partition may address. The list is the control (#886, #810): if
   * it is ever widened, it is widened here, in a diff, beside this answer — not
   * arrived at by a filter forgetting to deny.
   */
  allowedRequestHosts: readonly string[]
  /**
   * The loads the partition exists for, admitted on attach, first navigation and
   * request alike. The counterweight to every refusal below: a fix that denies one
   * of these has broken the viewer rather than hardened it.
   */
  ownArtefacts: readonly string[]
}

/**
 * One row per partition the app mounts (#949). `expectationFor` throws for a
 * partition with no row, so every per-partition case below fails — rather than
 * being skipped — the moment `WEBVIEW_PARTITIONS` grows without this table.
 */
const PARTITION_EXPECTATIONS: ReadonlyMap<string, PartitionExpectation> = new Map([
  [
    MHTML_PARTITION,
    {
      allowedRequestHosts: [],
      ownArtefacts: ['file:///c/a.mhtml', 'file:///local/path/artifact.mhtml']
    }
  ],
  [
    LEGACY_HTML_PARTITION,
    {
      allowedRequestHosts: [],
      ownArtefacts: ['file:///c/case/cap.html']
    }
  ],
  [
    WAYBACK_PARTITION,
    {
      allowedRequestHosts: ['web.archive.org'],
      ownArtefacts: [REPLAY_URL]
    }
  ]
])

function expectationFor(partition: string): PartitionExpectation {
  const row = PARTITION_EXPECTATIONS.get(partition)
  if (!row) {
    throw new Error(
      `no expectation row for partition ${partition}: add it to PARTITION_EXPECTATIONS`
    )
  }
  return row
}

describe('webviewPolicyFor', () => {
  it('knows exactly the three partitions the app mounts', () => {
    expect(WEBVIEW_PARTITIONS).toEqual([MHTML_PARTITION, LEGACY_HTML_PARTITION, WAYBACK_PARTITION])
    expect(webviewPolicyFor(MHTML_PARTITION)?.partition).toBe(MHTML_PARTITION)
    expect(webviewPolicyFor(LEGACY_HTML_PARTITION)?.partition).toBe(LEGACY_HTML_PARTITION)
    expect(webviewPolicyFor(WAYBACK_PARTITION)?.partition).toBe(WAYBACK_PARTITION)
  })

  it('has an expectation row for every partition it mounts and for nothing else (#949)', () => {
    expect([...PARTITION_EXPECTATIONS.keys()].sort()).toEqual([...WEBVIEW_PARTITIONS].sort())
  })

  it('refuses any partition it was not given', () => {
    // A persisted lookalike, a case variant, and the three absent forms.
    for (const partition of ['persist:mhtml-sandbox', 'MHTML-SANDBOX', '', null, undefined]) {
      expect(webviewPolicyFor(partition)).toBeNull()
    }
  })

  it('keeps JavaScript off for both evidence viewers and on for the replay pane', () => {
    expect(webviewPolicyFor(MHTML_PARTITION)?.javascript).toBe(false)
    expect(webviewPolicyFor(LEGACY_HTML_PARTITION)?.javascript).toBe(false)
    expect(webviewPolicyFor(WAYBACK_PARTITION)?.javascript).toBe(true)
  })
})

describe('resolveAttachPartition', () => {
  it('prefers the webview attribute, falling back to the resolved preferences', () => {
    expect(resolveAttachPartition({ partition: WAYBACK_PARTITION }, { partition: 'other' })).toBe(
      WAYBACK_PARTITION
    )
    expect(resolveAttachPartition({}, { partition: MHTML_PARTITION })).toBe(MHTML_PARTITION)
    expect(resolveAttachPartition({ partition: '' }, {})).toBeNull()
    expect(resolveAttachPartition(null, null)).toBeNull()
    // A non-string attribute is not a partition, whatever it stringifies to.
    expect(resolveAttachPartition({ partition: 7 }, {})).toBeNull()
  })
})

// The answers that vary by partition, each asserted for every entry in
// WEBVIEW_PARTITIONS against that partition's row (#949).
describe.each(WEBVIEW_PARTITIONS)('per-partition answers on %s', (partition) => {
  it('writes its allowed request hosts down rather than implying them', () => {
    expect(webviewPolicyFor(partition)?.allowedRequestHosts).toEqual(
      expectationFor(partition).allowedRequestHosts
    )
  })

  it('admits its own artefacts on attach, first navigation and request', () => {
    for (const url of expectationFor(partition).ownArtefacts) {
      expect(decideWebviewAttach({ partition, src: url })).toEqual({
        allowed: true,
        policy: webviewPolicyFor(partition)
      })
      expect(decideWebviewNavigation({ partition, url, initialLoadDone: false })).toBe('allow')
      expect(decideWebviewRequest({ partition, url, attachedUrl: url })).toBe('allow')
    }
  })

  it.each(REMOTE_FILE_URLS)('refuses %s on attach, first navigation and request (#904)', (url) => {
    // "Denied on every partition" is the acceptance criterion, so it is asserted on
    // the partition that never listed `file://` as well as on the ones that did.
    // `initialLoadDone: false` is the one navigation an evidence viewer is allowed,
    // so that is the case the one-load rule would otherwise wave through.
    expectationFor(partition)
    expect(decideWebviewAttach({ partition, src: url })).toEqual({
      allowed: false,
      reason: 'src-not-allowed'
    })
    expect(decideWebviewNavigation({ partition, url, initialLoadDone: false })).toBe('block')
    expect(decideWebviewRequest({ partition, url })).toBe('block')
    for (const attachedUrl of expectationFor(partition).ownArtefacts) {
      expect(decideWebviewRequest({ partition, url, attachedUrl })).toBe('block')
    }
  })

  it.each(LOCALHOST_FILE_URLS)('refuses %s on attach, first navigation and request', (url) => {
    expectationFor(partition)
    expect(decideWebviewAttach({ partition, src: url })).toEqual({
      allowed: false,
      reason: 'src-not-allowed'
    })
    expect(decideWebviewNavigation({ partition, url, initialLoadDone: false })).toBe('block')
    expect(decideWebviewRequest({ partition, url })).toBe('block')
    for (const attachedUrl of expectationFor(partition).ownArtefacts) {
      expect(decideWebviewRequest({ partition, url, attachedUrl })).toBe('block')
    }
  })

  it.each(LIVE_SUBRESOURCES)('blocks %s (%s)', (url) => {
    expectationFor(partition)
    expect(decideWebviewRequest({ partition, url })).toBe('block')
  })

  it('reaches the archive host only when its row lists it', () => {
    // The load-bearing case, in request form: the discriminator is the only thing
    // keeping the replay pane's allow-list off the partitions that render evidence.
    const expected = expectationFor(partition).allowedRequestHosts.includes('web.archive.org')
      ? 'allow'
      : 'block'
    expect(decideWebviewRequest({ partition, url: REPLAY_URL })).toBe(expected)
    expect(
      decideWebviewRequest({
        partition,
        url: 'https://web.archive.org/_static/js/bundle-playback.js'
      })
    ).toBe(expected)
  })
})

describe('decideWebviewAttach', () => {
  it.each([
    ['https://web.archive.org/about/', 'archive.org outside the replay path'],
    ['https://webarchive.org.evil.test/web/', 'a host that merely starts the same way'],
    ['http://web.archive.org/web/1/https://example.com/', 'plaintext http'],
    ['file:///etc/passwd', 'a local file on the remote partition'],
    ['', 'no src at all']
  ])('refuses %s on the wayback partition (%s)', (src) => {
    expect(decideWebviewAttach({ partition: WAYBACK_PARTITION, src })).toEqual({
      allowed: false,
      reason: 'src-not-allowed'
    })
  })

  it.each([MHTML_PARTITION, LEGACY_HTML_PARTITION])(
    'refuses a remote src on the %s evidence viewer partition',
    (partition) => {
      // The load-bearing case: a wrong discriminator here would let an evidence
      // viewer load the network.
      expect(decideWebviewAttach({ partition, src: REPLAY_URL })).toEqual({
        allowed: false,
        reason: 'src-not-allowed'
      })
      expect(decideWebviewAttach({ partition, src: 'https://example.com/page.html' })).toEqual({
        allowed: false,
        reason: 'src-not-allowed'
      })
    }
  )

  it('refuses any partition it does not know, whatever the src', () => {
    expect(decideWebviewAttach({ partition: 'guest', src: REPLAY_URL })).toEqual({
      allowed: false,
      reason: 'unknown-partition'
    })
    expect(decideWebviewAttach({ partition: undefined, src: 'file:///a.mhtml' })).toEqual({
      allowed: false,
      reason: 'unknown-partition'
    })
  })

  // A Persona's session carries its cookies, so no guest may ever attach to it (#1499).
  it("refuses a guest on a Persona's partition, and lists no such partition", () => {
    const partition = 'persist:persona-0b0e7a52-3c1d-4f6a-9d2e-5a1c8e7f4b21'
    for (const src of [REPLAY_URL, 'file:///a.mhtml', 'https://example.com/']) {
      expect(decideWebviewAttach({ partition, src })).toEqual({
        allowed: false,
        reason: 'unknown-partition'
      })
    }
    expect(WEBVIEW_PARTITIONS.filter((name) => name.includes('persona'))).toEqual([])
  })
})

describe('sanitizeWebviewPreferences', () => {
  it('strips a preload and forces isolation whatever the renderer asked for', () => {
    const prefs: Record<string, unknown> = {
      preload: '/tmp/evil.js',
      preloadURL: 'file:///tmp/evil.js',
      nodeIntegration: true,
      nodeIntegrationInWorker: true,
      nodeIntegrationInSubFrames: true,
      contextIsolation: false,
      sandbox: false,
      webSecurity: false,
      allowRunningInsecureContent: true,
      experimentalFeatures: true,
      webviewTag: true
    }
    sanitizeWebviewPreferences(prefs, webviewPolicyFor(WAYBACK_PARTITION)!)

    expect('preload' in prefs).toBe(false)
    expect('preloadURL' in prefs).toBe(false)
    expect(prefs).toMatchObject({
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
      webviewTag: false,
      javascript: true
    })
  })

  it('carries the partition’s JavaScript setting rather than a global default', () => {
    const prefs: Record<string, unknown> = { javascript: true }
    sanitizeWebviewPreferences(prefs, webviewPolicyFor(MHTML_PARTITION)!)
    expect(prefs.javascript).toBe(false)
  })
})

describe('decideWebviewNavigation', () => {
  it('allows the evidence viewer exactly one file:// load', () => {
    expect(
      decideWebviewNavigation({
        partition: MHTML_PARTITION,
        url: 'file:///c/a.mhtml',
        initialLoadDone: false
      })
    ).toBe('allow')
    expect(
      decideWebviewNavigation({
        partition: MHTML_PARTITION,
        url: 'file:///c/b.mhtml',
        initialLoadDone: true
      })
    ).toBe('block')
  })

  it('blocks a remote navigation from the evidence viewer at any point', () => {
    expect(
      decideWebviewNavigation({
        partition: MHTML_PARTITION,
        url: 'https://example.com/',
        initialLoadDone: false
      })
    ).toBe('block')
  })

  it('lets the replay pane follow archive.org redirects, but only inside the prefix', () => {
    expect(
      decideWebviewNavigation({
        partition: WAYBACK_PARTITION,
        url: REPLAY_URL,
        initialLoadDone: true
      })
    ).toBe('allow')
    expect(
      decideWebviewNavigation({
        partition: WAYBACK_PARTITION,
        url: 'https://example.com/',
        initialLoadDone: true
      })
    ).toBe('block')
    expect(
      decideWebviewNavigation({
        partition: WAYBACK_PARTITION,
        url: 'https://web.archive.org/account/login',
        initialLoadDone: true
      })
    ).toBe('block')
  })

  it('holds the legacy HTML guest on the one file it was handed', () => {
    expect(
      decideWebviewNavigation({
        partition: LEGACY_HTML_PARTITION,
        url: 'file:///c/case/cap.html',
        initialLoadDone: true
      })
    ).toBe('block')
    expect(
      decideWebviewNavigation({
        partition: LEGACY_HTML_PARTITION,
        url: 'https://example.com/',
        initialLoadDone: false
      })
    ).toBe('block')
  })

  it('blocks everything on an unknown partition or a missing url', () => {
    expect(
      decideWebviewNavigation({ partition: null, url: REPLAY_URL, initialLoadDone: false })
    ).toBe('block')
    expect(
      decideWebviewNavigation({ partition: WAYBACK_PARTITION, url: null, initialLoadDone: false })
    ).toBe('block')
  })
})

// The evidence viewers' per-frame guard (#1708). Removing the injected
// `pointer-events: none` CSS makes every link in the stored page clickable, so this
// decision, not the CSS, is what keeps a frame on the document it opened with.
describe('decideFrameNavigation', () => {
  const ONE_LOAD_PARTITIONS = [MHTML_PARTITION, LEGACY_HTML_PARTITION] as const
  const frame = (
    partition: string | null,
    url: string | null,
    {
      isMainFrame = false,
      mainDocumentCommitted = true,
      frameCommitted = false,
      isSameDocument = false
    }: {
      isMainFrame?: boolean
      mainDocumentCommitted?: boolean
      frameCommitted?: boolean
      isSameDocument?: boolean
    } = {}
  ) =>
    decideFrameNavigation({
      partition,
      url,
      isMainFrame,
      isSameDocument,
      mainDocumentCommitted,
      frameCommitted
    })
  const main = { isMainFrame: true }

  it.each(ONE_LOAD_PARTITIONS)('allows the %s guest its own artefact before it commits', (p) => {
    for (const url of expectationFor(p).ownArtefacts) {
      expect(frame(p, url, { ...main, mainDocumentCommitted: false })).toBe('allow')
    }
  })

  it.each(ONE_LOAD_PARTITIONS)('blocks every main-frame navigation on %s once it commits', (p) => {
    for (const url of [
      'file:///c/a.mhtml',
      'file:///etc/passwd',
      'https://example.com/next',
      'http://127.0.0.1:9/beacon',
      'data:text/html,x',
      'about:blank'
    ]) {
      expect(frame(p, url, main)).toBe('block')
    }
  })

  // A legacy capture's `<iframe src="data:…">` or `srcdoc` sends nothing and reads
  // nothing from the machine, so its first load renders.
  it.each(ONE_LOAD_PARTITIONS)("allows a subframe's first load on %s on a local scheme", (p) => {
    for (const url of ['data:text/html,<p>x</p>', 'about:srcdoc', 'about:blank', 'blob:null/1']) {
      expect(frame(p, url)).toBe('allow')
    }
  })

  // A captured page's relative iframe resolves against the storage directory, so a
  // `file:` subframe would show a local file that was never part of the capture.
  it.each(ONE_LOAD_PARTITIONS)("blocks a subframe's first load on %s off a local scheme", (p) => {
    for (const url of [
      'file:///c/case/sibling.html',
      'file:///etc/passwd',
      'https://example.com/frame',
      'http://127.0.0.1:9/frame',
      'cid:frame-1@mhtml.blink',
      '',
      null
    ]) {
      expect(frame(p, url)).toBe('block')
    }
  })

  it.each(ONE_LOAD_PARTITIONS)('blocks a subframe that already committed, on %s', (p) => {
    for (const url of ['data:text/html,x', 'about:blank', 'https://example.com/', 'file:///x']) {
      expect(frame(p, url, { frameCommitted: true })).toBe('block')
    }
  })

  it.each(ONE_LOAD_PARTITIONS)('blocks a subframe on %s before the main frame commits', (p) => {
    expect(frame(p, 'data:text/html,x', { mainDocumentCommitted: false })).toBe('block')
    expect(frame(p, 'file:///c/a.mhtml', { mainDocumentCommitted: false })).toBe('block')
  })

  it.each(ONE_LOAD_PARTITIONS)('blocks anything off the allow-list on %s at any point', (p) => {
    const first = { ...main, mainDocumentCommitted: false }
    expect(frame(p, 'https://example.com/', first)).toBe('block')
    expect(frame(p, 'file://evil.test/share/x.html', first)).toBe('block')
    expect(frame(p, null, first)).toBe('block')
  })

  // Neither wired event reports one in practice; the answer is pinned so a report
  // that ever arrives is not refused for a load that does not happen.
  it.each(ONE_LOAD_PARTITIONS)('allows a same-document report on %s in any frame', (p) => {
    expect(frame(p, 'file:///c/a.mhtml#section', { ...main, isSameDocument: true })).toBe('allow')
    expect(frame(p, 'cid:frame-1#section', { frameCommitted: true, isSameDocument: true })).toBe(
      'allow'
    )
  })

  it('gives the replay pane the answer decideWebviewNavigation gives it', () => {
    for (const [url, committed] of [
      [REPLAY_URL, true],
      [REPLAY_URL, false],
      ['https://example.com/', true],
      ['https://web.archive.org/account/login', false]
    ] as const) {
      expect(frame(WAYBACK_PARTITION, url, { ...main, mainDocumentCommitted: committed })).toBe(
        decideWebviewNavigation({ partition: WAYBACK_PARTITION, url, initialLoadDone: committed })
      )
    }
    expect(frame(WAYBACK_PARTITION, REPLAY_URL, { frameCommitted: true })).toBe('allow')
  })

  it('blocks everything on a partition it does not know', () => {
    expect(frame('guest', 'file:///c/a.mhtml', { ...main, mainDocumentCommitted: false })).toBe(
      'block'
    )
    expect(frame(null, 'data:text/html,x')).toBe('block')
    expect(frame(null, 'file:///c/a.mhtml#x', { ...main, isSameDocument: true })).toBe('block')
  })
})

describe('decideWebviewRequest', () => {
  it.each([
    [REPLAY_URL, 'the replay document itself'],
    [
      `${WAYBACK_REPLAY_PREFIX}20200114000000im_/https://example.com/logo.png`,
      'an archived subresource, rewritten back through the archive'
    ],
    [
      'https://web.archive.org/_static/js/bundle-playback.js',
      'the replay’s own toolbar asset, on the host but outside the replay prefix'
    ],
    [
      'https://WEB.ARCHIVE.ORG/web/20200114000000/https://example.com/',
      'the host in a case the prefix test alone would miss'
    ]
  ])('allows %s on the replay partition (%s)', (url) => {
    expect(decideWebviewRequest({ partition: WAYBACK_PARTITION, url })).toBe('allow')
  })

  it.each([
    ['https://tracker.example.test/beacon.gif?id=7', 'the phone-home this exists to stop'],
    ['https://fonts.example.test/inter.woff2', 'a font the archived page reached for live'],
    ['https://web.archive.org.evil.test/web/1/x', 'a suffix lookalike, not the host'],
    ['https://evil.test/?to=https://web.archive.org/web/', 'the host name sitting in a query'],
    ['https://web.archive.org@evil.test/beacon.gif', 'the host name sitting in userinfo'],
    ['http://web.archive.org/web/1/https://example.com/', 'plaintext http to the allowed host'],
    ['wss://web.archive.org/socket', 'a WebSocket to the allowed host'],
    ['file:///etc/passwd', 'a local file from the remote partition'],
    ['not a url', 'something that does not parse'],
    ['', 'no url at all']
  ])('blocks %s on the replay partition (%s)', (url) => {
    expect(decideWebviewRequest({ partition: WAYBACK_PARTITION, url })).toBe('block')
  })

  it.each(['data:image/gif;base64,R0lGODlhAQABAAAAACw=', 'blob:null/2b6c-9f0e', 'about:blank'])(
    'allows %s on both partitions, since it never leaves the machine',
    (url) => {
      for (const partition of WEBVIEW_PARTITIONS) {
        expect(decideWebviewRequest({ partition, url })).toBe('allow')
      }
    }
  )

  it('blocks everything on a partition it does not know, including a local scheme', () => {
    for (const url of [REPLAY_URL, 'file:///c/a.mhtml', 'about:blank']) {
      expect(decideWebviewRequest({ partition: 'guest', url })).toBe('block')
      expect(decideWebviewRequest({ partition: null, url })).toBe('block')
    }
  })

  it('blocks an absent url on a partition it does know', () => {
    expect(decideWebviewRequest({ partition: WAYBACK_PARTITION, url: null })).toBe('block')
    expect(decideWebviewRequest({ partition: MHTML_PARTITION, url: undefined })).toBe('block')
  })
})

describe('permissions and downloads', () => {
  it.each([
    'media',
    'geolocation',
    'notifications',
    'midi',
    'midiSysex',
    'pointerLock',
    'fullscreen',
    'openExternal',
    'clipboard-read',
    'clipboard-sanitized-write',
    'display-capture',
    'idle-detection',
    'window-management',
    'unknown-future-permission'
  ])('denies %s on every partition', (permission) => {
    for (const partition of WEBVIEW_PARTITIONS) {
      expect(allowWebviewPermission(partition, permission)).toBe(false)
    }
    expect(allowWebviewPermission(null, permission)).toBe(false)
  })

  it('always blocks a download', () => {
    expect(decideWebviewDownload()).toBe('block')
  })
})

// Both evidence partitions list `file:///`, not `file://`: the legacy one since #939,
// the MHTML one since #1205, which ruled one rule for both viewers over a documented
// divergence. On the legacy partition this is what that third slash buys:
// `file://host/share/x` is a network fetch wearing a local scheme, on the one content
// class an investigated site chooses the bytes of.
//
// The prefix denies the authority form `pathToFileURL` gives an artefact under a
// Windows UNC storage root; attach admits that one through the storage root instead,
// pinned in 'an artefact under a network-share storage root' below (#953).
//
// Every remote-authority string in REMOTE_FILE_URLS is refused by `isRemoteFileUrl`
// before the prefix list is read, so the per-partition cases above stay green with
// `allowedPrefixes: ['file://']`. The falsifier for the narrowing itself is the
// LOCALHOST_FILE_URLS case above, asserted on every partition. #939's round-four pass
// measured Chromium handing that form to the decision points unchanged, unlike
// `file:////…`, which it collapses first.
describe('the evidence partitions’ local-file narrowing', () => {
  it('lists the three-slash prefix, so the localhost case above decides what it says', () => {
    expect(webviewPolicyFor(LEGACY_HTML_PARTITION)?.allowedPrefixes).toEqual(['file:///'])
    expect(webviewPolicyFor(MHTML_PARTITION)?.allowedPrefixes).toEqual(['file:///'])
  })
})

// Ruled on #896 (2026-11-27): a stored page may load only the one file its viewer was
// opened on, on both evidence viewers. Every `file:` case below that is not the
// attached URL was allowed by the `file:///` prefix this module used to consult for
// requests, so each one fails if the narrowing is removed.
const ONE_FILE_PARTITIONS = [MHTML_PARTITION, LEGACY_HTML_PARTITION] as const

describe.each(ONE_FILE_PARTITIONS)('the %s guest reads only the file it was attached with', (p) => {
  const attachedUrl = 'file:///home/op/birdbrain/case-1/cap-1.html'

  it('allows the attached URL itself', () => {
    expect(decideWebviewRequest({ partition: p, url: attachedUrl, attachedUrl })).toBe('allow')
  })

  it.each([
    ['file:///etc/hosts', 'a file elsewhere on the machine'],
    ['file:///home/op/birdbrain/case-1/sibling.png', 'a file beside it in the case folder'],
    ['file:///home/op/birdbrain/case-2/cap-2.html', "another case's artefact"],
    ['file:///home/op/birdbrain/case-1/cap-1.png', "the same capture's screenshot"],
    ['file:///home/op/birdbrain/case-1/../case-2/cap-2.html', 'a `..` segment out of the case'],
    ['file:///home/op/birdbrain/case-1/%2e%2e/case-2/cap-2.html', 'an encoded `..` segment'],
    ['file:///home/op/birdbrain/case-1/%2E%2E%2Fcase-2%2Fcap-2.html', 'encoded separators'],
    ['file:///home/op/birdbrain/case-1/./cap-1.html', 'its own path spelled another way'],
    ['file:///home/op/birdbrain/case-1/cap-1.html?x=1', 'its own path with a query'],
    ['file:///home/op/birdbrain/case-1/CAP-1.html', 'its own name in upper case'],
    ['file://localhost/home/op/birdbrain/case-1/cap-1.html', 'its own path under localhost']
  ])('blocks %s (%s)', (url) => {
    expect(decideWebviewRequest({ partition: p, url, attachedUrl })).toBe('block')
  })

  // A guest the registry did not bind has no attached URL, and reads no file at all.
  it.each([null, undefined, ''])('blocks every file when the attached URL is %j', (missing) => {
    for (const url of [attachedUrl, 'file:///etc/hosts']) {
      expect(decideWebviewRequest({ partition: p, url, attachedUrl: missing })).toBe('block')
    }
  })

  it('still allows the schemes that never leave the machine, and no network host', () => {
    expect(
      decideWebviewRequest({ partition: p, url: 'data:image/png;base64,AA', attachedUrl })
    ).toBe('allow')
    expect(
      decideWebviewRequest({ partition: p, url: 'https://example.com/x.png', attachedUrl })
    ).toBe('block')
  })
})

describe('the replay pane with an attached URL', () => {
  it('reads no file whatever it was attached with', () => {
    for (const url of ['file:///etc/hosts', 'file:///c/case/cap.html']) {
      expect(
        decideWebviewRequest({ partition: WAYBACK_PARTITION, url, attachedUrl: REPLAY_URL })
      ).toBe('block')
    }
    expect(
      decideWebviewRequest({
        partition: WAYBACK_PARTITION,
        url: REPLAY_URL,
        attachedUrl: REPLAY_URL
      })
    ).toBe('allow')
  })
})

// #953 and the #896 ruling: an artefact under a Windows UNC storage root carries the
// share's host in its URL, and that one file still opens. Every other `file:` URL with a
// host stays refused, the same share's other files included.
describe('an artefact under a network-share storage root', () => {
  const storageRootUrl = pathToFileURL('\\\\nas\\share\\birdbrain', { windows: true }).href
  const artefact = pathToFileURL('\\\\nas\\share\\birdbrain\\case-1\\cap-1.html', {
    windows: true
  }).href

  it('is the authority form pathToFileURL emits for a UNC path', () => {
    expect(storageRootUrl).toBe('file://nas/share/birdbrain')
    expect(artefact).toBe('file://nas/share/birdbrain/case-1/cap-1.html')
  })

  it.each(ONE_FILE_PARTITIONS)('attaches and loads on %s', (partition) => {
    expect(decideWebviewAttach({ partition, src: artefact, storageRootUrl })).toEqual({
      allowed: true,
      policy: webviewPolicyFor(partition)
    })
    expect(decideWebviewRequest({ partition, url: artefact, attachedUrl: artefact })).toBe('allow')
  })

  it.each(ONE_FILE_PARTITIONS)(
    'is admitted under a root given with a trailing slash on %s',
    (p) => {
      const root = pathToFileURL('\\\\nas\\share\\birdbrain\\', { windows: true }).href
      expect(root).toBe('file://nas/share/birdbrain/')
      expect(
        decideWebviewAttach({ partition: p, src: artefact, storageRootUrl: root }).allowed
      ).toBe(true)
    }
  )

  it.each(ONE_FILE_PARTITIONS)('is refused on %s with no storage root to place it in', (p) => {
    for (const root of [null, undefined, '', 'file:', 'not a url', 'https://nas/share/birdbrain']) {
      expect(decideWebviewAttach({ partition: p, src: artefact, storageRootUrl: root })).toEqual({
        allowed: false,
        reason: 'src-not-allowed'
      })
    }
  })

  it('is refused on the replay partition, which loads no file', () => {
    expect(
      decideWebviewAttach({ partition: WAYBACK_PARTITION, src: artefact, storageRootUrl })
    ).toEqual({ allowed: false, reason: 'src-not-allowed' })
  })

  it.each([
    ['file://nas/share/other/x.html', 'another folder on the same share'],
    ['file://nas/share/birdbrain-old/case-1/cap-1.html', 'a folder whose name extends the root'],
    ['file://nas/share/birdbrain', 'the root itself'],
    ['file://nas/share/birdbrain/../other/x.html', 'a `..` segment out of the root'],
    ['file://nas/share/birdbrain/%2e%2e/other/x.html', 'an encoded `..` segment'],
    ['file://NAS/share/birdbrain/case-1/cap-1.html', 'the host in a case the parser rewrites'],
    ['file://evil.test/share/birdbrain/case-1/cap-1.html', 'the same path on another host'],
    ['file:////nas/share/birdbrain/case-1/cap-1.html', 'the four-slash form'],
    ['file://user@nas/share/birdbrain/case-1/cap-1.html', 'a credential in the authority']
  ])('refuses to attach %s (%s)', (src) => {
    for (const partition of ONE_FILE_PARTITIONS) {
      expect(decideWebviewAttach({ partition, src, storageRootUrl })).toEqual({
        allowed: false,
        reason: 'src-not-allowed'
      })
    }
  })

  it.each([
    'file://nas/share/birdbrain/case-1/sibling.png',
    'file://nas/share/birdbrain/case-2/cap-2.html',
    'file://nas/share/other/x.png',
    'file:////nas/share/birdbrain/case-1/cap-1.html',
    ...REMOTE_FILE_URLS
  ])('blocks the request %s from a guest attached on the share', (url) => {
    for (const partition of ONE_FILE_PARTITIONS) {
      expect(decideWebviewRequest({ partition, url, attachedUrl: artefact })).toBe('block')
    }
  })

  it('leaves a local src to the three-slash prefix, inside the root or not', () => {
    const localRoot = 'file:///home/op/birdbrain'
    for (const partition of ONE_FILE_PARTITIONS) {
      for (const src of ['file:///home/op/birdbrain/case-1/cap-1.html', 'file:///tmp/cap.html']) {
        expect(decideWebviewAttach({ partition, src, storageRootUrl: localRoot }).allowed).toBe(
          true
        )
      }
      expect(
        decideWebviewAttach({ partition, src: artefact, storageRootUrl: localRoot }).allowed
      ).toBe(false)
    }
  })

  it('lists the storage-root admission on the evidence partitions only', () => {
    expect(webviewPolicyFor(MHTML_PARTITION)?.admitsStorageRootSrc).toBe(true)
    expect(webviewPolicyFor(LEGACY_HTML_PARTITION)?.admitsStorageRootSrc).toBe(true)
    expect(webviewPolicyFor(WAYBACK_PARTITION)?.admitsStorageRootSrc).toBe(false)
  })
})
