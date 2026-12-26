// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { DashboardFooter } from '@renderer/components/dashboard/DashboardFooter'

afterEach(cleanup)

describe('DashboardFooter', () => {
  it.each([
    ['Documentation', 'https://docs.birdbrain.cc'],
    ['Changelog', 'https://github.com/thebristolsound/birdbrain/releases'],
    ['GitHub', 'https://github.com/thebristolsound/birdbrain']
  ])('links %s to %s in a new window', (name, href) => {
    render(<DashboardFooter />)

    const link = screen.getByRole('link', { name })
    expect(link.getAttribute('href')).toBe(href)
    expect(link.getAttribute('target')).toBe('_blank')
  })
})
