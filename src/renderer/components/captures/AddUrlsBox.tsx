import { useId, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Info, TriangleAlert } from 'lucide-react'
import { Button, Textarea } from '@renderer/components/ui'
import { useRecaptureMutations } from '@renderer/lib/api/recapture'
import { personasQueryOptions } from '@renderer/lib/api/personas'

interface AddUrlsBoxProps {
  caseId: string
  onQueued?: () => void
  onCancel?: () => void
}

interface Feedback {
  summary: string
  rejected: Array<{ url: string; reason: string }>
  // Main refused the whole call because the Persona was deleted; `summary` is its sentence.
  refused?: boolean
}

// The picker's value for "No Persona". The empty value is the unset picker a refusal leaves.
const NO_PERSONA = 'none'

// One entry per line. Splitting on any whitespace turned one malformed line
// into several rejections, none of which matched what the operator pasted.
function parseUrlEntries(value: string): string[] {
  return [
    ...new Set(
      value
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
    )
  ]
}

// Paste one or many URLs, one per line; they are captured silently in the
// background by the recapture queue. Rendered inside the Capture menu's dialog.
export function AddUrlsBox({ caseId, onQueued, onCancel }: AddUrlsBoxProps) {
  const pickerId = useId()
  const queryClient = useQueryClient()
  const [value, setValue] = useState('')
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [queued, setQueued] = useState(false)
  const [sending, setSending] = useState(false)
  const [choice, setChoice] = useState(NO_PERSONA)
  const { enqueue } = useRecaptureMutations(caseId)
  // While the list loads, or when it cannot be read, there is no Persona to offer.
  const { data: personas = [] } = useQuery(personasQueryOptions)
  const persona = personas.find(({ id }) => id === choice)
  // A chosen Persona the list no longer holds leaves the picker unset, so the next send waits
  // for the Operator to choose again rather than going out under none.
  const picked = choice === NO_PERSONA ? NO_PERSONA : (persona?.id ?? '')
  const showPicker = personas.length > 0 || picked === ''

  // Main refuses a call whose Persona was deleted by rejecting every address with one sentence.
  // The list is read again, which also stops the picker offering that Persona.
  async function deletedBeforeSend(
    personaId: string,
    accepted: number,
    rejected: Feedback['rejected']
  ): Promise<boolean> {
    if (accepted > 0 || rejected.length === 0) return false
    if (rejected.some(({ reason }) => reason !== rejected[0].reason)) return false
    // A list that cannot be read cannot show the Persona gone, so main's reasons are listed.
    const live = await queryClient
      .fetchQuery({ ...personasQueryOptions, staleTime: 0 })
      .catch(() => null)
    return live !== null && !live.some(({ id }) => id === personaId)
  }

  async function submit() {
    const urls = parseUrlEntries(value)
    if (urls.length === 0 || picked === '') return
    const sentPersona = persona
    setSending(true)
    try {
      const { accepted, rejected } = await enqueue.mutateAsync({
        urls,
        ...(sentPersona ? { personaId: sentPersona.id } : {})
      })
      if (sentPersona && (await deletedBeforeSend(sentPersona.id, accepted, rejected))) {
        setFeedback({ summary: rejected[0].reason, rejected: [], refused: true })
        return
      }
      const parts = [`${accepted} queued${sentPersona ? ` as ${sentPersona.label}` : ''}`]
      if (rejected.length > 0) parts.push(`${rejected.length} rejected`)
      setFeedback({ summary: parts.join(', '), rejected })
      if (accepted > 0) {
        setValue('')
        setQueued(true)
      }
      // Everything queued cleanly — dismiss the dialog. Keep it open when
      // some URLs were rejected so the feedback stays readable.
      if (accepted > 0 && rejected.length === 0) onQueued?.()
    } catch (err) {
      setFeedback({
        summary: err instanceof Error ? err.message : 'Failed to queue captures',
        rejected: []
      })
    } finally {
      setSending(false)
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <Textarea
        data-testid="add-urls-input"
        className="min-h-0 w-full resize-y py-1.5 text-xs"
        placeholder="Paste URLs to capture in the background, one per line..."
        rows={4}
        value={value}
        onChange={(e) => {
          setValue(e.target.value)
          setFeedback(null)
        }}
      />
      {showPicker && (
        <div className="grid grid-cols-[76px_minmax(0,1fr)] items-center gap-2.5">
          <label htmlFor={pickerId} className="text-xs text-text-muted">
            Capture as
          </label>
          <select
            id={pickerId}
            data-testid="add-urls-persona"
            value={picked}
            onChange={(e) => {
              setChoice(e.target.value)
              setFeedback(null)
            }}
            className="h-7 w-full rounded border border-input bg-surface px-2 text-xs text-text-primary"
          >
            {picked === '' && (
              <option value="" disabled>
                Choose a Persona
              </option>
            )}
            <option value={NO_PERSONA}>No Persona</option>
            {personas.map(({ id, label }) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
        </div>
      )}
      {persona && (
        <p
          data-testid="add-urls-persona-consequence"
          className="flex items-start gap-2 rounded bg-accent-subtle px-2.5 py-2 text-xs text-text-secondary"
        >
          <Info className="mt-px h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
          <span>
            Each site, and any site it embeds or redirects to, can receive the cookies{' '}
            {persona.label} holds for it. A sent request cannot be taken back.
          </span>
        </p>
      )}
      {feedback?.refused && (
        <p
          role="alert"
          data-testid="add-urls-refused"
          className="flex items-start gap-2 text-xs text-danger-fg"
        >
          <TriangleAlert className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{feedback.summary}</span>
        </p>
      )}
      {feedback && !feedback.refused && (
        <div data-testid="add-urls-feedback" className="text-xs text-text-secondary">
          <span className="font-medium text-text-primary">{feedback.summary}</span>
          {feedback.rejected.length > 0 && (
            <ul data-testid="add-urls-rejections" className="mt-1 flex flex-col gap-0.5">
              {feedback.rejected.map(({ url, reason }) => (
                <li key={url} className="min-w-0 break-all text-text-muted">
                  <span className="font-mono text-text-secondary">{url}</span>: {reason}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      <div className="flex justify-end gap-2">
        {/* Once Capture is pressed, dismissing leaves the sent request running, so the button
            reads Close: Cancel would claim to stop it. */}
        <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
          {queued || sending ? 'Close' : 'Cancel'}
        </Button>
        <Button
          type="button"
          size="sm"
          data-testid="add-urls-submit"
          disabled={enqueue.isPending || value.trim() === '' || picked === ''}
          onClick={submit}
        >
          Capture
        </Button>
      </div>
    </div>
  )
}
