// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { Mock } from 'vitest'
import { act, render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import type { BirdbrainSettings, Capture, Note } from '@shared/types'
import type { EnqueueResult, RecaptureEnqueuePayload } from '@shared/ipc'
import type { NoteSelectionContext } from '@renderer/components/notes/selection/NoteSelectionOverlay'
import type { UseNoteEditorArgs } from '@renderer/components/notes/useNoteEditor'

// The panel's own chrome is what is under test. The custody section's body, the
// tag popover and the inline note editor each drag in their own data graph and
// contribute nothing to it.
vi.mock('@renderer/components/captures/ForensicsTab', () => ({
  ForensicsTab: () => <div data-testid="forensics-tab-stub" />
}))
// The section's own facts are tested in CaptureMethodSection.test.tsx; here, where it sits and
// that its link to the verification result opens Chain of custody.
vi.mock('@renderer/components/captures/CaptureMethodSection', () => ({
  CaptureMethodSection: ({ onShowCustody }: { onShowCustody: () => void }) => (
    <button data-testid="capture-method-stub" onClick={onShowCustody} />
  )
}))
vi.mock('@renderer/components/captures/TagEditorPopover', () => ({
  TagEditorPopover: () => null
}))
vi.mock('@renderer/components/notes/NoteEditor', () => ({
  NoteEditor: ({ selectionActions }: { selectionActions?: NoteSelectionContext }) => {
    editorSelectionActions(selectionActions)
    return <div data-testid="note-editor-stub" />
  }
}))
const editorSelectionActions = vi.hoisted(() => vi.fn<(actions?: NoteSelectionContext) => void>())
const editorArgs = vi.hoisted(() => vi.fn<(args: UseNoteEditorArgs) => void>())
vi.mock('@renderer/components/notes/useNoteEditor', () => ({
  useNoteEditor: (args: UseNoteEditorArgs) => {
    editorArgs(args)
    return null
  }
}))

import { CaptureDetailsPanel } from '@renderer/components/captures/CaptureDetailsPanel'
import { useAppStore } from '@renderer/stores/appStore'
import { queryKeys } from '@renderer/lib/api/keys'
import { plainTextToNoteDoc } from '@shared/noteDoc'
import { settleVpnWarning, useVpnWarningStore } from '@renderer/lib/vpnWarning'
import { fakeBridge, quietVpnWarning } from '../renderer/fakeBridge'
import {
  HIDDEN_MEMBERS_KEY,
  resetLayersStore
} from '@renderer/components/captures/annotation/layersStore'
import { stubMatchMedia } from './matchMediaStub'
import { pinNonUtcTimeZone } from './timeZoneStub'
import { MAC_PLATFORM, restorePlatform, stubPlatform } from '../renderer/platformStub'
import { isDisabledItem, nextTurn, press } from './menuKeys'

const capture: Capture = {
  id: 'cap1',
  caseId: 'case1',
  url: 'https://example.com/evidence?q=1',
  title: 'Example',
  hash: 'h',
  timestamp: '2026-08-01T12:00:00.000Z',
  createdAt: '2026-08-01T12:00:01.000Z',
  format: 'mhtml',
  method: 'extension'
}

let onCopyUrl: Mock<() => void>
let onCopyHash: Mock<() => void>
let onDuplicate: Mock<() => void>
let onOpenExternal: Mock<() => void>
let toggleFavorite: Mock<(captureId: string) => Promise<boolean>>
// What settings.json holds. A write changes it and the next read returns it, as main does.
let stored: Partial<BirdbrainSettings>
let settingsGet: Mock<() => Promise<Partial<BirdbrainSettings>>>
let settingsUpdate: Mock<
  (partial: Partial<BirdbrainSettings>) => Promise<Partial<BirdbrainSettings>>
>
let client: QueryClient

interface PanelProps {
  isDuplicating?: boolean
  onDelete?: () => void
  capture?: Capture
}

function panel(props: PanelProps = {}) {
  return (
    <CaptureDetailsPanel
      capture={props.capture ?? capture}
      caseId="case1"
      onCollapse={vi.fn()}
      onOpenExternal={onOpenExternal}
      onCopyUrl={onCopyUrl}
      onCopyHash={onCopyHash}
      onDuplicate={onDuplicate}
      isDuplicating={props.isDuplicating ?? false}
      onDelete={props.onDelete ?? vi.fn()}
      onOpenAddNote={vi.fn()}
    />
  )
}

function renderPanel(props: PanelProps = {}) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const mounted = client
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={mounted}>{children}</QueryClientProvider>
  }
  return render(panel(props), { wrapper: Wrapper })
}

// The settings read has settled, and the panel has rendered what it returned. A check that the
// section is closed means nothing before this.
async function settingsSettled(): Promise<void> {
  await waitFor(() => expect(client.getQueryState(queryKeys.settings)?.status).not.toBe('pending'))
  await nextTurn()
}

beforeEach(() => {
  stubMatchMedia(false)
  onCopyUrl = vi.fn()
  onCopyHash = vi.fn()
  onDuplicate = vi.fn()
  onOpenExternal = vi.fn()
  toggleFavorite = vi.fn(async () => true)
  stored = { custodySectionOpen: false }
  settingsGet = vi.fn(async () => ({ ...stored }))
  settingsUpdate = vi.fn(async (partial) => {
    stored = { ...stored, ...partial }
    return { ...stored }
  })
  fakeBridge({
    notes: { list: vi.fn(async () => []) },
    tags: { list: vi.fn(async () => []), getForCapture: vi.fn(async () => []) },
    captures: { listFavorites: vi.fn(async () => []), toggleFavorite },
    settings: { get: settingsGet, update: settingsUpdate }
  })
})

afterEach(() => {
  cleanup()
  restorePlatform()
})

describe('CaptureDetailsPanel actions menu', () => {
  // The item unmounts with the menu. The delete dialog records whatever holds
  // focus as it opens, and hands focus back there on close (#1536).
  it('puts focus back on the menu trigger before opening the delete dialog', async () => {
    let focusedAtDelete: Element | null = null
    renderPanel({ onDelete: () => (focusedAtDelete = document.activeElement) })
    const trigger = await screen.findByTestId('capture-details-actions-btn')
    fireEvent.click(trigger)
    const item = screen.getByRole('menuitem', { name: 'Delete capture' })
    item.focus()

    fireEvent.click(item)

    expect(focusedAtDelete).toBe(trigger)
    expect(document.activeElement).toBe(trigger)
  })

  it('opens the URL from Open URL, and closes the menu on use', async () => {
    renderPanel()
    fireEvent.click(await screen.findByTestId('capture-details-actions-btn'))

    fireEvent.click(screen.getByRole('menuitem', { name: 'Open URL' }))

    expect(onOpenExternal).toHaveBeenCalledOnce()
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('stars the Capture from Star, and closes the menu on use', async () => {
    renderPanel()
    await waitFor(() => expect(client.isFetching()).toBe(0))
    fireEvent.click(await screen.findByTestId('capture-details-actions-btn'))

    fireEvent.click(screen.getByTestId('capture-details-star-btn'))

    await waitFor(() => expect(toggleFavorite).toHaveBeenCalledWith('cap1'))
    expect(screen.queryByRole('menu')).toBeNull()
  })

  // #683: the item toggles what is stored, so it waits until that is known.
  it('offers no Star when the favorites cannot be read', async () => {
    ;(window.birdbrain.captures as unknown as Record<string, unknown>).listFavorites = vi.fn(
      async () => {
        throw new Error('database is locked')
      }
    )
    renderPanel()
    await waitFor(() => expect(client.isFetching()).toBe(0))
    fireEvent.click(await screen.findByTestId('capture-details-actions-btn'))

    const star = screen.getByTestId('capture-details-star-btn')
    expect(star.textContent).toBe('Favorites not read')
    fireEvent.click(star)
    expect(toggleFavorite).not.toHaveBeenCalled()
  })

  it('names no state and no failure on Star while the favorites are being read', async () => {
    ;(window.birdbrain.captures as unknown as Record<string, unknown>).listFavorites = vi.fn(
      () => new Promise(() => {})
    )
    renderPanel()
    fireEvent.click(await screen.findByTestId('capture-details-actions-btn'))

    const star = screen.getByTestId('capture-details-star-btn')
    expect(star.textContent).toBe('Favorites')
    fireEvent.click(star)
    expect(toggleFavorite).not.toHaveBeenCalled()
  })

  it('offers Copy URL with its accelerator, and closes the menu on use', async () => {
    renderPanel()

    fireEvent.click(await screen.findByTestId('capture-details-actions-btn'))
    const item = screen.getByTestId('capture-details-copy-url-btn')
    // The hint has to name the same accelerator the surface listens for, or the
    // menu is teaching a keystroke that does nothing.
    expect(item.textContent).toContain('Copy URL')
    expect(item.textContent).toContain('Ctrl+C')

    fireEvent.click(item)

    expect(onCopyUrl).toHaveBeenCalledOnce()
    expect(screen.queryByTestId('capture-details-copy-url-btn')).toBeNull()
  })

  // #902. Same accelerator, named the way the operator's platform names it.
  it('spells that accelerator with the Command glyph on macOS', async () => {
    stubPlatform(MAC_PLATFORM)
    renderPanel()

    fireEvent.click(await screen.findByTestId('capture-details-actions-btn'))
    const item = screen.getByTestId('capture-details-copy-url-btn')

    expect(item.textContent).toContain('⌘C')
    expect(item.textContent).not.toContain('Ctrl')
  })

  it('keeps Copy URL out of the way until the menu is opened', async () => {
    renderPanel()
    await screen.findByTestId('capture-details-actions-btn')

    expect(screen.queryByTestId('capture-details-copy-url-btn')).toBeNull()
    expect(onCopyUrl).not.toHaveBeenCalled()
  })

  // #826. The second of the mock's two copy actions, and the one with no
  // keyboard route: the menu item is the whole inline surface for it.
  it('offers Copy SHA-256, and closes the menu on use', async () => {
    renderPanel()

    fireEvent.click(await screen.findByTestId('capture-details-actions-btn'))
    const item = screen.getByTestId('capture-details-copy-hash-btn')
    expect(item.textContent).toContain('Copy SHA-256')
    // The inverse of the Copy URL property above: an accelerator hint here
    // would teach a keystroke nothing listens for.
    expect(item.textContent).not.toMatch(/Ctrl|⌘/)

    fireEvent.click(item)

    expect(onCopyHash).toHaveBeenCalledOnce()
    expect(onCopyUrl).not.toHaveBeenCalled()
    expect(screen.queryByTestId('capture-details-copy-hash-btn')).toBeNull()
  })

  it('keeps Copy SHA-256 out of the way until the menu is opened', async () => {
    renderPanel()
    await screen.findByTestId('capture-details-actions-btn')

    expect(screen.queryByTestId('capture-details-copy-hash-btn')).toBeNull()
    expect(onCopyHash).not.toHaveBeenCalled()
  })

  it('offers Duplicate and closes the menu on use (#827)', async () => {
    renderPanel()

    fireEvent.click(await screen.findByTestId('capture-details-actions-btn'))
    const item = screen.getByTestId('capture-details-duplicate-btn')
    expect(item.textContent).toContain('Duplicate')

    fireEvent.click(item)

    expect(onDuplicate).toHaveBeenCalledOnce()
    expect(screen.queryByTestId('capture-details-duplicate-btn')).toBeNull()
  })

  it('disables Duplicate while one is in flight, so a second click cannot fire', async () => {
    renderPanel({ isDuplicating: true })

    fireEvent.click(await screen.findByTestId('capture-details-actions-btn'))
    const item = screen.getByTestId('capture-details-duplicate-btn')
    expect(isDisabledItem(item)).toBe(true)
    expect(item.textContent).toContain('Duplicating')

    fireEvent.click(item)
    expect(onDuplicate).not.toHaveBeenCalled()
  })
})

describe('CaptureDetailsPanel actions menu from the keyboard', () => {
  it('opens on its first item, walks to the last with End, and skips a disabled item', async () => {
    renderPanel({ isDuplicating: true })
    // Star is disabled until the favorites are read, and focus would pass over it.
    await waitFor(() => expect(client.isFetching()).toBe(0))
    const trigger = await screen.findByTestId('capture-details-actions-btn')
    // A title alone is a tooltip; the name has to be the trigger's own (#938).
    expect(trigger.getAttribute('aria-label')).toBe('Capture actions')
    trigger.focus()
    await press('Enter')
    const star = screen.getByTestId('capture-details-star-btn')
    await waitFor(() => expect(document.activeElement).toBe(star))

    const remove = screen.getByRole('menuitem', { name: 'Delete capture' })
    await press('End', remove)
    // Duplicate sits above Delete and is disabled, so the arrow passes over it.
    await press('ArrowUp', screen.getByTestId('capture-details-recapture-btn'))
    await press('Home', star)
  })

  it('closes on Escape and returns focus to the trigger', async () => {
    renderPanel()
    const trigger = await screen.findByTestId('capture-details-actions-btn')
    fireEvent.click(trigger)
    await screen.findByRole('menu')
    await press('Escape')
    expect(screen.queryByRole('menu')).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(trigger))
  })
})

describe('CaptureDetailsPanel Chain of custody section', () => {
  function heading(): HTMLElement {
    return screen.getByTestId('custody-section-toggle')
  }

  function body(): HTMLElement | null {
    return screen.queryByTestId('custody-section-body')
  }

  it('starts closed on an installation that has stored no choice', async () => {
    renderPanel()
    await settingsSettled()

    expect(settingsGet).toHaveBeenCalled()
    expect(body()).toBeNull()
    expect(screen.queryByTestId('forensics-tab-stub')).toBeNull()
    expect(heading().getAttribute('aria-expanded')).toBe('false')
    expect(screen.getByRole('button', { name: 'Expand chain of custody' })).toBeTruthy()
    expect(settingsUpdate).not.toHaveBeenCalled()
  })

  it('starts open on an installation that stored it open', async () => {
    stored = { custodySectionOpen: true }
    renderPanel()

    expect(await screen.findByTestId('custody-section-body')).toBeTruthy()
    expect(screen.getByTestId('forensics-tab-stub')).toBeTruthy()
    expect(heading().getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByRole('button', { name: 'Collapse chain of custody' })).toBeTruthy()
    expect(settingsUpdate).not.toHaveBeenCalled()
  })

  it('opens and closes from its heading, and writes each choice to settings', async () => {
    renderPanel()
    await settingsSettled()

    fireEvent.click(heading())
    expect(body()).not.toBeNull()
    expect(screen.getByTestId('forensics-tab-stub')).toBeTruthy()
    expect(heading().getAttribute('aria-expanded')).toBe('true')
    await waitFor(() => expect(settingsUpdate).toHaveBeenCalledTimes(1))
    expect(settingsUpdate).toHaveBeenLastCalledWith({ custodySectionOpen: true })

    fireEvent.click(heading())
    expect(body()).toBeNull()
    expect(heading().getAttribute('aria-expanded')).toBe('false')
    await waitFor(() => expect(settingsUpdate).toHaveBeenCalledTimes(2))
    expect(settingsUpdate).toHaveBeenLastCalledWith({ custodySectionOpen: false })
  })

  it('opens and closes from the chevron, and writes each choice to settings', async () => {
    renderPanel()
    await settingsSettled()

    fireEvent.click(screen.getByRole('button', { name: 'Expand chain of custody' }))
    expect(body()).not.toBeNull()
    await waitFor(() => expect(settingsUpdate).toHaveBeenCalledTimes(1))
    expect(settingsUpdate).toHaveBeenLastCalledWith({ custodySectionOpen: true })

    fireEvent.click(screen.getByRole('button', { name: 'Collapse chain of custody' }))
    expect(body()).toBeNull()
    await waitFor(() => expect(settingsUpdate).toHaveBeenCalledTimes(2))
    expect(settingsUpdate).toHaveBeenLastCalledWith({ custodySectionOpen: false })
  })

  it('reads the stored choice back the next time the panel mounts', async () => {
    renderPanel()
    await settingsSettled()
    fireEvent.click(heading())
    await waitFor(() => expect(stored.custodySectionOpen).toBe(true))
    cleanup()

    renderPanel()
    expect(await screen.findByTestId('custody-section-body')).toBeTruthy()
    fireEvent.click(heading())
    await waitFor(() => expect(stored.custodySectionOpen).toBe(false))
    cleanup()

    renderPanel()
    await settingsSettled()
    expect(body()).toBeNull()
  })

  it('stays as it was left when another Capture is selected', async () => {
    const { rerender } = renderPanel()
    await settingsSettled()
    fireEvent.click(heading())
    expect(body()).not.toBeNull()

    rerender(panel({ capture: { ...capture, id: 'cap2' } }))
    expect(body()).not.toBeNull()
    expect(heading().getAttribute('aria-expanded')).toBe('true')
  })

  it('opens at once, and stays open, when the settings write fails', async () => {
    settingsUpdate.mockRejectedValueOnce(new Error('disk full'))
    renderPanel()
    await settingsSettled()

    fireEvent.click(heading())
    expect(body()).not.toBeNull()
    await waitFor(() => expect(settingsUpdate).toHaveBeenCalledTimes(1))
    await nextTurn()
    expect(body()).not.toBeNull()
    expect(stored.custodySectionOpen).toBe(false)
  })

  it('opens when the settings could not be read', async () => {
    settingsGet.mockRejectedValue(new Error('unreadable'))
    renderPanel()
    await settingsSettled()
    expect(client.getQueryState(queryKeys.settings)?.status).toBe('error')
    expect(body()).toBeNull()

    fireEvent.click(heading())
    expect(body()).not.toBeNull()
    await waitFor(() =>
      expect(settingsUpdate).toHaveBeenLastCalledWith({ custodySectionOpen: true })
    )
  })

  it('re-verifies from its heading while it is closed, and stays closed', async () => {
    let finish: (result: { status: string }) => void = () => {}
    const verify = vi.fn(() => new Promise<{ status: string }>((resolve) => (finish = resolve)))
    window.birdbrain.captures.verify = verify as unknown as typeof window.birdbrain.captures.verify
    renderPanel()
    await settingsSettled()
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    const reverify = screen.getByTestId('forensics-reverify-btn')
    expect(reverify.textContent).toBe('Re-verify')
    expect(body()).toBeNull()

    fireEvent.click(reverify)

    await waitFor(() => expect(reverify.textContent).toBe('Verifying…'))
    expect(verify.mock.calls).toEqual([['cap1']])
    expect(reverify.hasAttribute('disabled')).toBe(true)
    expect(body()).toBeNull()

    finish({ status: 'verified' })
    await waitFor(() => expect(reverify.textContent).toBe('Re-verify'))
    // The header chip reads the Capture, which this refetch brings up to date.
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.captures('case1') })
    expect(reverify.hasAttribute('disabled')).toBe(false)
    expect(body()).toBeNull()
    expect(settingsUpdate).not.toHaveBeenCalled()
  })
})

describe('CaptureDetailsPanel Recapture at the VPN warning', () => {
  it('shows no Recapture error when the Operator stops at the warning', async () => {
    useVpnWarningStore.setState({ open: false, request: null, settle: null })
    const enqueue = vi.fn(async () => ({
      batchId: 'batch',
      accepted: 1,
      jobIds: ['job'],
      rejected: []
    }))
    window.birdbrain.recapture.enqueue = enqueue
    window.birdbrain.egress.checkVpnWarning = vi.fn(async () => ({
      caseId: 'case1',
      warn: true,
      canMute: true
    }))
    renderPanel()
    const trigger = await screen.findByTestId('capture-details-actions-btn')
    fireEvent.click(trigger)
    fireEvent.click(screen.getByTestId('capture-details-recapture-btn'))
    await waitFor(() => expect(useVpnWarningStore.getState().open).toBe(true))
    act(() => settleVpnWarning('dismiss'))

    // The item is enabled again once the stopped Recapture has settled.
    fireEvent.click(trigger)
    await waitFor(() =>
      expect(isDisabledItem(screen.getByTestId('capture-details-recapture-btn'))).toBe(false)
    )
    expect(enqueue).not.toHaveBeenCalled()
    expect(screen.queryByTestId('capture-details-recapture-error')).toBeNull()
  })
})

describe('CaptureDetailsPanel Recapture with Persona', () => {
  const harbor = {
    id: 'p-harbor',
    label: 'Harbor Desk',
    notes: '',
    createdAt: '',
    lastImportAt: null,
    lastImportCount: null
  }
  const stamped: Capture = {
    ...capture,
    method: 'background',
    personaId: 'p-harbor',
    personaLabel: 'Harbor Desk'
  }
  const accepted: EnqueueResult = { batchId: 'batch', accepted: 1, jobIds: ['job'], rejected: [] }

  function stubPersonas(list: (typeof harbor)[]) {
    const { birdbrain } = window
    birdbrain.persona.list = vi.fn(async () => list)
    birdbrain.persona.describe = vi.fn(async () => ({ count: 14, earliestExpiry: null }))
    birdbrain.captures.list = vi.fn(async () => [capture])
    birdbrain.egress.checkVpnWarning = quietVpnWarning().checkVpnWarning
  }

  async function openMenu() {
    fireEvent.click(await screen.findByTestId('capture-details-actions-btn'))
    await screen.findByRole('menu')
  }

  it('offers no second Recapture while no Persona exists', async () => {
    stubPersonas([])
    renderPanel()
    await waitFor(() => expect(window.birdbrain.persona.list).toHaveBeenCalled())
    await nextTurn()
    await openMenu()

    expect(screen.getByTestId('capture-details-recapture-btn')).toBeTruthy()
    expect(screen.queryByTestId('capture-details-recapture-persona-btn')).toBeNull()
  })

  it('keeps the one-click Recapture free of a Persona, even on a Capture that carries one', async () => {
    stubPersonas([harbor])
    const enqueue = vi
      .fn<(payload: RecaptureEnqueuePayload) => Promise<EnqueueResult>>()
      .mockResolvedValue(accepted)
    window.birdbrain.recapture.enqueue = enqueue
    renderPanel({ capture: stamped })
    await openMenu()
    await screen.findByTestId('capture-details-recapture-persona-btn')
    fireEvent.click(screen.getByTestId('capture-details-recapture-btn'))

    await waitFor(() => expect(enqueue).toHaveBeenCalledOnce())
    expect(enqueue.mock.calls[0]).toEqual([
      { urls: [capture.url], caseId: 'case1', supersedesCaptureId: 'cap1' }
    ])
    expect(enqueue.mock.calls[0][0]).not.toHaveProperty('personaId')
  })

  it('recaptures this Capture with the Persona chosen in its dialog', async () => {
    stubPersonas([harbor])
    const enqueueCaptures = vi.fn(async () => accepted)
    window.birdbrain.recapture.enqueueCaptures = enqueueCaptures
    renderPanel()
    await openMenu()
    const item = await screen.findByTestId('capture-details-recapture-persona-btn')
    expect(item.textContent).toBe('Recapture with Persona…')
    fireEvent.click(item)

    const dialog = await screen.findByTestId('recapture-persona-dialog')
    fireEvent.click(await within(dialog).findByRole('radio', { name: /^Harbor Desk/ }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Recapture as Harbor Desk' }))

    await waitFor(() => expect(enqueueCaptures).toHaveBeenCalledOnce())
    expect(enqueueCaptures.mock.calls[0]).toEqual([
      { caseId: 'case1', captureIds: ['cap1'], personaId: 'p-harbor' }
    ])
  })
})

describe('CaptureDetailsPanel Persona row', () => {
  it('names the Persona of a background Capture, in full on hover', async () => {
    const label = 'Harbor Desk, the night-shift account for the ferry line operator'
    renderPanel({ capture: { ...capture, method: 'background', personaLabel: label } })

    const row = await screen.findByTestId('capture-details-persona')
    expect(row.textContent).toBe(`${label}· persona session used`)
    const name = within(row).getByText(label)
    expect(name.getAttribute('title')).toBe(label)
    expect(name.className).toContain('truncate')
  })

  // The row #1499 shipped, markup and all, so the launched wording leaves it as it was.
  it('renders the background row as before the launched wording', async () => {
    renderPanel({ capture: { ...capture, method: 'background', personaLabel: 'Harbor Desk' } })

    expect((await screen.findByTestId('capture-details-persona')).outerHTML).toBe(
      '<span data-testid="capture-details-persona" class="flex flex-wrap gap-x-1">' +
        '<span class="max-w-full truncate text-text-primary" title="Harbor Desk">Harbor Desk</span>' +
        '<span class="text-text-muted">· persona session used</span></span>'
    )
  })

  it('shows no row for a background Capture made with no Persona', async () => {
    renderPanel({ capture: { ...capture, method: 'background' } })
    await screen.findByTestId('capture-details-actions-btn')
    expect(screen.queryByTestId('capture-details-persona')).toBeNull()
  })

  // Frame D of #1833's drawing: the label, then the method's wording in muted text.
  it('names the Persona of a launched Capture, in full on hover', async () => {
    const label = 'Harbor Desk, the night-shift account for the ferry line operator'
    renderPanel({ capture: { ...capture, method: 'launched', personaLabel: label } })

    const row = await screen.findByTestId('capture-details-persona')
    expect(row.textContent).toBe(`${label}· captured in the Persona's launched browser`)
    const name = within(row).getByText(label)
    expect(name.getAttribute('title')).toBe(label)
    expect(name.className).toContain('truncate')
    expect(within(row).getByText("· captured in the Persona's launched browser").className).toBe(
      'text-text-muted'
    )
  })

  it('shows no row for a launched Capture made with no Persona', async () => {
    renderPanel({ capture: { ...capture, method: 'launched' } })
    await screen.findByTestId('capture-details-actions-btn')
    expect(screen.queryByTestId('capture-details-persona')).toBeNull()
  })

  // Ruling 47's wording for a Capture a running Capture Session took (#600).
  it('names the Persona of a launched-passive Capture as taken without a click', async () => {
    const label = 'Harbor Desk'
    renderPanel({ capture: { ...capture, method: 'launched-passive', personaLabel: label } })

    const row = await screen.findByTestId('capture-details-persona')
    expect(row.textContent).toBe(
      `${label}· taken without a click in the Persona's launched browser`
    )
    expect(
      within(row).getByText("· taken without a click in the Persona's launched browser").className
    ).toBe('text-text-muted')
  })

  it('shows no row for a launched-passive Capture made with no Persona', async () => {
    renderPanel({ capture: { ...capture, method: 'launched-passive' } })
    await screen.findByTestId('capture-details-actions-btn')
    expect(screen.queryByTestId('capture-details-persona')).toBeNull()
  })

  // A duplicate copies its source's Persona fields, but no Persona session rendered it.
  it('shows no row for any other method, even one that carries a Persona', async () => {
    for (const method of ['duplicate', 'extension', 'companion'] as const) {
      renderPanel({ capture: { ...capture, method, personaLabel: 'Harbor Desk' } })
      await screen.findByTestId('capture-details-actions-btn')
      expect(screen.queryByTestId('capture-details-persona')).toBeNull()
      cleanup()
    }
  })

  // The method column is unconstrained text that the repository casts, so a row can name a key
  // every object inherits.
  it('shows no row for a method named after an inherited object key', async () => {
    const method = 'constructor' as string as Capture['method']
    renderPanel({ capture: { ...capture, method, personaLabel: 'Harbor Desk' } })
    await screen.findByTestId('capture-details-actions-btn')
    expect(screen.queryByTestId('capture-details-persona')).toBeNull()
  })
})

describe('CaptureDetailsPanel Exhibit citation (#1510)', () => {
  it('shows the resolved citation beside the heading, and nothing without one', async () => {
    renderPanel()
    expect(await screen.findByTestId('capture-details-actions-btn')).toBeTruthy()
    expect(screen.queryByTestId('capture-details-citation')).toBeNull()

    cleanup()
    renderPanel({ capture: { ...capture, exhibitNumber: 3, exhibitCitation: 'MB-3' } })
    expect((await screen.findByTestId('capture-details-citation')).textContent).toBe('MB-3')
  })
})

describe('CaptureDetailsPanel provenance line', () => {
  it('names the method for a duplicate, so it cannot read as an ordinary capture', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <CaptureDetailsPanel
        capture={{ ...capture, method: 'duplicate', duplicateOfCaptureId: 'cap0' }}
        caseId="case1"
        onCollapse={vi.fn()}
        onOpenExternal={vi.fn()}
        onCopyUrl={onCopyUrl}
        onCopyHash={onCopyHash}
        onDuplicate={onDuplicate}
        isDuplicating={false}
        onDelete={vi.fn()}
        onOpenAddNote={vi.fn()}
      />,
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        )
      }
    )

    expect(await screen.findByText(/Duplicate/)).toBeTruthy()
  })

  // #600: a Capture taken without a click names that on its Captured row, with or without a
  // Persona, so it never reads as the unlabelled, operator-witnessed `extension` baseline.
  it('says a launched-passive Capture was taken without a click', async () => {
    for (const personaLabel of [undefined, 'Harbor Desk']) {
      renderPanel({ capture: { ...capture, method: 'launched-passive', personaLabel } })
      expect(
        (await screen.findByText(/MHTML Archive/)).textContent?.endsWith(
          ' · MHTML Archive · Taken without a click'
        )
      ).toBe(true)
      cleanup()
    }
  })

  // #2380: the label of the Companion design's D13.
  it('names the Companion for a companion Capture', async () => {
    renderPanel({ capture: { ...capture, method: 'companion' } })
    expect(
      (await screen.findByText(/MHTML Archive/)).textContent?.endsWith(
        ' · MHTML Archive · Companion'
      )
    ).toBe(true)
  })

  it('never calls a launched-passive Capture witnessed', async () => {
    renderPanel({
      capture: { ...capture, method: 'launched-passive', personaLabel: 'Harbor Desk' }
    })
    await screen.findByTestId('capture-details-persona')
    expect(document.body.textContent).toMatch(/without a click/)
    expect(document.body.textContent).not.toMatch(/witness/i)
  })
})

describe('CaptureDetailsPanel relative times', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  // The compiled panel caches what it renders on its inputs, so the age has to
  // come from the ticking clock rather than a Date.now() read during render.
  it('ages "Captured" as the minute ticks over', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
    vi.setSystemTime(new Date('2026-08-01T12:00:30.000Z'))
    renderPanel()
    expect(await screen.findByText(/just now/)).toBeTruthy()
    act(() => {
      vi.advanceTimersByTime(60_000)
    })
    expect(screen.getByText(/1 minute ago/)).toBeTruthy()
  })
})

// #1520: the hover behind the relative time names the capture time in UTC, as the viewer does.
describe('CaptureDetailsPanel capture time', () => {
  pinNonUtcTimeZone()

  it('names the full capture time in UTC behind the relative one', async () => {
    renderPanel({ capture: { ...capture, timestamp: '2026-08-01T21:04:05.000Z' } })

    expect((await screen.findByText(/MHTML Archive/)).getAttribute('title')).toBe(
      'Aug 1, 2026 21:04:05 UTC'
    )
  })
})

// #491: a stored result says when its check ran, so an old one does not read as current.
describe('CaptureDetailsPanel last verification (#491)', () => {
  pinNonUtcTimeZone()

  const lastVerifiedAt = '2026-08-01T21:04:05.000Z'

  it.each([
    ['verified', 'Matches the recorded hash'],
    ['tampered', 'Changed since capture'],
    ['chain-broken', 'Chain check failed'],
    ['missing', 'Missing'],
    ['legacy', 'Legacy HTML'],
    ['verifier-too-old', 'Verifier too old']
  ] as const)(
    'shows when the stored check ran, in UTC, while Chain of custody is closed (%s)',
    async (lastVerifiedStatus, label) => {
      renderPanel({ capture: { ...capture, lastVerifiedStatus, lastVerifiedAt } })
      await settingsSettled()

      expect(screen.queryByTestId('forensics-tab-stub')).toBeNull()
      const line = screen.getByTestId('capture-details-last-verification')
      expect(line.textContent).toBe('Last verification: Aug 1, 2026 21:04:05 UTC')
      const chip = screen.getByTestId('capture-details-provenance-chip')
      expect(line.closest('section')).toBe(chip.closest('section'))
      expect(chip.contains(line)).toBe(false)
      expect(screen.getByTestId('capture-details-provenance-label').textContent).toBe(label)
    }
  )

  it('shows the time of the new run when the Capture is refetched', async () => {
    const stale: Capture = { ...capture, lastVerifiedStatus: 'verified', lastVerifiedAt }
    const { rerender } = renderPanel({ capture: stale })
    expect((await screen.findByTestId('capture-details-last-verification')).textContent).toBe(
      'Last verification: Aug 1, 2026 21:04:05 UTC'
    )

    rerender(panel({ capture: { ...stale, lastVerifiedAt: '2026-08-02T03:04:05.000Z' } }))

    expect(screen.getByTestId('capture-details-last-verification').textContent).toBe(
      'Last verification: Aug 2, 2026 03:04:05 UTC'
    )
  })

  it('shows no time without a stored status, and the status alone without a time', async () => {
    renderPanel({ capture: { ...capture, lastVerifiedAt } })
    expect((await screen.findByTestId('capture-details-provenance-label')).textContent).toBe(
      'Not verified'
    )
    expect(screen.queryByTestId('capture-details-last-verification')).toBeNull()
    expect(document.body.textContent).not.toMatch(/last verification|21:04:05/i)
    cleanup()

    renderPanel({ capture: { ...capture, lastVerifiedStatus: 'verified' } })
    expect((await screen.findByTestId('capture-details-provenance-label')).textContent).toBe(
      'Matches the recorded hash'
    )
    expect(screen.queryByTestId('capture-details-last-verification')).toBeNull()
    expect(document.body.textContent).not.toMatch(/last verification|invalid date/i)
  })

  it('does not verify a Capture when it is opened or switched to', async () => {
    const verifyCapture = vi.fn()
    const verifyExhibits = vi.fn()
    window.birdbrain.captures.verify = verifyCapture
    window.birdbrain.exhibits.verify = verifyExhibits
    const { rerender } = renderPanel({
      capture: { ...capture, lastVerifiedStatus: 'verified', lastVerifiedAt }
    })
    await settingsSettled()

    rerender(
      panel({ capture: { ...capture, id: 'cap2', lastVerifiedStatus: 'tampered', lastVerifiedAt } })
    )
    await nextTurn()

    expect(screen.getByTestId('capture-details-provenance-label').textContent).toBe(
      'Changed since capture'
    )
    expect(verifyCapture).not.toHaveBeenCalled()
    expect(verifyExhibits).not.toHaveBeenCalled()
  })
})

describe('CaptureDetailsPanel How it was taken (#1816)', () => {
  it('sits above Chain of custody', async () => {
    renderPanel()
    const section = await screen.findByTestId('capture-method-stub')
    const custody = screen.getByTestId('custody-section-toggle')
    expect(section.compareDocumentPosition(custody) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('opens Chain of custody from its link to the verification result, and keeps it open', async () => {
    renderPanel()
    await settingsSettled()
    expect(screen.queryByTestId('custody-section-body')).toBeNull()

    fireEvent.click(screen.getByTestId('capture-method-stub'))
    expect(screen.getByTestId('custody-section-body')).toBeTruthy()
    await waitFor(() =>
      expect(settingsUpdate).toHaveBeenLastCalledWith({ custodySectionOpen: true })
    )

    fireEvent.click(screen.getByTestId('capture-method-stub'))
    expect(screen.getByTestId('custody-section-body')).toBeTruthy()
  })

  it('names the method of a launched Capture in the Captured row', async () => {
    renderPanel({ capture: { ...capture, method: 'launched' } })
    expect((await screen.findByText(/MHTML Archive/)).textContent).toMatch(
      / · MHTML Archive · Launched browser$/
    )
  })
})

// #874: the note a tag from the inline editor attaches to.
describe('CaptureDetailsPanel note for the Tag action', () => {
  const NOTE_AT = '2026-08-02T00:00:00.000Z'
  const ownNote: Note = {
    id: 'own-note',
    caseId: 'case1',
    captureId: 'cap1',
    title: 'Example',
    body: 'wire transfer',
    createdAt: NOTE_AT,
    updatedAt: NOTE_AT
  }

  async function openEditor(notes: Note[]) {
    editorArgs.mockClear()
    editorSelectionActions.mockClear()
    const create = vi.fn(async (params: Partial<Note>) => ({ ...ownNote, ...params, id: 'new' }))
    const update = vi.fn(async (params: Partial<Note>) => ({ ...ownNote, ...params }))
    fakeBridge({
      notes: { list: vi.fn(async () => notes), create, update },
      tags: { list: vi.fn(async () => []), getForCapture: vi.fn(async () => []) },
      captures: { listFavorites: vi.fn(async () => []), toggleFavorite },
      settings: { get: settingsGet, update: settingsUpdate }
    })
    renderPanel()
    await screen.findByTestId('note-editor-stub')
    return { create, update }
  }

  const typeDraft = (text: string): string => {
    const bodyDoc = JSON.stringify(plainTextToNoteDoc(text))
    act(() => editorArgs.mock.lastCall![0].onChange!(() => bodyDoc))
    return bodyDoc
  }

  const resolveNoteId = () => editorSelectionActions.mock.lastCall![0]!.resolveNoteId()

  it("is the Capture's own note where it has one, and creates none", async () => {
    const { create } = await openEditor([ownNote])

    expect(await act(resolveNoteId)).toBe('own-note')
    expect(create).not.toHaveBeenCalled()
  })

  it('is the own note, with an unsaved edit saved to it', async () => {
    const { create, update } = await openEditor([ownNote])
    const bodyDoc = typeDraft('second wire transfer')
    expect(update).not.toHaveBeenCalled()

    expect(await act(resolveNoteId)).toBe('own-note')
    expect(update).toHaveBeenCalledExactlyOnceWith({ id: 'own-note', bodyDoc })
    expect(create).not.toHaveBeenCalled()
  })

  it('is refused when the unsaved edit cannot be saved', async () => {
    const { create, update } = await openEditor([ownNote])
    update.mockRejectedValue(new Error('disk full'))
    typeDraft('second wire transfer')

    await expect(act(resolveNoteId)).rejects.toThrow('disk full')
    expect(create).not.toHaveBeenCalled()
  })

  it('is a new note on the Capture, written from the draft', async () => {
    const { create } = await openEditor([])
    const bodyDoc = typeDraft('wire transfer')
    expect(create).not.toHaveBeenCalled()

    expect(await act(resolveNoteId)).toBe('new')
    expect(create).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ caseId: 'case1', captureId: 'cap1', bodyDoc })
    )
  })

  it('is refused while the editor is blank', async () => {
    const { create } = await openEditor([])

    await expect(act(resolveNoteId)).rejects.toThrow('Write the note before tagging it')
    expect(create).not.toHaveBeenCalled()
  })
})

// #2540: a pin's Note names the Capture it is on, as the note written in this panel does.
describe('CaptureDetailsPanel and the Notes of pins', () => {
  const written = (id: string, updatedAt: string, pinned = false): Note => ({
    id,
    caseId: 'case1',
    captureId: 'cap1',
    title: pinned ? '' : 'Example',
    body: id,
    createdAt: updatedAt,
    updatedAt,
    ...(pinned
      ? {
          pin: {
            number: 1,
            captureId: 'cap1',
            captureTitle: 'Example',
            authorName: null,
            authorHue: 'accent',
            captureDeleted: false,
            readOnly: false
          }
        }
      : {})
  })

  function stubNotes(notes: Note[]) {
    editorArgs.mockClear()
    fakeBridge({
      notes: { list: vi.fn(async () => notes) },
      tags: { list: vi.fn(async () => []), getForCapture: vi.fn(async () => []) },
      captures: { listFavorites: vi.fn(async () => []), toggleFavorite },
      settings: { get: settingsGet, update: settingsUpdate }
    })
    renderPanel()
  }

  it("edits the Capture's own note, though a pin's Note on it is newer, and counts no pin", async () => {
    stubNotes([
      written('pin-note', '2026-08-03T00:00:00.000Z', true),
      written('own-note', '2026-08-02T00:00:00.000Z')
    ])
    await waitFor(() => expect(editorArgs.mock.lastCall?.[0].noteId).toBe('own-note'))
    expect(screen.queryByText('2 notes')).toBeNull()
  })

  it("starts a new note where the Capture has only a pin's Note", async () => {
    stubNotes([written('pin-note', '2026-08-03T00:00:00.000Z', true)])
    await settingsSettled()
    await waitFor(() => expect(client.getQueryData(queryKeys.notes('case1'))).toHaveLength(1))
    await nextTurn()
    expect(editorArgs.mock.lastCall?.[0].noteId).toBeUndefined()
  })
})

// #2530: a Capture with nothing drawn on it says so, and offers the editor.
describe('CaptureDetailsPanel with no annotations', () => {
  function stubAnnotations(
    shapes: number,
    screenshot: string | null = 'AAAA',
    deleted: number[] = shapes === 0 ? [] : [2]
  ) {
    fakeBridge({
      notes: { list: vi.fn(async () => []) },
      tags: { list: vi.fn(async () => []), getForCapture: vi.fn(async () => []) },
      captures: {
        listFavorites: vi.fn(async () => []),
        toggleFavorite,
        getContent: vi.fn(async () => screenshot)
      },
      settings: { get: settingsGet, update: settingsUpdate },
      annotations: {
        get: vi.fn(async () => ({
          annotations:
            shapes === 0
              ? null
              : {
                  captureId: 'cap1',
                  schemaVersion: 1,
                  shapes: [
                    {
                      kind: 'rect',
                      id: 'r1',
                      x: 1,
                      y: 1,
                      w: 9,
                      h: 9,
                      stroke: '#000',
                      strokeWidth: 2
                    }
                  ],
                  imageWidth: 100,
                  imageHeight: 100,
                  updatedAt: 'now',
                  updatedBy: null
                },
          pins:
            shapes === 0
              ? []
              : [
                  {
                    id: 'p1',
                    captureId: 'cap1',
                    number: 1,
                    body: 'The login form',
                    createdAt: '2026-08-01T12:00:00.000Z',
                    updatedAt: '2026-08-01T12:00:00.000Z'
                  }
                ],
          deletedPins: deleted
        }))
      }
    })
  }

  afterEach(() => {
    useAppStore.setState({ annotating: false, selectedCaptureId: null })
  })

  it('shows the empty state, whose Annotate opens the editor on the Screenshot view', async () => {
    stubAnnotations(0)
    useAppStore.getState().setSelectedCaptureId('cap1')
    useAppStore.getState().setActiveViewerTab('page')
    renderPanel()

    const empty = await screen.findByTestId('capture-details-annotations-empty')
    expect(empty.textContent).toContain('No annotations yet')
    expect(empty.textContent).toContain('The stored screenshot never changes.')

    fireEvent.click(within(empty).getByRole('button', { name: 'Annotate' }))
    expect(useAppStore.getState().activeViewerTab).toBe('screenshot')
    expect(useAppStore.getState().annotating).toBe(true)
  })

  it('offers no Annotate on a Capture with no screenshot to draw on', async () => {
    stubAnnotations(0, null)
    renderPanel()
    await settingsSettled()
    await waitFor(() => expect(window.birdbrain.captures.getContent).toHaveBeenCalled())
    await waitFor(() => expect(window.birdbrain.annotations.get).toHaveBeenCalled())
    await nextTurn()
    expect(screen.queryByTestId('capture-details-annotations-empty')).toBeNull()
  })

  it('says nothing about annotations on a Capture that has some', async () => {
    stubAnnotations(1)
    renderPanel()
    await settingsSettled()
    await waitFor(() => expect(window.birdbrain.annotations.get).toHaveBeenCalled())
    await nextTurn()
    expect(screen.queryByTestId('capture-details-annotations-empty')).toBeNull()
  })

  // #2541: the Pins tab takes the place of the legend that floated over the screenshot.
  it('lists the pins of a Capture that has annotations in the Pins tab', async () => {
    stubAnnotations(1)
    renderPanel()
    const section = await screen.findByTestId('capture-details-annotations')
    expect(within(section).getByRole('tab', { name: /Pins/ })).toBeDefined()
    expect(within(section).getByTestId('pins-tab-row').textContent).toContain('The login form')
    expect(within(section).getByTestId('pins-tab-deleted').textContent).toBe(
      'Pin 2 deleted. Numbers are never reused.'
    )
  })

  it('keeps the Pins tab for a Capture whose only annotation was a pin since deleted', async () => {
    stubAnnotations(0, 'AAAA', [1])
    renderPanel()
    const section = await screen.findByTestId('capture-details-annotations')
    expect(within(section).getByTestId('pins-tab-empty').textContent).toContain('No pins yet')
    expect(within(section).getByTestId('pins-tab-deleted').textContent).toBe(
      'Pin 1 deleted. Numbers are never reused.'
    )
    expect(screen.queryByTestId('capture-details-annotations-empty')).toBeNull()
  })

  it('starts the Pins tab filter empty on another Capture', async () => {
    stubAnnotations(1)
    const { rerender } = renderPanel()
    const filter = await screen.findByTestId('pins-filter')
    fireEvent.change(filter, { target: { value: 'zebra' } })
    expect(screen.getByTestId('pins-tab-no-match')).toBeDefined()
    rerender(panel({ capture: { ...capture, id: 'cap2' } }))
    await waitFor(() =>
      expect((screen.getByTestId('pins-filter') as HTMLInputElement).value).toBe('')
    )
    expect(screen.queryByTestId('pins-tab-no-match')).toBeNull()
  })

  // #2541 asks for the tab's own empty state. The rail's empty state stays above it: the design
  // gives the two their own places, and no picture shows a Capture with neither.
  it("shows the Pins tab with its empty state beside the rail's on a Capture with no annotations", async () => {
    stubAnnotations(0)
    renderPanel()
    const empty = await screen.findByTestId('capture-details-annotations-empty')
    expect(empty.textContent).toContain('No annotations yet')
    const section = screen.getByTestId('capture-details-annotations')
    expect(within(section).getByRole('tab', { name: /Pins/ })).toBeDefined()
    expect(within(section).getByTestId('pins-tab-empty').textContent).toBe(
      'No pins yetDrop a pin (P) to add a note.'
    )
  })

  it('shows no Pins tab on a Capture with no screenshot', async () => {
    stubAnnotations(1, null)
    renderPanel()
    await settingsSettled()
    await waitFor(() => expect(window.birdbrain.captures.getContent).toHaveBeenCalled())
    await waitFor(() => expect(window.birdbrain.annotations.get).toHaveBeenCalled())
    await nextTurn()
    expect(screen.queryByTestId('capture-details-annotations')).toBeNull()
  })
})

// #2547: a Shared Case has a Layers tab beside Pins, with a switch for each member.
describe('CaptureDetailsPanel Layers tab', () => {
  const rosterEntry = (installationId: string, code: string, name: string, index: number) => ({
    caseId: 'case1',
    installationId,
    publicKeyPem: 'pem',
    memberCode: code,
    operatorName: name,
    nodeId: `node-${code}`,
    role: index === 0 ? 'owner' : 'member',
    addedAtIndex: index,
    revokedAtIndex: null,
    fingerprint: null
  })

  function stubShared(sharedAt: string | null) {
    fakeBridge({
      notes: { list: vi.fn(async () => []) },
      tags: { list: vi.fn(async () => []), getForCapture: vi.fn(async () => []) },
      captures: {
        listFavorites: vi.fn(async () => []),
        toggleFavorite,
        getContent: vi.fn(async () => 'AAAA')
      },
      settings: { get: settingsGet, update: settingsUpdate },
      cases: {
        get: vi.fn(async () => ({
          id: 'case1',
          name: 'Ferry Line',
          sharedAt,
          isDemo: false,
          archived: false,
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z'
        }))
      },
      sharing: {
        getMembers: vi.fn(async () => ({
          caseId: 'case1',
          installationId: 'inst-rv',
          isOwner: true,
          members: [
            rosterEntry('inst-rv', 'RV', 'R. Vance', 0),
            rosterEntry('inst-jl', 'JL', 'J. Lind', 1)
          ],
          invites: [],
          pendingJoins: []
        }))
      },
      manifest: {
        snapshot: vi.fn(async () => ({
          caseId: 'case1',
          entries: [],
          chain: { valid: true },
          signers: [],
          head: null,
          citationRule: { prefixed: true, localMemberCode: 'RV' }
        }))
      },
      annotations: {
        get: vi.fn(async () => ({
          annotations: null,
          pins: [],
          deletedPins: [],
          others: [
            {
              authorInstallationId: 'inst-jl',
              authorName: 'J. Lind',
              authorHue: 1,
              leftAt: null,
              hasLayer: true,
              verified: true,
              layer: {
                captureId: 'cap1',
                schemaVersion: 1,
                shapes: [
                  {
                    kind: 'rect',
                    id: 'j1',
                    x: 1,
                    y: 1,
                    w: 9,
                    h: 9,
                    stroke: '#000',
                    strokeWidth: 2
                  }
                ],
                imageWidth: 100,
                imageHeight: 100,
                updatedAt: 'now',
                updatedBy: null
              },
              pins: [],
              deletedPins: []
            }
          ]
        }))
      }
    })
  }

  afterEach(() => {
    localStorage.clear()
    resetLayersStore()
  })

  it("switches a member's annotations off for this Case, and remembers it", async () => {
    stubShared('2026-12-10T00:00:00.000Z')
    renderPanel()
    const section = await screen.findByTestId('capture-details-annotations')
    fireEvent.click(await within(section).findByRole('tab', { name: /Layers/ }))
    const rows = await within(section).findAllByTestId('layers-row')
    expect(rows.map((r) => r.getAttribute('data-member'))).toEqual(['own', 'inst-jl'])
    expect(within(rows[0]).getByTestId('layers-row-line').textContent).toBe('No annotations here')
    expect(within(rows[1]).getByTestId('layers-row-line').textContent).toBe('1 annotation · 0 pins')
    fireEvent.click(within(rows[1]).getByRole('switch'))
    await waitFor(() =>
      expect(within(section).getAllByTestId('layers-row-line')[1].textContent).toBe(
        '1 annotation · 0 pins · hidden'
      )
    )
    expect(within(section).getByRole('switch').getAttribute('aria-checked')).toBe('false')
    expect(JSON.parse(localStorage.getItem(HIDDEN_MEMBERS_KEY)!)).toEqual({ case1: ['inst-jl'] })
  })

  it('has no Layers tab in a Case that is not shared', async () => {
    stubShared(null)
    renderPanel()
    const section = await screen.findByTestId('capture-details-annotations')
    await waitFor(() => expect(window.birdbrain.cases.get).toHaveBeenCalled())
    await nextTurn()
    expect(
      within(section)
        .getAllByRole('tab')
        .map((t) => t.textContent)
    ).toEqual(['Pins0'])
  })
})

describe('CaptureDetailsPanel when a read fails (#683)', () => {
  it('puts the failure in place of the note editor, and the editor back after a Retry', async () => {
    const list = vi.fn(async () => []).mockRejectedValueOnce(new Error('database is locked'))
    fakeBridge({
      notes: { list },
      tags: { list: vi.fn(async () => []), getForCapture: vi.fn(async () => []) },
      captures: { listFavorites: vi.fn(async () => []) },
      settings: { get: settingsGet, update: settingsUpdate }
    })
    renderPanel()

    expect((await screen.findByTestId('read-failed')).textContent).toContain(
      'Failed to load notes: database is locked'
    )
    expect(screen.queryByTestId('note-editor-stub')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByTestId('note-editor-stub')).toBeTruthy()
  })

  it('keeps the note editor when a refetch fails with the notes cached', async () => {
    renderPanel()
    await screen.findByTestId('note-editor-stub')
    const notesRead = window.birdbrain.notes as unknown as { list: Mock }
    notesRead.list.mockRejectedValue(new Error('database is locked'))

    await act(() => client.refetchQueries({ queryKey: queryKeys.notes('case1') }))

    expect(client.getQueryState(queryKeys.notes('case1'))?.status).toBe('error')
    expect(screen.getByTestId('note-editor-stub')).toBeTruthy()
    expect(screen.queryByTestId('read-failed')).toBeNull()
  })

  it('does not say there are no tags when the tags read fails', async () => {
    const getForCapture = vi
      .fn(async () => [{ id: 't1', name: 'evidence', color: '#22c55e' }])
      .mockRejectedValueOnce(new Error('database is locked'))
    fakeBridge({
      notes: { list: vi.fn(async () => []) },
      tags: { list: vi.fn(async () => []), getForCapture },
      captures: { listFavorites: vi.fn(async () => []) },
      settings: { get: settingsGet, update: settingsUpdate }
    })
    renderPanel()

    expect((await screen.findByTestId('read-failed')).textContent).toContain(
      "Failed to load this capture's tags: database is locked"
    )
    expect(screen.queryByText('No tags yet.')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('evidence')).toBeTruthy()
  })
})
