// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import {
  Dialog,
  DialogContent,
  DialogTitle,
  Popover,
  PopoverContent,
  PopoverTrigger
} from '@renderer/components/ui'
import { InfoTip } from '@renderer/components/launchedBrowser/InfoTip'
import { stubResizeObserver } from './resizeObserverStub'

const TEXT = 'The harbour log lists only the ferries that docked.'

function mark(): HTMLElement {
  return screen.getByRole('img', { name: TEXT })
}

function focusMark(): HTMLElement {
  const tip = mark()
  act(() => tip.focus())
  return tip
}

function pressEscape() {
  fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' })
}

function DialogHarness() {
  const [open, setOpen] = useState(true)
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      {open && (
        <DialogContent onClose={() => setOpen(false)}>
          <DialogTitle>Ferry log</DialogTitle>
          <InfoTip text={TEXT} />
          <button type="button">Save</button>
        </DialogContent>
      )}
    </Dialog>
  )
}

// jsdom only guesses at :focus-visible from the events it saw, so each test states it.
let focusIsVisible = true
const realMatches = Element.prototype.matches

beforeEach(() => {
  stubResizeObserver()
  focusIsVisible = true
  vi.spyOn(Element.prototype, 'matches').mockImplementation(function (this: Element, selector) {
    if (selector !== ':focus-visible') return realMatches.call(this, selector)
    return focusIsVisible && this === document.activeElement
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('InfoTip', () => {
  it('shows its text on keyboard focus and hides it when focus leaves', () => {
    render(<InfoTip text={TEXT} />)
    expect(screen.queryByRole('tooltip')).toBeNull()
    const tip = focusMark()
    expect(screen.getByRole('tooltip').textContent).toBe(TEXT)
    act(() => tip.blur())
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('is a Tab stop named by its text, with no native tooltip and no repeated description', () => {
    render(<InfoTip text={TEXT} />)
    const tip = focusMark()
    expect(screen.getByRole('tooltip')).toBeTruthy()
    expect(tip.tabIndex).toBe(0)
    expect(tip.getAttribute('aria-label')).toBe(TEXT)
    expect(tip.hasAttribute('title')).toBe(false)
    expect(tip.hasAttribute('aria-describedby')).toBe(false)
  })

  it('shows the same tooltip to a resting mouse and keeps it while the pointer moves onto it', () => {
    vi.useFakeTimers()
    render(<InfoTip text={TEXT} />)
    const tip = mark()
    fireEvent.pointerMove(tip, { pointerType: 'mouse' })
    act(() => vi.advanceTimersByTime(1000))
    const tooltip = screen.getByRole('tooltip')
    expect(tooltip.textContent).toBe(TEXT)
    fireEvent.pointerLeave(tip, { pointerType: 'mouse' })
    fireEvent.pointerMove(tooltip, { pointerType: 'mouse' })
    act(() => vi.advanceTimersByTime(1000))
    expect(screen.getByRole('tooltip')).toBe(tooltip)
    fireEvent.pointerLeave(tooltip, { pointerType: 'mouse', clientX: 0, clientY: 0 })
    fireEvent.pointerMove(document.body, { pointerType: 'mouse', clientX: 500, clientY: 500 })
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('renders outside the element that holds the mark, above the dialogs and popovers', () => {
    const { container } = render(<InfoTip text={TEXT} />)
    focusMark()
    const tooltip = screen.getByRole('tooltip')
    expect(container.contains(tooltip)).toBe(false)
    expect(tooltip.className).toContain('z-[60]')
    expect(tooltip.closest('[data-selection-escape-guard]')).not.toBeNull()
  })

  // Focusing a mark that is out of view scrolls it into view, and that scroll arrives after the
  // tooltip has opened.
  it('stays open for a focused mark when what holds it scrolls, and closes for a hovered one', () => {
    vi.useFakeTimers()
    const { container } = render(<InfoTip text={TEXT} />)
    const tip = focusMark()
    fireEvent.scroll(container)
    expect(screen.getByRole('tooltip').textContent).toBe(TEXT)
    act(() => tip.blur())
    expect(screen.queryByRole('tooltip')).toBeNull()

    fireEvent.pointerMove(tip, { pointerType: 'mouse' })
    act(() => vi.advanceTimersByTime(1000))
    expect(screen.getByRole('tooltip')).toBeTruthy()
    fireEvent.scroll(container)
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('stays closed when a popover opened with the mouse lands its focus on the mark', async () => {
    render(
      <Popover>
        <PopoverTrigger>Ferry log</PopoverTrigger>
        <PopoverContent aria-label="Panel">
          <InfoTip text={TEXT} />
        </PopoverContent>
      </Popover>
    )
    focusIsVisible = false
    fireEvent.click(screen.getByRole('button', { name: 'Ferry log' }))
    await screen.findByRole('dialog', { name: 'Panel' })
    await waitFor(() => expect(document.activeElement).toBe(mark()))
    expect(screen.queryByRole('tooltip')).toBeNull()
    pressEscape()
    expect(screen.queryByRole('dialog', { name: 'Panel' })).toBeNull()
  })

  it('keeps a click on its text from the row that holds the mark', () => {
    const pick = vi.fn()
    render(
      <button type="button" onClick={pick}>
        Ferry <InfoTip text={TEXT} />
      </button>
    )
    focusMark()
    fireEvent.click(screen.getByText(TEXT, { selector: '[data-selection-escape-guard]' }))
    expect(pick).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button'))
    expect(pick).toHaveBeenCalledOnce()
  })

  it('takes the first Escape in a dialog, and the second closes the dialog', async () => {
    render(<DialogHarness />)
    // The mark comes first in the dialog, and the dialog still lands on its control.
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Save' }))
    focusMark()
    expect(screen.getByRole('tooltip')).toBeTruthy()
    pressEscape()
    expect(screen.queryByRole('tooltip')).toBeNull()
    expect(screen.getByRole('dialog', { name: 'Ferry log' })).toBeTruthy()
    expect(document.activeElement).toBe(mark())
    pressEscape()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('takes the first Escape in a popover, and the second closes the popover', async () => {
    render(
      <Popover defaultOpen>
        <PopoverTrigger>Ferry log</PopoverTrigger>
        <PopoverContent aria-label="Panel">
          <InfoTip text={TEXT} />
        </PopoverContent>
      </Popover>
    )
    await screen.findByRole('dialog', { name: 'Panel' })
    focusMark()
    expect(screen.getByRole('tooltip')).toBeTruthy()
    pressEscape()
    expect(screen.queryByRole('tooltip')).toBeNull()
    expect(screen.getByRole('dialog', { name: 'Panel' })).toBeTruthy()
    pressEscape()
    expect(screen.queryByRole('dialog', { name: 'Panel' })).toBeNull()
  })
})
