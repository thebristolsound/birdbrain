import { useQuery } from '@tanstack/react-query'
import type { LaunchedBrowserLeftover } from '@shared/types'
import { Button } from '@renderer/components/ui'
import { leftoverBrowsersQueryOptions } from '@renderer/lib/api/launchedBrowser'
import { InfoTip } from '@renderer/components/launchedBrowser/InfoTip'

function profileName({ label, profile }: LaunchedBrowserLeftover): string {
  return profile === 'session'
    ? `${label} on a throwaway browser profile`
    : `${label} on a Persona's browser profile`
}

// State 13 (`1p`, `2f`), a card of the start dialog. A launched browser's connection ends with the
// run that launched it, so Birdbrain asks the Operator to close one left from an earlier run. A
// new launch takes a fresh profile, so the card refuses nothing.
export function LeftoverBrowserNotice({ opening }: { opening: number }) {
  const { data: leftovers, isFetching, refetch } = useQuery(leftoverBrowsersQueryOptions(opening))

  if (!leftovers?.length) return null

  const [first] = leftovers
  const single = leftovers.length === 1
  const names = leftovers.map(profileName).join('; ')

  return (
    <div
      role="status"
      className="mt-3 rounded border border-l-[3px] border-border border-l-warning-fg bg-card px-2.5 py-[7px]"
    >
      <div className="flex items-center gap-1.5">
        <span className="font-semibold text-text-primary">
          {single
            ? 'An old launched browser may still be open'
            : `${leftovers.length} old launched browsers may still be open`}
        </span>
        <InfoTip
          text={
            single
              ? `${profileName(first)}, from an earlier run of Birdbrain. Birdbrain cannot ` +
                'reconnect to it and is not recording it.'
              : 'Each is from an earlier run of Birdbrain. Birdbrain cannot reconnect to them ' +
                'and is not recording them.'
          }
        />
      </div>
      <p className="text-text-muted">
        {names}. Close {single ? 'that browser if it is open' : 'those browsers if they are open'}.
      </p>
      <Button
        variant="outline"
        className="mt-1.5"
        disabled={isFetching}
        onClick={() => void refetch()}
      >
        Check again
      </Button>
    </div>
  )
}
