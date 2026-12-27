import { useCallback, useEffect, useRef } from 'react'
import { answerNoteSave, reportUnsavedNote } from '@renderer/lib/api/system'

// The note editors that save by themselves, for a quit (#650). Main asks this page to save before
// it quits or closes the window, and src/main/saveBeforeQuit.ts decides on the answer. An editor
// that saves only on a click, such as the Add note dialog, is not here: its text is a draft that
// Cancel discards.

interface NoteSave {
  unsaved: boolean
  // Resolves true once everything typed is stored.
  save: () => Promise<boolean>
}

const editors = new Set<NoteSave>()
// What main was last told, or null while nothing follows its requests.
let reported: boolean | null = null

function report(): void {
  if (reported === null) return
  const unsaved = [...editors].some((editor) => editor.unsaved)
  if (unsaved === reported) return
  reported = unsaved
  void reportUnsavedNote(unsaved).catch(() => {})
}

async function saveEveryNote(): Promise<boolean> {
  const saved = await Promise.all([...editors].map(({ save }) => save().catch(() => false)))
  return saved.every(Boolean)
}

// Called once, by the main window's page. The first report also tells main that this page answers.
export function followNoteSaveRequests(): () => void {
  const unsubscribe = window.birdbrain.onSaveNotes(({ requestId }) => {
    void saveEveryNote()
      .then((saved) => answerNoteSave(requestId, saved))
      .catch(() => {})
  })
  reported = false
  void reportUnsavedNote(false).catch(() => {})
  report()
  return () => {
    unsubscribe()
    reported = null
  }
}

// Registers an editor while it is mounted. The returned function says whether it holds unsaved
// text; it sets no React state, so a keystroke can call it.
export function useNoteSave(save: () => Promise<boolean>): (unsaved: boolean) => void {
  const editor = useRef<NoteSave>({ unsaved: false, save })
  useEffect(() => {
    editor.current.save = save
  }, [save])
  useEffect(() => {
    const mounted = editor.current
    editors.add(mounted)
    report()
    return () => {
      editors.delete(mounted)
      report()
    }
  }, [])
  return useCallback((unsaved: boolean) => {
    editor.current.unsaved = unsaved
    report()
  }, [])
}
