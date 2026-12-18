// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react'
import {
  READ_ONLY_TOAST_MS,
  ReadOnlyToast,
  useReadOnlyToast
} from '@renderer/components/captures/annotation/ReadOnlyToast'
import { stubMatchMedia } from './matchMediaStub'

// #2546 and #2547: a try at changing another member's annotation says only they can change it,
// and in a Shared Case points at Layers, where their annotations can be hidden.

beforeEach(() => stubMatchMedia(true))
afterEach(cleanup)

describe('ReadOnlyToast', () => {
  it('says only the member can change it, and opens Layers where there is a Layers tab', () => {
    const onOpenLayers = vi.fn()
    render(<ReadOnlyToast name="J. Lind" onOpenLayers={onOpenLayers} />)
    const toast = screen.getByTestId('annotation-read-only-toast')
    expect(toast.textContent).toBe(
      'Only J. Lind can change this. You can hide it in Layers.Open Layers'
    )
    fireEvent.click(screen.getByRole('button', { name: 'Open Layers' }))
    expect(onOpenLayers).toHaveBeenCalledTimes(1)
  })

  it('says only the first sentence where there is no Layers tab', () => {
    render(<ReadOnlyToast name="J. Lind" />)
    expect(screen.getByTestId('annotation-read-only-toast').textContent).toBe(
      'Only J. Lind can change this.'
    )
    expect(screen.queryByRole('button')).toBeNull()
  })
})

describe('useReadOnlyToast', () => {
  it('shows the message until it times out, and drops it when annotating ends', () => {
    vi.useFakeTimers()
    try {
      const { result, rerender } = renderHook(({ on }) => useReadOnlyToast(on), {
        initialProps: { on: true }
      })
      act(() => result.current.show('J. Lind'))
      expect(result.current.shown).toEqual({ name: 'J. Lind', seq: 1 })
      act(() => vi.advanceTimersByTime(READ_ONLY_TOAST_MS - 1))
      expect(result.current.shown).not.toBeNull()
      act(() => vi.advanceTimersByTime(1))
      expect(result.current.shown).toBeNull()
      act(() => result.current.show('J. Lind'))
      rerender({ on: false })
      expect(result.current.shown).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})
