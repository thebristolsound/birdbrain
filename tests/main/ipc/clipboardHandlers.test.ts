import { describe, expect, it, vi } from 'vitest'
import type { IpcCaller } from '@main/ipc/handlers'
import {
  clipboardHandlers,
  MAX_CLIPBOARD_TEXT_CHARS,
  type ClipboardPort
} from '@main/ipc/clipboardHandlers'

const caller: IpcCaller = { send: vi.fn() }

function setup(writeText = vi.fn<ClipboardPort['writeText']>(async () => {})) {
  const handlers = clipboardHandlers({ writeText })
  const write = (text: unknown) => handlers['clipboard:writeText'](caller, text as string)
  return { writeText, write }
}

describe('clipboard:writeText', () => {
  it.each([
    ['a URL', 'https://example.com/evidence?q=1'],
    ['text of the longest length', 'a'.repeat(MAX_CLIPBOARD_TEXT_CHARS)]
  ])('writes %s unchanged', async (_, text) => {
    const { writeText, write } = setup()
    await write(text)
    expect(writeText).toHaveBeenCalledOnce()
    // Not a called-with check, whose failure would print two million characters.
    expect(writeText.mock.calls[0][0] === text).toBe(true)
  })

  it.each([
    ['nothing', undefined],
    ['an empty string', ''],
    ['a number', 42],
    ['a list of strings', ['https://example.com/']],
    ['an object with a length', { length: 1 }],
    ['text over the longest length', 'a'.repeat(MAX_CLIPBOARD_TEXT_CHARS + 1)]
  ])('refuses %s and writes nothing', async (_, text) => {
    const { writeText, write } = setup()
    await expect(write(text)).rejects.toMatchObject({ code: 'INVALID_TEXT' })
    expect(writeText).not.toHaveBeenCalled()
  })

  it('passes on a write the system refuses', async () => {
    const cause = new Error('clipboard unavailable')
    const { write } = setup(vi.fn(async () => Promise.reject(cause)))
    await expect(write('https://example.com/')).rejects.toBe(cause)
  })
})
