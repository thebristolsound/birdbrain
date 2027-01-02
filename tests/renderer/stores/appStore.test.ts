import { describe, it, expect, beforeEach } from 'vitest'
import type { CaptureEvent, FieldHit } from '@shared/types'
import { useAppStore } from '@renderer/stores/appStore'

describe('appStore', () => {
  beforeEach(() => {
    useAppStore.setState({
      sessionActive: false,
      connectedToExtension: false,
      extensionVersions: null,
      selectedCaptureId: null,
      selectedCaptureIds: new Set(),
      selectedNoteId: null,
      selectionAnchorId: null,
      selectionRangeBase: [],
      searchQuery: '',
      activeSelectorFilters: [],
      filteredCaptureIds: null,
      activeTagFilters: [],
      tagFilteredCaptureIds: null,
      captureEvents: [],
      captureStats: { successCount: 0, failCount: 0, skipCount: 0 },
      captureTrail: []
    })
  })

  describe('initial state', () => {
    it('starts with no selection and session inactive', () => {
      const state = useAppStore.getState()
      expect(state.selectedCaptureId).toBeNull()
      expect(state.sessionActive).toBe(false)
      expect(state.connectedToExtension).toBe(false)
      expect(state.searchQuery).toBe('')
    })
  })

  // A failed check of a file that is no Capture is stored nowhere else, so it has to outlast the
  // Data screen being closed.
  describe('recordExhibitCheck', () => {
    it('keeps the last result of each Exhibit, each Case apart', () => {
      useAppStore.setState({ exhibitChecks: {} })
      const { recordExhibitCheck } = useAppStore.getState()
      const result = (caseId: string, exhibitId: string, status: 'verified' | 'tampered') =>
        ({ caseId, exhibitId, kind: 'document', status }) as const
      recordExhibitCheck(result('a', 'x', 'verified'))
      recordExhibitCheck(result('a', 'y', 'verified'))
      recordExhibitCheck(result('a', 'x', 'tampered'))
      recordExhibitCheck(result('b', 'x', 'verified'))

      const { exhibitChecks } = useAppStore.getState()
      const statuses = (caseId: string) =>
        [...exhibitChecks[caseId]].map(([id, check]) => [id, check.result.status])
      expect(statuses('a')).toEqual([
        ['x', 'tampered'],
        ['y', 'verified']
      ])
      expect(statuses('b')).toEqual([['x', 'verified']])
      expect(Date.parse(exhibitChecks.a.get('x')!.checkedAt)).not.toBeNaN()
    })
  })

  // Annotating holds only on the selected Capture's Screenshot tab (#2530).
  describe('annotating', () => {
    beforeEach(() => {
      useAppStore.setState({ annotating: false, activeViewerTab: 'screenshot', viewerTabs: {} })
    })

    it('starts on the Screenshot tab of a selected Capture, and nowhere else', () => {
      const { setAnnotating, selectCapture, setActiveViewerTab } = useAppStore.getState()
      setAnnotating(true)
      expect(useAppStore.getState().annotating).toBe(false)

      selectCapture('cap-1')
      setActiveViewerTab('page')
      setAnnotating(true)
      expect(useAppStore.getState().annotating).toBe(false)

      setActiveViewerTab('screenshot')
      setAnnotating(true)
      expect(useAppStore.getState().annotating).toBe(true)
      setAnnotating(false)
      expect(useAppStore.getState().annotating).toBe(false)
    })

    it('ends when the tab changes, or when no Capture is selected', () => {
      const { setAnnotating, selectCapture, setActiveViewerTab, setSelectedCaptureId } =
        useAppStore.getState()
      selectCapture('cap-1')
      setAnnotating(true)
      setActiveViewerTab('text')
      expect(useAppStore.getState().annotating).toBe(false)

      setActiveViewerTab('screenshot')
      setAnnotating(true)
      setSelectedCaptureId(null)
      expect(useAppStore.getState().annotating).toBe(false)
    })

    it('carries on to the next Capture only when that one opens on its screenshot', () => {
      const { setAnnotating, selectCapture, setActiveViewerTab } = useAppStore.getState()
      selectCapture('cap-2')
      setActiveViewerTab('links')
      selectCapture('cap-1')
      setAnnotating(true)

      selectCapture('cap-3')
      expect(useAppStore.getState().annotating).toBe(true)
      selectCapture('cap-2')
      expect(useAppStore.getState().annotating).toBe(false)
    })
  })

  describe('selectCapture', () => {
    it('sets selectedCaptureId', () => {
      useAppStore.getState().selectCapture('cap-1')
      expect(useAppStore.getState().selectedCaptureId).toBe('cap-1')
    })

    it('keeps an opened search hit only while its Capture stays selected', () => {
      const hit = { exhibitId: 'cap-1', fieldId: 1 } as FieldHit
      const { selectCapture, setSelectedCaptureId, setViewerHit } = useAppStore.getState()
      selectCapture('cap-1')
      setViewerHit(hit)

      selectCapture('cap-1')
      expect(useAppStore.getState().viewerHit).toBe(hit)
      selectCapture('cap-2')
      selectCapture('cap-1')
      expect(useAppStore.getState().viewerHit).toBeNull()

      setViewerHit(hit)
      setSelectedCaptureId(null)
      setSelectedCaptureId('cap-1')
      expect(useAppStore.getState().viewerHit).toBeNull()
    })

    it('counts each opening of a hit, the same hit object included', () => {
      const hit = { exhibitId: 'cap-1', fieldId: 1 } as FieldHit
      const { setViewerHit } = useAppStore.getState()
      const before = useAppStore.getState().viewerHitOpening
      setViewerHit(hit)
      setViewerHit(hit)
      expect(useAppStore.getState().viewerHitOpening).toBe(before + 2)
    })
  })

  describe('viewer tab per capture', () => {
    const tab = () => useAppStore.getState().activeViewerTab

    beforeEach(() => {
      useAppStore.setState({ activeViewerTab: 'screenshot', viewerTabs: {} })
    })

    it('opens a capture that has not been viewed on the Screenshot tab', () => {
      const { selectCapture, setActiveViewerTab } = useAppStore.getState()
      selectCapture('cap-1')
      setActiveViewerTab('wayback')
      selectCapture('cap-2')
      expect(tab()).toBe('screenshot')
    })

    it('reopens each capture on the tab it was left on', () => {
      const { selectCapture, setSelectedCaptureId, followCaptureLink, setActiveViewerTab } =
        useAppStore.getState()
      selectCapture('cap-1')
      setActiveViewerTab('wayback')
      selectCapture('cap-2')
      setActiveViewerTab('links')

      setSelectedCaptureId('cap-1')
      expect(tab()).toBe('wayback')
      followCaptureLink('cap-2')
      expect(tab()).toBe('links')
      useAppStore.getState().goBackInTrail(new Set(['cap-1']))
      expect(tab()).toBe('wayback')
    })

    // #1735: a link clicked in the Page or Links tab opens its Capture on that tab.
    it.each(['page', 'links'] as const)(
      'opens a followed capture that has not been viewed on the %s tab the link was in',
      (source) => {
        const { selectCapture, followCaptureLink, setActiveViewerTab } = useAppStore.getState()
        selectCapture('cap-1')
        setActiveViewerTab(source)
        followCaptureLink('cap-2')
        expect(useAppStore.getState().selectedCaptureId).toBe('cap-2')
        expect(tab()).toBe(source)
      }
    )

    it('returns to a capture opened from a link on the tab it opened on, with Back', () => {
      const { selectCapture, followCaptureLink, setActiveViewerTab } = useAppStore.getState()
      selectCapture('cap-1')
      setActiveViewerTab('links')
      followCaptureLink('cap-2')
      followCaptureLink('cap-3')
      useAppStore.getState().goBackInTrail(new Set(['cap-1', 'cap-2', 'cap-3']))
      expect(useAppStore.getState().selectedCaptureId).toBe('cap-2')
      expect(tab()).toBe('links')
    })

    it('reopens a capture opened from a link on the tab it opened on, from the list', () => {
      const { selectCapture, followCaptureLink, setActiveViewerTab } = useAppStore.getState()
      selectCapture('cap-1')
      setActiveViewerTab('links')
      followCaptureLink('cap-2')
      selectCapture('cap-1')
      selectCapture('cap-2')
      expect(tab()).toBe('links')
    })

    it('keeps a tab chosen with nothing selected off every capture', () => {
      const { selectCapture, setSelectedCaptureId, setActiveViewerTab } = useAppStore.getState()
      setSelectedCaptureId(null)
      setActiveViewerTab('text')
      selectCapture('cap-1')
      expect(tab()).toBe('screenshot')
    })
  })

  // #888: the selection lasts only as long as the Wayback panel is open.
  describe('Wayback selection', () => {
    const selection = {
      captureId: 'cap-1',
      snapshotUrl: 'https://web.archive.org/web/20260610000000/https://example.com/',
      timestamp: '2026-06-10T00:00:00.000Z'
    }
    const held = () => useAppStore.getState().waybackSelection

    beforeEach(() => {
      useAppStore.setState({ activeViewerTab: 'screenshot', viewerTabs: {}, captureTrail: [] })
      useAppStore.getState().selectCapture('cap-1')
      useAppStore.getState().setActiveViewerTab('wayback')
      useAppStore.getState().setWaybackSelection(selection)
    })

    it.each(['screenshot', 'page', 'text', 'links'] as const)(
      'is cleared when the viewer moves to the %s tab',
      (tab) => {
        useAppStore.getState().setActiveViewerTab(tab)
        expect(held()).toBeNull()
      }
    )

    it('is kept when the Wayback tab is chosen again', () => {
      useAppStore.getState().setActiveViewerTab('wayback')
      expect(held()).toBe(selection)
    })

    it.each([
      ['selectCapture', () => useAppStore.getState().selectCapture('cap-2')],
      ['setSelectedCaptureId', () => useAppStore.getState().setSelectedCaptureId('cap-2')],
      ['deselecting', () => useAppStore.getState().setSelectedCaptureId(null)],
      ['followCaptureLink', () => useAppStore.getState().followCaptureLink('cap-2')],
      [
        'goBackInTrail',
        () => {
          useAppStore.setState({ captureTrail: ['cap-2'] })
          useAppStore.getState().goBackInTrail(new Set(['cap-2']))
        }
      ]
    ])('is cleared when the selected Capture changes through %s', (_, change) => {
      change()
      expect(useAppStore.getState().selectedCaptureId).not.toBe('cap-1')
      expect(held()).toBeNull()
    })

    it('is kept when the same Capture is selected again', () => {
      useAppStore.getState().selectCapture('cap-1')
      useAppStore.getState().setSelectedCaptureId('cap-1')
      expect(held()).toBe(selection)
    })
  })

  // #1735, plan A3.
  describe('link trail', () => {
    const state = () => useAppStore.getState()

    it('pushes the viewed Capture on a link click and selects the destination', () => {
      state().selectCapture('a')
      state().followCaptureLink('b')
      state().followCaptureLink('c')

      expect(state().selectedCaptureId).toBe('c')
      expect(state().captureTrail).toEqual(['a', 'b'])
    })

    it('pushes nothing on a link to the viewed Capture or with none selected', () => {
      state().followCaptureLink('a')
      expect(state().selectedCaptureId).toBeNull()

      state().selectCapture('a')
      state().followCaptureLink('a')
      expect(state().captureTrail).toEqual([])
    })

    it('drops a search hit on another Capture when a link click leaves it', () => {
      state().selectCapture('a')
      state().setViewerHit({ exhibitId: 'a', fieldId: 1 } as FieldHit)
      state().followCaptureLink('b')

      expect(state().viewerHit).toBeNull()
    })

    it('pops the trail on Back, selecting the Capture it came from', () => {
      state().selectCapture('a')
      state().followCaptureLink('b')
      state().followCaptureLink('c')

      state().goBackInTrail(new Set(['a', 'b', 'c']))
      expect(state().selectedCaptureId).toBe('b')
      expect(state().captureTrail).toEqual(['a'])

      state().goBackInTrail(new Set(['a', 'b', 'c']))
      expect(state().selectedCaptureId).toBe('a')
      expect(state().captureTrail).toEqual([])
    })

    it('pops past a Capture deleted since it was pushed', () => {
      state().selectCapture('a')
      state().followCaptureLink('b')
      state().followCaptureLink('c')

      state().goBackInTrail(new Set(['a', 'c']))
      expect(state().selectedCaptureId).toBe('a')
      expect(state().captureTrail).toEqual([])
    })

    it('empties the trail and keeps the selection when every pushed Capture is gone', () => {
      state().selectCapture('a')
      state().followCaptureLink('b')

      state().goBackInTrail(new Set(['b']))
      expect(state().selectedCaptureId).toBe('b')
      expect(state().captureTrail).toEqual([])
    })

    it('clears on any other selection', () => {
      for (const select of [
        () => state().selectCapture('x'),
        () => state().setSelectedCaptureId('x')
      ]) {
        state().selectCapture('a')
        state().followCaptureLink('b')
        select()
        expect(state().captureTrail).toEqual([])
      }
    })

    // CaseWorkspace's reset on a Case change goes through setSelectedCaptureId(null).
    it('clears on a Case change', () => {
      state().selectCapture('a')
      state().followCaptureLink('b')

      state().setSelectedCaptureId(null)
      expect(state().captureTrail).toEqual([])
    })
  })

  describe('setSelectedNoteId', () => {
    it('sets and clears the note the Notes tab should mark as selected', () => {
      useAppStore.getState().setSelectedNoteId('note-1')
      expect(useAppStore.getState().selectedNoteId).toBe('note-1')

      useAppStore.getState().setSelectedNoteId(null)
      expect(useAppStore.getState().selectedNoteId).toBeNull()
    })
  })

  describe('multi-select', () => {
    it('toggleCaptureSelection adds then removes an id', () => {
      useAppStore.getState().toggleCaptureSelection('cap-1')
      expect(useAppStore.getState().selectedCaptureIds.has('cap-1')).toBe(true)
      useAppStore.getState().toggleCaptureSelection('cap-1')
      expect(useAppStore.getState().selectedCaptureIds.has('cap-1')).toBe(false)
    })

    // Was 'replaces the whole set', which pinned the opposite of the contract
    // the hook documents and the feature claims: selection survives a filter
    // change. cmd-A under a filter that hides cap-hidden must not silently drop
    // it, because the bar's count never mentioned it and the operator has no
    // way to notice the loss.
    it('selectAllCaptures adds to the set without dropping ids the filter hides', () => {
      useAppStore.getState().toggleCaptureSelection('cap-hidden')
      useAppStore.getState().selectAllCaptures(['cap-1', 'cap-2'])
      const ids = useAppStore.getState().selectedCaptureIds
      expect([...ids].sort()).toEqual(['cap-1', 'cap-2', 'cap-hidden'])
    })

    it('clearCaptureSelection empties the set and resets the anchor', () => {
      useAppStore.getState().toggleCaptureSelection('cap-1')
      useAppStore.getState().setSelectionAnchor('cap-1')
      useAppStore.getState().clearCaptureSelection()
      expect(useAppStore.getState().selectedCaptureIds.size).toBe(0)
      expect(useAppStore.getState().selectionAnchorId).toBeNull()
    })

    it('deselectCaptures removes only the given ids', () => {
      useAppStore.getState().selectAllCaptures(['cap-1', 'cap-2', 'cap-3'])
      useAppStore.getState().deselectCaptures(['cap-1', 'cap-3'])
      expect([...useAppStore.getState().selectedCaptureIds]).toEqual(['cap-2'])
    })
  })

  describe('selectCaptureRange', () => {
    const order = ['cap-1', 'cap-2', 'cap-3', 'cap-4', 'cap-5']

    it('extends forward from the anchor', () => {
      useAppStore.getState().setSelectionAnchor('cap-2')
      useAppStore.getState().selectCaptureRange(order, 'cap-4')
      expect([...useAppStore.getState().selectedCaptureIds].sort()).toEqual([
        'cap-2',
        'cap-3',
        'cap-4'
      ])
    })

    it('extends backward when the target precedes the anchor', () => {
      useAppStore.getState().setSelectionAnchor('cap-4')
      useAppStore.getState().selectCaptureRange(order, 'cap-2')
      expect([...useAppStore.getState().selectedCaptureIds].sort()).toEqual([
        'cap-2',
        'cap-3',
        'cap-4'
      ])
    })

    it('unions the range with the existing selection', () => {
      useAppStore.getState().toggleCaptureSelection('cap-5')
      useAppStore.getState().setSelectionAnchor('cap-1')
      useAppStore.getState().selectCaptureRange(order, 'cap-2')
      expect([...useAppStore.getState().selectedCaptureIds].sort()).toEqual([
        'cap-1',
        'cap-2',
        'cap-5'
      ])
    })

    it('keeps the anchor after a range extension so it can re-extend', () => {
      useAppStore.getState().setSelectionAnchor('cap-2')
      useAppStore.getState().selectCaptureRange(order, 'cap-3')
      useAppStore.getState().selectCaptureRange(order, 'cap-5')
      expect(useAppStore.getState().selectionAnchorId).toBe('cap-2')
      expect(useAppStore.getState().selectedCaptureIds.size).toBe(4)
    })

    // The direction the original tests never went. An operator who overshoots
    // and shift-clicks a nearer row is correcting the gesture; if the range
    // only ever grows, the correction appears to do nothing and the bar's
    // Delete acts on rows they believe they dropped.
    it('shrinks the range when the next shift-click is nearer the anchor', () => {
      useAppStore.getState().setSelectionAnchor('cap-2')
      useAppStore.getState().selectCaptureRange(order, 'cap-5')
      expect([...useAppStore.getState().selectedCaptureIds].sort()).toEqual([
        'cap-2',
        'cap-3',
        'cap-4',
        'cap-5'
      ])

      useAppStore.getState().selectCaptureRange(order, 'cap-3')
      expect([...useAppStore.getState().selectedCaptureIds].sort()).toEqual(['cap-2', 'cap-3'])
    })

    it('keeps selections made before the anchor when a range replaces itself', () => {
      useAppStore.getState().toggleCaptureSelection('cap-1')
      useAppStore.getState().setSelectionAnchor('cap-3')
      useAppStore.getState().selectCaptureRange(order, 'cap-5')
      useAppStore.getState().selectCaptureRange(order, 'cap-4')
      // cap-1 was selected before the anchor, so it survives; cap-5 was part of
      // the range the second click replaced, so it does not.
      expect([...useAppStore.getState().selectedCaptureIds].sort()).toEqual([
        'cap-1',
        'cap-3',
        'cap-4'
      ])
    })

    it('falls back to the target when the anchor is missing, and adopts it', () => {
      useAppStore.getState().selectCaptureRange(order, 'cap-3')
      expect([...useAppStore.getState().selectedCaptureIds]).toEqual(['cap-3'])
      expect(useAppStore.getState().selectionAnchorId).toBe('cap-3')
    })

    it('falls back to the target when the anchor is filtered out of the order', () => {
      useAppStore.getState().setSelectionAnchor('cap-hidden')
      useAppStore.getState().selectCaptureRange(order, 'cap-2')
      expect([...useAppStore.getState().selectedCaptureIds]).toEqual(['cap-2'])
      expect(useAppStore.getState().selectionAnchorId).toBe('cap-2')
    })

    it('does nothing when the target is not in the order', () => {
      useAppStore.getState().setSelectionAnchor('cap-1')
      useAppStore.getState().selectCaptureRange(order, 'cap-unknown')
      expect(useAppStore.getState().selectedCaptureIds.size).toBe(0)
    })
  })

  describe('session state', () => {
    it('sets sessionActive', () => {
      useAppStore.getState().setSessionActive(true)
      expect(useAppStore.getState().sessionActive).toBe(true)
    })

    it('sets connectedToExtension', () => {
      useAppStore.getState().setConnectedToExtension(true)
      expect(useAppStore.getState().connectedToExtension).toBe(true)
    })

    // #631: the connection event carries the versions the warning compares.
    it('keeps the versions a connection reports, and drops them on a disconnection', () => {
      const { setExtensionConnection } = useAppStore.getState()
      setExtensionConnection({ connected: true, version: '0.9.2', appVersion: '0.9.4' })
      expect(useAppStore.getState()).toMatchObject({
        connectedToExtension: true,
        extensionVersions: { version: '0.9.2', appVersion: '0.9.4' }
      })
      setExtensionConnection({ connected: false, version: null, appVersion: '0.9.4' })
      expect(useAppStore.getState()).toMatchObject({
        connectedToExtension: false,
        extensionVersions: null
      })
    })
  })

  describe('selector filters', () => {
    it('adds a selector filter', () => {
      useAppStore.getState().addSelectorFilter('sel-1')
      expect(useAppStore.getState().activeSelectorFilters).toEqual(['sel-1'])
    })

    it('does not duplicate selector filters', () => {
      useAppStore.getState().addSelectorFilter('sel-1')
      useAppStore.getState().addSelectorFilter('sel-1')
      expect(useAppStore.getState().activeSelectorFilters).toEqual(['sel-1'])
    })

    it('removes a selector filter', () => {
      useAppStore.getState().addSelectorFilter('sel-1')
      useAppStore.getState().addSelectorFilter('sel-2')
      useAppStore.getState().removeSelectorFilter('sel-1')
      expect(useAppStore.getState().activeSelectorFilters).toEqual(['sel-2'])
    })

    it('clears filteredCaptureIds when last filter removed', () => {
      useAppStore.getState().addSelectorFilter('sel-1')
      useAppStore.getState().setFilteredCaptureIds(['cap-1'])
      useAppStore.getState().removeSelectorFilter('sel-1')
      expect(useAppStore.getState().filteredCaptureIds).toBeNull()
    })

    it('clears all selector filters', () => {
      useAppStore.getState().addSelectorFilter('sel-1')
      useAppStore.getState().addSelectorFilter('sel-2')
      useAppStore.getState().setFilteredCaptureIds(['cap-1'])
      useAppStore.getState().clearSelectorFilters()
      expect(useAppStore.getState().activeSelectorFilters).toEqual([])
      expect(useAppStore.getState().filteredCaptureIds).toBeNull()
    })
  })

  describe('tag filters (#918)', () => {
    it('adds a tag filter, and never twice', () => {
      useAppStore.getState().addTagFilter('tag-1')
      useAppStore.getState().addTagFilter('tag-1')
      expect(useAppStore.getState().activeTagFilters).toEqual(['tag-1'])
    })

    it('removes one tag filter and leaves the rest', () => {
      useAppStore.getState().addTagFilter('tag-1')
      useAppStore.getState().addTagFilter('tag-2')
      useAppStore.getState().removeTagFilter('tag-1')
      expect(useAppStore.getState().activeTagFilters).toEqual(['tag-2'])
    })

    it('clears the resolved ids when the last tag filter goes', () => {
      useAppStore.getState().addTagFilter('tag-1')
      useAppStore.getState().addTagFilter('tag-2')
      useAppStore.getState().setTagFilteredCaptureIds(['cap-1'])

      useAppStore.getState().removeTagFilter('tag-1')
      expect(useAppStore.getState().tagFilteredCaptureIds).toEqual(['cap-1'])

      useAppStore.getState().removeTagFilter('tag-2')
      expect(useAppStore.getState().tagFilteredCaptureIds).toBeNull()
    })

    it('clears all tag filters', () => {
      useAppStore.getState().addTagFilter('tag-1')
      useAppStore.getState().setTagFilteredCaptureIds(['cap-1'])
      useAppStore.getState().clearTagFilters()
      expect(useAppStore.getState().activeTagFilters).toEqual([])
      expect(useAppStore.getState().tagFilteredCaptureIds).toBeNull()
    })

    // The reason the tag filter has its own slot. Both selector paths null
    // `filteredCaptureIds` whenever the selector list empties, and the selector
    // hook does it on every mount; a shared slot would silently drop a tag
    // narrowing the strip is still naming.
    it('survives every selector-filter path that nulls the selector slot', () => {
      useAppStore.getState().addTagFilter('tag-1')
      useAppStore.getState().setTagFilteredCaptureIds(['cap-1'])
      useAppStore.getState().addSelectorFilter('sel-1')
      useAppStore.getState().setFilteredCaptureIds(['cap-1', 'cap-2'])

      useAppStore.getState().removeSelectorFilter('sel-1')
      expect(useAppStore.getState().filteredCaptureIds).toBeNull()
      expect(useAppStore.getState().tagFilteredCaptureIds).toEqual(['cap-1'])

      useAppStore.getState().clearSelectorFilters()
      expect(useAppStore.getState().activeTagFilters).toEqual(['tag-1'])
      expect(useAppStore.getState().tagFilteredCaptureIds).toEqual(['cap-1'])
    })

    it('leaves the selector filter alone when the tag filter is cleared', () => {
      useAppStore.getState().addSelectorFilter('sel-1')
      useAppStore.getState().setFilteredCaptureIds(['cap-1'])
      useAppStore.getState().addTagFilter('tag-1')

      useAppStore.getState().clearTagFilters()
      expect(useAppStore.getState().activeSelectorFilters).toEqual(['sel-1'])
      expect(useAppStore.getState().filteredCaptureIds).toEqual(['cap-1'])
    })
  })

  describe('capture events', () => {
    it('adds capture events and updates stats', () => {
      useAppStore.getState().addCaptureEvent({
        type: 'stored',
        captureId: 'cap-1',
        source: 'manual',
        url: 'https://example.com',
        timestamp: new Date().toISOString()
      })
      const state = useAppStore.getState()
      expect(state.captureEvents).toHaveLength(1)
      expect(state.captureStats.successCount).toBe(1)
    })

    it('tracks failed events', () => {
      useAppStore.getState().addCaptureEvent({
        type: 'failed',
        captureId: 'cap-1',
        source: 'manual',
        url: 'https://example.com',
        timestamp: new Date().toISOString(),
        error: 'Network error'
      })
      const state = useAppStore.getState()
      expect(state.captureStats.failCount).toBe(1)
      expect(state.captureStats.lastError?.message).toBe('Network error')
    })

    it('limits events to 50', () => {
      for (let i = 0; i < 60; i++) {
        useAppStore.getState().addCaptureEvent({
          type: 'stored',
          captureId: `cap-${i}`,
          source: 'manual',
          url: 'https://example.com',
          timestamp: new Date().toISOString()
        })
      }
      expect(useAppStore.getState().captureEvents).toHaveLength(50)
    })

    it('removes received spinner when stored event arrives for same url+source', () => {
      useAppStore.getState().addCaptureEvent({
        type: 'received',
        source: 'auto',
        url: 'https://example.com',
        timestamp: new Date().toISOString()
      })
      expect(useAppStore.getState().captureEvents).toHaveLength(1)

      useAppStore.getState().addCaptureEvent({
        type: 'stored',
        captureId: 'cap-1',
        source: 'auto',
        url: 'https://example.com',
        timestamp: new Date().toISOString()
      })
      const events = useAppStore.getState().captureEvents
      expect(events).toHaveLength(1)
      expect(events[0].type).toBe('stored')
    })

    it('removes received spinner when failed event arrives', () => {
      useAppStore.getState().addCaptureEvent({
        type: 'received',
        source: 'manual',
        url: 'https://example.com',
        timestamp: new Date().toISOString()
      })
      useAppStore.getState().addCaptureEvent({
        type: 'failed',
        source: 'manual',
        url: 'https://example.com',
        timestamp: new Date().toISOString(),
        error: 'timeout'
      })
      const events = useAppStore.getState().captureEvents
      expect(events).toHaveLength(1)
      expect(events[0].type).toBe('failed')
    })

    it('does not remove received spinner for different url', () => {
      useAppStore.getState().addCaptureEvent({
        type: 'received',
        source: 'auto',
        url: 'https://other.com',
        timestamp: new Date().toISOString()
      })
      useAppStore.getState().addCaptureEvent({
        type: 'stored',
        captureId: 'cap-1',
        source: 'auto',
        url: 'https://example.com',
        timestamp: new Date().toISOString()
      })
      const events = useAppStore.getState().captureEvents
      expect(events).toHaveLength(2)
    })

    // Slice 2 of docs/specs/2026-11-09-batch-capture-throughput-design.md (#2128).
    describe('background jobs', () => {
      const url = 'https://example.com/same'
      const jobEvent = (jobId: string, type: CaptureEvent['type']): CaptureEvent => ({
        type,
        source: 'recapture',
        url,
        timestamp: new Date().toISOString(),
        jobId,
        batchId: 'batch-1'
      })
      const add = (event: CaptureEvent) => useAppStore.getState().addCaptureEvent(event)
      const rows = () =>
        useAppStore.getState().captureEvents.map(({ jobId, type }) => [jobId, type])

      it('keeps one row per job, replaced by each of its events', () => {
        add(jobEvent('job-a', 'queued'))
        add(jobEvent('job-b', 'queued'))
        expect(rows()).toEqual([
          ['job-b', 'queued'],
          ['job-a', 'queued']
        ])

        add(jobEvent('job-a', 'received'))
        expect(rows()).toEqual([
          ['job-a', 'received'],
          ['job-b', 'queued']
        ])
      })

      it('clears only its own row when two jobs for one address end', () => {
        add(jobEvent('job-a', 'queued'))
        add(jobEvent('job-b', 'queued'))
        add(jobEvent('job-a', 'received'))
        add(jobEvent('job-a', 'stored'))
        expect(rows()).toEqual([
          ['job-a', 'stored'],
          ['job-b', 'queued']
        ])

        add(jobEvent('job-b', 'received'))
        expect(rows()).toEqual([
          ['job-b', 'received'],
          ['job-a', 'stored']
        ])
        add(jobEvent('job-b', 'failed'))
        expect(rows()).toEqual([
          ['job-b', 'failed'],
          ['job-a', 'stored']
        ])
      })

      it('leaves a job row to an event with no job, and a row with no job to a job', () => {
        // The enqueue-time exclusion skip is from the queue's source and names no job.
        const noJob: CaptureEvent = {
          type: 'received',
          source: 'recapture',
          url,
          timestamp: new Date().toISOString()
        }
        add(jobEvent('job-a', 'received'))
        add({ ...noJob, type: 'skipped', skipReason: 'Blacklisted: example.com' })
        expect(rows()).toEqual([
          [undefined, 'skipped'],
          ['job-a', 'received']
        ])

        useAppStore.setState({ captureEvents: [noJob] })
        add(jobEvent('job-b', 'stored'))
        expect(rows()).toEqual([
          ['job-b', 'stored'],
          [undefined, 'received']
        ])
      })

      it('keeps a running job in the feed past the cap, dropping the oldest other rows', () => {
        const running = { ...jobEvent('job-a', 'received'), supersedesCaptureId: 'cap-a' }
        add(jobEvent('job-a', 'queued'))
        add(running)
        for (let i = 0; i < 60; i++) {
          add({ ...jobEvent(`job-b${i}`, 'queued'), url: `https://example.com/${i}` })
        }

        const events = useAppStore.getState().captureEvents
        expect(events).toHaveLength(50)
        expect(events).toContain(running)
        expect(events.filter(({ type }) => type === 'queued').map(({ jobId }) => jobId)).toEqual(
          Array.from({ length: 49 }, (_, i) => `job-b${59 - i}`)
        )
      })

      it('keeps a running job past the cap when ended captures fill the feed', () => {
        const running = { ...jobEvent('job-a', 'received'), supersedesCaptureId: 'cap-a' }
        add(running)
        for (let i = 0; i < 60; i++) {
          add({ type: 'stored', source: 'auto', url: `${url}/${i}`, timestamp: '' })
        }

        const events = useAppStore.getState().captureEvents
        expect(events).toHaveLength(50)
        expect(events).toContain(running)
        expect(events[0]).toMatchObject({ type: 'stored', url: `${url}/59` })
      })

      // The capture log shows no waiting job, so a large Batch would otherwise empty it (#2124).
      it('drops waiting jobs before anything else, so a large Batch leaves the earlier rows', () => {
        for (let i = 0; i < 5; i++) {
          add({ type: 'stored', source: 'auto', url: `${url}/${i}`, timestamp: '' })
        }
        add(jobEvent('job-a', 'failed'))
        const earlier = useAppStore.getState().captureEvents
        for (let i = 0; i < 60; i++) add(jobEvent(`job-b${i}`, 'queued'))

        const events = useAppStore.getState().captureEvents
        expect(events).toHaveLength(50)
        expect(events[0].jobId).toBe('job-b59')
        expect(events.filter(({ type }) => type !== 'queued')).toEqual(earlier)
      })

      it('drops the oldest running rows once the feed holds nothing else', () => {
        for (let i = 0; i < 55; i++) {
          add({ ...jobEvent(`job-${i}`, 'received'), url: `https://example.com/${i}` })
        }
        expect(useAppStore.getState().captureEvents.map(({ url }) => url)).toEqual(
          Array.from({ length: 50 }, (_, i) => `https://example.com/${54 - i}`)
        )
      })

      it('lets a received row that belongs to no job age out with the other rows', () => {
        // The pipeline self-test emits 'received' and, when it fails, no terminal event.
        const selfTest: CaptureEvent = {
          type: 'received',
          source: 'manual',
          url: 'https://example.com/self-test',
          timestamp: ''
        }
        add(selfTest)
        for (let i = 0; i < 50; i++) {
          add({ type: 'stored', source: 'auto', url: `https://example.com/${i}`, timestamp: '' })
        }

        const events = useAppStore.getState().captureEvents
        expect(events).toHaveLength(50)
        expect(events).not.toContain(selfTest)
      })

      it('keeps the event just added when every row in the feed is a running job', () => {
        for (let i = 0; i < 50; i++) {
          add({ ...jobEvent(`job-${i}`, 'received'), url: `https://example.com/${i}` })
        }
        const stored: CaptureEvent = {
          type: 'stored',
          source: 'auto',
          url: 'https://example.com/other',
          timestamp: ''
        }
        add(stored)

        const events = useAppStore.getState().captureEvents
        expect(events).toHaveLength(50)
        expect(events[0]).toBe(stored)
        expect(events.map(({ jobId }) => jobId)).not.toContain('job-0')
        expect(useAppStore.getState().captureStats.successCount).toBe(1)
      })

      // A guard on the statistics for the type this slice adds, not a change to how they count.
      it('leaves the capture statistics unchanged for a queued event', () => {
        add(jobEvent('job-a', 'queued'))
        expect(useAppStore.getState().captureStats).toEqual({
          successCount: 0,
          failCount: 0,
          skipCount: 0
        })
      })
    })

    it('clears events and stats', () => {
      useAppStore.getState().addCaptureEvent({
        type: 'stored',
        captureId: 'cap-1',
        source: 'manual',
        url: 'https://example.com',
        timestamp: new Date().toISOString()
      })
      useAppStore.getState().clearCaptureEvents()
      const state = useAppStore.getState()
      expect(state.captureEvents).toHaveLength(0)
      expect(state.captureStats.successCount).toBe(0)
    })
  })
})
