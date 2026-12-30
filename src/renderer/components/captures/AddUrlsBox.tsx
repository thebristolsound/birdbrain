import { useId, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Info, TriangleAlert } from 'lucide-react'
import type { EnqueueResult } from '@shared/ipc'
import { NO_OPERATOR_NAME } from '@shared/constants'
import { Button, Textarea } from '@renderer/components/ui'
import { parsePastedUrls, pasteProblems } from '@renderer/components/captures/pastedUrls'
import { useRecaptureMutations } from '@renderer/lib/api/recapture'
import { personasQueryOptions } from '@renderer/lib/api/personas'
import { ContactStoppedError } from '@renderer/lib/vpnWarning'

interface AddUrlsBoxProps {
  caseId: string
  onQueued?: () => void
  onCancel?: () => void
}

type Rejection = EnqueueResult['rejected'][number]

interface Feedback {
  summary: string
  // The addresses an ignore rule refused, and the ones refused for any other cause.
  ignored?: string[]
  rejected?: Rejection[]
  // Main refused the whole list or the call failed, and `summary` is all the dialog says.
  refused?: boolean
}

// The picker's value for "No Persona". The empty value is the unset picker a refusal leaves.
const NO_PERSONA = 'none'

// Main answers with a reason's text alone, so these two are told apart by it: the start of
// `blockedSkipReason`, before the rule's pattern, and the message of `OperatorNameRequiredError`.
const IGNORED_BY_RULE = 'Ignored by your rule '
const OPERATOR_NAME_REQUIRED = 'Operator name required'

// Main can fail after it stored the list, so a failed call does not mean that nothing was queued.
const NO_ANSWER =
  'Birdbrain did not answer. Your list is still here, but it may already be queued, and sending it again can capture every address twice.'
// The app's own notice for that call, which also shows when the Operator closed the dialog while
// the call ran. The dialog's text is gone by then.
const NO_ANSWER_NOTICE = 'Birdbrain did not answer. The list you pasted may already be queued.'

// Paste one or many URLs, one per line; they are captured silently in the
// background by the recapture queue. Rendered inside the Capture menu's dialog.
export function AddUrlsBox({ caseId, onQueued, onCancel }: AddUrlsBoxProps) {
  const pickerId = useId()
  const countId = useId()
  const queryClient = useQueryClient()
  const [value, setValue] = useState('')
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [queued, setQueued] = useState(false)
  const [sending, setSending] = useState(false)
  const [choice, setChoice] = useState(NO_PERSONA)
  const { enqueue } = useRecaptureMutations(caseId, { failure: NO_ANSWER_NOTICE })
  // While the list loads, or when it cannot be read, there is no Persona to offer.
  const { data: personas = [] } = useQuery(personasQueryOptions)
  const persona = personas.find(({ id }) => id === choice)
  // A chosen Persona the list no longer holds leaves the picker unset, so the next send waits
  // for the Operator to choose again rather than going out under none.
  const picked = choice === NO_PERSONA ? NO_PERSONA : (persona?.id ?? '')
  const showPicker = personas.length > 0 || picked === ''
  const pasted = parsePastedUrls(value)
  const problems = pasteProblems(pasted)
  const count = pasted.urls.length

  // Main refuses a call whose Persona was deleted by rejecting every address with one sentence.
  // The list is read again, which also stops the picker offering that Persona.
  async function deletedBeforeSend(
    personaId: string,
    accepted: number,
    rejected: Rejection[]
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
    const { urls, unreadable } = pasted
    if (urls.length === 0 || picked === '') return
    const sentPersona = persona
    setSending(true)
    try {
      const { accepted, rejected } = await enqueue.mutateAsync({
        urls,
        ...(sentPersona ? { personaId: sentPersona.id } : {})
      })
      // The gate refuses every address of a call alike, so the first reason speaks for all.
      if (accepted === 0 && rejected[0]?.reason === OPERATOR_NAME_REQUIRED) {
        setFeedback({ summary: NO_OPERATOR_NAME, refused: true })
        return
      }
      if (sentPersona && (await deletedBeforeSend(sentPersona.id, accepted, rejected))) {
        setFeedback({ summary: rejected[0].reason, refused: true })
        return
      }
      const ignored = rejected.filter(({ reason }) => reason.startsWith(IGNORED_BY_RULE))
      const others = rejected.filter(({ reason }) => !reason.startsWith(IGNORED_BY_RULE))
      const parts = [`${accepted} queued${sentPersona ? ` as ${sentPersona.label}` : ''}`]
      if (ignored.length > 0) parts.push(`${ignored.length} ignored by your rules`)
      if (others.length > 0) parts.push(`${others.length} rejected`)
      setFeedback({
        summary: parts.join(', '),
        ignored: ignored.map(({ url }) => url),
        rejected: others
      })
      if (accepted > 0) {
        // The lines that were not sent stay, for the Operator to correct.
        setValue(unreadable.map(({ text }) => text).join('\n'))
        setQueued(true)
      }
      // Every address queued and no unreadable line: dismiss the dialog. It stays open while an
      // address was refused or a line is unreadable, so the Operator can read which.
      if (accepted > 0 && rejected.length === 0 && unreadable.length === 0) onQueued?.()
    } catch (err) {
      // Stopped at the VPN warning: nothing was sent, and nothing failed.
      if (err instanceof ContactStoppedError) setFeedback({ summary: err.message })
      else setFeedback({ summary: NO_ANSWER, refused: true })
    } finally {
      setSending(false)
    }
  }

  const { ignored = [], rejected = [] } = feedback ?? {}

  return (
    <div className="flex flex-col gap-3">
      <Textarea
        data-testid="add-urls-input"
        aria-describedby={countId}
        className="max-h-80 min-h-0 w-full resize-y py-1.5 font-mono text-[11px] placeholder:font-sans"
        placeholder="Paste URLs to capture in the background, one per line..."
        rows={4}
        value={value}
        onChange={(e) => {
          setValue(e.target.value)
          setFeedback(null)
        }}
      />
      {value.trim() !== '' && (
        <div id={countId} data-testid="add-urls-count" className="flex flex-col gap-0.5">
          <p className="text-xs font-medium text-text-primary">
            {count} {count === 1 ? 'address' : 'addresses'} to queue
          </p>
          {problems && <p className="text-[11px] text-text-muted">{problems}</p>}
        </div>
      )}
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
          {(ignored.length > 0 || rejected.length > 0) && (
            // Bounded, so that a long list leaves the buttons on screen; a Tab stop, so that it
            // scrolls from the keyboard.
            <div
              role="region"
              aria-label="Addresses not queued"
              tabIndex={0}
              className="mt-1 flex max-h-40 flex-col gap-1 overflow-y-auto"
            >
              {ignored.length > 0 && (
                <p
                  data-testid="add-urls-ignored"
                  className="font-mono text-[11px] wrap-anywhere text-text-muted"
                >
                  {ignored.join(' · ')}
                </p>
              )}
              {rejected.length > 0 && (
                <ul data-testid="add-urls-rejections" className="flex flex-col gap-0.5">
                  {rejected.map(({ url, reason }) => (
                    <li key={url} className="min-w-0 break-all text-text-muted">
                      <span className="font-mono text-text-secondary">{url}</span>: {reason}
                    </li>
                  ))}
                </ul>
              )}
            </div>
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
          disabled={enqueue.isPending || count === 0 || picked === ''}
          onClick={submit}
        >
          Capture {count}
        </Button>
      </div>
    </div>
  )
}
