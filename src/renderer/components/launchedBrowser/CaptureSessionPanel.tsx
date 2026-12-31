import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useNavigate, useParams } from '@tanstack/react-router'
import type {
  LaunchedBrowserNotice,
  LaunchedBrowserSummary,
  LaunchedBrowserTab
} from '@shared/types'
import { Badge, Button } from '@renderer/components/ui'
import { casesQueryOptions } from '@renderer/lib/api/cases'
import { settingsQueryOptions } from '@renderer/lib/api/settings'
import {
  endLaunchedBrowserSession,
  launchedBrowserName,
  launchedBrowserPopOutQueryOptions,
  launchedBrowserStatusQueryOptions,
  popOutPanel
} from '@renderer/lib/api/launchedBrowser'
import { useAppStore } from '@renderer/stores/appStore'
import { cn } from '@renderer/lib/utils'
import { CaptureControl } from '@renderer/components/launchedBrowser/CaptureControl'
import { InfoTip } from '@renderer/components/launchedBrowser/InfoTip'
import { PopOutStub } from '@renderer/components/launchedBrowser/PopOutStub'
import { egressName } from '@renderer/components/launchedBrowser/startDialogModel'
import {
  captureTarget,
  extensionWarningTitle,
  formatElapsed,
  matchesNow,
  notChecked,
  noticeCard,
  panelView,
  passiveBadge,
  routeChangeLine,
  tabCount,
  tabStatus,
  tabTitle,
  type MatchesNow,
  type NotChecked,
  type PanelView,
  type RouteChangeLine
} from '@renderer/components/launchedBrowser/captureSessionPanelModel'

// The rail and its overlay list the tabs; the top bar's popover and the pop-out's window count
// them (`2d`, `1g`).
export type PanelForm = 'rail' | 'overlay' | 'popover' | 'window'

interface PanelProps {
  form: PanelForm
  // Called before a control hands over to another surface, so an overlay or popover can close.
  onDone?: () => void
  // "Open ‹Case›", which the dashboard's popover offers.
  showOpenCase?: boolean
  // The panel is a tab of the Captures screen's right panel. The tab row names it and holds Pop
  // out, and the top bar's mark holds the clock, so the header leaves all three out.
  tabbed?: boolean
}

export function useCaptureSessionView(): PanelView {
  const { data: status } = useQuery(launchedBrowserStatusQueryOptions)
  const dismissed = useAppStore((s) => s.dismissedLaunchNotice)
  return panelView(status, dismissed)
}

const EYEBROW = 'font-display text-[10px] font-semibold uppercase tracking-[.06em] text-text-faint'

// The Capture Session panel (S3), in the forms this step builds: the rail on Case screens, the
// overlay its strip opens, the top bar's popover on the dashboard and in Settings, and the
// pop-out's window, whose title bar names the Case.
export function CaptureSessionPanel({
  form,
  onDone,
  showOpenCase = false,
  tabbed = false
}: PanelProps) {
  const view = useCaptureSessionView()
  const { data: poppedOut = false } = useQuery(launchedBrowserPopOutQueryOptions)
  if (view.kind === 'none') return null
  if (view.kind === 'notice') return <NoticeBody notice={view.notice} />
  // Main docks the panel once the browser has closed; until that event lands, state 10 shows here.
  if (poppedOut && form !== 'window' && view.kind !== 'closed') {
    return <PopOutStub onDone={onDone} />
  }
  return (
    <BrowserBody
      view={view}
      form={form}
      onDone={onDone}
      showOpenCase={showOpenCase}
      tabbed={tabbed}
    />
  )
}

function BrowserBody({
  view,
  form,
  onDone,
  showOpenCase,
  tabbed
}: {
  view: Extract<PanelView, { browser: LaunchedBrowserSummary }>
  form: PanelForm
  onDone?: () => void
  showOpenCase: boolean
  tabbed: boolean
}) {
  const { kind, browser } = view
  const openStartDialog = useAppStore((s) => s.openStartDialog)
  const setStopConfirmOpen = useAppStore((s) => s.setStopConfirmOpen)
  const { data: cases = [] } = useQuery(casesQueryOptions)
  const { data: settings } = useQuery(settingsQueryOptions)
  const [stopping, setStopping] = useState(false)
  const [stopError, setStopError] = useState('')

  const { label, caseId, persona, version, sessionStartedAt, tabs, extensionWarnings, connection } =
    browser
  const portBadge = connection === 'port' && <PortModeBadge />
  const passive = passiveBadge(view)
  const passiveTag = passive && <PassiveBadge text={passive} />
  const routeLine = routeChangeLine(view)
  const name = launchedBrowserName(label)
  // "Launched Chrome · Harbor Desk" (`1f`): the Persona the launch took, fixed for its life.
  const personaPart = persona && (
    <>
      <span aria-hidden="true" className="text-text-faint">
        ·
      </span>
      <span data-testid="launched-persona" className="text-text-primary">
        {persona.label}
      </span>
    </>
  )
  const caseName = cases.find(({ id }) => id === caseId)?.name ?? ''
  const egress = settings?.egress
  // The Egress is fixed for the browser's life: a change ends its Capture Session first.
  const egressText = egress && egress.kind !== 'unavailable' ? egressName(egress) : null
  // The pop-out's title bar names the Case.
  const inPopOut = form === 'window'
  const listsTabs = form === 'rail' || form === 'overlay'
  // The popover only counts tabs; every other form holds the Capture control (#1832).
  const capturesHere = form !== 'popover'
  const pad = listsTabs ? 'px-3 py-2.5' : 'px-2.5 py-2'
  const openCaseLink = showOpenCase && (
    <OpenCaseLink caseId={caseId} caseName={caseName} onDone={onDone} />
  )

  if (kind === 'closed') {
    async function stopSession() {
      setStopping(true)
      setStopError('')
      try {
        await endLaunchedBrowserSession()
      } catch {
        setStopError('The Capture Session could not be stopped.')
      } finally {
        setStopping(false)
      }
    }
    return (
      <div className={cn('flex flex-col gap-1.5 text-[11px] leading-[1.45]', pad)}>
        {tabbed ? (
          portBadge && <div className="flex">{portBadge}</div>
        ) : (
          <div className="flex items-center gap-1.5">
            <PanelTitle />
            {sessionStartedAt !== null && <Elapsed since={sessionStartedAt} />}
            {portBadge}
          </div>
        )}
        <div className="flex items-center gap-1.5">
          <span>
            <span className="font-semibold text-text-primary">{name} closed.</span>{' '}
            <span className="text-text-muted">
              The Capture Session keeps running until you stop it.
            </span>
          </span>
          <InfoTip text="Launching again joins this Capture Session." />
        </div>
        {routeLine && <RouteChangeNote line={routeLine} />}
        <div className="flex flex-wrap gap-1.5">
          {/* The start dialog is the main window's. */}
          {!inPopOut && (
            <Button
              variant="outline"
              onClick={() => {
                onDone?.()
                openStartDialog(caseId)
              }}
            >
              Launch again…
            </Button>
          )}
          <Button variant="outline" disabled={stopping} onClick={() => void stopSession()}>
            Stop Capture Session
          </Button>
        </div>
        {stopError && (
          <p role="alert" className="text-danger-fg">
            {stopError}
          </p>
        )}
        {openCaseLink}
      </div>
    )
  }

  const stopButton = (
    <Button
      variant="outline"
      disabled={kind === 'closing'}
      onClick={() => {
        onDone?.()
        setStopConfirmOpen(true)
      }}
    >
      Stop…
    </Button>
  )
  const closingLine = kind === 'closing' && <div className="text-text-muted">Closing {name}…</div>

  return (
    <div className="flex min-h-0 flex-1 flex-col text-[11px] leading-[1.45]">
      {tabbed ? (
        <div className={cn('flex items-start gap-2 border-b border-border', pad)}>
          <div className="flex min-w-0 flex-1 flex-col gap-[3px]">
            <div className="flex flex-wrap items-baseline gap-x-1.5">
              <span className="font-semibold text-text-primary">{name}</span>
              {personaPart}
              {version && <span className="text-text-muted">{version}</span>}
              {portBadge}
              {passiveTag}
            </div>
            <IntoCase form={form} caseId={caseId} caseName={caseName} egress={egressText} />
            {closingLine}
          </div>
          {stopButton}
        </div>
      ) : (
        <div className={cn('flex flex-col gap-[3px] border-b border-border', pad)}>
          <div className="flex items-center gap-1.5">
            {/* The badges wrap under the title, so Pop out and Stop keep their place. */}
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
              <PanelTitle />
              {sessionStartedAt !== null && <Elapsed since={sessionStartedAt} />}
              {portBadge}
              {passiveTag}
            </div>
            {!inPopOut && (
              <Button
                variant="link"
                disabled={kind === 'closing'}
                className="px-0 text-[11px] text-text-muted underline"
                onClick={() => {
                  onDone?.()
                  void popOutPanel()
                }}
              >
                Pop out
              </Button>
            )}
            {stopButton}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-semibold text-text-primary">{name}</span>
            {personaPart}
            {egressText && (
              <>
                <span aria-hidden="true" className="text-text-faint">
                  ·
                </span>
                <span className="text-text-muted">{egressText}</span>
              </>
            )}
          </div>
          {!inPopOut && <IntoCase form={form} caseId={caseId} caseName={caseName} />}
          {closingLine}
        </div>
      )}
      {extensionWarnings.length > 0 && (
        <div className={pad}>
          <ExtensionWarning count={extensionWarnings.length} egress={egressText} />
        </div>
      )}
      {browser.extensionMissing && kind === 'open' && (
        <div className={pad}>
          <ExtensionMissing />
        </div>
      )}
      {routeLine && (
        <div className={cn('border-b border-border', pad)}>
          <RouteChangeNote line={routeLine} />
        </div>
      )}
      {capturesHere && kind === 'open' && <CaptureControl browser={browser} pad={pad} />}
      {listsTabs ? (
        <TabList tabs={tabs} selectable={!browser.captureUnavailable} />
      ) : (
        <div className={cn('flex flex-col gap-1.5', pad)}>
          <span className="text-text-muted">{tabCount(tabs.length)}</span>
          {openCaseLink}
        </div>
      )}
    </div>
  )
}

// Where Captures go. The Case on screen is already named there, so it is "this Case". The popover
// shows where no Case is on screen, and another Case's screen is not the browser's, so both name
// the Case.
function IntoCase({
  form,
  caseId,
  caseName,
  egress = null
}: {
  form: PanelForm
  caseId: string
  caseName: string
  // The Egress, where the line leads with it.
  egress?: string | null
}) {
  const { caseId: onScreen } = useParams({ strict: false }) as { caseId?: string }
  const here = form !== 'popover' && onScreen === caseId
  const into = `Into ${here ? 'this Case' : caseName}`
  return <div className="text-text-muted">{egress ? `${egress} · ${into}` : into}</div>
}

// "Open ‹Case›", which only the dashboard's popover offers.
function OpenCaseLink({
  caseId,
  caseName,
  onDone
}: {
  caseId: string
  caseName: string
  onDone?: () => void
}) {
  const navigate = useNavigate()
  return (
    <Button
      variant="link"
      className="h-auto self-start px-0 text-[11px] text-text-muted underline"
      onClick={() => {
        onDone?.()
        void navigate({ to: '/cases/$caseId', params: { caseId } })
      }}
    >
      Open {caseName}
    </Button>
  )
}

function PanelTitle() {
  return (
    <span className="font-display text-xs font-semibold text-text-primary">Capture Session</span>
  )
}

// The whole Capture Session runs in port mode (`1t`, HANDOFF.md's edge cases), on the danger
// tokens: other programs on the computer can drive this browser.
function PortModeBadge() {
  return (
    <Badge
      variant="danger"
      data-testid="capture-session-port-mode"
      className="px-1.5 font-display text-[10px] font-semibold"
    >
      Port mode
    </Badge>
  )
}

// The passive rule in force (#600), on the accent tokens: it states what the session takes, and
// warns of nothing.
function PassiveBadge({ text }: { text: string }) {
  return (
    <Badge
      variant="accent"
      data-testid="capture-session-passive"
      className="px-1.5 font-display text-[10px] font-semibold"
    >
      {text}
    </Badge>
  )
}

function RouteChangeNote({ line: { label, url, earlier } }: { line: RouteChangeLine }) {
  return (
    // A narrow form wraps the address under the label rather than cut it to nothing.
    <div
      data-testid="capture-session-route-change"
      className="flex min-w-0 flex-wrap items-baseline gap-x-1 text-text-muted"
    >
      <span className="shrink-0">{label}</span>
      <span title={url} className="min-w-0 max-w-full truncate font-mono text-[10px]">
        {url}
      </span>
      {earlier && <span className="shrink-0">· {earlier}</span>}
    </div>
  )
}

// Both clocks are this machine's, so main's start time and the renderer's now compare.
function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000)
    return () => clearInterval(timer)
  }, [])
  return (
    <span role="timer" className="font-mono text-[10px] text-text-muted">
      {formatElapsed(now - since)}
    </span>
  )
}

// State 9 (`1m`). The launcher warns only while the Egress is not Direct.
function ExtensionWarning({ count, egress }: { count: number; egress: string | null }) {
  const tip =
    'Shown only while the Egress is not Direct. ' +
    `With the Egress on ${egress ?? 'a proxy'}, an extension can replace the proxy setting, and ` +
    'Birdbrain cannot check what it does. The Capture Session continues; the warning refuses ' +
    'nothing. Remove it in the browser if you did not add it.'
  return (
    <div
      role="status"
      className="rounded border border-l-[3px] border-border border-l-warning-fg bg-card px-2.5 py-[7px]"
    >
      <div className="flex items-center gap-1.5">
        <span className="font-semibold text-text-primary">{extensionWarningTitle(count)}</span>
        <InfoTip text={tip} />
      </div>
      <div className="text-text-muted">It could change how traffic leaves this browser.</div>
    </div>
  )
}

// Birdbrain's own extension (#2951). The browser and its Captures work without it.
function ExtensionMissing() {
  return (
    <div
      role="status"
      className="rounded border border-l-[3px] border-border border-l-warning-fg bg-card px-2.5 py-[7px]"
    >
      <div className="font-semibold text-text-primary">Birdbrain&apos;s extension did not load</div>
      <div className="text-text-muted">
        This browser has no right-click menu, Quote, Tag or Selector highlights. Captures still
        work. To try again, close the browser and launch it again.
      </div>
    </div>
  )
}

// Each row names its tab, and once the engine records it, whether its page was recorded from
// its first request or why it cannot be captured (`1k`), and the Selectors its page matches now
// or that its page was not checked for them.
// A row the Capture control can take is a button that makes it the capture target.
function TabList({ tabs, selectable }: { tabs: LaunchedBrowserTab[]; selectable: boolean }) {
  const pickedId = useAppStore((s) => s.captureTargetId)
  const setTarget = useAppStore((s) => s.setCaptureTargetId)
  const target = captureTarget(tabs, pickedId)
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-auto px-3 py-2">
      {tabs.length === 0 ? (
        <p className="text-text-muted">{tabCount(0)}</p>
      ) : (
        <>
          <div className={EYEBROW}>{tabCount(tabs.length)}</div>
          <ul aria-label="Tabs" className="flex flex-col gap-1.5">
            {tabs.map((tab) => {
              const status = tabStatus(tab)
              const matches = matchesNow(tab)
              const unchecked = notChecked(tab)
              const takes =
                selectable && tab.refusal === undefined && tab.firstRequest !== undefined
              const chosen = target?.targetId === tab.targetId
              const body = (
                <>
                  {/* The address is the title of these two texts, not of the row: Chromium would
                      show it as a second tooltip over an "i" mark in the row. */}
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span title={tab.url} className="truncate font-semibold text-text-primary">
                      {tabTitle(tab)}
                    </span>
                    {status && <TabStatusLabel status={status} />}
                  </div>
                  <div title={tab.url} className="truncate font-mono text-[10px] text-text-muted">
                    {tab.url}
                  </div>
                  {matches && <MatchesNowLine matches={matches} />}
                  {unchecked && <NotCheckedLine line={unchecked} />}
                  {tab.refusal === 'crashed' && (
                    <div className="text-danger-fg">Reload it in the browser, then capture.</div>
                  )}
                </>
              )
              return (
                <li
                  key={tab.targetId}
                  className={cn(
                    'min-w-0 rounded border bg-card',
                    tab.refusal === 'private' || tab.refusal === 'not-http'
                      ? 'border-dotted border-border text-text-muted'
                      : tab.refusal === 'crashed'
                        ? 'border-danger-line bg-danger-surface'
                        : chosen
                          ? 'border-accent'
                          : 'border-border'
                  )}
                >
                  {takes ? (
                    <button
                      type="button"
                      aria-pressed={chosen}
                      className="w-full min-w-0 px-[7px] py-[5px] text-left"
                      onClick={() => setTarget(tab.targetId)}
                    >
                      {body}
                    </button>
                  ) : (
                    <div className="px-[7px] py-[5px]">{body}</div>
                  )}
                </li>
              )
            })}
          </ul>
        </>
      )}
    </div>
  )
}

function MatchesNowLine({ matches }: { matches: MatchesNow }) {
  const { label, selectors, tip } = matches
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1 text-[10px]">
      <span className="text-text-muted">{label}</span>
      {selectors.map(({ id, name }) => (
        <span
          key={id}
          title={name}
          className="max-w-full truncate rounded border border-border px-1 font-mono text-text-secondary"
        >
          {name}
        </span>
      ))}
      <InfoTip text={tip} />
    </div>
  )
}

function NotCheckedLine({ line: { label, tip } }: { line: NotChecked }) {
  return (
    <div className="flex items-center gap-1 text-[10px] text-text-muted">
      <span>{label}</span>
      <InfoTip text={tip} />
    </div>
  )
}

function TabStatusLabel({ status }: { status: NonNullable<ReturnType<typeof tabStatus>> }) {
  const { label, tip, tone } = status
  return (
    <span className="flex shrink-0 items-center gap-1">
      <span
        className={cn(
          'whitespace-nowrap text-[10px]',
          tone === 'chip' && 'rounded border border-border-strong px-1 font-mono text-text-muted',
          tone === 'muted' && 'text-text-muted',
          tone === 'danger' && 'font-semibold text-danger-fg'
        )}
      >
        {label}
      </span>
      {tip && <InfoTip text={tip} />}
    </span>
  )
}

// State 11 and its kin: how the last launched browser closed, until the Operator dismisses it.
function NoticeBody({ notice }: { notice: LaunchedBrowserNotice }) {
  const dismiss = useAppStore((s) => s.dismissLaunchNotice)
  const { title, detail } = noticeCard(notice)
  return (
    <div className="px-3 py-2.5 text-[11px] leading-[1.45]">
      <div
        role="status"
        className="rounded border border-l-[3px] border-border border-l-danger-fg bg-card px-2.5 py-[7px]"
      >
        <div className="font-semibold text-text-primary">{title}</div>
        <div className="text-text-muted">{detail}</div>
        <div className="mt-1.5">
          <Button variant="ghost" onClick={() => dismiss(notice)}>
            Dismiss
          </Button>
        </div>
      </div>
    </div>
  )
}
