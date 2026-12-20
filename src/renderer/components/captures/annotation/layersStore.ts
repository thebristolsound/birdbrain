import { create } from 'zustand'

// The Layers tab of a Shared Case (#2547): which tab of the details panel's Annotations section is
// open, and whose annotations this Operator has switched off. The viewer and the details panel
// sit side by side, so neither can hold it. Hiding changes only this Operator's view: nothing
// here reaches the database, the report or the MCP server.

export type AnnotationsTab = 'pins' | 'layers'

// Remembered on this installation, as the tool colors are: the switched-off members of each Case,
// by installation id.
export const HIDDEN_MEMBERS_KEY = 'birdbrain.annotation.hiddenMembers'

type Hidden = Record<string, string[]>

const NONE: readonly string[] = []

function readHidden(): Hidden {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(HIDDEN_MEMBERS_KEY) ?? '{}')
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const hidden: Hidden = {}
    for (const [caseId, ids] of Object.entries(parsed)) {
      if (Array.isArray(ids)) hidden[caseId] = ids.filter((id) => typeof id === 'string')
    }
    return hidden
  } catch {
    return {}
  }
}

interface LayersState {
  tab: AnnotationsTab
  hidden: Hidden
  // Bumped by Open Layers, so the captures route opens a folded details panel.
  openSeq: number
  // The last Open Layers the tab has scrolled into view for, even one that mounted it.
  shownSeq: number
  setTab: (tab: AnnotationsTab) => void
  setHidden: (caseId: string, installationId: string, hidden: boolean) => void
  openLayers: () => void
  markShown: (seq: number) => void
}

export const useLayersStore = create<LayersState>((set) => ({
  tab: 'pins',
  hidden: readHidden(),
  openSeq: 0,
  shownSeq: 0,
  setTab: (tab) => set({ tab }),
  setHidden: (caseId, installationId, hide) =>
    set(({ hidden }) => {
      const others = (hidden[caseId] ?? []).filter((id) => id !== installationId)
      const next = { ...hidden, [caseId]: hide ? [...others, installationId] : others }
      if (next[caseId].length === 0) delete next[caseId]
      localStorage.setItem(HIDDEN_MEMBERS_KEY, JSON.stringify(next))
      return { hidden: next }
    }),
  openLayers: () => set(({ openSeq }) => ({ tab: 'layers', openSeq: openSeq + 1 })),
  markShown: (seq) => set({ shownSeq: seq })
}))

/** The members switched off in a Case, by installation id. */
export function useHiddenMembers(caseId: string | undefined): readonly string[] {
  return useLayersStore((s) => (caseId === undefined ? NONE : (s.hidden[caseId] ?? NONE)))
}

/** For tests: forget the tab and read the switches from storage again. */
export function resetLayersStore(): void {
  useLayersStore.setState({ tab: 'pins', hidden: readHidden(), openSeq: 0, shownSeq: 0 })
}
