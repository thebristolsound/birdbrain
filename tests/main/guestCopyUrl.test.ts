import { describe, it, expect, vi } from 'vitest'
import { forwardGuestCopyUrl, type CopyUrlGuest } from '@main/guestCopyUrl'
import { IPC_CHANNELS } from '@shared/ipc'

// What the guest's debugger answers when asked whether nothing is selected. The expression itself
// runs in a real guest in e2e/mhtml-link-interactivity.spec.ts.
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
