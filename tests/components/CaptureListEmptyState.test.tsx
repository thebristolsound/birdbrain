// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, cleanup, fireEvent } from '@testing-library/react'
import { CaptureListEmptyState } from '@renderer/components/captures/CaptureListEmptyState'
import { CLEAR_NARROWING_LABEL } from '@renderer/components/captures/captureListModel'
import { stubMatchMedia } from './matchMediaStub'

describe('CaptureListEmptyState', () => {
  beforeEach(() => {
    stubMatchMedia()
  })

  afterEach(() => {
    cleanup()
  })

  it('renders the headline alone', () => {
    render(<CaptureListEmptyState />)
    expect(screen.getByRole('heading', { name: 'No captures yet' })).toBeDefined()
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.queryByText(/current filters/)).toBeNull()
  })

  it('says nothing matches and offers the one clear control when narrowed', () => {
    const onClearNarrowing = vi.fn()
    render(<CaptureListEmptyState onClearNarrowing={onClearNarrowing} />)

    const empty = screen.getByTestId('capture-list-narrowed-empty')
    expect(screen.getByRole('heading', { name: 'No captures match' })).toBeDefined()
    expect(empty.textContent).toContain('Nothing in this case matches the current filters.')
    expect(screen.queryByTestId('capture-list-empty-state')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: CLEAR_NARROWING_LABEL }))
    expect(onClearNarrowing).toHaveBeenCalledTimes(1)
  })
})
