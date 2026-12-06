// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { followSystemTheme } from '@renderer/lib/systemTheme'

function fakeWindow(dark: boolean) {
  const listeners = new Set<() => void>()
  const query = {
    matches: dark,
    addEventListener: vi.fn((_type: string, listener: () => void) => listeners.add(listener)),
    removeEventListener: vi.fn((_type: string, listener: () => void) => listeners.delete(listener))
  }
  const win = { document, matchMedia: vi.fn(() => query) } as unknown as Window
  const change = (next: boolean): void => {
    query.matches = next
    for (const listener of listeners) listener()
  }
  return { win, change, listeners }
}

const isDark = (): boolean => document.documentElement.classList.contains('dark')

afterEach(() => {
  document.documentElement.classList.remove('dark')
})

describe('followSystemTheme', () => {
  it('takes the operating system setting when it starts', () => {
    const { win } = fakeWindow(true)
    followSystemTheme(win)
    expect(win.matchMedia).toHaveBeenCalledWith('(prefers-color-scheme: dark)')
    expect(isDark()).toBe(true)
  })

  it('opens light on a light system, whatever class was there', () => {
    document.documentElement.classList.add('dark')
    followSystemTheme(fakeWindow(false).win)
    expect(isDark()).toBe(false)
  })

  it('follows a change until it is stopped', () => {
    const { win, change, listeners } = fakeWindow(false)
    const stop = followSystemTheme(win)

    change(true)
    expect(isDark()).toBe(true)

    stop()
    expect(listeners.size).toBe(0)
  })
})
