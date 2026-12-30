import { useId } from 'react'
import { Star, Check, CopyPlus, RefreshCcw, Clock, FileX, MousePointerBan } from 'lucide-react'
import { MemberCodeChip } from '@renderer/components/sharing/MemberCodeChip'
import { COPY, HUE_CLASSES } from '@renderer/components/sharing/memberModel'
import {
  captureAttribution,
  type CaptureSharing
} from '@renderer/components/sharing/useCaptureSharing'
import type { Capture, Selector } from '@shared/types'
import { useCaptureThumbnail } from '@renderer/hooks/useCaptureThumbnail'
import { getProvenanceColor } from '@renderer/components/captures/getProvenanceColor'
import { withLastVerification } from '@renderer/components/captures/lastVerification'
import { LAUNCHED_PASSIVE_LABEL } from '@renderer/components/captures/captureMethodLabel'
import type { CaptureView } from '@renderer/components/captures/useCaptureView'
import { KEEPS_KEYS_ATTRIBUTE } from '@renderer/components/captures/annotation/keyboardShortcuts'
import {
  formatRelativeTime,
  formatRelativeTimeShort,
  formatCaptureTimestampFull
} from '@renderer/lib/formatRelativeTime'
import logoImg from '@renderer/assets/logo.png'

const CHIP_CLASS =
  'rounded-md border border-border px-1.5 py-px text-[10px] font-medium text-text-faint'

// A 24px target around a smaller glyph, used with a negative margin that gives
// back what it adds. `relative` keeps all of it above the text beside it.
const HIT_AREA_CLASS = 'relative grid h-6 w-6 shrink-0 place-items-center'

const selectorName = (selector: Selector) => selector.label || selector.pattern

interface CaptureItemProps {
  capture: Capture
  isSelected: boolean
  // Which of the two designed row treatments to draw. Both keep the same
  // selection affordances; only the density and the time format differ.
  view?: CaptureView
  // Injected so every row in one render agrees on "now" and the tests can
  // assert an exact string.
  nowMs?: number
  // Modifier-aware (#396): plain click selects, cmd/ctrl toggles the
  // multi-set, shift extends from the anchor. Keyboard Enter/Space reuses it.
  onClick: (e: React.MouseEvent | React.KeyboardEvent) => void
  isFavorite?: boolean
  onToggleFavorite?: (e: React.MouseEvent) => void
  isMultiSelected?: boolean
  onToggleMultiSelect?: (e: React.MouseEvent) => void
  // Sticky mode: once any row is checked, every row's checkbox stays visible.
  showCheckbox?: boolean
  matchingSelectors?: Selector[]
  // The matches are still being read: the row holds a blank chip and not an empty line (#683).
  selectorsReading?: boolean
  // The Selectors the list is filtered by. A row names the one it matches, so
  // the filter's effect shows on the row.
  filterSelectorIds?: string[]
  // The engine and words of a search results page, given only while the list shows searches only.
  searchText?: string
  sharing?: CaptureSharing
}

export function CaptureItem({
  capture,
  isSelected,
  view = 'detailed',
  nowMs,
  onClick,
  isFavorite = false,
  onToggleFavorite,
  isMultiSelected = false,
  onToggleMultiSelect,
  showCheckbox = false,
  matchingSelectors = [],
  selectorsReading = false,
  filterSelectorIds = [],
  searchText,
  sharing
}: CaptureItemProps) {
  const { thumbnail } = useCaptureThumbnail(capture.id)
  const baseId = useId()
  const selectorNamesId = `${baseId}-selectors`
  const citationId = `${baseId}-citation`
  const exclusionId = `${baseId}-exclusion`
  const favoriteId = `${baseId}-favorite`
  const badgeId = `${baseId}-badge`
  const hostnameId = `${baseId}-hostname`
  const timeId = `${baseId}-time`

  let hostname: string
  try {
    hostname = new URL(capture.url).hostname
  } catch {
    hostname = capture.url
  }

  const provenance = getProvenanceColor(capture.lastVerifiedStatus)
  const provenanceTitle = withLastVerification(provenance.label, capture)
  const now = nowMs ?? Date.now()
  const fullTimestamp = `Captured ${formatCaptureTimestampFull(capture.timestamp)}`
  // Main hands the matches newest first, so with no filter the newest shows.
  const shownSelector =
    matchingSelectors.find((selector) => filterSelectorIds.includes(selector.id)) ??
    matchingSelectors[0]
  const otherSelectors = matchingSelectors.filter((selector) => selector !== shownSelector)
  const selectorNames = shownSelector
    ? [shownSelector, ...otherSelectors].map(selectorName).join(', ')
    : ''
  const author = captureAttribution(capture, sharing?.members)
  const excluded = sharing?.exclusions?.has(capture.id) ?? false
  const exclusion = excluded ? (
    <span
      id={exclusionId}
      className="inline-flex items-center gap-1 rounded-full border border-border-strong px-1.5 text-[10px] text-text-muted"
      data-testid="capture-excluded-pill"
    >
      <FileX size={10} />
      {COPY.excludedPill}
    </span>
  ) : null
  // The Exhibit citation as a 16px chip before the title (assessment item 22):
  // `NK-12` in a Shared Case with more than one member, `12` otherwise. Main
  // resolved the string; the row only prints it.
  const citationChip =
    capture.exhibitCitation && author ? (
      <MemberCodeChip
        code={capture.exhibitCitation}
        hue={author.hue}
        size={16}
        title={author.title}
        data-testid="capture-item-citation"
      />
    ) : capture.exhibitCitation ? (
      <span
        data-testid="capture-item-citation"
        title="Exhibit Number"
        className="h-4 shrink-0 rounded border border-border-strong px-1 font-mono text-[10px] leading-[15px] text-text-secondary"
      >
        {capture.exhibitCitation}
      </span>
    ) : null
  // `contents` draws no box: the wrapper only holds the id that describes the title.
  const citation = citationChip && (
    <span id={citationId} className="contents">
      {citationChip}
    </span>
  )

  const rowClass = `group relative w-full cursor-pointer rounded-[4px] border text-left transition-colors ${
    isSelected ? 'border-accent/35' : isMultiSelected ? 'border-accent/20' : 'border-transparent'
  } ${isSelected || isMultiSelected ? 'bg-accent-subtle' : 'hover:bg-elevated'}`

  const checkbox = onToggleMultiSelect && (
    <button
      onClick={(e) => {
        e.stopPropagation()
        onToggleMultiSelect(e)
      }}
      {...{ [KEEPS_KEYS_ATTRIBUTE]: 'Space' }}
      aria-label={isMultiSelected ? 'Deselect capture' : 'Select capture'}
      aria-checked={isMultiSelected}
      role="checkbox"
      data-testid="capture-select-checkbox"
      className={`${HIT_AREA_CLASS} -m-[5px] transition-opacity duration-150 ${
        view === 'detailed' ? '-mt-px self-start' : 'self-center'
      } ${
        isMultiSelected || showCheckbox
          ? 'opacity-100'
          : 'opacity-0 focus-visible:opacity-100 group-hover:opacity-100'
      }`}
    >
      <span
        data-testid="capture-select-glyph"
        className={`flex h-3.5 w-3.5 items-center justify-center rounded-[2px] border ${
          isMultiSelected ? 'border-accent-fill bg-accent-fill' : 'border-control'
        }`}
      >
        {isMultiSelected && <Check className="h-2.5 w-2.5 text-white" strokeWidth={3} />}
      </span>
    </button>
  )

  // The design draws no checkbox at all — selection there is modifier-clicks
  // only. Keeping it is deliberate: multi-select is shipped, e2e-covered
  // behaviour and dropping the control would remove the only pointer-visible
  // way into it.
  const rail = (isMultiSelected || author) && (
    <span
      aria-hidden="true"
      data-testid={isMultiSelected ? 'capture-multiselect-rail' : 'capture-author-rail'}
      className={`absolute left-0 w-0.5 rounded-r-sm ${author ? HUE_CLASSES[author.hue].dot : 'bg-accent'} ${
        view === 'detailed' ? 'bottom-1.5 top-1.5' : 'bottom-[3px] top-[3px]'
      }`}
    />
  )

  function activateOnKey(e: React.KeyboardEvent) {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      onClick(e)
    }
  }

  // The row has no role, because a screen reader may ignore a control inside a button (#685).
  // It is out of the Tab order and still takes the focus from a click or a closing menu.
  const rowProps = {
    tabIndex: -1,
    'data-testid': 'capture-item',
    'data-capture-id': capture.id,
    onClick,
    onMouseDown: (e: React.MouseEvent) => {
      // Shift-click extends the selection range; without this the browser
      // also starts a native text selection across the rows.
      if (e.shiftKey) e.preventDefault()
    },
    onKeyDown: (e: React.KeyboardEvent) => {
      // A key press on a control inside the row bubbles here and belongs to that control.
      if (e.target === e.currentTarget) activateOnKey(e)
    }
  }

  const marked = capture.method === 'duplicate' || capture.method === 'launched-passive'
  const describedBy = [
    citation && citationId,
    exclusion && exclusionId,
    view === 'list' && isFavorite && favoriteId,
    // Each view names these two in the order it draws them.
    ...(view === 'list' ? [marked && badgeId, hostnameId] : [hostnameId, marked && badgeId]),
    timeId,
    view === 'detailed' && shownSelector && selectorNamesId
  ]
    .filter(Boolean)
    .join(' ')
  const title = capture.title || hostname
  // No onClick: a click bubbles to the row, which runs it once with its modifier keys.
  const titleButton = (
    <button
      type="button"
      aria-current={isSelected ? 'true' : undefined}
      aria-describedby={describedBy}
      onKeyDown={activateOnKey}
      className={`min-w-0 flex-1 cursor-pointer text-left text-xs text-text-primary ${
        view === 'list' ? 'font-medium' : 'font-semibold'
      }`}
    >
      <span
        className="block truncate"
        // The narrow List view cuts long words, so the tooltip gives them whole, then the title.
        title={view === 'list' && searchText ? `${searchText}\n${title}` : title}
      >
        {view === 'list' ? (searchText ?? title) : title}
      </span>
    </button>
  )

  if (view === 'list') {
    return (
      <div {...rowProps} className={`${rowClass} flex items-center gap-2 px-2.5 py-[5px]`}>
        {rail}
        {checkbox}
        <span
          aria-hidden="true"
          className={`h-1.5 w-1.5 shrink-0 rounded-full ${provenance.dot}`}
          title={provenanceTitle}
        />
        {citation}
        {exclusion}
        {titleButton}
        {isFavorite && (
          <>
            <Star
              aria-hidden="true"
              className="h-2.5 w-2.5 shrink-0 fill-amber-400 text-amber-600"
            />
            <span id={favoriteId} className="sr-only">
              Favorite
            </span>
          </>
        )}
        {capture.method === 'duplicate' && (
          <span
            data-testid="duplicate-list-badge"
            title="Duplicate of another capture"
            className="shrink-0 leading-none"
          >
            <CopyPlus aria-hidden="true" className="h-2.5 w-2.5 text-text-faint" />
            <span id={badgeId} className="sr-only">
              Duplicate of another capture
            </span>
          </span>
        )}
        {capture.method === 'launched-passive' && (
          <span
            data-testid="passive-list-badge"
            title={LAUNCHED_PASSIVE_LABEL}
            className="shrink-0 leading-none"
          >
            <MousePointerBan aria-hidden="true" className="h-2.5 w-2.5 text-text-faint" />
            <span id={badgeId} className="sr-only">
              {LAUNCHED_PASSIVE_LABEL}
            </span>
          </span>
        )}
        <span
          id={hostnameId}
          className="w-24 shrink-0 truncate text-right text-[10px] text-text-faint"
        >
          {hostname}
        </span>
        <span
          id={timeId}
          title={fullTimestamp}
          className="inline-flex w-[38px] shrink-0 items-center justify-end gap-[3px] text-[10px] tabular-nums text-text-faint"
        >
          <Clock aria-hidden="true" className="h-[9px] w-[9px] shrink-0" />
          {formatRelativeTimeShort(capture.timestamp, now)}
        </span>
      </div>
    )
  }

  return (
    <div
      {...rowProps}
      className={`${rowClass} flex gap-2.5 px-[var(--d-itemx)] py-[var(--d-itemy)]`}
    >
      {rail}
      {checkbox}
      {/* Thumbnail */}
      <div className="relative h-9 w-14 shrink-0 overflow-hidden rounded-[2px] border border-border-strong">
        {thumbnail ? (
          <img src={thumbnail} alt="" className="h-full w-full object-cover object-top" />
        ) : (
          // One neutral token pair for every row, so the tile follows the theme.
          <div
            data-testid="capture-thumb-fallback-tile"
            className="grid h-full w-full place-items-center bg-gradient-to-br from-elevated to-surface"
          >
            <img
              src={logoImg}
              alt=""
              data-testid="capture-thumb-fallback"
              className="h-5 w-5 opacity-[.28] brightness-[1.9] grayscale"
            />
          </div>
        )}
        <span
          aria-hidden="true"
          data-testid="capture-provenance-dot"
          title={provenanceTitle}
          className={`absolute bottom-[3px] right-[3px] h-1.5 w-1.5 rounded-full border border-black/35 ${provenance.dot}`}
        />
      </div>
      {/* Text */}
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-1.5">
          {citation}
          {titleButton}
          {onToggleFavorite && (
            <button
              onClick={(e) => {
                e.stopPropagation()
                onToggleFavorite(e)
              }}
              {...{ [KEEPS_KEYS_ATTRIBUTE]: 'Space' }}
              aria-label={isFavorite ? 'Unfavorite capture' : 'Favorite capture'}
              aria-pressed={isFavorite}
              className={`${HIT_AREA_CLASS} -m-[4.5px] self-center rounded transition-colors hover:bg-elevated/50`}
            >
              <Star
                data-testid="capture-favorite-glyph"
                className={`h-[11px] w-[11px] ${
                  isFavorite ? 'fill-amber-400 text-amber-600' : 'text-text-faint'
                }`}
              />
            </button>
          )}
        </div>
        <div className="mt-[3px] flex min-w-0 items-center gap-1.5">
          <span
            id={hostnameId}
            className="min-w-0 flex-1 truncate text-[11px] leading-[1.5] text-text-muted"
            title={searchText}
          >
            {searchText ?? hostname}
          </span>
          {capture.method === 'background' && (
            <span
              data-testid="recapture-thumb-badge"
              title="Background recapture"
              aria-hidden="true"
              className="shrink-0 leading-none"
            >
              <RefreshCcw className="h-[11px] w-[11px] text-text-faint" />
            </span>
          )}
          {capture.method === 'duplicate' && (
            // Not aria-hidden, unlike the recapture badge above: this marker is
            // what keeps a byte copy from reading as a second sighting, so it
            // must reach the accessibility tree too.
            <span
              data-testid="duplicate-thumb-badge"
              title="Duplicate of another capture"
              className="shrink-0 leading-none"
            >
              <CopyPlus aria-hidden="true" className="h-[11px] w-[11px] text-text-faint" />
              <span id={badgeId} className="sr-only">
                Duplicate of another capture
              </span>
            </span>
          )}
          {capture.method === 'launched-passive' && (
            // Reaches the accessibility tree for the duplicate badge's reason: nobody clicked to
            // take this Capture, so it must not read as an ordinary one.
            <span
              data-testid="passive-thumb-badge"
              title={LAUNCHED_PASSIVE_LABEL}
              className="shrink-0 leading-none"
            >
              <MousePointerBan aria-hidden="true" className="h-[11px] w-[11px] text-text-faint" />
              <span id={badgeId} className="sr-only">
                {LAUNCHED_PASSIVE_LABEL}
              </span>
            </span>
          )}
          <span id={timeId} className="shrink-0 text-[10px] text-text-faint" title={fullTimestamp}>
            {formatRelativeTime(capture.timestamp, now)}
          </span>
        </div>
        {/* Always drawn and never wrapped, so every row is the same height: the
            invisible strut takes its height from the same box as a real chip. */}
        <div
          data-testid="capture-item-chip-line"
          aria-busy={selectorsReading}
          className="mt-1.5 flex min-w-0 gap-1 overflow-hidden whitespace-nowrap"
        >
          {exclusion}
          {shownSelector && (
            <div
              data-testid="capture-item-selector-chip"
              className={`flex min-w-0 gap-1 ${CHIP_CLASS}`}
              title={selectorNames}
              aria-describedby={selectorNamesId}
            >
              <span data-testid="capture-item-selector-name" className="truncate">
                {selectorName(shownSelector)}
              </span>
              {otherSelectors.length > 0 && (
                <span data-testid="capture-item-selector-more" className="shrink-0">
                  +{otherSelectors.length}
                </span>
              )}
            </div>
          )}
          {/* Hidden from sight only: it describes the title, so a screen reader
              reads it with the title. */}
          {shownSelector && (
            <span id={selectorNamesId} className="sr-only">
              Matching Selectors: {selectorNames}
            </span>
          )}
          {!shownSelector && (
            <span
              aria-hidden="true"
              data-testid="capture-item-chip-strut"
              // The blank chip fades in after 300ms, so a read of ordinary speed shows none.
              className={`${
                selectorsReading ? 'animate-[map-fade_150ms_300ms_backwards]' : 'invisible'
              } ${CHIP_CLASS}`}
            >
              {'\u00a0'}
            </span>
          )}
        </div>
      </div>
    </div>
  )
}
