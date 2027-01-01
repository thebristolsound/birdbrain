/** What the page shows for selected text (#2954): the small icon, the whole bar, or nothing. */
export const SELECTION_BAR_MODES = ['icon', 'expanded', 'off'] as const

export type SelectionBarMode = (typeof SELECTION_BAR_MODES)[number]

export const DEFAULT_SELECTION_BAR_MODE: SelectionBarMode = 'icon'

const STORAGE_KEY = 'birdbrainSelectionBar'

export function isSelectionBarMode(value: unknown): value is SelectionBarMode {
  return SELECTION_BAR_MODES.some((mode) => mode === value)
}

/** This browser's choice. One that cannot be read is the default, never "off". */
export async function readSelectionBarMode(): Promise<SelectionBarMode> {
  try {
    const { [STORAGE_KEY]: stored } = await chrome.storage.local.get(STORAGE_KEY)
    return isSelectionBarMode(stored) ? stored : DEFAULT_SELECTION_BAR_MODE
  } catch {
    return DEFAULT_SELECTION_BAR_MODE
  }
}

/** Calls back in this page or worker when the choice changes in any other. */
export function onSelectionBarModeChanged(changed: () => void): void {
  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (area === 'local' && STORAGE_KEY in changes) changed()
  })
}

export async function storeSelectionBarMode(mode: SelectionBarMode): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_KEY]: mode })
}
