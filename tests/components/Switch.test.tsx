// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Switch } from '@renderer/components/ui'
import { stubMatchMedia } from './matchMediaStub'

beforeEach(() => stubMatchMedia(false))
afterEach(cleanup)

describe('Switch', () => {
  it.each([true, false])('reads its state and asks for the other one (checked: %s)', (checked) => {
    const onChange = vi.fn()
    render(<Switch aria-label="Pins" checked={checked} onChange={onChange} />)

    const control = screen.getByRole('switch', { name: 'Pins' })
    expect(control.getAttribute('aria-checked')).toBe(String(checked))
    fireEvent.click(control)
    expect(onChange.mock.calls).toEqual([[!checked]])
  })

  it('fades its track only when motion is not reduced', () => {
    const track = () => screen.getByRole('switch').firstElementChild?.className ?? ''
    render(<Switch aria-label="Pins" checked onChange={vi.fn()} />)
    expect(track()).toContain('transition-colors')
    cleanup()

    stubMatchMedia(true)
    render(<Switch aria-label="Pins" checked onChange={vi.fn()} />)
    expect(track()).toContain('bg-accent-fill')
    expect(track()).not.toContain('transition-colors')
  })
})
