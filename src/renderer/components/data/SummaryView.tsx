import type { ReactNode } from 'react'
import { ChevronRight, TriangleAlert } from 'lucide-react'
import { ReadFailed, SectionLabel, type ReadFailure } from '@renderer/components/ui'
import { cn } from '@renderer/lib/utils'
import { DirRow } from '@renderer/components/data/IndicatorsView'
import type { SummaryLine, SummaryTarget } from '@renderer/components/data/summaryModel'

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section aria-labelledby={`summary-${id}`} className="mb-6" data-testid={`summary-${id}`}>
      <h3 id={`summary-${id}`}>
        <SectionLabel className="px-4 pb-2">{title}</SectionLabel>
      </h3>
      <div className="border-y border-border">{children}</div>
    </section>
  )
}

function Lines({
  lines,
  onOpen
}: {
  lines: SummaryLine[]
  onOpen: (target: SummaryTarget) => void
}) {
  return lines.map(({ id, text, detail, aside, tone, target }) => (
    <DirRow key={id} selected={false} onClick={() => onOpen(target)}>
      {tone && (
        <TriangleAlert
          aria-hidden
          size={13}
          strokeWidth={1.8}
          className={cn(
            'mt-[3px] shrink-0 self-start',
            tone === 'danger' ? 'text-danger-fg' : 'text-warning-fg'
          )}
        />
      )}
      <span className="min-w-0 flex-1 text-[13px]" data-testid={`summary-line-${id}`}>
        <span className="block break-words">{text}</span>
        {detail && <span className="block text-xs text-text-muted">{detail}</span>}
      </span>
      {aside && <span className="shrink-0 text-xs text-text-muted">{aside}</span>}
      <ChevronRight aria-hidden size={12} strokeWidth={1.8} className="shrink-0 text-text-faint" />
    </DirRow>
  ))
}

/** What the Data screen opens on: problems, things to do and Selector matches, each as a route. */
export function SummaryView({
  problems,
  noProblems,
  manifestFailure,
  toDo,
  selectors,
  onOpen
}: {
  problems: SummaryLine[]
  // What stands for the problems when there are none, or null for nothing.
  noProblems: string | null
  manifestFailure: ReadFailure | null
  toDo: SummaryLine[]
  selectors: SummaryLine[]
  onOpen: (target: SummaryTarget) => void
}) {
  return (
    <div className="min-h-0 flex-1 overflow-y-auto pt-5" data-testid="summary-view">
      <div className="max-w-3xl">
        {problems.length > 0 || manifestFailure ? (
          <Section id="problems" title="Problems">
            {manifestFailure && <ReadFailed {...manifestFailure} compact className="px-4 py-2.5" />}
            <Lines lines={problems} onOpen={onOpen} />
          </Section>
        ) : (
          noProblems && (
            <p
              className="mb-6 px-4 text-[13px] text-text-secondary"
              data-testid="summary-no-problems"
            >
              {noProblems}
            </p>
          )
        )}
        {toDo.length > 0 && (
          <Section id="to-do" title="To do">
            <Lines lines={toDo} onOpen={onOpen} />
          </Section>
        )}
        {selectors.length > 0 && (
          <Section id="selectors" title="Selector matches">
            <Lines lines={selectors} onOpen={onOpen} />
          </Section>
        )}
      </div>
    </div>
  )
}
