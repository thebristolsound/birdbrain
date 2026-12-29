// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import type { Capture, Selector } from '@shared/types'
import type { CaptureSharing } from '@renderer/components/sharing/useCaptureSharing'

const thumbnail = vi.hoisted(() =>
  vi.fn((): { thumbnail: string | null; loading: boolean } => ({ thumbnail: null, loading: false }))
)
vi.mock('@renderer/hooks/useCaptureThumbnail', () => ({
  useCaptureThumbnail: thumbnail
}))

import { CaptureItem } from '@renderer/components/captures/CaptureItem'
import { members } from './sharingFixtures'
import { pinNonUtcTimeZone } from './timeZoneStub'

// Fixed clock so both time treatments are known-answer assertions rather than
// "matches /ago/".
const NOW = new Date('2026-05-02T12:00:00.000Z').getTime()

const capture: Capture = {
  id: 'cap1',
  caseId: 'case1',
  url: 'https://example.com/evidence/page',
  title: 'Example evidence page',
  hash: 'h',
  timestamp: new Date(NOW - 5 * 60_000).toISOString(),
  createdAt: new Date(NOW - 5 * 60_000).toISOString(),
  format: 'mhtml',
  method: 'extension'
}

function selector(id: string, label: string): Selector {
  return {
    id,
    caseId: 'case1',
    pattern: label,
    isRegex: false,
    enabled: true,
    label,
    createdAt: new Date(NOW).toISOString()
  }
}

function renderItem(props: Partial<Parameters<typeof CaptureItem>[0]> = {}) {
  return render(
    <CaptureItem
      capture={capture}
      isSelected={false}
      nowMs={NOW}
      onClick={vi.fn()}
      onToggleMultiSelect={vi.fn()}
      onToggleFavorite={vi.fn()}
      {...props}
    />
  )
}

beforeEach(() => {
  thumbnail.mockReturnValue({ thumbnail: null, loading: false })
})

afterEach(() => {
  cleanup()
  thumbnail.mockReset()
})

describe('CaptureItem — Exhibit citation chip (#1510)', () => {
  it('uses the roster hue and author for a shared Capture', () => {
    renderItem({
      capture: { ...capture, exhibitCitation: 'NK-12', operatorId: 'inst-nk' },
      sharing: { members: members() }
    })
    expect(screen.getByTestId('capture-item-citation').getAttribute('title')).toBe(
      'Captured by N. Kowalski (NK)'
    )
    expect(screen.getByTestId('capture-item-citation').dataset.hue).toBe('2')
    expect(screen.getByTestId('capture-author-rail')).toBeTruthy()
  })
  it('does not assign an inherited citation to a new member reusing its code', () => {
    const roster = members()
    roster.members = [{ ...roster.members[0], memberCode: 'NK' }]
    renderItem({
      capture: { ...capture, exhibitCitation: 'NK-12', operatorId: 'original-author' },
      sharing: { members: roster }
    })
    expect(screen.getByTestId('capture-item-citation').getAttribute('title')).toBe('Exhibit Number')
    expect(screen.queryByTestId('capture-author-rail')).toBeNull()
  })

  it('shows the citation main resolved before the title, in both views', () => {
    renderItem({ capture: { ...capture, exhibitNumber: 12, exhibitCitation: 'NK-12' } })
    const detailed = screen.getByTestId('capture-item-citation')
    expect(detailed.textContent).toBe('NK-12')
    expect(detailed.getAttribute('title')).toBe('Exhibit Number')
    expect(detailed.compareDocumentPosition(screen.getByText('Example evidence page'))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    )

    cleanup()
    renderItem({
      view: 'list',
      capture: { ...capture, exhibitNumber: 12, exhibitCitation: 'NK-12' }
    })
    expect(screen.getByTestId('capture-item-citation').textContent).toBe('NK-12')
  })

  it('renders no chip for a row that carries no citation', () => {
    renderItem()
    expect(screen.queryByTestId('capture-item-citation')).toBeNull()
  })
})

describe('CaptureItem — detailed view', () => {
  it('renders the long relative time with the full UTC timestamp on hover', () => {
    renderItem()

    const time = screen.getByText('5 minutes ago')
    expect(time.getAttribute('title')).toBe('Captured Sat, May 2, 2026, 11:55 AM UTC')
  })

  it('falls back to the logo silhouette when no thumbnail has been generated', () => {
    renderItem()
    expect(screen.getByTestId('capture-thumb-fallback')).toBeDefined()
  })

  it('uses the stored thumbnail when one exists', () => {
    thumbnail.mockReturnValue({ thumbnail: 'data:image/jpeg;base64,zz', loading: false })
    renderItem()
    expect(screen.queryByTestId('capture-thumb-fallback')).toBeNull()
  })

  it('labels the provenance dot with the verification status', () => {
    renderItem({ capture: { ...capture, lastVerifiedStatus: 'verified' } })
    const dot = screen.getByTestId('capture-provenance-dot')
    expect(dot.getAttribute('title')).toBe('Matches the recorded hash')
    expect(dot.className).toContain('bg-emerald-400')
  })

  it('names the one matching Selector in one chip, with no count', () => {
    renderItem({ matchingSelectors: [selector('s1', 'alpha')] })

    expect(screen.getAllByTestId('capture-item-selector-chip')).toHaveLength(1)
    expect(screen.getByTestId('capture-item-selector-name').textContent).toBe('alpha')
    expect(screen.queryByTestId('capture-item-selector-more')).toBeNull()
  })

  it('names the first of several matching Selectors and counts the others', () => {
    renderItem({
      matchingSelectors: [selector('s1', 'alpha'), selector('s2', 'beta'), selector('s3', 'gamma')]
    })

    expect(screen.getAllByTestId('capture-item-selector-chip')).toHaveLength(1)
    expect(screen.getByTestId('capture-item-selector-name').textContent).toBe('alpha')
    expect(screen.getByTestId('capture-item-selector-more').textContent).toBe('+2')
    expect(screen.queryByText('beta')).toBeNull()
    expect(screen.queryByText('gamma')).toBeNull()
  })

  it('names a Selector by its label, and by its pattern when it has none', () => {
    renderItem({ matchingSelectors: [{ ...selector('s1', 'Alpha'), pattern: 'al+pha' }] })
    expect(screen.getByTestId('capture-item-selector-name').textContent).toBe('Alpha')
    cleanup()

    renderItem({ matchingSelectors: [{ ...selector('s1', 'al+pha'), label: undefined }] })
    const chip = screen.getByTestId('capture-item-selector-chip')
    expect(screen.getByTestId('capture-item-selector-name').textContent).toBe('al+pha')
    expect(chip.getAttribute('title')).toBe('al+pha')
  })

  it('names the Selector that filters the list, though another was created later', () => {
    renderItem({
      matchingSelectors: [selector('s1', 'alpha'), selector('s2', 'beta'), selector('s3', 'gamma')],
      filterSelectorIds: ['s3']
    })

    expect(screen.getByTestId('capture-item-selector-name').textContent).toBe('gamma')
    expect(screen.getByTestId('capture-item-selector-more').textContent).toBe('+2')
  })

  it('names the newest of the filtering Selectors a row matches', () => {
    renderItem({
      matchingSelectors: [selector('s1', 'alpha'), selector('s2', 'beta'), selector('s3', 'gamma')],
      filterSelectorIds: ['s3', 's2', 's9']
    })
    expect(screen.getByTestId('capture-item-selector-name').textContent).toBe('beta')
  })

  it('keeps the newest name when the filter names no Selector the row matches', () => {
    renderItem({
      matchingSelectors: [selector('s1', 'alpha'), selector('s2', 'beta')],
      filterSelectorIds: ['s9']
    })
    expect(screen.getByTestId('capture-item-selector-name').textContent).toBe('alpha')
    expect(screen.getByTestId('capture-item-selector-more').textContent).toBe('+1')
  })

  it('puts every matching name in the chip title and description, shown name first', () => {
    renderItem({
      matchingSelectors: [selector('s1', 'alpha'), selector('s2', 'beta'), selector('s3', 'gamma')],
      filterSelectorIds: ['s2']
    })

    const chip = screen.getByTestId('capture-item-selector-chip')
    expect(chip.getAttribute('title')).toBe('beta, alpha, gamma')
    const description = document.getElementById(chip.getAttribute('aria-describedby') ?? '')
    expect(description?.textContent).toBe('Matching Selectors: beta, alpha, gamma')
    // In the row, and hidden from sight only: the title button is described by it, so a
    // screen reader reads the names with the title.
    expect(screen.getByTestId('capture-item').contains(description)).toBe(true)
    expect(description?.className).toBe('sr-only')
    expect(description?.closest('[aria-hidden="true"], [hidden]')).toBeNull()
  })

  it('describes a single match too, and gives each row its own description', () => {
    renderItem({ matchingSelectors: [selector('s1', 'alpha')] })
    renderItem({ matchingSelectors: [selector('s2', 'beta')] })

    const [first, second] = screen.getAllByTestId('capture-item-selector-chip')
    expect(first.getAttribute('title')).toBe('alpha')
    const firstId = first.getAttribute('aria-describedby') ?? ''
    const secondId = second.getAttribute('aria-describedby') ?? ''
    expect(firstId).not.toBe(secondId)
    expect(document.getElementById(firstId)?.textContent).toBe('Matching Selectors: alpha')
    expect(document.getElementById(secondId)?.textContent).toBe('Matching Selectors: beta')
  })

  it('draws no Selector chip and no description on a row with no match', () => {
    renderItem({ filterSelectorIds: ['s1'] })

    expect(screen.queryByTestId('capture-item-selector-chip')).toBeNull()
    expect(screen.getByTestId('capture-item-chip-line').textContent).toBe('\u00a0')
    expect(screen.getByTestId('capture-item').textContent).not.toContain('Matching Selectors')
  })

  // jsdom lays nothing out, so these pin the structure that makes the line one
  // line high: it cannot wrap, it clips, and the name is what gives way.
  it('keeps the chip line to one line, with the name truncating before the count', () => {
    renderItem({
      matchingSelectors: [selector('s1', 'a'.repeat(200)), selector('s2', 'beta')]
    })

    const line = screen.getByTestId('capture-item-chip-line').className.split(' ')
    expect(line).not.toContain('flex-wrap')
    expect(line).toEqual(expect.arrayContaining(['flex', 'overflow-hidden', 'whitespace-nowrap']))
    const chip = screen.getByTestId('capture-item-selector-chip').className.split(' ')
    expect(chip).toEqual(expect.arrayContaining(['flex', 'min-w-0']))
    expect(screen.getByTestId('capture-item-selector-name').className).toBe('truncate')
    expect(screen.getByTestId('capture-item-selector-more').className).toBe('shrink-0')
  })

  it('reserves the chip line on a row with no matches, sized like a real chip', () => {
    renderItem()
    const strut = screen.getByTestId('capture-item-chip-strut')
    expect(strut.parentElement).toBe(screen.getByTestId('capture-item-chip-line'))
    expect(strut.getAttribute('aria-hidden')).toBe('true')
    expect(strut.className).toContain('invisible')
    const strutBox = strut.className.replace('invisible', '').trim()
    const emptyLine = screen.getByTestId('capture-item-chip-line').className
    cleanup()

    renderItem({ matchingSelectors: [selector('s1', 'alpha'), selector('s2', 'beta')] })
    expect(screen.queryByTestId('capture-item-chip-strut')).toBeNull()
    expect(screen.getByTestId('capture-item-selector-chip').className).toContain(strutBox)
    expect(screen.getByTestId('capture-item-chip-line').className).toBe(emptyLine)
  })

  it('gives the Favorite button a 24 pixel target', () => {
    renderItem()
    const button = screen.getByLabelText('Favorite capture')
    const classes = button.className.split(' ')
    expect(classes).toEqual(expect.arrayContaining(['h-6', 'w-6', 'shrink-0', 'relative']))
  })

  it('toggles the favourite without also selecting the row', () => {
    const onClick = vi.fn()
    const onToggleFavorite = vi.fn()
    renderItem({ onClick, onToggleFavorite })

    fireEvent.click(screen.getByLabelText('Favorite capture'))

    expect(onToggleFavorite).toHaveBeenCalledOnce()
    expect(onClick).not.toHaveBeenCalled()
  })

  it('marks background recaptures in the meta row', () => {
    renderItem({ capture: { ...capture, method: 'background' } })
    expect(screen.getByTestId('recapture-thumb-badge').getAttribute('title')).toBe(
      'Background recapture'
    )
  })

  it('marks duplicates in the meta row, so two identical rows are told apart (#827)', () => {
    renderItem({ capture: { ...capture, method: 'duplicate', duplicateOfCaptureId: 'cap0' } })
    expect(screen.getByTestId('duplicate-thumb-badge').getAttribute('title')).toBe(
      'Duplicate of another capture'
    )
    expect(screen.queryByTestId('recapture-thumb-badge')).toBeNull()
  })

  it('names the duplicate marker in the accessibility tree, not just on hover (#827)', () => {
    renderItem({ capture: { ...capture, method: 'duplicate', duplicateOfCaptureId: 'cap0' } })
    // A screen reader must be able to tell a byte copy from a second sighting:
    // the badge carries visually hidden text, and the icon stays decorative.
    expect(screen.getByText('Duplicate of another capture')).not.toBeNull()
    expect(screen.getByTestId('duplicate-thumb-badge').getAttribute('aria-hidden')).toBeNull()
  })

  // #600: nobody clicked to take a launched-passive Capture, so its row must not reach a
  // screen reader, or the eye, as an ordinary one.
  it('marks a launched-passive Capture in the meta row, in the accessibility tree too', () => {
    renderItem({ capture: { ...capture, method: 'launched-passive' } })
    const badge = screen.getByTestId('passive-thumb-badge')
    expect(badge.getAttribute('title')).toBe('Taken without a click')
    expect(badge.getAttribute('aria-hidden')).toBeNull()
    expect(screen.getByText('Taken without a click').className).toBe('sr-only')
    expect(badge.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true')
  })

  it('marks no other method as taken without a click', () => {
    for (const method of ['extension', 'background', 'duplicate', 'launched'] as const) {
      renderItem({ capture: { ...capture, method } })
      expect(screen.queryByTestId('passive-thumb-badge'), method).toBeNull()
      expect(screen.queryByText('Taken without a click'), method).toBeNull()
      cleanup()
    }
  })
})

describe('CaptureItem — list view', () => {
  it('renders the short relative time with a clock and the same hover timestamp', () => {
    renderItem({ view: 'list' })

    const time = screen.getByText('5m', { exact: false })
    expect(time.getAttribute('title')).toBe('Captured Sat, May 2, 2026, 11:55 AM UTC')
    // The clock icon is the list row's compensation for the terser string.
    expect(time.querySelector('svg')).not.toBeNull()
  })

  it('drops the thumbnail entirely', () => {
    renderItem({ view: 'list' })
    expect(screen.queryByTestId('capture-thumb-fallback')).toBeNull()
  })

  it('shows a star only once the capture is favourited, and never a toggle', () => {
    const { container } = renderItem({ view: 'list' })
    expect(container.querySelectorAll('svg.fill-amber-400')).toHaveLength(0)
    expect(screen.queryByLabelText('Favorite capture')).toBeNull()

    cleanup()
    const favourited = renderItem({ view: 'list', isFavorite: true })
    expect(favourited.container.querySelectorAll('svg.fill-amber-400')).toHaveLength(1)
  })

  it('still marks a duplicate in the compact row, with accessible text (#827)', () => {
    renderItem({
      view: 'list',
      capture: { ...capture, method: 'duplicate', duplicateOfCaptureId: 'cap0' }
    })
    // The compact view drops the thumbnail and meta row, but a byte copy must
    // never read as a second sighting in ANY view — the marker stays.
    expect(screen.getByTestId('duplicate-list-badge').getAttribute('title')).toBe(
      'Duplicate of another capture'
    )
    expect(screen.getByText('Duplicate of another capture')).not.toBeNull()
  })

  it('still marks a launched-passive Capture in the compact row, with accessible text', () => {
    renderItem({ view: 'list', capture: { ...capture, method: 'launched-passive' } })
    const badge = screen.getByTestId('passive-list-badge')
    expect(badge.getAttribute('title')).toBe('Taken without a click')
    expect(badge.getAttribute('aria-hidden')).toBeNull()
    expect(screen.getByText('Taken without a click').className).toBe('sr-only')
  })

  it('marks no other method as taken without a click in the compact row', () => {
    renderItem({ view: 'list' })
    expect(screen.queryByTestId('passive-list-badge')).toBeNull()
  })
})

describe('CaptureItem — search text (#44)', () => {
  const searchText = 'Google · acme holdings'

  it('takes the place of the host name in the detailed view, under the title', () => {
    renderItem({ searchText })

    const text = screen.getByText(searchText)
    expect(text.className).toContain('truncate')
    expect(text.getAttribute('title')).toBe(searchText)
    expect(screen.getByText('Example evidence page').getAttribute('title')).toBe(
      'Example evidence page'
    )
    expect(screen.queryByText('example.com')).toBeNull()
  })

  it('takes the place of the title in the list view, with both in the tooltip', () => {
    renderItem({ view: 'list', searchText })

    const text = screen.getByText(searchText)
    expect(text.className).toContain('truncate')
    // The narrow row cuts most of the words, so the tooltip is where they can be read whole.
    expect(text.getAttribute('title')).toBe('Google · acme holdings\nExample evidence page')
    expect(screen.queryByText('Example evidence page')).toBeNull()
    expect(screen.getByText('example.com')).toBeDefined()
  })

  it.each(['detailed', 'list'] as const)('shows markup in the words as text in %s view', (view) => {
    const { container } = renderItem({ view, searchText: 'Google · <b>acme</b>' })
    expect(screen.getByText('Google · <b>acme</b>')).toBeDefined()
    expect(container.querySelector('b')).toBeNull()
  })

  it('leaves the row as it was without the text', () => {
    renderItem()
    expect(screen.getByText('Example evidence page')).toBeDefined()
    expect(screen.getByText('example.com').getAttribute('title')).toBeNull()
    cleanup()

    renderItem({ view: 'list' })
    expect(screen.getByText('Example evidence page').getAttribute('title')).toBe(
      'Example evidence page'
    )
    expect(screen.getByText('example.com')).toBeDefined()
  })

  // A long list measures one row and takes every other row to be as tall, on and off.
  it.each(['detailed', 'list'] as const)('draws the same boxes on and off in %s view', (view) => {
    const boxes = (container: HTMLElement) =>
      [...container.querySelectorAll('*')].map((el) => [el.tagName, el.getAttribute('class')])
    const off = boxes(renderItem({ view }).container)
    cleanup()
    expect(boxes(renderItem({ view, searchText }).container)).toEqual(off)
  })

  it('names the title button by the search text in the list view (#685)', () => {
    renderItem({ view: 'list', searchText })
    screen.getByRole('button', { name: searchText, description: 'example.com 5m' })
  })

  it('describes the title button by the search text in the detailed view (#685)', () => {
    renderItem({ searchText })
    // The whole description, so the host name is not in it.
    screen.getByRole('button', {
      name: 'Example evidence page',
      description: `${searchText} 5 minutes ago`
    })
  })

  it.each(['detailed', 'list'] as const)(
    'keeps the current mark and the description of the title button in the %s view (#685)',
    (view) => {
      renderItem({ view, searchText, isSelected: true })
      const button = screen.getByRole('button', {
        name: view === 'list' ? searchText : 'Example evidence page'
      })
      expect(button.getAttribute('aria-current')).toBe('true')
      const ids = button.getAttribute('aria-describedby')?.split(' ') ?? []
      expect(ids).toHaveLength(2)
      for (const id of ids) expect(document.getElementById(id)).not.toBeNull()
    }
  )
})

describe('CaptureItem — selection affordances survive both views', () => {
  it.each(['detailed', 'list'] as const)('keeps the checkbox in the %s view', (view) => {
    const onToggleMultiSelect = vi.fn()
    renderItem({ view, onToggleMultiSelect })

    const box = screen.getByTestId('capture-select-checkbox')
    expect(box.getAttribute('role')).toBe('checkbox')
    expect(box.getAttribute('aria-label')).toBe('Select capture')

    fireEvent.click(box)
    expect(onToggleMultiSelect).toHaveBeenCalledOnce()
  })

  it.each(['detailed', 'list'] as const)('keeps the multi-select rail in the %s view', (view) => {
    renderItem({ view, isMultiSelected: true })

    expect(screen.getByTestId('capture-multiselect-rail')).toBeDefined()
    expect(screen.getByTestId('capture-select-checkbox').getAttribute('aria-label')).toBe(
      'Deselect capture'
    )
  })

  it.each(['detailed', 'list'] as const)(
    'sticks the checkbox visible in the %s view once any row is checked',
    (view) => {
      renderItem({ view, showCheckbox: true })
      expect(screen.getByTestId('capture-select-checkbox').className).toContain('opacity-100')
    }
  )

  it.each(['detailed', 'list'] as const)(
    'gives the checkbox a 24 pixel target in the %s view',
    (view) => {
      renderItem({ view })
      const box = screen.getByTestId('capture-select-checkbox')
      const classes = box.className.split(' ')
      expect(classes).toEqual(expect.arrayContaining(['h-6', 'w-6', 'shrink-0', 'relative']))
    }
  )

  // A click leaves the focus on the row itself, so its keys work there too.
  it('activates on Enter and Space on the row itself without scrolling the list', () => {
    const onClick = vi.fn()
    renderItem({ onClick })

    const row = screen.getByTestId('capture-item')
    expect(fireEvent.keyDown(row, { key: 'Enter' })).toBe(false)
    expect(fireEvent.keyDown(row, { key: ' ' })).toBe(false)
    expect(fireEvent.keyDown(row, { key: 'a' })).toBe(true)

    expect(onClick).toHaveBeenCalledTimes(2)
  })
})

// #685: a screen reader may ignore a control inside a button, so no control has one above it.
describe('CaptureItem - controls a screen reader can reach (#685)', () => {
  const VIEWS = ['detailed', 'list'] as const
  const titleButton = () => screen.getByRole('button', { name: 'Example evidence page' })
  const buttonAbove = (el: HTMLElement) => el.parentElement?.closest('button, [role="button"]')

  it.each(VIEWS)('puts no control of the %s view under a button', (view) => {
    renderItem({ view, isMultiSelected: true, isFavorite: true })

    const checkbox = screen.getByRole('checkbox', { name: 'Deselect capture' })
    expect(buttonAbove(checkbox)).toBeNull()
    expect(checkbox.getAttribute('aria-checked')).toBe('true')
    if (view === 'detailed') {
      const star = screen.getByRole('button', { name: 'Unfavorite capture' })
      expect(buttonAbove(star)).toBeNull()
      expect(star.getAttribute('aria-pressed')).toBe('true')
    }
    expect(buttonAbove(titleButton())).toBeNull()
  })

  it('leaves Enter and Space on the checkbox and the star to those controls', () => {
    const onClick = vi.fn()
    renderItem({ onClick })

    for (const control of [
      screen.getByRole('checkbox', { name: 'Select capture' }),
      screen.getByRole('button', { name: 'Favorite capture' })
    ]) {
      for (const key of ['Enter', ' ']) {
        // False means the row cancelled the key, which stops the control's own activation.
        expect(fireEvent.keyDown(control, { key })).toBe(true)
      }
      // Without it the annotation editor takes Space from the control.
      expect(control.getAttribute('data-keeps-keys')).toBe('Space')
    }
    expect(onClick).not.toHaveBeenCalled()
  })

  it.each(VIEWS)('opens once for a click, Enter or Space on the title in the %s view', (view) => {
    const onClick = vi.fn()
    renderItem({ view, onClick })

    fireEvent.click(titleButton(), { shiftKey: true })
    expect(onClick).toHaveBeenCalledOnce()
    expect(onClick.mock.lastCall?.[0].shiftKey).toBe(true)
    // Cancelled, so the browser adds no click of its own and does not scroll the list.
    expect(fireEvent.keyDown(titleButton(), { key: 'Enter', ctrlKey: true })).toBe(false)
    expect(onClick).toHaveBeenCalledTimes(2)
    expect(onClick.mock.lastCall?.[0].ctrlKey).toBe(true)
    expect(fireEvent.keyDown(titleButton(), { key: ' ' })).toBe(false)
    expect(onClick).toHaveBeenCalledTimes(3)
    expect(fireEvent.keyDown(titleButton(), { key: 'a' })).toBe(true)
    expect(onClick).toHaveBeenCalledTimes(3)
  })

  it.each(VIEWS)(
    'marks the title of the open Capture as the current one in the %s view',
    (view) => {
      renderItem({ view, isSelected: true })
      expect(titleButton().getAttribute('aria-current')).toBe('true')
      cleanup()

      renderItem({ view })
      expect(titleButton().hasAttribute('aria-current')).toBe(false)
    }
  )

  it('describes the title by the rest of the row in the detailed view', () => {
    renderItem({
      capture: { ...capture, method: 'duplicate', exhibitCitation: 'NK-12' },
      sharing: { exclusions: new Map([['cap1', {}]]) } as unknown as CaptureSharing,
      matchingSelectors: [selector('s1', 'alpha'), selector('s2', 'beta')]
    })
    screen.getByRole('button', {
      name: 'Example evidence page',
      description:
        'NK-12 Marked as excluded example.com Duplicate of another capture 5 minutes ago ' +
        'Matching Selectors: alpha, beta'
    })
  })

  it('describes the title by the rest of the row in the list view', () => {
    renderItem({
      view: 'list',
      isFavorite: true,
      capture: { ...capture, method: 'launched-passive', exhibitCitation: 'NK-12' },
      sharing: { exclusions: new Map([['cap1', {}]]) } as unknown as CaptureSharing
    })
    screen.getByRole('button', {
      name: 'Example evidence page',
      description: 'NK-12 Marked as excluded Favorite Taken without a click example.com 5m'
    })
  })

  it.each(VIEWS)('describes the title by the duplicate or passive badge in the %s view', (view) => {
    for (const [method, description] of [
      ['duplicate', /Duplicate of another capture/],
      ['launched-passive', /Taken without a click/]
    ] as const) {
      renderItem({ view, capture: { ...capture, method } })
      screen.getByRole('button', { name: 'Example evidence page', description })
      cleanup()
    }
  })

  it('says in the list view that a Capture is a favorite, and nothing when it is not', () => {
    renderItem({ view: 'list', isFavorite: true })
    expect(screen.getByText('Favorite').className).toBe('sr-only')
    cleanup()

    renderItem({ view: 'list' })
    expect(screen.queryByText('Favorite')).toBeNull()
  })
})

// #491: a stored result says when its check ran, so an old one does not read as current.
describe('CaptureItem - last verification (#491)', () => {
  pinNonUtcTimeZone()

  const lastVerifiedAt = '2026-08-01T21:04:05.000Z'

  it.each(['detailed', 'list'] as const)(
    'names the last verification time on the integrity dot in the %s view',
    (view) => {
      renderItem({ view, capture: { ...capture, lastVerifiedStatus: 'verified', lastVerifiedAt } })

      const dot = screen.getByTitle(
        'Matches the recorded hash. Last verification: Aug 1, 2026 21:04:05 UTC'
      )
      expect(dot.className).toContain('bg-emerald-400')
      expect(dot.getAttribute('aria-hidden')).toBe('true')
    }
  )

  it.each(['detailed', 'list'] as const)(
    'names no time on the integrity dot without a stored status in the %s view',
    (view) => {
      renderItem({ view, capture: { ...capture, lastVerifiedAt } })

      expect(screen.getByTitle('Not verified').className).toContain('bg-text-faint')
      expect(screen.queryByTitle(/last verification/i)).toBeNull()
    }
  )
})
