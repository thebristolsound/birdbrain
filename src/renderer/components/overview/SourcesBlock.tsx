interface SourceRow {
  host: string
  count: number
}

interface SourcesBlockProps {
  sources: SourceRow[]
}

export function SourcesBlock({ sources }: SourcesBlockProps) {
  if (sources.length === 0) {
    return <p className="font-body text-xs text-text-faint">No sources captured yet.</p>
  }
  const max = Math.max(...sources.map((s) => s.count))
  return (
    <div className="flex flex-col gap-2.5">
      {sources.map((s) => (
        <div key={s.host} className="flex items-center gap-2.5">
          <span
            data-testid="overview-source-dot"
            className="h-[7px] w-[7px] shrink-0 rounded-full bg-accent"
          />
          <span className="w-36 shrink-0 truncate font-mono text-xs text-text-secondary">
            {s.host}
          </span>
          <div className="h-1.5 flex-1 overflow-hidden rounded-sm bg-elevated">
            <div
              data-testid="overview-source-bar"
              className="h-full rounded-sm bg-accent/75"
              style={{ width: `${(s.count / max) * 100}%` }}
            />
          </div>
          <span className="w-5 shrink-0 text-right font-mono text-xs text-text-muted">
            {s.count}
          </span>
        </div>
      ))}
    </div>
  )
}
