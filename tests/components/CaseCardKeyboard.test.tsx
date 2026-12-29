// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { RecentCases } from '@renderer/components/dashboard/RecentCases'
import type { Case } from '@shared/types'
import { fakeBridge } from '../renderer/fakeBridge'
import { members } from './sharingFixtures'

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }))

const LONG_NAME =
  'Investigation of the coordinated storefront network behind the harbour import records'

const CASE: Case = {
  id: 'case-1',
  name: LONG_NAME,
  description: '',
  isDemo: false,
  archived: false,
  createdAt: '2026-09-01T00:00:00Z',
  updatedAt: '2026-09-01T00:00:00Z'
}

const onSelectCase = vi.fn()
const onNewCase = vi.fn()
const onRenameCase = vi.fn()

function renderGrid() {
  fakeBridge({ sharing: { getMembers: vi.fn(async () => members()) } })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <RecentCases
        cases={[CASE]}
        captureCounts={{ 'case-1': 2 }}
        onSelectCase={onSelectCase}
        onNewCase={onNewCase}
        onRenameCase={onRenameCase}
        onDeleteCase={vi.fn()}
      />
    </QueryClientProvider>
  )
}

function tabStops(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>('*')].filter((el) => el.tabIndex >= 0)
}

// jsdom sends the keys but not the click a browser adds for Enter or Space on a native button, so
// this adds it. A control that also handled the key itself would then activate twice.
function pressFocused(key: 'Enter' | ' ') {
  const target = document.activeElement as HTMLElement
  const allowed = fireEvent.keyDown(target, { key })
  if (allowed && target instanceof HTMLButtonElement) fireEvent.click(target)
  if (target.isConnected) fireEvent.keyUp(target, { key })
}

beforeEach(() => {
  onSelectCase.mockClear()
  onNewCase.mockClear()
  onRenameCase.mockClear()
})
afterEach(() => cleanup())

describe('the Recent Cases grid from the keyboard', () => {
  it('stops at the Case, its kebab and the New Case tile, in that order', () => {
    const { container } = renderGrid()
    expect(tabStops(container)).toEqual([
      screen.getByRole('button', { name: LONG_NAME }),
      screen.getByRole('button', { name: `Actions for ${LONG_NAME}` }),
      screen.getByRole('button', { name: /^New Case/ })
    ])
  })

  it.each(['Enter', ' '] as const)('opens the Case once on %j', (key) => {
    renderGrid()
    screen.getByRole('button', { name: LONG_NAME }).focus()
    pressFocused(key)
    expect(onSelectCase).toHaveBeenCalledExactlyOnceWith('case-1')
  })

  it.each(['Enter', ' '] as const)('starts a new Case once on %j', (key) => {
    renderGrid()
    screen.getByRole('button', { name: /^New Case/ }).focus()
    pressFocused(key)
    expect(onNewCase).toHaveBeenCalledOnce()
    expect(onSelectCase).not.toHaveBeenCalled()
  })

  it('still opens the Case once on a click anywhere on the card', () => {
    renderGrid()
    fireEvent.click(screen.getByText('No description'))
    expect(onSelectCase).toHaveBeenCalledExactlyOnceWith('case-1')
  })

  it.each(['Enter', ' '] as const)('does not open the Case on %j over the kebab', (key) => {
    renderGrid()
    screen.getByRole('button', { name: `Actions for ${LONG_NAME}` }).focus()
    pressFocused(key)
    expect(onSelectCase).not.toHaveBeenCalled()
  })

  it('does not open the Case while it is being renamed', () => {
    renderGrid()
    fireEvent.click(screen.getByRole('button', { name: `Actions for ${LONG_NAME}` }))
    fireEvent.click(screen.getByTestId('case-card-rename-btn'))
    const input = screen.getByTestId('case-rename-input')
    input.focus()
    fireEvent.click(input)
    fireEvent.change(input, { target: { value: 'Harbour imports' } })
    pressFocused(' ')
    pressFocused('Enter')
    expect(onRenameCase).toHaveBeenCalledWith('case-1', 'Harbour imports')
    expect(onSelectCase).not.toHaveBeenCalled()
  })
})

describe('the Recent Cases grid layout', () => {
  it('clamps a long Case name to two lines and gives it in full in the title', () => {
    renderGrid()
    const name = screen.getByText(LONG_NAME)
    expect(name.className).toContain('line-clamp-2')
    const button = screen.getByRole('button', { name: LONG_NAME })
    expect(button.title).toBe(LONG_NAME)
    // `block` on the button overrides the display line-clamp sets, so a clamp there cuts nothing.
    expect(button.className).not.toContain('line-clamp')
    expect(screen.getByRole('heading', { name: LONG_NAME }).contains(button)).toBe(true)
  })

  it('fills equal rows with the card and the tile, with no height of their own', () => {
    const { container } = renderGrid()
    expect(container.querySelector('.grid')?.className.split(' ')).toContain('auto-rows-fr')
    const tile = screen.getByRole('button', { name: /^New Case/ })
    for (const element of [screen.getByTestId('case-card'), tile]) {
      expect(element.className.split(' ')).toContain('h-full')
      expect(element.className).not.toContain('min-h-')
    }
    expect(screen.getByText(/^Updated /).parentElement?.className).toContain('mt-auto')
  })

  it('gives both a hover rule with a shadow that shows in both themes', () => {
    renderGrid()
    expect(screen.getByTestId('case-card').className).toContain('neu-card-hover')
    expect(screen.getByRole('button', { name: /^New Case/ }).className).toContain('new-case-card')
    const css = readFileSync(join(process.cwd(), 'src/renderer/styles/globals.css'), 'utf-8')
    const hoverRule = (selector: string) => css.split(`${selector}:hover {`)[1]?.split('}')[0]
    for (const selector of ['.neu-card-hover', '.new-case-card']) {
      expect(hoverRule(selector)).toContain('box-shadow: var(--shadow-menu)')
    }
    expect(hoverRule('.neu-card-hover')).toContain('border-color: var(--color-border-strong)')
    expect(hoverRule('.neu-card-hover')).toContain('var(--color-hover)')
  })

  it.each([
    ['the Case card', () => screen.getByTestId('case-card')],
    ['the New Case tile', () => screen.getByRole('button', { name: /^New Case/ })]
  ])('lifts %s 2px under the pointer and sets it down after', async (_, find) => {
    renderGrid()
    const element = find()
    fireEvent.pointerEnter(element)
    await waitFor(() => expect(element.style.transform).toBe('translateY(-2px)'))
    fireEvent.pointerLeave(element)
    await waitFor(() => expect(element.style.transform).toBe('none'))
  })
})
