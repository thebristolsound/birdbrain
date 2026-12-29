import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  launchedBrowserName,
  launchedBrowserStatusQueryOptions
} from '@renderer/lib/api/launchedBrowser'
import { formatElapsed } from '@renderer/components/launchedBrowser/captureSessionPanelModel'
import { useAppStore } from '@renderer/stores/appStore'
import { cn } from '@renderer/lib/utils'
import {
  WINDOW_CONTROLS_LEFT_PROPERTY,
  WINDOW_CONTROLS_RIGHT_PROPERTY
} from '@renderer/lib/windowControls'

// "Session running" is wider than the elapsed time, so beside it the name of the other Case gives
// way as the window narrows, down to 32 pixels; its title holds it whole. The width is worked out
// from the window's, because a name left to shrink in the bar would be cut while the search still
// had room to give. --bar-rest is what the rest of the bar needs with the longest problem word,
// "Egress unknown", in the status group. Below 1,000 pixels it is 8rem less, since the track of the
// Case name on screen narrows by that much (TopBar.tsx). e2e/topbar-layout.spec.ts holds the fit.
const NARROW_MARK_CLASS = '[--bar-rest:828px] max-[1000px]:[--bar-rest:700px] max-[1100px]:gap-1'
const INTO_ROOM = {
  maxWidth: `clamp(32px, calc(100vw - var(--bar-rest) - var(${WINDOW_CONTROLS_LEFT_PROPERTY}, 0px) - var(${WINDOW_CONTROLS_RIGHT_PROPERTY}, 0px)), 104px)`
} as const

// Recording, without the camcorder (docs/design-handoff/2026-11-08-top-bar/): a 6px danger dot,
// a mono elapsed timer where the session's start is known (an open launched browser's), and the
// source in secondary text. Where no start is known the timer's place reads "Session running": the
// extension saves a page only when the Operator captures it, so the mark does not say that it
// records. No pill, no fill, no pulse, no "REC". It is the running state of the top bar's capture
// control. `showSource` is off on a Case screen while a launched browser is open and its Capture
// Session panel shows, since the panel names it, and `trigger` adds the chevron of what the mark
// opens. Two facts nothing else in the window states follow the source: the Case that Captures go
// into, when it is not the one on screen, and the extension, while it is connected beside an open
// launched browser.
export function RecordingMark({
  trigger = false,
  showSource = true,
  into,
  className
}: {
  trigger?: boolean
  showSource?: boolean
  into?: string
  className?: string
}) {
  const { data: launched } = useQuery(launchedBrowserStatusQueryOptions)
  const open = launched?.state === 'open'
  const since = open ? launched.browser.sessionStartedAt : null
  const connectedToExtension = useAppStore((s) => s.connectedToExtension)
  // A session outlives the launched browser that started it, and that browser needed no
  // extension, so the extension is named only while one is connected.
  const source = open
    ? launchedBrowserName(launched.browser.label)
    : connectedToExtension
      ? 'extension'
      : null
  const narrows = since === null && into !== undefined
  return (
    <span
      data-testid="topbar-rec"
      className={cn(
        'inline-flex h-7 items-center gap-2 whitespace-nowrap px-1 text-[11px]',
        narrows && NARROW_MARK_CLASS,
        className
      )}
    >
      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-danger-fg" aria-hidden="true" />
      {since !== null ? (
        <>
          <span className="sr-only">Recording</span>
          <Elapsed since={since} />
        </>
      ) : (
        <span className="font-mono text-text-primary">Session running</span>
      )}
      {showSource && source && <span className="text-text-muted">{source}</span>}
      {open && connectedToExtension && (
        <span data-testid="rec-plus-extension" className="text-text-muted">
          + extension
        </span>
      )}
      {into && (
        <span
          data-testid="rec-into"
          title={`into ${into}`}
          className="max-w-[104px] truncate text-text-muted"
          style={narrows ? INTO_ROOM : undefined}
        >
          into {into}
        </span>
      )}
      {trigger && (
        <span aria-hidden="true" className="text-text-faint">
          ▾
        </span>
      )}
    </span>
  )
}

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000)
    return () => clearInterval(timer)
  }, [])
  return (
    <span role="timer" className="font-mono tabular-nums text-text-primary">
      {formatElapsed(now - since)}
    </span>
  )
}
