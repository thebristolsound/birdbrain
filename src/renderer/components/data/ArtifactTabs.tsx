import { useState, type ReactNode } from 'react'
import { TriangleAlert, X } from 'lucide-react'
import { cn } from '@renderer/lib/utils'

export interface ArtifactTab {
  id: string
  label: string
  content: ReactNode
}

// One line under the file's name: what its last check found, or another fact worth seeing first.
export interface ArtifactNote {
  text: string
  tone: 'danger' | 'warning' | null
}

interface ArtifactTabsProps {
  title: string
  // What the file is: its Exhibit number, kind and date.
  subtitle: string
  notes: ArtifactNote[]
  tabs: ArtifactTab[]
  actions?: ReactNode
  onClose: () => void
}

// The selected file's details, below the table. A tab absent from `tabs` is absent, not empty
// (#1150): the strip only ever shows tabs with data.
export function ArtifactTabs({
  title,
  subtitle,
  notes,
  tabs,
  actions,
  onClose
}: ArtifactTabsProps) {
  // Only a tab the operator picked is remembered. Until then the strip shows
  // the leading tab, which it re-reads as tabs arrive: latching whatever
  // existed at mount opened it on the second tab once the text loaded (#1552).
  const [picked, setPicked] = useState<string | null>(null)
  const current = tabs.find((tab) => tab.id === picked) ?? tabs[0]

  return (
    <section
      aria-label={`Details of ${title}`}
      className="flex min-h-0 min-w-0 flex-[1.6] flex-col border-t border-border bg-surface"
      data-testid="artifact-tabs"
    >
      <div className="flex shrink-0 items-start gap-2 border-b border-border px-3.5 py-2">
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-[13px] font-semibold text-text-primary" title={title}>
            {title}
          </h3>
          <p className="truncate text-xs text-text-muted" data-testid="artifact-tabs-subtitle">
            {subtitle}
          </p>
          {notes.map(({ text, tone }) => (
            <p
              key={text}
              className={cn(
                'mt-0.5 flex items-start gap-1.5 text-xs',
                tone === 'danger'
                  ? 'text-danger-fg'
                  : tone === 'warning'
                    ? 'text-warning-fg'
                    : 'text-text-muted'
              )}
              data-testid="artifact-note"
            >
              {tone && <TriangleAlert aria-hidden size={12} className="mt-0.5 shrink-0" />}
              <span className="min-w-0 wrap-anywhere">{text}</span>
            </p>
          ))}
        </div>
        {actions}
        <button
          type="button"
          aria-label="Close details"
          onClick={onClose}
          className="grid h-7 w-7 shrink-0 place-items-center rounded text-text-muted hover:bg-elevated hover:text-text-primary"
          data-testid="close-details"
        >
          <X size={14} strokeWidth={2} />
        </button>
      </div>
      <div
        role="tablist"
        aria-label={`Details of ${title}`}
        className="flex h-[34px] shrink-0 items-center gap-0.5 border-b border-border bg-canvas px-2.5"
      >
        {tabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={tab.id === current?.id}
            onClick={() => setPicked(tab.id)}
            className={cn(
              'h-6 shrink-0 whitespace-nowrap rounded px-[11px] text-xs',
              tab.id === current?.id
                ? 'bg-elevated font-semibold text-text-primary'
                : 'font-medium text-text-muted hover:text-text-primary'
            )}
          >
            {tab.label}
          </button>
        ))}
      </div>
      <div className="min-h-0 flex-1 overflow-auto">{current?.content}</div>
    </section>
  )
}
