import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Check, X } from 'lucide-react'
import type { Todo } from '@shared/types'
import { useTodosMutations } from '@renderer/lib/api/todos'

interface TodoBlockProps {
  caseId: string
  /** The case's items in the order main lists them, open ones first. */
  todos: Todo[]
}

/** The case's to-do list. It stays on this computer: no sync, archive, package or report has it. */
export function TodoBlock({ caseId, todos }: TodoBlockProps) {
  const { create } = useTodosMutations(caseId)
  const [text, setText] = useState('')
  // Set in the submit itself: the mutation's own `isPending` shows a moment later, and a second
  // Enter in between would add the item twice.
  const [saving, setSaving] = useState(false)
  const [addedId, setAddedId] = useState<string | null>(null)
  const addRef = useRef<HTMLInputElement>(null)

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    const trimmed = text.trim()
    if (!trimmed || saving) return
    setSaving(true)
    try {
      const { id } = await create.mutateAsync({ caseId, text: trimmed })
      setText('')
      setAddedId(id)
    } catch {
      // Preserve the text on failure so the user can retry
    } finally {
      setSaving(false)
    }
  }

  return (
    <div data-testid="overview-todos">
      <form onSubmit={handleSubmit}>
        <input
          ref={addRef}
          value={text}
          onChange={(e) => setText(e.target.value)}
          // The field is cleared once the item is saved, and would take later typing with it.
          readOnly={saving}
          placeholder="Add a to-do item…"
          aria-label="Add a to-do item"
          className="w-full rounded-md border border-input bg-canvas px-2.5 py-[7px] font-body text-xs text-text-primary outline-none placeholder:text-text-faint focus:border-accent"
        />
      </form>
      {todos.length === 0 ? (
        <p className="mt-2.5 font-body text-xs text-text-faint">No to-do items yet.</p>
      ) : (
        <ul className="-mx-2 mt-1.5 flex max-h-64 flex-col overflow-y-auto p-1">
          {todos.map((item) => (
            <TodoRow
              key={item.id}
              item={item}
              added={item.id === addedId}
              onDeleted={() => addRef.current?.focus()}
            />
          ))}
        </ul>
      )}
    </div>
  )
}

interface TodoRowProps {
  item: Todo
  /** The item added last, which can sit below the fold of a long list. */
  added: boolean
  /** The item was deleted while the focus was on its row. */
  onDeleted: () => void
}

function TodoRow({ item, added, onDeleted }: TodoRowProps) {
  const { edit, tick, remove } = useTodosMutations(item.caseId)
  // The text being edited, or null while the item is only shown.
  const [draft, setDraft] = useState<string | null>(null)
  // Set in the save itself, as in the add field.
  const [saving, setSaving] = useState(false)
  const rowRef = useRef<HTMLLIElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const textRef = useRef<HTMLButtonElement>(null)
  // Set when the edit ends with the focus still in its field, and read once the field is gone.
  const refocusRef = useRef(false)
  const editing = draft !== null
  const done = tick.isPending ? tick.variables.completed : item.completedAt !== null

  useEffect(() => {
    // jsdom has no layout, so it has no scrollIntoView either.
    if (added) rowRef.current?.scrollIntoView?.({ block: 'nearest' })
  }, [added])

  useEffect(() => {
    if (editing) {
      // Caret at the end, so the first key does not replace the whole text.
      const input = inputRef.current
      input?.focus()
      input?.setSelectionRange(input.value.length, input.value.length)
    } else if (refocusRef.current) {
      refocusRef.current = false
      textRef.current?.focus()
    }
  }, [editing])

  function endEdit() {
    refocusRef.current = document.activeElement === inputRef.current
    setDraft(null)
  }

  // Leaving the field saves too, so an unchanged or empty value writes nothing. The field stays
  // open until the save is done, so a save that fails loses no text.
  async function save() {
    if (draft === null || saving) return
    const text = draft.trim()
    if (!text || text === item.text) {
      endEdit()
      return
    }
    setSaving(true)
    try {
      await edit.mutateAsync({ id: item.id, text })
      endEdit()
    } catch {
      // The notice of the failed mutation says so
    } finally {
      setSaving(false)
    }
  }

  async function handleDelete() {
    if (remove.isPending) return
    const row = rowRef.current
    try {
      await remove.mutateAsync(item.id)
    } catch {
      return
    }
    // The focus goes with the row it was on, back to the top of the document.
    const focused = document.activeElement
    if (focused === document.body || row?.contains(focused)) onDeleted()
  }

  return (
    <li ref={rowRef} className="group flex items-start gap-2 rounded-md px-1 py-1 hover:bg-hover">
      <span className="relative mt-px flex h-4 w-4 shrink-0 items-center justify-center">
        <input
          type="checkbox"
          checked={done}
          onChange={(e) => tick.mutate({ id: item.id, completed: e.target.checked })}
          aria-label={item.text}
          className="peer h-4 w-4 cursor-pointer appearance-none rounded border border-control bg-canvas transition-colors checked:border-accent-fill checked:bg-accent-fill"
        />
        <Check
          aria-hidden="true"
          strokeWidth={3}
          className="pointer-events-none absolute h-3 w-3 text-accent-foreground opacity-0 peer-checked:opacity-100"
        />
      </span>
      {editing ? (
        <form
          className="min-w-0 flex-1"
          onSubmit={(e) => {
            e.preventDefault()
            void save()
          }}
        >
          <input
            ref={inputRef}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            // The field closes once the text is saved, and would take later typing with it.
            readOnly={saving}
            onBlur={() => void save()}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && !saving) endEdit()
            }}
            aria-label={`Edit ${item.text}`}
            className="-my-px -ml-[5px] block w-[calc(100%+5px)] rounded border border-accent bg-canvas px-1 font-body text-xs leading-[18px] text-text-primary outline-none"
          />
        </form>
      ) : (
        <button
          ref={textRef}
          type="button"
          onClick={() => setDraft(item.text)}
          title="Edit"
          aria-label={`Edit ${item.text}`}
          className={`min-w-0 flex-1 cursor-text rounded text-left font-body text-xs leading-[18px] break-words ${
            done ? 'text-text-faint line-through' : 'text-text-primary'
          }`}
        >
          {item.text}
        </button>
      )}
      <button
        type="button"
        onClick={() => void handleDelete()}
        title="Delete"
        aria-label={`Delete ${item.text}`}
        className="flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded text-text-faint opacity-0 transition-opacity group-hover:opacity-100 hover:bg-danger-surface hover:text-danger-fg focus:opacity-100"
      >
        <X className="h-3 w-3" strokeWidth={2} />
      </button>
    </li>
  )
}
