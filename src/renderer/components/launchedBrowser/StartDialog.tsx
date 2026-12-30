import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useMatchRoute, useNavigate } from '@tanstack/react-router'
import { ChevronRight } from 'lucide-react'
import type {
  KnownEgress,
  LaunchedBrowserLaunchOptions,
  LaunchedBrowserOption,
  LaunchedBrowserStatus
} from '@shared/types'
import { refusalCode, type VpnWarningCheck } from '@shared/ipc'
import { Button, Dialog, DialogContent, DialogTitle, Input } from '@renderer/components/ui'
import { casesQueryOptions } from '@renderer/lib/api/cases'
import { personasQueryOptions } from '@renderer/lib/api/personas'
import { useSessionMutations } from '@renderer/lib/api/session'
import { settingsQueryOptions, useSettingsMutations } from '@renderer/lib/api/settings'
import { vpnStatusQueryOptions } from '@renderer/lib/api/egress'
import { birdbrain } from '@renderer/lib/birdbrain'
import { VPN_SESSION_CAVEAT } from '@renderer/components/status/VpnWarningDialog'
import { PERSONA_LAUNCHED_LIMITS } from '@renderer/components/settings/PersonasSection'
import type { SettingsSection } from '@renderer/components/settings/SettingsView'
import {
  cancelBrowserLaunch,
  launchBrowser,
  launchedBrowserStatusQueryOptions,
  launchedBrowsersQueryOptions,
  watchLaunchLog,
  type LaunchLogWatch
} from '@renderer/lib/api/launchedBrowser'
import { useAppStore } from '@renderer/stores/appStore'
import { cn } from '@renderer/lib/utils'
import { InfoTip } from '@renderer/components/launchedBrowser/InfoTip'
import { LeftoverBrowserNotice } from '@renderer/components/launchedBrowser/LeftoverBrowserNotice'
import {
  AUTOMATION_TIP,
  LAST_VERSION_LABEL,
  NO_BROWSER_REFUSAL,
  CASES_UNREAD_REFUSAL,
  NO_CASE_REFUSAL,
  PASSIVE_CHOICES,
  PASSIVE_LABEL,
  PORT_MODE_HINT,
  PORT_MODE_LABEL,
  PORT_MODE_TIP,
  PORT_MODE_WARNING,
  UNREADABLE_EGRESS_REFUSAL,
  busyRefusal,
  egressName,
  launchSteps,
  passiveControl,
  passiveRuleOf,
  portModeControl,
  refusalFor,
  unavailableRefusal,
  type LaunchRefusal,
  type PassiveChoice,
  type StepProgress
} from '@renderer/components/launchedBrowser/startDialogModel'

// A session warning main says is due for a Case (ADR-0032 VPN rule 3), with the Operator's
// choice to stop warning on this network. The choice starts unmade, and it is a choice about
// `network`, the one the form was drawn for.
interface SessionWarning {
  caseId: string
  canMute: boolean
  mute: boolean
  network: string | undefined
}

function sessionWarning(caseId: string, check: VpnWarningCheck): SessionWarning | null {
  const { warn, canMute, network } = check
  return warn ? { caseId, canMute, mute: false, network } : null
}

// Whether a later check saw the network the form was drawn for. A network that could not be
// read matches nothing.
function sameNetwork(shown: SessionWarning, { network }: VpnWarningCheck): boolean {
  return shown.network !== undefined && shown.network === network
}

const STEP_MARKS: Readonly<Record<StepProgress, { mark: string; className: string }>> = {
  done: { mark: '✓', className: 'text-success-fg' },
  current: { mark: '◌', className: 'text-accent' },
  pending: { mark: '·', className: 'text-text-faint' }
}

// The start dialog (S2: `1b` to `1e`), mounted once at the root and opened for a Case from the
// top bar or the command palette. It launches into the Case it was opened for, which it
// activates first, as the capture menu's session start does. Opened where no Case is on screen,
// it asks which Case, preset to the last one opened. The Persona picker defaults to none, and the
// launch takes the Persona once (#1833).
export function StartDialog() {
  const namedCaseId = useAppStore((s) => s.startDialogCaseId)
  const picking = useAppStore((s) => s.startDialogPicking)
  const close = useAppStore((s) => s.closeStartDialog)
  const sessionActive = useAppStore((s) => s.sessionActive)
  const openDialogs = useAppStore((s) => s.openDialogCount)
  const setPanelHidden = useAppStore((s) => s.setCaptureSessionPanelHidden)
  const navigate = useNavigate()
  const matchRoute = useMatchRoute()
  const open = namedCaseId !== null || picking

  const {
    data: readCases,
    isError: casesFailed,
    refetch: readCasesAgain
  } = useQuery(casesQueryOptions)
  const cases = readCases ?? []
  // The dialog stays mounted while closed, so a failed read of the Cases would stand for good.
  // Opening on the picker reads them again, which is what its refusal tells the Operator to do.
  // Once per opening: a read that fails again passes through loading and back to failed, and
  // reading again each time it fails would never stop.
  const readAgainThisOpening = useRef(false)
  useEffect(() => {
    if (!open || !picking) {
      readAgainThisOpening.current = false
      return
    }
    if (!casesFailed || readAgainThisOpening.current) return
    readAgainThisOpening.current = true
    void readCasesAgain()
  }, [open, picking, casesFailed, readCasesAgain])
  const { data: settings } = useQuery(settingsQueryOptions)
  const [pickedCaseId, setPickedCaseId] = useState('')
  // The Case to launch into: the one the dialog was opened for, else the Operator's pick, else
  // the last Case opened, else the first Case there is.
  const pickable = cases.filter((c) => !c.archived)
  const pickedCase =
    pickable.find(({ id }) => id === pickedCaseId) ??
    pickable.find(({ id }) => id === settings?.lastActiveCaseId) ??
    pickable[0]
  const caseId = namedCaseId ?? (picking ? (pickedCase?.id ?? null) : null)
  const { data: status } = useQuery(launchedBrowserStatusQueryOptions)
  const { data: browsers } = useQuery({ ...launchedBrowsersQueryOptions, enabled: open })
  const { activateCase } = useSessionMutations()
  const { update } = useSettingsMutations()

  const [selectedPath, setSelectedPath] = useState('')
  const { data: personas = [] } = useQuery({ ...personasQueryOptions, enabled: open })
  const [pickedPersonaId, setPickedPersonaId] = useState('')
  // Live Personas only: one deleted while the dialog is open drops back to none, as the select
  // then shows.
  const persona = personas.find(({ id }) => id === pickedPersonaId)
  // The browser being launched and the Egress it was launched with.
  const [launching, setLaunching] = useState<{
    browser: LaunchedBrowserOption
    egress: KnownEgress
  } | null>(null)
  const [refusal, setRefusal] = useState<LaunchRefusal | null>(null)
  // The launched browser's status when Launch was pressed, which a state 4 refusal corrects.
  const [pressedAt, setPressedAt] = useState<LaunchedBrowserStatus | undefined>()
  // The entry main logged for the launch that ended in `refusal`, which its card's Report this
  // cites.
  const [logEntryId, setLogEntryId] = useState<string | null>(null)
  const launchLog = useRef<LaunchLogWatch | null>(null)
  const [cancelling, setCancelling] = useState(false)
  const [cancelError, setCancelError] = useState('')
  const cancelled = useRef(false)
  const [typedName, setTypedName] = useState('')
  const [nameError, setNameError] = useState('')
  const [warning, setWarning] = useState<SessionWarning | null>(null)
  // The Operator's choice of port mode, for a launch that starts a Capture Session.
  const [portChosen, setPortChosen] = useState(false)
  // The Operator's choice of what the Capture Session captures without a click (#600).
  const [passiveChosen, setPassiveChosen] = useState<PassiveChoice>('none')
  // Counts the questions put to main, so an answer that arrives after a later question is dropped.
  const lastAsk = useRef(0)

  // Which opening of the dialog this is, for the check that runs on each one.
  const [opening, setOpening] = useState(0)

  function clearRefusal() {
    launchLog.current?.stop()
    launchLog.current = null
    setLogEntryId(null)
    setRefusal(null)
  }

  // Every way out of the dialog comes here, so the next opening starts clean.
  function dismiss() {
    setLaunching(null)
    clearRefusal()
    setCancelling(false)
    setCancelError('')
    setPickedCaseId('')
    setPickedPersonaId('')
    setTypedName('')
    setNameError('')
    setWarning(null)
    setPortChosen(false)
    setPassiveChosen('none')
    setOpening((count) => count + 1)
    lastAsk.current += 1
    cancelled.current = false
    close()
  }

  const caseName = cases.find(({ id }) => id === caseId)?.name ?? ''
  const portMode = portModeControl(status, sessionActive, portChosen)
  const passiveMode = passiveControl(status, sessionActive, passiveChosen)
  const browser =
    browsers?.find(({ executablePath }) => executablePath === selectedPath) ?? browsers?.[0]
  const egress = settings?.egress
  const knownEgress: KnownEgress | null = egress && egress.kind !== 'unavailable' ? egress : null
  const operatorName = settings?.operatorName?.trim() ?? ''
  // No operator name is saved, so the dialog asks for one and saves it on Launch.
  const askName = settings !== undefined && operatorName === ''
  // The no-VPN words (`1b`), beside a Direct Egress only: the indicator's words, with the session
  // warning's caveat behind them, since Birdbrain sees this computer's route and not the browser's.
  const direct = knownEgress?.kind === 'direct'
  const { data: vpn } = useQuery({ ...vpnStatusQueryOptions, enabled: open && direct })
  const noVpnSeen = direct && vpn?.vpnSeen === false

  // Main is asked when the dialog opens for a Case, so the form says a warning is due before
  // Launch is pressed. A check that fails here shows no warning; Launch asks again.
  useEffect(() => {
    if (!open || caseId === null) return
    lastAsk.current += 1
    const ask = lastAsk.current
    birdbrain.egress.checkVpnWarning({ caseId }, 'session').then(
      (check) => {
        if (ask === lastAsk.current) setWarning(sessionWarning(caseId, check))
      },
      () => undefined
    )
  }, [open, caseId])
  const dueWarning = warning?.caseId === caseId ? warning : null

  // A refusal known before the launch starts. A missing operator name is asked for in its row.
  const blocked =
    unavailableRefusal(status) ??
    busyRefusal(status) ??
    // No Case to pick is said only of a list that was read: a failed read has its own words,
    // and one still in flight holds Launch without a reason, since `caseId` is null.
    (picking && casesFailed && !readCases ? CASES_UNREAD_REFUSAL : null) ??
    (picking && readCases && pickable.length === 0 ? NO_CASE_REFUSAL : null) ??
    (browsers?.length === 0 ? NO_BROWSER_REFUSAL : null) ??
    (egress?.kind === 'unavailable' ? UNREADABLE_EGRESS_REFUSAL : null)
  // Main refuses with state 4 where this status was behind. The next status says whether that
  // browser is still open, so the refusal does not outlast it.
  const outdated = refusal?.state === 4 && status !== pressedAt
  const shownRefusal = launching ? null : (blocked ?? (outdated ? null : refusal))
  const busy = shownRefusal?.state === 4
  const canLaunch =
    !launching &&
    !blocked &&
    caseId !== null &&
    browser !== undefined &&
    knownEgress !== null &&
    (askName ? typedName.trim() !== '' : operatorName !== '')

  // One browser found has no select to take the focus. The name field takes it while the
  // dialog asks for a name, and otherwise Launch does once it can be pressed.
  const loneBrowser = browsers?.length === 1
  const nameField = useRef<HTMLInputElement>(null)
  const launchButton = useRef<HTMLButtonElement>(null)
  const unclaimedFocus = open && !picking && !launching && loneBrowser
  const focusName = unclaimedFocus && askName
  const focusLaunch = unclaimedFocus && !askName && canLaunch
  useEffect(() => {
    if (focusName) nameField.current?.focus()
  }, [focusName])
  useEffect(() => {
    if (focusLaunch) launchButton.current?.focus()
  }, [focusLaunch])

  // Saved as typed, as the Operator tab saves it: the name is trimmed only to test for a blank.
  async function nameSaved(): Promise<boolean> {
    if (!askName) return true
    try {
      await update.mutateAsync({ operatorName: typedName })
      return true
    } catch {
      setNameError('The name could not be saved.')
      return false
    }
  }

  // Asked again on the press: the network can change while the dialog is open. A tick the
  // Operator made stays only while the press finds the network it was made for, so a held
  // launch does not undo it and a changed network does not inherit it.
  async function askVpnWarningAgain(forCase: string): Promise<VpnWarningCheck> {
    lastAsk.current += 1
    const check = await birdbrain.egress.checkVpnWarning({ caseId: forCase }, 'session')
    const next = sessionWarning(forCase, check)
    const keepTick = dueWarning !== null && dueWarning.mute && sameNetwork(dueWarning, check)
    setWarning(next && { ...next, mute: keepTick && next.canMute })
    return check
  }

  const cameDue = ({ warn }: VpnWarningCheck) => warn && dueWarning === null

  // Tells main the Operator went ahead, which is what marks the Case warned and mutes a network.
  // Main mutes the network of its latest check, so the tick counts only where that is the
  // network the form showed, and the answer names that network for main to compare.
  async function answerVpnWarning(forCase: string, check: VpnWarningCheck): Promise<void> {
    const mute =
      dueWarning !== null && dueWarning.mute && check.canMute && sameNetwork(dueWarning, check)
    await birdbrain.egress.answerVpnWarning({
      caseId: forCase,
      occasion: 'session',
      ...(mute ? { choice: 'mute-network', network: check.network } : { choice: 'continue' })
    })
    setWarning(null)
  }

  // Back to the form with nothing launched. A cancel pressed meanwhile still closes the dialog.
  function holdLaunch() {
    if (cancelled.current) dismiss()
    else setLaunching(null)
  }

  async function launch() {
    if (!caseId || !browser || !knownEgress) return
    cancelled.current = false
    clearRefusal()
    setPressedAt(status)
    setLaunching({ browser, egress: knownEgress })
    const connection = portMode.checked ? 'port' : 'pipe'
    // Built before the try: the React Compiler skips a component with optional chaining or a
    // conditional inside one.
    const personaId = persona?.id
    const passive = passiveRuleOf(passiveMode.choice)
    const options: LaunchedBrowserLaunchOptions = {
      connection,
      ...(personaId === undefined ? {} : { personaId }),
      ...(passive === undefined ? {} : { passive })
    }
    let launchSent = false
    try {
      // A launch starts or joins a Capture Session, so it passes the VPN warning first
      // (ADR-0032 VPN rule 3). A warning the pressed form did not show holds the launch: the
      // form shows it now, and the Operator presses the button that names it.
      const check = await askVpnWarningAgain(caseId)
      // A cancel pressed during the question stops here, before a name is saved or main is told
      // the Operator went ahead.
      if (cancelled.current) {
        dismiss()
        return
      }
      if (cameDue(check)) {
        setLaunching(null)
        return
      }
      if (!(await nameSaved())) {
        holdLaunch()
        return
      }
      if (cancelled.current) {
        dismiss()
        return
      }
      if (check.warn) await answerVpnWarning(caseId, check)
      await activateCase.mutateAsync(caseId)
      // A cancel while the Case was activating reached main before any launch it could stop.
      if (cancelled.current) {
        dismiss()
        return
      }
      launchSent = true
      launchLog.current = watchLaunchLog()
      await launchBrowser(browser.executablePath, options)
      dismiss()
    } catch (error) {
      // A cancelled attempt closes the dialog: when main says the launch was cancelled, and
      // when a step before the launch failed, which left main nothing to cancel.
      if (
        cancelled.current &&
        (!launchSent || refusalCode(error, 'launchedBrowser:launch') === 'BROWSER_LAUNCH_CANCELLED')
      ) {
        dismiss()
        return
      }
      setRefusal(refusalFor(error, browser.label, knownEgress))
      launchLog.current?.cite(error, setLogEntryId)
      setLaunching(null)
      setCancelling(false)
    }
  }

  async function cancel() {
    cancelled.current = true
    setCancelling(true)
    setCancelError('')
    try {
      await cancelBrowserLaunch()
    } catch (error) {
      cancelled.current = false
      setCancelling(false)
      setCancelError((error as Error).message)
    }
  }

  // Opens the Egress setting, as the VPN warning's own "Set up a proxy" does. Nothing is launched
  // and main is told nothing, so the warning is still due.
  function setUpProxy() {
    dismiss()
    void navigate({ to: '/settings', search: { section: 'egress' } })
  }

  // The section a refusal card names. A bare /settings would keep the tab an open Settings is on.
  // From Settings this replaces the entry, so "Return to Birdbrain" still leaves.
  function openSettings(section: SettingsSection) {
    const replace = Boolean(matchRoute({ to: '/settings' }))
    dismiss()
    void navigate({ to: '/settings', search: { section }, replace })
  }

  // The root opens the report over this dialog, as it does for a toast's Report this.
  function report(correlationId: string) {
    window.dispatchEvent(new CustomEvent('birdbrain:report', { detail: { correlationId } }))
  }

  // State 4's Show panel: the panel sits on the Case screens of the browser's Case.
  const browserCaseId = status && status.state !== 'none' ? status.browser.caseId : null
  function showPanel() {
    if (!browserCaseId) return
    dismiss()
    // The top bar's mark can have hidden the panel, and this button says it shows it.
    setPanelHidden(false)
    void navigate({ to: '/cases/$caseId/captures', params: { caseId: browserCaseId } })
  }

  // Every open dialog hears Escape. One over this, such as the report its card opens, closes alone.
  function closeOnEscape() {
    if (!launching && openDialogs <= 1) dismiss()
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !next && closeOnEscape()}>
      {open && (
        <DialogContent
          onClose={() => !launching && dismiss()}
          className="max-w-[440px] rounded-md p-4 text-xs"
          data-testid="launch-start-dialog"
        >
          <div className="flex items-center gap-1.5">
            <DialogTitle className="min-w-0 break-words">
              {picking ? 'Launch a browser' : `Launch a browser for ${caseName}`}
            </DialogTitle>
            {!launching && !portMode.checked && <InfoTip text={AUTOMATION_TIP} />}
          </div>
          {launching ? (
            <LaunchChecklist
              browser={launching.browser}
              egress={launching.egress}
              at={
                status?.state === 'starting'
                  ? status.step
                  : status?.state === 'open'
                    ? 'open'
                    : undefined
              }
              cancelling={cancelling}
              cancelError={cancelError}
              onCancel={() => void cancel()}
            />
          ) : (
            <>
              <dl className="mt-3 grid grid-cols-[96px_minmax(0,1fr)] items-start gap-x-3 gap-y-2">
                {picking && (
                  <>
                    <dt className="pt-1.5 text-text-muted">
                      <label htmlFor="launch-case-select">Case</label>
                    </dt>
                    <dd>
                      {pickedCase ? (
                        <select
                          id="launch-case-select"
                          autoFocus
                          value={pickedCase.id}
                          onChange={(e) => setPickedCaseId(e.target.value)}
                          className="h-7 w-full rounded border border-input bg-surface px-2 text-xs text-text-primary"
                        >
                          {pickable.map((option) => (
                            <option key={option.id} value={option.id}>
                              {option.name}
                            </option>
                          ))}
                        </select>
                      ) : (
                        // "None yet" is said only of a list that was read and holds no Case.
                        <span className="block pt-1.5 text-text-faint">
                          {readCases ? 'None yet' : casesFailed ? 'Not read' : 'Reading…'}
                        </span>
                      )}
                    </dd>
                  </>
                )}
                <dt className={cn('text-text-muted', !loneBrowser && 'pt-1.5')}>
                  {loneBrowser ? 'Browser' : <label htmlFor="launch-browser-select">Browser</label>}
                </dt>
                <dd>
                  {browsers && browser ? (
                    <div className="flex items-center gap-2">
                      {loneBrowser ? (
                        <span
                          data-testid="launch-browser-only"
                          className="min-w-0 break-words text-text-primary"
                        >
                          {optionText(browser)}
                        </span>
                      ) : (
                        <select
                          id="launch-browser-select"
                          autoFocus={!picking}
                          value={browser.executablePath}
                          onChange={(e) => setSelectedPath(e.target.value)}
                          className="h-7 min-w-0 flex-1 rounded border border-input bg-surface px-2 text-xs text-text-primary"
                        >
                          {browsers.map((option) => (
                            <option key={option.executablePath} value={option.executablePath}>
                              {optionText(option)}
                            </option>
                          ))}
                        </select>
                      )}
                      {browser.lastVersion && (
                        <span
                          title={LAST_VERSION_LABEL}
                          className="shrink-0 font-mono text-[11px] text-text-muted"
                        >
                          <span className="sr-only">{LAST_VERSION_LABEL}: </span>
                          {browser.lastVersion}
                        </span>
                      )}
                    </div>
                  ) : (
                    browsers && <span className="block pt-1.5 text-text-faint">None found</span>
                  )}
                </dd>
                <dt className="pt-1.5 text-text-muted">
                  <label htmlFor="launch-persona-select">Persona</label>
                </dt>
                <dd>
                  <select
                    id="launch-persona-select"
                    value={persona?.id ?? ''}
                    aria-describedby="launch-profile-note"
                    onChange={(e) => setPickedPersonaId(e.target.value)}
                    className="h-7 w-full rounded border border-input bg-surface px-2 text-xs text-text-primary"
                  >
                    <option value="">None</option>
                    {personas.map(({ id, label }) => (
                      <option key={id} value={id}>
                        {label}
                      </option>
                    ))}
                  </select>
                  <p
                    id="launch-profile-note"
                    className="mt-0.5 flex items-center gap-1.5 text-[11px] text-text-muted"
                  >
                    {persona
                      ? 'Profile kept on close'
                      : 'Throwaway profile, deleted when the Capture Session ends or the Case or Egress changes, or at a later start'}
                    {/* After the picker, so the next Tab from a pick reaches it. */}
                    {persona && <InfoTip text={PERSONA_LAUNCHED_LIMITS.join(' ')} />}
                  </p>
                </dd>
                <dt className="text-text-muted">Egress</dt>
                <dd>
                  <div className="flex flex-wrap items-center gap-x-2 text-text-primary">
                    {knownEgress ? (
                      egressName(knownEgress)
                    ) : (
                      <span className="text-danger-fg">Not readable</span>
                    )}
                    {/* With no warning due, the words ADR-0032 rule 2 prints here, and the caveat
                        behind them. */}
                    {noVpnSeen && !dueWarning && (
                      <span
                        data-testid="launch-no-vpn"
                        className="inline-flex items-center gap-1.5 text-[11px] text-warning-fg"
                      >
                        VPN not seen
                        <InfoTip text={VPN_SESSION_CAVEAT} />
                      </span>
                    )}
                  </div>
                  {/* A due warning is this dialog's to give (rule 3), so it is said in full. */}
                  {dueWarning && (
                    <p className="mt-0.5 text-[11px]">
                      <span data-testid="launch-no-vpn" className="text-warning-fg">
                        VPN not seen. {VPN_SESSION_CAVEAT}
                      </span>{' '}
                      <Button
                        variant="link"
                        className="h-auto px-0 text-[11px] underline"
                        onClick={setUpProxy}
                      >
                        Set up a proxy
                      </Button>
                    </p>
                  )}
                  {dueWarning?.canMute && (
                    <label className="mt-1 flex items-center gap-1.5 text-[11px] text-text-secondary">
                      <input
                        type="checkbox"
                        checked={dueWarning.mute}
                        onChange={(e) => setWarning({ ...dueWarning, mute: e.target.checked })}
                      />
                      Do not warn on this network
                    </label>
                  )}
                </dd>
                <PassiveOption
                  choice={passiveMode.choice}
                  disabled={passiveMode.joined}
                  onChange={setPassiveChosen}
                />
                {askName && (
                  <>
                    <dt className="pt-1.5 text-text-muted">
                      <label htmlFor="launch-operator-name">Operator Name</label>
                    </dt>
                    <dd>
                      <Input
                        ref={nameField}
                        id="launch-operator-name"
                        type="text"
                        value={typedName}
                        onChange={(e) => {
                          setTypedName(e.target.value)
                          setNameError('')
                        }}
                        placeholder="e.g. Alex Smith"
                        aria-invalid={nameError ? true : undefined}
                        aria-describedby="launch-operator-name-note"
                        className="h-7 bg-surface"
                      />
                      {nameError ? (
                        <p
                          id="launch-operator-name-note"
                          role="alert"
                          className="mt-0.5 text-[11px] text-danger-fg"
                        >
                          {nameError}
                        </p>
                      ) : (
                        <p
                          id="launch-operator-name-note"
                          className="mt-0.5 text-[11px] text-text-muted"
                        >
                          Recorded with every Capture, and exports carry it.
                        </p>
                      )}
                    </dd>
                  </>
                )}
              </dl>
              <PortModeOption
                checked={portMode.checked}
                disabled={portMode.joined}
                onChange={setPortChosen}
              />
              {/* It refuses nothing, so a refusal sits under it, nearer the buttons. */}
              <LeftoverBrowserNotice opening={opening} />
              {shownRefusal && (
                <RefusalCard
                  refusal={shownRefusal}
                  onShowPanel={busy && browserCaseId ? showPanel : undefined}
                  onOpenSettings={openSettings}
                  onReport={
                    shownRefusal === refusal && logEntryId !== null
                      ? () => report(logEntryId)
                      : undefined
                  }
                />
              )}
              <div className="mt-3 flex items-center justify-end gap-2 border-t border-border pt-2.5">
                {operatorName !== '' && (
                  <span
                    title={operatorName}
                    className="min-w-0 flex-1 truncate text-[11px] text-text-muted"
                  >
                    Operator: {operatorName}
                  </span>
                )}
                <Button variant="outline" className="shrink-0 whitespace-nowrap" onClick={dismiss}>
                  Cancel
                </Button>
                {/* State 4 has nothing to launch until that browser closes. */}
                {!busy && (
                  <Button
                    ref={launchButton}
                    className="shrink-0 whitespace-nowrap font-semibold text-accent-foreground"
                    disabled={!canLaunch}
                    onClick={() => void launch()}
                  >
                    {dueWarning
                      ? 'Launch without VPN'
                      : sessionActive
                        ? 'Launch and join'
                        : 'Launch'}
                  </Button>
                )}
              </div>
            </>
          )}
        </DialogContent>
      )}
    </Dialog>
  )
}

// The version shows beside the choice. A chosen executable names its path, which tells it from a
// found browser of the same product.
function optionText({ label, chosen, executablePath }: LaunchedBrowserOption): string {
  return chosen ? `${label} · ${executablePath}` : label
}

// State 17 (`1t`): the opt-in, behind Advanced since it is for a site that refused a sign-in, and
// while it is on, the takeover warning on the danger rule. The warning sits outside what Advanced
// hides, so closing it leaves the warning in view. A launch that joins a running Capture Session
// shows the session's mode, disabled. A button and not `<details>`: the dialog's Tab trap does not
// know `<summary>`, and would walk into a closed one's contents.
function PortModeOption({
  checked,
  disabled,
  onChange
}: {
  checked: boolean
  disabled: boolean
  onChange: (checked: boolean) => void
}) {
  const [expanded, setExpanded] = useState(false)
  return (
    <div className="mt-3 flex flex-col items-start gap-1.5 text-[11px] leading-[1.5]">
      <Button
        variant="link"
        className="h-auto gap-1 px-0 text-[11px] text-text-muted"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <ChevronRight
          aria-hidden="true"
          className={cn('h-3 w-3 transition-transform', expanded && 'rotate-90')}
        />
        Advanced
      </Button>
      {expanded && (
        <label className={cn('flex items-start gap-1.5', disabled && 'opacity-70')}>
          <input
            type="checkbox"
            data-testid="launch-port-mode"
            className="mt-0.5"
            checked={checked}
            disabled={disabled}
            aria-describedby="launch-port-mode-hint"
            onChange={(e) => onChange(e.target.checked)}
          />
          <span>
            <span className="text-text-primary">{PORT_MODE_LABEL}</span>
            <br />
            <span id="launch-port-mode-hint" className="text-text-muted">
              {PORT_MODE_HINT}
            </span>
          </span>
        </label>
      )}
      {checked && (
        <div
          role="note"
          data-testid="launch-port-mode-warning"
          className="rounded border border-l-[3px] border-border border-l-danger-fg bg-card px-2.5 py-[7px]"
        >
          <div className="flex items-center gap-1.5">
            <span className="font-semibold text-text-primary">Port mode</span>
            <InfoTip text={PORT_MODE_TIP} />
          </div>
          <div className="text-text-muted">{PORT_MODE_WARNING}</div>
        </div>
      )}
    </div>
  )
}

// What the Capture Session captures without a click (#600), as a row of the form. A launch that
// joins a running Capture Session shows the session's rule, disabled.
function PassiveOption({
  choice,
  disabled,
  onChange
}: {
  choice: PassiveChoice
  disabled: boolean
  onChange: (choice: PassiveChoice) => void
}) {
  return (
    <>
      <dt id="launch-passive-label" className="text-text-muted">
        {PASSIVE_LABEL}
      </dt>
      <dd>
        <div
          role="radiogroup"
          aria-labelledby="launch-passive-label"
          data-testid="launch-passive"
          className={cn('flex flex-col gap-0.5', disabled && 'opacity-70')}
        >
          {PASSIVE_CHOICES.map(({ value, label }) => (
            <label key={value} className="flex items-center gap-1.5 text-text-primary">
              <input
                type="radio"
                name="launch-passive"
                data-testid={`launch-passive-${value}`}
                value={value}
                checked={choice === value}
                disabled={disabled}
                onChange={() => onChange(value)}
              />
              {label}
            </label>
          ))}
        </div>
      </dd>
    </>
  )
}

// A refusal in the danger triple's left rule, as `1j` draws states 1 to 3. State 4 refuses
// nothing that went wrong, so it is drawn without the rule. The canvas's state numbers label its
// catalogue and are not shown.
function RefusalCard({
  refusal: { state, title, detail, settings },
  onShowPanel,
  onOpenSettings,
  onReport
}: {
  refusal: LaunchRefusal
  onShowPanel?: () => void
  onOpenSettings: (section: SettingsSection) => void
  onReport?: () => void
}) {
  return (
    <div
      role="status"
      className={cn(
        'mt-3 flex items-center gap-2 rounded border border-border bg-card px-2.5 py-[7px]',
        state !== 4 && 'border-l-[3px] border-l-danger-fg'
      )}
    >
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span className="min-w-0 flex-1 font-semibold text-text-primary">{title}</span>
          {onReport && (
            <Button
              variant="link"
              className="h-auto shrink-0 whitespace-nowrap px-0 text-[11px] underline"
              onClick={onReport}
            >
              Report this
            </Button>
          )}
        </div>
        {detail && <div className="text-text-muted">{detail}</div>}
      </div>
      {settings && (
        <Button
          variant="outline"
          className="shrink-0 whitespace-nowrap"
          onClick={() => onOpenSettings(settings)}
        >
          Open Settings
        </Button>
      )}
      {onShowPanel && (
        <Button variant="outline" onClick={onShowPanel}>
          Show panel
        </Button>
      )}
    </div>
  )
}

function LaunchChecklist({
  browser,
  egress,
  at,
  cancelling,
  cancelError,
  onCancel
}: {
  browser: LaunchedBrowserOption
  egress: KnownEgress
  at: Parameters<typeof launchSteps>[1] | undefined
  cancelling: boolean
  cancelError: string
  onCancel: () => void
}) {
  // A refused launch gives up its status some seconds before it fails, while the browser's profile
  // is being removed. The list then stays at the step the launch reached.
  const [reached, setReached] = useState(at)
  if (at !== undefined && at !== reached) setReached(at)
  const lines = launchSteps(egress, at ?? reached ?? 'proxy')
  return (
    <div className="mt-3 flex flex-col gap-1.5">
      <div className="font-semibold text-text-primary">Launching {browser.label}…</div>
      <ul aria-label="Launch checks" className="flex flex-col gap-1.5">
        {lines.map(({ step, progress, text }) => {
          const { mark, className } = STEP_MARKS[progress]
          return (
            <li
              key={step}
              className={`flex gap-2 ${progress === 'pending' ? 'text-text-faint' : 'text-text-primary'}`}
            >
              <span aria-hidden="true" className={`w-3 ${className}`}>
                {mark}
              </span>
              <span>{text}</span>
            </li>
          )
        })}
      </ul>
      {cancelError && (
        <p role="alert" className="text-[11px] text-danger-fg">
          {cancelError}
        </p>
      )}
      <div>
        <Button
          variant="link"
          // The form this replaced held focus, so focus would otherwise fall out of the dialog.
          autoFocus
          className="px-0 text-text-muted underline"
          disabled={cancelling}
          onClick={onCancel}
        >
          {cancelling ? 'Cancelling…' : 'Cancel'}
        </Button>
      </div>
    </div>
  )
}
