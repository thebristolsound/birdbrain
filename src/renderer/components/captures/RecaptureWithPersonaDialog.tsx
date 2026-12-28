import { useId, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Info, Loader2, TriangleAlert } from 'lucide-react'
import type { EnqueueResult } from '@shared/ipc'
import type { Persona } from '@shared/types'
import {
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@renderer/components/ui'
import { capturesQueryOptions } from '@renderer/lib/api/captures'
import { personaCookiesQueryOptions, personasQueryOptions } from '@renderer/lib/api/personas'
import { useRecaptureMutations } from '@renderer/lib/api/recapture'
import { ContactStoppedError } from '@renderer/lib/vpnWarning'
import { cn } from '@renderer/lib/utils'

interface RecaptureWithPersonaDialogProps {
  caseId: string
  // Every Capture the action was opened on. The send names exactly these.
  captureIds: string[]
  open: boolean
  onOpenChange: (open: boolean) => void
}

// "Recapture with Persona…" in the details menu, the selection bar and the row menu: one
// Persona for every Capture the action was opened on (#1499). It cannot send at "No Persona",
// which the one-click Recapture already covers.
export function RecaptureWithPersonaDialog({
  caseId,
  captureIds,
  open,
  onOpenChange
}: RecaptureWithPersonaDialogProps) {
  // The closing animation keeps the old content mounted, and an opening inside it reuses that
  // content, so each opening gets a body of its own and starts again at No Persona, as
  // PasteUrlsDialog does for its box.
  const [wasOpen, setWasOpen] = useState(open)
  const [opening, setOpening] = useState(0)
  if (open !== wasOpen) {
    setWasOpen(open)
    if (open) setOpening(opening + 1)
  }

  function close() {
    onOpenChange(false)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        onClose={close}
        className="w-[440px] max-w-[440px]"
        data-testid="recapture-persona-dialog"
      >
        <RecaptureWithPersonaContent
          key={opening}
          caseId={caseId}
          captureIds={captureIds}
          onClose={close}
        />
      </DialogContent>
    </Dialog>
  )
}

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`
}

function siteOf(url: string): string {
  try {
    return new URL(url).hostname || url
  } catch {
    return url
  }
}

// Keeps both ends of a long address, where its host and its last path segment are.
function truncateMiddle(text: string, max = 56): string {
  if (text.length <= max) return text
  const head = Math.ceil((max - 1) / 2)
  const tail = Math.floor((max - 1) / 2)
  return `${text.slice(0, head)}…${text.slice(text.length - tail)}`
}

// One Capture is named by its address; several by their count and site, or by how many sites.
function subtitleFor(count: number, urls: string[], sites: string[]): string {
  if (count === 1 && urls.length === 1) return truncateMiddle(urls[0])
  const captures = plural(count, 'Capture')
  if (sites.length === 1) return `${captures} · ${sites[0]}`
  if (sites.length > 1) return `${captures} · ${sites.length} sites`
  return captures
}

function consequenceFor(label: string, sites: string[]): string {
  const who =
    sites.length === 1
      ? `${sites[0]} receives`
      : sites.length > 1
        ? `Each of these ${sites.length} sites receives`
        : 'Each site receives'
  return `${who} ${label}’s cookies, and a sent request cannot be taken back.`
}

interface Sent {
  label: string
  result: EnqueueResult
}

function RecaptureWithPersonaContent({
  caseId,
  captureIds,
  onClose
}: {
  caseId: string
  captureIds: string[]
  onClose: () => void
}) {
  const group = useId()
  const queryClient = useQueryClient()
  // An unread or failed list offers no Persona, so nothing can be sent under one.
  const { data: personas = [] } = useQuery(personasQueryOptions)
  const { data: captures = [] } = useQuery(capturesQueryOptions(caseId))
  const { enqueueCaptures } = useRecaptureMutations(caseId)
  const [choice, setChoice] = useState<string | null>(null)
  const [sent, setSent] = useState<Sent | null>(null)
  const [error, setError] = useState<string | null>(null)
  // Main's sentence for a send it refused because the chosen Persona was deleted.
  const [refusal, setRefusal] = useState<string | null>(null)

  const persona = personas.find(({ id }) => id === choice)
  const urls = captureIds.flatMap((id) => captures.find((c) => c.id === id)?.url ?? [])
  const sites = [...new Set(urls.map(siteOf))]
  const subtitle = subtitleFor(captureIds.length, urls, sites)
  const pending = enqueueCaptures.isPending
  const settled = sent !== null

  function choose(id: string | null) {
    setChoice(id)
    setRefusal(null)
  }

  // Nothing was queued, so the Operator is back at the choice, without the deleted Persona. Its
  // row is dropped here because a list that cannot be read again keeps the old rows, and only the
  // list is read again: main refuses to describe a Persona that is gone.
  function returnToChoice(deletedId: string, sentence: string) {
    const { queryKey } = personasQueryOptions
    queryClient.setQueryData(queryKey, (rows) => rows?.filter(({ id }) => id !== deletedId))
    void queryClient.invalidateQueries({ queryKey, exact: true })
    setChoice(null)
    setRefusal(sentence)
  }

  function send() {
    if (!persona || pending || settled) return
    const { id, label } = persona
    setError(null)
    enqueueCaptures.mutate(
      { captureIds, personaId: id },
      {
        onSuccess: (result) => {
          if (result.personaDeleted !== undefined) returnToChoice(id, result.personaDeleted)
          else setSent({ label, result })
        },
        onError: (err) => {
          // Stopped at the VPN warning: nothing was sent, and nothing failed.
          if (err instanceof ContactStoppedError) return
          setError(err instanceof Error ? err.message : 'Recapture failed')
        }
      }
    )
  }

  return (
    <>
      <DialogHeader className="mb-3 space-y-1">
        <DialogTitle>Recapture with a Persona</DialogTitle>
        <p
          data-testid="recapture-persona-subtitle"
          title={urls.length === 1 ? urls[0] : undefined}
          className="truncate text-xs text-text-muted"
        >
          {subtitle}
        </p>
      </DialogHeader>
      <div role="radiogroup" aria-label="Persona" className="flex flex-col gap-0.5">
        <PersonaOption
          group={group}
          label="No Persona"
          checked={choice === null}
          disabled={pending || settled}
          onChoose={() => choose(null)}
        />
        {personas.map((option) => (
          <PersonaOption
            key={option.id}
            group={group}
            label={option.label}
            persona={option}
            checked={choice === option.id}
            disabled={pending || settled}
            onChoose={() => choose(option.id)}
          />
        ))}
      </div>
      {persona ? (
        <p
          data-testid="recapture-persona-consequence"
          className="mt-3 flex items-start gap-2 rounded bg-accent-subtle px-2.5 py-2 text-xs text-text-secondary"
        >
          <Info className="mt-px h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
          <span>{consequenceFor(persona.label, sites)}</span>
        </p>
      ) : (
        <p data-testid="recapture-persona-none" className="mt-3 text-xs text-text-muted">
          Choose a Persona. Recapture already captures with none.
        </p>
      )}
      {refusal && (
        <p role="alert" className="mt-3 flex items-start gap-2 text-xs text-danger-fg">
          <TriangleAlert className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{refusal}</span>
        </p>
      )}
      {sent && <SentSummary sent={sent} />}
      {error && (
        <p role="alert" className="mt-3 text-xs text-danger-fg">
          {error}
        </p>
      )}
      <DialogFooter className="mt-4 items-center">
        {pending && (
          <span className="mr-auto text-xs text-text-muted">Queueing {captureIds.length}…</span>
        )}
        <Button type="button" variant="ghost" size="sm" onClick={onClose}>
          {settled ? 'Close' : 'Cancel'}
        </Button>
        {!settled && (
          <Button
            type="button"
            size="sm"
            data-testid="recapture-persona-send"
            disabled={!persona || pending}
            onClick={send}
          >
            {pending && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
            {persona ? `Recapture as ${persona.label}` : 'Recapture'}
          </Button>
        )}
      </DialogFooter>
    </>
  )
}

function PersonaOption({
  group,
  label,
  persona,
  checked,
  disabled,
  onChoose
}: {
  group: string
  label: string
  persona?: Persona
  checked: boolean
  disabled: boolean
  onChoose: () => void
}) {
  return (
    <label
      className={cn(
        'flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-xs text-text-primary',
        checked ? 'bg-accent-subtle' : 'hover:bg-elevated'
      )}
    >
      <input type="radio" name={group} checked={checked} disabled={disabled} onChange={onChoose} />
      <span className="min-w-0 truncate" title={label}>
        {label}
      </span>
      {persona && <CookieCount persona={persona} />}
    </label>
  )
}

// The Settings row's words for a Persona's cookies, shortened; nothing while the count loads or
// when it cannot be read.
function CookieCount({ persona }: { persona: Persona }) {
  const { data } = useQuery(personaCookiesQueryOptions(persona.id))
  if (!data) return null
  const text =
    data.count > 0
      ? plural(data.count, 'cookie')
      : persona.lastImportAt === null
        ? 'none imported'
        : 'no cookies now'
  return <span className="ml-auto shrink-0 text-text-faint">{text}</span>
}

function SentSummary({ sent: { label, result } }: { sent: Sent }) {
  const { accepted, rejected } = result
  const summary = [`${accepted} queued as ${label}`]
  if (rejected.length > 0) summary.push(`${rejected.length} rejected`)
  return (
    <div data-testid="recapture-persona-result" className="mt-3 flex flex-col gap-1 text-xs">
      <span className="font-medium text-text-primary">{summary.join(', ')}</span>
      {rejected.length > 0 && (
        <ul data-testid="recapture-persona-rejections" className="flex flex-col gap-0.5">
          {rejected.map(({ url, reason }, index) => (
            <li key={`${index}-${url}`} className="min-w-0 break-all text-text-muted">
              <span className="font-mono text-text-secondary">{url}</span> · {reason}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
