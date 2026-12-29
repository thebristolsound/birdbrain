// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act, cleanup } from '@testing-library/react'
import type { Capture } from '@shared/types'

const notifySuccess = vi.hoisted(() => vi.fn())
const notifyError = vi.hoisted(() => vi.fn())
const notifyWarn = vi.hoisted(() => vi.fn())

vi.mock('@renderer/lib/notify', () => ({
  notify: { error: notifyError, warn: notifyWarn, success: notifySuccess, info: vi.fn() }
}))

import { copyCaptureUrl, useCopyCaptureUrl } from '@renderer/components/captures/useCopyCaptureUrl'
import { fakeBridge } from '../renderer/fakeBridge'

const capture: Capture = {
  id: 'cap1',
  caseId: 'case1',
  url: 'https://example.com/evidence?q=1',
  title: 'Example',
  hash: 'h',
  timestamp: '2026-08-01T12:00:00.000Z',
  createdAt: '2026-08-01T12:00:01.000Z',
  format: 'mhtml',
  method: 'extension'
}

let writeText: ReturnType<typeof vi.fn>
// The main process's write, for a copy made inside a guest.
let writeFromMain: ReturnType<typeof vi.fn>
// The live subscriptions to the main process's report of a copy key pressed inside a guest.
let guestCopyUrl: Set<() => void>

function stubClipboard(impl: () => Promise<void>) {
  writeText = vi.fn(impl)
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
}

function press(key: string, init: KeyboardEventInit = {}, target?: HTMLElement) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
  ;(target ?? document.body).dispatchEvent(event)
  return event
}

// jsdom's Selection is always collapsed unless a range is added, which is the
// state this stub reproduces without touching the real DOM selection.
function stubSelection(isCollapsed: boolean) {
  vi.spyOn(window, 'getSelection').mockReturnValue({ isCollapsed } as Selection)
}

beforeEach(() => {
  stubClipboard(async () => undefined)
  guestCopyUrl = new Set()
  writeFromMain = vi.fn(async () => undefined)
  fakeBridge({
    clipboard: { writeText: writeFromMain },
    onGuestCopyUrl: (callback: () => void) => {
      guestCopyUrl.add(callback)
      return () => guestCopyUrl.delete(callback)
    }
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  notifySuccess.mockReset()
  notifyError.mockReset()
  notifyWarn.mockReset()
})

describe('copyCaptureUrl', () => {
  it('puts the URL on the clipboard and confirms it', async () => {
    await copyCaptureUrl(capture.url)

    expect(writeText).toHaveBeenCalledWith('https://example.com/evidence?q=1')
    expect(notifySuccess).toHaveBeenCalledWith('Copied URL')
    expect(notifyError).not.toHaveBeenCalled()
  })

  it('says so when the clipboard refuses the write', async () => {
    const cause = new Error('NotAllowedError')
    stubClipboard(async () => {
      throw cause
    })

    await copyCaptureUrl(capture.url)

    expect(notifySuccess).not.toHaveBeenCalled()
    expect(notifyError).toHaveBeenCalledOnce()
    const [message, opts] = notifyError.mock.calls[0]
    // A fixed literal, not a template: notify keys its toast id off the message
    // so repeats collapse onto one, and interpolating the URL would stack a
    // separate toast per capture instead. Same contract as the route's
    // open-external failure.
    expect(message).toBe("Couldn't copy the URL to your clipboard")
    expect(opts.cause).toBe(cause)
  })

  it('writes nothing for an empty stored URL, and says so', async () => {
    await copyCaptureUrl('')

    expect(writeText).not.toHaveBeenCalled()
    expect(notifySuccess).not.toHaveBeenCalled()
    expect(notifyWarn).toHaveBeenCalledExactlyOnceWith(
      'Nothing was copied: the stored URL is empty'
    )
  })
})

describe('useCopyCaptureUrl', () => {
  it('copies the capture URL on ctrl+C and consumes the event', async () => {
    renderHook(() => useCopyCaptureUrl(capture))

    const event = press('c', { ctrlKey: true })

    expect(event.defaultPrevented).toBe(true)
    expect(writeText).toHaveBeenCalledWith(capture.url)
    expect(writeFromMain).not.toHaveBeenCalled()
  })

  it('accepts the cmd modifier as well, for macOS', async () => {
    renderHook(() => useCopyCaptureUrl(capture))

    press('c', { metaKey: true })

    expect(writeText).toHaveBeenCalledWith(capture.url)
  })

  it('returns a callback the actions menu can invoke without the keyboard', async () => {
    const { result } = renderHook(() => useCopyCaptureUrl(capture))

    await act(async () => result.current())

    expect(writeText).toHaveBeenCalledWith(capture.url)
    expect(notifySuccess).toHaveBeenCalledWith('Copied URL')
  })

  it('does nothing at all with no capture selected', () => {
    const { result } = renderHook(() => useCopyCaptureUrl(null))

    const event = press('c', { ctrlKey: true })
    act(() => result.current())

    expect(event.defaultPrevented).toBe(false)
    expect(writeText).not.toHaveBeenCalled()
    expect(notifyWarn).not.toHaveBeenCalled()
  })

  it('copies nothing from the menu for a capture carrying no URL, and says so', async () => {
    const { result } = renderHook(() => useCopyCaptureUrl({ ...capture, url: '' }))

    await act(async () => result.current())

    expect(writeText).not.toHaveBeenCalled()
    expect(notifySuccess).not.toHaveBeenCalled()
    expect(notifyWarn).toHaveBeenCalledExactlyOnceWith(
      'Nothing was copied: the stored URL is empty'
    )
  })

  it('says so on ctrl+C for a capture carrying no URL, rather than going silent', () => {
    renderHook(() => useCopyCaptureUrl({ ...capture, url: '' }))

    const event = press('c', { ctrlKey: true })

    expect(event.defaultPrevented).toBe(true)
    expect(writeText).not.toHaveBeenCalled()
    expect(notifyWarn).toHaveBeenCalledExactlyOnceWith(
      'Nothing was copied: the stored URL is empty'
    )
  })

  it('leaves a real text selection to the native copy', () => {
    stubSelection(false)
    renderHook(() => useCopyCaptureUrl(capture))

    const event = press('c', { ctrlKey: true })

    expect(event.defaultPrevented).toBe(false)
    expect(writeText).not.toHaveBeenCalled()
  })

  it('copies when the selection object exists but is collapsed', () => {
    stubSelection(true)
    renderHook(() => useCopyCaptureUrl(capture))

    press('c', { ctrlKey: true })

    expect(writeText).toHaveBeenCalledWith(capture.url)
  })

  it.each([
    ['an input', document.createElement('input')],
    ['a textarea', document.createElement('textarea')]
  ])('leaves %s to the native copy', (_label, element) => {
    document.body.appendChild(element)
    renderHook(() => useCopyCaptureUrl(capture))

    press('c', { ctrlKey: true }, element)

    expect(writeText).not.toHaveBeenCalled()
    element.remove()
  })

  it('leaves a contenteditable — the note editor — to the native copy', () => {
    const editable = document.createElement('div')
    editable.contentEditable = 'true'
    // jsdom does not implement contenteditable behaviour, so isContentEditable
    // stays false unless it is defined here.
    Object.defineProperty(editable, 'isContentEditable', { value: true })
    document.body.appendChild(editable)
    renderHook(() => useCopyCaptureUrl(capture))

    press('c', { ctrlKey: true }, editable)

    expect(writeText).not.toHaveBeenCalled()
    editable.remove()
  })

  it.each([
    ['a bare c', { ctrlKey: false }],
    ['the shift variant', { ctrlKey: true, shiftKey: true }],
    ['the alt variant', { ctrlKey: true, altKey: true }],
    ['a held-down repeat', { ctrlKey: true, repeat: true }]
  ])('ignores %s', (_label, init) => {
    renderHook(() => useCopyCaptureUrl(capture))

    press('c', init)

    expect(writeText).not.toHaveBeenCalled()
  })

  it('ignores an event another handler has already consumed', () => {
    renderHook(() => useCopyCaptureUrl(capture))
    const event = new KeyboardEvent('keydown', {
      key: 'c',
      ctrlKey: true,
      bubbles: true,
      cancelable: true
    })
    event.preventDefault()

    document.body.dispatchEvent(event)

    expect(writeText).not.toHaveBeenCalled()
  })

  it('stops copying once the surface unmounts', () => {
    const { unmount } = renderHook(() => useCopyCaptureUrl(capture))

    unmount()
    press('c', { ctrlKey: true })

    expect(writeText).not.toHaveBeenCalled()
  })

  it('follows the selection to another capture', () => {
    const { rerender } = renderHook(({ c }: { c: Capture }) => useCopyCaptureUrl(c), {
      initialProps: { c: capture }
    })

    rerender({ c: { ...capture, id: 'cap2', url: 'https://example.com/second' } })
    press('c', { ctrlKey: true })

    expect(writeText).toHaveBeenCalledExactlyOnceWith('https://example.com/second')
  })

  // #915: a key pressed inside a page viewer's guest arrives from the main process.
  describe('a copy key pressed inside a guest', () => {
    const pressInGuest = () => act(async () => guestCopyUrl.forEach((callback) => callback()))

    it('copies the capture URL and says so once', async () => {
      renderHook(() => useCopyCaptureUrl(capture))

      await pressInGuest()

      expect(writeFromMain).toHaveBeenCalledExactlyOnceWith(capture.url)
      expect(notifySuccess).toHaveBeenCalledExactlyOnceWith('Copied URL')
    })

    // The guest has the focus, so the browser refuses this document's own write.
    it('never asks the browser to write', async () => {
      renderHook(() => useCopyCaptureUrl(capture))

      await pressInGuest()

      expect(writeText).not.toHaveBeenCalled()
      expect(notifyError).not.toHaveBeenCalled()
    })

    it('says so when the main process refuses the write', async () => {
      writeFromMain.mockRejectedValueOnce({ message: 'refused', code: 'INVALID_TEXT' })
      renderHook(() => useCopyCaptureUrl(capture))

      await pressInGuest()

      expect(notifySuccess).not.toHaveBeenCalled()
      expect(notifyError).toHaveBeenCalledExactlyOnceWith(
        "Couldn't copy the URL to your clipboard",
        { cause: expect.objectContaining({ message: 'refused' }) }
      )
    })

    it('says so for a capture carrying no URL', async () => {
      renderHook(() => useCopyCaptureUrl({ ...capture, url: '' }))

      await pressInGuest()

      expect(writeFromMain).not.toHaveBeenCalled()
      expect(notifyWarn).toHaveBeenCalledExactlyOnceWith(
        'Nothing was copied: the stored URL is empty'
      )
    })

    it('copies nothing with no capture selected', async () => {
      renderHook(() => useCopyCaptureUrl(null))

      await pressInGuest()

      expect(writeFromMain).not.toHaveBeenCalled()
      expect(notifyWarn).not.toHaveBeenCalled()
    })

    it('follows the selection to another capture', async () => {
      const { rerender } = renderHook(({ c }: { c: Capture }) => useCopyCaptureUrl(c), {
        initialProps: { c: capture }
      })

      rerender({ c: { ...capture, id: 'cap2', url: 'https://example.com/second' } })
      await pressInGuest()

      expect(writeFromMain).toHaveBeenCalledExactlyOnceWith('https://example.com/second')
    })

    it('stops listening once the surface unmounts', async () => {
      const { unmount } = renderHook(() => useCopyCaptureUrl(capture))
      expect(guestCopyUrl.size).toBe(1)

      unmount()
      await pressInGuest()

      expect(guestCopyUrl.size).toBe(0)
      expect(writeFromMain).not.toHaveBeenCalled()
    })
  })
})
