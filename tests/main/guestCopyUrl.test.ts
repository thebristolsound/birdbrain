import { describe, it, expect, vi } from 'vitest'
// @ts-expect-error jsdom ships no types, and this project has no DOM lib to type a document with.
import { JSDOM } from 'jsdom'
import { forwardGuestCopyUrl, NOTHING_SELECTED, type CopyUrlGuest } from '@main/guestCopyUrl'
import { IPC_CHANNELS } from '@shared/ipc'

// What the guest's debugger answers when asked whether nothing is selected. The expression itself
// runs in a jsdom document below, and in a real guest in e2e/mhtml-link-interactivity.spec.ts.
const EMPTY = async () => ({ result: { type: 'boolean', value: true } })
const SELECTED = async () => ({ result: { type: 'boolean', value: false } })
// The answer that names the focused element, which the forwarder then has described.
const FOCUSED = async () => ({ result: { type: 'object', subtype: 'node', objectId: 'focused' } })

interface Setup {
  evaluate?: (expression: string) => Promise<unknown>
  // The kinds of shadow root the focused element has, in the DevTools protocol's words.
  shadowRoots?: string[]
  attach?: () => void
  hosted?: boolean
}

// Stands in for a webview's WebContents, its debugger and the window that holds it.
function fakeGuest({
  evaluate = EMPTY,
  shadowRoots,
  attach = () => {},
  hosted = true
}: Setup = {}) {
  const host = {
    isDestroyed: vi.fn(() => false),
    send: vi.fn<(channel: string, ...args: unknown[]) => void>()
  }
  const dbg = {
    attach: vi.fn(attach),
    detach: vi.fn(),
    sendCommand: vi.fn<CopyUrlGuest['debugger']['sendCommand']>(async (method, params) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main-frame' } } }
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 42 }
      if (method === 'DOM.describeNode') {
        expect(params).toEqual({ objectId: 'focused' })
        return { node: { shadowRoots: shadowRoots?.map((type) => ({ shadowRootType: type })) } }
      }
      return evaluate((params as { expression: string }).expression)
    })
  }
  const isDestroyed = vi.fn(() => false)
  let listener: Parameters<CopyUrlGuest['on']>[1] = () => {}
  forwardGuestCopyUrl({
    id: 7,
    hostWebContents: hosted ? host : null,
    debugger: dbg,
    isDestroyed,
    on: (_event, added) => {
      listener = added
    }
  })
  // Returns how often the key was kept from the page, once the read it started has settled.
  const press = async (input: Partial<Parameters<typeof listener>[1]> = {}) => {
    const preventDefault = vi.fn()
    listener(
      { preventDefault },
      {
        type: 'keyDown',
        key: 'c',
        shift: false,
        control: true,
        alt: false,
        meta: false,
        isAutoRepeat: false,
        ...input
      }
    )
    await new Promise((resolve) => setImmediate(resolve))
    return preventDefault.mock.calls.length
  }
  return { host, dbg, isDestroyed, press }
}

// #915: a key pressed inside a page viewer never reaches the document around it.
describe('forwardGuestCopyUrl', () => {
  it.each([
    ['Ctrl+C', {}],
    ['Cmd+C', { control: false, meta: true }],
    ['the keys with Caps Lock on', { key: 'C' }]
  ])('tells the host of %s with nothing selected, and leaves the key alone', async (_, input) => {
    const { host, dbg, press } = fakeGuest()
    expect(await press(input)).toBe(0)
    expect(host.send).toHaveBeenCalledExactlyOnceWith(IPC_CHANNELS.GUEST_COPY_URL, {
      guestWebContentsId: 7
    })
    expect(dbg.detach).toHaveBeenCalledOnce()
  })

  // The Wayback guest runs the page's scripts, which could replace getSelection in their own world.
  it('reads the selection in an isolated world of the main frame', async () => {
    const { dbg, press } = fakeGuest()
    await press()
    expect(dbg.sendCommand).toHaveBeenCalledWith(
      'Page.createIsolatedWorld',
      expect.objectContaining({ frameId: 'main-frame' })
    )
    expect(dbg.sendCommand).toHaveBeenCalledWith(
      'Runtime.evaluate',
      expect.objectContaining({ contextId: 42, expression: NOTHING_SELECTED })
    )
  })

  it.each([
    ['an answer that something is selected', SELECTED],
    ['an evaluate error', async () => ({ result: { type: 'object' }, exceptionDetails: {} })],
    ['a refused command', async () => Promise.reject(new Error('target closed'))]
  ])('sends nothing for %s, and leaves the key alone', async (_, evaluate) => {
    const { host, dbg, press } = fakeGuest({ evaluate })
    expect(await press()).toBe(0)
    expect(host.send).not.toHaveBeenCalled()
    expect(dbg.detach).toHaveBeenCalledOnce()
  })

  // A closed root hides a field or a frame that has the focus, and what is selected in it. The
  // expression runs in a page whose host can take focus itself, so nothing else gives it away.
  it.each([
    ['nothing', 'a closed shadow root', ['closed'], 0],
    ['the event', 'no shadow root', undefined, 1],
    ['the event', "the browser's own shadow root", ['user-agent'], 1]
  ])('sends %s with the focus on an element with %s', async (_, __, shadowRoots, sent) => {
    const { window } = new JSDOM('<body><div tabindex="0"></div></body>', {
      runScripts: 'outside-only'
    })
    const element = window.document.body.firstElementChild
    if (shadowRoots?.includes('closed')) {
      const root = element.attachShadow({ mode: 'closed' })
      root.innerHTML = '<input>'
      root.firstElementChild.focus()
    } else element.focus()
    expect(window.document.activeElement).toBe(element)
    const { host, dbg, press } = fakeGuest({
      evaluate: async (expression) => {
        const value = window.eval(expression)
        return value === element ? FOCUSED() : { result: { type: typeof value, value } }
      },
      shadowRoots
    })
    await press()
    expect(host.send).toHaveBeenCalledTimes(sent)
    expect(dbg.detach).toHaveBeenCalledOnce()
  })

  it.each([
    ['sends the event for an answer after one second', 1000, 1],
    ['sends nothing for an answer that takes longer', 1001, 0]
  ])('%s', async (_, elapsed, sent) => {
    vi.useFakeTimers({ toFake: ['performance'] })
    try {
      let answer: (value: unknown) => void = () => {}
      const { host, dbg, press } = fakeGuest({
        evaluate: () => new Promise((resolve) => (answer = resolve))
      })
      await press()
      vi.advanceTimersByTime(elapsed)
      answer(await EMPTY())
      await new Promise((resolve) => setImmediate(resolve))
      expect(dbg.detach).toHaveBeenCalledOnce()
      expect(host.send).toHaveBeenCalledTimes(sent)
    } finally {
      vi.useRealTimers()
    }
  })

  it('sends nothing when the debugger is taken, and leaves that session attached', async () => {
    const { host, dbg, press } = fakeGuest({
      attach: () => {
        throw new Error('Debugger is already attached to the target')
      }
    })
    expect(await press()).toBe(0)
    expect(host.send).not.toHaveBeenCalled()
    expect(dbg.detach).not.toHaveBeenCalled()
  })

  it.each([
    ['Ctrl+Shift+C', { shift: true }],
    ['Ctrl+Alt+C', { alt: true }],
    ['a plain C', { control: false }],
    ['Ctrl+X', { key: 'x' }],
    ['the key going up', { type: 'keyUp' }],
    ['a held key repeating', { isAutoRepeat: true }]
  ])('reads and sends nothing for %s', async (_, input) => {
    const { host, dbg, press } = fakeGuest()
    expect(await press(input)).toBe(0)
    expect(dbg.attach).not.toHaveBeenCalled()
    expect(host.send).not.toHaveBeenCalled()
  })

  it('answers presses that overlap with one event, and a later press with another', async () => {
    let answer: (value: unknown) => void = () => {}
    const { host, dbg, press } = fakeGuest({
      evaluate: () => new Promise((resolve) => (answer = resolve))
    })
    await press()
    await press()
    expect(dbg.attach).toHaveBeenCalledOnce()
    answer(await EMPTY())
    await vi.waitFor(() => expect(host.send).toHaveBeenCalledOnce())
    await press()
    answer(await EMPTY())
    await vi.waitFor(() => expect(host.send).toHaveBeenCalledTimes(2))
  })

  it.each(['guest', 'host'] as const)('sends nothing once the %s is destroyed', async (gone) => {
    const { host, isDestroyed, press } = fakeGuest()
    ;(gone === 'guest' ? isDestroyed : host.isDestroyed).mockReturnValue(true)
    await press()
    expect(host.send).not.toHaveBeenCalled()
  })

  it('sends nothing from a guest with no host', async () => {
    const { dbg, press } = fakeGuest({ hosted: false })
    await expect(press()).resolves.toBe(0)
    expect(dbg.detach).toHaveBeenCalledOnce()
  })
})

// What the cases below use of a jsdom document.
interface PageElement {
  focus(): void
  remove(): void
  attachShadow(init: { mode: string }): {
    innerHTML: string
    firstElementChild: PageElement
    activeElement: PageElement | null
  }
}
interface PageDocument {
  activeElement: PageElement | null
  body: PageElement & { replaceChildren(element: PageElement): void }
  createElement(tag: string): PageElement & { tabIndex: number }
  getSelection(): { selectAllChildren(element: PageElement): void }
}
type Arrange = (document: PageDocument, element: PageElement) => void

describe('NOTHING_SELECTED', () => {
  function open(body: string) {
    const { window } = new JSDOM(`<body>${body}</body>`, { runScripts: 'outside-only' })
    return { window, document: window.document as PageDocument }
  }
  // Evaluates the expression in a document that `arrange` has put in one state.
  function evaluate(body: string, arrange: Arrange = () => {}) {
    const { window, document } = open(body)
    arrange(document, window.document.body.firstElementChild)
    return window.eval(NOTHING_SELECTED)
  }
  const focus: Arrange = (document, element) => {
    element.focus()
    // An element that never took the focus would leave the case testing the body again.
    expect(document.activeElement).toBe(element)
  }
  const select: Arrange = (document, element) => document.getSelection().selectAllChildren(element)

  // A body can hold a closed shadow root too, so it is named like any other element.
  it('is the body with nothing selected and the focus there', () => {
    const { window, document } = open('<p>text</p>')
    expect(window.eval(NOTHING_SELECTED)).toBe(document.body)
  })

  it.each(['<a href="https://example.com/">link</a>', '<main tabindex="-1"></main>'])(
    'is the focused element with the focus on %s',
    (body) => {
      const { window, document } = open(body)
      focus(document, window.document.body.firstElementChild)
      expect(window.eval(NOTHING_SELECTED)).toBe(document.activeElement)
    }
  )

  it('is true in a document where nothing can have the focus', () => {
    const value = evaluate('', (document) => {
      document.body.remove()
      expect(document.activeElement).toBeNull()
    })
    expect(value).toBe(true)
  })

  it.each(['input', 'textarea', 'iframe', 'frame', 'object', 'embed'])(
    'is false with the focus on an element of type %s',
    (tag) => {
      const value = evaluate('', (document) => {
        // The parser drops a frame that is outside a frameset.
        const element = document.createElement(tag)
        element.tabIndex = 0
        document.body.replaceChildren(element)
        focus(document, element)
      })
      expect(value).toBe(false)
    }
  )

  it('is false with the focus on an editable element', () => {
    const value = evaluate('<div contenteditable tabindex="0"></div>', (document, element) => {
      // jsdom has no isContentEditable.
      Object.defineProperty(element, 'isContentEditable', { value: true })
      focus(document, element)
    })
    expect(value).toBe(false)
  })

  // The host can take focus itself, so only the walk into the tree finds the field.
  it('is false with a field focused in an open shadow root', () => {
    const value = evaluate('<div tabindex="0"></div>', (document, element) => {
      const root = element.attachShadow({ mode: 'open' })
      root.innerHTML = '<input>'
      root.firstElementChild.focus()
      expect(root.activeElement).toBe(root.firstElementChild)
      expect(document.activeElement).toBe(element)
    })
    expect(value).toBe(false)
  })

  it.each([
    ['text', '<p>text</p>'],
    ['an image alone', '<p><img alt=""></p>']
  ])('is false with %s selected', (_, body) => {
    expect(evaluate(body, select)).toBe(false)
  })

  // Chromium reports a selection inside a shadow tree this way, which jsdom does not.
  it('is false with a selection that reads as collapsed and has text', () => {
    const { window } = open('<p>text</p>')
    window.getSelection = () => ({ isCollapsed: true, toString: () => 'text' })
    expect(window.eval(NOTHING_SELECTED)).toBe(false)
  })
})
