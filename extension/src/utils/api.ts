// The wire contract lives in the shared source tree, next to the Zod schemas
// that validate the requests these responses answer. Those imports are
// type-only, so no schema is bundled. The extension trusts the server's bodies,
// apart from the VPN warning's two answers below, which decide whether the
// popup sends a Capture.
import { CAPTURE_SERVER_BASE_URL } from '@shared/constants'
import { extensionVersionOf } from '@shared/extensionVersion'
import { protocolDiffers } from '@shared/companionPairing'
import { ProtocolMismatchError, sessionToken } from '@extension/utils/pairing'
import { LAUNCHED_CAPTURE_ROUTE, type LaunchedCaptureResult } from '@shared/launchedCompanion'
import type {
  ActiveSelectorsResult,
  CaptureCardDetails,
  CaptureServerCase,
  CaptureServerCaseRef,
  CaptureServerStatus,
  CaptureServerUnpairedStatus,
  CaptureUploadResult,
  CaptureUploadSource,
  ExtensionNoteCreateResult,
  ExtensionTagApplyResult,
  LaunchedCaptureRequest,
  SelectorCreateResult,
  SelectorMatchInfo,
  UrlLookup,
  UrlLookupResult
} from '@shared/schemas'
import type { VpnWarningAnswer, VpnWarningCheck } from '@shared/ipc'

/** Exported so the options page displays the one address the extension actually talks to. */
export const BASE_URL = CAPTURE_SERVER_BASE_URL

export class ApiError extends Error {
  status: number
  detail: string
  /**
   * The Capture the failed route had already stored, when it reports one.
   *
   * The two attach routes (#392) return it on the 500 whose ingest succeeded
   * and whose Tag or Note creation did not, so a caller can tell that partial
   * outcome from the far more common refusal that acquired nothing. Null on
   * every other failure, and on any body that does not carry the field.
   */
  captureId: string | null
  /**
   * Whether the capture named by `captureId` was ingested by the failed
   * request itself, or already existed in the case. The distinction decides
   * what the operator is told and whether the popup's page-status map may
   * stamp a fresh capture time. Null when the body does not say — a caller
   * must not treat null as fresh.
   */
  captured: boolean | null
  constructor(
    status: number,
    statusText: string,
    detail: string,
    captureId: string | null = null,
    captured: boolean | null = null
  ) {
    super(`Request failed: ${status} ${statusText}`)
    this.status = status
    this.detail = detail
    this.captureId = captureId
    this.captured = captured
  }
}

// Nothing is sent without a token, so a request from an unpaired browser fails here.
function notPairedError(): ApiError {
  return new ApiError(401, 'Unauthorized', 'This browser is not paired with Birdbrain')
}

// Not the 409 the app gives, which on the upload route means a duplicate.
function mismatchError(): ApiError {
  return new ApiError(
    426,
    'Upgrade Required',
    "The Companion's version does not match Birdbrain. " +
      'Reload Birdbrain Capture at chrome://extensions'
  )
}

// The token for a request that has to have one.
async function requiredToken(refused?: string): Promise<string> {
  let token: string | null
  try {
    token = await sessionToken(refused)
  } catch (err) {
    if (err instanceof ProtocolMismatchError) throw mismatchError()
    throw err
  }
  if (!token) throw notPairedError()
  return token
}

async function throwIfNotOk(res: Response): Promise<void> {
  if (res.ok) return
  let detail = res.statusText
  let captureId: string | null = null
  let captured: boolean | null = null
  try {
    const body = (await res.json()) as { error?: string; captureId?: string; captured?: boolean }
    detail = body.error || detail
    captureId = typeof body.captureId === 'string' ? body.captureId : null
    captured = typeof body.captured === 'boolean' ? body.captured : null
  } catch {
    //
  }
  throw new ApiError(res.status, res.statusText, detail, captureId, captured)
}

export type StatusAnswer = CaptureServerStatus | CaptureServerUnpairedStatus

export interface StatusOptions {
  /** Pass false to skip the case list the server would otherwise enumerate. */
  includeCases?: boolean
}

// The status check reports this extension's version, so the app can say when Chrome is running
// another copy than the one it bundles (#631). Outside the extension there is no manifest to read.
function reportedVersion(): string | null {
  return typeof chrome !== 'undefined' && chrome.runtime?.getManifest
    ? extensionVersionOf(chrome.runtime.getManifest())
    : null
}

export async function getStatus(options?: StatusOptions): Promise<StatusAnswer> {
  const params = new URLSearchParams()
  if (options?.includeCases === false) params.set('includeCases', '0')
  const version = reportedVersion()
  if (version) params.set('extensionVersion', version)
  const query = params.toString()
  const path = `/api/status${query ? `?${query}` : ''}`
  // An app that refused this copy's version still says which version it speaks, to no token.
  const token = await sessionToken().catch((err: unknown) => {
    if (err instanceof ProtocolMismatchError) return null
    throw err
  })
  let status = await readStatusAnswer(path, token)
  if (token && !status.paired && !protocolDiffers(status)) {
    // The app has restarted since this session opened, or the pairing was removed there.
    const renewed = await sessionToken(token)
    if (renewed) status = await readStatusAnswer(path, renewed)
  }
  return status
}

async function readStatusAnswer(path: string, token: string | null): Promise<StatusAnswer> {
  const res = await doFetch(path, token)
  await throwIfNotOk(res)
  const status = (await res.json()) as StatusAnswer
  // An app from before pairing does not say, and it holds no pairing with this browser. An answer
  // to a request with no token is from something that has not shown it is the paired app.
  return token && status.paired === true && !protocolDiffers(status)
    ? status
    : { ...status, paired: false }
}

async function doFetch(
  path: string,
  token: string | null,
  options?: RequestInit
): Promise<Response> {
  const headers: Record<string, string> = {
    ...(options?.headers as Record<string, string>)
  }
  if (typeof options?.body === 'string' && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json'
  }
  if (token) headers['X-Birdbrain-Token'] = token
  return fetch(`${BASE_URL}${path}`, { ...options, headers })
}

/** A request with this browser's token, sent once more when the app has restarted since. */
export async function pairedFetch(path: string, options?: RequestInit): Promise<Response> {
  const token = await requiredToken()
  const res = await doFetch(path, token, options)
  return res.status === 401 ? doFetch(path, await requiredToken(token), options) : res
}

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const res = await pairedFetch(path, options)
  await throwIfNotOk(res)
  return res.json() as Promise<T>
}

export async function getCases(): Promise<CaptureServerCase[]> {
  return request('/api/cases')
}

/**
 * Asks the app to make a Case active. `refused` means a launched browser holds the app in the Case
 * the answer names (#2337). An app from before that answer says `ok` then too, so read the Active
 * Case from the status check. Aborting `signal` keeps a request that is still waiting for a token
 * from going out later.
 */
export async function activateCase(
  id: string,
  signal: AbortSignal
): Promise<{ status: 'ok' | 'refused'; case: CaptureServerCaseRef | null }> {
  return request(`/api/cases/${id}/activate`, { method: 'POST', signal })
}

function isVpnWarningCheck(body: unknown, caseId: string): body is VpnWarningCheck {
  if (typeof body !== 'object' || body === null) return false
  const { caseId: checked, warn, canMute, network } = body as Record<string, unknown>
  return (
    checked === caseId &&
    typeof warn === 'boolean' &&
    typeof canMute === 'boolean' &&
    (network === undefined || (typeof network === 'string' && network !== ''))
  )
}

/**
 * Whether the app's VPN warning is due before a Capture from the popup into the case (#2060).
 * A body that is not a check for that case throws, as no answer does.
 */
export async function checkVpnWarning(caseId: string): Promise<VpnWarningCheck> {
  const check = await request<unknown>('/api/vpn-warning/check', {
    method: 'POST',
    body: JSON.stringify({ caseId })
  })
  if (!isVpnWarningCheck(check, caseId)) throw new Error('Unreadable VPN warning check')
  return check
}

/**
 * Records the Operator's choice at that warning, as the app's own warning does. A body without
 * `ok: true` throws, as no answer does.
 */
export async function answerVpnWarning(
  answer: Omit<VpnWarningAnswer, 'occasion'> & { answerId: string }
): Promise<{ ok: true }> {
  const recorded = await request<unknown>('/api/vpn-warning/answer', {
    method: 'POST',
    body: JSON.stringify(answer)
  })
  if ((recorded as { ok?: unknown } | null)?.ok !== true) {
    throw new Error('Unconfirmed VPN warning answer')
  }
  return { ok: true }
}

/** Takes back the answer with that id, whose press sent nothing (#2428). */
export async function withdrawVpnAnswer(answerId: string): Promise<{ ok: true }> {
  const withdrawn = await request<unknown>('/api/vpn-warning/withdraw', {
    method: 'POST',
    body: JSON.stringify({ answerId })
  })
  if ((withdrawn as { ok?: unknown } | null)?.ok !== true) {
    throw new Error('Unconfirmed VPN warning withdrawal')
  }
  return { ok: true }
}

export async function startSession(): Promise<{ status: string; sessionActive: boolean }> {
  return request('/api/session/start', { method: 'POST' })
}

export async function stopSession(): Promise<{ status: string; sessionActive: boolean }> {
  return request('/api/session/stop', { method: 'POST' })
}

// The page's text, sent whenever it was read, empty text included. `textRead` tells the app that
// this extension leaves out text it could not read, which an older one sent as '' (#2164).
function appendPageText(form: FormData, textContent: string | undefined): void {
  if (textContent === undefined) return
  form.append('textContent', textContent)
  form.append('textRead', 'true')
}

export async function sendMhtmlCapture(params: {
  source: CaptureUploadSource
  caseId?: string
  url: string
  title: string
  timestamp: string
  textContent: string | undefined
  mhtml: Blob
  screenshot?: Blob
  browserVersion: string
  userAgent: string
  extensionVersion: string
  httpStatus?: number
  headers?: Record<string, string>
  matchedSelectors?: SelectorMatchInfo[]
}): Promise<CaptureUploadResult> {
  const form = new FormData()
  form.append('source', params.source)
  if (params.caseId) form.append('caseId', params.caseId)
  form.append('url', params.url)
  form.append('title', params.title)
  form.append('timestamp', params.timestamp)
  appendPageText(form, params.textContent)
  form.append('browserVersion', params.browserVersion)
  form.append('userAgent', params.userAgent)
  form.append('extensionVersion', params.extensionVersion)
  if (params.httpStatus !== undefined) form.append('httpStatus', String(params.httpStatus))
  if (params.headers && Object.keys(params.headers).length > 0) {
    form.append('headers', JSON.stringify(params.headers))
  }
  if (params.matchedSelectors) {
    form.append('matchedSelectors', JSON.stringify(params.matchedSelectors))
  }
  if (params.screenshot) {
    form.append('screenshot', params.screenshot, 'screenshot.png')
  }
  form.append('mhtml', params.mhtml, 'capture.mhtml')

  return request<CaptureUploadResult>('/api/captures', {
    method: 'POST',
    body: form
  })
}

/** In a browser the app launched, has the app take the Capture of a tab (#2951). */
export async function captureLaunchedTab(
  params: LaunchedCaptureRequest
): Promise<LaunchedCaptureResult> {
  return request(LAUNCHED_CAPTURE_ROUTE, { method: 'POST', body: JSON.stringify(params) })
}

export async function testCapturePipeline(): Promise<{
  success: boolean
  durationMs: number
  error?: string
}> {
  return request('/api/captures/test', { method: 'POST' })
}

export async function getActiveSelectors(): Promise<ActiveSelectorsResult> {
  return request('/api/selectors/active')
}

export async function createSelector(params: {
  caseId: string
  pattern: string
  label?: string
}): Promise<SelectorCreateResult> {
  return request('/api/selectors', {
    method: 'POST',
    body: JSON.stringify(params)
  })
}

/**
 * Whether the case already holds a Capture of `url` (#392). Carried as a POST
 * on purpose — the server's token guard lets a GET through (R23, #817).
 */
export async function lookupCaptureByUrl(params: UrlLookup): Promise<UrlLookupResult> {
  return request('/api/captures/lookup', {
    method: 'POST',
    body: JSON.stringify(params)
  })
}

/**
 * The optional auto-capture payload of the two attach routes (#392): the same
 * multipart shape POST /api/captures takes, minus `source`, with `mhtml`
 * optional — absent means "attach to an existing Capture only", and the server
 * refuses with 422 rather than acquiring bytes some other way.
 */
export interface AttachCapturePayload {
  title?: string
  timestamp?: string
  textContent?: string
  mhtml?: Blob
  screenshot?: Blob
  browserVersion?: string
  userAgent?: string
  extensionVersion?: string
  httpStatus?: number
  headers?: Record<string, string>
}

function buildAttachForm(caseId: string, url: string, payload: AttachCapturePayload): FormData {
  const form = new FormData()
  form.append('caseId', caseId)
  form.append('url', url)
  if (payload.title) form.append('title', payload.title)
  if (payload.timestamp) form.append('timestamp', payload.timestamp)
  appendPageText(form, payload.textContent)
  if (payload.browserVersion) form.append('browserVersion', payload.browserVersion)
  if (payload.userAgent) form.append('userAgent', payload.userAgent)
  if (payload.extensionVersion) form.append('extensionVersion', payload.extensionVersion)
  if (payload.httpStatus !== undefined) form.append('httpStatus', String(payload.httpStatus))
  if (payload.headers && Object.keys(payload.headers).length > 0) {
    form.append('headers', JSON.stringify(payload.headers))
  }
  if (payload.screenshot) form.append('screenshot', payload.screenshot, 'screenshot.png')
  if (payload.mhtml) form.append('mhtml', payload.mhtml, 'capture.mhtml')
  return form
}

/** Apply a Tag to the Capture of `url`, auto-capturing first when none exists (#392). */
export async function applyTagToUrl(params: {
  caseId: string
  url: string
  tagName: string
  payload: AttachCapturePayload
}): Promise<ExtensionTagApplyResult> {
  const form = buildAttachForm(params.caseId, params.url, params.payload)
  form.append('tagName', params.tagName)
  return request('/api/tags/apply', { method: 'POST', body: form })
}

/** Create a Note on the Capture of `url`, auto-capturing first when none exists (#392). */
export async function createNoteOnUrl(params: {
  caseId: string
  url: string
  noteTitle?: string
  noteText: string
  payload: AttachCapturePayload
}): Promise<ExtensionNoteCreateResult> {
  const form = buildAttachForm(params.caseId, params.url, params.payload)
  if (params.noteTitle) form.append('noteTitle', params.noteTitle)
  form.append('noteText', params.noteText)
  return request('/api/notes', { method: 'POST', body: form })
}

export async function checkConnection(): Promise<boolean> {
  try {
    const status = await getStatus()
    return status.running === true
  } catch {
    return false
  }
}

export function getCaptureCard(caseId: string, captureId: string): Promise<CaptureCardDetails> {
  return request('/api/captures/card', {
    method: 'POST',
    body: JSON.stringify({ caseId, captureId })
  })
}

export function setCaptureCardTag(params: {
  caseId: string
  captureId: string
  tagId: string
  applied: boolean
}): Promise<{ ok: true }> {
  return request('/api/captures/card/tag', { method: 'POST', body: JSON.stringify(params) })
}
