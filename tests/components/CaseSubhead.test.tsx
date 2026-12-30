// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'

const updateMutateSpy = vi.fn()

vi.mock('@renderer/lib/api/cases', () => ({
  useCasesMutations: () => ({ update: { mutateAsync: updateMutateSpy } })
}))

import { CaseSubhead } from '@renderer/components/overview/CaseSubhead'
import type { Case } from '@shared/types'

const CASE: Case = {
  id: 'case-1',
  name: 'Op Nightshade',
  description: 'desc',
  isDemo: false,
  archived: false,
  createdAt: '2026-08-01T00:00:00.000Z',
  updatedAt: '2026-08-01T00:00:00.000Z'
}

describe('CaseSubhead case type (#1547)', () => {
  afterEach(() => {
    cleanup()
  })

  it.each<[string, Case['type'], string, string]>([
    ['Crypto', 'crypto', 'lucide-folder-open', 'text-hue-orange-fg'],
    ['Malware', 'malware', 'lucide-shield-alert', 'text-hue-sky-fg'],
    ['Fraud', 'fraud', 'lucide-users', 'text-hue-pink-fg'],
    ['Case', undefined, 'lucide-folder-open', 'text-accent']
  ])('draws a neutral %s pill whose icon keeps the hue', (label, type, icon, hue) => {
    render(<CaseSubhead caseData={{ ...CASE, type }} />)
    const pill = screen.getByTestId('case-subhead-type-pill')
    const colours = (el: Element) =>
      [...el.classList].filter((name) => /^(bg|border|text)-(?!\[)/.test(name))

    expect(pill.textContent).toBe(label)
    expect(colours(pill)).toEqual(['border-border-strong', 'bg-surface', 'text-text-secondary'])
    const glyph = pill.querySelector('svg')!
    expect(glyph.classList).toContain(icon)
    expect(colours(glyph)).toEqual([hue])
  })
})

describe('CaseSubhead case number (#399)', () => {
  beforeEach(() => {
    updateMutateSpy.mockReset()
    updateMutateSpy.mockResolvedValue(undefined)
  })

  afterEach(() => {
    cleanup()
  })

  it('renders the case number and saves an edited value', async () => {
    render(<CaseSubhead caseData={{ ...CASE, caseNumber: 'REF-1' }} />)

    expect(screen.getByText('No. REF-1')).toBeDefined()
    fireEvent.click(screen.getByTestId('case-subhead-number-btn'))
    const input = screen.getByTestId('case-subhead-number-input') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'CPS 2026/114' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(() =>
      expect(updateMutateSpy).toHaveBeenCalledWith({ id: 'case-1', caseNumber: 'CPS 2026/114' })
    )
  })

  it('offers to add a case number when none is set and saves nothing on an unchanged blur', async () => {
    render(<CaseSubhead caseData={CASE} />)

    expect(screen.getByText('Add case number…')).toBeDefined()
    fireEvent.click(screen.getByTestId('case-subhead-number-btn'))
    fireEvent.blur(screen.getByTestId('case-subhead-number-input'))

    await waitFor(() => expect(screen.getByTestId('case-subhead-number-btn')).toBeDefined())
    expect(updateMutateSpy).not.toHaveBeenCalled()
  })

  it('reverts on Escape without saving', () => {
    render(<CaseSubhead caseData={{ ...CASE, caseNumber: 'REF-1' }} />)

    fireEvent.click(screen.getByTestId('case-subhead-number-btn'))
    const input = screen.getByTestId('case-subhead-number-input') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'changed' } })
    fireEvent.keyDown(input, { key: 'Escape' })

    expect(screen.getByText('No. REF-1')).toBeDefined()
    expect(updateMutateSpy).not.toHaveBeenCalled()
  })

  it('names the case-number input for assistive technology (#850)', () => {
    render(<CaseSubhead caseData={{ ...CASE, caseNumber: 'REF-1' }} />)

    fireEvent.click(screen.getByTestId('case-subhead-number-btn'))
    const input = screen.getByLabelText('Case number') as HTMLInputElement

    expect(input).toBe(screen.getByTestId('case-subhead-number-input'))
    expect(input.value).toBe('REF-1')
  })
})
