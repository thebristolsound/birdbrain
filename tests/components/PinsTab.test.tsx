// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, render, screen, fireEvent, cleanup, within } from '@testing-library/react'
import type { AnnotationPin } from '@shared/types'
import { PinsTab } from '@renderer/components/captures/annotation/PinsTab'
import { usePinFocusStore } from '@renderer/components/captures/annotation/pinFocusStore'
import { useAppStore } from '@renderer/stores/appStore'
import {
  resetLayersStore,
  useLayersStore
} from '@renderer/components/captures/annotation/layersStore'
import type { LayerRow } from '@renderer/components/captures/annotation/memberLayers'
import { stubMatchMedia } from './matchMediaStub'

const pin = (number: number, body: string): AnnotationPin => ({
  id: `p${number}`,
  captureId: 'cap1',
  number,
  body,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z'
})

const pins = [pin(1, 'Login form'), pin(3, 'Footer link'), pin(4, '')]

function renderTab(shown = pins, deleted: number[] = [2]) {
  return render(<PinsTab captureId="cap1" pins={shown} deletedPins={deleted} />)
}

beforeEach(() => {
  stubMatchMedia(false)
  usePinFocusStore.setState({ selected: null, request: null })
  useAppStore.setState({ activeViewerTab: 'screenshot', selectedCaptureId: null })
})

afterEach(cleanup)

describe('PinsTab', () => {
  it('lists the pins with their notes and the deleted numbers, in number order', () => {
    renderTab()
    expect(screen.getByRole('tab', { name: /Pins/ }).textContent).toBe('Pins3')
    const rows = screen.getAllByTestId('pins-tab-row')
    expect(rows.map((r) => r.getAttribute('data-pin-id'))).toEqual(['p1', 'p3', 'p4'])
    expect(within(rows[0]).getByText('Pin 1:')).toBeDefined()
    expect(rows[0].textContent).toContain('Login form')
    expect(rows[2].textContent).toContain('No note')
    expect(screen.getByTestId('pins-tab-deleted').textContent).toBe(
      'Pin 2 deleted. Numbers are never reused.'
    )
    const order = screen.getAllByRole('listitem').map((li) => li.textContent ?? '')
    expect(order[1]).toBe('Pin 2 deleted. Numbers are never reused.')
  })

  it('says there are no pins yet, and how to drop one', () => {
    renderTab([], [])
    expect(screen.getByTestId('pins-tab-empty').textContent).toBe(
      'No pins yetDrop a pin (P) to add a note.'
    )
    expect(screen.queryByRole('list')).toBeNull()
  })

  it('lists only the deleted numbers when every pin was deleted', () => {
    renderTab([], [1, 2])
    expect(screen.getByTestId('pins-tab-empty')).toBeDefined()
    expect(screen.getAllByTestId('pins-tab-deleted')).toHaveLength(2)
  })

  it('filters by note, marks the matches, and leaves the deleted numbers out', () => {
    renderTab()
    fireEvent.change(screen.getByTestId('pins-filter'), { target: { value: 'LOG' } })
    const rows = screen.getAllByTestId('pins-tab-row')
    expect(rows.map((r) => r.getAttribute('data-pin-id'))).toEqual(['p1'])
    expect(rows[0].querySelector('strong')?.textContent).toBe('Log')
    expect(screen.queryByTestId('pins-tab-deleted')).toBeNull()
  })

  it('says when no pin matches, and Clear search brings them all back', () => {
    renderTab()
    fireEvent.change(screen.getByTestId('pins-filter'), { target: { value: ' zebra ' } })
    const none = screen.getByTestId('pins-tab-no-match')
    expect(none.textContent).toContain('No pins match “zebra” here')
    expect(screen.queryByTestId('pins-tab-empty')).toBeNull()

    fireEvent.click(within(none).getByRole('button', { name: 'Clear search' }))
    expect(screen.getAllByTestId('pins-tab-row')).toHaveLength(3)
    expect((screen.getByTestId('pins-filter') as HTMLInputElement).value).toBe('')
  })

  it('offers the search over the Case with the same text when no pin matches', () => {
    renderTab()
    fireEvent.change(screen.getByTestId('pins-filter'), { target: { value: ' zebra ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Search the Case' }))
    expect(useAppStore.getState().pinSearch?.query).toBe('zebra')
    useAppStore.getState().closePinSearch()
  })

  it('offers the same search on a Capture with no pins, where nothing can match', () => {
    renderTab([], [1])
    fireEvent.change(screen.getByTestId('pins-filter'), { target: { value: 'zebra' } })
    expect(screen.getByTestId('pins-tab-no-match').textContent).toContain(
      'No pins match “zebra” here'
    )
    expect(screen.queryByTestId('pins-tab-empty')).toBeNull()
    expect(screen.getByRole('button', { name: 'Search the Case' })).toBeDefined()

    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }))
    expect(screen.getByTestId('pins-tab-empty')).toBeDefined()
    expect(screen.queryByTestId('pins-tab-no-match')).toBeNull()
  })

  it('clears the filter on Escape, then gives the keys back', () => {
    renderTab()
    const field = screen.getByTestId('pins-filter') as HTMLInputElement
    field.focus()
    fireEvent.change(field, { target: { value: 'login' } })
    fireEvent.keyDown(field, { key: 'Escape' })
    expect(field.value).toBe('')
    expect(document.activeElement).toBe(field)
    fireEvent.keyDown(field, { key: 'Escape' })
    expect(document.activeElement).not.toBe(field)
  })

  it('marks the rows of the pins selected on this Capture only', () => {
    renderTab()
    act(() => usePinFocusStore.getState().setSelected('cap1', ['p3']))
    const current = () =>
      screen
        .getAllByTestId('pins-tab-row')
        .filter((r) => r.getAttribute('aria-current') === 'true')
        .map((r) => r.getAttribute('data-pin-id'))
    expect(current()).toEqual(['p3'])
    act(() => usePinFocusStore.getState().setSelected('cap2', ['p1']))
    expect(current()).toEqual([])
  })

  it('shows two lines of a note, and the whole note of the selected pin', () => {
    renderTab()
    const note = () => screen.getAllByTestId('pins-tab-note')[1]
    expect(note().className).toContain('line-clamp-2')
    act(() => usePinFocusStore.getState().setSelected('cap1', ['p3']))
    expect(note().className).not.toContain('line-clamp-2')
    expect(screen.getAllByTestId('pins-tab-note')[0].className).toContain('line-clamp-2')
  })

  it('asks the viewer for the pin a row names, on the Screenshot view', () => {
    useAppStore.setState({ activeViewerTab: 'page' })
    renderTab()
    fireEvent.click(screen.getAllByTestId('pins-tab-row')[1])
    expect(useAppStore.getState().activeViewerTab).toBe('screenshot')
    expect(usePinFocusStore.getState().request).toMatchObject({ captureId: 'cap1', pinId: 'p3' })

    const first = usePinFocusStore.getState().request?.seq ?? 0
    fireEvent.click(screen.getAllByTestId('pins-tab-row')[1])
    expect(usePinFocusStore.getState().request?.seq).toBeGreaterThan(first)
  })

  it("leaves the Capture viewer's tab alone for the pins on an image (#2552)", () => {
    useAppStore.setState({ activeViewerTab: 'page' })
    render(<PinsTab captureId="img1" pins={pins} deletedPins={[2]} subject="image" />)
    expect(screen.getByPlaceholderText('Search pins on this image')).toBeTruthy()
    fireEvent.click(screen.getAllByTestId('pins-tab-row')[1])
    expect(useAppStore.getState().activeViewerTab).toBe('page')
    expect(usePinFocusStore.getState().request).toMatchObject({ captureId: 'img1', pinId: 'p3' })
  })

  it('keeps a choice when only the layout moves the tab, as docking the panel does', () => {
    useAppStore.setState({ selectedCaptureId: 'cap1' })
    const { unmount } = renderTab()
    fireEvent.click(screen.getAllByTestId('pins-tab-row')[0])
    unmount()
    expect(usePinFocusStore.getState().request).toMatchObject({ captureId: 'cap1', pinId: 'p1' })
  })

  it("drops a choice no viewer took when the Operator moves on, and leaves another Capture's", () => {
    useAppStore.setState({ selectedCaptureId: 'cap1' })
    const { unmount } = renderTab()
    fireEvent.click(screen.getAllByTestId('pins-tab-row')[0])
    expect(usePinFocusStore.getState().request?.captureId).toBe('cap1')
    useAppStore.setState({ selectedCaptureId: 'cap2' })
    unmount()
    expect(usePinFocusStore.getState().request).toBeNull()

    const again = renderTab()
    act(() => usePinFocusStore.getState().choose('cap2', 'p9'))
    again.unmount()
    expect(usePinFocusStore.getState().request?.captureId).toBe('cap2')
  })

  it('flashes the row of a pin that arrives, and not the rows it opened with', () => {
    const { rerender } = renderTab()
    const flash = (id: string) =>
      screen.getAllByTestId('pins-tab-row').find((r) => r.getAttribute('data-pin-id') === id)
        ?.firstElementChild?.className ?? ''
    expect(flash('p1')).not.toContain('absolute inset-0')
    rerender(<PinsTab captureId="cap1" pins={[...pins, pin(5, 'new')]} deletedPins={[2]} />)
    expect(flash('p5')).toContain('absolute inset-0')
    expect(flash('p1')).not.toContain('absolute inset-0')
  })

  // A Capture with no annotations shows the tab too, so its first pin flashes.
  it('flashes the first pin of a Capture that had none', () => {
    const { rerender } = renderTab([], [])
    rerender(<PinsTab captureId="cap1" pins={[pin(1, 'first')]} deletedPins={[]} />)
    const row = screen.getByTestId('pins-tab-row')
    expect(row.firstElementChild?.className).toContain('absolute inset-0')
    expect(screen.queryByTestId('pins-tab-empty')).toBeNull()
  })

  it('flashes nothing when motion is reduced', () => {
    stubMatchMedia(true)
    const { rerender } = renderTab()
    rerender(<PinsTab captureId="cap1" pins={[...pins, pin(5, 'new')]} deletedPins={[2]} />)
    const row = screen.getAllByTestId('pins-tab-row').at(-1)
    expect(row?.firstElementChild?.className).not.toContain('absolute inset-0')
  })

  it('flashes nothing when it moves to another Capture', () => {
    const { rerender } = renderTab()
    rerender(<PinsTab captureId="cap2" pins={[pin(1, 'other')]} deletedPins={[]} />)
    const row = screen.getAllByTestId('pins-tab-row')[0]
    expect(row.firstElementChild?.className).not.toContain('absolute inset-0')
  })
})

// #2546: two members can each have a pin 1, so each author's pins stand under their name.
describe("PinsTab with another member's pins", () => {
  const theirs = (number: number, body: string): AnnotationPin => ({
    ...pin(number, body),
    id: `b${number}`
  })

  function renderShared(own = [pin(1, 'Login form')], ownDeleted: number[] = []) {
    return render(
      <PinsTab
        captureId="cap1"
        pins={own}
        deletedPins={ownDeleted}
        ownName="Owner Operator"
        members={[
          {
            authorInstallationId: 'B',
            name: 'B Member',
            hue: 1,
            verified: true,
            pins: [theirs(1, 'Their login note'), theirs(3, 'Their footer')],
            deletedPins: [2]
          }
        ]}
      />
    )
  }

  it("lists this Operator's pins, then the member's, each under its author", () => {
    renderShared()
    expect(screen.getByRole('tab', { name: /Pins/ }).textContent).toBe('Pins3')
    const items = screen.getAllByRole('listitem').map((li) => li.textContent)
    expect(items).toEqual([
      'Owner OperatorYou1',
      expect.stringContaining('Login form'),
      'B MemberRead-only2',
      expect.stringContaining('Their login note'),
      'Pin 2 deleted. Numbers are never reused.',
      expect.stringContaining('Their footer')
    ])
    const rows = screen.getAllByTestId('pins-tab-row')
    expect(rows.map((r) => r.getAttribute('data-pin-id'))).toEqual(['p1', 'b1', 'b3'])
    expect(within(rows[0]).getByText('Pin 1:')).toBeDefined()
    expect(within(rows[1]).getByText("B Member's pin 1:")).toBeDefined()
    expect(rows[1].textContent).toContain('Note by B Member')
  })

  it("chooses the member's pin by its own record, not by its number", () => {
    renderShared()
    fireEvent.click(screen.getAllByTestId('pins-tab-row')[1])
    expect(usePinFocusStore.getState().request).toMatchObject({ captureId: 'cap1', pinId: 'b1' })
    act(() => usePinFocusStore.getState().setSelected('cap1', ['b1']))
    const rows = screen.getAllByTestId('pins-tab-row')
    expect(rows.map((r) => r.getAttribute('aria-current'))).toEqual([null, 'true', null])
  })

  it('filters every author’s pins and drops a group the filter empties', () => {
    renderShared()
    fireEvent.change(screen.getByTestId('pins-filter'), { target: { value: 'footer' } })
    expect(screen.getAllByTestId('pins-tab-group').map((g) => g.textContent)).toEqual([
      'B MemberRead-only2'
    ])
    expect(screen.getAllByTestId('pins-tab-row').map((r) => r.getAttribute('data-pin-id'))).toEqual(
      ['b3']
    )
  })

  it("says so beside an author's name when their rows did not verify", () => {
    render(
      <PinsTab
        captureId="cap1"
        pins={[]}
        deletedPins={[]}
        members={[
          {
            authorInstallationId: 'Z',
            name: 'Unknown member',
            hue: 1,
            verified: false,
            pins: [theirs(1, 'A restored note')],
            deletedPins: []
          }
        ]}
      />
    )
    expect(screen.getByTestId('pins-tab-group').textContent).toBe(
      'Unknown memberRead-onlynot verified1'
    )
    expect(screen.getByTestId('pins-tab-note').textContent).toBe('A restored note')
  })

  it('looks as before when no other member has a pin here', () => {
    render(
      <PinsTab
        captureId="cap1"
        pins={pins}
        deletedPins={[2]}
        ownName="Owner Operator"
        members={[
          {
            authorInstallationId: 'B',
            name: 'B Member',
            hue: 1,
            verified: true,
            pins: [],
            deletedPins: []
          }
        ]}
      />
    )
    expect(screen.queryAllByTestId('pins-tab-group')).toHaveLength(0)
    expect(screen.getAllByTestId('pins-tab-row')).toHaveLength(3)
  })
})

// #2547: in a Shared Case the section has a Layers tab beside Pins.
describe('PinsTab with a Layers tab', () => {
  const rows: LayerRow[] = [
    {
      key: 'own',
      kind: 'self',
      name: 'R. Vance',
      code: 'RV',
      hue: 'accent',
      line: '6 annotations · 3 pins',
      switchable: true,
      hidden: false
    },
    {
      key: 'inst-jl',
      kind: 'member',
      name: 'J. Lind',
      code: 'JL',
      hue: 2,
      line: '3 annotations · 2 pins',
      switchable: true,
      hidden: false
    },
    {
      key: 'inst-mb',
      kind: 'none',
      name: 'M. Berg',
      code: 'MB',
      hue: 1,
      line: 'No annotations here',
      switchable: false,
      hidden: false
    }
  ]
  const onSwitch = vi.fn()
  const renderLayers = (shown = rows) =>
    render(
      <PinsTab captureId="cap1" pins={pins} deletedPins={[]} layers={{ rows: shown, onSwitch }} />
    )

  beforeEach(() => {
    onSwitch.mockReset()
    resetLayersStore()
  })

  it('has no Layers tab outside a Shared Case', () => {
    useLayersStore.setState({ tab: 'layers' })
    renderTab()
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Pins3'])
    expect(screen.getAllByTestId('pins-tab-row')).toHaveLength(3)
  })

  it('lists each member with the approved wording, and a switch for one with annotations', () => {
    renderLayers()
    fireEvent.click(screen.getByRole('tab', { name: /Layers/ }))
    expect(screen.getByRole('tab', { name: /Layers/ }).getAttribute('aria-selected')).toBe('true')
    expect(screen.getByRole('tab', { name: /Layers/ }).textContent).toBe('Layers3')
    const panel = screen.getByTestId('layers-panel')
    expect(panel.textContent).toContain('Yours at full strength. Others dimmed, with a name.')
    expect(panel.textContent).toContain('Hiding changes only your view, not the report.')
    const shown = screen.getAllByTestId('layers-row')
    expect(shown.map((r) => r.textContent)).toEqual([
      'RVR. VanceYou6 annotations · 3 pins',
      'JLJ. LindRead-only3 annotations · 2 pins',
      'MBM. BergNo annotations here'
    ])
    expect(screen.getAllByRole('switch')).toHaveLength(2)
    const toggle = screen.getByRole('switch', { name: "Show J. Lind's annotations" })
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(toggle)
    expect(onSwitch).toHaveBeenCalledWith('inst-jl', true)
    expect(screen.queryByTestId('pins-filter')).toBeNull()
  })

  it('reads a switched-off member as off, and switches them back on', () => {
    renderLayers(rows.map((r) => (r.key === 'inst-jl' ? { ...r, hidden: true } : r)))
    act(() => useLayersStore.getState().setTab('layers'))
    const toggle = screen.getByRole('switch', { name: "Show J. Lind's annotations" })
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    fireEvent.click(toggle)
    expect(onSwitch).toHaveBeenCalledWith('inst-jl', false)
  })

  it('moves between the tabs with the arrow keys', () => {
    renderLayers()
    const pinsTab = screen.getByRole('tab', { name: /Pins/ })
    pinsTab.focus()
    fireEvent.keyDown(pinsTab, { key: 'ArrowRight' })
    expect(useLayersStore.getState().tab).toBe('layers')
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: /Layers/ }))
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' })
    expect(useLayersStore.getState().tab).toBe('pins')
  })

  it('opens on Layers, in view and focused, when Open Layers is pressed', () => {
    // jsdom has no scrollIntoView.
    const scrolled = vi.fn()
    Element.prototype.scrollIntoView = scrolled
    renderLayers()
    act(() => useLayersStore.getState().openLayers())
    expect(screen.getByTestId('layers-panel')).toBeDefined()
    expect(scrolled).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: /Layers/ }))
    expect(useLayersStore.getState().shownSeq).toBe(1)
    delete (Element.prototype as Partial<Element>).scrollIntoView
  })
})
