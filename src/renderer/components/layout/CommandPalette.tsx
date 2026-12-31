import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useNavigate, useParams } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { AnimatePresence, motion } from 'motion/react'
import { AppWindow, Search, Plus, Clock, Compass, MessageSquareWarning, Users } from 'lucide-react'
import { useAppStore } from '@renderer/stores/appStore'
import { casesQueryOptions } from '@renderer/lib/api/cases'
import { captureCountsQueryOptions } from '@renderer/lib/api/captures'
import { sharingAvailableQueryOptions } from '@renderer/lib/api/sharing'
import { formatRelativeTimeShort } from '@renderer/lib/formatRelativeTime'
import { shareActionLabel } from '@renderer/components/sharing/memberModel'
import { presets } from '@renderer/lib/motion'
import {
  ReadFailed,
  UnreadValue,
  failedRead,
  trapTab,
  useModalFocus
} from '@renderer/components/ui'
import { startTour } from '@renderer/components/onboarding/startTour'
import { useTimeTick } from '@renderer/hooks/useTimeTick'

export function CommandPalette() {
  const open = useAppStore((s) => s.commandPaletteOpen)
  const setOpen = useAppStore((s) => s.setCommandPaletteOpen)
  const openStartDialog = useAppStore((s) => s.openStartDialog)
  const now = useTimeTick(60_000)
  const navigate = useNavigate()
  const params = useParams({ strict: false }) as Record<string, string | undefined>
  const activeCaseId = params.caseId

  const [query, setQuery] = useState('')
  const [selectedIndex, setSelectedIndex] = useState(0)
  const panelRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  // Set when an arrow key moves the highlight and read once by the effect that scrolls the list.
  // The pointer also moves the highlight, but the row under it is already on screen.
  const scrollToHighlight = useRef(false)
  // Set while an arrow key or the typed name holds the highlight and the pointer has neither moved
  // nor wheeled since. Chromium fires mouseenter on the row that an arrow-key scroll or a shorter
  // list slides under a resting pointer, and that row must not take the highlight from the keys.
  const keyHoldsHighlight = useRef(false)

  const casesRead = useQuery(casesQueryOptions)
  const cases = casesRead.data ?? []
  const casesFailure = failedRead(['cases', casesRead])
  const { data: captureCounts } = useQuery(captureCountsQueryOptions)
  const { data: sharingAvailable } = useQuery(sharingAvailableQueryOptions)

  // The open Case's sharing row (docs/design-handoff/2026-10-28-share-a-case/,
  // frame D): absent on the dashboard and the wizard, where no Case is open,
  // and where sharing is unavailable.
  const activeCase = cases.find((c) => c.id === activeCaseId)
  const shareRow =
    activeCaseId !== undefined && sharingAvailable === true
      ? {
          caseId: activeCaseId,
          label: shareActionLabel(Boolean(activeCase?.sharedAt)),
          caseName: activeCase?.name ?? ''
        }
      : null

  const filtered = cases.filter((c) => c.name.toLowerCase().includes(query.toLowerCase()))

  // The dialog primitive's focus half: the input takes focus as the first
  // control inside, and closing hands focus back to whatever opened the
  // palette. Escape stays with useCommandPalette, which owns the Ctrl+K toggle.
  const openerRef = useModalFocus(open, panelRef)

  function launchBrowserFor(caseId: string) {
    // The dialog records whatever holds focus as its opener, and the row is about to unmount:
    // hand it the palette's.
    openerRef.current?.focus()
    setOpen(false)
    openStartDialog(caseId)
  }

  // The rows under the Case list, in display order. They share the list's
  // highlight, so ArrowDown walks past the last Case into them and Enter runs
  // the highlighted one; a click or Tab reaches them as before.
  const actions: PaletteAction[] = [
    {
      key: 'new',
      icon: <Plus className="h-4 w-4 shrink-0 text-text-faint" />,
      label: 'Create new case',
      run: () => {
        navigate({ to: '/cases/new' })
        setOpen(false)
      }
    },
    ...(shareRow
      ? [
          {
            key: 'share',
            testId: 'palette-share-case',
            icon: <Users className="h-4 w-4 shrink-0 text-text-faint" />,
            label: shareRow.label,
            trailing: shareRow.caseName,
            run: () => {
              navigate({ to: '/cases/$caseId/settings', params: { caseId: shareRow.caseId } })
              setOpen(false)
            }
          }
        ]
      : []),
    // The start dialog launches into the open Case, so the row needs one, as sharing does.
    ...(activeCaseId !== undefined
      ? [
          {
            key: 'launch',
            testId: 'palette-launch-browser',
            icon: <AppWindow className="h-4 w-4 shrink-0 text-text-faint" />,
            label: 'Launch browser',
            run: () => launchBrowserFor(activeCaseId)
          }
        ]
      : []),
    {
      key: 'join',
      testId: 'palette-join-shared-case',
      icon: <Users className="h-4 w-4 shrink-0 text-text-faint" />,
      label: 'Join a shared Case…',
      run: () => {
        navigate({ to: '/cases/new', search: { join: true } })
        setOpen(false)
      }
    },
    {
      key: 'tour',
      testId: 'palette-replay-tour',
      icon: <Compass className="h-4 w-4 shrink-0 text-text-faint" />,
      label: 'Replay walkthrough',
      run: () => {
        // The tour records whatever holds focus as its opener, and this row
        // is about to unmount: hand it the palette's.
        openerRef.current?.focus()
        setOpen(false)
        startTour('intro')
      }
    },
    {
      key: 'report',
      icon: <MessageSquareWarning className="h-4 w-4 shrink-0 text-text-faint" />,
      label: 'Report a problem',
      run: () => {
        window.dispatchEvent(new CustomEvent('birdbrain:report', { detail: {} }))
        setOpen(false)
      }
    }
  ]
  const rowCount = filtered.length + actions.length

  // Reset state when palette opens. In a layout effect, so that the last search is gone
  // before a key can reach the input, which useModalFocus focuses in the same commit.
  useLayoutEffect(() => {
    if (open) {
      setQuery('')
      setSelectedIndex(0)
      // The component stays mounted while closed, so the keys of the last opening linger.
      keyHoldsHighlight.current = false
    }
  }, [open])

  // Clamp selectedIndex when the rows change
  useEffect(() => {
    setSelectedIndex((i) => Math.min(i, rowCount - 1))
  }, [rowCount])

  // The action rows sit outside the scrolling list, so only a Case row has a match here.
  useEffect(() => {
    if (!scrollToHighlight.current) return
    scrollToHighlight.current = false
    // jsdom has no layout, so it has no scrollIntoView either.
    listRef.current
      ?.querySelector(`[data-case-index="${selectedIndex}"]`)
      ?.scrollIntoView?.({ block: 'nearest' })
  }, [selectedIndex])

  function selectCase(caseId: string) {
    navigate({ to: '/cases/$caseId/captures', params: { caseId } })
    setOpen(false)
  }

  // A move that leaves the highlight where it is would leave the flag set for the next hover.
  function moveHighlight(next: number) {
    if (next === selectedIndex) return
    scrollToHighlight.current = true
    keyHoldsHighlight.current = true
    setSelectedIndex(next)
  }

  function rowPointerHandlers(index: number) {
    return {
      onMouseEnter: () => {
        if (!keyHoldsHighlight.current) setSelectedIndex(index)
      },
      onMouseMove: () => {
        keyHoldsHighlight.current = false
        setSelectedIndex(index)
      }
    }
  }

  function handleKeyDown(e: React.KeyboardEvent) {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      moveHighlight(Math.min(selectedIndex + 1, rowCount - 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      moveHighlight(Math.max(selectedIndex - 1, 0))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const target = filtered[selectedIndex]
      if (target) selectCase(target.id)
      else actions[selectedIndex - filtered.length]?.run()
    }
  }

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          className="fixed inset-0 z-50 flex justify-center bg-black/50"
          style={{ paddingTop: '20vh' }}
          onClick={() => setOpen(false)}
          {...presets.overlay}
        >
          <motion.div
            // No title element to point aria-labelledby at, so the name is a
            // literal, as in WelcomeCard and NoteSelectionPopover. The role is
            // kept for the whole exit animation like ui/dialog.tsx: nothing
            // queries [role="dialog"] any more, and Escape guards read
            // `commandPaletteOpen`, which setOpen(false) flips first (#686).
            role="dialog"
            aria-modal="true"
            aria-label="Command palette"
            // Focusable for the same reason as the dialog primitive's content:
            // a fallback landing when nothing inside can take focus.
            tabIndex={-1}
            ref={panelRef}
            className="h-fit w-full max-w-lg rounded-xl neu-overlay"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => trapTab(e, panelRef.current)}
            {...presets.modal}
          >
            {/* Search input */}
            <div className="flex items-center gap-3 border-b border-border px-4 py-3">
              <Search className="h-4 w-4 shrink-0 text-text-faint" />
              <input
                ref={inputRef}
                type="text"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value)
                  setSelectedIndex(0)
                  keyHoldsHighlight.current = true
                  // The highlight goes back to the first row, so the list goes back to the top.
                  if (listRef.current) listRef.current.scrollTop = 0
                }}
                onKeyDown={handleKeyDown}
                placeholder="Switch case..."
                className="min-w-0 flex-1 bg-transparent text-sm text-text-primary placeholder:text-text-faint outline-none"
              />
              <span className="rounded border border-border-strong bg-surface px-1.5 py-0.5 font-mono text-[10px] text-text-faint">
                ESC
              </span>
            </div>

            {/* Case list */}
            <div
              ref={listRef}
              data-testid="palette-case-list"
              className="max-h-72 overflow-y-auto py-1"
              // A wheel or trackpad scroll is the pointer's, so the row it slides under the
              // pointer takes the highlight again, as before the arrow keys scrolled.
              onWheel={() => (keyHoldsHighlight.current = false)}
            >
              {casesFailure ? (
                <ReadFailed
                  {...casesFailure}
                  onRetry={() => {
                    // The button unmounts with the failure; focus stays in the palette.
                    inputRef.current?.focus()
                    casesFailure.onRetry()
                  }}
                />
              ) : !casesRead.data ? null : filtered.length === 0 ? (
                <div className="px-4 py-8 text-center text-sm text-text-faint">
                  No cases match &ldquo;{query}&rdquo;
                </div>
              ) : (
                filtered.map((c, i) => {
                  const isActive = c.id === activeCaseId
                  const isSelected = i === selectedIndex
                  const count = captureCounts && (captureCounts[c.id] ?? 0)
                  return (
                    <button
                      key={c.id}
                      data-case-index={i}
                      className={[
                        'flex w-full items-center gap-3 px-4 py-2.5 text-left transition-colors',
                        isSelected
                          ? 'bg-accent-subtle text-text-primary'
                          : 'text-text-secondary hover:bg-elevated'
                      ].join(' ')}
                      {...rowPointerHandlers(i)}
                      onClick={() => selectCase(c.id)}
                    >
                      <div className="flex h-4 w-4 shrink-0 items-center justify-center">
                        {isActive ? (
                          <span className="h-2 w-2 rounded-full bg-accent" />
                        ) : (
                          <span className="h-2 w-2 rounded-full border border-border-strong" />
                        )}
                      </div>
                      <span className="min-w-0 flex-1 truncate text-sm font-medium">{c.name}</span>
                      <div className="flex shrink-0 items-center gap-2 text-xs text-text-faint">
                        <span>
                          {count ?? <UnreadValue />} {count === 1 ? 'capture' : 'captures'}
                        </span>
                        <span className="flex items-center gap-1">
                          <Clock className="h-3 w-3" />
                          {formatRelativeTimeShort(c.createdAt, now)}
                        </span>
                      </div>
                    </button>
                  )
                })
              )}
            </div>

            {/* Actions under the Case list */}
            <div className="border-t border-border py-1">
              {actions.map((action, j) => {
                const index = filtered.length + j
                const isSelected = index === selectedIndex
                return (
                  <button
                    key={action.key}
                    data-testid={action.testId}
                    className={[
                      'flex w-full items-center gap-3 px-4 py-2.5 text-left transition-colors',
                      isSelected
                        ? 'bg-accent-subtle text-text-primary'
                        : 'text-text-secondary hover:bg-elevated'
                    ].join(' ')}
                    {...rowPointerHandlers(index)}
                    onClick={action.run}
                  >
                    {action.icon}
                    <span className="min-w-0 flex-1 truncate text-sm">{action.label}</span>
                    {action.trailing !== undefined && (
                      <span className="max-w-[40%] shrink-0 truncate text-xs text-text-faint">
                        {action.trailing}
                      </span>
                    )}
                  </button>
                )
              })}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}

type PaletteAction = {
  key: string
  testId?: string
  icon: ReactNode
  label: string
  trailing?: string
  run: () => void
}
