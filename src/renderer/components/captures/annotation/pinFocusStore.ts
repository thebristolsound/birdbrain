import { create } from 'zustand'

// What the Pins tab in the details panel and the screenshot viewer tell each other (#2541). They
// sit side by side on the captures route, so neither can hold the other's state.
interface PinFocusState {
  // The pins selected on the screenshot, by record id, and the Capture they are on.
  selected: { captureId: string; pinIds: string[] } | null
  // A row chosen in the Pins tab, which the viewer selects and brings into view. `seq` tells two
  // choices of the same pin apart.
  request: { captureId: string; pinId: string; seq: number } | null
  setSelected: (captureId: string, pinIds: string[]) => void
  // Called by a viewer that goes away, so its Capture shows nothing selected.
  clearSelected: (captureId: string) => void
  choose: (captureId: string, pinId: string) => void
  // Called by a Pins tab that goes away, so a choice no viewer took cannot act on a later visit.
  drop: (captureId: string) => void
  // Marks a request handled, unless a newer one has replaced it.
  handled: (seq: number) => void
}

let seq = 0

const same = (a: string[], b: string[]) => a.length === b.length && a.every((id, i) => id === b[i])

export const usePinFocusStore = create<PinFocusState>((set) => ({
  selected: null,
  request: null,
  setSelected: (captureId, pinIds) =>
    set(({ selected }) =>
      selected?.captureId === captureId && same(selected.pinIds, pinIds)
        ? {}
        : { selected: { captureId, pinIds } }
    ),
  clearSelected: (captureId) =>
    set(({ selected }) => (selected?.captureId === captureId ? { selected: null } : {})),
  choose: (captureId, pinId) => set({ request: { captureId, pinId, seq: ++seq } }),
  drop: (captureId) =>
    set(({ request }) => (request?.captureId === captureId ? { request: null } : {})),
  handled: (done) => set(({ request }) => (request?.seq === done ? { request: null } : {}))
}))
