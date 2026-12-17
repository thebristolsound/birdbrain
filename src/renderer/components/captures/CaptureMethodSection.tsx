import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { AlertTriangle, ChevronDown, CircleHelp, Route } from 'lucide-react'
import type { Capture } from '@shared/types'
import { captureMethodFactsQueryOptions, capturesQueryOptions } from '@renderer/lib/api/captures'
import {
  CAPTURE_METHOD_DOCS_URL,
  NOT_RECORDED_TEXT,
  READING_TEXT,
  UNREADABLE_TEXT,
  WITHHELD_TEXT,
  captureMethodView,
  type FactRow,
  type FactValue,
  type Summary
} from '@renderer/components/captures/captureMethodModel'

interface Props {
  capture: Capture
  caseId: string
  // Opens the Chain of custody section, where the verification result is.
  onShowCustody: () => void
}

// The "How it was taken" section of Capture details (#1816): one line at rest naming the gaps an
// Operator would not expect, and the facts the signed entry records when open.
export function CaptureMethodSection({ capture, caseId, onShowCustody }: Props) {
  const [open, setOpen] = useState(false)
  const read = useQuery(captureMethodFactsQueryOptions(capture.id))
  const duplicate = capture.method === 'duplicate'
  const { data: captures } = useQuery({ ...capturesQueryOptions(caseId), enabled: duplicate })
  const sourceCitation = duplicate
    ? captures?.find(({ id }) => id === capture.duplicateOfCaptureId)?.exhibitCitation
    : undefined

  const view = read.isSuccess ? captureMethodView(capture, read.data, sourceCitation) : undefined
  const withheld = view?.kind === 'withheld'

  return (
    <section
      className="border-b border-border [&:last-child]:border-b-0"
      data-testid="capture-method-section"
    >
      <div className="flex items-center gap-2 px-5 pb-2 pt-3.5">
        <button
          onClick={() => setOpen((v) => !v)}
          disabled={withheld}
          aria-expanded={withheld ? undefined : open}
          data-testid="capture-method-toggle"
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          <Route className="h-3.5 w-3.5 shrink-0 text-text-muted" />
          <span className="text-[11px] font-semibold uppercase tracking-wider text-text-secondary">
            How it was taken
          </span>
        </button>
        <a
          href={CAPTURE_METHOD_DOCS_URL}
          target="_blank"
          rel="noopener noreferrer"
          aria-label="How Birdbrain records these facts, on the docs site"
          title="How Birdbrain records these facts, on the docs site"
          data-testid="capture-method-docs-link"
          className="text-text-muted hover:text-accent"
        >
          <CircleHelp className="h-3.5 w-3.5" />
        </a>
        {!withheld && (
          <button
            onClick={() => setOpen((v) => !v)}
            aria-label={open ? 'Collapse how it was taken' : 'Expand how it was taken'}
            className="text-text-muted hover:text-text-secondary"
          >
            <ChevronDown
              className={`h-3.5 w-3.5 transition-transform ${open ? '' : '-rotate-90'}`}
            />
          </button>
        )}
      </div>
      {read.isPending ? (
        <SummaryLine summary={{ tone: 'quiet', text: READING_TEXT }} />
      ) : !view || view.kind === 'unreadable' ? (
        <SummaryLine summary={{ tone: 'quiet', text: UNREADABLE_TEXT }} />
      ) : view.kind === 'withheld' ? (
        <>
          <p
            className="flex items-start gap-2 px-5 pb-3 text-xs leading-4 text-danger-fg"
            data-testid="capture-method-summary"
            data-tone="withheld"
          >
            <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" aria-hidden />
            <span>{WITHHELD_TEXT}</span>
          </p>
          <div className={ROW_CLASS}>
            <span className="text-text-muted">Chain of custody</span>
            <button
              type="button"
              onClick={onShowCustody}
              data-testid="capture-method-show-custody"
              className="justify-self-start text-accent underline underline-offset-2"
            >
              See the verification result
            </button>
          </div>
        </>
      ) : (
        <>
          <SummaryLine summary={view.summary} />
          {open && (
            <div data-testid="capture-method-body">
              {view.rows.map((row) => (
                <FactRowView key={row.key} row={row} />
              ))}
            </div>
          )}
        </>
      )}
    </section>
  )
}

const ROW_CLASS =
  'grid grid-cols-[104px_minmax(0,1fr)] items-start gap-2 border-t border-border px-5 py-1.5 text-[11px] leading-[15px]'

function SummaryLine({ summary: { tone, text } }: { summary: Summary }) {
  return (
    <p
      className="flex items-start gap-2 px-5 pb-3 text-xs leading-4"
      data-testid="capture-method-summary"
      data-tone={tone}
    >
      {tone === 'gaps' ? (
        <span className="mt-1 inline-block h-2 w-2 shrink-0 rounded-full border-[1.5px] border-warning-mark" />
      ) : (
        <span className="mt-[5px] inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-control" />
      )}
      <span className={tone === 'quiet' ? 'text-text-muted' : 'text-text-secondary'}>{text}</span>
    </p>
  )
}

// A recorded value, "None" included, in normal text; a fact the Capture did not record, italic
// and faint. Each carries its own test id, so the two are told apart by more than style.
export function FactValueText({ value }: { value: FactValue }) {
  if (!value.recorded) {
    return (
      <span className="italic text-text-faint" data-testid="fact-not-recorded">
        {NOT_RECORDED_TEXT}
      </span>
    )
  }
  return (
    <span className="text-text-primary [overflow-wrap:anywhere]" data-testid="fact-recorded">
      {value.text}
      {value.detail && <span className="text-text-muted"> · {value.detail}</span>}
    </span>
  )
}

function FactRowView({ row }: { row: FactRow }) {
  const [more, setMore] = useState(false)
  const { counts } = row
  return (
    <div className={ROW_CLASS} data-testid={`capture-method-row-${row.key}`}>
      <span className="text-text-muted" title={row.about}>
        {row.label}
      </span>
      <span className="flex min-w-0 flex-col gap-[3px]">
        <FactValueText value={row.value} />
        {counts && (
          <>
            <span className="text-text-muted" data-testid="capture-method-counts-in-view">
              {counts.inView}
            </span>
            {more && (
              <ul className="text-text-muted" data-testid="capture-method-more-counts">
                {counts.more.map(([label, value]) => (
                  <li key={label}>
                    {label} {value}
                  </li>
                ))}
                {counts.notes.map((note) => (
                  <li key={note}>{note}</li>
                ))}
              </ul>
            )}
            <button
              type="button"
              onClick={() => setMore((v) => !v)}
              aria-expanded={more}
              data-testid="capture-method-more-toggle"
              className="self-start text-accent underline underline-offset-2"
            >
              {more ? 'Fewer counts' : `${counts.more.length} more counts`}
            </button>
          </>
        )}
      </span>
    </div>
  )
}
