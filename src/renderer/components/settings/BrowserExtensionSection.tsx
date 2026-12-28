import { useEffect } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { PairedBrowser, PairingState } from '@shared/ipc'
import {
  PAIRING_CODE_LENGTH,
  PAIRING_CODE_LIFETIME_MS,
  PAIRING_MAX_WRONG_CODES
} from '@shared/companionPairing'
import { useTimeTick } from '@renderer/hooks/useTimeTick'
import { queryKeys } from '@renderer/lib/api/keys'
import { pairingQueryOptions, usePairingMutations } from '@renderer/lib/api/pairing'
import { formatRelativeTime } from '@renderer/lib/formatRelativeTime'
import { Button } from '@renderer/components/ui'

// In the machine's own time zone: these times tell the Operator which browser this was, and are
// no part of the evidence.
const DATE_TIME = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit'
})
const dateTime = (iso: string): string => DATE_TIME.format(new Date(iso)).replace(',', '')

const HALF = PAIRING_CODE_LENGTH / 2
const CODE_MINUTES = PAIRING_CODE_LIFETIME_MS / 60_000

function codeNote({ code, lastCode }: PairingState): string {
  if (code)
    return `Enter this in the extension's options. It works once, for ${CODE_MINUTES} minutes.`
  if (lastCode?.outcome === 'used') return `Used ${dateTime(lastCode.at)} by ${lastCode.browser}`
  if (lastCode?.outcome === 'refused') {
    return `Withdrawn after ${PAIRING_MAX_WRONG_CODES} wrong codes were entered in a browser.`
  }
  return "Show a code, then enter it in the extension's options."
}

// Settings, Browser extension (#2379): the one-time code that pairs a browser with the app, and
// the browsers paired so far.
export function BrowserExtensionSection() {
  const queryClient = useQueryClient()
  const { data: state } = useQuery(pairingQueryOptions)
  const { showCode, remove } = usePairingMutations()

  // Main drops a code when its time is up and pushes nothing, so the state is read again then.
  const expiresAt = state?.code?.expiresAt
  useEffect(() => {
    if (!expiresAt) return
    const timer = setTimeout(
      () => void queryClient.invalidateQueries({ queryKey: queryKeys.pairing }),
      Math.max(0, Date.parse(expiresAt) - Date.now())
    )
    return () => clearTimeout(timer)
  }, [expiresAt, queryClient])

  if (!state) return <div className="text-text-muted">Loading...</div>
  const { code, lastCode, pairings } = state

  return (
    <div className="space-y-4" data-testid="browser-extension-section">
      <div>
        <h2 className="text-sm font-semibold text-text-primary">Browser extension</h2>
        <p className="mt-1 text-[11px] text-text-muted">
          Birdbrain takes Captures only from a browser you have paired with it. Pair each browser
          once.
        </p>
      </div>

      <div className="rounded-md border border-border bg-surface p-3">
        <h3 className="text-xs font-medium text-text-secondary">Pairing code</h3>
        {code && (
          <p
            data-testid="pairing-code"
            aria-label={code.digits.split('').join(' ')}
            className="mt-2 flex gap-2"
          >
            {[code.digits.slice(0, HALF), code.digits.slice(HALF)].map((half, box) => (
              <span
                key={box}
                className="rounded-md border border-border-strong bg-canvas px-3 py-1.5 font-mono text-lg tracking-[0.2em] text-text-primary"
              >
                {half}
              </span>
            ))}
          </p>
        )}
        <p role="status" className="mt-2 text-[11px] text-text-muted">
          {codeNote(state)}
        </p>
        <Button
          variant="outline"
          className="mt-3"
          disabled={showCode.isPending}
          onClick={() => showCode.mutate()}
        >
          {code || lastCode ? 'Show a new code' : 'Show a code'}
        </Button>
      </div>

      <div>
        <h3 className="text-xs font-medium text-text-secondary">Paired browsers</h3>
        {pairings.length === 0 ? (
          <p className="mt-2 text-[11px] text-text-muted">No browser is paired yet.</p>
        ) : (
          <ul className="mt-2 space-y-2">
            {pairings.map((pairing) => (
              <PairingRow
                key={pairing.id}
                pairing={pairing}
                removing={remove.isPending && remove.variables === pairing.id}
                onRemove={() => remove.mutate(pairing.id)}
              />
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}

function PairingRow({
  pairing,
  removing,
  onRemove
}: {
  pairing: PairedBrowser
  removing: boolean
  onRemove: () => void
}) {
  const nowMs = useTimeTick(60_000)
  const paired = dateTime(pairing.pairedAt)
  return (
    <li className="flex items-center justify-between gap-3 rounded-md border border-border bg-surface p-3">
      <div className="min-w-0">
        <p className="text-xs font-medium text-text-primary">{pairing.browser}</p>
        <p className="mt-0.5 text-[11px] text-text-muted">
          Paired {paired} &middot; Last used {formatRelativeTime(pairing.lastUsedAt, nowMs)}
        </p>
      </div>
      <Button
        variant="ghost"
        disabled={removing}
        aria-label={`Remove ${pairing.browser}, paired ${paired}`}
        onClick={onRemove}
      >
        Remove
      </Button>
    </li>
  )
}
