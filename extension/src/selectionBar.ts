// The in-page selection bar (#393): selecting text raises Selector / Tag /
// Quote, styled after the standalone mock's extension bar (template
// 12306-12321). By default a small icon comes first and a click on it opens
// the bar; the options page can skip the icon or turn both off (#2954).
// Selector first opens a confirm step that shows what will be stored (#824).
// Nothing shows unless the app is connected with an active Case, or for text
// in an editor; Tag and Quote ride the auto-capture-then-attach endpoints
// (#392) via the background relay — the content script never fetches.
//
// The bar is injected in-page UI raised by a page gesture, so it participates
// in the capture suppression protocol on both sides (#386): it registers a
// teardown so every strip removes it, and it consults the page-side latch
// before every injection so a mouseup that fires mid-capture cannot put it
// back between the strip and the frames. The host marker attribute is
// mirrored by hand in captureHygiene.ts's removeInjectedBirdbrainUi.

import {
  isCaptureUiSuppressed,
  onCaptureUiSuppressionReleased,
  registerCaptureUiTeardown
} from './captureSuppression'
import { RETRO_MAX_CAPTURES } from '@shared/constants'
import {
  classifySelection,
  isActionableSelection,
  normalizeSelection,
  selectionQuoteText,
  type SelectionKind
} from '@shared/selectionKind'
import { DEFAULT_SELECTION_BAR_MODE, onSelectionBarModeChanged } from './utils/selectionBarMode'
import type {
  SelectionActionKind,
  SelectionActionRequest,
  SelectionActionResponse,
  SelectionBarState
} from './messages'

export const SELECTION_BAR_ID = 'birdbrain-selection-bar'

/**
 * How the bar host is recognised as extension-owned.
 *
 * The id alone is not ownership: a page is free to carry an element with any
 * id, and every lookup here also feeds a removal that runs before MHTML and
 * screenshot collection — so matching on the id would delete a page-owned
 * node out of the evidence. The attribute is set only by `render()` below,
 * which is the one place a host is created. A page can still forge it; that
 * is the same residual limit `captureHygiene.ts` documents for the highlight
 * style nodes, and there is no in-page proof of ownership better than this.
 * So the bar this script raised is held in `bar`, not looked up by the attribute.
 */
export const SELECTION_BAR_MARKER = 'data-birdbrain-ui'
export const SELECTION_BAR_MARKER_VALUE = 'selection-bar'
export const SELECTION_BAR_SELECTOR = `div[${SELECTION_BAR_MARKER}="${SELECTION_BAR_MARKER_VALUE}"]`

const SUCCESS_HIDE_MS = 2500
const ERROR_HIDE_MS = 6000
const BAR_HEIGHT = 28
const BAR_BORDER = 1
const BAR_GAP = 8
const CONFIRM_WIDTH = 296
// Systems allow 500 ms between the presses of a double-click by default; the rest is for the
// second release.
const DOUBLE_CLICK_MS = 600

// The logo's bird in one color, traced from resources/icon_nobg.png.
const BIRD_PATH =
  'M838 212 L930 252 L834 304 C824 340 818 352 822 385 C832 450 830 520 812 570 C780 660 700 725 575 765 L648 862 L700 862 Q720 864 720 879 Q720 895 700 895 L458 895 Q438 895 438 879 Q438 864 458 862 L508 862 L443 773 C405 770 370 764 342 754 L205 880 C180 905 135 900 108 875 C85 852 88 828 108 808 L216 704 L130 703 Q122 700 130 690 L440 345 C470 310 480 285 492 245 C515 160 580 103 680 103 C765 103 822 150 838 212 Z M543 767 L608 862 L545 862 L480 774 Z'

type BarState =
  | { phase: 'hidden' }
  | {
      /** `icon` is the closed form of `ready`: a click on it opens the three buttons. */
      phase: 'icon' | 'ready'
      text: string
      rawText: string
      x: number
      y: number
      belowY: number
    }
  | {
      phase: 'confirm'
      text: string
      rawText: string
      x: number
      y: number
      belowY: number
      kind: SelectionKind
      /** What Create sends and the Case stores, so it is shown whole and unchanged. */
      value: string
    }
  | {
      phase: 'busy'
      text: string
      rawText: string
      x: number
      y: number
      belowY: number
      action: SelectionActionKind
    }
  | { phase: 'done'; x: number; y: number; belowY: number; ok: boolean; message: string }

/** The phases that offer an action on the selection, and are dropped once it has gone. */
type Offer = Exclude<BarState, { phase: 'hidden' | 'busy' | 'done' }>

function isOffer(current: BarState): current is Offer {
  return current.phase === 'icon' || current.phase === 'ready' || current.phase === 'confirm'
}

/** What a button does: its `data-action`. */
type BarButton = SelectionActionKind | 'open' | 'create' | 'cancel'

let state: BarState = { phase: 'hidden' }
let hideTimeout: ReturnType<typeof setTimeout> | null = null
/** Where the box was in the window when a button that opens another was pressed: see holdPressedBox. */
let pressedBox: DOMRect | null = null
let pressedTimeout: ReturnType<typeof setTimeout> | undefined
// The bar this script raised, held because a lookup by the marker finds a page's forged host when
// that comes first. The root is closed, so page script reading host.shadowRoot gets null, and so
// would render().
let bar: { host: HTMLElement; root: ShadowRoot } | null = null

// Colors match toast.ts's palette rather than the mock's CSS variables: the
// app's theme tokens do not exist on arbitrary pages.
const BAR_STYLES = `
  :host {
    all: initial;
  }
  .bar {
    display: flex;
    height: ${BAR_HEIGHT}px;
    align-items: center;
    overflow: hidden;
    white-space: nowrap;
    border-radius: 6px;
    border: ${BAR_BORDER}px solid #3f3f46;
    background: #131316;
    box-shadow: 0 10px 30px rgba(0,0,0,0.4);
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    animation: rise 0.12s ease-out;
  }
  @keyframes rise {
    from { opacity: 0; transform: translateY(4px); }
    to { opacity: 1; transform: translateY(0); }
  }
  button {
    display: flex;
    height: 100%;
    align-items: center;
    gap: 6px;
    border: none;
    background: transparent;
    padding: 0 11px;
    font-family: inherit;
    font-size: 12px;
    font-weight: 500;
    color: #a1a1aa;
    cursor: pointer;
  }
  button + button {
    border-left: 1px solid #27272a;
  }
  button:hover {
    background: rgba(255,255,255,0.06);
  }
  button:focus-visible {
    outline: 2px solid #818cf8;
    outline-offset: -2px;
  }
  button.primary {
    font-weight: 600;
    color: #818cf8;
  }
  /* The lighter edge keeps the black box visible on a dark page. */
  .bar.closed {
    width: ${BAR_HEIGHT}px;
    border-color: #71717a;
    background: #000;
    box-shadow: 0 3px 10px rgba(0,0,0,0.35);
  }
  .closed button {
    width: 100%;
    justify-content: center;
    padding: 0;
  }
  .status {
    display: flex;
    height: 100%;
    align-items: center;
    gap: 8px;
    padding: 0 12px;
    font-size: 12px;
    color: #fafafa;
  }
  .status.error {
    color: #f87171;
  }
  .bar.result {
    height: auto;
    min-height: ${BAR_HEIGHT}px;
    white-space: normal;
  }
  .result .status {
    padding: 6px 12px;
    line-height: 16px;
  }
  .result .message {
    overflow-wrap: anywhere;
  }
  .bar.confirm {
    display: block;
    height: auto;
    white-space: normal;
    font-size: 12px;
    line-height: 16px;
    color: #a1a1aa;
  }
  .confirm .what {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    padding: 10px 12px 6px;
  }
  .confirm .kind {
    flex: none;
    padding: 0 6px;
    border: 1px solid rgba(129,140,248,0.3);
    border-radius: 8px;
    background: rgba(129,140,248,0.12);
    font-size: 10px;
    font-weight: 600;
    line-height: 14px;
    text-transform: uppercase;
    color: #818cf8;
  }
  .confirm .value {
    min-width: 0;
    overflow-wrap: anywhere;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    color: #fafafa;
  }
  .confirm .note {
    padding: 0 12px 10px;
  }
  .confirm .buttons {
    display: flex;
    height: ${BAR_HEIGHT}px;
    justify-content: flex-end;
    border-top: 1px solid #27272a;
  }
  .cover {
    position: absolute;
    z-index: -1;
  }
  .spinner {
    width: 12px;
    height: 12px;
    border: 2px solid rgba(255,255,255,0.2);
    border-top-color: #6467f2;
    border-radius: 50%;
    animation: spin 0.6s linear infinite;
  }
  @keyframes spin {
    to { transform: rotate(360deg); }
  }
  .icon {
    font-size: 12px;
  }
  .icon.ok {
    color: #34d399;
  }
`

function clearHideTimeout(): void {
  if (hideTimeout) {
    clearTimeout(hideTimeout)
    hideTimeout = null
  }
}

function hide(): void {
  clearHideTimeout()
  state = { phase: 'hidden' }
  render()
}

function scheduleHide(ms: number): void {
  clearHideTimeout()
  hideTimeout = setTimeout(hide, ms)
}

function removeHost(): void {
  bar?.host.remove()
  bar = null
  // One that an earlier copy of this script left in the page is known only by the marker.
  document.querySelectorAll(SELECTION_BAR_SELECTOR).forEach((node) => node.remove())
}

function barMarkup(current: BarState): string {
  if (current.phase === 'icon') {
    return `
      <div class="bar closed">
        <button data-action="open" aria-label="Birdbrain: actions for the selected text" aria-expanded="false"><svg width="19" height="19" viewBox="84 72 850 850" fill="#fff" aria-hidden="true"><path fill-rule="evenodd" d="${BIRD_PATH}"/></svg></button>
      </div>
    `
  }
  if (current.phase === 'ready') {
    return `
      <div class="bar">
        <button class="primary" data-action="selector"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 2v4m0 12v4M2 12h4m12 0h4"/></svg><span>Selector</span></button>
        <button data-action="tag"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><path d="M7 7h.01"/></svg><span>Tag</span></button>
        <button data-action="quote"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V8Z"/><path d="M15 3v4a2 2 0 0 0 2 2h4"/></svg><span>Quote</span></button>
      </div>
    `
  }
  if (current.phase === 'confirm') {
    return `
      <div class="bar confirm" role="dialog" aria-label="Create selector">
        <div class="what"><span class="kind"></span><span class="value" dir="auto"></span></div>
        <div class="note">Checks the ${RETRO_MAX_CAPTURES} most recent Captures</div>
        <div class="buttons"><button data-action="cancel">Cancel</button><button class="primary" data-action="create">Create</button></div>
      </div>
    `
  }
  if (current.phase === 'busy') {
    return `
      <div class="bar">
        <div class="status"><div class="spinner"></div><span class="message"></span></div>
      </div>
    `
  }
  if (current.phase === 'done') {
    const statusClass = current.ok ? '' : 'error'
    const icon = current.ok
      ? '<span class="icon ok">&#10003;</span>'
      : '<span class="icon">&#10007;</span>'
    return `
      <div class="bar result">
        <div class="status ${statusClass}">${icon}<span class="message"></span></div>
      </div>
    `
  }
  return ''
}

function statusMessage(current: BarState): string {
  if (current.phase === 'busy') {
    return current.action === 'selector'
      ? 'Creating selector...'
      : current.action === 'tag'
        ? 'Tagging page...'
        : 'Saving quote...'
  }
  return current.phase === 'done' ? current.message : ''
}

/**
 * Keeps a result or the confirm step inside the window. barPosition leaves room for the buttons,
 * and either can be far wider (#2508), so it is moved left, and made narrower only where the window
 * is. One taller than the buttons grows away from the selection, and goes below it where there is
 * no room above. Measured in the window rather than computed from x and y, because a positioned
 * body offsets the host.
 */
function placeBox(host: HTMLElement, width: string, x: number, y: number, belowY: number): void {
  // innerWidth alone counts the scrollbar, which would hide the end of the text.
  const windowWidth = Math.min(window.innerWidth, document.documentElement.clientWidth)
  host.style.width = width
  host.style.maxWidth = `${windowWidth - 2 * BAR_GAP}px`
  const box = host.getBoundingClientRect()
  const left = Math.max(0, Math.min(box.left, windowWidth - BAR_GAP - box.width))
  host.style.left = `${x + left - box.left}px`

  const grown = box.height - BAR_HEIGHT - 2 * BAR_BORDER
  if (grown <= 0) return
  let top = box.top - grown
  if (y === belowY || top < 0) {
    // With no room on either side, a box that can be read wins over a clear selection.
    const lowest = window.innerHeight - BAR_GAP - box.height
    top = Math.max(0, Math.min(box.top + belowY - y, lowest))
  }
  host.style.top = `${y + top - box.top}px`
}

/**
 * The icon, Selector and Create put another box in place of the one pressed, and it can leave the
 * pointer over the page. The second click of a double-click would then follow a link there, or
 * bring the three buttons back. So the bar keeps the old place, unseen and under the new box, until
 * a double-click is over.
 */
function holdPressedBox(): void {
  clearTimeout(pressedTimeout)
  pressedBox = bar?.host.getBoundingClientRect() ?? null
  pressedTimeout = setTimeout(() => {
    pressedBox = null
    bar?.root.querySelector('.cover')?.remove()
  }, DOUBLE_CLICK_MS)
}

function coverPressedBox(host: HTMLElement, shadow: ShadowRoot, pressed: DOMRect): void {
  const box = host.getBoundingClientRect()
  const cover = document.createElement('div')
  cover.className = 'cover'
  cover.style.left = `${pressed.left - box.left}px`
  cover.style.top = `${pressed.top - box.top}px`
  cover.style.width = `${pressed.width}px`
  cover.style.height = `${pressed.height}px`
  // As on the bar: a press must not take the page's selection.
  cover.addEventListener('mousedown', (e) => e.preventDefault())
  shadow.append(cover)
}

/**
 * The single injection choke point: every state change routes through here,
 * and it re-checks the suppression latch so no path can put the bar on a page
 * that is inside a capture bracket.
 */
function render(): void {
  if (state.phase === 'hidden' || isCaptureUiSuppressed()) {
    removeHost()
    return
  }

  if (!bar?.host.isConnected) {
    const created = document.createElement('div')
    created.id = SELECTION_BAR_ID
    created.setAttribute(SELECTION_BAR_MARKER, SELECTION_BAR_MARKER_VALUE)
    bar = { host: created, root: created.attachShadow({ mode: 'closed' }) }
    document.body.appendChild(created)
  }
  const { host, root: shadow } = bar
  // Overflow, because a page rule for every div would clip the cover, which lies outside the host.
  host.style.cssText = `position:absolute;left:${state.x}px;top:${state.y}px;z-index:2147483647;overflow:visible;`

  shadow.innerHTML = `<style>${BAR_STYLES}</style>${barMarkup(state)}`

  // Operator-facing strings go in via textContent: `message` comes back from
  // the background verbatim and may quote server or page-derived text.
  const messageEl = shadow.querySelector('.message')
  if (messageEl) messageEl.textContent = statusMessage(state)
  if (state.phase === 'done') placeBox(host, 'max-content', state.x, state.y, state.belowY)

  if (state.phase === 'confirm') {
    // The value is page text, so it goes in the same way, before the box is measured.
    shadow.querySelector('.kind')!.textContent = state.kind
    shadow.querySelector('.value')!.textContent = state.value
    placeBox(host, `${CONFIRM_WIDTH}px`, state.x, state.y, state.belowY)
  }
  if (pressedBox) coverPressedBox(host, shadow, pressedBox)

  if (isOffer(state)) {
    // Keep the page's selection and focus: a mousedown on the bar must take neither.
    shadow.querySelector('.bar')!.addEventListener('mousedown', (e) => e.preventDefault())
    shadow.querySelectorAll('button').forEach((button) => {
      // Only browser-generated clicks may run an action; a page script's click() arrives untrusted.
      button.addEventListener('click', (event) => {
        if (!event.isTrusted) return
        // The second click of a double-click on the icon, which Selector has taken the place of.
        if (state.phase === 'ready' && pressedBox && event.detail > 1) return
        // Only the keyboard gives a button the focus, and the press replaces the button.
        const hadFocus = shadow.activeElement === button
        press(button.dataset.action as BarButton)
        if (hadFocus) shadow.querySelector('button')?.focus({ preventScroll: true })
      })
      // A held Enter would go on to press each button that takes the focus after this one.
      button.addEventListener('keydown', (event) => {
        if (event.repeat) event.preventDefault()
      })
    })
  }
}

async function queryBarState(): Promise<SelectionBarState | null> {
  try {
    const response = (await chrome.runtime.sendMessage({ type: 'GET_STATE' })) as
      Partial<SelectionBarState> | undefined
    if (!response || typeof response !== 'object') return null
    return {
      connected: response.connected === true,
      activeCaseId: response.activeCaseId ?? null,
      selectionBar: response.selectionBar ?? DEFAULT_SELECTION_BAR_MODE
    }
  } catch {
    // No receiving end: this content script is orphaned (extension reloaded)
    // and can never be told a capture bracket opened, so it must not inject.
    return null
  }
}

function barPosition(rect: DOMRect): { x: number; y: number; belowY: number } {
  const above = rect.top + window.scrollY - BAR_HEIGHT - BAR_GAP
  const belowY = rect.bottom + window.scrollY + BAR_GAP
  const y = above >= window.scrollY ? above : belowY
  const x = Math.max(
    window.scrollX,
    Math.min(rect.left + window.scrollX, window.scrollX + window.innerWidth - 220)
  )
  return { x, y, belowY }
}

// A function rather than an inline comparison: `state` is reassigned by a
// concurrently running action while showFromSelection awaits, which TS's
// narrowing of the module variable cannot see.
function isBusy(): boolean {
  return state.phase === 'busy'
}

/**
 * Text in an editor is being written, not investigated (#2954), and so is a part of it that cannot
 * be edited, such as a mention. A text field reports no range.
 */
function isInEditor({ startContainer, endContainer }: Range): boolean {
  return [startContainer, endContainer].some((node) => {
    for (let at: Node | null = node; at; at = parentOf(at)) {
      if (isHtml(at) && at.isContentEditable) return true
    }
    return false
  })
}

async function showFromSelection(): Promise<void> {
  // A settled action stays visible until dismissed or timed out; a busy one
  // must never be replaced mid-flight.
  if (isBusy()) return

  const selection = window.getSelection()
  const raw = selection ? selection.toString() : ''
  if (
    !selection ||
    selection.rangeCount === 0 ||
    selection.isCollapsed ||
    isInEditor(selection.getRangeAt(0)) ||
    !isActionableSelection(raw)
  ) {
    if (isOffer(state)) hide()
    return
  }
  if (isCaptureUiSuppressed()) return

  const text = normalizeSelection(raw)
  const barState = await queryBarState()
  // Re-check after the await: a capture bracket may have opened meanwhile.
  if (isCaptureUiSuppressed()) return
  if (isBusy()) return
  // Nothing shows where no action could run: an unreachable worker, no app, or no active Case.
  if (!barState?.connected || barState.activeCaseId === null || barState.selectionBar === 'off') {
    if (isOffer(state)) hide()
    return
  }

  // Re-read the selection too. Waking the MV3 service worker can take long
  // enough for the operator to collapse or replace it, and this continuation
  // is not cancelled by the later mouseup (the bar is not yet `ready`, so
  // that one is not suppressed either) — so without this the bar would raise
  // against text the operator is no longer looking at, and a click would
  // create a selector, tag or quote from it. A changed selection is dropped
  // rather than adopted: the mouseup that produced it runs its own pass.
  const settled = window.getSelection()
  if (!settled || settled.rangeCount === 0 || settled.isCollapsed) return
  if (isInEditor(settled.getRangeAt(0))) return
  const settledRaw = settled.toString()
  if (normalizeSelection(settledRaw) !== text) return
  // The same passage can come back laid out differently, and the stale check
  // above cannot see that, so a Quote's line breaks are read here (#1003).
  const rawText = selectionQuoteText(settledRaw)

  const { x, y, belowY } = barPosition(settled.getRangeAt(0).getBoundingClientRect())
  clearHideTimeout()
  // A click elsewhere that leaves the selection alone does not close a bar that was opened for it.
  const opened = isOffer(state) && state.phase !== 'icon' && state.text === text
  state = {
    phase: opened || barState.selectionBar === 'expanded' ? 'ready' : 'icon',
    text,
    rawText,
    x,
    y,
    belowY
  }
  render()
}

function press(button: BarButton): void {
  if (button === 'cancel') {
    hide()
  } else if (button === 'create') {
    if (state.phase !== 'confirm') return
    holdPressedBox()
    void runAction('selector', state, state.value)
  } else if (button === 'open') {
    if (state.phase !== 'icon') return
    holdPressedBox()
    state = { ...state, phase: 'ready' }
    render()
  } else if (state.phase === 'ready') {
    if (button === 'selector') confirmSelector(state)
    else void runAction(button, state, state.text)
  }
}

function confirmSelector({ text, rawText, x, y, belowY }: Offer): void {
  holdPressedBox()
  const { kind, value } = classifySelection(text)
  // Trimmed here because the app trims what it stores, and `foo .` leaves a space at the end.
  state = { phase: 'confirm', text, rawText, x, y, belowY, kind, value: value.trim() }
  render()
}

async function runAction(action: SelectionActionKind, offer: Offer, text: string): Promise<void> {
  const { rawText, x, y, belowY } = offer
  state = { phase: 'busy', text, rawText, x, y, belowY, action }
  render()

  let response: SelectionActionResponse
  try {
    response = (await chrome.runtime.sendMessage({
      type: 'SELECTION_ACTION',
      action,
      text,
      rawText
    } satisfies SelectionActionRequest)) as SelectionActionResponse
  } catch {
    response = { ok: false, error: "Can't reach the Birdbrain extension" }
  }
  if (!response || typeof response.ok !== 'boolean') {
    response = { ok: false, error: 'The extension did not answer. Try again.' }
  }

  state = {
    phase: 'done',
    x,
    y,
    belowY,
    ok: response.ok,
    message: response.ok ? response.detail : response.error
  }
  render()
  scheduleHide(response.ok ? SUCCESS_HIDE_MS : ERROR_HIDE_MS)
}

function onMouseUp(event: MouseEvent): void {
  // Page script can select text and dispatch a mouseup; only browser-generated ones raise the bar.
  if (!event.isTrusted) return
  // Clicks on the bar itself are handled by its own buttons.
  if (
    event
      .composedPath()
      .some(
        (t) =>
          t instanceof HTMLElement &&
          t.getAttribute(SELECTION_BAR_MARKER) === SELECTION_BAR_MARKER_VALUE
      )
  ) {
    return
  }
  // Let the browser settle the selection this mouseup produced first.
  setTimeout(() => {
    void showFromSelection()
  }, 0)
}

function onKeyDown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && state.phase !== 'hidden' && state.phase !== 'busy') hide()
}

type TextField = HTMLInputElement | HTMLTextAreaElement

/**
 * The operator's selection in one document, out of the page while a capture bracket is open
 * (#993): the native highlight is painted over page content, so it would be in every frame. Held
 * and put back like the bar, not dropped.
 */
interface HeldSelection {
  selection?: { range: AbstractRange; backward: boolean }
  // A text field keeps its own selection, which the document's reports only as a caret beside the
  // field, so a range taken from the document could not put it back.
  field?: {
    field: TextField
    start: number
    end: number
    direction: 'forward' | 'backward' | 'none'
    value: string
  }
  // A selection inside an input that reports no offsets, held as its text: see sitsInInput.
  input?: { input: HTMLInputElement; text: string; backward: boolean; value: string }
}

// One entry per document, because an embedded frame has a selection of its own (#2168). The
// functions below take the document they act on, the page's or a frame's.
const held = new Map<Document, HeldSelection>()

const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml'

// What a node is, read from the node and not from its class: every frame has classes of its own,
// and Chromium gives a closed shadow root inside a frame the class of the page's.
function isHtml(node: Node | null | undefined): node is HTMLElement {
  return node?.nodeType === 1 && (node as Element).namespaceURI === HTML_NAMESPACE
}

function isInput(node: Node | null | undefined): node is HTMLInputElement {
  return isHtml(node) && node.localName === 'input'
}

function isTextArea(node: Node | null | undefined): node is HTMLTextAreaElement {
  return isHtml(node) && node.localName === 'textarea'
}

function isShadowRoot(node: Node): node is ShadowRoot {
  return node.nodeType === 11 && 'host' in node
}

// A form reports its control named "parentNode" as its own parent, and a climb over that never
// ends, so the property is read past the form.
function parentOf(node: Node): Node | null {
  return Reflect.get(Node.prototype, 'parentNode', node)
}

// A document whose frame was removed or shows another page has no window, and no selection.
function selectionOf(doc: Document): Selection | null | undefined {
  return (doc === document ? window : doc.defaultView)?.getSelection()
}

function shadowRootOf(element: Element): ShadowRoot | null | undefined {
  // A form reports its controls named "shadowRoot" here, so what is read is not always a root.
  const own = element.shadowRoot
  if (own && isShadowRoot(own)) return own
  return isHtml(element) ? chrome.dom?.openOrClosedShadowRoot(element) : null
}

function shadowRootsUnder(root: Document | ShadowRoot, found: ShadowRoot[] = []): ShadowRoot[] {
  root.querySelectorAll('*').forEach((element) => {
    const shadow = shadowRootOf(element)
    if (!shadow) return
    found.push(shadow)
    shadowRootsUnder(shadow, found)
  })
  return found
}

/**
 * Every document the page can read, with the shadow roots in it, the page's own first. A frame
 * from another site is passed over, and the frames inside it are still looked at: one of them can
 * be from the page's own site.
 */
function readableDocuments(view: Window): Array<{ doc: Document; roots: ShadowRoot[] }> {
  let doc: Document | null = null
  try {
    doc = view.document
  } catch {
    // Another site's. This read is all the catch covers: a frame that can be read and then cannot
    // be cleared has to fail the strip.
  }
  const frames = Array.from({ length: view.length }, (_, index) => view[index])
  const roots = doc ? shadowRootsUnder(doc) : []
  // The window's own list leaves out the frames inside web components.
  for (const root of roots) {
    root.querySelectorAll<HTMLIFrameElement | HTMLObjectElement>('iframe, object').forEach((el) => {
      if (el.contentWindow) frames.push(el.contentWindow)
    })
  }
  const inFrames = frames.flatMap(readableDocuments)
  return doc ? [{ doc, roots }, ...inFrames] : inFrames
}

function focusedElement(doc: Document): Element | null {
  let active = doc.activeElement
  let inner = active && shadowRootOf(active)?.activeElement
  while (inner) {
    active = inner
    inner = shadowRootOf(active)?.activeElement
  }
  return active
}

function focusedTextField(doc: Document): TextField | null {
  const active = focusedElement(doc)
  if (isTextArea(active)) return active
  // Input types the text selection API does not apply to report null here.
  if (isInput(active) && active.selectionStart !== null) return active
  return null
}

function holdField(field: TextField, into: HeldSelection): void {
  const { selectionStart: start, selectionEnd: end, selectionDirection } = field
  // A later per-frame strip finds the field collapsed and keeps what the first held.
  if (start === null || end === null || start === end) return
  into.field = { field, start, end, direction: selectionDirection ?? 'none', value: field.value }
  field.setSelectionRange(end, end)
}

// getRangeAt reports a selection that crosses a shadow boundary as a collapsed point in
// Chromium, so it could not be put back; the composed range keeps both ends where they are.
function composedRange(selection: Selection, shadowRoots: ShadowRoot[]): AbstractRange | undefined {
  if (typeof selection.getComposedRanges !== 'function') return undefined
  return selection.getComposedRanges({ shadowRoots })[0]
}

// Chromium keeps the caret and selection of a text control out of the document's reach: it
// reports either as a point just before the control, and the composed range as the control
// itself. This is the node at that point, if the selection has that shape.
function nodeAtPoint(selection: Selection, range: AbstractRange): Node | undefined {
  const { startContainer, startOffset, endContainer, endOffset } = range
  if (!selection.isCollapsed || endContainer !== startContainer) return undefined
  return endOffset - startOffset <= 1 ? startContainer.childNodes[startOffset] : undefined
}

// An email, number or date input reports no offsets, so only the selected text tells its caret
// from its selection. Without composed ranges the point is before the web component that holds
// the input, not before the input.
function sitsInInput(selection: Selection, range: AbstractRange, input: Element): boolean {
  const at = nodeAtPoint(selection, range)
  let node: Node | null = input
  while (node && node !== at) {
    const root = node.getRootNode()
    node = isShadowRoot(root) ? root.host : null
  }
  return node !== null
}

// A move by one character collapses a selection onto the end it moves towards. collapseToStart
// and collapseToEnd would act on the point the document reports, and leave the input.
function collapseInInput(selection: Selection, toEnd: boolean): void {
  selection.modify('move', toEnd ? 'forward' : 'backward', 'character')
}

function holdInput(input: HTMLInputElement, selection: Selection, into: HeldSelection): void {
  const text = selection.toString()
  // A caret paints no highlight. A later per-frame strip finds the selection collapsed the same
  // way and keeps what the first held.
  if (text === '') return
  const backward = selection.direction === 'backward'
  into.input = { input, text, backward, value: input.value }
  // Emptying the document's selection would lose the place in the input, so it is collapsed
  // inside it, on the anchor: extending from there on release gives the direction back too.
  collapseInInput(selection, backward)
}

// Chromium 154 draws the selection in a disabled or read-only control while the focus is on an
// element around the control, the page body included, and 159 still does in a disabled one.
function drawsUnfocused(control: TextField): boolean {
  // The control's own property misses a disabled fieldset around it.
  if (!control.readOnly && !control.matches(':disabled')) return false
  const active = focusedElement(control.ownerDocument)
  let node: Node | null = control
  while (node && node !== active) node = isShadowRoot(node) ? node.host : parentOf(node)
  return active === null || node !== null
}

function holdSelection(doc: Document, roots: ShadowRoot[], into: HeldSelection): void {
  const field = focusedTextField(doc)
  // Collapsing the field leaves it focused; removeAllRanges would also drop its selection.
  if (field) {
    holdField(field, into)
    return
  }
  const selection = selectionOf(doc)
  // A later per-frame strip finds the selection already empty and keeps what the first held.
  if (!selection || selection.rangeCount === 0) return
  const range = composedRange(selection, roots) ?? selection.getRangeAt(0)
  const active = focusedElement(doc)
  if (isInput(active) && sitsInInput(selection, range, active)) {
    holdInput(active, selection, into)
    return
  }
  // A text control the operator left keeps the document's selection. One that can be edited draws
  // neither its caret nor its selected text then, so nothing of it is in the frame, and emptying
  // the selection would fire the page's selectionchange before the frame.
  const at = nodeAtPoint(selection, range)
  if (isInput(at) || isTextArea(at)) {
    const holdsText = selection.toString() !== ''
    if (holdsText && drawsUnfocused(at)) {
      // Not held: the range spans the whole control, so release would select that, not the word.
      into.selection = undefined
      selection.removeAllRanges()
    }
    // A drag across the control in a web component, which is drawn, is a range without text. In
    // the page itself such a drag is not collapsed, so a range without text there is taken for a
    // selection in a control the page has hidden, which is not drawn.
    const inComponent = isShadowRoot(at.getRootNode())
    if (holdsText || selection.type !== 'Range' || !inComponent) return
  }
  // A caret paints no highlight, and clearing it would fire the page's selectionchange on every
  // capture taken after a click. Only the composed range can tell a caret from a shadow-crossing
  // selection, which getRangeAt reports as collapsed, so without it both are cleared.
  if (typeof selection.getComposedRanges === 'function' && range.collapsed) return
  const backward =
    typeof selection.direction === 'string'
      ? selection.direction === 'backward'
      : selection.anchorNode !== range.startContainer ||
        selection.anchorOffset !== range.startOffset
  into.selection = { range, backward }
  selection.removeAllRanges()
}

function holdSelections(): void {
  for (const { doc, roots } of readableDocuments(window)) {
    const into = held.get(doc) ?? {}
    held.set(doc, into)
    holdSelection(doc, roots, into)
  }
}

function fitsNode(node: Node, offset: number): boolean {
  // Text, CDATA, processing instruction and comment nodes, whose offsets count characters.
  const length = [3, 4, 7, 8].includes(node.nodeType)
    ? (node as CharacterData).length
    : node.childNodes.length
  return node.isConnected && offset <= length
}

// The element Chromium focuses when a script sets a selection at the node: the last editable
// element on the way up before one that cannot be edited, and none for text that cannot be edited.
function editingHost(node: Node): HTMLElement | null {
  let host: HTMLElement | null = null
  for (let at: Node | null = node; at; at = parentOf(at)) {
    if (!isHtml(at)) continue
    if (!at.isContentEditable) break
    host = at
    if (at === at.ownerDocument.body) break
  }
  return host
}

function holdsDocument(element: Element | null): boolean {
  if (!isHtml(element)) return false
  if (element.localName === 'iframe' || element.localName === 'frame') return true
  return element.localName === 'object' && Boolean((element as HTMLObjectElement).contentWindow)
}

// Whether each frame around the document is the focused element of the document it is in. The
// page's own document, and one inside another site's frame, have no frame to ask about.
function framesHaveFocus(doc: Document): boolean {
  const holder = doc.defaultView?.frameElement
  if (!holder) return true
  return focusedElement(holder.ownerDocument) === holder && framesHaveFocus(holder.ownerDocument)
}

// Chromium moves the focus only in the frame that has it, so with the focus in another document,
// one embedded here or one around this frame, a selection set here leaves it there.
function keepsFocus(doc: Document, node: Node): boolean {
  if (!framesHaveFocus(doc)) return true
  const active = focusedElement(doc)
  if (holdsDocument(active)) return true
  const host = editingHost(node)
  return host === null || host === active
}

function restoreField(doc: Document, was: HeldSelection['field']): void {
  if (!was) return
  const { field, start, end, direction, value } = was
  // Put back only over what the strip left. A selection made, a caret moved or text typed in the
  // field during the capture is newer than the held one. A caret put back on the same offset
  // reads the same as the strip's own, so the held selection returns over it.
  if (field.value !== value) return
  const untouched = field.selectionStart === end && field.selectionEnd === end
  // None of the operator actions probed in a focused field left the document's selection empty.
  // An empty one is read as emptied after the hold, by the fallback strip, which also drops the
  // field's caret to its start, or by the page: the held selection returns, as it does over a
  // page's clear below.
  const emptied = focusedTextField(doc) === field && selectionOf(doc)?.rangeCount === 0
  if (!untouched && !emptied) return
  field.setSelectionRange(start, end, direction)
}

function restoreInput(doc: Document, was: HeldSelection['input']): void {
  const selection = selectionOf(doc)
  if (!was || !selection || selection.rangeCount === 0) return
  const { input, text, backward, value } = was
  // Put back only over the caret the strip left in the same text, as for a text field.
  if (focusedElement(doc) !== input || input.value !== value || selection.toString() !== '') return
  const range = composedRange(selection, shadowRootsUnder(doc)) ?? selection.getRangeAt(0)
  if (!sitsInInput(selection, range, input)) return
  for (let i = 0; i < text.length && selection.toString().length < text.length; i += 1) {
    selection.modify('extend', backward ? 'backward' : 'forward', 'character')
  }
  const extended = selection.toString()
  // The offsets cannot be read, so a caret the operator moved shows only now, as other text
  // under the extension: back to where they left it. Nothing extended, nothing to take back.
  if (extended !== text && extended !== '') collapseInInput(selection, backward)
}

function restoreSelection(doc: Document, was: HeldSelection): void {
  restoreField(doc, was.field)
  restoreInput(doc, was.input)
  const selection = selectionOf(doc)
  // A selection made during the capture, by the operator or the page, is newer than the held one.
  // An empty one reads the same as the strip's own clear, so a page that cleared the selection
  // during the capture gets the held one back.
  if (!was.selection || !selection || selection.rangeCount > 0) return
  const { startContainer, startOffset, endContainer, endOffset } = was.selection.range
  // A composed range does not follow DOM changes; ends the page cut away are not put back.
  if (!fitsNode(startContainer, startOffset) || !fitsNode(endContainer, endOffset)) return
  // Chromium would move the focus into an editable area the operator has left, and their next key
  // would then replace the selected text, so that area stays without a selection (#2188).
  if (!keepsFocus(doc, startContainer) || !keepsFocus(doc, endContainer)) return
  if (was.selection.backward) {
    selection.setBaseAndExtent(endContainer, endOffset, startContainer, startOffset)
  } else {
    selection.setBaseAndExtent(startContainer, startOffset, endContainer, endOffset)
  }
}

function restoreSelections(): void {
  const frames = new Map(held)
  held.clear()
  const own = frames.get(document)
  frames.delete(document)
  try {
    if (own) restoreSelection(document, own)
  } finally {
    for (const [doc, was] of frames) {
      // Removed, or sent to another page, since the strip.
      if (!doc.defaultView) continue
      try {
        restoreSelection(doc, was)
      } catch (err) {
        // It must cost neither the other frames their selection nor the page its bar.
        console.warn('[Birdbrain] Could not put back the selection in a frame:', err)
      }
    }
  }
}

/**
 * Strips the bar for a capture but keeps its state: what the operator saw —
 * a raised bar, or an in-flight action's progress — comes back on release.
 */
function teardownForCapture(): void {
  clearHideTimeout()
  removeHost()
  holdSelections()
}

export function initSelectionBar(): void {
  // Capture phase on purpose: a page whose editor calls stopPropagation() on
  // mouseup or keydown would otherwise suppress the bar, and its Escape
  // dismissal, entirely — on the pages most worth investigating. Neither
  // listener calls preventDefault or stopPropagation, so running ahead of the
  // page's own handlers changes nothing the page can observe.
  document.addEventListener('mouseup', onMouseUp, true)
  document.addEventListener('keydown', onKeyDown, true)
  // What shows now was shown under the old choice. The next selection follows the new one.
  onSelectionBarModeChanged(() => {
    if (isOffer(state)) hide()
  })
  registerCaptureUiTeardown(teardownForCapture)
  // The restore half of the round trip (#386): once the background says no
  // capture on the tab is collecting frames, put back what was stripped —
  // including after a failed capture, whose restore path also releases.
  onCaptureUiSuppressionReleased(() => {
    // First, and for a hidden bar too: the offer check below compares against the restored text.
    restoreSelections()
    if (state.phase === 'hidden') return
    // The icon, the bar and the confirm step offer one specific selection. The capture may
    // have outlived it — the operator can collapse or replace the selection
    // while the latch is up — and restoring the retained bar then invites a
    // click that creates a selector, tag or quote from text no longer on
    // screen. Progress and results ('busy'/'done') restore unconditionally:
    // they describe an action already taken, not one on offer.
    if (isOffer(state)) {
      const selection = window.getSelection()
      const raw = selection ? selection.toString() : ''
      if (
        !selection ||
        selection.rangeCount === 0 ||
        selection.isCollapsed ||
        normalizeSelection(raw) !== state.text
      ) {
        hide()
        return
      }
      // As in showFromSelection: the passage matched, its layout may not.
      state = { ...state, rawText: selectionQuoteText(raw) }
    }
    render()
    // A restored result chip re-arms its auto-hide: the strip cleared the
    // pending timer along with the host.
    if (state.phase === 'done') scheduleHide(state.ok ? SUCCESS_HIDE_MS : ERROR_HIDE_MS)
  })
}
