// @vitest-environment jsdom
// The options page's choice of what a page shows for selected text (#2954).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { SelectionBarSection } from '@extension/options/SelectionBarSection'

let stored: Record<string, unknown>
const sendMessage = vi.fn()

const radio = (name: string) => screen.getByRole<HTMLInputElement>('radio', { name })
const chosen = () =>
  screen
    .getAllByRole<HTMLInputElement>('radio')
    .filter(({ checked }) => checked)
    .map((input) => input.closest('label')!.querySelector('span span')!.textContent)

beforeEach(() => {
  stored = {}
  sendMessage.mockReset().mockResolvedValue({ ok: true })
  vi.stubGlobal('chrome', {
    runtime: { sendMessage },
    storage: { local: { get: () => Promise.resolve(stored) } }
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('the selection bar setting', () => {
  it('starts on the icon in a browser where nothing was chosen', async () => {
    render(<SelectionBarSection />)
    await waitFor(() => expect(chosen()).toEqual(['Icon']))
    expect(screen.getByRole('radiogroup', { name: 'When you select text on a page' })).toBeTruthy()
  })

  it("shows this browser's stored choice", async () => {
    stored = { birdbrainSelectionBar: 'off' }
    render(<SelectionBarSection />)
    await waitFor(() => expect(chosen()).toEqual(['Off']))
  })

  it('hands a new choice to the service worker', async () => {
    render(<SelectionBarSection />)
    await waitFor(() => expect(chosen()).toEqual(['Icon']))
    fireEvent.click(radio('Always expanded'))
    await waitFor(() => expect(chosen()).toEqual(['Always expanded']))
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith({
      type: 'SET_SELECTION_BAR',
      mode: 'expanded'
    })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it.each([
    ['refuses', () => Promise.resolve({ ok: false })],
    ['does not answer', () => Promise.reject(new Error('no receiver'))]
  ])('goes back to the old choice and says so when the worker %s', async (_how, answer) => {
    sendMessage.mockImplementation(answer)
    render(<SelectionBarSection />)
    await waitFor(() => expect(chosen()).toEqual(['Icon']))
    fireEvent.click(radio('Off'))
    expect((await screen.findByRole('alert')).textContent).toBe(
      'The choice was not saved. Try again.'
    )
    expect(chosen()).toEqual(['Icon'])
  })
})
