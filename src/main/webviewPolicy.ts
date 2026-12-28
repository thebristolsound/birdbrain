// The whole decision surface for <webview> guests, extracted from index.ts so it is
// unit-testable without an Electron window — the same reason resolveWindowSize and
// revealWhenReady were extracted.
//
// Three guests can be live at once on the Captures screen (#401, #906): the MHTML
// evidence viewer, the pre-v11 HTML evidence viewer, and the Wayback replay pane in
// the side-by-side compare. They need opposite policies — two load a local file with
// JavaScript off, the third loads remote archive.org content with JavaScript on — so
// every decision below is taken *per partition*. The partition is the discriminator,
// and a wrong one would silently loosen an evidence viewer, which is why this module
// refuses anything it does not recognise rather than falling through to a default.
// The request decision also takes one per-guest input, the URL the guest was attached
// with, because that one file is all an evidence viewer may read (#896).
// ADR-0068 is the rule both evidence viewers' policies apply.

// The partition names and the replay prefix live in @shared/constants so the
// renderer's <webview> attributes and this policy read the same strings. Replay
// pages redirect to the nearest snapshot and their own toolbar navigates, so
// subsequent navigation is permitted for Wayback — but only inside that prefix.
import {
  LEGACY_HTML_PARTITION,
  MHTML_PARTITION,
  WAYBACK_PARTITION,
  WAYBACK_REPLAY_PREFIX
} from '@shared/constants'

export { LEGACY_HTML_PARTITION, MHTML_PARTITION, WAYBACK_PARTITION, WAYBACK_REPLAY_PREFIX }

export interface WebviewPartitionPolicy {
  partition: string
  /**
   * URL prefixes a guest on this partition may attach on or navigate to. A `file:///`
   * entry names the *local* file scheme only: the remote-authority form is refused
   * by `matchesPrefix` before the list is consulted (#904). Requests do not read it:
   * `decideWebviewRequest` admits the guest's own attached URL instead (#896).
   */
  allowedPrefixes: readonly string[]
  /**
   * Whether attach also admits a `src` inside the app's storage root whose `file:` URL
   * carries a host. That is the form every artefact takes when the storage root is a
   * Windows network share (#953). True for the two evidence viewers, whose artefacts
   * live there.
   */
  admitsStorageRootSrc: boolean
  /**
   * Whether the guest may navigate after its first load. False keeps the evidence
   * viewer on exactly the file it was handed.
   */
  allowSubsequentNavigation: boolean
  /** Whether Chromium runs scripts in the guest. */
  javascript: boolean
  /**
   * Permissions this partition may be granted. Empty for both guests, and the
   * list exists so a future grant has to be written down here rather than
   * arrived at by a handler forgetting to deny.
   */
  allowedPermissions: readonly string[]
  /**
   * Hosts a guest on this partition may address, subresources included — an
   * `<img>`, a stylesheet, a font, a beacon, a `fetch` from script. Matched as an
   * exact hostname on an `https` URL: never a suffix, so `web.archive.org.evil.test`
   * is a different host, and never a licence for the scheme, so plaintext `http`
   * and WebSocket requests are outside it whatever the name.
   *
   * Empty means that no request of the guest leaves the machine. It does not cover a hint,
   * which is not a request (#935). `<link rel="dns-prefetch">` is controlled by the Blink
   * switch that `disableDnsPrefetch` (egress.ts) sets for the whole app. For
   * `<link rel="preconnect">` Electron emits a `preconnect` event on the guest's session and
   * opens no connection by itself, measured on Electron 45.8.2 on Linux by
   * e2e/app-background-network.spec.ts. A listener that calls `session.preconnect()` would
   * open that gap, and an Electron upgrade must measure it again.
   */
  allowedRequestHosts: readonly string[]
}

const MHTML_POLICY: WebviewPartitionPolicy = {
  partition: MHTML_PARTITION,
  // Three slashes, as on LEGACY_HTML_POLICY (#1205): one rule for both evidence
  // viewers. `file://localhost/`, which `isRemoteFileUrl` reads as local, fails this
  // prefix; `pathToFileURL` never emits it, so no artefact load is lost.
  allowedPrefixes: ['file:///'],
  admitsStorageRootSrc: true,
  allowSubsequentNavigation: false,
  javascript: false,
  allowedPermissions: [],
  // Empty, and that is the whole point (#810, ADR-0068). An MHTML carries its
  // subresources inline, so a request that leaves the machine is a resource the
  // archive did not contain — and fetching it would both show the reader something
  // that is not in the artefact and tell its origin that the operator is looking at
  // this page, now.
  allowedRequestHosts: []
}

const LEGACY_HTML_POLICY: WebviewPartitionPolicy = {
  partition: LEGACY_HTML_PARTITION,
  // Three slashes, not two, and the third one is the control. Exactly one load on
  // this partition needs the `file:` scheme at all: the guest's own top-level
  // document, whose `src` is what `captures:getHtmlUrl` returned for the stored
  // `page.html`. `file://` would additionally admit `file://evil.test/share/x.png`,
  // an authority this policy has no reason to reach and which is a network request
  // wearing a local scheme; on the one content class that is attacker-chosen (a page
  // captured from the web, its references never rewritten) that is not a theoretical
  // shape — #941 observed the fetch on Windows.
  //
  // `captures:getHtmlUrl` builds the src with `pathToFileURL`, and that emits the
  // empty-authority form for a local storage root but an *authority* form for a
  // Windows UNC one: `pathToFileURL('\\\\nas\\share\\cap.html', { windows: true })` is
  // `file://nas/share/cap.html`, which this prefix denies. `admitsStorageRootSrc`
  // admits that src on attach when it lies inside the storage root, and the request
  // filter admits it as the guest's own attached URL (#896, #953). Every other `file:`
  // URL with a host is refused.
  allowedPrefixes: ['file:///'],
  admitsStorageRootSrc: true,
  allowSubsequentNavigation: false,
  javascript: false,
  allowedPermissions: [],
  // Empty for the same reason as MHTML, and for one more (#906). A pre-v11
  // `format: 'html'` capture is a bare HTML file: unlike an MHTML it does *not*
  // carry its subresources, so every `<img>`, stylesheet, font and nested frame in
  // it still points at the live origin it came from. Rendering it with any network
  // reach at all would fetch today's bytes and present them inside the pane that
  // says "your capture" — the stored record and live content, undistinguished. That
  // is why this is denial rather than an allow-list with one entry in it.
  allowedRequestHosts: []
}

const WAYBACK_POLICY: WebviewPartitionPolicy = {
  partition: WAYBACK_PARTITION,
  // JavaScript is on (maintainer ruling R3 on #401): archive.org replays render
  // through their own scripts, and a JS-off pane would misrepresent the archived
  // page rather than reproduce it. Every other item on the hardening list is
  // mandatory precisely because this one is relaxed.
  allowedPrefixes: [WAYBACK_REPLAY_PREFIX],
  admitsStorageRootSrc: false,
  allowSubsequentNavigation: true,
  javascript: true,
  allowedPermissions: [],
  // One host, because one host is all this repository names: WAYBACK_REPLAY_PREFIX
  // and the CDX endpoint (waybackMachine.ts) both point at web.archive.org and
  // nothing in src/ addresses another. A replay rewrites the archived page's own
  // subresource URLs back through this host, so the archived content renders from
  // it; anything the page reaches for at runtime that was NOT rewritten is by
  // definition a live third party, which is exactly the request #886 exists to
  // stop. Bare archive.org and analytics.archive.org are deliberately absent: they
  // carry the replay's donation banner and its analytics beacon, neither of which
  // is the archived page, and both of which are a request the operator did not ask
  // to make. Widening this is a one-line edit with a known-answer test beside it,
  // not something to reach for the moment a replay looks less polished.
  allowedRequestHosts: ['web.archive.org']
}

// Schemes that resolve without leaving the machine, so they disclose nothing on
// any partition: `data:` and `blob:` are the guest's own bytes, `about:` is
// Chromium's own blank document. Blocking them would break a guest without
// closing anything.
const NON_NETWORK_SCHEMES: readonly string[] = ['data:', 'blob:', 'about:']

const POLICIES: Record<string, WebviewPartitionPolicy> = {
  [MHTML_PARTITION]: MHTML_POLICY,
  [LEGACY_HTML_PARTITION]: LEGACY_HTML_POLICY,
  [WAYBACK_PARTITION]: WAYBACK_POLICY
}

/** Every partition a webview is allowed to run on, for session-level hardening. */
export const WEBVIEW_PARTITIONS: readonly string[] = [
  MHTML_PARTITION,
  LEGACY_HTML_PARTITION,
  WAYBACK_PARTITION
]

/** The policy for a partition, or null when the partition is not one of ours. */
export function webviewPolicyFor(
  partition: string | null | undefined
): WebviewPartitionPolicy | null {
  if (typeof partition !== 'string' || partition.length === 0) return null
  return POLICIES[partition] ?? null
}

/**
 * The partition a webview is attaching on. Electron sets it on both the attach
 * params and the webPreferences; the attribute is read first because that is what
 * the renderer actually asked for.
 */
export function resolveAttachPartition(
  params: Record<string, unknown> | null | undefined,
  webPreferences: Record<string, unknown> | null | undefined
): string | null {
  const fromParams = params?.partition
  if (typeof fromParams === 'string' && fromParams.length > 0) return fromParams
  const fromPrefs = webPreferences?.partition
  if (typeof fromPrefs === 'string' && fromPrefs.length > 0) return fromPrefs
  return null
}

export type WebviewAttachDecision =
  | { allowed: false; reason: 'unknown-partition' | 'src-not-allowed' }
  | { allowed: true; policy: WebviewPartitionPolicy }

/**
 * Whether a webview may attach at all, and under which policy. A guest whose
 * partition is unknown, or whose `src` is outside that partition's allow-list, is
 * refused before it exists. `storageRootUrl` is the app's storage root as a file URL
 * (`pathToFileURL(root).href`); on a partition with `admitsStorageRootSrc` a `src`
 * inside it is admitted even when it carries a host.
 */
export function decideWebviewAttach(input: {
  partition: string | null | undefined
  src: string | null | undefined
  storageRootUrl?: string | null
}): WebviewAttachDecision {
  const { partition, src, storageRootUrl } = input
  const policy = webviewPolicyFor(partition)
  if (!policy) return { allowed: false, reason: 'unknown-partition' }
  const admitted =
    matchesPrefix(policy, src) ||
    (policy.admitsStorageRootSrc && isInsideStorageRoot(src, storageRootUrl))
  if (!admitted) return { allowed: false, reason: 'src-not-allowed' }
  return { allowed: true, policy }
}

/**
 * Whether `src` is a `file:` URL under the storage root's own URL. Only a src already in
 * canonical form qualifies: `URL` resolves `..` and its encoded forms, and lower-cases
 * a host, so a src that parsing would rewrite could name a file outside the root while
 * its text starts with the root's. `pathToFileURL` emits canonical form, so an artefact
 * src is unaffected. The root is held to the same rule, and is matched up to a path
 * separator, so a sibling folder whose name extends the root's (`root-other/`) is
 * outside it.
 */
function isInsideStorageRoot(
  src: string | null | undefined,
  storageRootUrl: string | null | undefined
): boolean {
  if (!isCanonicalFileUrl(src) || !isCanonicalFileUrl(storageRootUrl)) return false
  const root = storageRootUrl.endsWith('/') ? storageRootUrl : `${storageRootUrl}/`
  return src.startsWith(root)
}

function isCanonicalFileUrl(url: string | null | undefined): url is string {
  if (typeof url !== 'string') return false
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'file:' && parsed.href === url
  } catch {
    return false
  }
}

/**
 * Preferences forced onto every guest, whatever the renderer asked for. `preload` is
 * deleted rather than blanked: an empty string is still a preload entry, and the
 * point is that no main-process code runs in a guest at all.
 *
 * Mutates in place because that is the only form Electron reads — the object handed
 * to `will-attach-webview` is the one used, and replacing the reference is ignored.
 */
export function sanitizeWebviewPreferences(
  webPreferences: Record<string, unknown>,
  policy: WebviewPartitionPolicy
): void {
  delete webPreferences.preload
  delete webPreferences.preloadURL
  webPreferences.nodeIntegration = false
  webPreferences.nodeIntegrationInWorker = false
  webPreferences.nodeIntegrationInSubFrames = false
  webPreferences.contextIsolation = true
  webPreferences.sandbox = true
  webPreferences.webSecurity = true
  webPreferences.allowRunningInsecureContent = false
  webPreferences.experimentalFeatures = false
  webPreferences.enableBlinkFeatures = ''
  // No nested guests: a webview inside a webview would attach with its own
  // params and is not a shape any policy here describes.
  webPreferences.webviewTag = false
  webPreferences.javascript = policy.javascript
}

export type WebviewNavigationDecision = 'allow' | 'block'

/**
 * Whether a guest navigation proceeds. `initialLoadDone` is the host's own record of
 * whether this guest has navigated before, so a partition that allows exactly one
 * load can be enforced without asking Chromium what it is showing.
 */
export function decideWebviewNavigation(input: {
  partition: string | null | undefined
  url: string | null | undefined
  initialLoadDone: boolean
}): WebviewNavigationDecision {
  const policy = webviewPolicyFor(input.partition)
  if (!policy) return 'block'
  if (!matchesPrefix(policy, input.url)) return 'block'
  if (input.initialLoadDone && !policy.allowSubsequentNavigation) return 'block'
  return 'allow'
}

/**
 * Whether a frame in a guest may start a navigation, for the partitions that allow
 * exactly one load. Asked on `will-frame-navigate`, which covers every frame where
 * `will-navigate` covers only the main one, and on `will-redirect`.
 *
 * `mainDocumentCommitted` is the host's record that the guest's main frame has
 * committed its first document, taken from the commit event rather than from this
 * guard's own allow: a `<webview>`'s `src` load is browser-initiated and raises no
 * `will-navigate`, so a flag set on allow stayed false, and the guest's first in-page
 * navigation was judged as the one load meant for its own artefact.
 *
 * After that commit the main frame loads nothing new, and neither does a subframe
 * that has already committed a document (`frameCommitted`). A subframe's first load
 * goes ahead only on a scheme that leaves the machine with nothing and reads nothing
 * from it: `data:`, `about:` (which covers `srcdoc`) and `blob:`. A `file:` subframe
 * stays refused, because a stored page's relative iframe resolves against the
 * storage directory and would show a local file that was never part of the capture.
 *
 * `will-frame-navigate` is not raised for a same-document navigation, and a redirect
 * never is one, so `isSameDocument` is not expected to be true here; if either event
 * ever reports one, it loads nothing and is allowed. The Wayback partition, which
 * allows subsequent navigation, gets the answer `decideWebviewNavigation` gives it.
 */
export function decideFrameNavigation(input: {
  partition: string | null | undefined
  url: string | null | undefined
  isMainFrame: boolean
  isSameDocument: boolean
  mainDocumentCommitted: boolean
  frameCommitted: boolean
}): WebviewNavigationDecision {
  const { partition, url, isMainFrame, isSameDocument, mainDocumentCommitted, frameCommitted } =
    input
  const policy = webviewPolicyFor(partition)
  if (!policy) return 'block'
  if (policy.allowSubsequentNavigation) {
    return decideWebviewNavigation({ partition, url, initialLoadDone: mainDocumentCommitted })
  }
  if (isSameDocument) return 'allow'
  if (isMainFrame) {
    return !mainDocumentCommitted && matchesPrefix(policy, url) ? 'allow' : 'block'
  }
  if (!mainDocumentCommitted || frameCommitted) return 'block'
  const isLocalScheme =
    typeof url === 'string' && NON_NETWORK_SCHEMES.some((scheme) => url.startsWith(scheme))
  return isLocalScheme ? 'allow' : 'block'
}

export type WebviewRequestDecision = 'allow' | 'block'

/**
 * Whether a request a guest issues is allowed to leave. This is the control the
 * navigation guard cannot be (#886, #810): a subresource — an `<img>`, a
 * stylesheet, a font, a beacon, a `fetch` or `XHR` from script — raises no
 * `will-navigate`, is not a permission request, and so went out unfiltered.
 *
 * Denies by default. A request passes only when it addresses a host the partition
 * allows, or is exactly `attachedUrl`, the `src` this guest was admitted on at attach.
 * That one URL is all an evidence viewer reads from disk (#896): a stored page's
 * `<img src="file:///etc/hosts">`, a stylesheet beside the artefact in the storage
 * folder, and a `file://host/` share are each a different URL and are refused. The
 * comparison is on the exact string. On Electron 45 under Linux the guest's load
 * reached the filter as the string `pathToFileURL` built, a path with spaces,
 * non-ASCII and reserved characters included; a form Chromium rewrote would be
 * refused, which blanks the pane rather than widening it. `allowedPrefixes` is not
 * consulted, because it admits every local file; on the Wayback side the host match
 * already covers the replay prefix, which sits on the allowed host, and the replay's
 * own toolbar, which loads from paths outside it.
 */
export function decideWebviewRequest(input: {
  partition: string | null | undefined
  url: string | null | undefined
  attachedUrl?: string | null
}): WebviewRequestDecision {
  const { partition, url, attachedUrl } = input
  const policy = webviewPolicyFor(partition)
  if (!policy) return 'block'
  if (typeof url !== 'string' || url.length === 0) return 'block'
  if (NON_NETWORK_SCHEMES.some((scheme) => url.startsWith(scheme))) return 'allow'
  if (typeof attachedUrl === 'string' && url === attachedUrl) return 'allow'
  const host = requestHost(url)
  if (host === null) return 'block'
  return policy.allowedRequestHosts.includes(host) ? 'allow' : 'block'
}

/**
 * Permission decision for a guest session. Denies everything, because neither
 * partition grants anything: nothing rendered in a webview — an evidence
 * artefact or a third party's archive — has any business reaching a camera, a
 * clipboard, a notification or a location. An unknown partition is denied twice
 * over, having no policy at all.
 */
export function allowWebviewPermission(
  partition: string | null | undefined,
  permission: string
): boolean {
  const policy = webviewPolicyFor(partition)
  return policy ? policy.allowedPermissions.includes(permission) : false
}

export type WebviewDownloadDecision = 'block'

/**
 * Downloads from a guest session. Always blocked: a file written by remote content
 * into the operator's machine is neither evidence nor corroboration, and it would
 * arrive with no manifest entry behind it.
 */
export function decideWebviewDownload(): WebviewDownloadDecision {
  return 'block'
}

/**
 * Whether a URL sits inside the partition's declared surface — the gate attach and
 * both navigation guards pass a URL through.
 *
 * The remote-`file:` refusal lives here rather than at the call sites (#904), so attach
 * and both navigation guards inherit it, as does a decision function added later that
 * consults the allow-list. It is not a policy smuggled into a match, either: the
 * `file:///` entry on each evidence viewer's list means the local file scheme, and
 * `startsWith` cannot say so, because `file:///` is a prefix of the four-slash remote
 * form `file:////host/` too.
 *
 * Two other gates in this module can admit a `file:` URL, and neither reads the list:
 * `isInsideStorageRoot` on attach, for a src inside the storage root (#953), and the
 * exact match against the guest's attached URL in `decideWebviewRequest` (#896).
 */
function matchesPrefix(policy: WebviewPartitionPolicy, url: string | null | undefined): boolean {
  if (typeof url !== 'string' || url.length === 0) return false
  if (isRemoteFileUrl(url)) return false
  return policy.allowedPrefixes.some((prefix) => url.startsWith(prefix))
}

/**
 * Whether a `file:` URL would fetch from somewhere other than this machine. Only the
 * empty-authority form `file:///path` is local; `file://host/share/x` is a remote
 * fetch wearing a local scheme. On Windows that is a UNC path, so Chromium opens an
 * SMB connection and the OS authenticates to it unasked, handing the operator's
 * account name and an offline-crackable NTLMv2 response to whoever chose the URL —
 * a credential disclosure rather than only a phone-home, and `package:win` ships.
 *
 * Three shapes carry the same authority and all three are refused:
 * - `file://evil.test/share/x.png` — the authority in its plain form.
 * - `file:////evil.test/share/x.png` — `URL` reads the host as empty and leaves
 *   `//evil.test/…` in the path, which Windows resolves as that same UNC target.
 * - `file://user:pw@evil.test/x` — `URL` refuses to parse a `file:` URL carrying
 *   credentials, and Chromium's parser is not `URL`. A `file:` string this module
 *   cannot resolve is one it cannot vouch for, so it is denied rather than waved
 *   through on a `startsWith` that does not care whether it parsed.
 *
 * `file://localhost/tmp/x` passes this test, because `URL` normalises that authority
 * away to the empty one. The `file:///` prefix both evidence partitions list refuses
 * it in `matchesPrefix` instead (#1205).
 */
function isRemoteFileUrl(url: string): boolean {
  if (!/^file:/i.test(url)) return false
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return true
  }
  return parsed.hostname.length > 0 || parsed.pathname.startsWith('//')
}

/**
 * The hostname an `https` request addresses, or null for anything else. Parsing
 * rather than string-matching is the point: `URL` settles where the authority ends,
 * so a name embedded in a path, a userinfo segment or a query cannot pass itself off
 * as the host. Any other scheme yields null and is denied: a `file:` request other than
 * the guest's own attached URL is refused here (#896), and `http`/`ws`/`wss` to an
 * allowed name is still a request no partition here needs.
 */
function requestHost(url: string): string | null {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  // `URL` lower-cases an ASCII hostname and resolves its punycode, so the exact
  // comparison at the call site is doing so against a normalised name.
  return parsed.protocol === 'https:' ? parsed.hostname : null
}
