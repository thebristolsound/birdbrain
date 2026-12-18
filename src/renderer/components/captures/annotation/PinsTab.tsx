import { useEffect, useRef, useState } from 'react'
import { motion } from 'motion/react'
import { Lock, Search } from 'lucide-react'
import type { AnnotationPin } from '@shared/types'
import { pinColorFor, type RosterHue } from '@shared/memberHues'
import { matchParts } from '@shared/textMatch'
import { formatRelativeTime } from '@renderer/lib/formatRelativeTime'
import { useReduceMotion } from '@renderer/hooks/useReduceMotion'
import { useTimeTick } from '@renderer/hooks/useTimeTick'
import { useAppStore } from '@renderer/stores/appStore'
import { usePinFocusStore } from '@renderer/components/captures/annotation/pinFocusStore'
import { pinsTabRows, type PinsTabRow } from '@renderer/components/captures/annotation/pinsTabModel'
import { KEEPS_KEYS_ATTRIBUTE } from '@renderer/components/captures/annotation/keyboardShortcuts'
import { LayersPanel } from '@renderer/components/captures/annotation/LayersPanel'
import { NOT_VERIFIED, type LayerRow } from '@renderer/components/captures/annotation/memberLayers'
import {
  useLayersStore,
  type AnnotationsTab
} from '@renderer/components/captures/annotation/layersStore'

// The attribute `/` finds the filter field by, from the viewer's keys.
export const PIN_FILTER_ATTRIBUTE = 'data-pins-filter'

// A new pin's row flashes the accent tint and fades over 1.8 seconds.
const NEW_ROW_FADE_S = 1.8

// Another member's pins on the Capture, read-only here (#2546).
export interface MemberPins {
  authorInstallationId: string
  name: string
  hue: RosterHue
  // Whether every row of theirs here verifies under the roster's key for them.
  verified: boolean
  pins: AnnotationPin[]
  deletedPins: number[]
}

interface Props {
  captureId: string
  pins: AnnotationPin[]
  deletedPins: number[]
  // The member hue of the pins' author, whose color each number takes, as on the screenshot.
  hue?: RosterHue
  // Every other member's pins, listed after this installation's under each author's name.
  members?: MemberPins[]
  // This Operator's name in the Case roster, over their own pins when members' are listed too.
  ownName?: string
  // The Layers tab's rows, in a Shared Case only (#2547); without them there is no Layers tab.
  layers?: { rows: LayerRow[]; onSwitch: (installationId: string, hidden: boolean) => void }
  // What the pins are on. An image Exhibit's tab sits beside its editor on the Data screen, where
  // the Capture viewer's tabs are not shown (#2552).
  subject?: 'Capture' | 'image'
}

const TAB_ORDER: AnnotationsTab[] = ['pins', 'layers']

interface PinGroup {
  key: string
  name: string | null
  own: boolean
  verified: boolean
  color: string
  pins: AnnotationPin[]
  rows: PinsTabRow[]
}

const NO_MEMBERS: MemberPins[] = []

// The pins on the Capture with their notes, in number order (#2541). It replaces the legend that
// floated over the screenshot, and works while reading as well as while annotating: a row selects
// its pin on the screenshot and brings it into view.
export function PinsTab({
  captureId,
  pins,
  deletedPins,
  hue,
  members = NO_MEMBERS,
  ownName,
  layers,
  subject = 'Capture'
}: Props) {
  const reduce = useReduceMotion()
  const chosenTab = useLayersStore((s) => s.tab)
  const setTab = useLayersStore((s) => s.setTab)
  const tab: AnnotationsTab = layers ? chosenTab : 'pins'
  const tabs = layers ? TAB_ORDER : TAB_ORDER.slice(0, 1)
  // Open Layers brings the section into view, here or in a panel it just opened.
  const sectionRef = useRef<HTMLElement>(null)
  const openSeq = useLayersStore((s) => s.openSeq)
  const shownSeq = useLayersStore((s) => s.shownSeq)
  const hasLayers = layers !== undefined
  useEffect(() => {
    if (!hasLayers || openSeq === shownSeq) return
    useLayersStore.getState().markShown(openSeq)
    sectionRef.current?.scrollIntoView?.({ block: 'start', behavior: reduce ? 'auto' : 'smooth' })
    sectionRef.current
      ?.querySelector<HTMLElement>('[data-tab="layers"]')
      ?.focus({ preventScroll: true })
  }, [hasLayers, openSeq, shownSeq, reduce])
  const now = useTimeTick(60_000)
  const [query, setQuery] = useState('')
  const selected = usePinFocusStore((s) =>
    s.selected?.captureId === captureId ? s.selected : null
  )
  const choose = usePinFocusStore((s) => s.choose)
  const drop = usePinFocusStore((s) => s.drop)
  // Dropped when the Operator moves to another Capture, and kept when only the layout moves the
  // tab, as docking the details panel does.
  useEffect(
    () => () => {
      if (useAppStore.getState().selectedCaptureId !== captureId) drop(captureId)
    },
    [captureId, drop]
  )
  const color = pinColorFor(hue)

  // Pins that arrive while the tab shows flash once; the ones it opens with do not.
  const allPins = [...pins, ...members.flatMap((m) => m.pins)]
  const ids = allPins.map((p) => p.id).join(' ')
  const [known, setKnown] = useState({ captureId, ids })
  const [flashing, setFlashing] = useState<string[]>([])
  if (known.captureId !== captureId || known.ids !== ids) {
    const before = new Set(known.ids.split(' '))
    const fresh =
      known.captureId === captureId && !reduce
        ? allPins.map((p) => p.id).filter((id) => !before.has(id))
        : []
    setKnown({ captureId, ids })
    setFlashing(known.captureId === captureId ? [...flashing, ...fresh] : [])
  }

  // The selected pin's row scrolls into the list's view.
  const listRef = useRef<HTMLUListElement>(null)
  const firstSelected = selected?.pinIds[0]
  useEffect(() => {
    if (!firstSelected) return
    const row = listRef.current?.querySelector<HTMLElement>(`[data-pin-id="${firstSelected}"]`)
    row?.scrollIntoView?.({ block: 'nearest' })
  }, [firstSelected])

  // This installation's pins, then each member's: two members can each have a pin 1, so each
  // author's pins stand under their name, in their color (#2546).
  const groups: PinGroup[] = [
    {
      key: 'own',
      name: ownName ?? null,
      own: true,
      verified: true,
      color,
      pins,
      rows: pinsTabRows(pins, deletedPins, query)
    },
    ...members.map((m) => ({
      key: m.authorInstallationId,
      name: m.name,
      own: false,
      verified: m.verified,
      color: pinColorFor(m.hue),
      pins: m.pins,
      rows: pinsTabRows(m.pins, m.deletedPins, query)
    }))
  ]
  const grouped = members.some((m) => m.pins.length > 0 || m.deletedPins.length > 0)
  // A group with no row left, as when the filter matches none of its notes, is left out.
  const shownGroups = grouped ? groups.filter((g) => g.rows.length > 0) : groups.slice(0, 1)
  const rowCount = shownGroups.reduce((n, g) => n + g.rows.length, 0)
  const open = (pin: AnnotationPin) => {
    const { activeViewerTab, setActiveViewerTab } = useAppStore.getState()
    if (subject === 'Capture' && activeViewerTab !== 'screenshot') setActiveViewerTab('screenshot')
    choose(captureId, pin.id)
  }

  return (
    <section
      ref={sectionRef}
      data-testid="capture-details-annotations"
      className="border-b border-border [&:last-child]:border-b-0"
    >
      <div
        role="tablist"
        {...{ [KEEPS_KEYS_ATTRIBUTE]: layers ? 'ArrowLeft ArrowRight Space' : undefined }}
        aria-label="Annotations"
        className="flex gap-4 border-b border-border px-5"
        onKeyDown={(e) => {
          if (!layers || (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft')) return
          // Handled here, so the key pages to no other Capture.
          e.preventDefault()
          const at = tabs.indexOf(tab) + (e.key === 'ArrowRight' ? 1 : -1)
          const next = tabs[(at + tabs.length) % tabs.length]
          setTab(next)
          e.currentTarget.querySelector<HTMLElement>(`[data-tab="${next}"]`)?.focus()
        }}
      >
        {tabs.map((key) => {
          const chosen = key === tab
          return (
            <button
              key={key}
              type="button"
              role="tab"
              data-tab={key}
              id={`annotations-tab-${key}-${captureId}`}
              aria-selected={chosen}
              aria-controls={`annotations-panel-${key}-${captureId}`}
              tabIndex={chosen ? 0 : -1}
              onClick={() => setTab(key)}
              className={`relative flex items-center gap-1.5 pt-3 pb-2.5 text-xs ${
                chosen
                  ? 'font-semibold text-text-primary'
                  : 'font-medium text-text-muted hover:text-text-primary'
              }`}
            >
              {key === 'pins' ? 'Pins' : 'Layers'}
              <span className="font-mono text-[10px] font-normal text-text-muted tabular-nums">
                {key === 'pins' ? allPins.length : (layers?.rows.length ?? 0)}
              </span>
              {chosen && (
                // Slides and stretches to the chosen tab.
                <motion.span
                  layoutId={`annotations-tab-underline-${captureId}`}
                  aria-hidden
                  className="absolute inset-x-0 -bottom-px h-0.5 rounded-full bg-text-primary"
                  transition={reduce ? { duration: 0 } : { duration: 0.28, ease: 'easeOut' }}
                />
              )}
            </button>
          )
        })}
      </div>
      {tab === 'layers' && layers && (
        <motion.div
          key="layers"
          role="tabpanel"
          id={`annotations-panel-layers-${captureId}`}
          aria-labelledby={`annotations-tab-layers-${captureId}`}
          initial={reduce ? false : { opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={reduce ? { duration: 0 } : { duration: 0.2 }}
        >
          <LayersPanel rows={layers.rows} onSwitch={layers.onSwitch} />
        </motion.div>
      )}
      {tab === 'pins' && (
        <motion.div
          key="pins"
          role="tabpanel"
          id={`annotations-panel-pins-${captureId}`}
          aria-labelledby={`annotations-tab-pins-${captureId}`}
          initial={reduce ? false : { opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={reduce ? { duration: 0 } : { duration: 0.2 }}
          className="px-5 py-3"
        >
          <label className="flex h-8 items-center gap-2 rounded-md border border-border bg-surface px-2.5 focus-within:border-accent">
            <Search aria-hidden className="h-3.5 w-3.5 shrink-0 text-text-muted" />
            <input
              {...{ [PIN_FILTER_ATTRIBUTE]: '' }}
              data-testid="pins-filter"
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== 'Escape') return
                // One press clears the text, the next gives the keys back to the viewer.
                e.preventDefault()
                if (query) setQuery('')
                else e.currentTarget.blur()
              }}
              aria-label={`Search pins on this ${subject}`}
              placeholder={`Search pins on this ${subject}`}
              className="min-w-0 flex-1 bg-transparent text-xs text-text-primary outline-none placeholder:text-text-faint"
            />
            <kbd className="rounded border border-border px-1 font-mono text-[10px] text-text-muted">
              /
            </kbd>
          </label>

          {allPins.length === 0 && !query.trim() && (
            <div data-testid="pins-tab-empty" className="mt-3">
              <p className="text-xs font-medium text-text-primary">No pins yet</p>
              <p className="mt-0.5 text-[11px] text-text-muted">Drop a pin (P) to add a note.</p>
            </div>
          )}
          {query.trim() && rowCount === 0 && (
            <div data-testid="pins-tab-no-match" className="mt-3">
              <p className="text-xs font-medium break-words text-text-primary">
                {`No pins match “${query.trim()}” here`}
              </p>
              <div className="mt-1.5 -ml-2 flex flex-wrap gap-1">
                <button
                  type="button"
                  data-testid="pins-tab-search-case"
                  onClick={() => useAppStore.getState().openPinSearch(query.trim())}
                  className="rounded-md px-2 py-0.5 text-[11px] text-accent hover:bg-accent-subtle"
                >
                  Search the Case
                </button>
                <button
                  type="button"
                  onClick={() => setQuery('')}
                  className="rounded-md px-2 py-0.5 text-[11px] text-text-muted hover:bg-elevated hover:text-text-primary"
                >
                  Clear search
                </button>
              </div>
            </div>
          )}

          {rowCount > 0 && (
            <ul ref={listRef} className="-mx-2 mt-2 flex flex-col gap-0.5">
              {shownGroups.map((group) => (
                <PinGroupRows
                  key={group.key}
                  group={group}
                  grouped={grouped}
                  query={query}
                  now={now}
                  selectedIds={selected?.pinIds ?? []}
                  flashing={flashing}
                  onFlashEnd={(id) => setFlashing((held) => held.filter((f) => f !== id))}
                  onOpen={open}
                />
              ))}
            </ul>
          )}
        </motion.div>
      )}
    </section>
  )
}

interface GroupProps {
  group: PinGroup
  grouped: boolean
  query: string
  now: number
  selectedIds: string[]
  flashing: string[]
  onFlashEnd: (id: string) => void
  onOpen: (pin: AnnotationPin) => void
}

function PinGroupRows({
  group,
  grouped,
  query,
  now,
  selectedIds,
  flashing,
  onFlashEnd,
  onOpen
}: GroupProps) {
  return (
    <>
      {grouped && (
        <li
          data-testid="pins-tab-group"
          data-own={group.own ? 'true' : undefined}
          className="flex items-center gap-1.5 px-2 pt-2 pb-1"
        >
          <span
            aria-hidden
            className="h-1.5 w-1.5 shrink-0 rounded-full"
            style={{ backgroundColor: group.color }}
          />
          {group.name !== null && (
            <span className="truncate text-xs font-semibold text-text-primary">{group.name}</span>
          )}
          {group.own ? (
            <span className="rounded-full bg-elevated px-1.5 text-[10px] text-text-muted">You</span>
          ) : (
            <span className="flex items-center gap-0.5 rounded-full border border-border px-1.5 text-[10px] text-text-muted">
              <Lock aria-hidden className="h-2.5 w-2.5" />
              Read-only
            </span>
          )}
          {!group.verified && <span className="text-[10px] text-text-muted">{NOT_VERIFIED}</span>}
          <span className="flex-1" />
          <span className="font-mono text-[10px] text-text-muted tabular-nums">
            {group.pins.length}
          </span>
        </li>
      )}
      {group.rows.map((row) => {
        if (row.kind === 'deleted') {
          return (
            <li
              key={`deleted-${group.key}-${row.number}`}
              data-testid="pins-tab-deleted"
              className="py-1 pr-2 pl-[38px] text-[11px] text-text-faint"
            >
              {`Pin ${row.number} deleted. Numbers are never reused.`}
            </li>
          )
        }
        const { pin } = row
        const isSelected = selectedIds.includes(pin.id)
        const when = formatRelativeTime(pin.createdAt, now)
        return (
          <li key={pin.id}>
            <button
              type="button"
              data-testid="pins-tab-row"
              data-pin-id={pin.id}
              aria-current={isSelected ? 'true' : undefined}
              onClick={() => onOpen(pin)}
              className={`relative flex w-full items-start gap-2.5 rounded-md px-2 py-1.5 text-left hover:bg-elevated ${
                isSelected ? 'bg-accent-subtle hover:bg-accent-subtle' : ''
              }`}
            >
              {flashing.includes(pin.id) && (
                <motion.span
                  aria-hidden
                  className="pointer-events-none absolute inset-0 rounded-md bg-accent-subtle"
                  initial={{ opacity: 1 }}
                  animate={{ opacity: 0 }}
                  transition={{ duration: NEW_ROW_FADE_S, ease: 'easeOut' }}
                  onAnimationComplete={() => onFlashEnd(pin.id)}
                />
              )}
              <span
                aria-hidden
                className="relative mt-px grid h-[18px] w-[18px] shrink-0 place-items-center rounded-full font-display text-[9px] font-bold text-white"
                style={{ backgroundColor: group.color }}
              >
                {pin.number}
              </span>
              <span className="relative flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="sr-only">
                  {group.own ? `Pin ${pin.number}: ` : `${group.name}'s pin ${pin.number}: `}
                </span>
                {/* Two lines; the selected pin's whole note, as the legend's open row. */}
                <span
                  data-testid="pins-tab-note"
                  className={`text-xs leading-[1.45] break-words text-text-primary ${
                    isSelected ? '' : 'line-clamp-2'
                  }`}
                >
                  {pin.body ? (
                    matchParts(pin.body, query).map((part, i) =>
                      part.match ? (
                        <strong key={i} className="font-semibold">
                          {part.text}
                        </strong>
                      ) : (
                        <span key={i}>{part.text}</span>
                      )
                    )
                  ) : (
                    <span className="text-text-faint italic">No note</span>
                  )}
                </span>
                <span className="text-[10px] text-text-faint">
                  {group.own ? when : `Note by ${group.name} · ${when}`}
                </span>
              </span>
            </button>
          </li>
        )
      })}
    </>
  )
}
