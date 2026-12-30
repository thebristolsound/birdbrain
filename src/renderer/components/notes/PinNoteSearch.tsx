import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { ArrowDown, ArrowUp, CornerDownLeft, Globe, Image, Search } from 'lucide-react'
import { accelerator } from '@renderer/lib/accelerator'
import { pinNoteSearchQueryOptions } from '@renderer/lib/api/notes'
import { settingsQueryOptions } from '@renderer/lib/api/settings'
import { useAppStore } from '@renderer/stores/appStore'
import { Button, Dialog, DialogContent } from '@renderer/components/ui'
import { choosePin } from '@renderer/components/captures/annotation/openPin'
import { PinNumber } from '@renderer/components/notes/PinNumber'
import {
  groupByCapture,
  pinAuthor,
  resultSummary,
  snippetParts,
  type PinNote
} from '@renderer/components/notes/pinNoteSearchModel'

const LABEL = 'Search pin notes'
const ONLY_PIN_NOTES = 'Only pin notes are searched.'

// Ctrl+F or Ctrl+Shift+F, whatever the key's case: Caps Lock changes it.
const isFindKey = (e: KeyboardEvent) =>
  (e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'f'

// The search over every pin note in the Case (#2548), opened with Ctrl+Shift+F on any screen of
// the Case, and from the Pins tab when its own filter finds nothing.
export function PinNoteSearch({ caseId }: { caseId: string }) {
  const search = useAppStore((s) => s.pinSearch)
  const close = useAppStore((s) => s.closePinSearch)
  const inputRef = useRef<HTMLInputElement>(null)
  // The panel outlives a closing for its exit animation. One opened again by then starts anew, with
  // the text it is handed.
  const [opening, setOpening] = useState(0)
  if (search && search.opening !== opening) setOpening(search.opening)

  // On the way down, so the keys work from a note or a label being typed, and the Case's own
  // search sees that this one took them.
  useEffect(() => {
    // False when another dialog has the keyboard.
    const find = (repeat: boolean): boolean => {
      const { pinSearch, openDialogCount, commandPaletteOpen, openPinSearch } =
        useAppStore.getState()
      if (pinSearch) inputRef.current?.focus()
      else if (openDialogCount > 0 || commandPaletteOpen) return false
      else if (!repeat) openPinSearch()
      return true
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (isFindKey(e) && e.shiftKey && find(e.repeat)) e.preventDefault()
    }
    window.addEventListener('keydown', onKeyDown, true)
    // Pressed inside a stored page or a Wayback page, where this document sees no keys.
    const stopGuest = window.birdbrain.onGuestFindPins(() => find(false))
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      stopGuest()
    }
  }, [])

  // Leaving the Case closes it, or it would be open on the next one.
  useEffect(() => close, [close])

  return (
    <Dialog open={search !== null} onOpenChange={close}>
      <DialogContent
        onClose={close}
        aria-label={LABEL}
        data-testid="pin-note-search"
        className="mt-[112px] flex max-h-[min(600px,calc(100vh-128px))] w-[640px] max-w-[calc(100vw-2rem)] flex-col self-start overflow-hidden rounded-[6px] p-0"
      >
        <PinNoteSearchPanel
          key={opening}
          caseId={caseId}
          opening={opening}
          initialQuery={search?.query ?? ''}
          inputRef={inputRef}
        />
      </DialogContent>
    </Dialog>
  )
}

interface PanelProps {
  caseId: string
  opening: number
  initialQuery: string
  inputRef: React.RefObject<HTMLInputElement | null>
}

function PinNoteSearchPanel({ caseId, opening, initialQuery, inputRef }: PanelProps) {
  const navigate = useNavigate()
  const close = useAppStore((s) => s.closePinSearch)
  const searchWholeCase = useAppStore((s) => s.searchWholeCase)
  const { data: settings } = useQuery(settingsQueryOptions)
  const [query, setQuery] = useState(initialQuery)
  const [active, setActive] = useState(0)
  const listRef = useRef<HTMLDivElement>(null)
  const listId = useId()
  const rowId = (index: number) => `${listId}-${index}`

  const text = query.trim()
  const { data, isError, isPlaceholderData } = useQuery(
    pinNoteSearchQueryOptions(caseId, text, opening)
  )
  // With no text the query is off, and would still hand back the last results.
  const groups = text === '' || isError ? [] : groupByCapture(data ?? [])
  const rows = groups.flatMap((g) => g.rows)
  const current = Math.min(active, rows.length - 1)

  // Ctrl+F is still the Case's own search (the hint on the empty state's action says so). Its field
  // is behind this dialog, so the text goes there and this closes. The panel stays mounted for the
  // exit animation, when the keys are no longer its own.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!isFindKey(e) || e.shiftKey || !useAppStore.getState().pinSearch) return
      e.preventDefault()
      searchWholeCase(text)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [searchWholeCase, text])

  const type = (value: string) => {
    setQuery(value)
    setActive(0)
    if (listRef.current) listRef.current.scrollTop = 0
  }

  const move = (to: number) => {
    const next = Math.max(0, Math.min(to, rows.length - 1))
    setActive(next)
    // jsdom has no layout, so it has no scrollIntoView either.
    document.getElementById(rowId(next))?.scrollIntoView?.({ block: 'nearest' })
  }

  const open = ({ id, caseId: noteCase, pin }: PinNote) => {
    // While the text's own results are still being read, the rows are the last text's.
    if (isPlaceholderData) return
    close()
    if (pin.captureDeleted) {
      useAppStore.getState().setSelectedNoteId(id)
      void navigate({ to: '/cases/$caseId/notes', params: { caseId: noteCase } })
      return
    }
    void navigate({ to: choosePin(pin, id), params: { caseId: noteCase } })
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      if (rows.length > 0) move(current + (e.key === 'ArrowDown' ? 1 : -1))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      if (rows[current]) open(rows[current].note)
    }
  }

  const noMatch =
    text !== '' && !isError && !isPlaceholderData && data !== undefined && rows.length === 0

  return (
    <>
      <div className="flex shrink-0 items-center gap-3 border-b border-border px-4 py-3">
        <Search aria-hidden className="h-4 w-4 shrink-0 text-text-muted" />
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-expanded={rows.length > 0}
          aria-controls={listId}
          aria-activedescendant={rows.length > 0 ? rowId(current) : undefined}
          aria-label={LABEL}
          placeholder={LABEL}
          data-testid="pin-note-search-input"
          value={query}
          onChange={(e) => type(e.target.value)}
          onKeyDown={onKeyDown}
          className="min-w-0 flex-1 bg-transparent text-sm text-text-primary outline-none placeholder:text-text-faint"
        />
        <span className="shrink-0 rounded-full bg-accent-subtle px-2 py-0.5 text-[11px] font-medium text-accent">
          Pin notes
        </span>
        <Key>Esc</Key>
      </div>

      <div
        ref={listRef}
        id={listId}
        role="listbox"
        aria-label="Pin notes"
        className={`min-h-0 overflow-y-auto ${rows.length > 0 ? 'px-1.5 py-2' : ''}`}
      >
        {groups.map((group) => (
          <div
            key={group.captureId}
            role="group"
            aria-label={group.title}
            data-testid="pin-note-search-group"
            className="mb-1 last:mb-0"
          >
            <div className="flex items-center gap-2 px-2 py-1 text-text-muted">
              {group.onImage ? (
                <Image aria-hidden className="h-3.5 w-3.5 shrink-0" />
              ) : (
                <Globe aria-hidden className="h-3.5 w-3.5 shrink-0" />
              )}
              <span className="truncate text-[11px] font-semibold tracking-wide uppercase">
                {group.title}
              </span>
              <span className="min-w-0 truncate font-mono text-[10px]">{group.address}</span>
            </div>
            {group.rows.map(({ note, index }) => (
              <div
                key={note.id}
                id={rowId(index)}
                role="option"
                aria-selected={index === current}
                data-testid="pin-note-search-row"
                data-pin-id={note.id}
                onMouseMove={() => setActive(index)}
                onClick={() => open(note)}
                className={`flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 ${
                  index === current ? 'bg-accent-subtle' : ''
                }`}
              >
                <PinNumber number={note.pin.number} hue={note.pin.authorHue} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13px] text-text-primary">
                    {snippetParts(note.body, text).map((part, i) =>
                      part.match ? (
                        <mark key={i} className="rounded-sm bg-warning-surface text-warning-fg">
                          {part.text}
                        </mark>
                      ) : (
                        <span key={i}>{part.text}</span>
                      )
                    )}
                  </span>
                  {note.pin.captureDeleted && (
                    <span className="mt-0.5 flex items-center gap-2 text-[11px] text-text-muted">
                      Capture deleted. The note is kept.
                      <span className="text-accent">Open note</span>
                    </span>
                  )}
                </span>
                <span className="max-w-[30%] shrink-0 truncate text-[11px] text-text-muted">
                  {pinAuthor(note.pin, settings?.operatorName)}
                </span>
              </div>
            ))}
          </div>
        ))}
      </div>

      {isError && (
        <p role="alert" className="px-4 py-6 text-center text-xs text-text-muted">
          Search could not run
        </p>
      )}
      {noMatch && (
        <div data-testid="pin-note-search-empty" className="px-4 py-9 text-center">
          <Search aria-hidden className="mx-auto h-[18px] w-[18px] text-text-muted" />
          <p className="mt-3 text-sm font-semibold break-words text-text-primary">
            {`No pin notes match “${text}”`}
          </p>
          <p className="mt-1 text-xs text-text-muted">{ONLY_PIN_NOTES}</p>
          <div className="mt-3.5 flex items-center justify-center gap-2">
            <Button variant="outline" className="gap-1.5" onClick={() => searchWholeCase(text)}>
              <Search aria-hidden className="h-3.5 w-3.5" />
              Search the whole case
              <Key>{accelerator('F', { join: ' ' })}</Key>
            </Button>
            <Button
              variant="ghost"
              onClick={() => {
                type('')
                inputRef.current?.focus()
              }}
            >
              Clear
            </Button>
          </div>
        </div>
      )}

      <div className="flex shrink-0 items-center gap-1.5 border-t border-border px-4 py-2 text-[11px] text-text-muted">
        <span role="status" data-testid="pin-note-search-summary">
          {rows.length > 0 ? resultSummary(groups) : noMatch ? 'No results' : ONLY_PIN_NOTES}
        </span>
        <span className="flex-1" />
        <Key>
          <ArrowUp aria-label="Up" className="h-3 w-3" />
        </Key>
        <Key>
          <ArrowDown aria-label="Down" className="h-3 w-3" />
        </Key>
        <span className="mr-2">move</span>
        <Key>
          <CornerDownLeft aria-label="Enter" className="h-3 w-3" />
        </Key>
        <span>open at the pin</span>
      </div>
    </>
  )
}

function Key({ children }: { children: ReactNode }) {
  return (
    <kbd className="inline-flex shrink-0 items-center rounded border border-border-strong bg-surface px-1 py-0.5 font-mono text-[10px] text-text-muted">
      {children}
    </kbd>
  )
}
