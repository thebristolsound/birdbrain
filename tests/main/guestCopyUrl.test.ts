import { describe, it, expect, vi } from 'vitest'
// @ts-expect-error jsdom ships no types, and this project has no DOM lib to type a document with.
import { JSDOM } from 'jsdom'
import { forwardGuestCopyUrl, NOTHING_SELECTED, type CopyUrlGuest } from '@main/guestCopyUrl'
import { IPC_CHANNELS } from '@shared/ipc'

// What the guest's debugger answers when asked whether nothing is selected. The expression itself
// runs in a jsdom document below, and in a real guest in e2e/mhtml-link-interactivity.spec.ts.
const EMPTY = async () => ({ result: { type: 'boolean', value: true } })
const SELECTED = async () => ({ result: { type: 'boolean', value: false } })

interface Setup {
  evaluate?: () => Promise<unknown>
  attach?: () => void
  hosted?: boolean
}

// Stands in for a webview's WebContents, its debugger and the window that holds it.
function fakeGuest({ evaluate = EMPTY, attach = () => {}, hosted = true }: Setup = {}) {
  const host = {
    isDestroyed: vi.fn(() => false),
    send: vi.fn<(channel: string, ...args: unknown[]) => void>()
  }
  const dbg = {
    attach: vi.fn(attach),
    detach: vi.fn(),
    sendCommand: vi.fn<CopyUrlGuest['debugger']['sendCommand']>(async (method) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main-frame' } } }
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 42 }
      return evaluate()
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
      expect.objectContaining({ contextId: 42 })
    )
  })

  it.each([
    ['a selection, an editable focus or a focused frame', SELECTED],
    ['an evaluate error', async () => ({ result: { type: 'object' }, exceptionDetails: {} })],
    ['a refused command', async () => Promise.reject(new Error('target closed'))]
  ])('sends nothing for %s, and leaves the key alone', async (_, evaluate) => {
    const { host, dbg, press } = fakeGuest({ evaluate })
    expect(await press()).toBe(0)
    expect(host.send).not.toHaveBeenCalled()
    expect(dbg.detach).toHaveBeenCalledOnce()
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
  attachShadow(init: { mode: string }): {
    innerHTML: string
    firstElementChild: PageElement
    activeElement: PageElement | null
  }
}
interface PageDocument {
  activeElement: PageElement | null
  getSelection(): { selectAllChildren(element: PageElement): void }
}
type Arrange = (document: PageDocument, element: PageElement) => void

describe('NOTHING_SELECTED', () => {
  // Evaluates the expression in a document that `arrange` has put in one state.
  function evaluate(body: string, arrange: Arrange = () => {}) {
    const { window } = new JSDOM(`<body>${body}</body>`, { runScripts: 'outside-only' })
    arrange(window.document, window.document.body.firstElementChild)
    return window.eval(NOTHING_SELECTED)
  }
  const focus: Arrange = (document, element) => {
    element.focus()
    // An element that never took the focus would leave the case testing the body again.
    expect(document.activeElement).toBe(element)
  }
  const select: Arrange = (document, element) => document.getSelection().selectAllChildren(element)

  it('is true with nothing selected and the focus on the body', () => {
    expect(evaluate('<p>text</p>')).toBe(true)
  })

  it('is true with the focus on a link', () => {
    expect(evaluate('<a href="https://example.com/">link</a>', focus)).toBe(true)
  })

  it.each(['<input>', '<textarea></textarea>', '<iframe tabindex="0"></iframe>'])(
    'is false with the focus on %s',
    (element) => {
      expect(evaluate(element, focus)).toBe(false)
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

  // The open root's host can take focus itself, so only the walk into the tree finds the field.
  // A closed root hides the field, and its host cannot take focus, which is what gives it away.
  it.each(['open', 'closed'])(
    'is false with a field focused in a shadow root that is %s',
    (mode) => {
      const host = mode === 'open' ? '<div tabindex="0"></div>' : '<div></div>'
      const value = evaluate(host, (document, element) => {
        const root = element.attachShadow({ mode })
        root.innerHTML = '<input>'
        root.firstElementChild.focus()
        expect(root.activeElement).toBe(root.firstElementChild)
        expect(document.activeElement).toBe(element)
      })
      expect(value).toBe(false)
    }
  )

  it.each([
    ['text', '<p>text</p>'],
    ['an image alone', '<p><img alt=""></p>']
  ])('is false with %s selected', (_, body) => {
    expect(evaluate(body, select)).toBe(false)
  })
})
