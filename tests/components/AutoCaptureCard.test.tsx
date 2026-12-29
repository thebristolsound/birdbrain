// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import type { BirdbrainSettings, CaseAutoCapturePolicy } from '@shared/types'
import type { SetAutoCapturePolicyParams } from '@shared/ipc'
import { AutoCaptureCard } from '@renderer/components/signals/AutoCaptureCard'
import { fakeBridge } from '../renderer/fakeBridge'

const navigate = vi.hoisted(() => vi.fn())
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => navigate }))

const SETTINGS = {
  autoCaptureMode: 'notify',
  ignoredUrlPatterns: ['facebook.com', 'x.com']
} as unknown as BirdbrainSettings

function renderCard(
  policy: CaseAutoCapturePolicy = { exclusions: [], mode: 'stack' },
  settings: BirdbrainSettings = SETTINGS
) {
  const getAutoCapturePolicy = vi.fn(async () => policy)
  const setAutoCapturePolicy = vi.fn<
    (params: SetAutoCapturePolicyParams) => Promise<CaseAutoCapturePolicy>
  >(async () => policy)
  const update = vi.fn(async () => settings)
  fakeBridge({
    cases: { getAutoCapturePolicy, setAutoCapturePolicy },
    settings: { get: vi.fn(async () => settings), update }
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
  const view = render(<AutoCaptureCard caseId="case-1" />, { wrapper: Wrapper })
  return {
    getAutoCapturePolicy,
    setAutoCapturePolicy,
    update,
    showCase: (caseId: string) => view.rerender(<AutoCaptureCard caseId={caseId} />)
  }
}

// A bridge whose saves change what the next read returns, as the main process does.
// `hold` keeps every save open until `release` is called.
function renderStoredCard(stored: CaseAutoCapturePolicy, { hold = false } = {}) {
  const held: Array<() => void> = []
  const view = renderCard(stored)
  view.getAutoCapturePolicy.mockImplementation(async () => stored)
  view.setAutoCapturePolicy.mockImplementation(async ({ exclusions, mode }) => {
    if (hold) await new Promise<void>((resolve) => held.push(resolve))
    stored = { exclusions, mode }
    return stored
  })
  return { ...view, release: () => act(async () => held.shift()?.()) }
}

const modeOption = (name: string) => screen.getByRole('radio', { name })
const waitUntilChecked = (name: string) =>
  waitFor(() => expect(modeOption(name).getAttribute('aria-checked')).toBe('true'))

async function openDisclosure() {
  const summary = await screen.findByTestId('exclusions-summary')
  fireEvent.click(summary)
}

async function addExclusion(pattern: string) {
  const input = await screen.findByTestId('exclusion-input')
  fireEvent.change(input, { target: { value: pattern } })
  fireEvent.keyDown(input, { key: 'Enter' })
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  navigate.mockReset()
})

describe('AutoCaptureCard summary and disclosure', () => {
  it('summarises the exclusion count and what it does to the global list', async () => {
    renderCard({ exclusions: ['a.com', 'b.com', 'c.com'], mode: 'override' })

    await waitFor(() =>
      expect(screen.getByTestId('exclusions-summary').textContent).toContain(
        '3 exclusions · overrides global'
      )
    )
  })

  it('opens and closes the exclusion list', async () => {
    renderCard()
    expect(screen.queryByTestId('exclusion-input')).toBeNull()

    await openDisclosure()
    expect(screen.getByTestId('exclusion-input')).toBeTruthy()

    fireEvent.click(screen.getByTestId('exclusions-summary'))
    expect(screen.queryByTestId('exclusion-input')).toBeNull()
  })
})

describe('AutoCaptureCard exclusion editing', () => {
  it('adds a trimmed pattern on Enter', async () => {
    const { setAutoCapturePolicy } = renderCard({ exclusions: ['a.com'], mode: 'stack' })
    await openDisclosure()

    const input = screen.getByTestId('exclusion-input')
    fireEvent.change(input, { target: { value: '  mail.google.com  ' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(() =>
      expect(setAutoCapturePolicy).toHaveBeenCalledWith({
        caseId: 'case-1',
        exclusions: ['a.com', 'mail.google.com'],
        mode: 'stack'
      })
    )
  })

  it('refuses an exact duplicate and says so', async () => {
    const { setAutoCapturePolicy } = renderCard({ exclusions: ['a.com'], mode: 'stack' })
    await openDisclosure()

    const input = screen.getByTestId('exclusion-input')
    fireEvent.change(input, { target: { value: 'a.com' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(setAutoCapturePolicy).not.toHaveBeenCalled()
    expect(screen.getByTestId('exclusion-error').textContent).toContain('already excluded')
  })

  // A pattern that cannot compile is skipped by the matcher, so storing one
  // would leave a chip on screen that excludes nothing.
  it('refuses an uncompilable regex before it becomes a chip', async () => {
    const { setAutoCapturePolicy } = renderCard()
    await openDisclosure()

    const input = screen.getByTestId('exclusion-input')
    fireEvent.change(input, { target: { value: '/[/' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(setAutoCapturePolicy).not.toHaveBeenCalled()
    expect(screen.getByTestId('exclusion-error')).toBeTruthy()
  })

  it('ignores Enter on an empty input', async () => {
    const { setAutoCapturePolicy } = renderCard()
    await openDisclosure()

    fireEvent.keyDown(screen.getByTestId('exclusion-input'), { key: 'Enter' })

    expect(setAutoCapturePolicy).not.toHaveBeenCalled()
  })

  it('removes the chip that was asked for, not the first one', async () => {
    const { setAutoCapturePolicy } = renderCard({
      exclusions: ['a.com', 'b.com', 'c.com'],
      mode: 'stack'
    })
    await openDisclosure()

    fireEvent.click(screen.getByLabelText('Remove exclusion b.com'))

    await waitFor(() =>
      expect(setAutoCapturePolicy).toHaveBeenCalledWith({
        caseId: 'case-1',
        exclusions: ['a.com', 'c.com'],
        mode: 'stack'
      })
    )
  })

  it('writes the mode without disturbing the list', async () => {
    const { setAutoCapturePolicy } = renderCard({ exclusions: ['a.com'], mode: 'stack' })
    await openDisclosure()

    fireEvent.click(screen.getByRole('radio', { name: 'Override global' }))

    await waitFor(() =>
      expect(setAutoCapturePolicy).toHaveBeenCalledWith({
        caseId: 'case-1',
        exclusions: ['a.com'],
        mode: 'override'
      })
    )
  })

  it('changes the mode with the arrow keys as one tab stop', async () => {
    const { setAutoCapturePolicy } = renderStoredCard({ exclusions: ['a.com'], mode: 'stack' })
    await openDisclosure()
    await screen.findByTestId('exclusion-chip')

    act(() => modeOption('Stack on global').focus())
    fireEvent.keyDown(modeOption('Stack on global'), { key: 'ArrowRight' })
    await waitUntilChecked('Override global')
    fireEvent.keyUp(modeOption('Override global'), { key: 'ArrowRight' })
    // The summary reads the stored policy, so this waits for the save itself.
    await waitFor(() =>
      expect(screen.getByTestId('exclusions-summary').textContent).toContain('overrides global')
    )

    expect(setAutoCapturePolicy).toHaveBeenCalledTimes(1)
    expect(setAutoCapturePolicy).toHaveBeenCalledWith({
      caseId: 'case-1',
      exclusions: ['a.com'],
      mode: 'override'
    })
    expect(screen.getByRole('radiogroup', { name: 'Exclusion mode' })).toBeTruthy()
    expect(modeOption('Override global').getAttribute('aria-checked')).toBe('true')
    expect(modeOption('Override global').className).toContain('bg-accent-subtle')
    expect(modeOption('Stack on global').className).not.toContain('bg-accent-subtle')
    expect(document.activeElement).toBe(modeOption('Override global'))
    expect(screen.getAllByRole('radio').filter((radio) => radio.tabIndex === 0)).toEqual([
      modeOption('Override global')
    ])
  })

  it('saves nothing for a click on the chosen mode or for Enter on the other', async () => {
    const { setAutoCapturePolicy } = renderStoredCard({ exclusions: ['a.com'], mode: 'stack' })
    await openDisclosure()
    await screen.findByTestId('exclusion-chip')

    fireEvent.click(modeOption('Stack on global'))
    // fireEvent returns false when the default was prevented; a browser turns an
    // Enter that was not into a click.
    expect(fireEvent.keyDown(modeOption('Override global'), { key: 'Enter' })).toBe(false)
    // The save after them shows that a call from either would have arrived by now.
    fireEvent.click(modeOption('Override global'))

    await waitFor(() => expect(setAutoCapturePolicy).toHaveBeenCalled())
    expect(setAutoCapturePolicy.mock.calls.map(([params]) => params.mode)).toEqual(['override'])
  })

  it('saves the last of two quick mode choices', async () => {
    const { setAutoCapturePolicy, release } = renderStoredCard(
      { exclusions: ['a.com'], mode: 'stack' },
      { hold: true }
    )
    await openDisclosure()
    await screen.findByTestId('exclusion-chip')

    fireEvent.click(modeOption('Override global'))
    await waitUntilChecked('Override global')
    // Not saved yet, so the summary does not claim it.
    expect(screen.getByTestId('exclusions-summary').textContent).not.toContain('overrides global')
    fireEvent.click(modeOption('Stack on global'))
    await waitUntilChecked('Stack on global')

    await release()
    await waitFor(() => expect(setAutoCapturePolicy).toHaveBeenCalledTimes(2))
    await release()
    expect(setAutoCapturePolicy.mock.calls.map(([params]) => params.mode)).toEqual([
      'override',
      'stack'
    ])
    expect(modeOption('Stack on global').getAttribute('aria-checked')).toBe('true')
  })

  it('keeps a mode being saved when an exclusion is added meanwhile', async () => {
    const { setAutoCapturePolicy } = renderStoredCard(
      { exclusions: ['a.com'], mode: 'stack' },
      { hold: true }
    )
    await openDisclosure()
    await screen.findByTestId('exclusion-chip')

    fireEvent.click(modeOption('Override global'))
    await waitUntilChecked('Override global')
    const input = screen.getByTestId('exclusion-input')
    fireEvent.change(input, { target: { value: 'b.com' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(() =>
      expect(setAutoCapturePolicy).toHaveBeenLastCalledWith({
        caseId: 'case-1',
        exclusions: ['a.com', 'b.com'],
        mode: 'override'
      })
    )
  })

  it('keeps an exclusion being saved when the mode is changed meanwhile', async () => {
    const { setAutoCapturePolicy } = renderStoredCard(
      { exclusions: ['a.com'], mode: 'stack' },
      { hold: true }
    )
    await openDisclosure()
    await screen.findByTestId('exclusion-chip')

    const input = screen.getByTestId('exclusion-input')
    fireEvent.change(input, { target: { value: 'b.com' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(setAutoCapturePolicy).toHaveBeenCalledTimes(1))
    fireEvent.click(modeOption('Override global'))

    await waitFor(() =>
      expect(setAutoCapturePolicy).toHaveBeenLastCalledWith({
        caseId: 'case-1',
        exclusions: ['a.com', 'b.com'],
        mode: 'override'
      })
    )
  })

  // #683: a save replaces the stored list, so a list older than it drops an exclusion.
  it('keeps an exclusion whose save was not followed by a successful re-read', async () => {
    const { getAutoCapturePolicy, setAutoCapturePolicy } = renderStoredCard({
      exclusions: ['a.com', 'b.com'],
      mode: 'stack'
    })
    await openDisclosure()
    await screen.findByLabelText('Remove exclusion b.com')
    getAutoCapturePolicy.mockRejectedValue(new Error('database is locked'))

    await addExclusion('c.com')
    // The read on mount, then the one that fails after the save.
    await waitFor(() => expect(getAutoCapturePolicy).toHaveBeenCalledTimes(2))
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)))
    await addExclusion('d.com')

    await waitFor(() => expect(setAutoCapturePolicy).toHaveBeenCalledTimes(2))
    expect(setAutoCapturePolicy).toHaveBeenLastCalledWith({
      caseId: 'case-1',
      exclusions: ['a.com', 'b.com', 'c.com', 'd.com'],
      mode: 'stack'
    })
  })

  it('builds an add, a remove and the duplicate check on the exclusion being saved', async () => {
    const { setAutoCapturePolicy } = renderStoredCard(
      { exclusions: ['a.com', 'b.com'], mode: 'stack' },
      { hold: true }
    )
    await openDisclosure()
    await screen.findByLabelText('Remove exclusion b.com')
    const sent = () => setAutoCapturePolicy.mock.calls.map(([params]) => params.exclusions)

    await addExclusion('c.com')
    await waitFor(() => expect(sent()).toHaveLength(1))
    await addExclusion('d.com')
    await waitFor(() => expect(sent()).toHaveLength(2))
    fireEvent.click(screen.getByLabelText('Remove exclusion a.com'))
    await waitFor(() => expect(sent()).toHaveLength(3))
    await addExclusion('d.com')

    expect(screen.getByTestId('exclusion-error').textContent).toContain('already excluded')
    expect(sent()).toEqual([
      ['a.com', 'b.com', 'c.com'],
      ['a.com', 'b.com', 'c.com', 'd.com'],
      ['b.com', 'c.com', 'd.com']
    ])
  })

  it('puts a save that returns after the Case changed under its own Case', async () => {
    const { getAutoCapturePolicy, setAutoCapturePolicy, showCase } = renderCard({
      exclusions: ['a.com'],
      mode: 'stack'
    })
    let finish = () => {}
    setAutoCapturePolicy.mockImplementation(
      ({ exclusions, mode }) =>
        new Promise((resolve) => (finish = () => resolve({ exclusions, mode })))
    )
    await openDisclosure()
    await screen.findByLabelText('Remove exclusion a.com')
    await addExclusion('b.com')
    await waitFor(() => expect(setAutoCapturePolicy).toHaveBeenCalledTimes(1))

    showCase('case-2')
    await screen.findByLabelText('Remove exclusion a.com')
    getAutoCapturePolicy.mockRejectedValue(new Error('database is locked'))
    await act(async () => finish())

    expect(screen.queryByLabelText('Remove exclusion b.com')).toBeNull()
    showCase('case-1')
    expect(await screen.findByLabelText('Remove exclusion b.com')).toBeTruthy()
  })

  it('does not carry a mode being saved for one Case over to the next', async () => {
    const { setAutoCapturePolicy, showCase } = renderStoredCard(
      { exclusions: ['a.com'], mode: 'stack' },
      { hold: true }
    )
    await openDisclosure()
    await screen.findByTestId('exclusion-chip')
    fireEvent.click(modeOption('Override global'))
    await waitUntilChecked('Override global')

    showCase('case-2')
    await waitUntilChecked('Stack on global')
    fireEvent.click(await screen.findByLabelText('Remove exclusion a.com'))

    await waitFor(() =>
      expect(setAutoCapturePolicy).toHaveBeenLastCalledWith({
        caseId: 'case-2',
        exclusions: [],
        mode: 'stack'
      })
    )
  })

  it('shows the stored mode again when the save fails', async () => {
    const { setAutoCapturePolicy } = renderStoredCard({ exclusions: [], mode: 'stack' })
    let fail = () => {}
    setAutoCapturePolicy.mockImplementation(
      () => new Promise((_, reject) => (fail = () => reject(new Error('disk full'))))
    )
    await openDisclosure()

    fireEvent.click(modeOption('Override global'))
    await waitUntilChecked('Override global')
    await act(async () => fail())

    await waitUntilChecked('Stack on global')
  })
})

describe('AutoCaptureCard footer copy', () => {
  it('states the live global count and points at Capture Preferences', async () => {
    renderCard({ exclusions: [], mode: 'stack' })
    await openDisclosure()

    const footer = screen.getByTestId('exclusion-footer').textContent ?? ''
    expect(footer).toContain('(2 entries, Settings → Capture Preferences)')
    expect(footer).not.toContain('Privacy')
  })

  it('states what the list refuses and the two limits', async () => {
    renderCard({ exclusions: [], mode: 'stack' })
    await openDisclosure()

    expect(screen.getByTestId('exclusion-footer').textContent).toContain(
      'Birdbrain refuses to capture a matching page on this computer, unless the check fails ' +
        "or runs too long. In a Shared Case, other members' Captures still arrive."
    )
  })

  it('says the global list is bypassed under override', async () => {
    renderCard({ exclusions: [], mode: 'override' })
    await openDisclosure()

    expect(screen.getByTestId('exclusion-footer').textContent).toContain('is bypassed')
  })
})

describe('AutoCaptureCard and the app-wide setting', () => {
  it('holds no switch, whatever the stored mode', async () => {
    renderCard({ exclusions: [], mode: 'stack' }, { ...SETTINGS, autoCaptureMode: 'per-case' })

    await screen.findByTestId('exclusions-summary')
    expect(screen.queryByRole('switch')).toBeNull()
    expect(screen.queryByTestId('auto-capture-suspended')).toBeNull()
  })

  it('links to Settings', async () => {
    const { update } = renderCard()

    fireEvent.click(await screen.findByRole('button', { name: 'Capture settings' }))

    expect(navigate).toHaveBeenCalledWith({ to: '/settings' })
    expect(update).not.toHaveBeenCalled()
  })
})

// #683: the list a write replaces has to have been read first.
describe('AutoCaptureCard before the exclusions are read (#683)', () => {
  const STORED: CaseAutoCapturePolicy = { exclusions: ['a.com', 'b.com'], mode: 'override' }

  /** Tries both writes with whatever controls the card offers. */
  function attemptWrites() {
    const input = screen.queryByTestId('exclusion-input')
    if (input) {
      fireEvent.change(input, { target: { value: 'c.com' } })
      fireEvent.keyDown(input, { key: 'Enter' })
    }
    for (const option of screen.queryAllByRole('radio')) fireEvent.click(option)
  }

  it('writes nothing and claims no count while the read is held, then keeps every exclusion', async () => {
    const { getAutoCapturePolicy, setAutoCapturePolicy, showCase } = renderCard(STORED)
    let answer = () => {}
    getAutoCapturePolicy.mockImplementation(
      () => new Promise((resolve) => (answer = () => resolve(STORED)))
    )
    // Another Case, whose read is the held one.
    showCase('case-2')
    fireEvent.click(screen.getByTestId('exclusions-summary'))
    attemptWrites()
    await act(async () => {})
    expect(setAutoCapturePolicy).not.toHaveBeenCalled()
    expect(screen.getByTestId('exclusions-summary').textContent).toBe('Reading exclusions…')

    await act(async () => answer())
    await addExclusion('c.com')
    await waitFor(() =>
      expect(setAutoCapturePolicy).toHaveBeenCalledWith({
        caseId: 'case-2',
        exclusions: ['a.com', 'b.com', 'c.com'],
        mode: 'override'
      })
    )
    expect(setAutoCapturePolicy).toHaveBeenCalledTimes(1)
  })

  it('shows a failed read with a Retry, writes nothing, and keeps every exclusion after it', async () => {
    const { getAutoCapturePolicy, setAutoCapturePolicy, showCase } = renderCard(STORED)
    await screen.findByText(/2 exclusions/)
    fireEvent.click(screen.getByTestId('exclusions-summary'))
    getAutoCapturePolicy.mockRejectedValueOnce(new Error('database is locked'))
    showCase('case-2')
    await act(async () => {})
    attemptWrites()
    await act(async () => {})

    expect(setAutoCapturePolicy).not.toHaveBeenCalled()
    expect((await screen.findByTestId('read-failed')).textContent).toContain(
      'Failed to load exclusions: database is locked'
    )
    expect(screen.queryByText(/0 exclusions/)).toBeNull()
    attemptWrites()
    await act(async () => {})
    expect(setAutoCapturePolicy).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await addExclusion('c.com')
    await waitFor(() =>
      expect(setAutoCapturePolicy).toHaveBeenCalledWith({
        caseId: 'case-2',
        exclusions: ['a.com', 'b.com', 'c.com'],
        mode: 'override'
      })
    )
  })
})
