import { useId, useState, type FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle } from 'lucide-react'
import type { Persona, PersonaImportResult } from '@shared/types'
import { refusalCode, type PersonaCookieSummary } from '@shared/ipc'
import { useTimeTick } from '@renderer/hooks/useTimeTick'
import { formatRelativeTime } from '@renderer/lib/formatRelativeTime'
import { cn } from '@renderer/lib/utils'
import {
  personaCookiesQueryOptions,
  personasQueryOptions,
  personaStorageStateQueryOptions,
  usePersonasMutations
} from '@renderer/lib/api/personas'
import { launchedBrowserStatusQueryOptions } from '@renderer/lib/api/launchedBrowser'
import { queryKeys } from '@renderer/lib/api/keys'
import { birdbrain } from '@renderer/lib/birdbrain'
import { useAppStore } from '@renderer/stores/appStore'
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label
} from '@renderer/components/ui'

// Settings → Personas (#1497, ADR-0030). A persona is a signed-in browser
// identity, yours or a pseudonym; the copy says so in those words (decision
// 2). Nothing exists until the operator adds one (decision 10), so the empty
// state is one button and a sentence. `nowMs` is the clock the rows judge an
// expiry against; tests pass it, and without it the section reads the time
// once a minute.
export function PersonasSection({ nowMs }: { nowMs?: number } = {}) {
  const tick = useTimeTick(60_000)
  const { data: personas } = useQuery(personasQueryOptions)
  const { data: storage } = useQuery(personaStorageStateQueryOptions)
  const { create, importCookies } = usePersonasMutations()
  const [adding, setAdding] = useState(false)
  const [newLabel, setNewLabel] = useState('')
  const [pendingDelete, setPendingDelete] = useState<Persona | null>(null)
  // The #414 acknowledgement, asked for only where safeStorage reports no key
  // and held for the session, so every import that follows is under the same
  // fact. The cookie store is unencrypted either way (persona cookies at-rest
  // assessment, 2026-10-11).
  const [unprotectedAcknowledged, setUnprotectedAcknowledged] = useState(false)
  const [lastImport, setLastImport] = useState<{
    personaId: string
    result: PersonaImportResult
  } | null>(null)
  const [importError, setImportError] = useState<{ personaId: string; message: string } | null>(
    null
  )

  // Unknown (still loading, or the read failed) blocks import like a missing
  // key does, so no cookie is written before the answer.
  const storageKnown = storage !== undefined
  const encryptionAvailable = storage?.encryptionAvailable ?? false
  const importBlocked = !storageKnown || (!encryptionAvailable && !unprotectedAcknowledged)

  async function submitCreate(e: FormEvent) {
    e.preventDefault()
    const label = newLabel.trim()
    if (!label) return
    await create.mutateAsync({ label })
    setNewLabel('')
    setAdding(false)
  }

  // A refused file carries a message naming the supported exports, shown on
  // the row; every other failure is left to the mutation toast.
  async function runImport(personaId: string) {
    setImportError(null)
    try {
      const result = await importCookies.mutateAsync(personaId)
      if (result) setLastImport({ personaId, result })
    } catch (err) {
      if (isUnsupportedFileError(err)) setImportError({ personaId, message: err.message })
    }
  }

  if (!personas) return <div className="text-text-muted">Loading...</div>

  return (
    <div className="space-y-4" data-testid="personas-section">
      <div>
        <h2 className="text-sm font-semibold text-text-primary">Personas</h2>
        <p className="mt-1 text-[11px] text-text-muted">
          A persona is a signed-in browser identity, yours or a pseudonym. Cookie files are read,
          loaded into the persona&rsquo;s browser session, and discarded; passwords are never
          stored.
        </p>
      </div>

      {/* Shown on every machine (ruling 10 of 2026-11-05): with cookie encryption
          off in the build, a key from safeStorage does not change what the warning says. */}
      <div
        role="alert"
        data-testid="persona-unprotected-warning"
        className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-[11px] text-text-secondary"
      >
        <div className="flex items-start gap-2">
          <AlertTriangle size={14} className="mt-0.5 shrink-0 text-warning-fg" />
          <div className="space-y-2">
            <p>
              Imported cookies sit on disk unencrypted, readable by anything that can read this
              user&rsquo;s files. This build of Birdbrain does not encrypt its cookie store.
            </p>
            {storageKnown && !encryptionAvailable && (
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  data-testid="persona-unprotected-acknowledge"
                  checked={unprotectedAcknowledged}
                  onChange={(e) => setUnprotectedAcknowledged(e.target.checked)}
                />
                I understand; allow cookie import anyway.
              </label>
            )}
          </div>
        </div>
      </div>

      {personas.length === 0 && !adding ? (
        <div
          data-testid="personas-empty"
          className="rounded-md border border-dashed border-border p-6 text-center"
        >
          <p className="text-xs text-text-muted">No personas yet.</p>
          <Button className="mt-3" data-testid="persona-add" onClick={() => setAdding(true)}>
            Add persona
          </Button>
        </div>
      ) : (
        <ul className="space-y-2" data-testid="personas-list">
          {personas.map((persona) => (
            <PersonaRow
              key={persona.id}
              persona={persona}
              nowMs={nowMs ?? tick}
              importBlocked={importBlocked}
              storageKnown={storageKnown}
              importing={importCookies.isPending && importCookies.variables === persona.id}
              lastImport={lastImport?.personaId === persona.id ? lastImport.result : null}
              importError={importError?.personaId === persona.id ? importError.message : null}
              onImport={() => void runImport(persona.id)}
              onDelete={() => setPendingDelete(persona)}
            />
          ))}
        </ul>
      )}

      {adding ? (
        <form onSubmit={(e) => void submitCreate(e)} className="flex items-end gap-2">
          <div className="flex-1">
            <Label className="text-xs font-medium text-text-secondary">Label</Label>
            <Input
              autoFocus
              value={newLabel}
              data-testid="persona-new-label"
              onChange={(e) => setNewLabel(e.target.value)}
              placeholder="e.g. Research account"
              className="bg-surface"
            />
          </div>
          <Button
            type="submit"
            data-testid="persona-create"
            disabled={!newLabel.trim() || create.isPending}
          >
            {create.isPending ? 'Creating…' : 'Create'}
          </Button>
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              setAdding(false)
              setNewLabel('')
            }}
          >
            Cancel
          </Button>
        </form>
      ) : (
        personas.length > 0 && (
          <Button variant="outline" data-testid="persona-add" onClick={() => setAdding(true)}>
            Add persona
          </Button>
        )
      )}

      {pendingDelete && (
        <DeletePersonaDialog
          open
          persona={pendingDelete}
          onOpenChange={(open) => {
            if (!open) setPendingDelete(null)
          }}
        />
      )}
    </div>
  )
}

interface PersonaRowProps {
  persona: Persona
  nowMs: number
  importBlocked: boolean
  storageKnown: boolean
  importing: boolean
  lastImport: PersonaImportResult | null
  importError: string | null
  onImport: () => void
  onDelete: () => void
}

function PersonaRow({
  persona,
  nowMs,
  importBlocked,
  storageKnown,
  importing,
  lastImport,
  importError,
  onImport,
  onDelete
}: PersonaRowProps) {
  const { update } = usePersonasMutations()
  const [label, setLabel] = useState(persona.label)
  const cookies = useQuery(personaCookiesQueryOptions(persona.id))
  // A failed read shows as unreadable even while an earlier answer is cached.
  const status =
    cookies.isError || !cookies.data
      ? null
      : describeCookies(cookies.data, persona.lastImportAt, nowMs)
  const statusId = useId()

  async function commitRename() {
    const next = label.trim()
    if (!next) {
      setLabel(persona.label)
      return
    }
    setLabel(next)
    if (next === persona.label) return
    await update.mutateAsync({ id: persona.id, label: next })
  }

  return (
    <li
      data-testid={`persona-row-${persona.id}`}
      className="rounded-md border border-border bg-surface p-3"
    >
      <div className="flex items-center gap-2">
        <Input
          value={label}
          aria-label="Persona label"
          data-testid="persona-label"
          onChange={(e) => setLabel(e.target.value)}
          onBlur={() => void commitRename()}
          className="flex-1 bg-surface"
        />
        <Button
          variant="outline"
          data-testid="persona-import"
          disabled={importBlocked || importing}
          aria-describedby={status?.hint ? statusId : undefined}
          className={cn(
            status?.hint === 'expiring' && 'ring-2 ring-accent ring-offset-2 ring-offset-surface'
          )}
          title={
            !storageKnown
              ? 'Checking whether import needs your acknowledgement'
              : importBlocked
                ? 'Acknowledge the warning above to import'
                : 'Load a cookie file into this persona'
          }
          onClick={onImport}
        >
          {importing ? 'Importing…' : 'Import cookies'}
        </Button>
        <Button variant="ghost" data-testid="persona-delete" onClick={onDelete}>
          Delete
        </Button>
      </div>
      {cookies.isError ? (
        <p
          role="alert"
          data-testid="persona-cookies"
          data-state="unreadable"
          className="mt-2 flex items-center gap-2 text-[11px] text-danger-fg"
        >
          <AlertTriangle size={12} className="shrink-0" aria-hidden />
          Could not read this Persona&rsquo;s cookies.
        </p>
      ) : status ? (
        <p
          id={statusId}
          data-testid="persona-cookies"
          data-state={status.hint ? 'hint' : 'held'}
          className={cn(
            'mt-2 flex items-center gap-2 text-[11px]',
            status.hint ? 'text-text-secondary' : 'text-text-muted'
          )}
        >
          <span
            aria-hidden
            className={cn(
              'shrink-0 rounded-full',
              // Forced colours drop a shadow and keep a border, so the ring has one there.
              status.hint
                ? 'h-2 w-2 shadow-[inset_0_0_0_1.5px_var(--color-warning-mark)] forced-colors:border-2'
                : 'h-1.5 w-1.5 bg-control'
            )}
          />
          {status.text}
        </p>
      ) : (
        <p
          data-testid="persona-cookies"
          data-state="loading"
          className="mt-2 flex h-4 items-center gap-2"
        >
          <span className="sr-only">Reading this Persona&rsquo;s cookies</span>
          <span aria-hidden className="h-2 w-[70px] rounded-sm bg-hover" />
          <span aria-hidden className="h-2 w-[140px] rounded-sm bg-hover" />
          <span aria-hidden className="h-2 w-[90px] rounded-sm bg-hover" />
        </p>
      )}
      {lastImport && (
        <p className="mt-1 text-[11px] text-text-muted" data-testid="persona-import-summary">
          {describeImport(lastImport)}
        </p>
      )}
      {importError && (
        <p
          role="alert"
          className="mt-1 text-[11px] text-danger-fg"
          data-testid="persona-import-error"
        >
          {importError}
        </p>
      )}
    </li>
  )
}

function isUnsupportedFileError(err: unknown): err is Error {
  return (
    err instanceof Error && refusalCode(err, 'persona:import') === 'PERSONA_COOKIE_FILE_UNSUPPORTED'
  )
}

const DAY_SECONDS = 86_400
const HINT_WINDOW_SECONDS = 7 * DAY_SECONDS
// formatRelativeTime turns to a date of its own format after this long.
const RELATIVE_WINDOW_MS = 7 * DAY_SECONDS * 1000

// Pinned to UTC, as the dates in formatRelativeTime are, so a row reads the
// same on every machine.
const DATE_FMT = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  timeZone: 'UTC'
})

interface CookieStatus {
  text: string
  // Set when the line tells the Operator to use the row's "Import cookies"
  // button: the session holds nothing, or its earliest expiry is within
  // seven days.
  hint: 'empty' | 'expiring' | null
}

// The row's one line: what the session holds now, when the earliest cookie
// expires, and when the last import ran.
function describeCookies(
  { count, earliestExpiry }: PersonaCookieSummary,
  lastImportAt: string | null,
  nowMs: number
): CookieStatus {
  const importedMs = lastImportAt === null ? NaN : new Date(lastImportAt).getTime()
  const imported = Number.isNaN(importedMs) ? '' : ` · imported ${importedWhen(importedMs, nowMs)}`
  if (count === 0) {
    // A Persona with an import on record can hold none, so empty is not "never imported".
    return imported
      ? { text: `No cookies now${imported}. Import cookies again.`, hint: 'empty' }
      : { text: 'No cookies yet. Import cookies to sign this Persona in.', hint: 'empty' }
  }
  const held = `${count} cookie${count === 1 ? '' : 's'}`
  if (earliestExpiry === null) {
    const none = count === 1 ? 'with no expiry date' : 'none with an expiry date'
    return { text: `${held}, ${none}${imported}`, hint: null }
  }
  const date = DATE_FMT.format(earliestExpiry * 1000)
  const secondsLeft = earliestExpiry - nowMs / 1000
  if (secondsLeft > HINT_WINDOW_SECONDS) {
    return { text: `${held} · earliest expiry ${date}${imported}`, hint: null }
  }
  if (secondsLeft <= 0) {
    return {
      text: `${held} · earliest expiry passed, ${date}. Import cookies again.`,
      hint: 'expiring'
    }
  }
  const days = Math.floor(secondsLeft / DAY_SECONDS)
  const left = days === 0 ? 'in less than a day' : `in ${days} day${days === 1 ? '' : 's'}`
  return {
    text: `${held} · earliest expiry ${left}, ${date}. Import cookies again before then.`,
    hint: 'expiring'
  }
}

function importedWhen(importedMs: number, nowMs: number): string {
  return nowMs - importedMs < RELATIVE_WINDOW_MS
    ? formatRelativeTime(new Date(importedMs).toISOString(), nowMs)
    : DATE_FMT.format(importedMs)
}

// Shown after an import in this visit, so the Operator sees exactly how many
// rows did not load.
function describeImport(lastImport: PersonaImportResult): string {
  const { accepted, rejected } = lastImport
  const skipped = rejected.length
    ? `, ${rejected.length} skipped (${summariseRejections(lastImport)})`
    : ''
  return `Imported ${accepted} cookie${accepted === 1 ? '' : 's'} just now${skipped}.`
}

function summariseRejections(result: PersonaImportResult): string {
  const counts = new Map<string, number>()
  for (const r of result.rejected) counts.set(r.reason, (counts.get(r.reason) ?? 0) + 1)
  const labels: Record<string, string> = {
    malformed: 'malformed',
    expired: 'expired',
    'unknown-same-site': 'unknown SameSite',
    'rejected-by-session': 'refused by the browser'
  }
  return [...counts.entries()].map(([reason, n]) => `${n} ${labels[reason] ?? reason}`).join(', ')
}

interface DeletePersonaDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  persona: Persona
}

const BROWSER_OPEN = 'PERSONA_BROWSER_OPEN'

// The delete, as `usePersonasMutations().remove` makes it, except that main's refusal while the
// Persona's browser holds the slot resolves: state 15 answers it, so the app's failure toast is
// left to every other error.
function useDeletePersona() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: string) =>
      birdbrain.persona.delete(id).catch((err: unknown) => {
        if (refusalCode(err, 'persona:delete') === BROWSER_OPEN) return BROWSER_OPEN
        throw err
      }),
    // The list alone, for the reason `usePersonasMutations` gives.
    onSuccess: (result) => {
      if (result !== BROWSER_OPEN) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.personas, exact: true })
      }
    },
    meta: { action: 'delete persona' }
  })
}

// Confirmed because the delete is the security action (ADR-0030, decision
// 4): it empties the persona's browser session. The row is kept so historic
// captures keep their label; the copy says both.
export function DeletePersonaDialog({ open, onOpenChange, persona }: DeletePersonaDialogProps) {
  const remove = useDeletePersona()
  const { data: status } = useQuery(launchedBrowserStatusQueryOptions)
  const setStopConfirmOpen = useAppStore((s) => s.setStopConfirmOpen)
  // Main refuses the delete while it holds this Persona's launched browser; a status read before
  // main's next push can still miss it.
  const [refused, setRefused] = useState(false)
  const launched =
    status && status.state !== 'none' && status.state !== 'closed' ? status : undefined

  async function handleDelete() {
    let result: Awaited<ReturnType<typeof remove.mutateAsync>>
    try {
      result = await remove.mutateAsync(persona.id)
    } catch {
      return
    }
    if (result === BROWSER_OPEN) setRefused(true)
    else onOpenChange(false)
  }

  // State 15 (`1q`): the Persona's browser is starting, open or closing.
  if (refused || launched?.browser.persona?.id === persona.id) {
    return (
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent onClose={() => onOpenChange(false)} data-testid="delete-persona-refused">
          <DialogHeader>
            <DialogTitle>{persona.label}&rsquo;s browser is open</DialogTitle>
            <DialogDescription>
              End the Capture Session before deleting this Persona.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            {/* The stop confirmation asks only while the browser is open. */}
            {launched?.state === 'open' && (
              <Button
                onClick={() => {
                  onOpenChange(false)
                  setStopConfirmOpen(true)
                }}
              >
                End Capture Session…
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    )
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent onClose={() => onOpenChange(false)} data-testid="delete-persona-dialog">
        <DialogHeader>
          <DialogTitle>Delete &lsquo;{persona.label}&rsquo;?</DialogTitle>
          <DialogDescription>
            Every cookie and any other browser data held for &lsquo;{persona.label}&rsquo; is
            cleared from this machine, and the persona leaves every picker. Captures already made
            with it keep its name. This cannot be undone.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            variant="outline"
            data-testid="delete-persona-cancel"
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button
            variant="destructive"
            data-testid="delete-persona-confirm"
            disabled={remove.isPending}
            onClick={() => void handleDelete()}
          >
            {remove.isPending ? 'Deleting…' : `Delete '${persona.label}'`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
