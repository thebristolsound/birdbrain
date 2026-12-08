// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, act, waitFor } from '@testing-library/react'
import { toast } from 'sonner'
import { AppToaster } from '@renderer/components/ui/toaster'
import { notify } from '@renderer/lib/notify'

// sonner removes a dismissed toast on timers it never clears (a 200 ms exit). Unmounting at
// once left them to fire after jsdom was torn down: "window is not defined" in a green run.
afterEach(async () => {
  act(() => {
    toast.dismiss()
  })
  await waitFor(() => expect(document.querySelector('[data-sonner-toast]')).toBeNull())
  cleanup()
})

describe('AppToaster', () => {
  it('renders a title, a truncated subtitle, a check medallion and a Dismiss control', async () => {
    render(<AppToaster />)
    act(() => {
      notify.success('Export written', { description: 'Evidence Package · /tmp/case.zip' })
    })

    const title = await screen.findByText('Export written')
    const item = title.closest('[data-sonner-toast]') as HTMLElement
    expect(screen.getByText('Evidence Package · /tmp/case.zip').className).toContain('truncate')
    const medallion = item.querySelector('[data-testid="toast-medallion"]') as HTMLElement
    expect(medallion.className).toContain('text-success-fg')

    const dismiss = screen.getByRole('button', { name: 'Dismiss' })
    fireEvent.click(dismiss)
    await waitFor(() => expect(screen.queryByText('Export written')).toBeNull())
  })

  it('keeps two same-titled exports as separate notices, each with its own action', async () => {
    const first = vi.fn()
    const second = vi.fn()
    render(<AppToaster />)
    act(() => {
      notify.success('Export written', {
        description: 'Evidence Package · /tmp/a.zip',
        action: { label: 'Show in folder', onClick: first }
      })
      notify.success('Export written', {
        description: 'Evidence Package · /tmp/b.zip',
        action: { label: 'Show in folder', onClick: second }
      })
    })

    await screen.findByText('Evidence Package · /tmp/b.zip')
    expect(screen.getByText('Evidence Package · /tmp/a.zip')).toBeTruthy()
    const firstItem = screen
      .getByText('Evidence Package · /tmp/a.zip')
      .closest('[data-sonner-toast]') as HTMLElement
    const firstAction = Array.from(firstItem.querySelectorAll('button')).find(
      (b) => b.textContent === 'Show in folder'
    ) as HTMLElement
    fireEvent.click(firstAction)
    expect(first).toHaveBeenCalledOnce()
    expect(second).not.toHaveBeenCalled()
  })

  it('tints error toasts with the danger medallion', async () => {
    render(<AppToaster />)
    act(() => {
      toast.error('Something failed')
    })

    const title = await screen.findByText('Something failed')
    const item = title.closest('[data-sonner-toast]') as HTMLElement
    const medallion = item.querySelector('[data-testid="toast-medallion"]') as HTMLElement
    expect(medallion.className).toContain('text-danger-fg')
  })
})
