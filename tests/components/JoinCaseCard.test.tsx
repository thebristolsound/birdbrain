import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { JoinCaseCard } from '@renderer/components/dashboard/cases/JoinCaseCard'
import { fakeBridge } from '../renderer/fakeBridge'
import { refusal, settings } from './sharingFixtures'

afterEach(cleanup)

function setup(
  join = vi.fn(async () => ({ caseId: 'joined', caseName: 'Shared' })),
  getSettings = vi.fn(async () => settings()),
  readInvite = vi.fn(async () => ({
    caseId: 'joined',
    ownerName: 'Alex',
    expiresAt: '2099-01-01T00:00:00Z'
  }))
) {
  const onJoined = vi.fn()
  const onBack = vi.fn()
  fakeBridge({
    settings: { get: getSettings },
    sharing: {
      readInvite,
      join
    }
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <JoinCaseCard onBack={onBack} onJoined={onJoined} />
    </QueryClientProvider>
  )
  return { join, onJoined, onBack }
}

async function pasteAndJoin() {
  fireEvent.change(screen.getByLabelText('Invite'), { target: { value: 'bbinvite1example' } })
  await screen.findByText('Alex')
  fireEvent.click(screen.getByRole('button', { name: 'Join' }))
}

describe('JoinCaseCard', () => {
  it.each(['tor', 'proxy', 'unavailable'] as const)(
    'shows the direct-connection warning before Join with %s settings',
    async (kind) => {
      const getSettings =
        kind === 'unavailable'
          ? vi.fn().mockRejectedValue(new Error('Settings unavailable'))
          : vi.fn(async () =>
              settings({
                egress:
                  kind === 'tor'
                    ? { kind, proxyUrl: 'socks5://127.0.0.1:9050', label: '' }
                    : { kind, proxyUrl: 'socks5://h:1', label: '' }
              })
            )
      const { join } = setup(undefined, getSettings)
      fireEvent.change(screen.getByLabelText('Invite'), { target: { value: 'bbinvite1example' } })
      await screen.findByText('Alex')
      expect(await screen.findByTestId('network-notice')).toBeTruthy()
      expect(screen.getByTestId('network-notice').textContent).toContain(
        'Sync does not use the Egress: it connects from this computer directly.'
      )
      expect(join).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole('button', { name: 'Join' }))
      await waitFor(() => expect(join).toHaveBeenCalled())
    }
  )

  it('previews offline and navigates only after the join succeeds', async () => {
    const { join, onJoined } = setup()
    await pasteAndJoin()
    await waitFor(() => expect(onJoined).toHaveBeenCalledWith('joined'))
    expect(join).toHaveBeenCalledWith('bbinvite1example')
  })

  it.each([
    ['invite-expired', 'This invite has expired', 'Paste another'],
    ['invite-reused', 'This invite was already used', 'Paste another'],
    ['owner-unreachable', 'Could not reach Alex', 'Try again'],
    ['invite-unknown', 'This invite no longer works', 'Paste another'],
    ['relay-unreachable', 'Cannot reach the relay', 'Retry'],
    ['sharing-unavailable', 'Sharing is not available on this computer', 'Close'],
    ['operator-name-required', 'No Operator name. Set one in Settings → Operator.', 'Close'],
    ['join-interrupted', 'The connection to Alex closed before the join finished', 'Close'],
    ['declined', 'Alex declined', 'Close']
  ])('shows the %s refusal and its action', async (code, title, action) => {
    const { onJoined, onBack } = setup(vi.fn().mockRejectedValue(refusal(code)))
    await pasteAndJoin()
    await screen.findByText(title)
    expect(onJoined).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: action }))
    if (action === 'Close') expect(onBack).toHaveBeenCalled()
    if (action === 'Paste another')
      expect((screen.getByLabelText('Invite') as HTMLTextAreaElement).value).toBe('')
  })

  it('says the invite also ends when the Owner quits', async () => {
    setup()
    fireEvent.change(screen.getByLabelText('Invite'), { target: { value: 'bbinvite1example' } })
    expect(await screen.findByText('2099-01-01 00:00, or until Alex quits Birdbrain')).toBeTruthy()
  })

  it('names a text that is not an invite, without main’s decoder message', async () => {
    setup(undefined, undefined, vi.fn().mockRejectedValue(refusal('invite-malformed', 'base32')))
    fireEvent.change(screen.getByLabelText('Invite'), { target: { value: 'bbinvite1ex' } })
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe('Not a complete Birdbrain invitePaste another')
    // The refusal is one line: no empty second line under it.
    expect(alert.querySelectorAll('p')).toHaveLength(1)
  })

  it('disables leaving and a second submission during approval', async () => {
    setup(vi.fn(() => new Promise(() => {})))
    await pasteAndJoin()
    await screen.findByRole('status')
    expect((screen.getByRole('button', { name: 'Back' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Join' }) as HTMLButtonElement).disabled).toBe(true)
  })
})
