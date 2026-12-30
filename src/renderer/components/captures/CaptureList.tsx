import { useState, useRef, useEffect, useMemo } from 'react'
import { ArrowUpDown, Filter, Crosshair, X, Check } from 'lucide-react'
import { useQuery } from '@tanstack/react-query'
import { motion, AnimatePresence } from 'motion/react'
import {
  capturesQueryOptions,
  captureMatchingSelectorsForCaseQueryOptions
} from '@renderer/lib/api/captures'
import { tagsQueryOptions, tagUsageCountsForCaseQueryOptions } from '@renderer/lib/api/tags'
import { ReadFailed, Skeleton, failedRead } from '@renderer/components/ui'
import { presets, STAGGER_INTERVAL, STAGGER_VISIBLE_CAP } from '@renderer/lib/motion'
import { useAppStore } from '@renderer/stores/appStore'
import { useFavorites } from '@renderer/hooks/useFavorites'
import { CaptureItem } from '@renderer/components/captures/CaptureItem'
import { useCaptureSharing } from '@renderer/components/sharing/useCaptureSharing'
import { CaptureListEmptyState } from '@renderer/components/captures/CaptureListEmptyState'
import { CaptureMenu } from '@renderer/components/captures/CaptureMenu'
import { CaptureSelectionBar } from '@renderer/components/captures/CaptureSelectionBar'
import { RecaptureWithPersonaDialog } from '@renderer/components/captures/RecaptureWithPersonaDialog'
import { useCaptureSelection } from '@renderer/components/captures/useCaptureSelection'
import { useRowWindow } from '@renderer/components/captures/useRowWindow'
import { useCaptureContextMenu } from '@renderer/components/captures/useCaptureContextMenu'
import { EntityContextMenu } from '@renderer/components/contextmenu/EntityContextMenu'
import {
  ListColumnFooter,
  ListColumnHeader,
  ListColumnSearch,
  ListColumnViewToggle
} from '@renderer/components/layout/ListColumn'
import {
  computeDisplayedCaptures,
  CLEAR_NARROWING_LABEL,
  SORT_OPTIONS,
  FORMAT_OPTIONS,
  DATE_OPTIONS
} from '@renderer/components/captures/captureListModel'
import { readSearchPage } from '@renderer/components/captures/searchPage'
import { useCaptureListFilters } from '@renderer/components/captures/useCaptureListFilters'
import { useTimeTick } from '@renderer/hooks/useTimeTick'
import type { CaptureView } from '@renderer/components/captures/useCaptureView'

interface CaptureListProps {
  caseId: string
  view: CaptureView
  onChangeView: (view: CaptureView) => void
  onCollapse: () => void
  // The route owns the batch-delete confirm/result dialogs so they survive
  // the bar unmounting once the selection empties.
  onDeleteSelection: (ids: string[]) => void
  // The other two route-owned actions a row's context menu reaches: opening a
  // capture's page in the browser, and the note composer. Both live on the
  // route because both are also the details panel's, and a row menu must not
  // grow a second copy of either (#701).
  onOpenExternal: (url: string) => void
  onQuoteIntoNote: (captureId: string) => void
}

function useClickOutside(ref: React.RefObject<HTMLElement | null>, onClose: () => void) {
  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        onClose()
      }
    }
    document.addEventListener('mousedown', handleClick)
    return () => document.removeEventListener('mousedown', handleClick)
  }, [ref, onClose])
}

export function CaptureList({
  caseId,
  view,
  onChangeView,
  onCollapse,
  onDeleteSelection,
  onOpenExternal,
  onQuoteIntoNote
}: CaptureListProps) {
  const capturesRead = useQuery(capturesQueryOptions(caseId))
  const { data: captures = [], isLoading } = capturesRead
  const capturesFailure = failedRead(['captures', capturesRead])
  const sharing = useCaptureSharing(
    caseId,
    captures.some((capture) => capture.exhibitCitation?.includes('-'))
  )
  const selectedCaptureId = useAppStore((s) => s.selectedCaptureId)
  const filteredCaptureIds = useAppStore((s) => s.filteredCaptureIds)
  const activeSelectorFilters = useAppStore((s) => s.activeSelectorFilters)
  const tagFilteredCaptureIds = useAppStore((s) => s.tagFilteredCaptureIds)
  const { favorites, favoritesRead, favoritesUnread, favoritesFailure, toggleFavorite } =
    useFavorites(caseId)
  // Rows carry relative times; one interval here keeps every row current
  // instead of each owning its own.
  const nowTick = useTimeTick(60_000)
  const nowMs = useMemo(() => Date.now(), [nowTick])

  // One read for the whole Case, whatever its size and whatever the list is narrowed to (#812).
  const matchesRead = useQuery(captureMatchingSelectorsForCaseQueryOptions(caseId))

  // These cost a row its star or its Selector badge and not the row, so they show above the rows,
  // one notice for each kind: a single one would name only the first that failed.
  const matchesFailure = failedRead(['matching selectors', matchesRead])

  // Sort & filter state
  const {
    filters,
    activeFilterCount,
    narrowings,
    isNarrowed,
    clearNarrowing,
    activeTagFilters,
    toggleTagFilter,
    query,
    setQuery,
    sortBy,
    setSortBy,
    formatFilter,
    setFormatFilter,
    dateFilter,
    setDateFilter,
    favoritesOnly,
    setFavoritesOnly,
    searchesOnly,
    setSearchesOnly
  } = useCaptureListFilters()
  const [showSortMenu, setShowSortMenu] = useState(false)
  const [showFilterMenu, setShowFilterMenu] = useState(false)

  const sortRef = useRef<HTMLDivElement>(null)
  const filterRef = useRef<HTMLDivElement>(null)
  const firstPaintRef = useRef(true)
  useEffect(() => {
    firstPaintRef.current = false
  }, [])
  useClickOutside(sortRef, () => setShowSortMenu(false))
  useClickOutside(filterRef, () => setShowFilterMenu(false))

  // The Filter menu's Tags section (#918). Offers the tags this case actually
  // uses, not every tag in the app — a tag no capture here carries would filter
  // the list to nothing — plus any already-picked tag, so a filter can never
  // become unreachable to untick after its last capture loses it.
  const tagsRead = useQuery(tagsQueryOptions)
  const tagUsageRead = useQuery(tagUsageCountsForCaseQueryOptions(caseId))
  const allTags = tagsRead.data
  const tagUsage = tagUsageRead.data
  const tagsFailure = failedRead(['tags', tagsRead], ['tag counts', tagUsageRead])
  const filterableTags = useMemo(
    () =>
      (allTags ?? []).filter((t) => (tagUsage?.[t.id] ?? 0) > 0 || activeTagFilters.includes(t.id)),
    [allTags, tagUsage, activeTagFilters]
  )

  const displayedCaptures = useMemo(
    () =>
      computeDisplayedCaptures({
        captures,
        filteredCaptureIds,
        tagFilteredCaptureIds,
        favorites,
        filters
      }),
    [captures, filteredCaptureIds, tagFilteredCaptureIds, favorites, filters]
  )

  const displayedIds = useMemo(() => displayedCaptures.map((c) => c.id), [displayedCaptures])

  // The viewer's pager walks this list, not the whole case, so Previous and
  // Next never land on a capture the list is hiding. Cleared on unmount: with
  // the list collapsed nothing is being narrowed on screen.
  const setDisplayedCaptureIds = useAppStore((s) => s.setDisplayedCaptureIds)
  useEffect(() => {
    setDisplayedCaptureIds(displayedIds)
  }, [displayedIds, setDisplayedCaptureIds])
  useEffect(() => () => setDisplayedCaptureIds(null), [setDisplayedCaptureIds])
  const {
    selectedCaptureIds,
    visibleSelectedIds,
    allVisibleSelected,
    selectionActive,
    handleRowClick,
    handleCheckboxClick,
    toggleSelectAll,
    clearSelection
  } = useCaptureSelection(displayedIds)

  // The rows a long list keeps drawn wherever it is scrolled to: the one that last had keyboard
  // focus, and the one whose menu is open.
  const [focusedRowId, setFocusedRowId] = useState<string | null>(null)
  const [menuRowId, setMenuRowId] = useState<string | null>(null)
  const { containerRef, windowed, segments } = useRowWindow({
    ids: displayedIds,
    view,
    focusedId: focusedRowId,
    menuId: menuRowId
  })
  function handleRowsFocus(e: React.FocusEvent<HTMLElement>) {
    // A row menu's focus reaches the list through React, and its content is outside the list.
    if (!e.currentTarget.contains(e.target)) return
    const row = e.target.closest('[data-row-id]')
    if (row) setFocusedRowId(row.getAttribute('data-row-id'))
  }
  // The list as last drawn. In a long list a row that scrolls in was already in it and plays no
  // entrance, and a new Capture's row was not and does.
  const listedIdsRef = useRef<ReadonlySet<string>>(new Set())
  useEffect(() => {
    listedIdsRef.current = new Set(displayedIds)
  }, [displayedIds])

  // The row menu's "Recapture with Persona…" opens the dialog mounted below: the hook only
  // builds the menu's target. The ids outlive the close, so the closing dialog keeps its text.
  const [personaTarget, setPersonaTarget] = useState({ ids: [] as string[], open: false })

  const buildMenuTarget = useCaptureContextMenu({
    caseId,
    visibleSelectedIds,
    favorites,
    favoritesUnread,
    favoritesHeld: !!favoritesRead.data,
    // The rejection is already reported by the mutation cache's onError; the
    // catch is only so a failed toggle is not also an unhandled rejection.
    onToggleFavorite: (id) => void toggleFavorite(id).catch(() => undefined),
    onDeleteSelection,
    onOpenExternal,
    onQuoteIntoNote,
    onRecaptureWithPersona: (ids) => setPersonaTarget({ ids, open: true })
  })

  if (isLoading) {
    return (
      <aside className="flex h-full flex-1 flex-col bg-surface min-w-0">
        <AnimatePresence mode="wait">
          <motion.div
            key="skeleton"
            className="space-y-2 p-4"
            initial={presets.fadeIn.initial}
            animate={presets.fadeIn.animate}
            exit={presets.fadeIn.exit}
            transition={presets.fadeIn.transition}
          >
            {Array.from({ length: 6 }).map((_, i) => (
              <Skeleton key={i} className="h-16 w-full rounded-lg" />
            ))}
          </motion.div>
        </AnimatePresence>
      </aside>
    )
  }

  if (capturesFailure) {
    return (
      <aside className="flex h-full flex-1 flex-col items-center justify-center bg-surface min-w-0">
        <ReadFailed {...capturesFailure} />
      </aside>
    )
  }

  return (
    <aside className="flex h-full flex-1 flex-col bg-surface min-w-0">
      <ListColumnHeader
        search={
          <ListColumnSearch
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search captures…"
            aria-label="Filter captures in this list"
            data-testid="capture-list-search"
          />
        }
        collapseLabel="Collapse list"
        collapseTestId="capture-list-collapse"
        onCollapse={onCollapse}
        action={<CaptureMenu caseId={caseId} />}
        toolbar={
          <>
            <div className="flex min-w-0 gap-1">
              {/* Sort dropdown */}
              <div ref={sortRef} className="relative">
                <button
                  onClick={() => {
                    setShowSortMenu(!showSortMenu)
                    setShowFilterMenu(false)
                  }}
                  className={`flex items-center gap-1 whitespace-nowrap rounded-lg px-2 py-1 text-[11px] hover:bg-elevated ${
                    sortBy !== 'newest' ? 'text-accent' : 'text-text-muted hover:text-text-muted'
                  }`}
                >
                  <ArrowUpDown className="h-3 w-3" />
                  {SORT_OPTIONS.find((o) => o.value === sortBy)?.label ?? 'Sort'}
                </button>
                {showSortMenu && (
                  <div className="absolute left-0 top-full z-50 mt-1 w-40 rounded-lg border border-border bg-card py-1 shadow-lg">
                    {SORT_OPTIONS.map((opt) => (
                      <button
                        key={opt.value}
                        onClick={() => {
                          setSortBy(opt.value)
                          setShowSortMenu(false)
                        }}
                        className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-[11px] hover:bg-elevated ${
                          sortBy === opt.value ? 'text-accent' : 'text-text-secondary'
                        }`}
                      >
                        <Check
                          className={`h-3 w-3 shrink-0 ${sortBy === opt.value ? 'opacity-100' : 'opacity-0'}`}
                        />
                        {opt.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>
              {/* Filter dropdown */}
              <div ref={filterRef} className="relative">
                <button
                  onClick={() => {
                    setShowFilterMenu(!showFilterMenu)
                    setShowSortMenu(false)
                  }}
                  className={`flex items-center gap-1 whitespace-nowrap rounded-lg px-2 py-1 text-[11px] hover:bg-elevated ${
                    activeFilterCount > 0 ? 'text-accent' : 'text-text-muted hover:text-text-muted'
                  }`}
                >
                  <Filter className="h-3 w-3" />
                  Filter
                  {activeFilterCount > 0 && (
                    <span className="ml-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-accent-fill text-[9px] font-medium text-white">
                      {activeFilterCount}
                    </span>
                  )}
                </button>
                {showFilterMenu && (
                  <div
                    data-testid="capture-list-filter-menu"
                    className="absolute left-0 top-full z-50 mt-1 w-48 rounded-lg border border-border bg-card py-1 shadow-lg"
                  >
                    {/* Format section */}
                    <div className="px-3 py-1 text-[10px] font-medium uppercase tracking-wider text-text-faint">
                      Format
                    </div>
                    {FORMAT_OPTIONS.map((opt) => (
                      <button
                        key={opt.value}
                        onClick={() => setFormatFilter(opt.value)}
                        className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-[11px] hover:bg-elevated ${
                          formatFilter === opt.value ? 'text-accent' : 'text-text-secondary'
                        }`}
                      >
                        <Check
                          className={`h-3 w-3 shrink-0 ${formatFilter === opt.value ? 'opacity-100' : 'opacity-0'}`}
                        />
                        {opt.label}
                      </button>
                    ))}
                    {/* Divider */}
                    <div className="my-1 border-t border-border" />
                    {/* Date section */}
                    <div className="px-3 py-1 text-[10px] font-medium uppercase tracking-wider text-text-faint">
                      Date
                    </div>
                    {DATE_OPTIONS.map((opt) => (
                      <button
                        key={opt.value}
                        onClick={() => setDateFilter(opt.value)}
                        className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-[11px] hover:bg-elevated ${
                          dateFilter === opt.value ? 'text-accent' : 'text-text-secondary'
                        }`}
                      >
                        <Check
                          className={`h-3 w-3 shrink-0 ${dateFilter === opt.value ? 'opacity-100' : 'opacity-0'}`}
                        />
                        {opt.label}
                      </button>
                    ))}
                    {/* Divider */}
                    <div className="my-1 border-t border-border" />
                    {/* Tags section (#918). Multi-select and a union: ticking a
                      second tag widens the list to captures carrying either. */}
                    <div className="px-3 py-1 text-[10px] font-medium uppercase tracking-wider text-text-faint">
                      Tags
                    </div>
                    {tagsFailure && <ReadFailed {...tagsFailure} compact className="px-3 py-1.5" />}
                    {filterableTags.length === 0 ? (
                      allTags &&
                      tagUsage && (
                        <div
                          data-testid="capture-list-filter-no-tags"
                          className="px-3 py-1.5 text-[11px] text-text-faint"
                        >
                          No tags in this case
                        </div>
                      )
                    ) : (
                      <div className="max-h-36 overflow-y-auto">
                        {filterableTags.map((tag) => {
                          const active = activeTagFilters.includes(tag.id)
                          return (
                            <button
                              key={tag.id}
                              onClick={() => toggleTagFilter(tag.id)}
                              aria-pressed={active}
                              data-testid={`capture-list-filter-tag-${tag.id}`}
                              className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-[11px] hover:bg-elevated ${
                                active ? 'text-accent' : 'text-text-secondary'
                              }`}
                            >
                              <Check
                                className={`h-3 w-3 shrink-0 ${active ? 'opacity-100' : 'opacity-0'}`}
                              />
                              <span className="truncate">{tag.name}</span>
                            </button>
                          )
                        })}
                      </div>
                    )}
                    {/* Divider */}
                    <div className="my-1 border-t border-border" />
                    {/* Favorites toggle */}
                    <button
                      onClick={() => setFavoritesOnly(!favoritesOnly)}
                      className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-[11px] hover:bg-elevated ${
                        favoritesOnly ? 'text-accent' : 'text-text-secondary'
                      }`}
                    >
                      <Check
                        className={`h-3 w-3 shrink-0 ${favoritesOnly ? 'opacity-100' : 'opacity-0'}`}
                      />
                      Favorites only
                    </button>
                    {/* Searches toggle: only results pages already captured (#44) */}
                    <button
                      onClick={() => setSearchesOnly(!searchesOnly)}
                      aria-pressed={searchesOnly}
                      className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-[11px] hover:bg-elevated ${
                        searchesOnly ? 'text-accent' : 'text-text-secondary'
                      }`}
                    >
                      <Check
                        className={`h-3 w-3 shrink-0 ${searchesOnly ? 'opacity-100' : 'opacity-0'}`}
                      />
                      Searches only
                    </button>
                    {/* Clear all: the same handler as the strip and the empty state,
                      so it clears every narrowing rather than only this menu's. */}
                    {isNarrowed && (
                      <>
                        <div className="my-1 border-t border-border" />
                        <button
                          onClick={() => {
                            clearNarrowing()
                            setShowFilterMenu(false)
                          }}
                          className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[11px] text-danger-fg hover:bg-elevated"
                        >
                          <X className="h-3 w-3 shrink-0" />
                          {CLEAR_NARROWING_LABEL}
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
            </div>
            <ListColumnViewToggle view={view} onChange={onChangeView} groupLabel="Capture view" />
          </>
        }
      >
        {/* Narrowing strip: names every narrowing hiding rows, with one control
            that clears all of them. */}
        {isNarrowed && (
          <div
            data-testid="capture-list-narrowing"
            className="mt-1.5 flex items-center gap-1 rounded-md border border-accent/20 bg-accent-subtle px-2 py-1 text-[11px] text-accent"
          >
            <Crosshair className="h-3 w-3 shrink-0" />
            <span className="truncate">{narrowings.join(' · ')}</span>
            <button
              onClick={clearNarrowing}
              aria-label={CLEAR_NARROWING_LABEL}
              title={CLEAR_NARROWING_LABEL}
              className="ml-auto shrink-0 hover:text-accent"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        )}
      </ListColumnHeader>

      {/* Inline selection bar: rises whenever the visible multi-set is non-empty */}
      {selectionActive && (
        <CaptureSelectionBar
          caseId={caseId}
          selectedIds={visibleSelectedIds}
          allSelected={allVisibleSelected}
          onToggleSelectAll={toggleSelectAll}
          onClear={clearSelection}
          onDeleteSelection={onDeleteSelection}
        />
      )}

      {favoritesFailure && <ReadFailed {...favoritesFailure} compact className="px-3 py-1.5" />}
      {matchesFailure && <ReadFailed {...matchesFailure} compact className="px-3 py-1.5" />}

      {/* Scrollable capture list */}
      {/* Positioned when windowed, so a row that leaves is placed inside this box and clipped by it
          until it is removed. */}
      <div
        ref={containerRef}
        // The empty state is drawn in this box too, and it is no list.
        role={displayedCaptures.length > 0 ? 'list' : undefined}
        data-testid="capture-list-rows"
        onFocus={handleRowsFocus}
        className={`flex flex-1 flex-col gap-[var(--d-listgap)] overflow-y-auto px-2 pb-[18px] pt-[var(--d-listgap)] ${
          windowed ? 'relative' : ''
        }`}
      >
        <AnimatePresence mode="popLayout" initial={firstPaintRef.current}>
          {segments.map((segment) => {
            if (segment.kind === 'gap') {
              return (
                <div
                  key={segment.key}
                  aria-hidden="true"
                  className="shrink-0"
                  style={{ height: segment.height }}
                />
              )
            }
            const i = segment.index
            const cap = displayedCaptures[i]
            const search = searchesOnly ? readSearchPage(cap.url) : null
            return (
              // Without `layout` and `exit` in a long list: both measure or keep rows that the
              // window has already taken out, so there a row leaves at once and jumps to a new
              // place.
              <motion.div
                key={cap.id}
                role="listitem"
                // Only some rows of a long list are drawn, so each one says its place in the whole.
                aria-setsize={windowed ? displayedCaptures.length : undefined}
                aria-posinset={windowed ? i + 1 : undefined}
                data-row-id={cap.id}
                layout={!windowed}
                initial={
                  windowed && listedIdsRef.current.has(cap.id) ? false : presets.listItem.initial
                }
                animate={presets.listItem.animate}
                exit={windowed ? undefined : presets.listItem.exit}
                transition={{
                  ...presets.listItem.transition,
                  delay: firstPaintRef.current && i < STAGGER_VISIBLE_CAP ? i * STAGGER_INTERVAL : 0
                }}
              >
                {/* Inside the animated element, not around it: AnimatePresence
                    reads its direct children for the exit animation, and a menu
                    wrapper between them would take the row's place. */}
                <EntityContextMenu
                  target={buildMenuTarget(cap)}
                  onOpenChange={(open) =>
                    setMenuRowId((current) => (open ? cap.id : current === cap.id ? null : current))
                  }
                >
                  <CaptureItem
                    capture={cap}
                    sharing={sharing}
                    view={view}
                    nowMs={nowMs}
                    isSelected={cap.id === selectedCaptureId}
                    isMultiSelected={selectedCaptureIds.has(cap.id)}
                    showCheckbox={selectionActive}
                    onClick={(e) => handleRowClick(cap.id, e)}
                    onToggleMultiSelect={(e) => handleCheckboxClick(cap.id, e)}
                    isFavorite={favorites.has(cap.id)}
                    onToggleFavorite={favoritesUnread ? undefined : () => toggleFavorite(cap.id)}
                    matchingSelectors={matchesRead.data?.[cap.id]}
                    selectorsReading={matchesRead.isPending}
                    filterSelectorIds={activeSelectorFilters}
                    searchText={search ? `${search.engine} · ${search.words}` : undefined}
                  />
                </EntityContextMenu>
              </motion.div>
            )
          })}
        </AnimatePresence>
        {/* A case with no captures at all gets the first-run guidance whatever is
            typed in the list search: nothing is being hidden, and the narrowed
            copy would both say so falsely and displace the onboarding state. With the
            favorites unread, their filter cannot say that nothing matches. */}
        {displayedCaptures.length === 0 &&
          (!favoritesOnly || favoritesRead.data || captures.length === 0) && (
            <CaptureListEmptyState
              onClearNarrowing={isNarrowed && captures.length > 0 ? clearNarrowing : undefined}
            />
          )}
      </div>

      <ListColumnFooter>
        Showing {displayedCaptures.length} of {captures.length} captures
      </ListColumnFooter>
      <RecaptureWithPersonaDialog
        caseId={caseId}
        captureIds={personaTarget.ids}
        open={personaTarget.open}
        onOpenChange={(open) => setPersonaTarget(({ ids }) => ({ ids, open }))}
      />
    </aside>
  )
}
