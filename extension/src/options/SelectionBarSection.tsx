import { useEffect, useState } from 'react'
import type { SetSelectionBarRequest } from '@extension/messages'
import {
  readSelectionBarMode,
  SELECTION_BAR_MODES,
  type SelectionBarMode
} from '@extension/utils/selectionBarMode'

const CHOICES: Record<SelectionBarMode, { label: string; description: string }> = {
  icon: {
    label: 'Icon',
    description: 'A small icon. Click it for Selector, Tag and Quote.'
  },
  expanded: {
    label: 'Always expanded',
    description: 'Selector, Tag and Quote, with no click first.'
  },
  off: {
    label: 'Off',
    description: 'Nothing on the page. Selector, Tag and Quote are in the right-click menu.'
  }
}

export function SelectionBarSection() {
  const [mode, setMode] = useState<SelectionBarMode | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    void readSelectionBarMode().then(setMode)
  }, [])

  // The service worker keeps the choice, because the right-click menu follows it.
  async function choose(next: SelectionBarMode): Promise<void> {
    const before = mode
    setMode(next)
    setFailed(false)
    const request: SetSelectionBarRequest = { type: 'SET_SELECTION_BAR', mode: next }
    const answer: { ok?: boolean } | undefined = await chrome.runtime
      .sendMessage(request)
      .catch(() => undefined)
    if (answer?.ok) return
    setMode(before)
    setFailed(true)
  }

  return (
    <section className="border-b border-border px-4 py-[14px]">
      <h2 id="selection-bar-heading" className="text-xs font-semibold text-text-primary">
        When you select text on a page
      </h2>
      <div
        role="radiogroup"
        aria-labelledby="selection-bar-heading"
        className="mt-2 flex flex-col gap-2"
      >
        {SELECTION_BAR_MODES.map((choice) => (
          <label key={choice} className="flex cursor-pointer items-start gap-2">
            <input
              type="radio"
              name="selection-bar"
              checked={mode === choice}
              disabled={mode === null}
              onChange={() => void choose(choice)}
              aria-labelledby={`selection-bar-${choice}`}
              aria-describedby={`selection-bar-${choice}-description`}
              className="mt-[2px] accent-accent [html.dark_&]:scheme-dark"
            />
            <span>
              <span
                id={`selection-bar-${choice}`}
                className="block text-[11px] font-semibold text-text-primary"
              >
                {CHOICES[choice].label}
              </span>
              <span
                id={`selection-bar-${choice}-description`}
                className="block text-[10.5px] leading-[1.55] text-text-faint"
              >
                {CHOICES[choice].description}
              </span>
            </span>
          </label>
        ))}
      </div>
      <p className="mt-2 text-[10.5px] leading-[1.55] text-text-faint">
        For this browser only. Shows while a Case is active in Birdbrain, and not in text you are
        editing.
      </p>
      {failed && (
        <p role="alert" className="mt-[6px] text-[11px] leading-[1.5] text-amber-500">
          The choice was not saved. Try again.
        </p>
      )}
    </section>
  )
}
