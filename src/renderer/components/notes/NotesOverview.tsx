import { useState, useEffect, useRef, useMemo } from 'react'
import { useParams } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { motion } from 'motion/react'
import { useReduceMotion } from '@renderer/hooks/useReduceMotion'
import { useTimeTick } from '@renderer/hooks/useTimeTick'
import { DropdownMenu } from 'radix-ui'
import { Group, Panel, Separator } from 'react-resizable-panels'
import { Plus, StickyNote, ArrowUpDown, Filter, Check } from 'lucide-react'
import {
  notesQueryOptions,
  notesSearchQueryOptions,
  useNotesMutations
} from '@renderer/lib/api/notes'
import { noteTagsForCaseQueryOptions } from '@renderer/lib/api/tags'
import { EntityContextMenu } from '@renderer/components/contextmenu/EntityContextMenu'
import { openCaptureExternal } from '@renderer/lib/api/system'
import { notify } from '@renderer/lib/notify'
import { ReadFailed, failedRead } from '@renderer/components/ui'
import { NOTE_COMPOSER_EVENT } from '@renderer/components/onboarding/tourEffects'
import { useAppStore } from '@renderer/stores/appStore'
import { useListColumnCollapsed } from '@renderer/hooks/useListColumnCollapsed'
import { useListColumnWidth } from '@renderer/hooks/useListColumnWidth'
import {
  ListColumnFooter,
  ListColumnHeader,
  ListColumnRail,
  ListColumnSearch,
  ListColumnViewToggle
} from '@renderer/components/layout/ListColumn'
import { LIST_COLUMN_SIZE, SEPARATOR_CLASS } from '@renderer/components/layout/listColumnSize'
import { EMPTY_NOTE_DOC } from '@shared/noteDoc'
import { NoteWorkspaceDetail } from '@renderer/components/notes/NoteWorkspaceDetail'
import { NoteListRow } from '@renderer/components/notes/NoteListRow'
import { useMentionResolver } from '@renderer/components/notes/mention/useMentionSources'
import {
  copyRowKey,
  filterNotes,
  isReadOnlyNote,
  rowKey,
  usedNoteTags,
  type NoteSort,
  type NoteDateFilter,
  type NoteKindFilter
} from '@renderer/components/notes/notesWorkspaceModel'
import { noteLabel } from '@renderer/components/notes/mention/mentionModel'
import type { Note } from '@shared/types'

const menuClass =
  'z-50 min-w-44 rounded-md border border-border bg-surface p-1 text-xs text-text-secondary shadow-xl'
const itemClass =
  'flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 outline-none focus:bg-elevated'

const LIST_PANEL_ID = 'notes-list-panel'
const DETAIL_PANEL_ID = 'note-detail-panel'

export function NotesOverview() {
  const { caseId } = useParams({ from: '/cases/$caseId/notes' })
  return <NotesWorkspace key={caseId} caseId={caseId} />
}

// Owns the keystroke state so typing re-renders only this input; the list
// re-renders once per debounced query.
function NotesSearchInput({ onSearch }: { onSearch: (query: string) => void }) {
  const [value, setValue] = useState('')
  useEffect(() => {
    const timer = setTimeout(() => onSearch(value.trim()), 200)
    return () => clearTimeout(timer)
  }, [value, onSearch])
  return (
    <ListColumnSearch
      data-testid="notes-search"
      aria-label="Search notes"
      value={value}
      onChange={(e) => setValue(e.target.value)}
      placeholder="Search notes…"
    />
  )
}

function NotesWorkspace({ caseId }: { caseId: string }) {
  const reduceMotion = useReduceMotion()
  const requestedId = useAppStore((s) => s.selectedNoteId)
  const [selectedId, setSelectedId] = useState<string | null>(requestedId)
  const [shownKey, setShownKey] = useState<string | null>(null)
  const [createdNote, setCreatedNote] = useState<Note | null>(null)
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [searchKey, setSearchKey] = useState(0)
  const [sort, setSort] = useState<NoteSort>('newest')
  const [tag, setTag] = useState('')
  const [date, setDate] = useState<NoteDateFilter>('all')
  const [kind, setKind] = useState<NoteKindFilter>('all')
  const [deleteRequest, setDeleteRequest] = useState<string | null>(null)
  const [view, setView] = useState<'detailed' | 'list'>('detailed')
  const flushRef = useRef<(() => Promise<boolean>) | null>(null)
  const creating = useRef(false)
  const { create, remove } = useNotesMutations(caseId)
  const resolve = useMentionResolver(caseId)
  const { collapsed, setCollapsed } = useListColumnCollapsed()
  const listWidth = useListColumnWidth(LIST_PANEL_ID)
  // Read each time Notes opens: a sync round brings members' notes and refetches no list (#2540).
  const notesRead = useQuery({ ...notesQueryOptions(caseId), refetchOnMount: 'always' })
  const { data: allNotes = [], isLoading, refetch } = notesRead
  const notesFailure = failedRead(['notes', notesRead])
  // Here and not in the open note, so that opening another note does not read them again (#859).
  const noteTagsRead = useQuery({
    ...noteTagsForCaseQueryOptions(caseId),
    refetchOnMount: 'always'
  })
  const search = useQuery(notesSearchQueryOptions(caseId, debouncedQuery))
  const all =
    createdNote && !allNotes.some((n) => n.id === createdNote.id)
      ? [createdNote, ...allNotes]
      : allNotes
  // By id too: a pin's copy gives way to its Note when that arrives.
  const noteOf = (key: string | null) =>
    all.find((n) => rowKey(n) === key) ??
    all.find((n) => key === copyRowKey(n.id)) ??
    all.find((n) => n.id === key)
  // With no row chosen the newest note opens, and stays open when a newer one arrives, such as a
  // member's: the Operator may be typing in it.
  const selected = noteOf(selectedId) ?? noteOf(shownKey) ?? all[0]
  if (selected && rowKey(selected) !== shownKey) setShownKey(rowKey(selected))
  // The date filters are relative, so the memo also expires as the cutoff moves.
  const nowTick = useTimeTick(60_000)
  const nowMs = useMemo(() => Date.now(), [nowTick])
  // A search hit is read from the list, which knows the pin behind a pin's Note (#2540). A hit on a
  // pin's copy gives way to its Note when that has arrived since.
  const hits = useMemo(
    () =>
      (search.data ?? []).map(
        (hit) =>
          all.find((n) => rowKey(n) === rowKey(hit)) ??
          all.find((n) => hit.pin?.copy && n.pin && n.id === hit.id) ??
          hit
      ),
    [search.data, all]
  )
  const notes = useMemo(
    () => filterNotes(debouncedQuery ? hits : all, sort, tag, date, nowMs, kind),
    [debouncedQuery, hits, all, sort, tag, date, nowMs, kind]
  )
  const activeCount = Number(!!tag) + Number(date !== 'all') + Number(kind !== 'all')
  // Filtered to pin notes in a Case that has none, the list says how to make one.
  const noPinNotes = kind === 'pins' && !all.some((n) => n.pin !== undefined)
  const narrowed = !!debouncedQuery || activeCount > 0
  const tags = useMemo(() => usedNoteTags(all), [all])

  useEffect(() => {
    if (createdNote && allNotes.some((note) => note.id === createdNote.id)) setCreatedNote(null)
  }, [allNotes, createdNote])

  const listed = useRef(noteOf)
  useEffect(() => {
    listed.current = noteOf
  })

  async function selectNote(note: Note) {
    if (flushRef.current && !(await flushRef.current())) return false
    setSelectedId(rowKey(note))
    useAppStore.getState().setSelectedNoteId(rowKey(note))
    return true
  }
  useEffect(() => {
    if (!requestedId || requestedId === selectedId) return
    let active = true
    void (async () => {
      if (flushRef.current && !(await flushRef.current())) return
      if (!active) return
      setSelectedId(requestedId)
      // The pin note search can ask for a note a sync round brought after this list was read.
      if (!listed.current(requestedId)) void refetch()
    })()
    return () => {
      active = false
    }
  }, [requestedId, selectedId, refetch])

  const newNoteRef = useRef<() => Promise<void>>(async () => {})
  async function newNote() {
    if (creating.current) return
    creating.current = true
    try {
      if (flushRef.current && !(await flushRef.current())) return
      const note = await create.mutateAsync({
        caseId,
        title: '',
        bodyDoc: JSON.stringify(EMPTY_NOTE_DOC)
      })
      setCreatedNote(note)
      setSelectedId(note.id)
      useAppStore.getState().setSelectedNoteId(note.id)
      clearFilters()
    } catch {
      // Mutation metadata supplies the user-visible error toast.
    } finally {
      creating.current = false
    }
  }
  useEffect(() => {
    newNoteRef.current = newNote
  })
  useEffect(() => {
    const open = () => {
      void newNoteRef.current()
    }
    window.addEventListener(NOTE_COMPOSER_EVENT, open)
    return () => window.removeEventListener(NOTE_COMPOSER_EVENT, open)
  }, [])
  function clearFilters() {
    setSearchKey((k) => k + 1)
    setDebouncedQuery('')
    setTag('')
    setDate('all')
    setKind('all')
  }
  async function deleteNote(id: string) {
    try {
      await remove.mutateAsync(id)
    } catch {
      return
    }
    if (createdNote?.id === id) setCreatedNote(null)
    setSelectedId(null)
    useAppStore.getState().setSelectedNoteId(null)
  }

  if (isLoading) return <div className="p-6 text-text-muted">Loading notes…</div>
  if (notesFailure) return <ReadFailed {...notesFailure} />

  const selectedIndex = selected ? notes.findIndex((n) => rowKey(n) === rowKey(selected)) : -1

  const detail = selected ? (
    <NoteWorkspaceDetail
      key={rowKey(selected)}
      note={selected}
      notes={all}
      noteTagsRead={noteTagsRead}
      flushRef={flushRef}
      onDelete={deleteNote}
      requestDelete={deleteRequest === rowKey(selected)}
      clearDeleteRequest={() => setDeleteRequest(null)}
    />
  ) : (
    <main className="flex flex-1 items-center justify-center bg-canvas text-xs text-text-faint">
      Create a note to start writing.
    </main>
  )

  const list = (
    <aside aria-label="Notes list" className="flex h-full min-w-0 flex-1 flex-col bg-surface">
      <ListColumnHeader
        search={<NotesSearchInput key={searchKey} onSearch={setDebouncedQuery} />}
        collapseLabel="Collapse list"
        collapseTestId="notes-list-collapse"
        onCollapse={() => setCollapsed(true)}
        action={
          <button
            data-testid="notes-new-button"
            title="New note"
            aria-label="New note"
            disabled={create.isPending}
            onClick={() => void newNote()}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-accent-fill text-white hover:bg-accent-fill-hover disabled:opacity-50"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        }
        toolbar={
          <>
            <DropdownMenu.Root>
              <DropdownMenu.Trigger
                aria-label="Sort notes"
                className={`flex items-center gap-1 rounded px-2 py-1 text-[11px] hover:bg-elevated ${sort !== 'newest' ? 'text-accent' : 'text-text-muted'}`}
              >
                <ArrowUpDown className="h-3 w-3" />
                Sort
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content className={menuClass} align="start">
                  {(
                    [
                      ['newest', 'Newest first'],
                      ['oldest', 'Oldest first'],
                      ['title', 'Title A–Z']
                    ] as const
                  ).map(([value, label]) => (
                    <DropdownMenu.CheckboxItem
                      key={value}
                      checked={sort === value}
                      onSelect={() => setSort(value)}
                      className={itemClass}
                    >
                      <span className="w-3">
                        {sort === value ? <Check className="h-3 w-3" /> : null}
                      </span>
                      {label}
                    </DropdownMenu.CheckboxItem>
                  ))}
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
            <DropdownMenu.Root>
              <DropdownMenu.Trigger
                aria-label="Filter notes"
                className={`flex items-center gap-1 rounded px-2 py-1 text-[11px] hover:bg-elevated ${activeCount ? 'text-accent' : 'text-text-muted'}`}
              >
                <Filter className="h-3 w-3" />
                Filter
                {activeCount ? (
                  <span className="rounded-full bg-accent/10 px-1.5 text-accent">
                    {activeCount}
                  </span>
                ) : null}
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content className={menuClass} align="start">
                  <DropdownMenu.Label className="px-2 py-1 text-[10px] uppercase text-text-faint">
                    Show
                  </DropdownMenu.Label>
                  {(
                    [
                      ['all', 'All notes'],
                      ['pins', 'Pin notes']
                    ] as const
                  ).map(([value, label]) => (
                    <DropdownMenu.CheckboxItem
                      key={value}
                      checked={kind === value}
                      onSelect={() => setKind(value)}
                      className={itemClass}
                    >
                      <span className="w-3">
                        {kind === value ? <Check className="h-3 w-3" /> : null}
                      </span>
                      {label}
                    </DropdownMenu.CheckboxItem>
                  ))}
                  <DropdownMenu.Separator className="my-1 h-px bg-border" />
                  <DropdownMenu.Label className="px-2 py-1 text-[10px] uppercase text-text-faint">
                    Tag
                  </DropdownMenu.Label>
                  {[{ targetId: '', label: 'All tags' }, ...tags].map((t) => (
                    <DropdownMenu.CheckboxItem
                      key={t.targetId}
                      checked={tag === t.targetId}
                      onSelect={() => setTag(t.targetId)}
                      className={itemClass}
                    >
                      <span className="w-3">
                        {tag === t.targetId ? <Check className="h-3 w-3" /> : null}
                      </span>
                      {t.targetId ? `#${resolve('tag', t.targetId).label || t.label}` : t.label}
                    </DropdownMenu.CheckboxItem>
                  ))}
                  <DropdownMenu.Separator className="my-1 h-px bg-border" />
                  <DropdownMenu.Label className="px-2 py-1 text-[10px] uppercase text-text-faint">
                    Date
                  </DropdownMenu.Label>
                  {(
                    [
                      ['all', 'Any time'],
                      ['today', 'Last 24 hours'],
                      ['7days', 'Last 7 days']
                    ] as const
                  ).map(([value, label]) => (
                    <DropdownMenu.CheckboxItem
                      key={value}
                      checked={date === value}
                      onSelect={() => setDate(value)}
                      className={itemClass}
                    >
                      <span className="w-3">
                        {date === value ? <Check className="h-3 w-3" /> : null}
                      </span>
                      {label}
                    </DropdownMenu.CheckboxItem>
                  ))}
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
            <ListColumnViewToggle view={view} onChange={setView} groupLabel="Note view" />
          </>
        }
      />
      <div
        data-testid="notes-list"
        className="flex min-h-0 flex-1 flex-col gap-[var(--d-listgap)] overflow-y-auto px-2 py-[var(--d-listgap)]"
      >
        {debouncedQuery && search.isError ? (
          <div className="p-4 text-xs text-danger-fg">
            Failed to search notes.
            <button className="ml-2 underline" onClick={() => void search.refetch()}>
              Retry search
            </button>
          </div>
        ) : debouncedQuery && search.isFetching ? (
          <p className="p-4 text-xs text-text-muted">Searching notes…</p>
        ) : !notes.length ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2.5 px-5 py-8 text-center">
            <motion.div
              animate={reduceMotion ? undefined : { y: [0, -4, 0] }}
              transition={{ duration: 4.5, repeat: Infinity, ease: 'easeInOut' }}
              className="flex h-9 w-9 items-center justify-center rounded-md border border-border bg-canvas"
            >
              <StickyNote className="h-4 w-4 text-text-faint" />
            </motion.div>
            <h2 className="text-xs font-semibold text-text-secondary">
              {noPinNotes ? 'No pin notes yet' : narrowed ? 'No notes match' : 'No notes yet'}
            </h2>
            {noPinNotes ? (
              <p className="max-w-[200px] text-[11px] leading-relaxed text-text-faint">
                Drop a pin on a Capture to add one.
              </p>
            ) : (
              narrowed && (
                <p className="max-w-[200px] text-[11px] leading-relaxed text-text-faint">
                  Try a broader search, or clear the filters on this list.
                </p>
              )
            )}
            {narrowed ? (
              <button
                onClick={clearFilters}
                className="rounded border border-border px-2.5 py-1 text-[11px] text-text-secondary hover:bg-elevated"
              >
                Clear filters
              </button>
            ) : null}
          </div>
        ) : (
          notes.map((note) => (
            <EntityContextMenu
              key={rowKey(note)}
              target={{
                kind: 'note',
                noteId: note.id,
                title: noteLabel(note, 'Untitled note'),
                sourceUrl: note.sourceUrl ?? null,
                actions: {
                  edit: () => {
                    void selectNote(note)
                  },
                  openSourceUrl: () => {
                    if (note.sourceUrl)
                      void openCaptureExternal(note.sourceUrl).catch((cause) =>
                        notify.error("Couldn't open the link in your browser", { cause })
                      )
                  },
                  remove: () => {
                    void selectNote(note).then((selected) => {
                      // Another member's note is theirs to delete.
                      if (selected && !isReadOnlyNote(note)) setDeleteRequest(rowKey(note))
                    })
                  }
                }
              }}
            >
              <NoteListRow
                note={note}
                selected={selected !== undefined && rowKey(selected) === rowKey(note)}
                view={view}
                resolve={resolve}
                onSelect={() => void selectNote(note)}
              />
            </EntityContextMenu>
          ))
        )}
      </div>
      <ListColumnFooter>
        {narrowed
          ? `${notes.length} of ${all.length} notes shown`
          : `${all.length} ${all.length === 1 ? 'note' : 'notes'} in this case`}
      </ListColumnFooter>
    </aside>
  )

  // The same column as the Captures list (layout/ListColumn.tsx): the same bounds, the same
  // rail, and one collapsed flag for both screens. As there, the rail sits outside the Group
  // and only the list panel comes and goes, so the editor stays mounted across a collapse and
  // keeps a draft that has not saved yet.
  return (
    <div className="flex h-full min-h-0 flex-1 overflow-hidden" data-testid="notes-workspace">
      {collapsed && (
        <ListColumnRail
          noun="note"
          icon={StickyNote}
          testId="notes-list-rail"
          count={all.length}
          onExpand={() => setCollapsed(false)}
          onPrev={() => void selectNote(notes[selectedIndex - 1])}
          onNext={() => void selectNote(notes[selectedIndex + 1])}
          canGoPrev={selectedIndex > 0}
          canGoNext={selectedIndex >= 0 && selectedIndex < notes.length - 1}
        />
      )}
      <Group
        id="notes-columns"
        orientation="horizontal"
        onLayoutChanged={listWidth.onLayoutChanged}
        style={{ flex: '1 1 0%', width: 'auto', minWidth: 0 }}
      >
        {!collapsed && (
          <>
            <Panel
              id={LIST_PANEL_ID}
              {...LIST_COLUMN_SIZE}
              groupResizeBehavior="preserve-pixel-size"
              panelRef={listWidth.panelRef}
              className="flex min-w-0 border-r border-border"
              style={{ overflow: 'hidden' }}
            >
              {list}
            </Panel>
            <Separator id="notes-list-separator" className={SEPARATOR_CLASS} />
          </>
        )}
        <Panel
          id={DETAIL_PANEL_ID}
          minSize={360}
          className="flex min-w-0"
          style={{ overflow: 'hidden' }}
        >
          {detail}
        </Panel>
      </Group>
    </div>
  )
}
