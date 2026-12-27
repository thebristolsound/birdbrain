import { useQuery } from '@tanstack/react-query'
import { ChevronLeft, Star, ExternalLink, Tag as TagIcon, StickyNote } from 'lucide-react'
import type { Capture } from '@shared/types'
import { notesQueryOptions } from '@renderer/lib/api/notes'
import { tagsForCaptureQueryOptions } from '@renderer/lib/api/tags'
import { useFavorites } from '@renderer/hooks/useFavorites'

interface Props {
  capture: Capture
  caseId: string
  forced: boolean
  onExpand: () => void
  onOpenExternal: () => void
}

// The rail has no room for the reason and a Retry. Both buttons open the details, which show them.
function countTitle(count: number | undefined, noun: string, failed: boolean): string {
  if (count !== undefined) return `${count} ${noun}`
  return failed ? `Failed to load ${noun}` : `Loading ${noun}`
}

export function CaptureDetailsRail({ capture, caseId, forced, onExpand, onOpenExternal }: Props) {
  const tagsRead = useQuery(tagsForCaptureQueryOptions(capture.id))
  const notesRead = useQuery(notesQueryOptions(caseId))
  const { favorites, favoritesUnread, toggleFavorite } = useFavorites(caseId)
  const isFavorite = favorites.has(capture.id)
  // A pin's Note shows on its pin, in the Annotations section, not here (#2540).
  const noteCount = notesRead.data?.filter((n) => n.captureId === capture.id && !n.pin).length
  const tagCount = tagsRead.data?.length

  // When the viewport forces the collapse there's no room for a docked panel,
  // but custody/tags/notes must stay reachable — onExpand then opens the
  // details as an overlay instead of re-docking. Wayback is not among them: it
  // is a viewer tab now, and the overlay is dropped while it is up.
  const expandTitle = forced ? 'Show details' : 'Expand details'

  return (
    <div className="flex h-full w-10 flex-col items-center gap-1 py-2">
      <button
        onClick={onExpand}
        title={expandTitle}
        data-testid="capture-details-rail-expand"
        className="flex h-7 w-7 items-center justify-center rounded-md text-text-muted hover:bg-elevated hover:text-text-secondary"
      >
        <ChevronLeft className="h-4 w-4" />
      </button>
      <button
        // aria-disabled rather than disabled, so Tab reaches the reason in the title.
        aria-disabled={!!favoritesUnread}
        onClick={() => {
          if (!favoritesUnread) toggleFavorite(capture.id)
        }}
        title={
          favoritesUnread
            ? favoritesUnread === 'failed'
              ? 'Failed to load favorites'
              : 'Loading favorites'
            : isFavorite
              ? 'Unfavorite'
              : 'Favorite'
        }
        className="flex h-7 w-7 items-center justify-center rounded-md hover:bg-elevated aria-disabled:opacity-50"
      >
        <Star
          className={`h-3.5 w-3.5 ${
            isFavorite ? 'fill-amber-400 text-amber-600' : 'text-text-muted'
          }`}
        />
      </button>
      <button
        onClick={onOpenExternal}
        title="Open URL"
        className="flex h-7 w-7 items-center justify-center rounded-md text-text-muted hover:bg-elevated hover:text-text-secondary"
      >
        <ExternalLink className="h-3.5 w-3.5" />
      </button>
      <button
        onClick={onExpand}
        title={countTitle(tagCount, 'tags', tagsRead.isError)}
        className="relative flex h-7 w-7 items-center justify-center rounded-md text-text-muted hover:bg-elevated hover:text-text-secondary"
      >
        <TagIcon className="h-3.5 w-3.5" />
        {!!tagCount && (
          <span className="absolute -right-0.5 -top-0.5 rounded-full bg-accent-subtle px-1 text-[9px] font-semibold leading-none text-accent">
            {tagCount}
          </span>
        )}
      </button>
      <button
        onClick={onExpand}
        title={countTitle(noteCount, 'notes', notesRead.isError)}
        className="relative flex h-7 w-7 items-center justify-center rounded-md text-text-muted hover:bg-elevated hover:text-text-secondary"
      >
        <StickyNote className="h-3.5 w-3.5" />
        {!!noteCount && (
          <span className="absolute -right-0.5 -top-0.5 rounded-full bg-accent-subtle px-1 text-[9px] font-semibold leading-none text-accent">
            {noteCount}
          </span>
        )}
      </button>
    </div>
  )
}
