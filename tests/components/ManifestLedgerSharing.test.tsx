import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ManifestLedgerView, ManifestLedgerTab } from '@renderer/components/data/ManifestLedger'
import type { ManifestEntry } from '@shared/schemas'
import { fakeBridge } from '../renderer/fakeBridge'
import { AR, members, snapshot, REVOKE, MERGE_31, stamp } from './sharingFixtures'

afterEach(cleanup)

const EXCLUDE_32: Extract<ManifestEntry, { type: 'exclude' }> = {
  ...stamp,
  type: 'exclude',
  timestamp: MERGE_31.timestamp,
  index: 32,
  exhibitId: 'ex-1',
  authorInstallationId: 'inst-ar'
}

function setup(tab = false, broken = false) {
  fakeBridge({ sharing: { getMembers: vi.fn(async () => members()) } })
  const state = snapshot([
    REVOKE,
    { ...MERGE_31, timestamp: '2026-08-01T00:00:00Z' },
    ...(tab ? [EXCLUDE_32] : [])
  ])
  if (broken) state.chain = { valid: false, brokenAt: 30, reason: 'signature mismatch' }
  const actions = { onShowTarget: vi.fn(), onCopyHash: vi.fn() }
  const client = new QueryClient()
  render(
    <QueryClientProvider client={client}>
      {tab ? (
        <ManifestLedgerTab
          snapshot={state}
          exhibit={{ id: 'ex-1', contentHash: 'hash' }}
          actions={actions}
        />
      ) : (
        <ManifestLedgerView snapshot={state} actions={actions} />
      )}
    </QueryClientProvider>
  )
  return { actions }
}

describe('Shared Case ledger', () => {
  it('loads the sole Owner for a cold ledger with hidden citation prefixes', async () => {
    const getMembers = vi.fn(async () => members({ members: [AR] }))
    fakeBridge({ sharing: { getMembers } })
    const state = snapshot([MERGE_31])
    state.citationRule = { prefixed: false, localMemberCode: 'AR' }
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ManifestLedgerView snapshot={state} />
      </QueryClientProvider>
    )
    expect(await within(screen.getByTestId('ledger-row-31')).findByText('AR')).toBeTruthy()
    expect(getMembers).toHaveBeenCalledWith('case-1')
    expect(screen.queryByTestId('ledger-chain-selector')).toBeNull()
  })

  it('defaults to chain order, identifies the writer and keeps the snapshot verdict', async () => {
    setup(false, true)
    await within(screen.getByTestId('ledger-row-31')).findByText('AR')
    expect(screen.getByText('By')).toBeTruthy()
    expect(within(screen.getByTestId('ledger-row-30')).getByText('AR')).toBeTruthy()
    expect(screen.getByTestId('chain-verdict').textContent).toBe(
      'Manifest check failed at entry 30: signature mismatch'
    )
    expect(
      screen.getByText(
        'This list and its check cover this installation’s Manifest only. They do not cover ' +
          'other members’ Manifests or the states that sync entries name, and do not show who ' +
          'used a member’s computer.'
      )
    ).toBeTruthy()
    expect(screen.getAllByTestId(/ledger-row-\d/).map((row) => row.dataset.entryType)).toEqual([
      'member-revoke',
      'merge'
    ])
  })

  it('says why a Manifest that failed its check lists no signing keys', async () => {
    setup(false, true)
    await within(screen.getByTestId('ledger-row-31')).findByText('AR')
    fireEvent.click(screen.getByTestId('ledger-technical'))
    expect(screen.getByTestId('ledger-signers').textContent).toBe(
      'Signing keys are listed only when the Manifest check passes.'
    )
    expect(screen.queryAllByTestId('ledger-signer')).toHaveLength(0)
  })

  it('sorts the secondary timeline by asserted time and prefixes sequence values', async () => {
    setup()
    await within(screen.getByTestId('ledger-row-31')).findByText('AR')
    fireEvent.click(screen.getByRole('button', { name: 'By time' }))
    expect(
      screen.getByText(
        'Each time is the one recorded in its entry. The Manifest check does not test these times.'
      )
    ).toBeTruthy()
    expect(screen.getAllByTestId(/ledger-row-\d/).map((row) => row.dataset.entryType)).toEqual([
      'merge',
      'member-revoke'
    ])
    expect(within(screen.getByTestId('ledger-row-31')).getByText('AR·31')).toBeTruthy()
  })

  it('lists only the entries of the file in its tab, with their target and hash actions', async () => {
    const { actions } = setup(true)
    await within(screen.getByTestId('ledger-row-32')).findByText('AR')
    expect(screen.queryByTestId('ledger-row-31')).toBeNull()
    const row = screen.getByTestId('ledger-row-32')
    fireEvent.keyDown(row, { key: 'Enter' })
    expect(actions.onShowTarget).toHaveBeenCalledWith(expect.objectContaining({ index: 32 }))
    fireEvent.click(screen.getByTestId('ledger-technical'))
    fireEvent.click(within(row).getByRole('button', { name: 'e' }))
    expect(actions.onCopyHash).toHaveBeenCalledWith('e', 'entry hash')
    expect(actions.onShowTarget).toHaveBeenCalledTimes(1)
  })
})
