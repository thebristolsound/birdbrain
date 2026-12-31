// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { Dialog, DialogContent, DialogTitle } from '@renderer/components/ui'
import { useCommandPalette } from '@renderer/hooks/useCommandPalette'
import { useAppStore } from '@renderer/stores/appStore'
import { stubMatchMedia } from './matchMediaStub'

function Screen({ dialog }: { dialog: boolean }) {
  useCommandPalette()
  return (
    <Dialog open={dialog} onOpenChange={() => {}}>
      <DialogContent onClose={() => {}}>
        <DialogTitle>Add note</DialogTitle>
      </DialogContent>
    </Dialog>
  )
}

function pressCtrlK(): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key: 'k',
    ctrlKey: true,
    bubbles: true,
    cancelable: true
  })
  act(() => void document.body.dispatchEvent(event))
  return event
}

const paletteOpen = () => useAppStore.getState().commandPaletteOpen
const closed = { commandPaletteOpen: false, openDialogCount: 0, tourRunning: false }

beforeEach(() => {
  stubMatchMedia(false)
  useAppStore.setState(closed)
})

afterEach(() => {
  cleanup()
  useAppStore.setState(closed)
})

describe('Ctrl+K', () => {
  it('opens the palette, and closes it again', () => {
    render(<Screen dialog={false} />)

    pressCtrlK()
    expect(paletteOpen()).toBe(true)
    pressCtrlK()
    expect(paletteOpen()).toBe(false)
  })

  // Switching Case from under a dialog would drop what is typed in it. The key is still taken, so
  // the browser does nothing with it either.
  it('leaves an open dialog alone, and works once it closes', () => {
    const { rerender } = render(<Screen dialog />)

    expect(pressCtrlK().defaultPrevented).toBe(true)
    expect(paletteOpen()).toBe(false)

    rerender(<Screen dialog={false} />)
    pressCtrlK()
    expect(paletteOpen()).toBe(true)
  })

  it('still closes a palette that has a dialog open under it', () => {
    render(<Screen dialog />)
    act(() => useAppStore.setState({ commandPaletteOpen: true }))

    pressCtrlK()

    expect(paletteOpen()).toBe(false)
  })

  // A tour step counts as an open dialog, and one of them tells the Operator to press Ctrl+K.
  it('opens the palette while the tour runs', () => {
    render(<Screen dialog={false} />)
    act(() => useAppStore.setState({ tourRunning: true, openDialogCount: 1 }))

    pressCtrlK()

    expect(paletteOpen()).toBe(true)
  })
})
