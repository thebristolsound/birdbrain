import { createElement, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useMatchRoute, useNavigate } from '@tanstack/react-router'
import { Activity, Clock, Loader2, Puzzle, type LucideIcon } from 'lucide-react'
import type { EgressSetting } from '@shared/types'
import {
  Button,
  Popover,
  PopoverContent,
  PopoverTrigger,
  ReadFailed,
  failedRead
} from '@renderer/components/ui'
import { useAppStore } from '@renderer/stores/appStore'
import { setStatusPopover, useStatusStore } from '@renderer/stores/statusStore'
import { settingsQueryOptions } from '@renderer/lib/api/settings'
import { vpnStatusQueryOptions } from '@renderer/lib/api/egress'
import { recaptureQueueQueryOptions } from '@renderer/lib/api/recapture'
import { cn } from '@renderer/lib/utils'
import { useVpnWarningStore } from '@renderer/lib/vpnWarning'
import { versionsDiffer } from '@renderer/lib/extensionVersion'
import { egressIcon } from '@renderer/components/status/egressText'
import {
  statusModel,
  type Severity,
  type Signal
} from '@renderer/components/status/statusGroupModel'
import { BackgroundJobs, LINK } from '@renderer/components/status/BackgroundJobs'
import { CaptureLog, useSelfTest } from '@renderer/components/status/CaptureHealth'
import { SignalText } from '@renderer/components/status/SignalText'
import { WarningRing } from '@renderer/components/status/WarningRing'

// The top bar's one status control (docs/design-handoff/2026-11-08-top-bar/, Option B): the
// Egress, the extension connection and Capture Health as three faint dots in a neutral pill.
// Nothing in the chrome paints a status background. A problem's icon joins its dot and both take
// the danger colour, with one short word. An advisory is a hollow ring in the warning colour in
// place of its dot, with no icon and no word, so it differs from nominal by shape as well as
// colour (ADR-0032 VPN rule 2, amended after that folder's notes, which still give an advisory a
// word). The pill itself stays unfilled. The button's accessible name is the whole state
// (statusGroupModel's summary), and a
// polite live region announces severity changes only, never each count. Click opens the three
// rows, and above the buttons the Background Jobs list: every Batch, with what each of its jobs
// waits for or how it ended (#2124). A Batch that ends with failures leaves a ring and a count on
// the closed control until the popover is opened.

const FG: Record<Severity, string> = {
  nominal: 'text-text-faint',
  warning: 'text-warning-fg',
  danger: 'text-danger-fg'
}
const DOT: Record<Severity, string> = {
  nominal: 'h-1.5 w-1.5 bg-text-faint',
  // Forced colours drop a shadow and keep a border, so the ring has one there.
  warning:
    'h-[7px] w-[7px] shadow-[inset_0_0_0_1.5px_var(--color-warning-fg)] forced-colors:border-2',
  danger: 'h-1.5 w-1.5 bg-danger-fg'
}

const UNREAD_EGRESS: EgressSetting = { kind: 'unavailable' }

const keepOpenForVpnWarning = (event: Event) => {
  if (useVpnWarningStore.getState().open) event.preventDefault()
}

export function StatusGroup() {
  const navigate = useNavigate()
  const matchRoute = useMatchRoute()
  const open = useStatusStore((s) => s.popoverOpen)
  const newFailures = useStatusStore((s) => s.newFailures)
  const jobsId = useId()
  const [showLog, setShowLog] = useState(false)
  const selfTest = useSelfTest()
  // The bar of Settings and the bar of every other screen each mount this control anew, closed.
  useEffect(() => () => setStatusPopover(false), [])
  const connectedToExtension = useAppStore((s) => s.connectedToExtension)
  const extensionVersions = useAppStore((s) => s.extensionVersions)
  const captureStats = useAppStore((s) => s.captureStats)
  const sessionActive = useAppStore((s) => s.sessionActive)
  const { data: settings, isError: settingsFailed } = useQuery(settingsQueryOptions)
  const egress = settings?.egress
  // A failed settings read leaves the Egress unknown, with the unknown Egress's icon.
  const egressReadFailed = settingsFailed && !egress
  const iconEgress = egress ?? (egressReadFailed ? UNREAD_EGRESS : undefined)
  const direct = egress?.kind === 'direct'
  const { data: vpn, isError: vpnFailed } = useQuery({ ...vpnStatusQueryOptions, enabled: direct })
  // A VPN connects and drops outside Birdbrain, so a failed check leaves the route unknown and
  // the reading before it is not shown in its place.
  const vpnReadFailed = direct && vpnFailed
  const vpnSeen = direct && !vpnFailed ? vpn?.vpnSeen : undefined
  // The button shows queued background captures while closed. A job that starts or ends emits a
  // recapture event, so the queue is re-read on each one, then polled while something is pending.
  const latestRecaptureEvent = useAppStore((s) =>
    s.captureEvents.find((event) => event.source === 'recapture')
  )
  const queueRead = useQuery({
    ...recaptureQueueQueryOptions,
    refetchInterval: (query) => ((query.state.data?.pending ?? 0) > 0 ? 2000 : false)
  })
  const { data: queue, refetch: refetchQueue } = queueRead
  const queueFailure = failedRead(['background captures', queueRead])
  useEffect(() => {
    if (latestRecaptureEvent) void refetchQueue()
  }, [latestRecaptureEvent, refetchQueue])
  const pending = queue?.pending ?? 0
  const held = queue?.held ?? 0
  const failures = Object.values(newFailures).reduce((sum, { count }) => sum + count, 0)

  const model = statusModel({
    egress,
    egressReadFailed,
    vpnSeen,
    vpnReadFailed,
    connectedToExtension,
    extensionVersionDiffers: versionsDiffer(extensionVersions),
    successCount: captureStats.successCount,
    failCount: captureStats.failCount,
    sessionActive,
    pending,
    held,
    newFailures: failures,
    queueUnread: queueFailure ? 'failed' : queue ? undefined : 'reading'
  })
  const [extension, egressSignal, health] = model.signals

  // Announce a change of severity, not a change of count: the stored count ticks on every
  // Capture and would be unbearable read aloud.
  const [announcement, setAnnouncement] = useState('')
  const lastSeverity = useRef(model.severity)
  useEffect(() => {
    if (lastSeverity.current === model.severity) return
    lastSeverity.current = model.severity
    setAnnouncement(model.summary)
  }, [model.severity, model.summary])

  // In the bar only the worst signal's dot takes a colour; the popover's rows keep their own.
  const barSeverity = (signal: Signal): Severity =>
    signal.key === model.worst?.key ? signal.severity : 'nominal'

  // Only a problem brings its icon into the bar.
  const worstIcon: LucideIcon | null =
    model.severity !== 'danger'
      ? null
      : model.worst?.key === 'egress' && iconEgress
        ? egressIcon(iconEgress, vpnSeen)
        : model.worst?.key === 'health'
          ? Activity
          : null

  // The log takes most of the list's height, so it closes on the way to the list.
  const showJobs = () => {
    setShowLog(false)
    const list = document.getElementById(jobsId)
    // jsdom has no layout, so it has no scrollIntoView either.
    list?.scrollIntoView?.({ block: 'nearest' })
    list?.focus({ preventScroll: true, focusVisible: true })
  }

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setStatusPopover(next)
        if (!next) setShowLog(false)
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="status-group"
          data-severity={model.severity}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label={model.summary}
          title={model.summary}
          className={cn(
            'inline-flex h-7 shrink-0 items-center gap-2 rounded-full border border-border-strong px-2.5 text-[11px] font-medium text-text-muted transition-colors hover:bg-elevated',
            open && 'bg-elevated'
          )}
        >
          <span className="inline-flex items-center gap-1" aria-hidden="true">
            <Dot severity={barSeverity(extension)} />
            <Dot severity={barSeverity(egressSignal)} />
            <Dot severity={barSeverity(health)} />
          </span>
          {worstIcon &&
            model.worst &&
            createElement(worstIcon, {
              className: cn('h-3 w-3 shrink-0', FG[model.worst.severity]),
              'aria-hidden': true
            })}
          {/* The e2e for the VPN warning reads the Egress text here (vpn-warning.spec.ts). */}
          <span
            data-testid="egress-indicator"
            title={`Egress: ${egressSignal.text}`}
            className="sr-only"
          >
            {egressSignal.text}
          </span>
          {(model.count !== null || model.word) && (
            <span className="whitespace-nowrap text-text-secondary">
              {model.count !== null && <span className="tabular-nums">{model.count}</span>}
              {model.count !== null && model.word && <span className="text-text-faint"> · </span>}
              {/* Only a problem has a word, and it shows at every width. */}
              {model.word && <span data-testid="status-word">{model.word}</span>}
            </span>
          )}
          {model.queued && (
            <span
              data-testid="recapture-pending-indicator"
              title={model.queued}
              className="inline-flex items-center gap-1 tabular-nums text-text-secondary"
            >
              <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
              {pending}
            </span>
          )}
          {model.held && (
            <span
              data-testid="recapture-held-indicator"
              title={model.held}
              className="inline-flex items-center gap-1 tabular-nums text-text-secondary"
            >
              <Clock className="h-3 w-3" aria-hidden="true" />
              {held}
            </span>
          )}
          {model.newFailures && (
            <span
              data-testid="new-failures-indicator"
              title={model.newFailures}
              className="inline-flex items-center gap-1 tabular-nums text-text-secondary"
            >
              <WarningRing />
              {failures}
            </span>
          )}
        </button>
      </PopoverTrigger>
      <span aria-live="polite" className="sr-only">
        {announcement}
      </span>
      <PopoverContent
        align="end"
        sideOffset={6}
        aria-label="Status"
        className="max-h-[var(--radix-popover-content-available-height)] w-[460px] overflow-y-auto p-0"
        // The first control inside can be a Batch's Resume or a job's Cancel, and the Enter that
        // opened the popover repeats while it is held down. So focus starts on the popover itself.
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          ;(event.currentTarget as HTMLElement | null)?.focus()
        }}
        // Resume and Retry can raise the VPN warning, which takes focus, presses and Escape from
        // the popover. The list stays open behind it, to show what the answer did.
        onInteractOutside={keepOpenForVpnWarning}
        onEscapeKeyDown={keepOpenForVpnWarning}
      >
        <div className="px-2.5 py-2 font-display text-[10px] font-semibold uppercase tracking-wider text-text-faint">
          Status
        </div>
        <Row icon={Puzzle} signal={extension} />
        {/* An Egress still being read takes the unknown Egress's icon, as a failed read does. */}
        <Row icon={egressIcon(iconEgress ?? UNREAD_EGRESS, vpnSeen)} signal={egressSignal} />
        <Row icon={Activity} signal={health}>
          <button type="button" className={LINK} onClick={showJobs}>
            Background Jobs
          </button>
        </Row>
        {queueFailure && (
          <ReadFailed {...queueFailure} compact className="border-t border-border px-2.5 py-2" />
        )}
        {queueRead.isPending && (
          <div className="border-t border-border px-2.5 py-2 text-[11px] text-text-muted">
            Reading background captures…
          </div>
        )}
        <BackgroundJobs id={jobsId} className={showLog ? 'max-h-32' : 'max-h-[55vh]'} />
        <div className="flex gap-2 border-t border-border px-2.5 py-2">
          <Button
            variant="outline"
            size="xs"
            aria-expanded={showLog}
            onClick={() => setShowLog((v) => !v)}
          >
            Capture log
          </Button>
          <Button
            variant="outline"
            size="xs"
            onClick={() => {
              setStatusPopover(false)
              // From Settings this replaces the entry, so "Return to Birdbrain" still leaves.
              void navigate({
                to: '/settings',
                search: { section: 'egress' },
                replace: Boolean(matchRoute({ to: '/settings' }))
              })
            }}
          >
            Egress settings
          </Button>
        </div>
        {showLog && (
          <div className="border-t border-border">
            <CaptureLog selfTest={selfTest} onShowJobs={showJobs} />
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}

function Dot({ severity }: { severity: Severity }) {
  return (
    <span
      data-testid="status-dot"
      data-severity={severity}
      className={cn('shrink-0 rounded-full', DOT[severity])}
    />
  )
}

function Row({
  icon,
  signal,
  children
}: {
  icon: LucideIcon
  signal: Signal
  children?: ReactNode
}) {
  // A signal with a shorter menu text carries advice, the app's own words, which wraps rather
  // than losing its end to an ellipsis.
  const advice = signal.short !== undefined
  return (
    <div
      data-testid={`status-row-${signal.key}`}
      className={cn(
        'grid gap-2 border-t border-border px-2.5 py-1.5 text-[11px]',
        children
          ? 'grid-cols-[18px_auto_minmax(0,1fr)_auto]'
          : 'grid-cols-[18px_auto_minmax(0,1fr)]',
        advice ? 'items-start' : 'items-center'
      )}
    >
      {createElement(icon, { className: 'h-3.5 w-3.5 text-text-muted', 'aria-hidden': true })}
      <span className="whitespace-nowrap text-text-primary">{signal.name}</span>
      {/* A long Egress label gives way, not the row's name: it ends in an ellipsis and the title
          holds it whole, as the Case name's does in the bar. */}
      <span
        title={signal.text}
        className={cn(
          'flex min-w-0 justify-end gap-1.5',
          advice ? 'items-baseline' : 'items-center',
          signal.severity === 'nominal' ? 'text-text-secondary' : FG[signal.severity]
        )}
      >
        <Dot severity={signal.severity} />
        <span className={advice ? 'min-w-0' : 'truncate'}>
          <SignalText text={signal.text} />
        </span>
      </span>
      {children}
    </div>
  )
}
