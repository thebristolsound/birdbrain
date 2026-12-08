// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import { MemberCodeChip } from '@renderer/components/sharing/MemberCodeChip'
import { HUE_CLASSES } from '@renderer/components/sharing/memberModel'

afterEach(cleanup)

describe('MemberCodeChip', () => {
  it('shows the member code and uses its hue for the optional dot', () => {
    const { rerender } = render(<MemberCodeChip code="NK" hue={2} />)
    const chip = screen.getByText('NK')
    expect([...chip.classList]).toEqual(expect.arrayContaining(HUE_CLASSES[2].chip.split(' ')))
    expect(chip.querySelector('span')).toBeNull()

    rerender(<MemberCodeChip code="NK" hue={3} dot />)
    expect([...chip.classList]).toEqual(expect.arrayContaining(HUE_CLASSES[3].chip.split(' ')))
    expect(chip.querySelector('[aria-hidden="true"]')?.classList).toContain(HUE_CLASSES[3].dot)
  })

  it('uses the roster height by default and the requested height for a smaller chip', () => {
    const { rerender } = render(<MemberCodeChip code="AR" hue="accent" />)
    expect(screen.getByText('AR').classList).toContain('h-[18px]')

    rerender(<MemberCodeChip code="AR" hue="accent" size={14} />)
    expect(screen.getByText('AR').classList).toContain('h-3.5')
  })

  it('carries the attribution and extra classes supplied by the caller', () => {
    render(<MemberCodeChip code="AR" hue="accent" title="Captured by you (AR)" className="ml-2" />)
    const chip = screen.getByTitle('Captured by you (AR)')
    expect(chip.textContent).toBe('AR')
    expect(chip.classList).toContain('ml-2')
  })
})
