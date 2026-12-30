import { useRef, useState, type MouseEvent } from 'react'
import { useQuery } from '@tanstack/react-query'
import { X } from 'lucide-react'
import type { RemoveTagFromNoteResult } from '@shared/ipc'
import type { Note, NoteTag, Tag } from '@shared/types'
import { tagsQueryOptions, useTagsMutations } from '@renderer/lib/api/tags'
import { notify } from '@renderer/lib/notify'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
  ReadFailed,
  Tooltip,
  failedRead
} from '@renderer/components/ui'
import type { MentionResolver } from '@renderer/components/notes/mention/useMentionSources'
import {
  NOT_SAVED,
  appliedBy,
  removalNotice,
  typedTag,
  whatIsGone
} from '@renderer/components/notes/noteTagModel'
import { MemberCodeChip } from '@renderer/components/sharing/MemberCodeChip'
import { DEFAULT_TAG_COLOR } from '@renderer/components/tags/tagColors'

interface NoteTagRowProps {
  note: Note
  /** Undefined until the note's tags are read. */
  tags: NoteTag[] | undefined
  resolve: MentionResolver
  onOpenTag: (tagId: string) => void
}

/** The tags of the open note, each with its remove mark, and the control that adds one (#2284). */
export function NoteTagRow({ note, tags, resolve, onOpenTag }: NoteTagRowProps) {
  // Each failure is reported here, by the tag's name.
  const { applyToNote, removeFromNote, restoreToNote } = useTagsMutations(note.caseId, {
    toast: false
  })
  const addRef = useRef<HTMLButtonElement>(null)
  const linkedId = note.captureId ?? note.anchor?.captureId
  const linkedCapture = linkedId ? resolve('capture', linkedId).label : null

  function notWritten(title: string, cause: unknown) {
    const gone = whatIsGone(cause)
    if (gone) notify.info(title, { description: gone })
    else notify.error(title, { description: NOT_SAVED, code: 'mutation.failed', cause })
  }

  async function add(params: { tagId: string } | { name: string }, name: string) {
    try {
      await applyToNote.mutateAsync({ noteId: note.id, ...params })
      return true
    } catch (err) {
      notWritten(`${name} was not added`, err)
      return false
    }
  }

  // Runs from the notice, which can outlast this screen.
  async function putBack(tag: Tag) {
    try {
      await restoreToNote.mutateAsync({ noteId: note.id, tagId: tag.id })
    } catch (err) {
      notWritten(`${tag.name} was not put back on the Note`, err)
    }
  }

  async function remove(tag: Tag, button: HTMLElement) {
    let result: RemoveTagFromNoteResult
    try {
      result = await removeFromNote.mutateAsync({ noteId: note.id, tagId: tag.id })
    } catch (err) {
      notWritten(`${tag.name} was not removed`, err)
      return
    }
    const { tone, title, description } = removalNotice(
      tag.name,
      result,
      linkedCapture ?? 'Its Capture'
    )
    notify[tone](title, {
      description,
      wrap: true,
      // The same words can be about two Notes, and each Undo is for its own.
      key: `${note.id}:${tag.id}`,
      action: result.removed ? { label: 'Undo', onClick: () => void putBack(tag) } : undefined
    })
    // The mark goes with the application, and the keyboard focus would go with it.
    if (document.activeElement === button) addRef.current?.focus()
  }

  return (
    <div className="mt-2 flex flex-wrap items-center gap-1.5">
      {tags && tags.length > 0 ? (
        <ul aria-label="Note tags" data-testid="note-tags" className="contents">
          {tags.map((tag) => (
            <li key={tag.id} className="flex min-w-0 max-w-full">
              <NoteTagPill
                tag={tag}
                onOpen={() => onOpenTag(tag.id)}
                onRemove={(button) => remove(tag, button)}
              />
            </li>
          ))}
        </ul>
      ) : null}
      <Popover>
        <PopoverTrigger asChild>
          <button
            ref={addRef}
            type="button"
            data-testid="note-tag-add"
            aria-label="Add a tag to this note"
            className="inline-flex h-[22px] items-center rounded-full border border-dashed border-border-strong px-[9px] text-[11px] text-text-muted hover:bg-elevated hover:text-text-primary data-[state=open]:text-text-primary"
          >
            + Tag
          </button>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          sideOffset={6}
          collisionPadding={8}
          aria-label="Add a tag"
          className="w-64 py-1"
        >
          <NoteTagPicker tags={tags} linkedCapture={linkedCapture} onAdd={add} />
        </PopoverContent>
      </Popover>
    </div>
  )
}

interface NoteTagPillProps {
  tag: NoteTag
  onOpen: () => void
  onRemove: (button: HTMLElement) => Promise<void>
}

function NoteTagPill({ tag, onOpen, onRemove }: NoteTagPillProps) {
  const removing = useRef(false)
  const applied = appliedBy(tag)

  async function handleRemove(e: MouseEvent<HTMLButtonElement>) {
    if (removing.current) return
    removing.current = true
    await onRemove(e.currentTarget)
    removing.current = false
  }

  const open = (
    <button
      type="button"
      onClick={onOpen}
      title={applied ? undefined : tag.name}
      aria-description={applied ?? undefined}
      className={`inline-flex h-full min-w-0 items-center gap-1.5 rounded-full pl-[9px] ${tag.own ? 'pr-1' : 'pr-[9px]'}`}
    >
      <span
        aria-hidden="true"
        className="h-1.5 w-1.5 shrink-0 rounded-full"
        style={{ backgroundColor: tag.color || DEFAULT_TAG_COLOR }}
      />
      <span className="truncate">{tag.name}</span>
      {tag.others.map((member, i) => (
        <span key={i} aria-hidden="true" className="flex shrink-0">
          <MemberCodeChip size={14} code={member.code ?? '?'} hue={member.hue} />
        </span>
      ))}
    </button>
  )

  return (
    <span className="group inline-flex h-[22px] min-w-0 max-w-[320px] items-center rounded-full border border-border-strong bg-card text-[11px] font-medium text-text-secondary hover:bg-elevated hover:text-text-primary">
      {applied ? (
        <Tooltip
          content={
            <>
              <span className="block font-semibold">{tag.name}</span>
              {applied}
            </>
          }
        >
          {open}
        </Tooltip>
      ) : (
        open
      )}
      {tag.own ? (
        <button
          type="button"
          onClick={(e) => void handleRemove(e)}
          aria-label={applied ? `Remove your application of ${tag.name}` : `Remove tag ${tag.name}`}
          // Its space is kept at rest, so showing it moves nothing.
          className="mr-1 grid h-4 w-4 shrink-0 place-items-center rounded-full text-text-muted opacity-0 hover:bg-surface hover:text-text-primary focus-visible:opacity-100 group-hover:opacity-100"
        >
          <X aria-hidden="true" className="h-2.5 w-2.5" strokeWidth={3} />
        </button>
      ) : null}
    </span>
  )
}

interface NoteTagPickerProps {
  tags: NoteTag[] | undefined
  linkedCapture: string | null
  onAdd: (params: { tagId: string } | { name: string }, name: string) => Promise<boolean>
}

function NoteTagPicker({ tags, linkedCapture, onAdd }: NoteTagPickerProps) {
  const allTags = useQuery(tagsQueryOptions)
  const failure = failedRead(['tags', allTags])
  const [typed, setTyped] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)
  const adding = useRef(false)

  // Which tags are left to add takes both lists, so nothing is offered until both are read. A tag
  // that only another member applied is left to add: this Operator can apply it too.
  const isRead = allTags.data !== undefined && tags !== undefined
  const applied = (tags ?? []).filter((tag) => tag.own)
  const listed = isRead
    ? allTags.data.filter((tag) => !applied.some((own) => own.id === tag.id))
    : []
  const name = typed.trim()
  const shown = listed.filter((tag) => tag.name.toLowerCase().includes(name.toLowerCase()))
  const entry = isRead ? typedTag(typed, listed, applied) : { do: 'nothing' as const }
  const isNew = entry.do === 'apply' && 'name' in entry.params

  async function submit(params: { tagId: string } | { name: string }, tagName: string) {
    if (adding.current) return
    adding.current = true
    const done = await onAdd(params, tagName)
    adding.current = false
    if (!done) return
    setTyped('')
    // The row that was pressed leaves the list, and the focus would go with it.
    inputRef.current?.focus()
  }

  const empty = !isRead || shown.length > 0 || isNew ? null : 'No more tags to add.'

  return (
    <>
      <form
        className="border-b border-border px-3 py-2"
        onSubmit={(e) => {
          e.preventDefault()
          if (entry.do === 'apply') void submit(entry.params, name)
        }}
      >
        <input
          ref={inputRef}
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          aria-label="Tag name"
          placeholder="Find or create a tag"
          className="w-full bg-transparent text-xs text-text-primary placeholder:text-text-faint focus:outline-none"
        />
      </form>
      <div className="max-h-48 overflow-y-auto py-1">
        {failure ? <ReadFailed {...failure} compact className="px-3 py-2" /> : null}
        {shown.map((tag) => (
          <button
            key={tag.id}
            type="button"
            data-testid="note-tag-option"
            onClick={() => void submit({ tagId: tag.id }, tag.name)}
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-text-secondary hover:bg-elevated"
          >
            <span
              aria-hidden="true"
              className="h-2 w-2 shrink-0 rounded-full"
              style={{ backgroundColor: tag.color || DEFAULT_TAG_COLOR }}
            />
            <span className="min-w-0 truncate">{tag.name}</span>
          </button>
        ))}
        {isNew && !listed.some((tag) => tag.name.toLowerCase() === name.toLowerCase()) ? (
          <button
            type="button"
            data-testid="note-tag-create"
            onClick={() => void submit({ name }, name)}
            className="flex w-full px-3 py-1.5 text-left text-xs text-accent hover:bg-elevated"
          >
            <span className="min-w-0 truncate">Create ‘{name}’</span>
          </button>
        ) : null}
        {entry.do === 'refuse' ? (
          <p className="px-3 py-1.5 text-[11px] text-text-faint">
            {entry.tag.name} is already on this Note.
          </p>
        ) : empty ? (
          <p className="px-3 py-1.5 text-[11px] text-text-faint">{empty}</p>
        ) : null}
      </div>
      {linkedCapture ? (
        <p className="border-t border-border px-3 py-2 text-[11px] text-text-faint">
          {linkedCapture} gets the tag too.
        </p>
      ) : null}
    </>
  )
}
