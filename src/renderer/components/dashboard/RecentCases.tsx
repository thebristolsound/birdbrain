import { Plus } from 'lucide-react'
import { motion } from 'motion/react'
import type { Case } from '@shared/types'
import { ReadFailed, type ReadFailure } from '@renderer/components/ui'
import { presets } from '@renderer/lib/motion'
import { useScreenEntrance } from '@renderer/lib/motion/entrance'
import { CaseCard } from '@renderer/components/dashboard/CaseCard'
import { OlderCases, RECENT_CASE_COUNT } from '@renderer/components/dashboard/OlderCases'

interface RecentCasesProps {
  /** Undefined until the read succeeds, so the count badge never claims 0 Cases. */
  cases: Case[] | undefined
  /** Undefined until the read succeeds: each Case then shows its count as unknown. */
  captureCounts: Record<string, number> | undefined
  casesFailure?: ReadFailure | null
  countsFailure?: ReadFailure | null
  onSelectCase: (id: string) => void
  onNewCase: () => void
  onRenameCase: (id: string, name: string) => void
  onDeleteCase: (id: string) => void
}

export function RecentCases({
  cases,
  captureCounts,
  casesFailure,
  countsFailure,
  onSelectCase,
  onNewCase,
  onRenameCase,
  onDeleteCase
}: RecentCasesProps) {
  const entering = useScreenEntrance('dashboard')
  return (
    <section className="px-8 pb-12">
      <div className="max-w-5xl mx-auto">
        <div className="flex items-center gap-3 mb-6">
          <h2 className="font-display font-bold text-lg tracking-tight text-text-primary">
            Recent Cases
          </h2>
          {cases && (
            <span className="rounded-full border border-border-strong bg-surface px-2 py-0.5 text-[10px] font-medium tabular-nums text-text-muted">
              {cases.length} {cases.length === 1 ? 'case' : 'cases'}
            </span>
          )}
        </div>

        {/* One failure at a time: with no Cases on screen, their counts are not missed. */}
        {countsFailure && !casesFailure && (
          <ReadFailed {...countsFailure} compact className="mb-4" />
        )}

        {/* Equal rows, so the tile keeps a card's height in the two-column layout, where two Cases
            leave it a row of its own. */}
        <div
          className={`grid auto-rows-fr grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-5 ${entering ? 'screen-stagger' : ''}`}
        >
          {casesFailure && (
            <div className="flex items-center justify-center rounded-2xl border border-border bg-card lg:col-span-3">
              <ReadFailed {...casesFailure} />
            </div>
          )}
          {cases?.slice(0, RECENT_CASE_COUNT).map((c) => (
            <div key={c.id}>
              <CaseCard
                caseData={c}
                isRecording={false}
                isActive={false}
                captureCount={captureCounts && (captureCounts[c.id] ?? 0)}
                onClick={() => onSelectCase(c.id)}
                onRename={onRenameCase}
                onDelete={onDeleteCase}
              />
            </div>
          ))}

          {/* The grid's entrance animates the transform of its direct children, which the hover lift
              also sets, so the tile sits in a wrapper as the cards do. */}
          <div>
            <motion.button
              type="button"
              onClick={onNewCase}
              {...presets.cardHover}
              className="new-case-card group flex h-full w-full cursor-pointer flex-col items-center justify-center rounded-2xl border-2 border-dashed p-5 text-center transition-[background-color,border-color,box-shadow]"
            >
              <span className="mb-4 flex h-12 w-12 items-center justify-center rounded-2xl border border-accent/20 bg-accent-subtle">
                <Plus className="h-6 w-6 text-accent transition-transform duration-300 group-hover:rotate-90" />
              </span>
              <span className="mb-1 block font-display text-sm font-bold text-accent">
                New Case
              </span>
              <span className="block text-[11px] leading-relaxed text-accent">
                Start a fresh case with
                <br />
                guided setup
              </span>
            </motion.button>
          </div>
        </div>

        {cases && (
          <OlderCases
            cases={cases}
            captureCounts={captureCounts}
            onSelectCase={onSelectCase}
            onRenameCase={onRenameCase}
            onDeleteCase={onDeleteCase}
          />
        )}
      </div>
    </section>
  )
}
