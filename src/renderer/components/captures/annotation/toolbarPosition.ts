import { useSyncExternalStore } from 'react'

// Where the tools sit while annotating: a bar over the bottom edge of the image, or a rail docked
// to the left of it. Kept for the Operator on this installation, for every Case, as the color is.
export type ToolbarPosition = 'bar' | 'rail'

const POSITION_KEY = 'birdbrain.annotation.toolbarPosition'

const listeners = new Set<() => void>()

function readToolbarPosition(): ToolbarPosition {
  return localStorage.getItem(POSITION_KEY) === 'rail' ? 'rail' : 'bar'
}

export function setToolbarPosition(position: ToolbarPosition): void {
  localStorage.setItem(POSITION_KEY, position)
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** The toolbar position, shared by the viewer and the toasts that have to clear the bar. */
export function useToolbarPosition(): ToolbarPosition {
  return useSyncExternalStore(subscribe, readToolbarPosition)
}
