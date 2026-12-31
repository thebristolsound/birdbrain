import { useEffect } from 'react'
import { useAppStore } from '@renderer/stores/appStore'

export function useCommandPalette() {
  const open = useAppStore((s) => s.commandPaletteOpen)
  const setOpen = useAppStore((s) => s.setCommandPaletteOpen)
  const toggle = useAppStore((s) => s.toggleCommandPalette)

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.repeat) return
      if ((e.ctrlKey || e.metaKey) && e.key === 'k') {
        e.preventDefault()
        // A dialog may hold typed text that a switch of Case would drop. The tour counts as an open
        // dialog too, but one of its steps tells the Operator to press this key.
        const { openDialogCount, commandPaletteOpen, tourRunning } = useAppStore.getState()
        if (openDialogCount > 0 && !commandPaletteOpen && !tourRunning) return
        toggle()
        return
      }
      if (e.key === 'Escape' && useAppStore.getState().commandPaletteOpen) {
        e.preventDefault()
        setOpen(false)
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [setOpen, toggle])

  return { open, setOpen }
}
