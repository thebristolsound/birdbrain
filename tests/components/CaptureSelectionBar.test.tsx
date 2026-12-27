// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, within, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'

const notifySuccess = vi.hoisted(() => vi.fn())
const notifyWarn = vi.hoisted(() => vi.fn())

vi.mock('@renderer/lib/notify', () => ({
  notify: { error: vi.fn(), warn: notifyWarn, success: notifySuccess, info: vi.fn() }
}))

// The export flow has its own dialog test; here only the case-scoped handoff
// matters — that the bar opens it with this case's id and name.
const exportDialogProps = vi.hoisted(() => vi.fn())
vi.mock('@renderer/components/export/ExportDialog', () => ({
  ExportDialog: (props: { caseId: string; caseName: string }) => {
    exportDialogProps(props)
    return <div data-testid="export-dialog-stub" />
  }
}))

import { CaptureSelectionBar } from '@renderer/components/captures/CaptureSelectionBar'
import { fakeBridge, quietVpnWarning } from '../renderer/fakeBridge'
import { stubMatchMedia } from './matchMediaStub'
import { exportIconSelector } from './exportIcon'

const SELECTED = ['cap-1', 'cap-2']

let setFavoriteMany: ReturnType<typeof vi.fn>
let addToCaptures: ReturnType<typeof vi.fn>
let countsForCaptures: ReturnType<typeof vi.fn>
let enqueueCaptures: ReturnType<typeof vi.fn>
let listFavorites: ReturnType<typeof vi.fn>

function renderBar(props: Partial<Parameters<typeof CaptureSelectionBar>[0]> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
  return render(
    <CaptureSelectionBar
      caseId="case1"
      selectedIds={SELECTED}
      allSelected={false}
      onToggleSelectAll={vi.fn()}
      onClear={vi.fn()}
      onDeleteSelection={vi.fn()}
      {...props}
    />,
    { wrapper: Wrapper }
  )
}

beforeEach(() => {
  stubMatchMedia(false)
  setFavoriteMany = vi.fn(async () => ({ affected: 2 }))
  addToCaptures = vi.fn(async () => ({ affected: 2 }))
  countsForCaptures = vi.fn(async () => ({}))
  enqueueCaptures = vi.fn(async () => ({ accepted: 2, rejected: [] }))
  listFavorites = vi.fn(async () => [])
  fakeBridge({
    cases: { list: vi.fn(async () => [{ id: 'case1', name: 'Nightjar' }]) },
    captures: { listFavorites, setFavoriteMany },
    tags: {
      list: vi.fn(async () => [{ id: 'tag-1', name: 'phishing', color: '#f59e0b' }]),
      addToCaptures,
      countsForCaptures
    },
    recapture: { enqueueCaptures },
    egress: quietVpnWarning()
  })
})

afterEach(() => {
  cleanup()
  notifySuccess.mockReset()
  notifyWarn.mockReset()
  exportDialogProps.mockReset()
})

describe('CaptureSelectionBar', () => {
  it('shows the visible-selection count and a select-all checkbox', () => {
    renderBar()
    expect(screen.getByText('2 selected')).toBeDefined()
    expect(screen.getByTitle('Select all')).toBeDefined()
  })

  it('flips the select-all affordance when everything visible is selected', () => {
    const onToggleSelectAll = vi.fn()
    renderBar({ allSelected: true, onToggleSelectAll })
    const toggle = screen.getByTitle('Clear all')
    fireEvent.click(toggle)
    expect(onToggleSelectAll).toHaveBeenCalledOnce()
  })

  it('clears via the X button', () => {
    const onClear = vi.fn()
    renderBar({ onClear })
    fireEvent.click(screen.getByTitle('Clear selection (Esc)'))
    expect(onClear).toHaveBeenCalledOnce()
  })

  it('favorites the selection when not everything is already favorited', async () => {
    renderBar()
    fireEvent.click(await screen.findByTitle('Favorite selection'))
    await waitFor(() => expect(setFavoriteMany).toHaveBeenCalledOnce())
    expect(setFavoriteMany).toHaveBeenCalledWith({
      caseId: 'case1',
      captureIds: SELECTED,
      favorite: true
    })
    await waitFor(() => expect(notifySuccess).toHaveBeenCalledWith('Favorited 2 captures'))
  })

  it('unfavorites when the whole selection is already favorited', async () => {
    listFavorites.mockResolvedValue(SELECTED)
    renderBar()
    fireEvent.click(await screen.findByTitle('Favorite selection'))
    await waitFor(() => expect(setFavoriteMany).toHaveBeenCalledOnce())
    expect(setFavoriteMany).toHaveBeenCalledWith({
      caseId: 'case1',
      captureIds: SELECTED,
      favorite: false
    })
  })

  // #683: read as an empty list, these favorites would be sent 'favorite' again.
  it.each([
    ['are still being read', () => new Promise<never>(() => {})],
    [
      'could not be read',
      async () => {
        throw new Error('database is locked')
      }
    ]
  ])('sends no favorite while the favorites %s', async (_state, read) => {
    listFavorites.mockImplementation(read)
    renderBar()
    await waitFor(() => expect(listFavorites).toHaveBeenCalled())
    // The failed read has to reach the button, not only the bridge.
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)))

    const button = document.querySelector('.lucide-star')!.closest('button')!
    fireEvent.click(button)
    await act(async () => {})
    expect(setFavoriteMany).not.toHaveBeenCalled()
    // Reachable with Tab, so the reason in the title is too.
    expect(button.getAttribute('aria-disabled')).toBe('true')
    expect(button.disabled).toBe(false)
    expect(button.tabIndex).toBe(0)
    expect(button.title).toBe('Favorites not read')
  })

  // The picker itself is covered by BatchTagPopover.test.tsx; here only the
  // handoff matters — that the bar opens it over this case and this selection.
  it('applies a tag picked in the batch popover to the whole selection', async () => {
    renderBar()
    fireEvent.click(screen.getByTitle('Tag selection'))
    fireEvent.click(await screen.findByText('phishing'))
    await waitFor(() => expect(addToCaptures).toHaveBeenCalledOnce())
    expect(addToCaptures).toHaveBeenCalledWith({
      caseId: 'case1',
      captureIds: SELECTED,
      tagId: 'tag-1'
    })
    // The popover stays open so a second tag is a second click, not a second
    // gesture, and on apply the row state replaces the toast the interim
    // picker fired. Removal still toasts — BatchTagPopover.test.tsx covers it.
    expect(screen.queryByTestId('batch-tag-popover')).not.toBeNull()
    expect(notifySuccess).not.toHaveBeenCalled()
  })

  it('closes the tag picker on an outside click or Escape, but not on its own clicks', async () => {
    renderBar()
    const tagButton = screen.getByTitle('Tag selection')

    fireEvent.click(tagButton)
    const picker = await screen.findByText('phishing')
    // A click inside the picker is not an outside click.
    fireEvent.mouseDown(picker)
    expect(screen.queryByText('phishing')).not.toBeNull()
    // Nor is a click on the button that opened it — that path is the toggle's.
    fireEvent.mouseDown(tagButton)
    expect(screen.queryByText('phishing')).not.toBeNull()

    fireEvent.mouseDown(document.body)
    await waitFor(() => expect(screen.queryByText('phishing')).toBeNull())

    fireEvent.click(tagButton)
    await screen.findByText('phishing')
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByText('phishing')).toBeNull())
    // Escape closed the picker only; clearing the selection is the list's job.
    expect(addToCaptures).not.toHaveBeenCalled()
  })

  it('offers to create one when the picker has no tags to show', async () => {
    fakeBridge({
      cases: { list: vi.fn(async () => [{ id: 'case1', name: 'Nightjar' }]) },
      captures: { listFavorites },
      tags: { list: vi.fn(async () => []), countsForCaptures },
      recapture: {}
    })
    renderBar()
    fireEvent.click(screen.getByTitle('Tag selection'))
    expect(await screen.findByText(/type a name to create one/)).toBeDefined()
  })

  it('queues a batch recapture and reports the accepted count', async () => {
    renderBar()
    fireEvent.click(screen.getByTitle('Recapture selection'))
    await waitFor(() => expect(enqueueCaptures).toHaveBeenCalledOnce())
    expect(enqueueCaptures).toHaveBeenCalledWith({ caseId: 'case1', captureIds: SELECTED })
    await waitFor(() => expect(notifySuccess).toHaveBeenCalledWith('Recapture queued — 2 captures'))
  })

  it('warns when the recapture queue rejected part of the selection', async () => {
    enqueueCaptures.mockResolvedValue({
      accepted: 1,
      rejected: [{ url: 'https://x.test', reason: 'ignored URL pattern' }]
    })
    renderBar()
    fireEvent.click(screen.getByTitle('Recapture selection'))
    await waitFor(() =>
      expect(notifyWarn).toHaveBeenCalledWith(
        'Recapture: 1 queued, 1 rejected (ignored URL pattern)'
      )
    )
  })

  it('hands the selection ids to the delete flow', () => {
    const onDeleteSelection = vi.fn()
    renderBar({ onDeleteSelection })
    fireEvent.click(screen.getByTitle('Delete selection'))
    expect(onDeleteSelection).toHaveBeenCalledWith(SELECTED)
  })

  it('draws the export button with the one export icon', () => {
    renderBar()
    expect(screen.getByTitle('Export selection').querySelector(exportIconSelector())).not.toBeNull()
  })

  it('offers no Recapture with Persona while no Persona exists', async () => {
    const list = vi.fn(async () => [])
    fakeBridge({
      cases: { list: vi.fn(async () => [{ id: 'case1', name: 'Nightjar' }]) },
      captures: { listFavorites },
      persona: { list },
      recapture: { enqueueCaptures }
    })
    renderBar()
    await waitFor(() => expect(list).toHaveBeenCalled())
    await new Promise((r) => setTimeout(r, 0))
    expect(screen.queryByTitle('Recapture with Persona…')).toBeNull()
  })

  describe('with a Persona', () => {
    const harbor = {
      id: 'p-harbor',
      label: 'Harbor Desk',
      notes: '',
      createdAt: '',
      lastImportAt: null,
      lastImportCount: null
    }

    beforeEach(() => {
      fakeBridge({
        cases: { list: vi.fn(async () => [{ id: 'case1', name: 'Nightjar' }]) },
        captures: {
          listFavorites,
          // cap-1 was taken under Harbor Desk, so a one-click Recapture that inherited it would
          // send its id.
          list: vi.fn(async () => [
            {
              id: 'cap-1',
              url: 'https://ferrylog.example/schedule',
              personaId: harbor.id,
              personaLabel: harbor.label
            },
            { id: 'cap-2', url: 'https://ferrylog.example/notices' }
          ])
        },
        tags: { list: vi.fn(async () => []), countsForCaptures },
        persona: {
          list: vi.fn(async () => [harbor]),
          describe: vi.fn(async () => ({ count: 14, earliestExpiry: null }))
        },
        recapture: { enqueueCaptures },
        egress: quietVpnWarning()
      })
    })

    it('draws the second Recapture as a badged icon, named by its tooltip', async () => {
      renderBar()
      const button = await screen.findByTitle('Recapture with Persona…')
      expect(button.querySelector('[aria-hidden="true"].rounded-full')).not.toBeNull()
    })

    it('keeps the one-click Recapture free of a Persona, even on a Capture that carries one', async () => {
      renderBar()
      await screen.findByTitle('Recapture with Persona…')
      fireEvent.click(screen.getByTitle('Recapture selection'))

      await waitFor(() => expect(enqueueCaptures).toHaveBeenCalledOnce())
      expect(enqueueCaptures.mock.calls[0][0]).toEqual({ caseId: 'case1', captureIds: SELECTED })
      expect(enqueueCaptures.mock.calls[0][0]).not.toHaveProperty('personaId')
    })

    it('recaptures the selection with the Persona chosen in its dialog', async () => {
      renderBar()
      fireEvent.click(await screen.findByTitle('Recapture with Persona…'))
      const dialog = await screen.findByTestId('recapture-persona-dialog')
      fireEvent.click(await within(dialog).findByRole('radio', { name: /^Harbor Desk/ }))
      fireEvent.click(within(dialog).getByRole('button', { name: 'Recapture as Harbor Desk' }))

      await waitFor(() => expect(enqueueCaptures).toHaveBeenCalledOnce())
      expect(enqueueCaptures).toHaveBeenCalledWith({
        caseId: 'case1',
        captureIds: SELECTED,
        personaId: 'p-harbor'
      })
    })
  })

  it('opens the export dialog scoped to the selection (#399)', async () => {
    renderBar()
    fireEvent.click(screen.getByTitle('Export selection'))
    expect(await screen.findByTestId('export-dialog-stub')).toBeDefined()
    await waitFor(() =>
      expect(exportDialogProps).toHaveBeenCalledWith(
        expect.objectContaining({
          caseId: 'case1',
          caseName: 'Nightjar',
          selectedCaptureIds: SELECTED
        })
      )
    )
  })
})
