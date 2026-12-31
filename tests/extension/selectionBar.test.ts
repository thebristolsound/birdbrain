// @vitest-environment jsdom
//
// The in-page selection bar (#393): raised by a page mouseup, gated on the
// background's connection + active-case state, and a full participant in the
// capture suppression protocol — stripped by the strip, latched against
// re-injection until the background's release, restored afterwards on the
// success and failure paths alike.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest'
import {
  createCaptureSuppression,
  isCaptureUiSuppressed,
  releaseCaptureUiSuppression
} from '../../extension/src/captureSuppression'
import { removeInjectedBirdbrainUi } from '../../extension/src/captureHygiene'
import {
  SELECTION_BAR_ID,
  SELECTION_BAR_MARKER,
  SELECTION_BAR_MARKER_VALUE,
  SELECTION_BAR_SELECTOR
} from '../../extension/src/selectionBar'
import type { SelectionActionResponse } from '@extension/messages'
import { RETRO_MAX_CAPTURES } from '@shared/constants'
import { SELECTION_QUOTE_MAX_LENGTH } from '@shared/selectionKind'
import { installCustomHighlights } from './customHighlights'
import { installTrustedInput, operatorClick, operatorMouseUp } from './trustedInput'

type SendResponse = (response?: unknown) => void
type Listener = (message: unknown, sender: unknown, sendResponse: SendResponse) => unknown

const listeners: Listener[] = []
const sendMessageMock = vi.fn()

// Per-test control over the background the bar talks to
// Always expanded: most of this file is about the bar. The icon before it has its own tests below.
const EXPANDED = { connected: true, activeCaseId: 'case-1', selectionBar: 'expanded' }
let stateResponse: unknown = EXPANDED
// Tells the page that something in the extension's storage changed.
let storageChanged: (changes: Record<string, unknown>, area: string) => void
let stateRejects = false
let actionResponse: unknown = { ok: true, detail: 'Selector created', captured: false }
const actionRequests: Array<{ action: string; text: string; rawText: string }> = []

function dispatch(message: unknown): unknown[] {
  const responses: unknown[] = []
  for (const listener of listeners) {
    listener(message, {}, (r) => responses.push(r))
  }
  return responses
}

const PAGE_HTML = '<main><p>Report abuse to evil@example.com immediately.</p></main>'

function setPageHtml(html: string): void {
  document.head.innerHTML = ''
  document.body.innerHTML = html
}

function selectParagraph(): void {
  const p = document.querySelector('p')!
  const range = document.createRange()
  range.selectNodeContents(p)
  const selection = window.getSelection()!
  selection.removeAllRanges()
  selection.addRange(range)
}

function clearSelection(): void {
  window.getSelection()?.removeAllRanges()
}

// Vitest copies jsdom's window onto its own global, the frames listed on it by number left out.
const { jsdom } = globalThis as unknown as { jsdom: { window: Window } }
function showFrame(index: number, get: () => unknown = () => jsdom.window[index]): void {
  Object.defineProperty(window, index, { configurable: true, get })
}

async function flushTimers(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
}

async function mouseUp(): Promise<void> {
  operatorMouseUp()
  await flushTimers()
}

// Looked up the way ownership is decided — by the marker render() sets, never
// by the id a page is free to carry.
function bar(): HTMLElement | null {
  return document.querySelector<HTMLElement>(SELECTION_BAR_SELECTOR)
}

// Every root attachShadow returns, recorded before content.ts loads: the bar's root is closed,
// so host.shadowRoot cannot reach it.
const shadowRoots = new WeakMap<Element, ShadowRoot>()

function barRoot(): ShadowRoot | undefined {
  const host = bar()
  return host ? shadowRoots.get(host) : undefined
}

function barButtons(): HTMLButtonElement[] {
  return Array.from(barRoot()?.querySelectorAll('button') ?? [])
}

function barMessage(): string {
  return barRoot()?.querySelector('.message')?.textContent ?? ''
}

async function clickAction(action: string): Promise<void> {
  const button = barRoot()!.querySelector(`[data-action="${action}"]`) as HTMLButtonElement
  operatorClick(button)
  await flushTimers()
}

// The step between a click on Selector and the request (#824). Null when it is not on the page.
function confirmStep(): { kind: string; value: string; note: string; actions: string[] } | null {
  const step = barRoot()?.querySelector('.confirm')
  if (!step) return null
  const text = (part: string): string => step.querySelector(part)?.textContent ?? ''
  return {
    kind: text('.kind'),
    value: text('.value'),
    note: text('.note'),
    actions: barButtons().map((b) => b.textContent ?? '')
  }
}

async function openConfirmStep(passage?: string): Promise<void> {
  if (passage !== undefined) document.querySelector('p')!.textContent = passage
  selectParagraph()
  await mouseUp()
  await clickAction('selector')
}

beforeAll(async () => {
  sendMessageMock.mockImplementation(async (message: { type: string }) => {
    if (message.type === 'GET_STATE') {
      if (stateRejects) throw new Error('Extension context invalidated')
      return stateResponse
    }
    if (message.type === 'SELECTION_ACTION') {
      const request = message as unknown as { action: string; text: string; rawText: string }
      actionRequests.push({ action: request.action, text: request.text, rawText: request.rawText })
      return actionResponse
    }
    return {}
  })
  installCustomHighlights()
  vi.stubGlobal('chrome', {
    runtime: {
      onMessage: { addListener: (fn: Listener) => listeners.push(fn) },
      sendMessage: sendMessageMock
    },
    storage: {
      onChanged: { addListener: (fn: typeof storageChanged) => (storageChanged = fn) }
    }
  })
  if (typeof globalThis.requestAnimationFrame === 'undefined') {
    vi.stubGlobal('requestAnimationFrame', () => 0)
  }
  // jsdom has no layout, and its Range does not implement
  // getBoundingClientRect — back the selection rect with a fixed box
  Range.prototype.getBoundingClientRect = () =>
    ({
      top: 100,
      bottom: 120,
      left: 40,
      right: 200,
      width: 160,
      height: 20,
      x: 40,
      y: 100,
      toJSON: () => ({})
    }) as DOMRect
  for (const index of [0, 1, 2]) showFrame(index)
  // Before the import below: the bar registers its mouseup listener once, at import
  installTrustedInput()
  const attachShadow = Element.prototype.attachShadow
  vi.spyOn(Element.prototype, 'attachShadow').mockImplementation(function (this: Element, init) {
    const root = attachShadow.call(this, init)
    shadowRoots.set(this, root)
    return root
  })
  // Side-effecting import: registers the message listener and the bar's
  // document listeners
  await import('../../extension/src/content')
})

beforeEach(async () => {
  // The latch and the bar state are module state shared across tests: release
  // the latch, dismiss whatever bar a previous test left, and start clean.
  releaseCaptureUiSuppression()
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
  clearSelection()
  await flushTimers()
  setPageHtml(PAGE_HTML)
  stateResponse = EXPANDED
  stateRejects = false
  actionResponse = { ok: true, detail: 'Selector created', captured: false }
  actionRequests.length = 0
  sendMessageMock.mockClear()
})

describe('raising the bar', () => {
  it('appears on an actionable selection with all three actions enabled', async () => {
    selectParagraph()
    await mouseUp()

    const buttons = barButtons()
    expect(buttons.map((b) => b.dataset.action)).toEqual(['selector', 'tag', 'quote'])
    expect(buttons.every((b) => !b.disabled)).toBe(true)
  })

  it('does not appear for a selection below the actionable minimum', async () => {
    setPageHtml('<main><p>ab</p></main>')
    selectParagraph()
    await mouseUp()

    expect(bar()).toBeNull()
  })

  it('hides when the selection collapses', async () => {
    selectParagraph()
    await mouseUp()
    expect(bar()).not.toBeNull()

    clearSelection()
    await mouseUp()
    expect(bar()).toBeNull()
  })

  it.each([
    ['the app is not connected', { ...EXPANDED, connected: false }],
    ['no Case is active', { ...EXPANDED, activeCaseId: null }],
    ['the bar is turned off', { ...EXPANDED, selectionBar: 'off' }]
  ])('shows nothing when %s, and takes a shown bar away', async (_, answer) => {
    selectParagraph()
    await mouseUp()
    expect(bar()).not.toBeNull()

    stateResponse = answer
    await mouseUp()
    expect(bar()).toBeNull()
  })

  it('fails closed when the service worker is unreachable: no bar at all', async () => {
    stateRejects = true
    selectParagraph()
    await mouseUp()

    expect(bar()).toBeNull()
  })
})

describe('the icon before the bar (#2954)', () => {
  const ICON = ['open']
  const BUTTONS = ['selector', 'tag', 'quote']

  const actions = (): (string | undefined)[] => barButtons().map((b) => b.dataset.action)

  async function raiseIcon(): Promise<void> {
    selectParagraph()
    await mouseUp()
    expect(actions()).toEqual(ICON)
  }

  // A press as Chromium sends it: `clicks` counts the clicks so far, and is 0 from the keyboard.
  async function pressButton(action: string, clicks: number): Promise<void> {
    const button = barRoot()!.querySelector<HTMLButtonElement>(`[data-action="${action}"]`)!
    if (clicks === 0) button.focus()
    operatorClick(button, { detail: clicks })
    await flushTimers()
  }

  beforeEach(() => {
    stateResponse = { ...EXPANDED, selectionBar: 'icon' }
  })

  it('shows first, where the bar would, and a click opens the bar there', async () => {
    await raiseIcon()
    expect(barButtons()[0].getAttribute('aria-label')).toBe(
      'Birdbrain: actions for the selected text'
    )
    const place = [bar()!.style.left, bar()!.style.top]

    await pressButton('open', 1)
    expect(actions()).toEqual(BUTTONS)
    expect([bar()!.style.left, bar()!.style.top]).toEqual(place)
    expect(window.getSelection()!.toString()).toBe('Report abuse to evil@example.com immediately.')
    expect(actionRequests).toEqual([])
  })

  it('is what a worker that names no choice gets', async () => {
    stateResponse = { connected: true, activeCaseId: 'case-1' }
    await raiseIcon()
  })

  it('opens on a click only, not when the pointer is over it', async () => {
    await raiseIcon()
    for (const type of ['pointerover', 'mouseover', 'mouseenter', 'mousemove']) {
      barButtons()[0].dispatchEvent(new MouseEvent(type, { bubbles: true, composed: true }))
    }
    await flushTimers()
    expect(actions()).toEqual(ICON)
  })

  it('cannot be opened by page script', async () => {
    await raiseIcon()
    barButtons()[0].click()
    await flushTimers()
    expect(actions()).toEqual(ICON)
  })

  it('keeps the second click of a double-click off Selector', async () => {
    await raiseIcon()
    await pressButton('open', 1)
    await pressButton('selector', 2)
    expect(actions()).toEqual(BUTTONS)

    await pressButton('selector', 1)
    expect(confirmStep()).not.toBeNull()
  })

  it('takes a quick second click on a bar that no icon came before', async () => {
    // Longer than a double-click, so that no press in the test before this one counts.
    await new Promise((resolve) => setTimeout(resolve, 650))
    stateResponse = EXPANDED
    selectParagraph()
    await mouseUp()
    await pressButton('selector', 2)
    expect(confirmStep()).not.toBeNull()
  })

  it('moves the focus on for a key press, and leaves it alone for a click', async () => {
    await raiseIcon()
    await pressButton('open', 1)
    expect(document.activeElement).toBe(document.body)

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await raiseIcon()
    await pressButton('open', 0)
    expect((barRoot()!.activeElement as HTMLElement).dataset.action).toBe('selector')
    await pressButton('selector', 0)
    expect((barRoot()!.activeElement as HTMLElement).dataset.action).toBe('cancel')
  })

  it('takes a held Enter as one press', async () => {
    await raiseIcon()
    const keydown = (repeat: boolean): boolean =>
      barButtons()[0].dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', repeat, cancelable: true })
      )
    // False means canceled, and Chromium then sends no click.
    expect(keydown(false)).toBe(true)
    expect(keydown(true)).toBe(false)
  })

  it('stays open when a click elsewhere leaves the selection alone', async () => {
    await raiseIcon()
    await pressButton('open', 1)
    await mouseUp()
    expect(actions()).toEqual(BUTTONS)

    document.querySelector('p')!.textContent = 'Another passage.'
    await raiseIcon()
  })

  it.each([
    ['the icon', false],
    ['the opened bar', true]
  ])('takes %s away when the choice changes in the options page', async (_what, open) => {
    await raiseIcon()
    if (open) await pressButton('open', 1)
    storageChanged({ somethingElse: {} }, 'local')
    storageChanged({ birdbrainSelectionBar: {} }, 'sync')
    expect(bar()).not.toBeNull()
    storageChanged({ birdbrainSelectionBar: { newValue: 'off' } }, 'local')
    expect(bar()).toBeNull()
  })

  it('does not come back after a capture when the choice changed during it', async () => {
    await raiseIcon()
    dispatch({ type: 'PREPARE_FOR_CAPTURE' })
    storageChanged({ birdbrainSelectionBar: { newValue: 'off' } }, 'local')
    dispatch({ type: 'RELEASE_CAPTURE_UI' })
    expect(bar()).toBeNull()
  })

  it('closes on Escape, and when a mouseup leaves no usable selection', async () => {
    await raiseIcon()
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    expect(bar()).toBeNull()

    await raiseIcon()
    clearSelection()
    await mouseUp()
    expect(bar()).toBeNull()
  })

  it('is out of the page for a capture, and comes back closed', async () => {
    await raiseIcon()
    const page = document.querySelector('main')!.outerHTML

    dispatch({ type: 'PREPARE_FOR_CAPTURE' })
    expect(document.body.innerHTML).toBe(page)

    dispatch({ type: 'RELEASE_CAPTURE_UI' })
    expect(actions()).toEqual(ICON)
  })

  it('does not come back after a capture once its selection has gone', async () => {
    await raiseIcon()
    dispatch({ type: 'PREPARE_FOR_CAPTURE' })
    clearSelection()
    document.querySelector('p')!.textContent = 'Another passage.'
    selectParagraph()
    dispatch({ type: 'RELEASE_CAPTURE_UI' })
    expect(bar()).toBeNull()
  })
})

describe('text in an editor (#2954)', () => {
  // jsdom has no isContentEditable: the editor and what it holds report true, as in Chromium.
  function setEditor(): void {
    setPageHtml('<main><p>Page text here.</p><div id="editor">Draft <b>reply</b> text</div></main>')
    for (const element of document.querySelectorAll('#editor, #editor *')) {
      Object.defineProperty(element, 'isContentEditable', { value: true, configurable: true })
    }
  }
  const textOf = (selector: string): Node => document.querySelector(selector)!.firstChild!

  it('shows nothing for it, and takes away a bar shown for page text', async () => {
    setEditor()
    selectParagraph()
    await mouseUp()
    expect(bar()).not.toBeNull()

    window.getSelection()!.selectAllChildren(document.querySelector('b')!)
    await mouseUp()
    expect(bar()).toBeNull()
  })

  it('shows nothing for a part of the editor that cannot be edited, such as a mention', async () => {
    setEditor()
    const mention = document.querySelector('b')!
    Object.defineProperty(mention, 'isContentEditable', { value: false, configurable: true })
    window.getSelection()!.selectAllChildren(mention)
    await mouseUp()
    expect(bar()).toBeNull()
  })

  it.each([
    ['starts', '#editor', 'p'],
    ['ends', 'p', '#editor']
  ])('shows nothing for a selection that only %s there', async (_, from, to) => {
    setEditor()
    const main = document.querySelector('main')!
    if (from === '#editor') main.append(document.querySelector('p')!)
    window.getSelection()!.setBaseAndExtent(textOf(from), 0, textOf(to), 4)
    expect(window.getSelection()!.toString()).not.toBe('')
    await mouseUp()
    expect(bar()).toBeNull()
  })

  it('shows nothing when the same words are selected there while the worker answers', async () => {
    setEditor()
    document.querySelector('p')!.textContent = 'reply'
    let answer: (value: unknown) => void = () => {}
    stateResponse = new Promise((resolve) => {
      answer = resolve
    })
    selectParagraph()
    await mouseUp()
    window.getSelection()!.selectAllChildren(document.querySelector('b')!)
    answer(EXPANDED)
    await flushTimers()
    expect(bar()).toBeNull()
  })
})

describe('running an action', () => {
  it('relays the action to the background and shows progress meanwhile', async () => {
    selectParagraph()
    await mouseUp()

    let resolveAction: (value: unknown) => void = () => {}
    actionResponse = new Promise((resolve) => {
      resolveAction = resolve
    })
    const clicked = clickAction('tag')

    await Promise.resolve()
    expect(barRoot()?.querySelector('.spinner')).not.toBeNull()

    resolveAction({ ok: true, detail: 'Tagged "evil-example-com"', captured: true })
    await clicked

    expect(actionRequests).toEqual([
      {
        action: 'tag',
        text: 'Report abuse to evil@example.com immediately.',
        rawText: 'Report abuse to evil@example.com immediately.'
      }
    ])
    expect(barMessage()).toBe('Tagged "evil-example-com"')
  })

  it("sends a multi-line selection's line breaks beside the collapsed passage (#1003)", async () => {
    setPageHtml(
      '<main><p>\n  Acme Holdings Ltd\n  12 Harbour Road\n\n  Bristol BS1 4AA\n</p></main>'
    )
    selectParagraph()
    await mouseUp()

    await clickAction('quote')

    expect(actionRequests).toEqual([
      {
        action: 'quote',
        text: 'Acme Holdings Ltd 12 Harbour Road Bristol BS1 4AA',
        rawText: 'Acme Holdings Ltd\n  12 Harbour Road\n\n  Bristol BS1 4AA'
      }
    ])
  })

  it('sends the collapsed passage as quote text when the raw one is over the cap', async () => {
    setPageHtml(`<main><p>Acme${'\n'.repeat(SELECTION_QUOTE_MAX_LENGTH)}Holdings</p></main>`)
    selectParagraph()
    await mouseUp()

    await clickAction('quote')

    expect(actionRequests).toEqual([
      { action: 'quote', text: 'Acme Holdings', rawText: 'Acme Holdings' }
    ])
  })

  it('shows the failure inline, verbatim', async () => {
    selectParagraph()
    await mouseUp()

    actionResponse = {
      ok: false,
      error: 'Failed to capture page; nothing was attached'
    } satisfies SelectionActionResponse
    await clickAction('quote')

    expect(barMessage()).toBe('Failed to capture page; nothing was attached')
    expect(barRoot()?.querySelector('.status.error')).not.toBeNull()
  })

  it('names the extension when its worker sends no answer', async () => {
    selectParagraph()
    await mouseUp()

    actionResponse = undefined
    await clickAction('tag')

    expect(barMessage()).toBe('The extension did not answer. Try again.')
    expect(barRoot()?.querySelector('.status.error')).not.toBeNull()
  })
})

describe('the confirm step before a Selector (#824)', () => {
  const PASSAGE = 'Report abuse to evil@example.com immediately.'

  it.each([
    ['https://example.com/page', 'domain', 'example.com'],
    ['evil@example.com', 'email', 'evil@example.com'],
    // The full stop goes, and the space before it must not stay: the app stores a trimmed value.
    ['Acme Holdings .', 'text', 'Acme Holdings']
  ])('shows what %s is stored as, and creates exactly that', async (passage, kind, value) => {
    await openConfirmStep(passage)

    expect(actionRequests).toEqual([])
    expect(confirmStep()).toEqual({
      kind,
      value,
      note: `Checks the ${RETRO_MAX_CAPTURES} most recent Captures`,
      actions: ['Cancel', 'Create']
    })
    expect(barRoot()!.querySelector('input')).toBeNull()

    await clickAction('create')

    expect(actionRequests).toEqual([{ action: 'selector', text: value, rawText: passage }])
    expect(confirmStep()).toBeNull()
    expect(barMessage()).toBe('Selector created')
  })

  it('shows progress while the Selector is created, then a refusal', async () => {
    await openConfirmStep()
    let resolveAction: (value: unknown) => void = () => {}
    actionResponse = new Promise((resolve) => {
      resolveAction = resolve
    })
    const clicked = clickAction('create')

    await Promise.resolve()
    expect(barRoot()?.querySelector('.spinner')).not.toBeNull()
    expect(barMessage()).toBe('Creating selector...')

    resolveAction({ ok: false, error: 'Case not found' } satisfies SelectionActionResponse)
    await clicked
    expect(barMessage()).toBe('Case not found')
    expect(actionRequests).toHaveLength(1)
  })

  it('closes on Cancel and sends nothing', async () => {
    await openConfirmStep()
    expect(confirmStep()).not.toBeNull()
    await clickAction('cancel')

    expect(bar()).toBeNull()
    expect(actionRequests).toEqual([])
  })

  it('closes on Escape and sends nothing', async () => {
    await openConfirmStep()
    expect(confirmStep()).not.toBeNull()
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))

    expect(bar()).toBeNull()
    expect(actionRequests).toEqual([])
  })

  it('closes when a mouseup leaves no usable selection', async () => {
    await openConfirmStep()
    expect(confirmStep()).not.toBeNull()
    clearSelection()
    await mouseUp()

    expect(bar()).toBeNull()
  })

  it('shows markup in the value as text', async () => {
    await openConfirmStep('<b>x</b>')

    expect(confirmStep()!.value).toBe('<b>x</b>')
    expect(barRoot()!.querySelector('b')).toBeNull()
  })

  it("leaves the focus in the page's field, and keeps the selection when pressed", async () => {
    setPageHtml(`<main><p>${PASSAGE}</p><input></main>`)
    const input = document.querySelector('input')!
    input.focus()
    await openConfirmStep()

    expect(document.activeElement).toBe(input)
    expect(window.getSelection()!.toString()).toBe(PASSAGE)
    // The value and the button: the browser drops the selection on a press nothing cancels.
    for (const part of ['.value', '[data-action="create"]']) {
      const press = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
      barRoot()!.querySelector(part)!.dispatchEvent(press)
      expect(press.defaultPrevented).toBe(true)
    }
  })
})

// jsdom has no layout, so the sizes Chromium gave the built bar stand in for it: the buttons are
// 226 px wide, the notice after a Quote cut at the size limit 621 px on one line, and a line of a
// wrapped notice is 16 px high.
describe('a result wider than the buttons stays in the window (#2508)', () => {
  const BUTTONS_WIDTH = 226
  const NOTICE_WIDTH = 621
  const CUT_NOTICE =
    'Quote saved to case notes — partial screenshot: cut at the size limit, ' +
    '20,000 pixels down a 30,020-pixel page'
  let windowWidth = 1280
  let scrollbarWidth = 0
  // How far a positioned body moves the host from the place its left names.
  let bodyOffset = 0
  // Restored one by one: restoring every mock would also drop the attachShadow recorder above.
  const spies: Array<{ mockRestore: () => void }> = []

  // The confirm step is as wide as it asks to be; its height is a two-line value's.
  const CONFIRM_HEIGHT = 112

  function layOutHost(this: HTMLElement): DOMRect {
    if (confirmStep()) {
      const width = Math.min(parseFloat(this.style.width), parseFloat(this.style.maxWidth))
      const left = parseFloat(this.style.left) + bodyOffset
      return new DOMRect(left, parseFloat(this.style.top), width, CONFIRM_HEIGHT)
    }
    const notice = barRoot()?.querySelector('.icon') != null
    const maxWidth = parseFloat(this.style.maxWidth) || Infinity
    const textWidth = notice ? NOTICE_WIDTH : BUTTONS_WIDTH
    const lines = Math.max(1, Math.ceil(textWidth / maxWidth))
    const left = parseFloat(this.style.left) + bodyOffset
    const top = parseFloat(this.style.top)
    return new DOMRect(left, top, Math.min(textWidth, maxWidth), 14 + 16 * lines)
  }

  function noticeBox(): DOMRect {
    return layOutHost.call(bar()!)
  }

  async function raiseAt(rect: { left: number; top: number; bottom?: number }): Promise<void> {
    const { left, top, bottom = top + 20 } = rect
    spies.push(
      vi
        .spyOn(Range.prototype, 'getBoundingClientRect')
        .mockReturnValue(new DOMRect(left, top, 77, bottom - top))
    )
    selectParagraph()
    await mouseUp()
    vi.spyOn(bar()!, 'getBoundingClientRect').mockImplementation(layOutHost)
  }

  async function quote(): Promise<void> {
    actionResponse = { ok: true, detail: CUT_NOTICE, captured: true }
    await clickAction('quote')
    expect(barMessage()).toBe(CUT_NOTICE)
  }

  beforeEach(() => {
    windowWidth = 1280
    scrollbarWidth = 0
    bodyOffset = 0
    spies.push(
      vi.spyOn(window, 'innerWidth', 'get').mockImplementation(() => windowWidth),
      vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(800),
      vi
        .spyOn(document.documentElement, 'clientWidth', 'get')
        .mockImplementation(() => windowWidth - scrollbarWidth)
    )
  })

  afterEach(() => {
    spies.splice(0).forEach((spy) => spy.mockRestore())
  })

  it('moves the notice left near the right edge, level with the buttons', async () => {
    await raiseAt({ left: 1150, top: 100 })
    expect([bar()!.style.left, bar()!.style.top]).toEqual(['1060px', '64px'])

    await quote()

    expect(noticeBox()).toMatchObject({ right: 1280 - 8, top: 64, height: 30 })
  })

  it('leaves the notice where the buttons were when it fits there', async () => {
    await raiseAt({ left: 100, top: 100 })
    await quote()

    expect(noticeBox()).toMatchObject({ left: 100, top: 64, height: 30 })
  })

  it('keeps the notice clear of a scrollbar', async () => {
    scrollbarWidth = 17
    await raiseAt({ left: 1150, top: 100 })
    await quote()

    expect(noticeBox().right).toBe(1263 - 8)
  })

  it('keeps the notice in the window when the page offsets the body', async () => {
    bodyOffset = 290
    await raiseAt({ left: 700, top: 100 })
    await quote()

    expect(noticeBox().right).toBe(1280 - 8)
  })

  it('wraps the notice in a narrow window, away from the selection below it', async () => {
    windowWidth = 320
    await raiseAt({ left: 190, top: 300 })
    await quote()

    // Three lines, ending where the one-line bar ends.
    expect(noticeBox()).toMatchObject({ left: 8, right: 320 - 8, height: 62, bottom: 264 + 30 })
  })

  it('puts a wrapped notice below the selection when it does not fit above', async () => {
    windowWidth = 320
    await raiseAt({ left: 190, top: 40 })
    expect(bar()!.style.top).toBe('4px')

    await quote()

    expect(noticeBox()).toMatchObject({ height: 62, top: 60 + 8 })
  })

  it('wraps a notice already below the selection downwards', async () => {
    windowWidth = 320
    await raiseAt({ left: 190, top: 10 })
    expect(bar()!.style.top).toBe('38px')

    await quote()

    expect(noticeBox()).toMatchObject({ height: 62, top: 30 + 8 })
  })

  it('keeps a wrapped notice in the window when the selection leaves no room on either side', async () => {
    windowWidth = 320
    await raiseAt({ left: 20, top: 10, bottom: 760 })
    await quote()

    expect(noticeBox()).toMatchObject({ height: 62, bottom: 800 - 8 })
  })

  it('places the notice the same way when a capture stripped the bar meanwhile', async () => {
    await raiseAt({ left: 1150, top: 100 })
    dispatch({ type: 'PREPARE_FOR_CAPTURE' })
    releaseCaptureUiSuppression()
    vi.spyOn(bar()!, 'getBoundingClientRect').mockImplementation(layOutHost)
    await quote()

    expect(noticeBox()).toMatchObject({ right: 1280 - 8, top: 64 })
  })

  describe('and so does the confirm step before a Selector (#824)', () => {
    async function openStep(): Promise<void> {
      await clickAction('selector')
      expect(confirmStep()).not.toBeNull()
    }

    it('ends where the buttons ended, above the selection', async () => {
      await raiseAt({ left: 100, top: 300 })
      await openStep()

      expect(noticeBox()).toMatchObject({ left: 100, width: 296, bottom: 264 + 30 })
    })

    it('moves left near the right edge', async () => {
      await raiseAt({ left: 1150, top: 300 })
      await openStep()

      expect(noticeBox()).toMatchObject({ right: 1280 - 8, width: 296 })
    })

    it('narrows to a window narrower than it', async () => {
      windowWidth = 280
      await raiseAt({ left: 190, top: 300 })
      await openStep()

      expect(noticeBox()).toMatchObject({ left: 8, right: 280 - 8 })
    })

    it('goes below a selection near the top', async () => {
      await raiseAt({ left: 100, top: 60 })
      expect(bar()!.style.top).toBe('24px')
      await openStep()

      expect(noticeBox().top).toBe(80 + 8)
    })

    it('stays above a selection near the bottom', async () => {
      await raiseAt({ left: 100, top: 770 })
      await openStep()

      expect(noticeBox().bottom).toBe(734 + 30)
    })
  })

  describe('the second click of a double-click stays with the bar (#824)', () => {
    // The place in the window of the element that keeps the page from the click.
    function cover(): { element: Element; place: DOMRect } | null {
      const element = barRoot()?.querySelector<HTMLElement>('.cover')
      if (!element) return null
      const host = noticeBox()
      const { left, top, width, height } = element.style
      const place = new DOMRect(
        host.left + parseFloat(left),
        host.top + parseFloat(top),
        parseFloat(width),
        parseFloat(height)
      )
      return { element, place }
    }

    async function clickCover(): Promise<{ selectionKept: boolean }> {
      const { element } = cover()!
      const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true, composed: true })
      element.dispatchEvent(down)
      operatorMouseUp(element, { bubbles: true, composed: true })
      operatorClick(element)
      await flushTimers()
      return { selectionKept: down.defaultPrevented }
    }

    async function doubleClickOver(): Promise<void> {
      await new Promise((resolve) => setTimeout(resolve, 650))
    }

    it('covers the place of the buttons when the step opens on the other side', async () => {
      await raiseAt({ left: 100, top: 60 })
      const buttons = noticeBox()
      await clickAction('selector')
      const step = confirmStep()
      expect(noticeBox().top).toBeGreaterThan(buttons.bottom)
      // As JSON: toEqual takes any two of jsdom's DOMRects for equal.
      expect(cover()!.place.toJSON()).toEqual(buttons.toJSON())
      // Or a page rule that hides the overflow of every div would clip the cover away.
      expect(bar()!.style.overflow).toBe('visible')

      expect(await clickCover()).toEqual({ selectionKept: true })
      expect(step).not.toBeNull()
      expect(confirmStep()).toEqual(step)
      expect(actionRequests).toEqual([])

      await doubleClickOver()
      expect(cover()).toBeNull()
      expect(confirmStep()).toEqual(step)
    })

    it('covers the place of the step while the result shows, and keeps the result', async () => {
      await raiseAt({ left: 100, top: 300 })
      await clickAction('selector')
      const step = noticeBox()
      await clickAction('create')
      expect(barMessage()).toBe('Selector created')
      expect(cover()!.place.toJSON()).toEqual(step.toJSON())

      await clickCover()
      expect(barMessage()).toBe('Selector created')
      expect(actionRequests).toHaveLength(1)

      await doubleClickOver()
      expect(cover()).toBeNull()
      expect(barMessage()).toBe('Selector created')
    })

    describe('for 600 ms', () => {
      beforeEach(async () => {
        await raiseAt({ left: 100, top: 60 })
        vi.useFakeTimers()
      })

      afterEach(() => {
        vi.useRealTimers()
      })

      function clickNow(action: string): void {
        operatorClick(barRoot()!.querySelector(`[data-action="${action}"]`)!)
      }

      it('and no longer', async () => {
        clickNow('selector')

        await vi.advanceTimersByTimeAsync(599)
        expect(cover()).not.toBeNull()
        await vi.advanceTimersByTimeAsync(1)
        expect(cover()).toBeNull()
      })

      it('and not again when the answer comes later', async () => {
        clickNow('selector')
        await vi.advanceTimersByTimeAsync(600)
        let answer: (value: unknown) => void = () => {}
        actionResponse = new Promise((resolve) => {
          answer = resolve
        })
        clickNow('create')
        const covered = [cover() !== null]
        await vi.advanceTimersByTimeAsync(600)
        covered.push(cover() !== null)
        // Answered before anything can fail: a bar left busy would fail the tests after this one.
        answer({ ok: true, detail: 'Selector created', captured: false })
        await vi.advanceTimersByTimeAsync(0)

        expect(barMessage()).toBe('Selector created')
        expect([...covered, cover() !== null]).toEqual([true, false, false])
      })
    })
  })
})

// The page can select text and dispatch events, and the click tests grant it a button the closed
// root hides; none of that may stand in for the operator.
describe('page script cannot act for the operator (#992)', () => {
  it('cannot raise the bar with a synthesised mouseup', async () => {
    selectParagraph()
    document.dispatchEvent(new MouseEvent('mouseup'))
    await flushTimers()

    expect(bar()).toBeNull()
    expect(sendMessageMock).not.toHaveBeenCalled()
  })

  it('gets no handle on the buttons from the host', async () => {
    selectParagraph()
    await mouseUp()

    expect(barButtons()).toHaveLength(3)
    expect(bar()!.shadowRoot).toBeNull()
  })

  it.each(['selector', 'tag', 'quote'])(
    'cannot run %s by clicking a raised bar',
    async (action) => {
      selectParagraph()
      await mouseUp()

      barRoot()!.querySelector<HTMLButtonElement>(`[data-action="${action}"]`)!.click()
      expect(barRoot()?.querySelector('.spinner')).toBeNull()
      await flushTimers()

      expect(actionRequests).toEqual([])
      expect(barButtons().map((b) => b.dataset.action)).toEqual(['selector', 'tag', 'quote'])
    }
  )

  it.each(['create', 'cancel'])('cannot click %s in the confirm step (#824)', async (action) => {
    await openConfirmStep()

    barRoot()!.querySelector<HTMLButtonElement>(`[data-action="${action}"]`)!.click()
    await flushTimers()

    expect(actionRequests).toEqual([])
    expect(confirmStep()).not.toBeNull()
  })
})

describe('capture suppression round trip (#386)', () => {
  it('strip removes the bar, the latch blocks re-raising, release restores it', async () => {
    const baseline = document.documentElement.outerHTML
    selectParagraph()
    await mouseUp()
    expect(bar()).not.toBeNull()

    // The strip: what saveAsMHTML would serialise is the pre-injection page
    const responses = dispatch({ type: 'PREPARE_FOR_CAPTURE' })
    expect(responses).toContainEqual({ ok: true })
    expect(bar()).toBeNull()
    expect(document.documentElement.outerHTML).toBe(baseline)
    expect(isCaptureUiSuppressed()).toBe(true)

    // The latch: a mouseup mid-capture must not put the bar back between the
    // strip and the frames
    selectParagraph()
    await mouseUp()
    expect(bar()).toBeNull()

    // The release: the background's restore effect says the bracket closed
    dispatch({ type: 'RELEASE_CAPTURE_UI' })
    expect(isCaptureUiSuppressed()).toBe(false)
    expect(bar()).not.toBeNull()
  })

  it('blocks a raise whose state query was in flight when the strip landed', async () => {
    let resolveState: (value: unknown) => void = () => {}
    stateResponse = new Promise((resolve) => {
      resolveState = resolve
    })
    selectParagraph()
    operatorMouseUp()
    await new Promise((resolve) => setTimeout(resolve, 0))

    // The bracket opens while the bar is still waiting for GET_STATE
    dispatch({ type: 'PREPARE_FOR_CAPTURE' })
    resolveState({ connected: true, activeCaseId: 'case-1' })
    await flushTimers()

    expect(bar()).toBeNull()

    dispatch({ type: 'RELEASE_CAPTURE_UI' })
  })

  it('restores the bar on the failure path, still showing the error', async () => {
    selectParagraph()
    await mouseUp()

    let rejectAction: (value: unknown) => void = () => {}
    actionResponse = new Promise((resolve) => {
      rejectAction = resolve
    })
    const clicked = clickAction('tag')
    await Promise.resolve()

    // The auto-capture's own bracket strips the in-flight bar
    dispatch({ type: 'PREPARE_FOR_CAPTURE' })
    expect(bar()).toBeNull()

    // The failed capture's restore path releases the latch first...
    dispatch({ type: 'RELEASE_CAPTURE_UI' })
    expect(barRoot()?.querySelector('.spinner')).not.toBeNull()

    // ...and the refusal then lands in the restored bar
    rejectAction({ ok: false, error: 'Capture failed' } satisfies SelectionActionResponse)
    await clicked
    expect(barMessage()).toBe('Capture failed')
  })

  it('re-arms the auto-hide of a restored result chip', async () => {
    selectParagraph()
    await mouseUp()
    actionResponse = { ok: true, detail: 'Selector created', captured: false }
    await clickAction('selector')
    await clickAction('create')
    expect(barMessage()).toBe('Selector created')

    // The strip clears the pending auto-hide along with the host; the restored
    // chip must not persist forever
    vi.useFakeTimers()
    try {
      dispatch({ type: 'PREPARE_FOR_CAPTURE' })
      expect(bar()).toBeNull()
      dispatch({ type: 'RELEASE_CAPTURE_UI' })
      expect(barMessage()).toBe('Selector created')

      vi.advanceTimersByTime(3000)
      expect(bar()).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not restore a ready bar whose selection collapsed during the capture', async () => {
    selectParagraph()
    await mouseUp()
    expect(bar()).not.toBeNull()

    dispatch({ type: 'PREPARE_FOR_CAPTURE' })
    expect(bar()).toBeNull()

    // The operator clicked elsewhere while the latch was up: the retained
    // ready state is an offer against text no longer selected, and restoring
    // it would invite an action on it. A click leaves a caret, not an empty
    // selection: the strip already emptied it (#993).
    const p = document.querySelector('p')!
    window.getSelection()!.collapse(p.firstChild, 3)
    dispatch({ type: 'RELEASE_CAPTURE_UI' })
    expect(bar()).toBeNull()
    expect(window.getSelection()!.isCollapsed).toBe(true)
  })

  it('does not restore a ready bar whose selection was replaced during the capture', async () => {
    setPageHtml(
      '<main><p>Report abuse to evil@example.com immediately.</p>' +
        '<p id="second">A different passage entirely.</p></main>'
    )
    selectParagraph()
    await mouseUp()
    expect(bar()).not.toBeNull()

    dispatch({ type: 'PREPARE_FOR_CAPTURE' })
    const range = document.createRange()
    range.selectNodeContents(document.getElementById('second')!)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)

    // Dropped, not adopted: the release restores nothing, and the mouseup
    // that produced the new selection runs its own pass.
    dispatch({ type: 'RELEASE_CAPTURE_UI' })
    expect(bar()).toBeNull()
    // The held passage is not put back over the operator's newer selection.
    expect(window.getSelection()!.toString()).toBe('A different passage entirely.')
  })

  describe('with the confirm step open (#824)', () => {
    const TWO_PASSAGES =
      '<main><p>Report abuse to evil@example.com immediately.</p>' +
      '<p id="second">A different passage entirely.</p></main>'

    it('is out of the page for the capture, and comes back as it was', async () => {
      const baseline = document.documentElement.outerHTML
      await openConfirmStep()
      const step = confirmStep()
      expect(step).not.toBeNull()

      expect(dispatch({ type: 'PREPARE_FOR_CAPTURE' })).toContainEqual({ ok: true })
      expect(document.documentElement.outerHTML).toBe(baseline)

      dispatch({ type: 'RELEASE_CAPTURE_UI' })
      expect(confirmStep()).toEqual(step)
      await clickAction('create')
      expect(actionRequests.map((r) => r.text)).toEqual([step!.value])
    })

    it('does not come back once the selection collapsed', async () => {
      await openConfirmStep()
      expect(confirmStep()).not.toBeNull()

      dispatch({ type: 'PREPARE_FOR_CAPTURE' })
      window.getSelection()!.collapse(document.querySelector('p')!.firstChild, 3)
      dispatch({ type: 'RELEASE_CAPTURE_UI' })

      expect(bar()).toBeNull()
    })

    it('does not come back once the selection was replaced', async () => {
      setPageHtml(TWO_PASSAGES)
      await openConfirmStep()
      expect(confirmStep()).not.toBeNull()

      dispatch({ type: 'PREPARE_FOR_CAPTURE' })
      window.getSelection()!.selectAllChildren(document.getElementById('second')!)
      dispatch({ type: 'RELEASE_CAPTURE_UI' })

      expect(bar()).toBeNull()
      expect(window.getSelection()!.toString()).toBe('A different passage entirely.')
    })
  })

  it('a restored ready bar quotes the line breaks of the selection it comes back to (#1003)', async () => {
    setPageHtml(
      '<main><p>Acme Holdings Ltd\n12 Harbour Road</p>' +
        '<p id="second">Acme Holdings Ltd 12   Harbour\nRoad</p></main>'
    )
    selectParagraph()
    await mouseUp()
    expect(bar()).not.toBeNull()

    dispatch({ type: 'PREPARE_FOR_CAPTURE' })
    const range = document.createRange()
    range.selectNodeContents(document.getElementById('second')!)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)

    // Same collapsed passage, so the offer survives the capture
    dispatch({ type: 'RELEASE_CAPTURE_UI' })
    expect(bar()).not.toBeNull()

    await clickAction('quote')
    expect(actionRequests).toEqual([
      {
        action: 'quote',
        text: 'Acme Holdings Ltd 12 Harbour Road',
        rawText: 'Acme Holdings Ltd 12   Harbour\nRoad'
      }
    ])
  })

  it('is removed by the orphaned-content-script fallback strip', async () => {
    selectParagraph()
    await mouseUp()
    expect(bar()).not.toBeNull()

    removeInjectedBirdbrainUi()
    expect(bar()).toBeNull()
  })

  it('Escape dismisses the bar', async () => {
    selectParagraph()
    await mouseUp()
    expect(bar()).not.toBeNull()

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    expect(bar()).toBeNull()
  })
})

// The native highlight is painted over page content, so a selection left in
// place is in every frame of the capture (#993). It is held for the bracket
// and put back on release, like the bar.
describe("the operator's selection stays out of the frames (#993)", () => {
  // The release loop logs and swallows a listener that throws, which would also skip the bar.
  const RELEASE_FAILED = '[Birdbrain] Suppression release listener failed:'

  function selectionEnds(): [Node | null, number, Node | null, number] {
    const { anchorNode, anchorOffset, focusNode, focusOffset } = window.getSelection()!
    return [anchorNode, anchorOffset, focusNode, focusOffset]
  }

  it('collapses the selection for the strip and puts the same passage back on release', async () => {
    selectParagraph()
    await mouseUp()
    const before = selectionEnds()

    dispatch({ type: 'PREPARE_FOR_CAPTURE' })
    expect(window.getSelection()!.rangeCount).toBe(0)

    dispatch({ type: 'RELEASE_CAPTURE_UI' })
    expect(selectionEnds()).toEqual(before)
    expect(window.getSelection()!.toString()).toBe('Report abuse to evil@example.com immediately.')
    // Restored before the stale-selection check, so the offer comes back.
    expect(bar()).not.toBeNull()
  })

  // Without composed ranges, getRangeAt reports a shadow-crossing selection as collapsed, so a
  // caret cannot be told from one, and both are cleared.
  it('clears even a collapsed selection where composed ranges are unavailable', () => {
    expect('getComposedRanges' in Selection.prototype).toBe(false)
    const text = document.querySelector('p')!.firstChild!
    window.getSelection()!.collapse(text, 5)

    dispatch({ type: 'PREPARE_FOR_CAPTURE' })
    expect(window.getSelection()!.rangeCount).toBe(0)
    dispatch({ type: 'RELEASE_CAPTURE_UI' })

    expect(selectionEnds()).toEqual([text, 5, text, 5])
  })

  it('keeps a backward selection backward where the selection reports no direction', async () => {
    // jsdom has no Selection.direction, so this is the anchor comparison's branch.
    expect('direction' in Selection.prototype).toBe(false)
    const text = document.querySelector('p')!.firstChild!
    window.getSelection()!.setBaseAndExtent(text, 30, text, 7)
    await mouseUp()

    dispatch({ type: 'PREPARE_FOR_CAPTURE' })
    expect(window.getSelection()!.rangeCount).toBe(0)
    dispatch({ type: 'RELEASE_CAPTURE_UI' })

    expect(selectionEnds()).toEqual([text, 30, text, 7])
  })

  describe('where the selection reports its direction, as Chromium does', () => {
    let direction = 'none'

    beforeEach(() => {
      Object.defineProperty(Selection.prototype, 'direction', {
        configurable: true,
        get: () => direction
      })
    })

    afterEach(() => {
      Reflect.deleteProperty(Selection.prototype, 'direction')
    })

    it.each([
      ['backward', [30, 7]],
      ['forward', [7, 30]]
    ])('keeps a %s selection that way', (reported, [anchor, focus]) => {
      direction = reported
      const text = document.querySelector('p')!.firstChild!
      window.getSelection()!.setBaseAndExtent(text, anchor, text, focus)

      dispatch({ type: 'PREPARE_FOR_CAPTURE' })
      expect(window.getSelection()!.rangeCount).toBe(0)
      dispatch({ type: 'RELEASE_CAPTURE_UI' })

      expect(selectionEnds()).toEqual([text, anchor, text, focus])
    })

    // The anchor is retargeted out of a shadow tree the composed start can sit in, so comparing
    // the two would call such a forward selection backward: the reported direction decides.
    it.each([
      ['backward', [7, 30], [30, 7]],
      ['forward', [30, 7], [7, 30]]
    ])(
      'puts a %s selection back that way, whatever the anchor suggests',
      (reported, [anchor, focus], restored) => {
        direction = reported
        const text = document.querySelector('p')!.firstChild!
        window.getSelection()!.setBaseAndExtent(text, anchor, text, focus)

        dispatch({ type: 'PREPARE_FOR_CAPTURE' })
        dispatch({ type: 'RELEASE_CAPTURE_UI' })

        expect(selectionEnds()).toEqual([text, restored[0], text, restored[1]])
      }
    )
  })

  it('stays collapsed through every per-frame strip, and the passage still takes a second action', async () => {
    selectParagraph()
    await mouseUp()
    let resolveAction: (value: unknown) => void = () => {}
    actionResponse = new Promise((resolve) => {
      resolveAction = resolve
    })
    const clicked = clickAction('tag')
    await Promise.resolve()

    // The auto-capture's bracket strips once, then again before each slice;
    // a later strip sees the empty selection and must keep what the first held.
    dispatch({ type: 'PREPARE_FOR_CAPTURE' })
    dispatch({ type: 'PREPARE_FOR_CAPTURE' })
    expect(window.getSelection()!.rangeCount).toBe(0)
    dispatch({ type: 'PREPARE_FOR_CAPTURE' })
    expect(window.getSelection()!.rangeCount).toBe(0)

    dispatch({ type: 'RELEASE_CAPTURE_UI' })
    resolveAction({ ok: true, detail: 'Page tagged', captured: true })
    await clicked
    expect(window.getSelection()!.toString()).toBe('Report abuse to evil@example.com immediately.')

    await mouseUp()
    await clickAction('quote')
    expect(actionRequests.map((r) => [r.action, r.text])).toEqual([
      ['tag', 'Report abuse to evil@example.com immediately.'],
      ['quote', 'Report abuse to evil@example.com immediately.']
    ])
  })

  it('puts back a selection the bar never offered on', async () => {
    // Below the actionable minimum: no bar, but the highlight still paints.
    setPageHtml('<main><p>ab</p></main>')
    selectParagraph()
    await mouseUp()
    expect(bar()).toBeNull()

    dispatch({ type: 'PREPARE_FOR_CAPTURE' })
    expect(window.getSelection()!.rangeCount).toBe(0)
    dispatch({ type: 'RELEASE_CAPTURE_UI' })
    expect(window.getSelection()!.toString()).toBe('ab')
  })

  it('leaves the page without a selection when there was none, and still puts the bar back', async () => {
    selectParagraph()
    await mouseUp()
    await clickAction('selector')
    await clickAction('create')
    clearSelection()
    const warn = vi.spyOn(console, 'warn')

    try {
      // A strip that threw on the empty selection would answer a failed teardown, and the
      // background would then run the fallback strip for every page with nothing selected.
      expect(dispatch({ type: 'PREPARE_FOR_CAPTURE' })).toEqual([{ ok: true }])
      dispatch({ type: 'RELEASE_CAPTURE_UI' })

      expect(window.getSelection()!.rangeCount).toBe(0)
      expect(barMessage()).toBe('Selector created')
      expect(warn).not.toHaveBeenCalledWith(RELEASE_FAILED, expect.anything())
    } finally {
      warn.mockRestore()
    }
  })

  it('holds the selection the operator made mid-capture, not the earlier one', async () => {
    setPageHtml(
      '<main><p>Report abuse to evil@example.com immediately.</p>' +
        '<p id="second">A different passage entirely.</p></main>'
    )
    selectParagraph()
    dispatch({ type: 'PREPARE_FOR_CAPTURE' })
    const range = document.createRange()
    range.selectNodeContents(document.getElementById('second')!)
    window.getSelection()!.addRange(range)

    // The next slice's strip takes the new selection out of the frame too.
    dispatch({ type: 'PREPARE_FOR_CAPTURE' })
    expect(window.getSelection()!.rangeCount).toBe(0)
    dispatch({ type: 'RELEASE_CAPTURE_UI' })
    expect(window.getSelection()!.toString()).toBe('A different passage entirely.')
  })

  it('is collapsed by the orphaned-content-script fallback strip', () => {
    selectParagraph()
    removeInjectedBirdbrainUi()
    expect(window.getSelection()!.rangeCount).toBe(0)
  })

  // The background also runs the fallback strip after a live script reports a failed teardown,
  // and that script still gets the release. The hold has emptied the selection by then, so the
  // strip's own clear is seen here against a selection the page put back in between.
  it('puts the held selection back when the fallback strip ran after the hold', () => {
    setPageHtml(
      '<main><p>Report abuse to evil@example.com immediately.</p>' +
        '<p id="second">A different passage entirely.</p></main>'
    )
    selectParagraph()
    const before = selectionEnds()

    dispatch({ type: 'PREPARE_FOR_CAPTURE' })
    window.getSelection()!.selectAllChildren(document.getElementById('second')!)
    removeInjectedBirdbrainUi()
    expect(window.getSelection()!.rangeCount).toBe(0)
    dispatch({ type: 'RELEASE_CAPTURE_UI' })

    expect(selectionEnds()).toEqual(before)
  })

  // Chromium focuses the editable area of a selection a script sets, which jsdom does not model:
  // these tests pin when the selection is put back. The focus itself was checked by hand in
  // Chromium, with the results in the description of pull request 2195 and no script committed.
  // jsdom also collapses the selection when a button takes the focus, so the focus moves first.
  describe('in an editable area (#2188)', () => {
    const EDITOR_HTML =
      '<main><h2>Thread title</h2><div id="editor" tabindex="0">Draft <b>reply</b> text' +
      '<button id="inner">Send</button></div><p>Page text here.</p>' +
      '<button id="outside">Capture</button></main>'

    // jsdom has no isContentEditable: the editor and what it holds report true, as in Chromium.
    function makeEditable(editor: HTMLElement, except: HTMLElement[] = []): void {
      for (const element of [editor, ...editor.querySelectorAll<HTMLElement>('*')]) {
        const value = !except.includes(element)
        Object.defineProperty(element, 'isContentEditable', { value, configurable: true })
      }
    }

    // Ends inside the text, as a double click or a drag leaves them.
    function selectWord(): void {
      const text = document.querySelector('b')!.firstChild!
      window.getSelection()!.setBaseAndExtent(text, 0, text, 5)
    }

    // A release listener that throws is logged and swallowed, and would also set no selection.
    function release(): void {
      const warn = vi.spyOn(console, 'warn')
      try {
        dispatch({ type: 'RELEASE_CAPTURE_UI' })
        expect(warn).not.toHaveBeenCalledWith(RELEASE_FAILED, expect.anything())
      } finally {
        warn.mockRestore()
      }
    }

    function captureRoundTrip(): void {
      dispatch({ type: 'PREPARE_FOR_CAPTURE' })
      expect(window.getSelection()!.rangeCount).toBe(0)
      release()
    }

    it('puts the selection back while the editable area has the focus', () => {
      setPageHtml(EDITOR_HTML)
      const editor = document.getElementById('editor')!
      makeEditable(editor)
      editor.focus()
      selectWord()

      captureRoundTrip()
      expect(window.getSelection()!.toString()).toBe('reply')
    })

    it('leaves the area without a selection when the focus is on a button outside it', () => {
      setPageHtml(EDITOR_HTML)
      makeEditable(document.getElementById('editor')!)
      document.getElementById('outside')!.focus()
      selectWord()

      captureRoundTrip()
      expect(window.getSelection()!.rangeCount).toBe(0)
    })

    it('does not raise the bar again for a selection it left out', async () => {
      setPageHtml(EDITOR_HTML)
      makeEditable(document.getElementById('editor')!)
      document.getElementById('outside')!.focus()
      document.querySelector('p')!.textContent = 'reply'
      selectParagraph()
      await mouseUp()
      expect(bar()).not.toBeNull()
      selectWord()

      captureRoundTrip()
      expect(bar()).toBeNull()
    })

    // Chromium moves the focus only in the frame that has it. The page's focused element is then
    // the element that holds the embedded document, which jsdom does not report for all of them.
    describe('with the focus in an embedded document', () => {
      function roundTripFocusedOn(holder: HTMLElement): string {
        document.body.append(holder)
        const active = vi.spyOn(document, 'activeElement', 'get').mockReturnValue(holder)
        try {
          selectWord()
          captureRoundTrip()
          return window.getSelection()!.toString()
        } finally {
          active.mockRestore()
        }
      }

      beforeEach(() => {
        setPageHtml(EDITOR_HTML)
        makeEditable(document.getElementById('editor')!)
      })

      it.each(['iframe', 'frame'])('puts the selection back for an %s', (tag) => {
        expect(roundTripFocusedOn(document.createElement(tag))).toBe('reply')
      })

      it('puts the selection back for an object that holds a document', () => {
        const holder = document.createElement('object')
        Object.defineProperty(holder, 'contentWindow', { value: window })
        expect(roundTripFocusedOn(holder)).toBe('reply')
      })

      it('leaves the area without a selection for a focused object that holds none', () => {
        const holder = document.createElement('object')
        Object.defineProperty(holder, 'contentWindow', { value: null })
        expect(roundTripFocusedOn(holder)).toBe('')
      })
    })

    // jsdom keeps no selection inside a shadow tree: the composed range stands in for what
    // Chromium reports, and the call that would set the selection is what is checked.
    describe('in a web component', () => {
      let word: Text
      let inside: HTMLElement

      beforeEach(() => {
        setPageHtml(EDITOR_HTML + '<section id="component"></section>')
        const component = document.getElementById('component')!
        const root = component.attachShadow({ mode: 'open' })
        root.innerHTML = '<div id="inside" tabindex="0">Shadow <i>draft</i></div>'
        inside = root.getElementById('inside')!
        word = root.querySelector('i')!.firstChild as Text
        makeEditable(inside)
        Object.defineProperty(Selection.prototype, 'getComposedRanges', {
          configurable: true,
          value: () => [
            new StaticRange({
              startContainer: word,
              startOffset: 0,
              endContainer: word,
              endOffset: 5
            })
          ]
        })
      })

      afterEach(() => {
        delete (Selection.prototype as Partial<Selection>).getComposedRanges
      })

      function selectionsSetOnRelease(): unknown[][] {
        window.getSelection()!.collapse(document.getElementById('component'), 0)
        dispatch({ type: 'PREPARE_FOR_CAPTURE' })
        expect(window.getSelection()!.rangeCount).toBe(0)
        const set = vi.spyOn(Selection.prototype, 'setBaseAndExtent')
        try {
          release()
          return set.mock.calls
        } finally {
          set.mockRestore()
        }
      }

      it('leaves its editable area without a selection when the focus is outside it', () => {
        document.getElementById('outside')!.focus()
        expect(selectionsSetOnRelease()).toEqual([])
      })

      it('puts the selection back while its editable area has the focus', () => {
        inside.focus()
        // The stand-in's anchor is outside the range, which reads as a backward selection.
        expect(selectionsSetOnRelease()).toEqual([[word, 5, word, 0]])
      })
    })

    // An editable element inside a part that cannot be edited is an area of its own.
    it('leaves a nested area without a selection while the focus is on the area around it', () => {
      setPageHtml(
        '<main><div id="editor" tabindex="0">Draft <span id="fixed">' +
          '<span id="island" tabindex="0">Caption <b>reply</b></span></span></div></main>'
      )
      const editor = document.getElementById('editor')!
      makeEditable(editor, [document.getElementById('fixed')!])
      editor.focus()
      selectWord()

      captureRoundTrip()
      expect(window.getSelection()!.rangeCount).toBe(0)
    })

    it('leaves the area without a selection when the focus is on a button inside it', () => {
      setPageHtml(EDITOR_HTML)
      const inner = document.getElementById('inner')!
      makeEditable(document.getElementById('editor')!, [inner])
      inner.focus()
      selectWord()

      captureRoundTrip()
      expect(window.getSelection()!.rangeCount).toBe(0)
    })

    it('leaves it without a selection that starts in the area and ends in page text', () => {
      setPageHtml(EDITOR_HTML)
      makeEditable(document.getElementById('editor')!)
      document.getElementById('outside')!.focus()
      const text = document.querySelector('p')!.firstChild!
      window.getSelection()!.setBaseAndExtent(document.querySelector('b')!.firstChild!, 2, text, 4)

      captureRoundTrip()
      expect(window.getSelection()!.rangeCount).toBe(0)
    })

    // Chromium keeps the focus for this one and cuts the selection off at the area's edge. The
    // rule is the same for both ends, so no selection is set that reaches into the area.
    it('leaves it without a selection that starts in page text and ends in the area', () => {
      setPageHtml(EDITOR_HTML)
      makeEditable(document.getElementById('editor')!)
      document.getElementById('outside')!.focus()
      const title = document.querySelector('h2')!.firstChild!
      window.getSelection()!.setBaseAndExtent(title, 7, document.querySelector('b')!.firstChild!, 3)

      captureRoundTrip()
      expect(window.getSelection()!.rangeCount).toBe(0)
    })

    it('puts back a selection in page text beside the area, with the focus on a button', () => {
      setPageHtml(EDITOR_HTML)
      makeEditable(document.getElementById('editor')!)
      document.getElementById('outside')!.focus()
      const text = document.querySelector('p')!.firstChild!
      window.getSelection()!.setBaseAndExtent(text, 0, text, 9)

      captureRoundTrip()
      expect(window.getSelection()!.toString()).toBe('Page text')
    })

    it('puts the selection back in a page that is editable as a whole, focused on its body', () => {
      setPageHtml(EDITOR_HTML)
      // Design mode: every element reports editable, the root element included.
      makeEditable(document.documentElement)
      try {
        selectWord()
        expect(document.activeElement).toBe(document.body)

        captureRoundTrip()
        expect(window.getSelection()!.toString()).toBe('reply')
      } finally {
        for (const element of [document.documentElement, document.head, document.body]) {
          delete (element as { isContentEditable?: boolean }).isContentEditable
        }
      }
    })
  })

  // Wired the way background.ts wires it: suppress strips the page, and restore sends the release
  // only once no capture on the tab is collecting frames.
  describe("through the background's capture bracket", () => {
    function bracket() {
      const suppression = createCaptureSuppression({
        suppress: async () => {
          dispatch({ type: 'PREPARE_FOR_CAPTURE' })
        },
        restore: async (tabId) => {
          if (!suppression.isCollectingFrames(tabId)) dispatch({ type: 'RELEASE_CAPTURE_UI' })
        }
      })
      return suppression
    }

    const PASSAGE = 'Report abuse to evil@example.com immediately.'

    it('holds the selection until the last concurrent capture has its frames, then puts it back', async () => {
      selectParagraph()
      const suppression = bracket()
      let resolveFirst: () => void = () => {}
      let resolveSecond: () => void = () => {}
      const first = new Promise<void>((resolve) => {
        resolveFirst = resolve
      })
      const second = new Promise<void>((resolve) => {
        resolveSecond = resolve
      })

      const captureA = suppression.withSuppression(1, async ({ collectFrames }) => {
        await collectFrames(() => first)
      })
      const captureB = suppression.withSuppression(1, async ({ collectFrames }) => {
        await collectFrames(() => second)
      })

      resolveFirst()
      await captureA
      expect(window.getSelection()!.rangeCount).toBe(0)
      expect(isCaptureUiSuppressed()).toBe(true)

      resolveSecond()
      await captureB
      expect(window.getSelection()!.toString()).toBe(PASSAGE)
      expect(isCaptureUiSuppressed()).toBe(false)
    })

    it('puts the selection back when the capture throws mid-frame', async () => {
      selectParagraph()
      const boom = new Error('captureVisibleTab failed')
      let duringFrame = -1

      await expect(
        bracket().withSuppression(1, async ({ collectFrames }) => {
          await collectFrames(async () => {
            duringFrame = window.getSelection()!.rangeCount
            throw boom
          })
        })
      ).rejects.toBe(boom)

      expect(duringFrame).toBe(0)
      expect(window.getSelection()!.toString()).toBe(PASSAGE)
    })

    it('puts a selection in an embedded frame back when the capture throws mid-frame', async () => {
      const frame = document.body.appendChild(document.createElement('iframe'))
      const inner = frame.contentDocument!
      inner.body.innerHTML = '<p>Framed passage</p>'
      inner.getSelection()!.selectAllChildren(inner.querySelector('p')!)
      const boom = new Error('captureVisibleTab failed')
      let duringFrame = -1

      await expect(
        bracket().withSuppression(1, async ({ collectFrames }) => {
          await collectFrames(async () => {
            duringFrame = inner.getSelection()!.rangeCount
            throw boom
          })
        })
      ).rejects.toBe(boom)

      expect(duringFrame).toBe(0)
      expect(inner.getSelection()!.toString()).toBe('Framed passage')
    })
  })

  // A text field's selection is its own: in Chromium the document's reports a caret beside the
  // field, and removeAllRanges would drop the field's selection with nothing to put back.
  describe('in a focused text field', () => {
    function fieldEnds(field: HTMLInputElement | HTMLTextAreaElement): unknown[] {
      const { selectionStart, selectionEnd, selectionDirection } = field
      return [selectionStart, selectionEnd, selectionDirection]
    }

    function focusedInput(): HTMLInputElement {
      setPageHtml(`${PAGE_HTML}<input value="Hello wide world">`)
      const input = document.querySelector('input')!
      input.focus()
      input.setSelectionRange(2, 6, 'backward')
      // jsdom keeps a field's selection apart from the document's. Chromium reports a focused
      // field's caret or selection to the document as a point just before the field, through
      // every click, key and selection the operator makes in it.
      const parent = input.parentNode!
      window.getSelection()!.collapse(parent, Array.from(parent.childNodes).indexOf(input))
      return input
    }

    it('collapses the field for every strip and puts its selection back, still focused', () => {
      const input = focusedInput()

      dispatch({ type: 'PREPARE_FOR_CAPTURE' })
      dispatch({ type: 'PREPARE_FOR_CAPTURE' })
      expect(fieldEnds(input).slice(0, 2)).toEqual([6, 6])
      expect(document.activeElement).toBe(input)
      dispatch({ type: 'RELEASE_CAPTURE_UI' })

      expect(fieldEnds(input)).toEqual([2, 6, 'backward'])
      expect(document.activeElement).toBe(input)
    })

    // The last two start or end on the caret the strip left, as shift and an arrow key would.
    it.each([
      [0, 5],
      [3, 6],
      [6, 9]
    ])(
      'keeps a selection the operator made in the field during the capture (%i to %i)',
      (start, end) => {
        const input = focusedInput()

        dispatch({ type: 'PREPARE_FOR_CAPTURE' })
        input.setSelectionRange(start, end)
        dispatch({ type: 'RELEASE_CAPTURE_UI' })

        expect(fieldEnds(input).slice(0, 2)).toEqual([start, end])
      }
    )

    it('keeps a caret the operator moved in the field during the capture', () => {
      const input = focusedInput()

      dispatch({ type: 'PREPARE_FOR_CAPTURE' })
      // A click elsewhere in the field: still collapsed, but not where the strip left it.
      input.setSelectionRange(11, 11)
      dispatch({ type: 'PREPARE_FOR_CAPTURE' })
      dispatch({ type: 'RELEASE_CAPTURE_UI' })

      expect(fieldEnds(input).slice(0, 2)).toEqual([11, 11])
    })

    it('keeps the caret after text the operator typed in the field during the capture', () => {
      const input = focusedInput()

      dispatch({ type: 'PREPARE_FOR_CAPTURE' })
      input.setRangeText('!!', 6, 6, 'end')
      dispatch({ type: 'RELEASE_CAPTURE_UI' })

      expect(input.value).toBe('Hello !!wide world')
      expect(fieldEnds(input).slice(0, 2)).toEqual([8, 8])
    })

    it('selects nothing in a field whose text changed under a caret that did not move', () => {
      const input = focusedInput()

      dispatch({ type: 'PREPARE_FOR_CAPTURE' })
      // One character deleted and one typed: the caret is back where the strip left it, and the
      // held offsets now name other text.
      input.setRangeText('X', 5, 6, 'end')
      dispatch({ type: 'RELEASE_CAPTURE_UI' })

      expect(input.value).toBe('HelloXwide world')
      expect(fieldEnds(input).slice(0, 2)).toEqual([6, 6])
    })

    // The background runs the fallback strip after a live script reports a failed teardown. Its
    // clear empties the document's selection, and in Chromium that drops the focused field's own
    // selection to its start, which jsdom does not do, so the test sets it.
    it("puts the field's selection back when the fallback strip ran after the hold", () => {
      const input = focusedInput()

      dispatch({ type: 'PREPARE_FOR_CAPTURE' })
      removeInjectedBirdbrainUi()
      expect(window.getSelection()!.rangeCount).toBe(0)
      input.setSelectionRange(0, 0)
      dispatch({ type: 'RELEASE_CAPTURE_UI' })

      expect(fieldEnds(input)).toEqual([2, 6, 'backward'])
      expect(document.activeElement).toBe(input)
    })

    // An emptied document selection says nothing about a field the operator has left since.
    it('keeps a selection made in the field and then left, when the selection is emptied', () => {
      const input = focusedInput()

      dispatch({ type: 'PREPARE_FOR_CAPTURE' })
      input.setSelectionRange(0, 3)
      input.blur()
      window.getSelection()!.removeAllRanges()
      dispatch({ type: 'RELEASE_CAPTURE_UI' })

      expect(fieldEnds(input).slice(0, 2)).toEqual([0, 3])
    })

    // A page can change a held input's type during the capture. A number input takes no offsets,
    // so setSelectionRange would throw out of the release listener and the bar would stay away.
    it('puts nothing back into an input the page turned into one that takes no offsets', async () => {
      selectParagraph()
      await mouseUp()
      await clickAction('tag')
      expect(barMessage()).not.toBe('')
      const input = document.createElement('input')
      input.value = '1234567890'
      document.body.append(input)
      input.focus()
      input.setSelectionRange(2, 6, 'backward')
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

      try {
        dispatch({ type: 'PREPARE_FOR_CAPTURE' })
        input.type = 'number'
        expect(input.value).toBe('1234567890')
        expect(input.selectionStart).toBeNull()
        dispatch({ type: 'RELEASE_CAPTURE_UI' })

        expect(warn).not.toHaveBeenCalledWith(RELEASE_FAILED, expect.anything())
        expect(bar()).not.toBeNull()
      } finally {
        warn.mockRestore()
      }
    })

    it('finds the field inside a web component', () => {
      setPageHtml(`${PAGE_HTML}<div id="host"></div>`)
      const host = document.getElementById('host')!
      host.attachShadow({ mode: 'open' }).innerHTML = '<textarea>Hello wide world</textarea>'
      const textarea = host.shadowRoot!.querySelector('textarea')!
      textarea.focus()
      textarea.setSelectionRange(1, 4)
      expect(document.activeElement).toBe(host)

      dispatch({ type: 'PREPARE_FOR_CAPTURE' })
      expect(fieldEnds(textarea).slice(0, 2)).toEqual([4, 4])
      dispatch({ type: 'RELEASE_CAPTURE_UI' })

      expect(fieldEnds(textarea).slice(0, 2)).toEqual([1, 4])
    })

    it('treats a focused input with no text selection as no field', () => {
      setPageHtml(`${PAGE_HTML}<input type="checkbox">`)
      document.querySelector('input')!.focus()
      selectParagraph()

      dispatch({ type: 'PREPARE_FOR_CAPTURE' })
      expect(window.getSelection()!.rangeCount).toBe(0)
      dispatch({ type: 'RELEASE_CAPTURE_UI' })

      expect(window.getSelection()!.toString()).toBe(
        'Report abuse to evil@example.com immediately.'
      )
    })
  })

  // Chromium keeps a text control's caret and selection to itself. The document reports either as
  // a point just before the control, or before the web component that holds it, with a composed
  // range that spans the control, and jsdom models none of it. These tests stand in what
  // Chromium 154 did in the review rounds' probes: the selected text and its direction, and a
  // character-wise move or extend, which acts inside the control. collapseToStart and
  // collapseToEnd act on the point the document reports once anything has read it, which takes
  // the caret out of the control, so the stand-in throws when either is called there. The capture's
  // teardown catches that throw, so only a test that reads the selection afterwards fails. An
  // email, number or date input reports no selection offsets besides, so nothing else reaches in.
  describe('in a text control, as Chromium reports its caret and selection', () => {
    const VALUES = {
      email: 'someone@example.com',
      number: '1234567890',
      date: '2026-11-11',
      time: '10:30',
      'datetime-local': '2026-11-11T10:30',
      month: '2026-11',
      week: '2026-W46'
    }
    const STUBBED = ['toString', 'type', 'collapseToStart', 'collapseToEnd', 'modify'] as const
    const LEFT_THE_INPUT = 'collapsed on the point the document reports, outside the input'
    // Every call that changes the document's selection. Each fires the page's selectionchange in
    // Chromium, a collapse onto the same point included, which jsdom lets pass in silence.
    const MUTATORS = [
      'removeAllRanges',
      'empty',
      'collapse',
      'setPosition',
      'extend',
      'setBaseAndExtent',
      'selectAllChildren',
      'addRange'
    ] as const
    const originals = new Map<string, PropertyDescriptor>()
    let input: HTMLInputElement | HTMLTextAreaElement | HTMLButtonElement
    // Where the document reports the control's caret or selection, and where the composed range
    // starts: the same place, unless a web component holds the control.
    let point: [Node, number]
    let spanned: [Node, number]
    // Where the composed range ends when a test needs it elsewhere than just after the control.
    let spannedEnd: [Node, number] | null
    // The input's own caret or selection, as offsets into its value.
    let inner: { anchor: number; focus: number }
    // Whether the selection reads as a range without text: dragged across the control instead of
    // made in it, or made in a control the page has hidden since.
    let across = false
    // Every move and extend the extension asked for, inside the input or not.
    let moves: string[] = []

    function inside(selection: Selection): boolean {
      const { rangeCount, isCollapsed, anchorNode, anchorOffset } = selection
      return rangeCount === 1 && isCollapsed && anchorNode === point[0] && anchorOffset === point[1]
    }

    function before(node: Node): [Node, number] {
      const parent = node.parentNode!
      return [parent, Array.from(parent.childNodes).indexOf(node as ChildNode)]
    }

    // A caret (anchor and focus the same) or a selection inside the control, as reported.
    function reportIn(control: typeof input, anchor: number, focus: number): void {
      input = control
      const root = control.getRootNode()
      spanned = before(control)
      spannedEnd = null
      point = root instanceof ShadowRoot ? before(root.host) : spanned
      window.getSelection()!.collapse(...point)
      inner = { anchor, focus }
      across = false
      moves = []
    }

    function focusedInputOf(
      type: keyof typeof VALUES,
      anchor = 0,
      focus = anchor,
      value = VALUES[type]
    ): void {
      setPageHtml(`${PAGE_HTML}<input type="${type}" value="${value}">`)
      const control = document.querySelector('input')!
      control.focus()
      expect(control.selectionStart).toBeNull()
      reportIn(control, anchor, focus)
    }

    function mutatorsCalled(run: () => void): string[] {
      const spies = MUTATORS.map((name) => vi.spyOn(Selection.prototype, name))
      try {
        run()
        return MUTATORS.filter((_, index) => spies[index].mock.calls.length > 0)
      } finally {
        spies.forEach((spy) => spy.mockRestore())
      }
    }

    beforeEach(() => {
      for (const name of STUBBED) {
        const original = Object.getOwnPropertyDescriptor(Selection.prototype, name)
        if (original) originals.set(name, original)
      }
      const real = (name: string, selection: Selection, args: unknown[]): unknown =>
        (originals.get(name)?.value as (...a: unknown[]) => unknown)?.apply(selection, args)
      Object.defineProperties(Selection.prototype, {
        toString: {
          configurable: true,
          value(this: Selection) {
            if (!inside(this)) return real('toString', this, [])
            if (across) return ''
            const { anchor, focus } = inner
            return input.value.slice(Math.min(anchor, focus), Math.max(anchor, focus))
          }
        },
        type: {
          configurable: true,
          get(this: Selection) {
            if (this.rangeCount === 0) return 'None'
            if (!inside(this)) return this.isCollapsed ? 'Caret' : 'Range'
            return inner.anchor === inner.focus ? 'Caret' : 'Range'
          }
        },
        direction: {
          configurable: true,
          get(this: Selection) {
            if (!inside(this) || inner.anchor === inner.focus) return 'none'
            return inner.anchor < inner.focus ? 'forward' : 'backward'
          }
        },
        collapseToStart: {
          configurable: true,
          value(this: Selection) {
            if (!inside(this)) return real('collapseToStart', this, [])
            throw new Error(LEFT_THE_INPUT)
          }
        },
        collapseToEnd: {
          configurable: true,
          value(this: Selection) {
            if (!inside(this)) return real('collapseToEnd', this, [])
            throw new Error(LEFT_THE_INPUT)
          }
        },
        modify: {
          configurable: true,
          value(this: Selection, alter: string, direction: string, granularity: string) {
            moves.push(`${alter} ${direction}`)
            if (!inside(this)) return real('modify', this, [alter, direction, granularity])
            expect(granularity).toBe('character')
            const { anchor, focus } = inner
            const forward = direction === 'forward'
            if (alter === 'move' && anchor !== focus) {
              // As an arrow key does: onto the end it moves towards, and no further.
              inner.anchor = inner.focus = forward
                ? Math.max(anchor, focus)
                : Math.min(anchor, focus)
              return
            }
            // One step covers a whole emoji, which is two units of the value.
            const next = input.value.codePointAt(forward ? focus : Math.max(0, focus - 2)) ?? 0
            const step = next > 0xffff ? 2 : 1
            const to = focus + (forward ? step : -step)
            inner.focus = Math.max(0, Math.min(input.value.length, to))
            if (alter === 'move') inner.anchor = inner.focus
          }
        },
        getComposedRanges: {
          configurable: true,
          value(this: Selection) {
            const { startContainer, startOffset, endContainer, endOffset } = this.getRangeAt(0)
            return [
              inside(this)
                ? new StaticRange({
                    startContainer: spanned[0],
                    startOffset: spanned[1],
                    endContainer: (spannedEnd ?? spanned)[0],
                    endOffset: spannedEnd ? spannedEnd[1] : spanned[1] + 1
                  })
                : new StaticRange({ startContainer, startOffset, endContainer, endOffset })
            ]
          }
        }
      })
    })

    afterEach(() => {
      for (const name of [...STUBBED, 'direction', 'getComposedRanges']) {
        Reflect.deleteProperty(Selection.prototype, name)
        const original = originals.get(name)
        if (original) Object.defineProperty(Selection.prototype, name, original)
      }
      originals.clear()
    })

    function expectCaretLeftAlone(): void {
      // Not even collapsed on itself: nothing here may fire the page's selectionchange.
      expect(
        mutatorsCalled(() => {
          dispatch({ type: 'PREPARE_FOR_CAPTURE' })
          dispatch({ type: 'PREPARE_FOR_CAPTURE' })
          expect(selectionEnds()).toEqual([...point, ...point])
          dispatch({ type: 'RELEASE_CAPTURE_UI' })
          expect(selectionEnds()).toEqual([...point, ...point])
        })
      ).toEqual([])
      expect(moves).toEqual([])
    }

    it.each(Object.keys(VALUES) as Array<keyof typeof VALUES>)(
      'leaves a caret in a focused %s input alone',
      (type) => {
        focusedInputOf(type, 3)
        expectCaretLeftAlone()
      }
    )

    it('leaves that caret alone where composed ranges are unavailable too', () => {
      Reflect.deleteProperty(Selection.prototype, 'getComposedRanges')
      focusedInputOf('email', 3)
      expectCaretLeftAlone()
    })

    it.each([
      ['forward', 0, 7],
      ['backward', 7, 0]
    ])(
      'takes a %s selection inside the input out of every frame and puts it back as it was',
      (_direction, anchor, focus) => {
        focusedInputOf('email', anchor, focus)
        const removeAllRanges = vi.spyOn(Selection.prototype, 'removeAllRanges')
        try {
          expect(window.getSelection()!.toString()).toBe('someone')

          dispatch({ type: 'PREPARE_FOR_CAPTURE' })
          dispatch({ type: 'PREPARE_FOR_CAPTURE' })
          expect(window.getSelection()!.toString()).toBe('')
          // Collapsed on the selection's anchor, inside the input: the document's own selection
          // is not emptied, which would lose the place in the input.
          expect(inner).toEqual({ anchor, focus: anchor })
          expect(removeAllRanges).not.toHaveBeenCalled()

          dispatch({ type: 'RELEASE_CAPTURE_UI' })
          expect(inner).toEqual({ anchor, focus })
          expect(selectionEnds()).toEqual([...point, ...point])
          expect(document.activeElement).toBe(input)
          // One move for all the strips, then one step per selected character.
          const towardsFocus = anchor < focus ? 'forward' : 'backward'
          expect(moves).toEqual([
            `move ${anchor < focus ? 'backward' : 'forward'}`,
            ...Array.from('someone', () => `extend ${towardsFocus}`)
          ])
        } finally {
          removeAllRanges.mockRestore()
        }
      }
    )

    it('keeps a caret the operator moved in the input during the capture', () => {
      focusedInputOf('email', 0, 7)

      dispatch({ type: 'PREPARE_FOR_CAPTURE' })
      inner = { anchor: 12, focus: 12 }
      dispatch({ type: 'RELEASE_CAPTURE_UI' })

      expect(inner).toEqual({ anchor: 12, focus: 12 })
      expect(selectionEnds()).toEqual([...point, ...point])
    })

    it('keeps a caret the operator moved to where nothing can be extended', () => {
      focusedInputOf('email', 0, 7)
      const end = VALUES.email.length

      dispatch({ type: 'PREPARE_FOR_CAPTURE' })
      inner = { anchor: end, focus: end }
      dispatch({ type: 'RELEASE_CAPTURE_UI' })

      expect(inner).toEqual({ anchor: end, focus: end })
      expect(selectionEnds()).toEqual([...point, ...point])
    })

    it('selects nothing in an input whose text changed during the capture', () => {
      focusedInputOf('email', 0, 7)

      dispatch({ type: 'PREPARE_FOR_CAPTURE' })
      // The held text is still there under the caret, so only the whole value tells.
      input.value = 'someone@example.org'
      dispatch({ type: 'RELEASE_CAPTURE_UI' })

      expect(inner).toEqual({ anchor: 0, focus: 0 })
      expect(selectionEnds()).toEqual([...point, ...point])
    })

    it('keeps a selection the operator made in the input during the capture', () => {
      focusedInputOf('email', 0, 7)

      dispatch({ type: 'PREPARE_FOR_CAPTURE' })
      inner = { anchor: 3, focus: 9 }
      dispatch({ type: 'RELEASE_CAPTURE_UI' })

      expect(inner).toEqual({ anchor: 3, focus: 9 })
      expect(selectionEnds()).toEqual([...point, ...point])
    })

    it('selects nothing in an input that lost the focus during the capture', () => {
      focusedInputOf('email', 0, 7)

      dispatch({ type: 'PREPARE_FOR_CAPTURE' })
      input.blur()
      dispatch({ type: 'RELEASE_CAPTURE_UI' })

      expect(inner).toEqual({ anchor: 0, focus: 0 })
      expect(selectionEnds()).toEqual([...point, ...point])
    })

    // After the fallback strip's clear the document reports no selection in the input, and the
    // release does not try to put one back. It must not throw on the empty selection either: the
    // release loop would log that and skip the bar.
    it('selects nothing in the input after the fallback strip ran on top of the hold', () => {
      focusedInputOf('email', 0, 7)
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

      try {
        dispatch({ type: 'PREPARE_FOR_CAPTURE' })
        removeInjectedBirdbrainUi()
        dispatch({ type: 'RELEASE_CAPTURE_UI' })

        expect(warn).not.toHaveBeenCalledWith(RELEASE_FAILED, expect.anything())
        expect(window.getSelection()!.rangeCount).toBe(0)
        expect(moves).toEqual(['move backward'])
      } finally {
        warn.mockRestore()
      }
    })

    it('selects nothing in the input once the selection has moved to the page', () => {
      focusedInputOf('email', 0, 7)
      const text = document.querySelector('p')!.firstChild!

      dispatch({ type: 'PREPARE_FOR_CAPTURE' })
      window.getSelection()!.collapse(text, 5)
      dispatch({ type: 'RELEASE_CAPTURE_UI' })

      expect(inner).toEqual({ anchor: 0, focus: 0 })
      expect(selectionEnds()).toEqual([text, 5, text, 5])
      // The page's caret is not extended either.
      expect(moves).toEqual(['move backward'])
    })

    // Chromium reports an input selected as a node as a selection that is not collapsed, and
    // paints it.
    it('strips an input selected as a node while it has the focus, as a page selection', () => {
      focusedInputOf('email', 3)
      window.getSelection()!.setBaseAndExtent(point[0], point[1], point[0], point[1] + 1)

      dispatch({ type: 'PREPARE_FOR_CAPTURE' })
      expect(window.getSelection()!.rangeCount).toBe(0)
      dispatch({ type: 'RELEASE_CAPTURE_UI' })

      expect(selectionEnds()).toEqual([point[0], point[1], point[0], point[1] + 1])
      expect(moves).toEqual([])
    })

    it('puts back a selection that holds an emoji, and no more than was held', () => {
      focusedInputOf('email', 0, 4, 'a\u{1F600}b\u{1F600}c@example.com')
      expect(window.getSelection()!.toString()).toBe('a\u{1F600}b')

      dispatch({ type: 'PREPARE_FOR_CAPTURE' })
      expect(inner).toEqual({ anchor: 0, focus: 0 })
      dispatch({ type: 'RELEASE_CAPTURE_UI' })

      expect(inner).toEqual({ anchor: 0, focus: 4 })
      // Three steps for four units of text.
      expect(moves).toEqual(['move backward', ...Array.from('123', () => 'extend forward')])
    })

    describe('inside a web component', () => {
      function focusedInputInComponent(anchor = 0, focus = anchor): void {
        setPageHtml(`${PAGE_HTML}<div id="host"></div>`)
        const host = document.getElementById('host')!
        host.attachShadow({ mode: 'open' }).innerHTML =
          '<input type="email" value="someone@example.com">'
        const control = host.shadowRoot!.querySelector('input')!
        control.focus()
        expect(document.activeElement).toBe(host)
        reportIn(control, anchor, focus)
        expect(point).not.toEqual(spanned)
      }

      // A Chrome without composed ranges has no Selection.direction either.
      function withoutComposedRanges(): void {
        Reflect.deleteProperty(Selection.prototype, 'getComposedRanges')
        Reflect.deleteProperty(Selection.prototype, 'direction')
      }

      function expectSelectionHeldAndPutBack(): void {
        dispatch({ type: 'PREPARE_FOR_CAPTURE' })
        dispatch({ type: 'PREPARE_FOR_CAPTURE' })
        expect(inner).toEqual({ anchor: 0, focus: 0 })
        expect(window.getSelection()!.rangeCount).toBe(1)
        dispatch({ type: 'RELEASE_CAPTURE_UI' })

        expect(inner).toEqual({ anchor: 0, focus: 7 })
        expect(selectionEnds()).toEqual([...point, ...point])
      }

      it("leaves a caret in the component's email input alone", () => {
        focusedInputInComponent(3)
        expectCaretLeftAlone()
      })

      it('takes a selection inside the input out of every frame and puts it back', () => {
        focusedInputInComponent(0, 7)
        expectSelectionHeldAndPutBack()
      })

      // There the point before the component is all the document reports of the input.
      it('leaves the caret alone there without composed ranges', () => {
        withoutComposedRanges()
        focusedInputInComponent(3)
        expectCaretLeftAlone()
      })

      it('puts the selection back there without composed ranges', () => {
        withoutComposedRanges()
        focusedInputInComponent(0, 7)
        expectSelectionHeldAndPutBack()
      })
    })

    // After the operator leaves a text control for a button, a checkbox, a link or an area that
    // takes no selection, Chromium still reports the control's caret or selection as above, and
    // draws neither while the control can be edited. Clearing it fired the page's selectionchange
    // before the frame, and release selected the control as a node.
    describe('once the control has lost the focus', () => {
      const CONTROLS = {
        text: '<input type="text" value="search terms here">',
        search: '<input type="search" value="search terms here">',
        email: '<input type="email" value="someone@example.com">',
        number: '<input type="number" value="1234567890">',
        textarea: '<textarea>Hello wide world</textarea>'
      }
      const TARGETS = {
        'a button': 'button',
        'a checkbox': 'input[type="checkbox"]',
        'a link': 'a',
        'document.body': null
      }
      type Kind = keyof typeof CONTROLS
      type Target = keyof typeof TARGETS
      type Control = HTMLInputElement | HTMLTextAreaElement

      function leftControl(
        kind: Kind,
        target: Target,
        where: 'the page' | 'a web component',
        anchor: number,
        focus: number
      ): Control {
        const inPage = where === 'the page'
        setPageHtml(
          `${PAGE_HTML}${inPage ? CONTROLS[kind] : '<div id="host"></div>'}` +
            '<button>Search</button><input type="checkbox"><a href="#">A link</a>'
        )
        const holder = inPage
          ? document.body
          : document.getElementById('host')!.attachShadow({ mode: 'open' })
        if (!inPage) holder.innerHTML = CONTROLS[kind]
        const control = holder.querySelector<Control>('input:not([type="checkbox"]), textarea')!
        control.focus()
        if (control.selectionStart !== null) {
          control.setSelectionRange(Math.min(anchor, focus), Math.max(anchor, focus))
        }
        const selector = TARGETS[target]
        if (selector) document.querySelector<HTMLElement>(selector)!.focus()
        else control.blur()
        expect(document.activeElement).toBe(
          selector ? document.querySelector(selector) : document.body
        )
        reportIn(control, anchor, focus)
        return control
      }

      // A capture with two frames. Nothing may reach the page: no selectionchange, which jsdom
      // fires for a changed range, and no call that fires one in Chromium where jsdom does not.
      async function expectLeftAlone(control: Control): Promise<void> {
        const offsets = [control.selectionStart, control.selectionEnd]
        await flushTimers()
        const events: string[] = []
        const onEvent = (event: Event): void => {
          events.push(event.type)
        }
        document.addEventListener('selectionchange', onEvent)
        const setSelectionRange = vi.spyOn(control, 'setSelectionRange')
        try {
          const called = mutatorsCalled(() => {
            dispatch({ type: 'PREPARE_FOR_CAPTURE' })
            dispatch({ type: 'PREPARE_FOR_CAPTURE' })
            expect(selectionEnds()).toEqual([...point, ...point])
            dispatch({ type: 'RELEASE_CAPTURE_UI' })
          })
          await flushTimers()

          expect(selectionEnds()).toEqual([...point, ...point])
          expect(called).toEqual([])
          expect(moves).toEqual([])
          expect(events).toEqual([])
          expect(setSelectionRange).not.toHaveBeenCalled()
          expect([control.selectionStart, control.selectionEnd]).toEqual(offsets)
        } finally {
          document.removeEventListener('selectionchange', onEvent)
          setSelectionRange.mockRestore()
        }
      }

      const each = (kinds: Kind[]): Array<[Kind, Target]> =>
        (Object.keys(TARGETS) as Target[]).flatMap((target) =>
          kinds.map((kind): [Kind, Target] => [kind, target])
        )

      it.each(each(Object.keys(CONTROLS) as Kind[]))(
        'leaves the %s control as the page had it, with the focus on %s',
        async (kind, target) => {
          // Its caret, then a selection in it.
          await expectLeftAlone(leftControl(kind, target, 'the page', 3, 3))
          await expectLeftAlone(leftControl(kind, target, 'the page', 2, 6))
        }
      )

      it.each(each(['text', 'email']))(
        'leaves the %s control of a web component as the page had it, with the focus on %s',
        async (kind, target) => {
          await expectLeftAlone(leftControl(kind, target, 'a web component', 3, 3))
          await expectLeftAlone(leftControl(kind, target, 'a web component', 6, 2))
        }
      )

      it('leaves it alone where composed ranges are unavailable too', async () => {
        Reflect.deleteProperty(Selection.prototype, 'getComposedRanges')
        await expectLeftAlone(leftControl('text', 'a button', 'the page', 2, 6))
        await expectLeftAlone(leftControl('email', 'a checkbox', 'the page', 3, 3))
      })

      // A hidden control renders no text, so its selection is expected to read as a range without
      // any, like a drag across a control in a web component. Not a state seen in a browser.
      it('leaves a selection in a control the page has hidden since alone', async () => {
        const control = leftControl('text', 'a button', 'the page', 2, 6)
        control.hidden = true
        across = true
        expect(window.getSelection()!.type).toBe('Range')
        expect(window.getSelection()!.toString()).toBe('')

        await expectLeftAlone(control)
      })

      // There the document reports only the point before the web component, which reads the
      // same as a caret on the page or a selection that crosses into the component: cleared.
      it('clears the point before a web component where composed ranges are unavailable', () => {
        Reflect.deleteProperty(Selection.prototype, 'getComposedRanges')
        leftControl('text', 'a button', 'a web component', 3, 3)

        dispatch({ type: 'PREPARE_FOR_CAPTURE' })
        expect(window.getSelection()!.rangeCount).toBe(0)
        dispatch({ type: 'RELEASE_CAPTURE_UI' })

        expect(selectionEnds()).toEqual([...point, ...point])
      })

      // Chromium reports a control selected as a node as a selection that is not collapsed, and
      // paints it in the page.
      it('strips a control selected as a node, and puts that selection back', () => {
        leftControl('text', 'a button', 'the page', 3, 3)
        window.getSelection()!.setBaseAndExtent(point[0], point[1], point[0], point[1] + 1)

        dispatch({ type: 'PREPARE_FOR_CAPTURE' })
        expect(window.getSelection()!.rangeCount).toBe(0)
        dispatch({ type: 'RELEASE_CAPTURE_UI' })

        expect(selectionEnds()).toEqual([point[0], point[1], point[0], point[1] + 1])
      })

      // A selection that only starts at a control is on the page, whatever the document's own
      // report says: getRangeAt reports one that crosses into a web component as collapsed too.
      it.each([
        ['runs on past the control', (): [Node, number] => [spanned[0], spanned[1] + 2]],
        [
          'ends in another node',
          (): [Node, number] => [document.querySelector('a')!.firstChild!, 2]
        ]
      ])('strips a selection that starts at the control and %s', (_name, end) => {
        leftControl('text', 'a button', 'the page', 3, 3)
        spannedEnd = end()

        dispatch({ type: 'PREPARE_FOR_CAPTURE' })
        expect(window.getSelection()!.rangeCount).toBe(0)
        dispatch({ type: 'RELEASE_CAPTURE_UI' })

        expect(selectionEnds()).toEqual([...spanned, ...spannedEnd])
      })

      // Only a text control was seen to keep a selection the page does not draw. The same report
      // over anything else is taken for a selection of that node. Not a state the probe produced.
      it('strips a selection reported the same way over a focused button', () => {
        setPageHtml(`${PAGE_HTML}<button>Search</button>`)
        const button = document.querySelector('button')!
        button.focus()
        reportIn(button, 0, 0)

        dispatch({ type: 'PREPARE_FOR_CAPTURE' })
        expect(window.getSelection()!.rangeCount).toBe(0)
        expect(moves).toEqual([])
        dispatch({ type: 'RELEASE_CAPTURE_UI' })

        expect(selectionEnds()).toEqual([...spanned, spanned[0], spanned[1] + 1])
      })

      // Chromium draws a selection in a control that cannot be edited while the focus is on an
      // element around it, the page body included: a disabled one in 154 and 159, a read-only
      // one in 154.
      describe('and cannot be edited', () => {
        const LOCKED = {
          disabled: (control: Control) => control.setAttribute('disabled', ''),
          'read-only': (control: Control) => control.setAttribute('readonly', ''),
          'fieldset-disabled': (control: Control) => {
            const fieldset = document.createElement('fieldset')
            control.replaceWith(fieldset)
            fieldset.append(control)
            fieldset.disabled = true
          }
        }
        type Lock = keyof typeof LOCKED

        function lockedControl(
          lock: Lock,
          kind: Kind,
          target: Target,
          anchor: number,
          focus: number,
          where: 'the page' | 'a web component' = 'the page'
        ): Control {
          const control = leftControl(kind, target, where, anchor, focus)
          LOCKED[lock](control)
          reportIn(control, anchor, focus)
          return control
        }

        function expectEmptiedForGood(): void {
          expect(window.getSelection()!.toString()).not.toBe('')
          dispatch({ type: 'PREPARE_FOR_CAPTURE' })
          expect(window.getSelection()!.rangeCount).toBe(0)
          dispatch({ type: 'PREPARE_FOR_CAPTURE' })
          expect(window.getSelection()!.rangeCount).toBe(0)
          dispatch({ type: 'RELEASE_CAPTURE_UI' })
          // The word cannot be put back, and the held range would select the whole control.
          expect(window.getSelection()!.rangeCount).toBe(0)
          expect(moves).toEqual([])
        }

        const locks = Object.keys(LOCKED) as Lock[]
        const kinds: Kind[] = ['text', 'email', 'textarea']
        const cases = locks.flatMap((lock) => kinds.map((kind): [Lock, Kind] => [lock, kind]))

        it.each(cases)('takes a selection in a %s %s control out of every frame', (lock, kind) => {
          lockedControl(lock, kind, 'document.body', 2, 6)
          expectEmptiedForGood()
        })

        it.each(cases)('leaves a caret in a %s %s control alone', async (lock, kind) => {
          await expectLeftAlone(lockedControl(lock, kind, 'document.body', 3, 3))
        })

        it.each(cases)(
          'leaves a %s %s control alone with the focus on a button, where it draws nothing',
          async (lock, kind) => {
            await expectLeftAlone(lockedControl(lock, kind, 'a button', 2, 6))
          }
        )

        it('leaves it alone with the focus on a button in the same web component', async () => {
          const control = lockedControl(
            'disabled',
            'text',
            'document.body',
            2,
            6,
            'a web component'
          )
          const button = document.createElement('button')
          const root = control.getRootNode() as ShadowRoot
          root.append(button)
          button.focus()
          expect(document.activeElement).toBe(root.host)
          expect(root.activeElement).toBe(button)

          await expectLeftAlone(control)
        })

        it('takes the selection out where the page has no focused element at all', () => {
          lockedControl('disabled', 'text', 'document.body', 2, 6)
          const activeElement = vi.spyOn(document, 'activeElement', 'get').mockReturnValue(null)
          try {
            expectEmptiedForGood()
          } finally {
            activeElement.mockRestore()
          }
        })

        it('takes the selection out with the focus on a dialog around the web component', () => {
          lockedControl('disabled', 'text', 'document.body', 2, 6, 'a web component')
          const dialog = document.createElement('div')
          dialog.tabIndex = -1
          const host = document.getElementById('host')!
          host.replaceWith(dialog)
          dialog.append(host)
          dialog.focus()
          reportIn(input, 2, 6)
          expect(document.activeElement).toBe(dialog)

          expectEmptiedForGood()
        })

        it('does not put back an older page selection over the one it took out', () => {
          const control = lockedControl('disabled', 'text', 'document.body', 2, 6)
          const text = document.querySelector('p')!.firstChild!
          window.getSelection()!.setBaseAndExtent(text, 0, text, 6)

          dispatch({ type: 'PREPARE_FOR_CAPTURE' })
          reportIn(control, 2, 6)
          dispatch({ type: 'PREPARE_FOR_CAPTURE' })
          dispatch({ type: 'RELEASE_CAPTURE_UI' })

          expect(window.getSelection()!.rangeCount).toBe(0)
        })
      })

      // Chromium draws this one wherever the focus is. Only the selection's type tells it from a
      // caret in the control: neither has any text.
      describe('and a drag in a web component ran across it', () => {
        const drags = (['text', 'email'] as Kind[]).flatMap((kind) =>
          (['document.body', 'a button'] as Target[]).flatMap((target) => [
            [kind, target, 'forward', 0, 1] as const,
            [kind, target, 'backward', 1, 0] as const
          ])
        )

        function expectDragHeldAndPutBack(anchor: number, focus: number): void {
          across = true
          const [wrapper, offset] = spanned

          dispatch({ type: 'PREPARE_FOR_CAPTURE' })
          expect(window.getSelection()!.rangeCount).toBe(0)
          dispatch({ type: 'PREPARE_FOR_CAPTURE' })
          // jsdom selects nothing in a shadow tree, so the call is read instead.
          const set = vi.spyOn(Selection.prototype, 'setBaseAndExtent')
          try {
            dispatch({ type: 'RELEASE_CAPTURE_UI' })
            expect(set.mock.calls).toEqual([[wrapper, offset + anchor, wrapper, offset + focus]])
          } finally {
            set.mockRestore()
          }
        }

        it.each(drags)(
          'takes the drag across the %s control, with the focus on %s, out %s and puts it back',
          (kind, target, _direction, anchor, focus) => {
            leftControl(kind, target, 'a web component', anchor, focus)
            expectDragHeldAndPutBack(anchor, focus)
          }
        )

        it('takes the drag across a disabled control out and puts it back', () => {
          const control = leftControl('text', 'document.body', 'a web component', 0, 1)
          control.disabled = true
          expectDragHeldAndPutBack(0, 1)
        })
      })
    })
  })

  describe('with composed ranges, which keep ends inside shadow trees', () => {
    let calls: GetComposedRangesOptions[] = []
    let composed: () => StaticRange
    let runtimeOnly: typeof chrome

    beforeEach(() => {
      calls = []
      runtimeOnly = chrome
      Object.defineProperty(Selection.prototype, 'getComposedRanges', {
        configurable: true,
        value: (options: GetComposedRangesOptions) => {
          calls.push(options)
          return [composed()]
        }
      })
      vi.stubGlobal('chrome', {
        ...chrome,
        dom: { openOrClosedShadowRoot: (element: HTMLElement) => shadowRoots.get(element) ?? null }
      })
    })

    afterEach(() => {
      delete (Selection.prototype as Partial<Selection>).getComposedRanges
      vi.stubGlobal('chrome', runtimeOnly)
    })

    function twoParagraphs(): [Text, Text] {
      setPageHtml(
        '<main><p>Report abuse to evil@example.com immediately.</p>' +
          '<p id="second">A different passage entirely.</p><div id="host"></div></main>'
      )
      const [first, second] = Array.from(document.querySelectorAll('p'))
      return [first.firstChild as Text, second.firstChild as Text]
    }

    // A click leaves a caret that paints no highlight; clearing it would only fire the page's
    // selectionchange on every capture taken after a click.
    it('leaves a caret alone when its composed range is collapsed', () => {
      const [first] = twoParagraphs()
      composed = () =>
        new StaticRange({
          startContainer: first,
          startOffset: 5,
          endContainer: first,
          endOffset: 5
        })
      window.getSelection()!.collapse(first, 5)
      const removeAllRanges = vi.spyOn(Selection.prototype, 'removeAllRanges')

      try {
        dispatch({ type: 'PREPARE_FOR_CAPTURE' })
        expect(removeAllRanges).not.toHaveBeenCalled()
        expect(window.getSelection()!.rangeCount).toBe(1)
        dispatch({ type: 'RELEASE_CAPTURE_UI' })
        expect(selectionEnds()).toEqual([first, 5, first, 5])
      } finally {
        removeAllRanges.mockRestore()
      }
    })

    // The caret was never held, so nothing puts it back.
    it('loses a caret to the fallback strip run after a failed teardown', () => {
      const [first] = twoParagraphs()
      composed = () =>
        new StaticRange({
          startContainer: first,
          startOffset: 5,
          endContainer: first,
          endOffset: 5
        })
      window.getSelection()!.collapse(first, 5)

      dispatch({ type: 'PREPARE_FOR_CAPTURE' })
      expect(window.getSelection()!.rangeCount).toBe(1)
      removeInjectedBirdbrainUi()
      dispatch({ type: 'RELEASE_CAPTURE_UI' })

      expect(window.getSelection()!.rangeCount).toBe(0)
    })

    // Chromium's getRangeAt reports a selection that crosses a shadow boundary as collapsed; the
    // composed range is what tells it from a caret, so the highlight still leaves the frame.
    it('clears a shadow-crossing selection that getRangeAt reports as collapsed', () => {
      const [first, second] = twoParagraphs()
      composed = () =>
        new StaticRange({
          startContainer: first,
          startOffset: 7,
          endContainer: second,
          endOffset: 11
        })
      window.getSelection()!.collapse(first, 7)

      dispatch({ type: 'PREPARE_FOR_CAPTURE' })
      expect(window.getSelection()!.rangeCount).toBe(0)
      dispatch({ type: 'RELEASE_CAPTURE_UI' })

      expect(selectionEnds()).toEqual([first, 7, second, 11])
    })

    it('restores from the composed range and hands it every shadow root, closed ones included', () => {
      const [first, second] = twoParagraphs()
      const open = document.getElementById('host')!.attachShadow({ mode: 'open' })
      open.innerHTML = '<span id="inner"></span>'
      const closed = open.getElementById('inner')!.attachShadow({ mode: 'closed' })
      composed = () =>
        new StaticRange({
          startContainer: first,
          startOffset: 7,
          endContainer: second,
          endOffset: 11
        })
      window.getSelection()!.setBaseAndExtent(first, 7, first, 12)

      dispatch({ type: 'PREPARE_FOR_CAPTURE' })
      expect(calls).toEqual([{ shadowRoots: [open, closed] }])
      dispatch({ type: 'RELEASE_CAPTURE_UI' })

      expect(selectionEnds()).toEqual([first, 7, second, 11])
    })

    it('restores no range the page cut short during the capture, and still puts the bar back', async () => {
      const [first] = twoParagraphs()
      // Only the end falls past the shortened text, so each end is checked on its own.
      composed = () =>
        new StaticRange({
          startContainer: first,
          startOffset: 2,
          endContainer: first,
          endOffset: 30
        })
      window.getSelection()!.setBaseAndExtent(first, 2, first, 30)
      await mouseUp()
      await clickAction('selector')
      await clickAction('create')
      const warn = vi.spyOn(console, 'warn')

      try {
        dispatch({ type: 'PREPARE_FOR_CAPTURE' })
        first.data = 'Gone.'
        dispatch({ type: 'RELEASE_CAPTURE_UI' })

        expect(window.getSelection()!.rangeCount).toBe(0)
        expect(barMessage()).toBe('Selector created')
        expect(warn).not.toHaveBeenCalledWith(RELEASE_FAILED, expect.anything())
      } finally {
        warn.mockRestore()
      }
    })
  })

  // An embedded frame keeps a selection of its own, which the page's does not report. jsdom has the
  // frames and their selections, and paints none: the painted result was checked in Chromium.
  describe('in an embedded frame (#2168)', () => {
    const PASSAGE = 'Report abuse to evil@example.com immediately.'

    function addFrame(parent: Document | ShadowRoot, html: string): HTMLIFrameElement {
      const doc = parent instanceof ShadowRoot ? parent.ownerDocument : parent
      const frame = doc.createElement('iframe')
      ;(parent instanceof ShadowRoot ? parent : doc.body).append(frame)
      // The frame's own parser, so that its nodes have the frame's classes, as a loaded page's do.
      frame.contentDocument!.body.innerHTML = html
      return frame
    }

    function select(doc: Document, start = 0, end = 6): void {
      const text = doc.querySelector('p')!.firstChild!
      doc.getSelection()!.setBaseAndExtent(text, start, text, end)
    }

    function selected(doc: Document): string {
      return doc.getSelection()!.toString()
    }

    const otherSites: number[] = []

    // The frame's window as the page sees it when the frame holds another site's document.
    function makeOtherSite(index: number, frames: Record<number, Window> = {}): void {
      const other = {
        ...frames,
        length: Object.keys(frames).length,
        get document(): Document {
          throw new DOMException('Blocked a frame from accessing', 'SecurityError')
        }
      }
      showFrame(index, () => other)
      otherSites.push(index)
    }

    function strip(): void {
      expect(dispatch({ type: 'PREPARE_FOR_CAPTURE' })).toEqual([{ ok: true }])
    }

    let warn: ReturnType<typeof vi.spyOn>

    beforeEach(() => {
      warn = vi.spyOn(console, 'warn')
    })

    afterEach(() => {
      for (const index of otherSites.splice(0)) showFrame(index)
      expect(warn).not.toHaveBeenCalled()
      warn.mockRestore()
    })

    it.each([
      ['forward', 0, 6],
      ['backward', 6, 0]
    ])('takes a %s selection out of every frame shot and puts it back', (_way, start, end) => {
      const doc = addFrame(document, '<p>Framed passage</p>').contentDocument!
      select(doc, start, end)

      strip()
      expect(doc.getSelection()!.rangeCount).toBe(0)
      strip()
      dispatch({ type: 'RELEASE_CAPTURE_UI' })

      const { anchorOffset, focusOffset } = doc.getSelection()!
      expect([selected(doc), anchorOffset, focusOffset]).toEqual(['Framed', start, end])
    })

    it('reaches a frame inside a frame', () => {
      const outer = addFrame(document, '<p>Outer passage</p>').contentDocument!
      const inner = addFrame(outer, '<p>Nested passage</p>').contentDocument!
      select(outer, 0, 5)
      select(inner)

      strip()
      expect([selected(outer), selected(inner)]).toEqual(['', ''])
      dispatch({ type: 'RELEASE_CAPTURE_UI' })
      expect([selected(outer), selected(inner)]).toEqual(['Outer', 'Nested'])
    })

    it("reaches a frame inside a closed web component, in the page or in a frame's page", () => {
      const stub = chrome
      const roots = new WeakMap<Element, ShadowRoot>()
      const closedRootIn = (doc: Document): ShadowRoot => {
        const host = doc.body.appendChild(doc.createElement('div'))
        const root = host.attachShadow({ mode: 'closed' })
        roots.set(host, root)
        return root
      }
      vi.stubGlobal('chrome', {
        ...chrome,
        dom: { openOrClosedShadowRoot: (host: Element) => roots.get(host) ?? null }
      })
      try {
        const outer = addFrame(document, '<p>Outer passage</p>').contentDocument!
        const docs = [document, outer].map((doc) => {
          const root = closedRootIn(doc)
          const frame = root.appendChild(doc.createElement('iframe'))
          frame.contentDocument!.body.innerHTML = '<p>Shadow passage</p>'
          return frame.contentDocument!
        })
        docs.forEach((doc) => select(doc))

        strip()
        expect(docs.map(selected)).toEqual(['', ''])
        dispatch({ type: 'RELEASE_CAPTURE_UI' })
        expect(docs.map(selected)).toEqual(['Shadow', 'Shadow'])
      } finally {
        vi.stubGlobal('chrome', stub)
      }
    })

    it("clears the page's selection and the frame's, and puts both back with the bar", async () => {
      const doc = addFrame(document, '<p>Framed passage</p>').contentDocument!
      select(doc)
      selectParagraph()
      await mouseUp()
      expect(bar()).not.toBeNull()

      strip()
      expect([selected(document), selected(doc)]).toEqual(['', ''])
      dispatch({ type: 'RELEASE_CAPTURE_UI' })

      expect([selected(document), selected(doc)]).toEqual([PASSAGE, 'Framed'])
      expect(bar()).not.toBeNull()
    })

    it("clears the frame's selection while a text field in the page has the focus", () => {
      setPageHtml('<input value="Hello wide world">')
      const doc = addFrame(document, '<p>Framed passage</p>').contentDocument!
      select(doc)
      const input = document.querySelector('input')!
      input.focus()
      input.setSelectionRange(2, 6)

      strip()
      expect([input.selectionStart, selected(doc)]).toEqual([6, ''])
      dispatch({ type: 'RELEASE_CAPTURE_UI' })
      expect([input.selectionStart, input.selectionEnd, selected(doc)]).toEqual([2, 6, 'Framed'])
    })

    it("collapses a focused text field in the frame and puts the field's selection back", () => {
      const doc = addFrame(document, '<textarea>Hello wide world</textarea>').contentDocument!
      const field = doc.querySelector('textarea')!
      field.focus()
      field.setSelectionRange(2, 6, 'backward')

      strip()
      strip()
      expect([field.selectionStart, field.selectionEnd]).toEqual([6, 6])
      dispatch({ type: 'RELEASE_CAPTURE_UI' })

      const { selectionStart, selectionEnd, selectionDirection } = field
      expect([selectionStart, selectionEnd, selectionDirection]).toEqual([2, 6, 'backward'])
      expect(doc.activeElement).toBe(field)
    })

    it('keeps a selection made in the frame during the capture', () => {
      const doc = addFrame(document, '<p>Framed passage</p>').contentDocument!
      select(doc)

      strip()
      select(doc, 7, 14)
      dispatch({ type: 'RELEASE_CAPTURE_UI' })
      expect(selected(doc)).toBe('passage')
    })

    // Chromium takes the window away from a document whose frame has gone or shows another page.
    // jsdom does not, so the test does.
    it.each(['removed', 'sent to another page'])(
      'puts nothing back in a frame that was %s during the capture, and goes on',
      async (change) => {
        const gone = addFrame(document, '<p>Framed passage</p>')
        const old = gone.contentDocument!
        const sibling = addFrame(document, '<p>Second passage</p>').contentDocument!
        select(old)
        select(sibling)
        selectParagraph()
        await mouseUp()

        strip()
        if (change === 'removed') gone.remove()
        Object.defineProperty(old, 'defaultView', { value: null })
        const set = vi.spyOn(old.getSelection()!, 'setBaseAndExtent')
        dispatch({ type: 'RELEASE_CAPTURE_UI' })

        expect(set).not.toHaveBeenCalled()
        expect(selected(sibling)).toBe('Second')
        expect(bar()).not.toBeNull()
      }
    )

    it('goes on past a frame whose selection cannot be put back', async () => {
      const broken = addFrame(document, '<p>Framed passage</p>').contentDocument!
      const sibling = addFrame(document, '<p>Second passage</p>').contentDocument!
      select(broken)
      select(sibling)
      selectParagraph()
      await mouseUp()

      strip()
      vi.spyOn(broken.defaultView!, 'getSelection').mockImplementation(() => {
        throw new Error('no selection here')
      })
      warn.mockImplementation(() => {})
      dispatch({ type: 'RELEASE_CAPTURE_UI' })

      expect(warn.mock.calls).toEqual([
        ['[Birdbrain] Could not put back the selection in a frame:', new Error('no selection here')]
      ])
      warn.mockClear()
      expect(selected(sibling)).toBe('Second')
      expect(bar()).not.toBeNull()
    })

    it('passes over a frame from another site, and reaches the frames beside and inside it', () => {
      const other = addFrame(document, '<p>Other passage</p>').contentDocument!
      const sibling = addFrame(document, '<p>Second passage</p>').contentDocument!
      const inside = addFrame(other, '<p>Inside passage</p>')
      makeOtherSite(0, { 0: inside.contentWindow! })
      const docs = [other, sibling, inside.contentDocument!]
      docs.forEach((doc) => select(doc))

      strip()
      expect(docs.map(selected)).toEqual(['Other ', '', ''])
      dispatch({ type: 'RELEASE_CAPTURE_UI' })
      expect(docs.map(selected)).toEqual(['Other ', 'Second', 'Inside'])
    })

    // The background then runs the fallback strip. An error thrown in that one does not reach it.
    it('reports a frame it can read and could not clear', () => {
      const doc = addFrame(document, '<p>Framed passage</p>').contentDocument!
      select(doc)
      vi.spyOn(doc.getSelection()!, 'removeAllRanges').mockImplementation(() => {
        throw new Error('not cleared')
      })
      expect(dispatch({ type: 'PREPARE_FOR_CAPTURE' })).toEqual([
        { ok: false, failures: ['Error: not cleared'] }
      ])
    })

    it('reaches a frame an object element holds inside a web component', () => {
      const frame = addFrame(document, '<p>Framed passage</p>')
      makeOtherSite(0)
      const host = document.body.appendChild(document.createElement('div'))
      const object = document.createElement('object')
      Object.defineProperty(object, 'contentWindow', { value: frame.contentWindow })
      host.attachShadow({ mode: 'open' }).append(object)
      const doc = frame.contentDocument!
      select(doc)

      strip()
      expect(selected(doc)).toBe('')
      dispatch({ type: 'RELEASE_CAPTURE_UI' })
      expect(selected(doc)).toBe('Framed')

      removeInjectedBirdbrainUi()
      expect(selected(doc)).toBe('')
    })

    it("puts the frame's selection back when the page's own cannot be", () => {
      const doc = addFrame(document, '<p>Framed passage</p>').contentDocument!
      select(doc)
      selectParagraph()

      strip()
      const failure = new Error('not put back')
      const set = vi.spyOn(window.getSelection()!, 'setBaseAndExtent').mockImplementation(() => {
        throw failure
      })
      warn.mockImplementation(() => {})
      try {
        dispatch({ type: 'RELEASE_CAPTURE_UI' })
      } finally {
        set.mockRestore()
      }

      expect(warn.mock.calls).toEqual([
        ['[Birdbrain] Suppression release listener failed:', failure]
      ])
      warn.mockClear()
      expect(selected(doc)).toBe('Framed')
    })

    // A form answers with its own controls for the names they carry, so a page can put anything
    // where the walk looks for a shadow root. jsdom's forms do not, so the test does.
    describe.each([1, 2])('with a form that has %i controls named "shadowRoot"', (count) => {
      it.each(['the page', 'a frame'])('still clears %s and puts it back', (where) => {
        const frame = addFrame(document, '<p>Framed passage</p>').contentDocument!
        const doc = where === 'the page' ? document : frame
        const form = doc.body.appendChild(doc.createElement('form'))
        form.innerHTML = '<input name="shadowRoot">'.repeat(count)
        const { elements } = form
        Object.defineProperty(form, 'shadowRoot', {
          value: count === 1 ? elements[0] : elements.namedItem('shadowRoot')
        })
        expect(form.shadowRoot).not.toBeNull()
        select(document)
        select(frame)

        strip()
        expect([selected(document), selected(frame)]).toEqual(['', ''])
        dispatch({ type: 'RELEASE_CAPTURE_UI' })
        expect([selected(document), selected(frame)]).toEqual(['Report', 'Framed'])

        removeInjectedBirdbrainUi()
        expect([selected(document), selected(frame)]).toEqual(['', ''])
      })
    })

    // The same for the climb from a selection to the elements around it, which would not end.
    describe('with a form that has a control named "parentNode"', () => {
      function formIn(doc: Document, html: string): HTMLFormElement {
        const form = doc.body.appendChild(doc.createElement('form'))
        form.innerHTML = `<input name="parentNode">${html}`
        let reads = 0
        Object.defineProperty(form, 'parentNode', {
          get: () => {
            if (++reads > 9) throw new Error('climbs in a circle')
            return form.querySelector('input')
          }
        })
        return form
      }

      it.each(['the page', 'a frame'])('empties a read-only control in it, in %s', (where) => {
        const frame = addFrame(document, '').contentDocument!
        const doc = where === 'the page' ? document : frame
        const form = formIn(doc, '<input readonly value="Hello">')
        const selection = doc.getSelection()!
        selection.collapse(form, 1)
        const toString = vi.spyOn(selection, 'toString').mockReturnValue('Hello')
        try {
          strip()
        } finally {
          toString.mockRestore()
        }
        expect(selection.rangeCount).toBe(0)
        dispatch({ type: 'RELEASE_CAPTURE_UI' })
      })

      it.each(['the page', 'a frame'])('puts back editable text in it, in %s', (where) => {
        const frame = addFrame(document, '').contentDocument!
        const doc = where === 'the page' ? document : frame
        doc.body.replaceChildren()
        const form = formIn(doc, '<p>Draft reply</p>')
        for (const element of [form, ...form.children]) {
          Object.defineProperty(element, 'isContentEditable', { value: true })
        }
        const focused = vi.spyOn(doc, 'activeElement', 'get').mockReturnValue(form)
        select(doc, 0, 5)
        try {
          strip()
          expect(selected(doc)).toBe('')
          dispatch({ type: 'RELEASE_CAPTURE_UI' })
          expect(selected(doc)).toBe('Draft')
        } finally {
          focused.mockRestore()
        }
      })
    })

    // The document reports a selection in a control as a point before it, as the tests of the
    // page's own controls above state. These stand in the calls the strip makes on it.
    describe('in a control', () => {
      function selectIn(control: HTMLInputElement, at: Element, anchor: number, focus: number) {
        const selection = control.ownerDocument.getSelection()!
        const inner = { anchor, focus }
        const parent = at.parentNode!
        selection.collapse(parent, Array.from(parent.childNodes).indexOf(at))
        Object.defineProperties(selection, {
          direction: { get: () => (inner.anchor <= inner.focus ? 'forward' : 'backward') },
          toString: {
            value: () =>
              control.value.slice(
                Math.min(inner.anchor, inner.focus),
                Math.max(inner.anchor, inner.focus)
              )
          },
          modify: {
            value: (alter: string, direction: string) => {
              const { anchor: a, focus: f } = inner
              if (alter === 'extend') inner.focus += direction === 'forward' ? 1 : -1
              else inner.anchor = inner.focus = Math[direction === 'forward' ? 'max' : 'min'](a, f)
            }
          }
        })
        return inner
      }

      it.each([
        ['', 0, 7],
        ['', 7, 0],
        [' of a web component', 0, 7]
      ])('collapses a focused email input%s and selects again, %i to %i', (where, from, to) => {
        const doc = addFrame(document, '<div></div>').contentDocument!
        const holder = doc.querySelector('div')!
        const input = doc.createElement('input')
        input.type = 'email'
        input.value = 'someone@example.com'
        if (where) holder.attachShadow({ mode: 'open' }).append(input)
        else holder.replaceWith(input)
        input.focus()
        const inner = selectIn(input, where ? holder : input, from, to)

        strip()
        strip()
        expect(inner).toEqual({ anchor: from, focus: from })
        dispatch({ type: 'RELEASE_CAPTURE_UI' })
        expect(inner).toEqual({ anchor: from, focus: to })
        expect(doc.activeElement).toBe(where ? holder : input)
      })

      it("empties a disabled one for good, whatever has the page's focus", () => {
        setPageHtml(`${PAGE_HTML}<button>Search</button>`)
        const doc = addFrame(document, '<input disabled value="Hello">').contentDocument!
        const input = doc.querySelector('input')!
        selectIn(input, input, 1, 4)
        document.querySelector('button')!.focus()
        expect(doc.activeElement).toBe(doc.body)

        strip()
        expect(doc.getSelection()!.rangeCount).toBe(0)
        dispatch({ type: 'RELEASE_CAPTURE_UI' })
        expect(doc.getSelection()!.rangeCount).toBe(0)
      })
    })

    // Chromium moves the focus into an editable area a script selects in only when the frame has
    // the focus. The frame's own focused element is its body in all of these tests.
    describe('in an editable area the operator has left', () => {
      function editorIn(doc: Document): void {
        const editor = doc.querySelector('p')!
        Object.defineProperty(editor, 'isContentEditable', { value: true })
        select(doc)
        expect(doc.activeElement).toBe(doc.body)
      }

      it('puts the selection back when the focus is outside the frame', () => {
        const doc = addFrame(document, '<p>Framed passage</p>').contentDocument!
        editorIn(doc)
        expect(document.activeElement).toBe(document.body)

        strip()
        expect(selected(doc)).toBe('')
        dispatch({ type: 'RELEASE_CAPTURE_UI' })
        expect(selected(doc)).toBe('Framed')
      })

      it('leaves the area without a selection when the focus is in the frame', () => {
        const outer = addFrame(document, '<p>Outer passage</p>')
        const inner = addFrame(outer.contentDocument!, '<p>Framed passage</p>')
        const doc = inner.contentDocument!
        editorIn(doc)
        outer.focus()
        inner.focus()
        expect(document.activeElement).toBe(outer)
        expect(outer.contentDocument!.activeElement).toBe(inner)

        strip()
        dispatch({ type: 'RELEASE_CAPTURE_UI' })
        expect(selected(doc)).toBe('')
      })

      it('puts the selection back when the focus is outside the frame around the frame', () => {
        const outer = addFrame(document, '<p>Outer passage</p>').contentDocument!
        const inner = addFrame(outer, '<p>Framed passage</p>')
        const doc = inner.contentDocument!
        editorIn(doc)
        inner.focus()
        expect(outer.activeElement).toBe(inner)
        // jsdom would take the focus out of the outer frame's document too; Chromium does not.
        const active = vi.spyOn(document, 'activeElement', 'get').mockReturnValue(document.body)
        try {
          strip()
          dispatch({ type: 'RELEASE_CAPTURE_UI' })
        } finally {
          active.mockRestore()
        }
        expect(selected(doc)).toBe('Framed')
      })

      // As in design mode, where the frame's body is what has the focus.
      it('puts the selection back in a focused frame that can be edited as a whole', () => {
        const frame = addFrame(document, '<p>Framed passage</p>')
        const doc = frame.contentDocument!
        for (const element of [doc.documentElement, doc.body]) {
          Object.defineProperty(element, 'isContentEditable', { value: true })
        }
        editorIn(doc)
        frame.focus()
        expect(document.activeElement).toBe(frame)

        strip()
        dispatch({ type: 'RELEASE_CAPTURE_UI' })
        expect(selected(doc)).toBe('Framed')
      })
    })

    it("is emptied by the fallback strip, which passes over another site's frame only", () => {
      const other = addFrame(document, '<p>Other passage</p>').contentDocument!
      const inside = addFrame(other, '<p>Inside passage</p>')
      const outer = addFrame(document, '<p>Outer passage</p>').contentDocument!
      const inner = addFrame(outer, '<p>Nested passage</p>').contentDocument!
      makeOtherSite(0, { 0: inside.contentWindow! })
      const [open, closed] = (['open', 'closed'] as const).map((mode) => {
        const host = document.body.appendChild(document.createElement('div'))
        return addFrame(host.attachShadow({ mode }), '<p>Shadow passage</p>').contentDocument!
      })
      const docs = [document, other, inside.contentDocument!, outer, inner, open, closed]
      docs.forEach((doc) => select(doc))

      const runtimeOnly = chrome
      vi.stubGlobal('chrome', {
        ...chrome,
        dom: { openOrClosedShadowRoot: (element: HTMLElement) => shadowRoots.get(element) ?? null }
      })
      try {
        removeInjectedBirdbrainUi()
      } finally {
        vi.stubGlobal('chrome', runtimeOnly)
      }
      expect(docs.map((doc) => doc.getSelection()!.rangeCount)).toEqual([0, 1, 0, 0, 0, 0, 0])
    })
  })
})

describe("the bar is the page's guest, not its owner", () => {
  it('never adopts or removes a page-owned element carrying the bar id', async () => {
    // An id is not ownership. Adopting the node would break the bar (no shadow
    // root to render into) and the strip that runs before every MHTML and
    // screenshot frame would delete a page element out of the evidence.
    setPageHtml(
      '<main><p>Report abuse to evil@example.com immediately.</p>' +
        `<div id="${SELECTION_BAR_ID}">Page-owned, not ours</div></main>`
    )
    const decoy = document.querySelector<HTMLElement>('main > div')!
    selectParagraph()
    await mouseUp()

    expect(bar()).not.toBeNull()
    expect(bar()).not.toBe(decoy)
    expect(shadowRoots.has(decoy)).toBe(false)

    removeInjectedBirdbrainUi()
    expect(bar()).toBeNull()
    expect(document.body.contains(decoy)).toBe(true)
    expect(decoy.textContent).toBe('Page-owned, not ours')
  })

  it('does not render into a page-forged host carrying the marker', async () => {
    // The marker is not ownership either: rendering into a forged host's open root would hand
    // the page the buttons.
    setPageHtml(
      '<main><p>Report abuse to evil@example.com immediately.</p></main>' +
        `<div ${SELECTION_BAR_MARKER}="${SELECTION_BAR_MARKER_VALUE}"></div>`
    )
    const pageRoot = bar()!.attachShadow({ mode: 'open' })
    selectParagraph()
    await mouseUp()

    expect(pageRoot.querySelector('button')).toBeNull()
  })

  describe('with a page-forged host first in the body (#824)', () => {
    // Raises the bar and returns its host, which bar() no longer finds behind the forged one.
    async function raiseBehindForged(): Promise<HTMLElement> {
      selectParagraph()
      await mouseUp()
      const own = bar()!
      const forged = document.createElement('div')
      forged.setAttribute(SELECTION_BAR_MARKER, SELECTION_BAR_MARKER_VALUE)
      document.body.prepend(forged)
      expect(bar()).toBe(forged)
      return own
    }

    async function openStepIn(host: HTMLElement): Promise<void> {
      operatorClick(shadowRoots.get(host)!.querySelector('[data-action="selector"]')!)
      await flushTimers()
      expect(shadowRoots.get(host)!.querySelector('.confirm')).not.toBeNull()
    }

    it('a strip takes the real step off the page, and release brings it back', async () => {
      const baseline = document.documentElement.outerHTML
      const own = await raiseBehindForged()
      await openStepIn(own)

      expect(dispatch({ type: 'PREPARE_FOR_CAPTURE' })).toContainEqual({ ok: true })
      expect(own.isConnected).toBe(false)
      expect(document.documentElement.outerHTML).toBe(baseline)

      dispatch({ type: 'RELEASE_CAPTURE_UI' })
      expect(confirmStep()!.actions).toEqual(['Cancel', 'Create'])
    })

    it('a strip takes the real bar off the page when the page took its marker', async () => {
      const own = await raiseBehindForged()
      own.removeAttribute(SELECTION_BAR_MARKER)

      dispatch({ type: 'PREPARE_FOR_CAPTURE' })
      expect(own.isConnected).toBe(false)
    })

    it('the unseen cover still goes once a double-click is over', async () => {
      const own = await raiseBehindForged()
      await openStepIn(own)
      expect(shadowRoots.get(own)!.querySelector('.cover')).not.toBeNull()

      await new Promise((resolve) => setTimeout(resolve, 650))
      expect(shadowRoots.get(own)!.querySelector('.cover')).toBeNull()
    })
  })

  it('raises the bar on a page that stops mouseup propagation', async () => {
    // Custom editors routinely swallow mouseup, and they are exactly the pages
    // worth investigating; a bubble-phase listener would never run there.
    document.querySelector('main')!.addEventListener('mouseup', (e) => e.stopPropagation())
    selectParagraph()
    operatorMouseUp(document.querySelector('p')!, { bubbles: true })
    await flushTimers()

    expect(barButtons().map((b) => b.dataset.action)).toEqual(['selector', 'tag', 'quote'])
  })
})

describe('a slow service worker cannot strand the bar on stale text', () => {
  it('renders nothing when the selection collapsed during the state query', async () => {
    let resolveState: ((value: unknown) => void) | null = null
    sendMessageMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveState = resolve
        })
    )

    selectParagraph()
    operatorMouseUp()
    await flushTimers()
    expect(bar()).toBeNull()

    clearSelection()
    resolveState!({ connected: true, activeCaseId: 'case-1' })
    await flushTimers()

    expect(bar()).toBeNull()
  })

  it('renders nothing when the selection was replaced during the state query', async () => {
    setPageHtml(
      '<main><p>Report abuse to evil@example.com immediately.</p>' +
        '<p id="second">A different passage entirely.</p></main>'
    )
    let resolveState: ((value: unknown) => void) | null = null
    sendMessageMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveState = resolve
        })
    )

    selectParagraph()
    operatorMouseUp()
    await flushTimers()

    // The operator moved on before the worker answered
    const range = document.createRange()
    range.selectNodeContents(document.getElementById('second')!)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)

    resolveState!({ connected: true, activeCaseId: 'case-1' })
    await flushTimers()

    // Dropped, not adopted: the mouseup that produced the new selection runs
    // its own pass rather than this continuation inheriting it
    expect(bar()).toBeNull()
  })

  it('still raises when the same passage is re-selected with other line breaks (#1003)', async () => {
    setPageHtml(
      '<main><p>Acme Holdings Ltd\n12 Harbour Road</p>' +
        '<p id="second">Acme Holdings Ltd 12   Harbour\nRoad</p></main>'
    )
    let resolveState: ((value: unknown) => void) | null = null
    sendMessageMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveState = resolve
        })
    )

    selectParagraph()
    operatorMouseUp()
    await flushTimers()

    const range = document.createRange()
    range.selectNodeContents(document.getElementById('second')!)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)

    resolveState!({ ...EXPANDED })
    await flushTimers()

    // The stale check compares collapsed passages, so a layout difference
    // alone is the same offer
    expect(bar()).not.toBeNull()

    // The offer is against the selection on screen now, so a Quote carries
    // that selection's line breaks, not those of the one it replaced
    await clickAction('quote')
    expect(actionRequests).toEqual([
      {
        action: 'quote',
        text: 'Acme Holdings Ltd 12 Harbour Road',
        rawText: 'Acme Holdings Ltd 12   Harbour\nRoad'
      }
    ])
  })
})
