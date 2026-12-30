import { isCaptureUiSuppressed, registerCaptureUiTeardown } from './captureSuppression'
import type { CaptureCardDetails, ScreenshotKind } from '@shared/schemas'

export const TOAST_ID = 'birdbrain-capture-toast'

/**
 * How the toast host is recognised as extension-owned (#981).
 *
 * The id alone is not ownership: a page is free to carry an element with any
 * id, and the toast's teardown and captureHygiene.ts's fallback both run before
 * MHTML and screenshot collection, so matching on the id would delete a
 * page-owned node out of the evidence. The attribute is set only by
 * `getOrCreateHost()` below, the one place a host is created. A page can still
 * forge it, and a forged host is removed with ours: the marker narrows the
 * collision to pages that copy it on purpose and is not proof of ownership,
 * the same residual limit selectionBar.ts states for its marker.
 */
export const TOAST_MARKER = 'data-birdbrain-ui'
export const TOAST_MARKER_VALUE = 'capture-toast'
export const TOAST_SELECTOR = `div[${TOAST_MARKER}="${TOAST_MARKER_VALUE}"]`

/**
 * A full-page or scrolling screenshot that stopped before the end of the page, in CSS pixels: how
 * far down the page it reached, and how tall the page was. It stopped at the bitmap size limit, or
 * where `frameFailed` is set, at a frame that could not be taken (#2896).
 */
export interface ScreenshotCut {
  reachedHeight: number
  pageHeight: number
  frameFailed?: true
}

/** What the card names as stored: 'partial' is a screenshot of either full-page kind with a cut. */
export type StoredScreenshot = ScreenshotKind | 'partial'

interface ToastOptions {
  status: 'capturing' | 'success' | 'degraded' | 'error' | 'skipped'
  message?: string
  card?: CaptureCardDetails
  scrolling?: boolean
  /** What the capture actually stored; absent when no screenshot path ran. */
  storedScreenshot?: StoredScreenshot
}

/** The screenshot a degraded outcome stored, as the card's facts line names it. */
const STORED_SCREENSHOT_LABEL: Record<StoredScreenshot, string> = {
  scrolling: 'Scrolling screenshot',
  'full-page': 'Full page screenshot',
  partial: 'Partial screenshot',
  viewport: 'Visible-area screenshot only',
  none: 'No screenshot stored'
}

let removeTimeout: ReturnType<typeof setTimeout> | null = null
// The fade's host removal (#2263). Held so that updateToast can cancel it:
// updateToast draws into the host the fade still holds, which the fade would
// otherwise remove along with the new result.
let fadeTimeout: ReturnType<typeof setTimeout> | null = null

function cancelPendingRemoval(): void {
  if (removeTimeout) clearTimeout(removeTimeout)
  removeTimeout = null
  if (fadeTimeout) clearTimeout(fadeTimeout)
  fadeTimeout = null
}

function getOrCreateHost(): ShadowRoot {
  let host = document.querySelector<HTMLElement>(TOAST_SELECTOR)
  if (host?.shadowRoot) return host.shadowRoot

  host = document.createElement('div')
  host.id = TOAST_ID
  host.setAttribute(TOAST_MARKER, TOAST_MARKER_VALUE)
  const shadow = host.attachShadow({ mode: 'open' })
  document.body.appendChild(host)
  return shadow
}

const TOAST_STYLES = `
  :host {
    all: initial;
  }
  .toast {
    position: fixed;
    bottom: 24px;
    right: 24px;
    z-index: 2147483647;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 10px 16px;
    border-radius: 8px;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    font-size: 13px;
    line-height: 1;
    color: #fafafa;
    background: #131316;
    border: 1px solid #27272a;
    box-shadow: 0 10px 30px rgba(0,0,0,0.4);
    opacity: 0;
    transform: translateY(8px);
    transition: opacity 0.2s, transform 0.2s;
  }
  .toast.visible {
    opacity: 1;
    transform: translateY(0);
  }
  .toast.success {
    border-color: rgba(34, 197, 94, 0.4);
  }
  .toast.error {
    border-color: rgba(239, 68, 68, 0.4);
  }
  .toast.degraded {
    border-color: rgba(251, 191, 36, 0.4);
  }
  .toast.skipped {
    border-color: rgba(148, 163, 184, 0.4);
  }
  .spinner {
    width: 14px;
    height: 14px;
    border: 2px solid rgba(255,255,255,0.2);
    border-top-color: #6467f2;
    border-radius: 50%;
    animation: spin 0.6s linear infinite;
  }
  @keyframes spin {
    to { transform: rotate(360deg); }
  }
  .icon {
    font-size: 14px;
  }
`

export function showToast(options: ToastOptions): void {
  const shadow = getOrCreateHost()

  const icon =
    options.status === 'capturing'
      ? '<div class="spinner"></div>'
      : options.status === 'success'
        ? '<span class="icon">&#10003;</span>'
        : options.status === 'degraded'
          ? '<span class="icon">&#9888;</span>'
          : options.status === 'skipped'
            ? '<span class="icon">&#8505;</span>'
            : '<span class="icon">&#10007;</span>'

  const message =
    options.message ??
    (options.status === 'capturing'
      ? 'Capturing page...'
      : options.status === 'success'
        ? 'Page captured'
        : options.status === 'degraded'
          ? 'Captured (basic snapshot)'
          : options.status === 'skipped'
            ? 'Already captured'
            : 'Capture failed')

  const statusClass = options.status === 'capturing' ? '' : options.status

  shadow.innerHTML = `
    <style>${TOAST_STYLES}</style>
    <div class="toast ${statusClass}">
      ${icon}
      <span class="message"></span>
    </div>
  `

  // Set message via textContent to prevent DOM XSS
  const messageEl = shadow.querySelector('.message') as HTMLSpanElement | null
  if (messageEl) {
    messageEl.textContent = message
  }

  requestAnimationFrame(() => {
    const toast = shadow.querySelector('.toast') as HTMLElement
    toast?.classList.add('visible')
  })
}

export function updateToast(options: ToastOptions): void {
  cancelPendingRemoval()

  if (options.card) {
    showCaptureCard(options.card, {
      scrolling: options.scrolling ?? false,
      status: options.status,
      warning: options.message,
      storedScreenshot: options.storedScreenshot
    })
    return
  }
  showToast(options)

  const dismissMs =
    options.status === 'success'
      ? 3000
      : options.status === 'degraded'
        ? 5000
        : options.status === 'skipped'
          ? 2000
          : options.status === 'error'
            ? 5000
            : 0

  if (dismissMs > 0) {
    removeTimeout = setTimeout(removeToast, dismissMs)
  }
}

// Capture hygiene (#379): the animated removeToast leaves the host in the DOM
// for its 200ms fade, long enough to be serialised into an MHTML snapshot or
// screenshot taken right after — capture paths need the host gone synchronously.
function removeToastImmediately(): void {
  cancelPendingRemoval()
  // All of them: a forged marker earlier in the document must not shadow ours.
  document.querySelectorAll(TOAST_SELECTOR).forEach((host) => host.remove())
}

// The toast is in-page UI, so it tears itself down on the capture-suppression
// boundary (#386) rather than relying on each capture path to remember it.
registerCaptureUiTeardown(removeToastImmediately)

export function removeToast(): void {
  removeTimeout = null
  const host = document.querySelector<HTMLElement>(TOAST_SELECTOR)
  if (!host?.shadowRoot) return

  const toast = host.shadowRoot.querySelector('.toast') as HTMLElement
  if (toast) {
    toast.classList.remove('visible')
    if (fadeTimeout) clearTimeout(fadeTimeout)
    fadeTimeout = setTimeout(() => {
      fadeTimeout = null
      host.remove()
    }, 200)
  }
}

// The visited page can reach an open shadow tree. Only browser-generated
// input may cross from this page-exposed UI into privileged extension actions.
function onCardClick(element: Element, action: () => void | Promise<void>): void {
  element.addEventListener('click', (event) => {
    if (event.isTrusted) void action()
  })
}

// Text from pages, cases and tags is assigned through textContent, never markup.
function showCaptureCard(
  card: CaptureCardDetails,
  outcome: {
    scrolling: boolean
    status: ToastOptions['status']
    warning?: string
    storedScreenshot?: StoredScreenshot
  }
): void {
  if (isCaptureUiSuppressed()) return
  // A degraded capture is not a clean save: the heading carries the amber
  // warning marker instead of the green check (#1769).
  const marker =
    outcome.status === 'degraded'
      ? '<span class="warn" aria-hidden="true">⚠</span>'
      : '<span class="check" aria-hidden="true">✓</span>'
  const shadow = getOrCreateHost()
  shadow.innerHTML = `
    <style>${TOAST_STYLES}
      .card { display: block; box-sizing: border-box; width: 296px; max-width: calc(100vw - 32px); padding: 0;
        bottom: 16px; right: 16px; border-radius: 6px; overflow: hidden; line-height: 1.5; }
      .heading { display: flex; align-items: center; gap: 8px; padding: 10px 12px 0; font-size: 12px; font-weight: 600; }
      .check { display: inline-flex; align-items: center; justify-content: center; width: 16px;
        height: 16px; flex-shrink: 0; border-radius: 50%; background: #10b98124; color: #34d399; }
      .warn { display: inline-flex; align-items: center; justify-content: center; width: 16px;
        height: 16px; flex-shrink: 0; border-radius: 50%; background: #fbbf2424; color: #fbbf24; }
      .heading-text { min-width: 0; flex: 1; overflow-wrap: anywhere; }
      button { font: inherit; cursor: pointer; color: #a1a1aa; background: transparent;
        border: 1px solid #3f3f46; border-radius: 4px; }
      button:hover { background: #27272a; }
      button:focus-visible { outline: 2px solid #818cf8; outline-offset: 1px; }
      button:disabled { opacity: .5; cursor: wait; }
      .dismiss { width: 20px; height: 20px; border: 0; padding: 0; }
      .title { margin: 6px 12px 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; color: #a1a1aa; }
      .facts, .warning, .error { margin: 3px 12px 0; font-size: 10px; color: #71717a; }
      .warning, .error { color: #fbbf24; }
      .tags { margin: 9px 12px 0; display: flex; flex-wrap: wrap; gap: 5px; }
      .tag { display: inline-flex; align-items: center; gap: 5px; border-radius: 9999px;
        padding: 2px 9px; font-size: 10px; font-weight: 500; }
      .tag[aria-pressed=true] { color: #fafafa; background: #27272a; }
      .dot { width: 5px; height: 5px; border-radius: 50%; }
      .actions { display: flex; gap: 7px; margin-top: 10px; padding: 8px 12px;
        background: #18181b; border-top: 1px solid #27272a; }
      .actions button { height: 28px; font-size: 12px; padding: 0 11px; }
      .actions .view { flex: 1; background: #6467f2; border: 0; color: white; font-weight: 600; }
      @media (prefers-reduced-motion: reduce) { .toast { transition: none; transform: none; } }
    </style>
    <section class="toast card visible" aria-label="Capture saved">
      <div class="heading">${marker}<span class="heading-text"></span><button class="dismiss" aria-label="Dismiss">×</button></div>
      <div class="title"></div><div class="facts"></div><div class="warning"></div>
      <div class="tags"></div><div class="error" role="alert"></div>
      <div class="actions"><button class="view">View in Birdbrain</button><button class="recapture">Capture again</button></div>
    </section>`
  const root = shadow.querySelector<HTMLElement>('.card')!
  shadow.querySelector('.heading-text')!.textContent = `Captured to ${card.caseName}`
  const title = shadow.querySelector<HTMLElement>('.title')!
  title.textContent = card.title
  title.title = card.title
  const facts = shadow.querySelector<HTMLElement>('.facts')!
  // A degraded outcome names the screenshot actually stored: a fallback or a
  // cut at the size limit stored less than was asked for, a drop stored none
  // (#1769). Every other outcome keeps the requested-mode line: a success
  // stored what was asked for, and with screenshots off no stored kind is sent.
  const stored = outcome.status === 'degraded' ? outcome.storedScreenshot : undefined
  const captureLabel = stored
    ? STORED_SCREENSHOT_LABEL[stored]
    : `${outcome.scrolling ? 'Full page (scrolling)' : 'Full page'}`
  facts.textContent = `${captureLabel} · ${card.format.toUpperCase()} · sha256 recorded${card.manifestIndex === null ? '' : ` · #${card.manifestIndex}`}`
  facts.title = `SHA-256: ${card.hash}`
  shadow.querySelector('.warning')!.textContent = outcome.warning ?? ''
  const error = shadow.querySelector('.error')!
  // A reply can take longer than the hold (#2748), so the card stays for a refusal.
  let repliesDue = 0
  const pause = (): void => {
    if (removeTimeout) clearTimeout(removeTimeout)
    removeTimeout = null
  }
  const resume = (): void => {
    pause()
    if (repliesDue === 0) removeTimeout = setTimeout(removeToast, 5000)
  }
  root.addEventListener('mouseenter', pause)
  root.addEventListener('mouseleave', resume)
  root.addEventListener('focusin', pause)
  root.addEventListener('focusout', resume)
  shadow.querySelector('.dismiss')!.addEventListener('click', removeToastImmediately)
  const act = async (action: string, values: Record<string, unknown> = {}): Promise<boolean> => {
    error.textContent = ''
    repliesDue += 1
    pause()
    try {
      const reply = await chrome.runtime.sendMessage({
        type: 'CAPTURE_CARD_ACTION',
        captureId: card.captureId,
        action,
        ...values
      })
      if (!reply?.ok) throw new Error(reply?.error ?? 'The extension did not answer. Try again.')
      return true
    } catch (err) {
      error.textContent = err instanceof Error ? err.message : 'Could not complete this action.'
      return false
    } finally {
      repliesDue -= 1
      resume()
    }
  }
  for (const tag of card.tags) {
    const button = document.createElement('button')
    button.className = 'tag'
    button.setAttribute('aria-pressed', String(tag.applied))
    const dot = document.createElement('span')
    dot.className = 'dot'
    dot.style.backgroundColor = tag.applied ? tag.color : 'transparent'
    button.append(dot, document.createTextNode(tag.name))
    onCardClick(button, async () => {
      button.disabled = true
      const applied = button.getAttribute('aria-pressed') !== 'true'
      if (await act('tag', { tagId: tag.id, applied })) {
        button.setAttribute('aria-pressed', String(applied))
        dot.style.backgroundColor = applied ? tag.color : 'transparent'
      }
      button.disabled = false
    })
    shadow.querySelector('.tags')!.append(button)
  }
  onCardClick(shadow.querySelector('.view')!, async () => {
    if (await act('view')) removeToastImmediately()
  })
  onCardClick(shadow.querySelector('.recapture')!, async () => {
    if (await act('recapture', { scrolling: outcome.scrolling })) removeToastImmediately()
  })
  resume()
}
