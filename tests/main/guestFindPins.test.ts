import { describe, it, expect, vi } from 'vitest'
import { forwardGuestFindPins, type FindPinsGuest } from '@main/guestFindPins'
import { IPC_CHANNELS } from '@shared/ipc'

// Stands in for a webview's WebContents and the window that holds it.
function fakeGuest(hosted = true) {
  const host = { send: vi.fn<(channel: string, ...args: unknown[]) => void>() }
  let listener: Parameters<FindPinsGuest['on']>[1] = () => {}
  const guest: FindPinsGuest = {
    id: 7,
    hostWebContents: hosted ? host : null,
    on: (_event, added) => {
      listener = added
    }
  }
  forwardGuestFindPins(guest)
  const press = (input: Partial<Parameters<typeof listener>[1]>) => {
    const preventDefault = vi.fn()
    listener(
      { preventDefault },
      {
        type: 'keyDown',
        key: 'F',
        shift: true,
        control: true,
        alt: false,
        meta: false,
        isAutoRepeat: false,
        ...input
      }
    )
    return preventDefault.mock.calls.length
  }
  return { host, press }
}

// #2548: the search opens from anywhere in an open Case, and a key pressed inside a stored page or a
// Wayback page never reaches the document around it.
describe('forwardGuestFindPins', () => {
  it.each([
    ['Ctrl+Shift+F', {}],
    ['Cmd+Shift+F', { control: false, meta: true }],
    ['the keys with Caps Lock on', { key: 'f' }]
  ])('tells the host of %s, and keeps it from the page', (_, input) => {
    const { host, press } = fakeGuest()
    expect(press(input)).toBe(1)
    expect(host.send).toHaveBeenCalledExactlyOnceWith(IPC_CHANNELS.GUEST_FIND_PINS, {
      guestWebContentsId: 7
    })
  })

  it.each([
    ['Ctrl+F', { shift: false }],
    ['Shift+F', { control: false }],
    ['Ctrl+Alt+Shift+F', { alt: true }],
    ['Ctrl+Shift+G', { key: 'G' }],
    ['the key going up', { type: 'keyUp' }]
  ])('leaves %s to the page', (_, input) => {
    const { host, press } = fakeGuest()
    expect(press(input)).toBe(0)
    expect(host.send).not.toHaveBeenCalled()
  })

  it('reports a held key once', () => {
    const { host, press } = fakeGuest()
    press({})
    expect(press({ isAutoRepeat: true })).toBe(1)
    expect(host.send).toHaveBeenCalledOnce()
  })

  it('sends nothing from a guest with no host', () => {
    expect(() => fakeGuest(false).press({})).not.toThrow()
  })
})
