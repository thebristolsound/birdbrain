// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { NetworkNotice } from '@renderer/components/sharing/NetworkNotice'

afterEach(cleanup)

const TITLE = 'Teammates and the relay can see this computer’s network addresses'

// Ruling 1 of 2026-10-10: the notice shows whenever the Egress is not Direct,
// and an unreadable Egress counts as not Direct.
describe('NetworkNotice', () => {
  it('renders nothing for a Direct egress', () => {
    render(<NetworkNotice egress="direct" />)
    expect(screen.queryByTestId('network-notice')).toBeNull()
  })

  it('renders nothing before the setting has loaded', () => {
    render(<NetworkNotice egress={undefined} />)
    expect(screen.queryByTestId('network-notice')).toBeNull()
  })

  it.each(['proxy', 'tor', 'unavailable'])('shows the whole notice for the %s egress', (kind) => {
    render(<NetworkNotice egress={kind} />)
    expect(screen.getByText(TITLE)).toBeTruthy()
    expect(
      screen.getByText(
        'Sync does not use the Egress: it connects from this computer directly. Members receive ' +
          'every network address this computer has, a system VPN’s included, and the relay sees ' +
          'the one you reach it from. No setting changes this. If these addresses must stay ' +
          'private, do not share or join a Case on this computer.'
      )
    ).toBeTruthy()
  })

  it('has no dismiss control and warning tint, never danger', () => {
    render(<NetworkNotice egress="tor" />)
    expect(screen.queryByRole('button')).toBeNull()
    const notice = screen.getByTestId('network-notice')
    expect(notice.className).toContain('border-warning-line')
    expect(notice.className).not.toMatch(/danger/)
  })
})
