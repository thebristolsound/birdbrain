import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { useQuery } from '@tanstack/react-query'
import { AlertTriangle, LoaderCircle } from 'lucide-react'
import type { BrowserImportProfile, BrowserImportSite, Persona } from '@shared/types'
import type { ImportFromBrowserParams } from '@shared/ipc'
import { browserProfilesQueryOptions, browserSitesQueryOptions } from '@renderer/lib/api/personas'
import { cn } from '@renderer/lib/utils'
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input
} from '@renderer/components/ui'

interface BrowserImportDialogProps {
  persona: Persona
  importing: boolean
  // Why main refused the import this dialog asked for.
  refused: string | null
  onImport: (params: ImportFromBrowserParams) => void
  onImportFile: () => void
  onClose: () => void
}

const NO_SITES: readonly BrowserImportSite[] = []

const sitesWord = (count: number): string => `${count} site${count === 1 ? '' : 's'}`

const onPlatform = (start: 'win' | 'mac'): boolean =>
  navigator.platform.toLowerCase().startsWith(start)

// Settings → Personas → Import cookies → From a browser (#2948, ADR-0052). The Operator picks one
// profile of an installed browser and the sites to bring over. Nothing is ticked for them, and
// every site at once takes their statement that the profile serves this Persona alone.
export function BrowserImportDialog({
  persona,
  importing,
  refused,
  onImport,
  onImportFile,
  onClose
}: BrowserImportDialogProps) {
  const [picked, setPicked] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set())
  const [alone, setAlone] = useState(false)
  // Whether `refused` is about the profile now chosen.
  const [asked, setAsked] = useState(false)
  const aloneHintId = useId()
  const allowHintId = useId()
  const statusRef = useRef<HTMLParagraphElement>(null)

  const profiles = useQuery(browserProfilesQueryOptions)
  const found = profiles.data ?? []
  const profile = found.find(({ id }) => id === picked) ?? (found.length === 1 ? found[0] : null)

  // The ticks and the statement are about one profile. Another can take its place without a choice,
  // when the chosen one is gone after Try again and one other is left.
  const profileId = profile?.id ?? null
  const [answeredFor, setAnsweredFor] = useState(profileId)
  if (answeredFor !== profileId) {
    setAnsweredFor(profileId)
    setSearch('')
    setTicked(new Set())
    setAlone(false)
    setAsked(false)
  }

  const answer = useQuery({
    ...browserSitesQueryOptions(profile?.id ?? ''),
    enabled: profile !== null
  })
  const sites = answer.data && 'sites' in answer.data ? answer.data.sites : NO_SITES
  // A list already on screen stays there while it is read again.
  const reading = profiles.isFetching || (answer.isFetching && sites.length === 0)
  const problem = reading ? null : problemOf(profile, profiles.isError, answer.isError, answer.data)

  // What the profile holds can have changed since the list was read, and that can be why main
  // refused. Without a second read the same import would be refused again.
  const { refetch } = answer
  useEffect(() => {
    if (refused !== null) void refetch()
  }, [refused, refetch])

  // A site that a second read no longer lists is not imported, and not counted.
  const chosen = useMemo(
    () => sites.filter(({ site }) => ticked.has(site)).map(({ site }) => site),
    [sites, ticked]
  )
  const wanted = search.trim().toLowerCase()
  const shown = useMemo(() => sites.filter(({ site }) => site.includes(wanted)), [sites, wanted])
  const count = alone ? sites.length : chosen.length
  const asksForKey = profile !== null && profile.browser !== 'firefox' && onPlatform('mac')
  const listed = profile !== null && !reading && !problem && sites.length > 0

  function toggle(site: string) {
    const next = new Set(ticked)
    if (!next.delete(site)) next.add(site)
    setTicked(next)
  }

  function submit() {
    if (!profile || importing) return
    setAsked(true)
    const source = { personaId: persona.id, profileId: profile.id }
    onImport(
      alone
        ? { ...source, everySite: true, profileServesPersonaAlone: true }
        : { ...source, sites: chosen }
    )
  }

  // The button goes away while the profile is read, so focus moves to the line that says so.
  function tryAgain() {
    statusRef.current?.focus()
    setAsked(false)
    void profiles.refetch()
    if (profile) void answer.refetch()
  }

  let status = ''
  if (importing) status = 'Importing…'
  else if (profiles.isFetching) status = 'Looking for browser profiles…'
  else if (reading) status = 'Reading the sites in this profile…'
  else if (listed) {
    const total = wanted
      ? `${shown.length} of ${sitesWord(sites.length)} shown`
      : sitesWord(sites.length)
    status = `${total}, ${alone ? 'all' : chosen.length === 0 ? 'none' : chosen.length} ticked.`
  }

  return (
    <Dialog open onOpenChange={onClose}>
      <DialogContent
        onClose={onClose}
        data-testid="browser-import-dialog"
        className="max-h-[90vh] max-w-lg overflow-y-auto"
      >
        <DialogHeader>
          <DialogTitle>Import sign-ins into {persona.label}</DialogTitle>
          <DialogDescription>
            Pick the sites to bring over. Birdbrain imports only the ones you tick.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3 text-xs text-text-secondary">
          {found.length > 0 && (
            <ProfileChoice
              profiles={found}
              chosenId={profile?.id ?? null}
              disabled={importing}
              onChoose={setPicked}
            />
          )}

          {!reading && profiles.isSuccess && found.length === 0 && (
            <div data-testid="browser-import-none" className="space-y-3">
              <p>
                Birdbrain found no{' '}
                {onPlatform('win') ? 'Firefox' : 'Firefox, Chrome, Chromium, Brave or Edge'} profile
                with cookies on this computer. You can import a cookie file instead.
                {onPlatform('win') &&
                  ' On Windows, Chrome and Edge do not let other programs read their cookies, so ' +
                    'those need a file too.'}
              </p>
              <Button variant="outline" onClick={onImportFile}>
                Import from a file…
              </Button>
            </div>
          )}

          {problem && (
            <div data-testid="browser-import-problem" className="space-y-3">
              <p role="alert" className="flex items-start gap-2">
                <AlertTriangle size={14} className="mt-0.5 shrink-0 text-warning-fg" aria-hidden />
                {problem}
              </p>
              <Button variant="outline" onClick={tryAgain}>
                Try again
              </Button>
            </div>
          )}

          {profile && !reading && !problem && sites.length === 0 && (
            <p data-testid="browser-import-empty">
              This profile has no cookies that can be imported.
              {profile.browser === 'firefox' &&
                ' Firefox does not save a sign-in that ends when it closes, and one kept in a ' +
                  'Firefox container can’t be imported.'}
            </p>
          )}

          {listed && (
            <>
              <Input
                value={search}
                aria-label="Search sites"
                placeholder="Search sites"
                className="bg-surface"
                onChange={(e) => setSearch(e.target.value)}
              />
              <SiteList
                sites={shown}
                isTicked={(site) => alone || ticked.has(site)}
                locked={alone || importing}
                onToggle={toggle}
              />
            </>
          )}

          <p
            ref={statusRef}
            role="status"
            tabIndex={-1}
            data-testid="browser-import-status"
            className="text-text-muted outline-none"
          >
            {status}
          </p>

          {listed && (
            <>
              <div className="space-y-1">
                <label className="flex items-center gap-2 text-text-primary">
                  <input
                    type="checkbox"
                    data-testid="browser-import-alone"
                    aria-describedby={aloneHintId}
                    checked={alone}
                    disabled={importing}
                    onChange={(e) => setAlone(e.target.checked)}
                  />
                  This browser profile is used only for this Persona
                </label>
                <p id={aloneHintId} className="pl-5 text-[11px] text-text-muted">
                  Tick this to import every site. If you also use the profile yourself, your own
                  accounts would end up in this Persona.
                </p>
              </div>
              {profile.browser === 'firefox' ? (
                <p className="text-[11px] text-text-muted">
                  A sign-in that ends when Firefox closes can&rsquo;t be brought over, because
                  Firefox does not keep it with its saved cookies.
                </p>
              ) : (
                asksForKey && (
                  <p id={allowHintId} data-testid="browser-import-allow">
                    When you import, macOS asks whether Birdbrain may use {profile.label}&rsquo;s
                    key. Choose <strong>Allow</strong>, not <strong>Always Allow</strong>. Always
                    Allow would let Birdbrain read that key at any time without asking you.
                  </p>
                )
              )}
            </>
          )}

          {asked && refused && !importing && !problem && (
            <p
              role="alert"
              data-testid="browser-import-refused"
              className="flex items-start gap-2 text-danger-fg"
            >
              <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden />
              {refused}
            </p>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {importing ? 'Close' : 'Cancel'}
          </Button>
          <Button
            data-testid="browser-import-submit"
            disabled={!importing && (!listed || count === 0)}
            // Not `disabled`, which would drop the focus that is on it out of the dialog.
            aria-disabled={importing || undefined}
            aria-describedby={listed && asksForKey ? allowHintId : undefined}
            className={cn(importing && 'opacity-50')}
            onClick={submit}
          >
            {importing ? (
              <>
                <LoaderCircle size={12} className="animate-spin" aria-hidden />
                Importing
              </>
            ) : count === 0 ? (
              'Import sites'
            ) : (
              `Import ${alone && count > 1 ? 'all ' : ''}${sitesWord(count)}`
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// What stands in the way of a site list, in words. An unreadable profile never reads as empty.
function problemOf(
  profile: BrowserImportProfile | null,
  profilesFailed: boolean,
  sitesFailed: boolean,
  answer: { sites: BrowserImportSite[] } | { refused: string; browserOpen: boolean } | undefined
): string | null {
  if (profilesFailed) return 'Birdbrain could not look for browser profiles.'
  if (sitesFailed) return 'Birdbrain could not read this browser profile.'
  if (!answer || 'sites' in answer) return null
  return answer.browserOpen
    ? `Close ${profile?.label ?? 'the browser'} to continue. Birdbrain can't read its cookies while it is open.`
    : answer.refused
}

interface ProfileChoiceProps {
  profiles: readonly BrowserImportProfile[]
  chosenId: string | null
  disabled: boolean
  onChoose: (id: string) => void
}

function ProfileChoice({ profiles, chosenId, disabled, onChoose }: ProfileChoiceProps) {
  const name = useId()
  if (profiles.length === 1) {
    const [{ label, name: only }] = profiles
    return (
      <p data-testid="browser-import-profile">
        From the {label} profile {only}
      </p>
    )
  }
  return (
    <fieldset className="max-h-32 space-y-1.5 overflow-y-auto">
      <legend className="mb-1.5 text-text-muted">Choose a browser profile</legend>
      {profiles.map((profile) => (
        <label key={profile.id} className="flex items-center gap-2 text-text-primary">
          <input
            type="radio"
            name={name}
            checked={profile.id === chosenId}
            // On each radio, because the dialog's Tab order does not look at a fieldset's.
            disabled={disabled}
            onChange={() => onChoose(profile.id)}
          />
          {profile.label}: {profile.name}
        </label>
      ))}
    </fieldset>
  )
}

interface SiteListProps {
  sites: readonly BrowserImportSite[]
  isTicked: (site: string) => boolean
  // Every site is ticked for the Operator, or an import runs. The boxes keep their focus, so the
  // list can still be read through by keyboard.
  locked: boolean
  onToggle: (site: string) => void
}

const STEPS: Readonly<Record<string, (index: number, last: number) => number>> = {
  ArrowDown: (index, last) => Math.min(index + 1, last),
  ArrowUp: (index) => Math.max(index - 1, 0),
  Home: () => 0,
  End: (_, last) => last
}

// One Tab stop whose arrow keys move between the sites, because a profile can hold hundreds.
function SiteList({ sites, isTicked, locked, onToggle }: SiteListProps) {
  const [active, setActive] = useState<string | null>(null)
  const hintId = useId()
  const stop = sites.some(({ site }) => site === active) ? active : sites[0]?.site

  function move(event: KeyboardEvent<HTMLUListElement>) {
    const step = STEPS[event.key]
    if (!step) return
    event.preventDefault()
    const boxes = [...event.currentTarget.querySelectorAll('input')]
    const index = boxes.indexOf(event.target as HTMLInputElement)
    boxes[step(index, boxes.length - 1)]?.focus()
  }

  if (sites.length === 0) return <p className="py-2 text-text-muted">No site matches.</p>
  return (
    <>
      <p id={hintId} className="sr-only">
        The arrow keys move between sites, and Space ticks one.
      </p>
      <ul
        aria-label="Sites"
        aria-describedby={hintId}
        data-testid="browser-import-sites"
        className="max-h-56 overflow-y-auto rounded-md border border-border bg-surface py-1"
        onKeyDown={move}
      >
        {sites.map(({ site, cookies }) => (
          <li key={site}>
            <label
              className={cn(
                'flex items-center gap-2 px-3 py-1 text-text-primary hover:bg-hover',
                locked && 'opacity-60'
              )}
            >
              <input
                type="checkbox"
                checked={isTicked(site)}
                aria-disabled={locked || undefined}
                tabIndex={site === stop ? 0 : -1}
                onFocus={() => setActive(site)}
                onChange={() => {
                  if (!locked) onToggle(site)
                }}
              />
              <span className="min-w-0 flex-1 break-all">{site}</span>{' '}
              <span className="shrink-0 text-[11px] text-text-muted">
                {cookies} cookie{cookies === 1 ? '' : 's'}
              </span>
            </label>
          </li>
        ))}
      </ul>
    </>
  )
}
