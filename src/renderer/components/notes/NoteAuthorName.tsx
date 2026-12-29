import type { NoteAuthor } from '@shared/types'
import { UNKNOWN_MEMBER } from '@renderer/components/captures/annotation/memberLayers'
import { HUE_CLASSES } from '@renderer/components/sharing/memberModel'
import { cn } from '@renderer/lib/utils'

/** The member who wrote a note of another installation, beside the dot of their color. */
export function NoteAuthorName({ author }: { author: NoteAuthor }) {
  return (
    <span
      data-testid="note-author"
      className="inline-flex min-w-0 items-center gap-1 font-semibold text-text-secondary"
    >
      <span
        aria-hidden="true"
        className={cn('h-1.5 w-1.5 shrink-0 rounded-full', HUE_CLASSES[author.hue].dot)}
      />
      <span className="truncate">{author.name ?? UNKNOWN_MEMBER}</span>
    </span>
  )
}
