import { useId, useState, type FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, ChevronDown, LoaderCircle } from 'lucide-react'
import {
  seedingBrowsers,
  type CookieRejection,
  type CookieRejectionReason,
  type KeptSignIn,
  type Persona,
  type PersonaBrowserImportResult,
  type PersonaImportResult,
  type PersonaProfileStore,
  type PersonaProfilesResult
} from '@shared/types'
import { refusalCode, type ImportFromBrowserParams, type PersonaCookieSummary } from '@shared/ipc'
import { useTimeTick } from '@renderer/hooks/useTimeTick'
import { formatRelativeTime } from '@renderer/lib/formatRelativeTime'
import { cn } from '@renderer/lib/utils'
import {
  keptSignInsQueryOptions,
  personaCookiesQueryOptions,
  personasQueryOptions,
  personaStorageStateQueryOptions,
  useClearKeptSignIn,
  usePersonasMutations
} from '@renderer/lib/api/personas'
import {
  launchedBrowsersQueryOptions,
  launchedBrowserStatusQueryOptions
} from '@renderer/lib/api/launchedBrowser'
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
  Label,
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
  Popover,
  PopoverContent,
  PopoverTrigger
} from '@renderer/components/ui'
import { BrowserImportDialog } from '@renderer/components/settings/BrowserImportDialog'

// The two limits of a Persona's launched browser (#1833, accepted answer 3 of the design input):
// on this screen under the warning, and in the launch dialog's Persona step.
export const PERSONA_LAUNCHED_LIMITS = [
  'A cookie with no expiry date may be gone once the launched browser closes.',
  'Signing in by hand in a launched browser does not carry over to background Captures.'
] as const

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
  const { data: launchable } = useQuery(launchedBrowsersQueryOptions)
  const { data: launchStatus } = useQuery(launchedBrowserStatusQueryOptions)
  const { create, importCookies, importFromBrowser } = usePersonasMutations()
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
    result: ImportResult
  } | null>(null)
  const [importError, setImportError] = useState<ImportError | null>(null)
  const [browserImport, setBrowserImport] = useState<Persona | null>(null)
  // By Persona, because a second import can start while the first runs, and a mutation remembers
  // only its latest call.
  const [importing, setImporting] = useState<ReadonlySet<string>>(new Set())

  // Unknown (still loading, or the read failed) blocks import like a missing
  // key does, so no cookie is written before the answer.
  const storageKnown = storage !== undefined
  const encryptionAvailable = storage?.encryptionAvailable ?? false
  const importBlocked = !storageKnown || (!encryptionAvailable && !unprotectedAcknowledged)
  // Probe P16 found safeStorage reporting a key exactly when the launched browser wrote encrypted
  // cookies, so the ruling of 2026-12-09 on #1833 shows the fixed-key warning on that answer alone,
  // and nothing reads a profile's cookie store for it.
  const fixedKey = storageKnown && !encryptionAvailable
  // The profiles an import fills, by the executable it starts for each family: none where this
  // platform offers no launched browser.
  const profileLabels =
    launchStatus?.state === 'none' && launchStatus.launchUnavailable
      ? []
      : seedingBrowsers(launchable ?? []).map(({ label }) => label)

  async function submitCreate(e: FormEvent) {
    e.preventDefault()
    const label = newLabel.trim()
    if (!label) return
    await create.mutateAsync({ label })
    setNewLabel('')
    setAdding(false)
  }

  const clearImportError = (personaId: string) =>
    setImportError((error) => (error?.personaId === personaId ? null : error))

  // Not `try … finally`: the React Compiler skips a component that holds one.
  function whileImporting<T>(personaId: string, run: () => Promise<T>): Promise<T> {
    setImporting((ids) => new Set(ids).add(personaId))
    return run().finally(() =>
      setImporting((ids) => new Set([...ids].filter((id) => id !== personaId)))
    )
  }

  // A refused file carries a message naming the supported exports, and an import refused while
  // the Persona's browser is open says so; both show on the row. Every other failure is left to
  // the mutation toast.
  async function runImport(personaId: string) {
    clearImportError(personaId)
    let result: Awaited<ReturnType<typeof importCookies.mutateAsync>>
    try {
      result = await whileImporting(personaId, () => importCookies.mutateAsync(personaId))
    } catch (err) {
      if (isUnsupportedFileError(err)) {
        setImportError({ personaId, message: err.message, refused: false })
      }
      return
    }
    if (!result) return
    if ('refused' in result) {
      setImportError({ personaId, message: result.refused, refused: true })
    } else {
      setLastImport({ personaId, result })
    }
  }

  // The dialog stays open over a refusal, so the ticked sites are not lost. One closed while the
  // import runs leaves the outcome to the row.
  async function runBrowserImport(params: ImportFromBrowserParams) {
    const { personaId } = params
    clearImportError(personaId)
    const result = await whileImporting(personaId, () =>
      importFromBrowser.mutateAsync(params)
    ).catch(() => null)
    if (!result) return
    if ('refused' in result) {
      setImportError({ personaId, message: result.refused, refused: true })
    } else {
      setLastImport({ personaId, result })
      setBrowserImport((open) => (open?.id === personaId ? null : open))
    }
  }

  if (!personas) return <div className="text-text-muted">Loading...</div>

  return (
    <div className="space-y-4" data-testid="personas-section">
      <div>
        <h2 className="text-sm font-semibold text-text-primary">Personas</h2>
        <p className="mt-1 text-[11px] text-text-muted">
          A Persona is a signed-in browser identity, yours or a pseudonym. Pasted URLs, Recaptures
          and a launched browser can load under one; Captures from the extension cannot.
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
              Imported cookies are stored unencrypted on disk, readable by anything that can read
              this user&rsquo;s files.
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

      <div
        data-testid="persona-launched-limits"
        className="space-y-1.5 rounded-md border border-border bg-card p-3 text-[11px] text-text-secondary"
      >
        <p className="text-[10px] font-semibold uppercase tracking-wider text-text-faint">
          In a launched browser
        </p>
        <ul className="space-y-1.5">
          {PERSONA_LAUNCHED_LIMITS.map((limit) => (
            <li key={limit} className="flex items-start gap-2">
              <span aria-hidden className="mt-[5px] h-1.5 w-1.5 shrink-0 rounded-full bg-control" />
              {limit}
            </li>
          ))}
        </ul>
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
              fixedKey={fixedKey}
              profileLabels={profileLabels}
              importing={importing.has(persona.id)}
              lastImport={lastImport?.personaId === persona.id ? lastImport.result : null}
              importError={importError?.personaId === persona.id ? importError : null}
              onImportFile={() => void runImport(persona.id)}
              onImportBrowser={() => {
                clearImportError(persona.id)
                setBrowserImport(persona)
              }}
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
              placeholder="Research account"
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

      <KeptSignIns />

      {browserImport && (
        <BrowserImportDialog
          persona={browserImport}
          importing={importing.has(browserImport.id)}
          refused={importError?.personaId === browserImport.id ? importError.message : null}
          onImport={(params) => void runBrowserImport(params)}
          onImportFile={() => {
            setBrowserImport(null)
            void runImport(browserImport.id)
          }}
          onClose={() => setBrowserImport(null)}
        />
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

// The sign-ins that a Persona missing from the open database left on this computer (#1628, #2637).
// Nothing shows while there is none.
function KeptSignIns() {
  const { data: kept, isError } = useQuery(keptSignInsQueryOptions)
  const [pendingClear, setPendingClear] = useState<KeptSignIn | null>(null)
  const idPrefix = useId()

  return (
    <>
      {isError ? (
        <p
          role="alert"
          data-testid="kept-sign-ins-unreadable"
          className="flex items-center gap-2 text-[11px] text-danger-fg"
        >
          <AlertTriangle size={12} className="shrink-0" aria-hidden />
          Could not check for sign-ins kept from removed Personas.
        </p>
      ) : (
        kept &&
        kept.length > 0 && (
          <ul className="space-y-2" data-testid="kept-sign-ins">
            {kept.map((entry) => {
              const dateId = `${idPrefix}-${entry.personaId}`
              return (
                <li
                  key={entry.personaId}
                  data-testid={`kept-sign-in-${entry.personaId}`}
                  className="flex items-center gap-2 rounded-md border border-border bg-surface p-3"
                >
                  <div className="flex-1">
                    <p className="text-xs text-text-primary">Sign-in kept from a removed Persona</p>
                    <p id={dateId} className="mt-1 text-[11px] text-text-muted">
                      {entry.lastUsedAt === null
                        ? 'Its last use could not be read.'
                        : `Last used ${DATE_FMT.format(new Date(entry.lastUsedAt))}.`}
                    </p>
                  </div>
                  <Button
                    variant="outline"
                    aria-describedby={dateId}
                    onClick={() => setPendingClear(entry)}
                  >
                    Clear
                  </Button>
                </li>
              )
            })}
          </ul>
        )
      )}
      {pendingClear && (
        <ClearKeptSignInDialog
          personaId={pendingClear.personaId}
          onClose={() => setPendingClear(null)}
        />
      )}
    </>
  )
}

// Confirmed as a Persona's delete is: the sign-in was kept so that a restore could bring it back,
// and a clear gives that up.
function ClearKeptSignInDialog({ personaId, onClose }: { personaId: string; onClose: () => void }) {
  const clear = useClearKeptSignIn()

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent onClose={onClose} data-testid="clear-kept-sign-in-dialog">
        <DialogHeader>
          <DialogTitle>Clear this sign-in?</DialogTitle>
          <DialogDescription>
            Its cookies and other browser data are cleared from this computer. Restoring a newer
            database will no longer bring the sign-in back. This cannot be undone.
          </DialogDescription>
        </DialogHeader>
        {clear.data === 'browser-in-use' && (
          <p role="alert" className="text-[11px] text-danger-fg">
            A browser is still using this sign-in. Close it and try again.
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            data-testid="clear-kept-sign-in-confirm"
            disabled={clear.isPending}
            onClick={() =>
              clear.mutate(personaId, {
                onSuccess: (result) => {
                  if (result === 'cleared') onClose()
                }
              })
            }
          >
            {clear.isPending ? 'Clearing…' : 'Clear sign-in'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

interface ImportError {
  personaId: string
  message: string
  // Main refused the import and changed nothing. Otherwise the file is not one it can read.
  refused: boolean
}

// An import from a browser also counts the cookies it left out.
type ImportResult = PersonaImportResult | PersonaBrowserImportResult

interface PersonaRowProps {
  persona: Persona
  nowMs: number
  importBlocked: boolean
  fixedKey: boolean
  profileLabels: readonly string[]
  importing: boolean
  lastImport: ImportResult | null
  importError: ImportError | null
  onImportFile: () => void
  onImportBrowser: () => void
  onDelete: () => void
}

function PersonaRow({
  persona,
  nowMs,
  importBlocked,
  fixedKey,
  profileLabels,
  importing,
  lastImport,
  importError,
  onImportFile,
  onImportBrowser,
  onDelete
}: PersonaRowProps) {
  const { update } = usePersonasMutations()
  const [label, setLabel] = useState(persona.label)
  const [menuOpen, setMenuOpen] = useState(false)
  const cookies = useQuery(personaCookiesQueryOptions(persona.id))
  const recorded = recordedImport(persona, nowMs)
  // A failed read shows as unreadable even while an earlier answer is cached.
  const status =
    cookies.isError || !cookies.data
      ? null
      : describeCookies(cookies.data, recorded !== null, nowMs)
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
        <Menu
          open={menuOpen && !importing}
          // A press during an import is dropped, or the menu would open when the import ends.
          onOpenChange={(open) => setMenuOpen(open && !importing)}
        >
          <MenuTrigger asChild>
            <Button
              variant="outline"
              data-testid="persona-import"
              disabled={importBlocked}
              // Not `disabled`, so that a dialog closed during an import can hand focus back here.
              aria-disabled={importing || undefined}
              aria-describedby={status?.hint ? statusId : undefined}
              className={cn(
                importing && 'opacity-50',
                status?.hint === 'expiring' &&
                  'ring-2 ring-accent ring-offset-2 ring-offset-surface'
              )}
            >
              {importing ? (
                <>
                  <LoaderCircle size={12} className="animate-spin" aria-hidden />
                  Importing
                </>
              ) : (
                <>
                  Import cookies
                  <ChevronDown size={12} aria-hidden />
                </>
              )}
            </Button>
          </MenuTrigger>
          <MenuContent>
            <MenuItem onSelect={onImportBrowser}>From a browser…</MenuItem>
            <MenuItem onSelect={onImportFile}>From a file…</MenuItem>
          </MenuContent>
        </Menu>
        <Button
          variant="ghost"
          data-testid="persona-delete"
          disabled={importing}
          onClick={onDelete}
        >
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
      {fixedKey && (
        <p
          data-testid="persona-fixed-key"
          className="mt-1 flex items-start gap-2 text-[11px] text-text-secondary"
        >
          <span aria-hidden className={cn('mt-[3px]', RING)} />
          {fixedKeyWarning(persona.label, profileLabels)}
        </p>
      )}
      {importing ? (
        <p
          data-testid="persona-import-progress"
          className="mt-1 flex items-start gap-2 text-[11px] text-text-muted"
        >
          <span aria-hidden className={cn('mt-[5px]', DOT)} />
          {importingLine(profileLabels)}
        </p>
      ) : lastImport ? (
        <ImportSummaryLine result={lastImport} />
      ) : (
        recorded && (
          <p
            data-testid="persona-last-import"
            className="mt-1 flex items-start gap-2 text-[11px] text-text-muted"
          >
            <span aria-hidden className={cn('mt-[5px]', DOT)} />
            {recorded}
          </p>
        )
      )}
      {importError && (
        <p
          role="alert"
          className="mt-1 flex items-start gap-2 text-[11px] text-danger-fg"
          data-testid="persona-import-error"
        >
          {importError.refused && (
            <AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden />
          )}
          {importError.message}
        </p>
      )}
    </li>
  )
}

// The row's marks: a filled dot for a plain line, a ring for one that asks for attention.
// Forced colours drop a shadow and keep a border, so the ring has one there.
const DOT = 'h-1.5 w-1.5 shrink-0 rounded-full bg-control'
const RING =
  'h-2 w-2 shrink-0 rounded-full shadow-[inset_0_0_0_1.5px_var(--color-warning-mark)] forced-colors:border-2'

// "A", "A and B", "A, B and C".
function andList(items: readonly string[]): string {
  return items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`
}

function fixedKeyWarning(personaLabel: string, profileLabels: readonly string[]): string {
  const profiles =
    profileLabels.length === 0
      ? 'launched browser profile'
      : `${andList(profileLabels)} profile${profileLabels.length === 1 ? '' : 's'}`
  return (
    'Birdbrain could not use a system keyring, so another program running as you may be able to ' +
    `read the cookies in ${personaLabel}'s ${profiles}.`
  )
}

function importingLine(profileLabels: readonly string[]): string {
  if (profileLabels.length === 0) return 'Filling the in-app session.'
  const profiles =
    profileLabels.length === 1
      ? `the ${profileLabels[0]} profile. The browser starts`
      : `the ${andList(profileLabels)} profiles. Each browser starts`
  return `Filling the in-app session, then ${profiles} with no window.`
}

interface StoreCounts {
  name: string
  accepted: number
  refused: number
}

interface ImportSummary {
  text: string
  tone: 'plain' | 'attention' | 'failed'
  // Every store that holds the cookies, the partition first, for the Details panel.
  stores: StoreCounts[]
  failures: string[]
  // The source's own rejections, which reached no store.
  skipped: string | null
  details: boolean
}

function notSeededLine(
  profiles: Exclude<PersonaProfilesResult, { state: 'seeded' } | { reason: 'no-cookies' }>
): string {
  switch (profiles.reason) {
    case 'no-browser':
      return (
        'Imported just now into the in-app session. No browser profile was filled, because no ' +
        'supported browser is set up. A later import fills it.'
      )
    case 'browser-running':
      return (
        'Imported just now into the in-app session only. Browser profiles were not filled while ' +
        'another launched browser is open. Import again after it closes.'
      )
    case 'not-started':
      return (
        'Imported just now into the in-app session only. Browser profiles were not filled. ' +
        profiles.message
      )
  }
}

// The line after an import in this visit (#1833, frame A): one sentence for how many stores were
// filled, one for each store that differs, and one for what a browser import left out (#2948). The
// per-store counts wait behind Details.
function summariseImport(result: ImportResult): ImportSummary {
  const { accepted, rejected, profiles } = result
  const leftOut = 'isolated' in result ? leftOutLines(result) : []
  // An import that loaded nothing fills no browser profile, and says so with what it skipped.
  if (profiles.state === 'not-seeded' && profiles.reason === 'no-cookies') {
    const skippedAll = rejected.length
      ? `, ${rejected.length} skipped (${summariseRejections(rejected)})`
      : ''
    return {
      text: [
        `Imported 0 cookies just now${skippedAll}. No browser profile was filled.`,
        ...leftOut
      ].join(' '),
      tone: 'attention',
      stores: [],
      failures: [],
      skipped: null,
      details: false
    }
  }
  const refusedByPartition = rejected.filter(({ reason }) => reason === 'rejected-by-session')
  const fileRejections = rejected.filter(({ reason }) => reason !== 'rejected-by-session')
  const partition = { name: 'In-app session', accepted, refused: refusedByPartition.length }
  const seeded = profiles.state === 'seeded' ? profiles.stores : []
  const filled = seeded.filter(
    (store): store is Extract<PersonaProfileStore, { state: 'seeded' }> => store.state === 'seeded'
  )
  const failed = seeded.filter(
    (store): store is Extract<PersonaProfileStore, { state: 'failed' }> => store.state === 'failed'
  )
  const stores = [
    partition,
    ...filled.map(({ label, accepted: taken, rejected: refused }) => ({
      name: `${label} profile`,
      accepted: taken,
      refused: refused.length
    }))
  ]

  let lead: string
  if (profiles.state === 'not-seeded') {
    lead = notSeededLine(profiles)
  } else if (failed.length > 0) {
    const done = ['in-app session', ...filled.map(({ label }) => label)]
    lead =
      `The ${andList(failed.map(({ label }) => label))} ` +
      `${failed.length === 1 ? 'profile' : 'profiles'} could not be filled. ` +
      `The ${andList(done)} ${done.length === 1 ? 'was' : 'were'}.`
  } else {
    lead =
      filled.length === 1
        ? `Imported just now into the in-app session and the ${filled[0].label} profile.`
        : `Imported just now into the in-app session and ${filled.length} browser profiles.`
  }
  const refusing = stores.filter(({ refused }) => refused > 0)
  const differences = refusing.map(
    ({ name, accepted: taken, refused }) =>
      `The ${name === partition.name ? 'in-app session' : name} refused ${refused} of ${taken + refused}.`
  )
  const skipped = fileRejections.length
    ? `${skippedRows(fileRejections.length, 'isolated' in result)} ` +
      `skipped: ${summariseRejections(fileRejections)}.`
    : null
  const attention =
    refusing.length > 0 || (profiles.state === 'not-seeded' && profiles.reason !== 'no-browser')
  return {
    text: [lead, ...differences, ...leftOut].join(' '),
    tone: failed.length > 0 ? 'failed' : attention ? 'attention' : 'plain',
    stores,
    failures: failed.map(({ label, message }) => `${label} profile: ${message}`),
    skipped,
    details: stores.length > 2 || refusing.length > 0 || failed.length > 0 || skipped !== null
  }
}

// What was skipped before any store saw it: lines of a cookie file, or cookies of a browser.
function skippedRows(count: number, fromBrowser: boolean): string {
  const noun = `${fromBrowser ? 'cookie' : 'line'}${count === 1 ? '' : 's'}`
  return `${count} ${noun}${fromBrowser ? '' : ' of the file'}`
}

function leftOutLines({ isolated, undecryptable }: PersonaBrowserImportResult): string[] {
  const were = (count: number): string => `${count} cookie${count === 1 ? ' was' : 's were'}`
  return [
    ...(isolated > 0
      ? [
          `${were(isolated)} left out, because the browser keeps ${isolated === 1 ? 'it' : 'them'} ` +
            'in a container or for use inside one other site.'
        ]
      : []),
    ...(undecryptable > 0
      ? [
          `${were(undecryptable)} left out, because Birdbrain could not decrypt ${undecryptable === 1 ? 'it' : 'them'}.`
        ]
      : [])
  ]
}

function ImportSummaryLine({ result }: { result: ImportResult }) {
  const { text, tone, stores, failures, skipped, details } = summariseImport(result)
  return (
    <p
      data-testid="persona-import-summary"
      data-tone={tone}
      className={cn(
        'mt-1 flex items-start gap-2 text-[11px]',
        tone === 'failed'
          ? 'text-danger-fg'
          : tone === 'attention'
            ? 'text-text-secondary'
            : 'text-text-muted'
      )}
    >
      {tone === 'failed' ? (
        <AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden />
      ) : (
        <span
          aria-hidden
          className={tone === 'attention' ? cn('mt-[3px]', RING) : cn('mt-[5px]', DOT)}
        />
      )}
      <span>
        {text}
        {details && (
          <>
            {' '}
            <Popover>
              <PopoverTrigger asChild>
                <Button
                  variant="link"
                  data-testid="persona-import-details"
                  className="h-auto px-0 text-[11px] underline"
                >
                  Details
                </Button>
              </PopoverTrigger>
              <PopoverContent
                align="start"
                data-testid="persona-import-details-panel"
                className="w-[330px] space-y-1.5 px-3 py-2.5 text-[11px]"
              >
                <p className="text-[10px] font-semibold uppercase tracking-wider text-text-faint">
                  Last import · just now
                </p>
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-[11px] text-text-faint">
                      <th className="text-left font-normal">Store</th>
                      <th className="pl-4 text-right font-normal">Accepted</th>
                      <th className="pl-4 text-right font-normal">Refused</th>
                    </tr>
                  </thead>
                  <tbody>
                    {stores.map(({ name, accepted, refused }) => (
                      <tr key={name}>
                        <td className="text-text-primary">{name}</td>
                        <td className="pl-4 text-right font-mono">{accepted}</td>
                        <td className="pl-4 text-right font-mono">{refused}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {failures.map((failure) => (
                  <p key={failure} className="text-danger-fg">
                    {failure}
                  </p>
                ))}
                {skipped && <p className="text-text-muted">{skipped}</p>}
              </PopoverContent>
            </Popover>
          </>
        )}
      </span>
    </p>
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

// The row's first line: what the session holds now and when the earliest
// cookie expires. The last import has a line of its own (#1833, frames A and B).
function describeCookies(
  { count, earliestExpiry }: PersonaCookieSummary,
  imported: boolean,
  nowMs: number
): CookieStatus {
  if (count === 0) {
    // A Persona with an import on record can hold none, so empty is not "never imported".
    return imported
      ? { text: 'No cookies now. Import cookies again.', hint: 'empty' }
      : { text: 'No cookies yet. Import cookies to sign this Persona in.', hint: 'empty' }
  }
  const held = `${count} cookie${count === 1 ? '' : 's'}`
  if (earliestExpiry === null) {
    const none = count === 1 ? 'with no expiry date' : 'none with an expiry date'
    return { text: `${held}, ${none}`, hint: null }
  }
  const date = DATE_FMT.format(earliestExpiry * 1000)
  const secondsLeft = earliestExpiry - nowMs / 1000
  if (secondsLeft > HINT_WINDOW_SECONDS) {
    return { text: `${held} · earliest expiry ${date}`, hint: null }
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

// The last import as the row records it, all that a restart leaves (#1833, frame B): its count
// and time, with no per-store counts.
function recordedImport({ lastImportAt, lastImportCount }: Persona, nowMs: number): string | null {
  const importedMs = lastImportAt === null ? NaN : new Date(lastImportAt).getTime()
  if (Number.isNaN(importedMs) || lastImportCount === null) return null
  const when =
    nowMs - importedMs < RELATIVE_WINDOW_MS
      ? formatRelativeTime(new Date(importedMs).toISOString(), nowMs)
      : `on ${DATE_FMT.format(importedMs)}`
  return `Imported ${lastImportCount} cookie${lastImportCount === 1 ? '' : 's'} ${when}.`
}

const REJECTION_LABELS: Readonly<Record<CookieRejectionReason, string>> = {
  malformed: 'malformed',
  expired: 'expired',
  'unknown-same-site': 'unknown SameSite',
  'rejected-by-session': 'refused'
}

function summariseRejections(rejected: readonly CookieRejection[]): string {
  const counts = new Map<CookieRejectionReason, number>()
  for (const r of rejected) counts.set(r.reason, (counts.get(r.reason) ?? 0) + 1)
  return [...counts.entries()].map(([reason, n]) => `${n} ${REJECTION_LABELS[reason]}`).join(', ')
}

interface DeletePersonaDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  persona: Persona
}

const BROWSER_OPEN = 'PERSONA_BROWSER_OPEN'
const PROFILE_IN_USE = 'PERSONA_PROFILE_IN_USE'

// The delete, as `usePersonasMutations().remove` makes it, except that main's two refusals for a
// running browser resolve, so the app's failure toast is left to every other error. State 15
// answers the one while the Persona's browser holds the slot, and a line in the confirmation the
// one while a browser left from an earlier run holds its profile (#2450).
function useDeletePersona() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: string) =>
      birdbrain.persona.delete(id).catch((err: unknown) => {
        const code = refusalCode(err, 'persona:delete')
        if (code === BROWSER_OPEN || code === PROFILE_IN_USE) return code
        throw err
      }),
    // The list alone, for the reason `usePersonasMutations` gives.
    onSuccess: (result) => {
      if (result !== BROWSER_OPEN && result !== PROFILE_IN_USE) {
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
  // The last attempt was refused for a leftover browser; nothing about the Persona changed.
  const [profileInUse, setProfileInUse] = useState(false)
  const launched =
    status && status.state !== 'none' && status.state !== 'closed' ? status : undefined

  async function handleDelete() {
    setProfileInUse(false)
    let result: Awaited<ReturnType<typeof remove.mutateAsync>>
    try {
      result = await remove.mutateAsync(persona.id)
    } catch {
      return
    }
    if (result === BROWSER_OPEN) setRefused(true)
    else if (result === PROFILE_IN_USE) setProfileInUse(true)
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
            Its cookies and other browser data are cleared from this machine. Captures already made
            with it keep its name. This cannot be undone.
          </DialogDescription>
        </DialogHeader>
        {profileInUse && (
          <p role="alert" className="text-[11px] text-danger-fg">
            A browser is still using this Persona. Close it and try again.
          </p>
        )}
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
