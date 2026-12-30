// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type {
  BirdbrainSettings,
  Case,
  EgressSetting,
  LaunchedBrowserLeftover,
  LaunchedBrowserOption,
  LaunchedBrowserStatus,
  LaunchedBrowserSummary,
  LogEntry,
  Persona
} from '@shared/types'
import { queryKeys } from '@renderer/lib/api/keys'
import { useAppStore } from '@renderer/stores/appStore'
import type { VpnWarningAnswer, VpnWarningCheck, VpnWarningTarget } from '@shared/ipc'
import { useVpnWarningStore } from '@renderer/lib/vpnWarning'
import { fakeBridge } from '../renderer/fakeBridge'
import { stubResizeObserver } from './resizeObserverStub'

const navigate = vi.hoisted(() => vi.fn())
const route = vi.hoisted(() => ({ onSettings: false }))

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => navigate,
  useMatchRoute:
    () =>
    ({ to }: { to: string }) =>
      to === '/settings' && route.onSettings ? {} : false
}))

import { StartDialog } from '@renderer/components/launchedBrowser/StartDialog'

const FERRY: Case = {
  id: 'case-1',
  name: 'Ferry Line',
  isDemo: false,
  createdAt: '2026-11-01T10:00:00.000Z',
  updatedAt: '2026-11-01T10:00:00.000Z',
  archived: false
}
const CHROME: LaunchedBrowserOption = {
  family: 'chrome',
  label: 'Google Chrome',
  executablePath: '/opt/google/chrome/chrome',
  chosen: false,
  lastVersion: '149.0.7827.55'
}
const BRAVE: LaunchedBrowserOption = {
  family: 'brave',
  label: 'Brave',
  executablePath: '/opt/brave.com/brave/brave',
  chosen: false,
  lastVersion: null
}
const PROXY: EgressSetting = {
  kind: 'proxy',
  proxyUrl: 'socks5://127.0.0.1:1080',
  label: 'Harbor relay'
}
const DIRECT: EgressSetting = { kind: 'direct' }
const VPN_CAVEAT =
  'Birdbrain sees this computer’s network path, not your browser’s. A VPN set up only in your ' +
  'browser is not seen.'
// What the dialog says while a warning is due.
const NO_VPN_LINE = `VPN not seen. ${VPN_CAVEAT}`
const SUMMARY: LaunchedBrowserSummary = {
  family: 'chrome',
  label: 'Google Chrome',
  caseId: 'case-1',
  version: null,
  connection: 'pipe',
  extensionWarnings: [],
  sessionStartedAt: null,
  tabs: []
}

const HARBOR: Case = { ...FERRY, id: 'case-2', name: 'Harbor Desk' }

interface MountOptions {
  browsers?: LaunchedBrowserOption[]
  cases?: Case[]
  // The read of the Case list, where a test needs it to fail or to stay in flight.
  listCases?: () => Promise<Case[]>
  lastActiveCaseId?: string | null
  status?: LaunchedBrowserStatus
  operatorName?: string
  // The write of the settings, where a test needs it to fail or to stay in flight.
  saveSettings?: (partial: Partial<BirdbrainSettings>) => Promise<Partial<BirdbrainSettings>>
  egress?: EgressSetting
  launch?: (executablePath: string, personaId?: string) => Promise<LaunchedBrowserStatus>
  cancelLaunch?: () => Promise<LaunchedBrowserStatus>
  personas?: Persona[]
  vpnSeen?: boolean
  // Whether main has a VPN warning due for a Case not yet warned; by default it has none.
  warn?: boolean
  // Whether main read the network, so that it can stop warning on it.
  canMute?: boolean
  // The browsers an earlier run left open; by default there are none.
  checkLeftovers?: () => Promise<LaunchedBrowserLeftover[]>
}

function mount(options: MountOptions = {}) {
  const {
    browsers = [CHROME, BRAVE],
    cases = [FERRY],
    lastActiveCaseId = null,
    status = { state: 'none' },
    operatorName = 'A. Marsh',
    egress = PROXY,
    vpnSeen = true,
    warn = false,
    canMute = true,
    personas = []
  } = options
  const activateCase = vi.fn(async (caseId: string) => ({
    activeCaseId: caseId,
    sessionActive: false,
    captureCount: 0
  }))
  const launch = vi.fn(
    options.launch ??
      (async (): Promise<LaunchedBrowserStatus> => ({
        state: 'open',
        browser: { ...SUMMARY, version: '149.0.7827.55' }
      }))
  )
  const cancelLaunch = vi.fn(options.cancelLaunch ?? (async () => status))
  const vpnStatus = vi.fn(async () => ({ vpnSeen }))
  const saved = { operatorName, egress, lastActiveCaseId }
  const saveSettings = vi.fn(
    options.saveSettings ??
      (async (partial: Partial<BirdbrainSettings>) => ({ ...saved, ...partial }))
  )
  // Main's side of the warning, as `vpnWarning.ts` keeps it: a Case that was answered for is
  // warned, and is not warned again. A test changes `due` and `canMute` to move the network.
  const vpn = { due: warn, canMute, network: 'network-a', warned: new Set<string>() }
  const checkVpnWarning = vi.fn(async (target: VpnWarningTarget): Promise<VpnWarningCheck> => {
    const caseId = 'caseId' in target ? target.caseId : ''
    const due = vpn.due && !vpn.warned.has(caseId)
    // A network main could read has a reference, and only such a network can be muted.
    return due && vpn.canMute
      ? { caseId, warn: true, canMute: true, network: vpn.network }
      : { caseId, warn: due, canMute: false }
  })
  const answerVpnWarning = vi.fn(async ({ caseId }: VpnWarningAnswer) => {
    vpn.warned.add(caseId)
  })
  const checkLeftovers = vi.fn(options.checkLeftovers ?? (async () => []))
  const logListeners = new Set<(entry: LogEntry) => void>()
  fakeBridge({
    onLogEntry: (listener: (entry: LogEntry) => void) => {
      logListeners.add(listener)
      return () => logListeners.delete(listener)
    },
    egress: { vpnStatus, checkVpnWarning, answerVpnWarning },
    cases: { list: vi.fn(options.listCases ?? (async () => cases)) },
    settings: { get: vi.fn(async () => saved), update: saveSettings },
    session: { activateCase },
    persona: { list: vi.fn(async () => personas) },
    launchedBrowser: {
      list: vi.fn(async () => browsers),
      status: vi.fn(async () => status),
      launch,
      cancelLaunch,
      checkLeftovers
    }
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <StartDialog />
    </QueryClientProvider>
  )
  return {
    client,
    activateCase,
    launch,
    cancelLaunch,
    vpnStatus,
    vpn,
    checkVpnWarning,
    answerVpnWarning,
    saveSettings,
    checkLeftovers,
    logListeners,
    // An entry main wrote, sent to the renderer.
    mainLogs: (entry: LogEntry) => logListeners.forEach((listener) => listener(entry))
  }
}

function open(caseId = 'case-1') {
  act(() => useAppStore.getState().openStartDialog(caseId))
}

async function dialog() {
  return screen.findByRole('dialog', { name: 'Launch a browser for Ferry Line' })
}

function launchButton(name: RegExp | string = /^Launch/): HTMLButtonElement {
  return screen.getByRole('button', { name }) as HTMLButtonElement
}

function muteBox(body: HTMLElement): HTMLInputElement | null {
  return within(body).queryByRole('checkbox', { name: 'Do not warn on this network' })
}

// With no warning due, the words alone are in view and the caveat is behind their "i".
function expectCaveatBehindTip(line: HTMLElement) {
  expect(line.textContent).toBe('VPN not seeni')
  expect(within(line).getByRole('img', { name: VPN_CAVEAT })).toBeDefined()
}

// The port mode checkbox, which Advanced hides until it is pressed.
async function portModeBox(body: HTMLElement): Promise<HTMLInputElement> {
  const advanced = await within(body).findByRole('button', { name: 'Advanced' })
  if (advanced.getAttribute('aria-expanded') !== 'true') fireEvent.click(advanced)
  return within(body).getByRole('checkbox', {
    name: /Use a loopback port for this Capture Session/
  }) as HTMLInputElement
}

function resetStore() {
  useAppStore.setState({ startDialogCaseId: null, startDialogPicking: false, sessionActive: false })
}

beforeEach(() => {
  navigate.mockClear()
  route.onSettings = false
  resetStore()
  useVpnWarningStore.setState({ open: false, request: null, settle: null })
  stubResizeObserver()
})

afterEach(() => {
  cleanup()
  resetStore()
})

// Decision 7 of the consolidation plan, answer 1: opened where no Case is on screen, the dialog
// asks which Case, preset to the last one opened.
describe('StartDialog with no Case named', () => {
  function openPicker() {
    act(() => useAppStore.getState().openStartDialogPicker())
  }

  async function pickerDialog() {
    return screen.findByRole('dialog', { name: 'Launch a browser' })
  }

  it('asks which Case, preset to the last one opened, and launches into it', async () => {
    const { activateCase, launch } = mount({ cases: [FERRY, HARBOR], lastActiveCaseId: 'case-2' })
    openPicker()
    const body = await pickerDialog()
    const picker = (await within(body).findByRole('combobox', {
      name: 'Case'
    })) as HTMLSelectElement
    await waitFor(() => expect(picker.value).toBe('case-2'))
    expect(
      within(picker)
        .getAllByRole('option')
        .map((o) => o.textContent)
    ).toEqual(['Ferry Line', 'Harbor Desk'])
    // The Case comes first, so it keeps the focus once the Browser field, which takes it
    // otherwise, has rendered.
    await within(body).findByRole('option', { name: 'Google Chrome' })
    expect(document.activeElement).toBe(picker)

    fireEvent.click(launchButton('Launch'))
    await waitFor(() => expect(launch).toHaveBeenCalled())
    expect(activateCase).toHaveBeenCalledWith('case-2')
    await waitFor(() => expect(useAppStore.getState().startDialogPicking).toBe(false))
  })

  it('launches into the Case the Operator picks', async () => {
    const { activateCase, launch } = mount({ cases: [FERRY, HARBOR], lastActiveCaseId: 'case-2' })
    openPicker()
    const body = await pickerDialog()
    const picker = await within(body).findByRole('combobox', { name: 'Case' })
    fireEvent.change(picker, { target: { value: 'case-1' } })
    await within(body).findByRole('option', { name: 'Google Chrome' })
    fireEvent.click(launchButton('Launch'))
    await waitFor(() => expect(launch).toHaveBeenCalled())
    expect(activateCase).toHaveBeenCalledWith('case-1')
  })

  it.each([
    ['is gone', 'missing'],
    ['was never recorded', null]
  ])('falls back to the first Case when the last one opened %s', async (_, lastActiveCaseId) => {
    mount({ cases: [FERRY, HARBOR], lastActiveCaseId })
    openPicker()
    const picker = (await within(await pickerDialog()).findByRole('combobox', {
      name: 'Case'
    })) as HTMLSelectElement
    expect(picker.value).toBe('case-1')
  })

  it('leaves an archived Case out, as the Case list does', async () => {
    mount({ cases: [{ ...FERRY, archived: true }, HARBOR], lastActiveCaseId: 'case-1' })
    openPicker()
    const picker = (await within(await pickerDialog()).findByRole('combobox', {
      name: 'Case'
    })) as HTMLSelectElement
    expect(
      within(picker)
        .getAllByRole('option')
        .map((o) => o.textContent)
    ).toEqual(['Harbor Desk'])
    expect(picker.value).toBe('case-2')
  })

  // A list that could not be read is not an installation with no Case.
  it('says the Cases could not be read, and does not say to create one', async () => {
    const { launch } = mount({
      listCases: async () => {
        throw new Error('database is locked')
      }
    })
    openPicker()
    const body = await pickerDialog()
    const card = await within(body).findByRole('status')
    expect(card.textContent).toBe('The Cases could not be readClose this dialog and open it again.')
    expect(body.textContent).not.toContain('Create a Case first')
    // The Case row does not read as an installation with no Case either.
    expect(body.textContent).toContain('Not read')
    expect(body.textContent).not.toContain('None yet')
    expect(launchButton('Launch').disabled).toBe(true)
    expect(launch).not.toHaveBeenCalled()
  })

  // A read that keeps failing is tried again once for each opening, and no more than that.
  it('reads the Cases again once per opening while the read keeps failing', async () => {
    const listCases = vi.fn(async (): Promise<Case[]> => {
      throw new Error('database is locked')
    })
    mount({ listCases })
    await waitFor(() => expect(listCases).toHaveBeenCalledTimes(1))
    openPicker()
    await within(await pickerDialog()).findByRole('status')
    await waitFor(() => expect(listCases).toHaveBeenCalledTimes(2))
    // Long enough for a third read to have started, were one coming.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50))
    })
    expect(listCases).toHaveBeenCalledTimes(2)
    expect((await within(await pickerDialog()).findByRole('status')).textContent).toContain(
      'The Cases could not be read'
    )
  })

  // The refusal says to close the dialog and open it again, so opening it reads the Cases again.
  it('reads the Cases again when it is opened after a failed read', async () => {
    let fail = true
    mount({
      listCases: async () => {
        if (fail) throw new Error('database is locked')
        return [FERRY]
      }
    })
    openPicker()
    await within(await pickerDialog()).findByRole('status')
    act(() => useAppStore.getState().closeStartDialog())
    fail = false
    openPicker()
    const picker = await within(await pickerDialog()).findByRole('combobox', { name: 'Case' })
    expect(
      within(picker)
        .getAllByRole('option')
        .map((o) => o.textContent)
    ).toEqual(['Ferry Line'])
  })

  it('holds the launch, with no refusal, while the Cases are still being read', async () => {
    mount({ listCases: () => new Promise<Case[]>(() => {}) })
    openPicker()
    const body = await pickerDialog()
    // Once the browsers and the settings are in, only the missing Case holds Launch.
    await within(body).findByRole('option', { name: 'Google Chrome' })
    await waitFor(() => expect(body.textContent).toContain('A. Marsh'))
    expect(launchButton('Launch').disabled).toBe(true)
    expect(body.textContent).toContain('Reading…')
    expect(body.textContent).not.toContain('None yet')
    expect(body.textContent).not.toContain('No Case to capture into')
    expect(body.textContent).not.toContain('could not be read')
  })

  it('refuses, and holds the launch, where there is no Case', async () => {
    const { launch } = mount({ cases: [] })
    openPicker()
    const body = await pickerDialog()
    const card = await within(body).findByRole('status')
    expect(card.textContent).toBe('No Case to capture intoCreate a Case first.')
    expect(within(body).queryByRole('combobox', { name: 'Case' })).toBeNull()
    // A list that was read and holds no Case says so, where an unread one says it is not read.
    expect(body.textContent).toContain('None yet')
    expect(body.textContent).not.toContain('Reading…')
    expect(body.textContent).not.toContain('Not read')
    expect(launchButton('Launch').disabled).toBe(true)
    expect(launch).not.toHaveBeenCalled()
  })

  it('forgets the pick when it closes, and opens on the preset again', async () => {
    mount({ cases: [FERRY, HARBOR], lastActiveCaseId: 'case-2' })
    openPicker()
    let body = await pickerDialog()
    fireEvent.change(await within(body).findByRole('combobox', { name: 'Case' }), {
      target: { value: 'case-1' }
    })
    fireEvent.click(within(body).getByRole('button', { name: 'Cancel' }))
    expect(useAppStore.getState().startDialogPicking).toBe(false)
    openPicker()
    body = await pickerDialog()
    const picker = (await within(body).findByRole('combobox', {
      name: 'Case'
    })) as HTMLSelectElement
    expect(picker.value).toBe('case-2')
  })

  it("asks main about the Case that is picked, and shows no other Case's warning", async () => {
    const { vpn, checkVpnWarning } = mount({
      cases: [FERRY, HARBOR],
      lastActiveCaseId: 'case-2',
      egress: DIRECT,
      warn: true
    })
    vpn.warned.add('case-1')
    openPicker()
    const body = await pickerDialog()
    const picker = await within(body).findByRole('combobox', { name: 'Case' })
    await within(body).findByRole('button', { name: 'Launch without VPN' })
    expect(checkVpnWarning).toHaveBeenLastCalledWith({ caseId: 'case-2' }, 'session')
    // The question for the newly picked Case is still open, so the other Case's answer is all
    // the dialog holds.
    checkVpnWarning.mockImplementationOnce(() => new Promise(() => {}))
    fireEvent.change(picker, { target: { value: 'case-1' } })
    expect(checkVpnWarning).toHaveBeenLastCalledWith({ caseId: 'case-1' }, 'session')
    expect(within(body).queryByRole('button', { name: 'Launch without VPN' })).toBeNull()
    expect(launchButton('Launch')).toBeDefined()
    fireEvent.change(picker, { target: { value: 'case-2' } })
    await within(body).findByRole('button', { name: 'Launch without VPN' })
  })

  it('shows no Case row when it is opened for a Case', async () => {
    mount({ cases: [FERRY, HARBOR] })
    open()
    const body = await dialog()
    expect(within(body).queryByRole('combobox', { name: 'Case' })).toBeNull()
  })
})

// The Persona at launch (#1833): the picker lists the live Personas and defaults to none.
describe('StartDialog: the Persona picker', () => {
  const PIER: Persona = {
    id: 'p-pier',
    label: 'Pier Clerk',
    notes: '',
    createdAt: '2026-11-01T10:00:00.000Z',
    lastImportAt: null,
    lastImportCount: null
  }
  const DOCK: Persona = { ...PIER, id: 'p-dock', label: 'Dock Watch' }

  const LIMITS =
    'A cookie with no expiry date may be gone once the launched browser closes. ' +
    'Signing in by hand in a launched browser does not carry over to background Captures.'

  const noteOf = (field: HTMLElement): HTMLElement =>
    document.getElementById(field.getAttribute('aria-describedby') ?? '')!

  async function personaSelect(body: HTMLElement): Promise<HTMLSelectElement> {
    await within(body).findByRole('option', { name: 'Pier Clerk' })
    return within(body).getByRole('combobox', { name: 'Persona' }) as HTMLSelectElement
  }

  it('lists the live Personas after none, and launches with none by default', async () => {
    const { launch } = mount({ personas: [PIER, DOCK] })
    open()
    const body = await dialog()
    const select = await personaSelect(body)
    expect(
      within(select)
        .getAllByRole('option')
        .map((o) => o.textContent)
    ).toEqual(['None', 'Pier Clerk', 'Dock Watch'])
    expect(select.value).toBe('')
    expect(noteOf(select).textContent).toBe(
      'Throwaway profile, deleted when the Capture Session ends or the Case or Egress changes, or at a later start'
    )
    expect(within(body).queryByRole('img', { name: LIMITS })).toBeNull()
    fireEvent.click(launchButton('Launch'))
    await waitFor(() =>
      expect(launch).toHaveBeenCalledWith(CHROME.executablePath, { connection: 'pipe' })
    )
  })

  it("launches on the picked Persona's profile, which it says is kept", async () => {
    const { launch } = mount({ personas: [PIER, DOCK] })
    open()
    const body = await dialog()
    const select = await personaSelect(body)
    fireEvent.change(select, { target: { value: DOCK.id } })
    expect(noteOf(select).textContent).toBe('Profile kept on closei')
    expect(body.textContent).not.toContain('deleted when')
    // #1833, accepted answer 3: the Personas screen's two limits, where signing in by hand begins.
    // They are behind the "i" in the picker's note, the next Tab stop after the picker, and not in
    // the form's text.
    const limits = within(noteOf(select)).getByRole('img', { name: LIMITS })
    select.focus()
    fireEvent.keyDown(select, { key: 'Tab' })
    expect(document.activeElement).toBe(limits)
    expect(screen.getByRole('tooltip').textContent).toBe(LIMITS)
    expect(body.textContent).not.toContain('A cookie with no expiry date')
    fireEvent.click(launchButton('Launch'))
    await waitFor(() =>
      expect(launch).toHaveBeenCalledWith(CHROME.executablePath, {
        connection: 'pipe',
        personaId: DOCK.id
      })
    )
  })

  it("launches in port mode on a picked Persona's profile", async () => {
    const { launch } = mount({ egress: DIRECT, personas: [PIER, DOCK] })
    open()
    const body = await dialog()
    const select = await personaSelect(body)
    fireEvent.change(select, { target: { value: DOCK.id } })
    fireEvent.click(await portModeBox(body))
    expect(noteOf(select).textContent).toBe('Profile kept on closei')
    // The accounts the kept profile already holds are exposed, not only those signed in now.
    expect(within(body).getByTestId('launch-port-mode-warning').textContent).toContain(
      "That includes every account already signed in on a Persona's profile, not only the " +
        'accounts you sign in to.'
    )
    await waitFor(() => expect(launchButton('Launch').disabled).toBe(false))
    fireEvent.click(launchButton('Launch'))
    await waitFor(() =>
      expect(launch).toHaveBeenCalledWith(CHROME.executablePath, {
        connection: 'port',
        personaId: DOCK.id
      })
    )
  })

  it('forgets the Persona picked when it closes', async () => {
    mount({ personas: [PIER] })
    open()
    const body = await dialog()
    fireEvent.change(await personaSelect(body), { target: { value: PIER.id } })
    fireEvent.click(within(body).getByRole('button', { name: 'Cancel' }))
    expect(useAppStore.getState().startDialogCaseId).toBeNull()
    open()
    expect((await personaSelect(await dialog())).value).toBe('')
  })

  it.each([
    ['PERSONA_NOT_FOUND', 'Persona not found', 'That Persona was deleted.'],
    [
      'PERSONA_PROFILE_IN_USE',
      "The Persona's browser profile looks to be in use",
      'A Brave left running holds it.'
    ]
  ])('gives the reason main refused the Persona (%s)', async (code, title, message) => {
    mount({ personas: [PIER], launch: async () => Promise.reject({ message, code }) })
    open()
    const body = await dialog()
    fireEvent.change(await personaSelect(body), { target: { value: PIER.id } })
    fireEvent.click(launchButton('Launch'))
    const card = await within(body).findByRole('status')
    expect(card.textContent).toBe(`${title}${message}`)
  })
})

describe('StartDialog (S2)', () => {
  it('opens only when asked, for a Case', async () => {
    mount()
    expect(screen.queryByRole('dialog')).toBeNull()
    open()
    expect(await dialog()).toBeDefined()
  })

  it('shows the browsers found, with the Egress and operator read-only', async () => {
    mount()
    open()
    const body = await dialog()
    await within(body).findByRole('option', { name: 'Google Chrome' })
    expect(within(body).getByRole('option', { name: 'Brave' })).toBeDefined()
    await waitFor(() => expect(body.textContent).toContain('Proxy · Harbor relay'))
    expect(body.textContent).toContain('A. Marsh')
    // The Egress is shown, never edited, from the dialog. Its only radios choose what the
    // Capture Session captures without a click (#600).
    expect(within(body).queryByRole('textbox')).toBeNull()
    expect(
      within(body)
        .getAllByRole('radio')
        .map((choice) => (choice as HTMLInputElement).name)
    ).toEqual(['launch-passive', 'launch-passive', 'launch-passive'])
    expect(launchButton('Launch').disabled).toBe(false)
  })

  it('says on its button that it joins a running Capture Session', async () => {
    mount()
    useAppStore.setState({ sessionActive: true })
    open()
    const body = await dialog()
    expect(within(body).getByRole('button', { name: 'Launch and join' })).toBeDefined()
    expect(within(body).queryByRole('button', { name: 'Launch' })).toBeNull()
  })

  // The whole of what the form says with nothing to warn about: the choices, and one line on how
  // long the profile lasts. What a site can tell is behind the "i" beside the title.
  it.each([
    [
      'joining a session through a Proxy',
      PROXY,
      true,
      'EgressProxy · Harbor relay',
      'Launch and join'
    ],
    ['starting one on a Direct Egress', DIRECT, false, 'EgressDirect', 'Launch']
  ])('says no more than the choices and how long the profile lasts, %s', async (...row) => {
    const [, egress, sessionActive, egressRow, button] = row
    mount({ egress })
    useAppStore.setState({ sessionActive })
    open()
    const body = await dialog()
    await within(body).findByRole('option', { name: 'Brave' })
    await waitFor(() => expect(body.textContent).toContain(egressRow))
    await waitFor(() => expect(body.textContent).toContain('Operator: A. Marsh'))
    expect(body.textContent).toBe(
      'Launch a browser for Ferry Linei' +
        'BrowserGoogle ChromeBraveLast version recorded: 149.0.7827.55' +
        'PersonaNoneThrowaway profile, deleted when the Capture Session ends or the Case or Egress changes, or at a later start' +
        egressRow +
        // What the Capture Session captures without a click, nothing by default (#600).
        'Capture without a click' +
        'NothingPages as they load, in the tab in frontPages a Selector matches' +
        // Holds state 17's opt-in (ADR-0034, amended 2026-12-01).
        'Advanced' +
        'Operator: A. MarshCancel' +
        button
    )
    expect(
      within(body)
        .getAllByRole('img')
        .map((tip) => tip.getAttribute('aria-label'))
    ).toEqual(['Sites can tell that software drives this browser.'])
  })

  it('shows a Direct Egress with no label', async () => {
    mount({ egress: { kind: 'direct' } })
    open()
    const body = await dialog()
    await waitFor(() => expect(body.textContent).toContain('Direct'))
    expect(body.textContent).not.toContain('Harbor relay')
  })

  it('shows the last version recorded, or none', async () => {
    const chosen: LaunchedBrowserOption = {
      ...BRAVE,
      executablePath: '/opt/brave-origin-bin/brave',
      label: 'Brave Origin',
      chosen: true
    }
    mount({ browsers: [CHROME, BRAVE, chosen] })
    open()
    const body = await dialog()
    expect((await within(body).findByTitle('Last version recorded')).textContent).toBe(
      'Last version recorded: 149.0.7827.55'
    )
    expect(
      within(body).getByRole('option', { name: 'Brave Origin · /opt/brave-origin-bin/brave' })
    ).toBeDefined()
    fireEvent.change(within(body).getByRole('combobox', { name: 'Browser' }), {
      target: { value: BRAVE.executablePath }
    })
    expect(within(body).queryByTitle('Last version recorded')).toBeNull()
  })

  it('shows the one browser found as text, with its version, and launches it', async () => {
    const { launch } = mount({ browsers: [CHROME] })
    open()
    const body = await dialog()
    const only = await within(body).findByTestId('launch-browser-only')
    expect(only.textContent).toBe('Google Chrome')
    expect(within(body).queryByRole('combobox', { name: 'Browser' })).toBeNull()
    expect(within(body).getByTitle('Last version recorded').textContent).toBe(
      'Last version recorded: 149.0.7827.55'
    )
    await waitFor(() => expect(launchButton('Launch').disabled).toBe(false))
    fireEvent.click(launchButton('Launch'))
    await waitFor(() =>
      expect(launch).toHaveBeenCalledWith(CHROME.executablePath, { connection: 'pipe' })
    )
  })

  it('offers a choice between two browsers, and the choice takes the focus', async () => {
    mount({ browsers: [CHROME, BRAVE] })
    open()
    const body = await dialog()
    const select = await within(body).findByRole('combobox', { name: 'Browser' })
    expect(within(body).queryByTestId('launch-browser-only')).toBeNull()
    await waitFor(() => expect(launchButton('Launch').disabled).toBe(false))
    expect(document.activeElement).toBe(select)
  })

  it('puts the focus on Launch when one browser leaves no choice to make', async () => {
    mount({ browsers: [CHROME] })
    open()
    await within(await dialog()).findByTestId('launch-browser-only')
    await waitFor(() => expect(document.activeElement).toBe(launchButton('Launch')))
  })

  // With nothing to choose and Launch held, the "i" beside the title is the first Tab stop.
  it('puts the focus on the first control, not on the "i", while the launch is refused', async () => {
    mount({ browsers: [CHROME], status: { state: 'open', browser: SUMMARY } })
    open()
    const body = await dialog()
    await within(body).findByRole('status')
    await within(body).findByTestId('launch-browser-only')
    expect(document.activeElement).toBe(within(body).getByRole('combobox', { name: 'Persona' }))
  })

  it('leaves the focus on the Case when it asks which Case and one browser was found', async () => {
    mount({ browsers: [CHROME], cases: [FERRY, HARBOR] })
    act(() => useAppStore.getState().openStartDialogPicker())
    const body = await screen.findByRole('dialog', { name: 'Launch a browser' })
    const picker = await within(body).findByRole('combobox', { name: 'Case' })
    await within(body).findByTestId('launch-browser-only')
    await waitFor(() => expect(launchButton('Launch').disabled).toBe(false))
    expect(document.activeElement).toBe(picker)
  })

  describe('with no operator name saved', () => {
    async function nameField(): Promise<HTMLInputElement> {
      const body = await dialog()
      return (await within(body).findByRole('textbox', {
        name: 'Operator Name'
      })) as HTMLInputElement
    }

    async function ready(): Promise<HTMLElement> {
      const body = await dialog()
      await within(body).findByRole('option', { name: 'Brave' })
      await waitFor(() => expect(body.textContent).toContain('Proxy · Harbor relay'))
      return body
    }

    it('asks for the name in its row, and holds the launch while it is blank', async () => {
      const { saveSettings } = mount({ operatorName: '  ' })
      open()
      const field = await nameField()
      const body = await ready()
      expect(field.value).toBe('')
      expect(field.placeholder).toBe('e.g. Alex Smith')
      expect(body.textContent).toContain('Recorded with every Capture, and exports carry it.')
      expect(within(body).queryByRole('button', { name: 'Set operator name' })).toBeNull()
      expect(launchButton('Launch').disabled).toBe(true)
      fireEvent.change(field, { target: { value: '   ' } })
      expect(launchButton('Launch').disabled).toBe(true)
      fireEvent.change(field, { target: { value: 'A. Marsh' } })
      expect(launchButton('Launch').disabled).toBe(false)
      fireEvent.change(field, { target: { value: '' } })
      expect(launchButton('Launch').disabled).toBe(true)
      expect(saveSettings).not.toHaveBeenCalled()
      expect(navigate).not.toHaveBeenCalled()
    })

    it('saves the name as typed before it activates the Case, then launches', async () => {
      const { saveSettings, activateCase, launch } = mount({ operatorName: '' })
      open()
      const field = await nameField()
      await ready()
      fireEvent.change(field, { target: { value: ' A. Marsh ' } })
      fireEvent.click(launchButton('Launch'))
      await waitFor(() =>
        expect(launch).toHaveBeenCalledWith(CHROME.executablePath, { connection: 'pipe' })
      )
      expect(saveSettings).toHaveBeenCalledExactlyOnceWith({ operatorName: ' A. Marsh ' })
      expect(saveSettings.mock.invocationCallOrder[0]).toBeLessThan(
        activateCase.mock.invocationCallOrder[0]
      )
      expect(activateCase.mock.invocationCallOrder[0]).toBeLessThan(
        launch.mock.invocationCallOrder[0]
      )
      await waitFor(() => expect(useAppStore.getState().startDialogCaseId).toBeNull())
    })

    it('activates no Case while the name is still being saved', async () => {
      let finishSave: () => void = () => {}
      const { activateCase, launch } = mount({
        operatorName: '',
        saveSettings: (partial) =>
          new Promise((resolve) => {
            finishSave = () => resolve({ ...partial, egress: PROXY })
          })
      })
      open()
      const field = await nameField()
      await ready()
      fireEvent.change(field, { target: { value: 'A. Marsh' } })
      fireEvent.click(launchButton('Launch'))
      // Long enough for the Case to have been activated, were the launch not waiting.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50))
      })
      expect(activateCase).not.toHaveBeenCalled()
      act(() => finishSave())
      await waitFor(() => expect(launch).toHaveBeenCalled())
      expect(activateCase).toHaveBeenCalledWith('case-1')
    })

    it('says so in the row when the save fails, and launches nothing', async () => {
      const { activateCase, launch, saveSettings } = mount({
        operatorName: '',
        saveSettings: async () => Promise.reject(new Error('disk full'))
      })
      open()
      const field = await nameField()
      const body = await ready()
      fireEvent.change(field, { target: { value: 'A. Marsh' } })
      fireEvent.click(launchButton('Launch'))
      const alert = await within(body).findByRole('alert')
      expect(alert.textContent).toBe('The name could not be saved.')
      expect(saveSettings).toHaveBeenCalledOnce()
      expect(activateCase).not.toHaveBeenCalled()
      expect(launch).not.toHaveBeenCalled()
      expect(useAppStore.getState().startDialogCaseId).toBe('case-1')
      // The form is back with what was typed, and the name can be saved again.
      const again = await nameField()
      expect(again.value).toBe('A. Marsh')
      expect(again.getAttribute('aria-invalid')).toBe('true')
      expect(within(body).queryByRole('list', { name: 'Launch checks' })).toBeNull()
      expect(launchButton('Launch').disabled).toBe(false)
      fireEvent.change(again, { target: { value: 'A. Marsh.' } })
      expect(within(body).queryByRole('alert')).toBeNull()
    })

    it('closes, and launches nothing, when cancelled while a save that fails is in flight', async () => {
      let failSave: () => void = () => {}
      const { activateCase, launch, cancelLaunch, saveSettings } = mount({
        operatorName: '',
        saveSettings: () =>
          new Promise((_, reject) => {
            failSave = () => reject(new Error('disk full'))
          })
      })
      open()
      const field = await nameField()
      const body = await ready()
      fireEvent.change(field, { target: { value: 'A. Marsh' } })
      fireEvent.click(launchButton('Launch'))
      // The save has to be in flight, or the cancel would close the dialog before it started.
      await waitFor(() => expect(saveSettings).toHaveBeenCalledOnce())
      fireEvent.click(await within(body).findByRole('button', { name: 'Cancel' }))
      await waitFor(() => expect(cancelLaunch).toHaveBeenCalledOnce())
      act(() => failSave())
      await waitFor(() => expect(useAppStore.getState().startDialogCaseId).toBeNull())
      expect(activateCase).not.toHaveBeenCalled()
      expect(launch).not.toHaveBeenCalled()
      // The next opening starts clean: no name typed, no error, and the form on screen.
      open()
      expect((await nameField()).value).toBe('')
      expect(within(await dialog()).queryByRole('alert')).toBeNull()
    })

    it('shows the saved name as text once a launch that saved it fails', async () => {
      mount({
        operatorName: '',
        launch: async () => Promise.reject({ message: 'gone', code: 'BROWSER_SPAWN_FAILED' })
      })
      open()
      const field = await nameField()
      const body = await ready()
      fireEvent.change(field, { target: { value: 'A. Marsh' } })
      fireEvent.click(launchButton('Launch'))
      expect((await within(body).findByRole('status')).textContent).toContain('The launch failed')
      await waitFor(() => expect(within(body).queryByRole('textbox')).toBeNull())
      expect(body.textContent).toContain('A. Marsh')
      expect(launchButton('Launch').disabled).toBe(false)
    })

    it('puts the focus on the name when one browser leaves no choice to make', async () => {
      mount({ operatorName: '', browsers: [CHROME] })
      open()
      const field = await nameField()
      await within(await dialog()).findByTestId('launch-browser-only')
      await waitFor(() => expect(document.activeElement).toBe(field))
      // Typing a name makes Launch pressable, and the focus stays where the Operator types.
      fireEvent.change(field, { target: { value: 'A. Marsh' } })
      expect(launchButton('Launch').disabled).toBe(false)
      expect(document.activeElement).toBe(field)
    })

    it('forgets a name typed and not saved when it closes', async () => {
      mount({ operatorName: '' })
      open()
      fireEvent.change(await nameField(), { target: { value: 'A. Marsh' } })
      fireEvent.click(within(await dialog()).getByRole('button', { name: 'Cancel' }))
      expect(useAppStore.getState().startDialogCaseId).toBeNull()
      open()
      expect((await nameField()).value).toBe('')
    })
  })

  it('asks for no name, and saves none, when one is saved', async () => {
    const { saveSettings, launch } = mount()
    open()
    const body = await dialog()
    await within(body).findByRole('option', { name: 'Brave' })
    await waitFor(() => expect(body.textContent).toContain('A. Marsh'))
    expect(within(body).queryByRole('textbox')).toBeNull()
    expect(body.textContent).not.toContain('Recorded with every Capture, and exports carry it.')
    fireEvent.click(launchButton('Launch'))
    await waitFor(() => expect(launch).toHaveBeenCalled())
    expect(saveSettings).not.toHaveBeenCalled()
  })

  // `1b`'s no-VPN line, in the words of the warning #2037 shipped (ADR-0032).
  it('shows the no-VPN line under a Direct Egress when no VPN is seen', async () => {
    mount({ egress: DIRECT, vpnSeen: false })
    open()
    const body = await dialog()
    expectCaveatBehindTip(await within(body).findByTestId('launch-no-vpn'))
  })

  it('shows no such line while a VPN is seen, and asks nothing under a proxy', async () => {
    const seen = mount({ egress: DIRECT, vpnSeen: true })
    open()
    let body = await dialog()
    await within(body).findByText('Direct')
    await waitFor(() => expect(seen.vpnStatus).toHaveBeenCalled())
    expect(within(body).queryByTestId('launch-no-vpn')).toBeNull()
    cleanup()
    useAppStore.setState({ startDialogCaseId: null })
    const proxied = mount({ egress: PROXY, vpnSeen: false })
    open()
    body = await dialog()
    await within(body).findByText('Harbor relay', { exact: false })
    expect(within(body).queryByTestId('launch-no-vpn')).toBeNull()
    expect(proxied.vpnStatus).not.toHaveBeenCalled()
  })

  // ADR-0032 VPN rule 3, as amended: a session that starts here is warned in this dialog, and
  // no second dialog follows.
  describe('with a VPN warning due', () => {
    async function warned(options: MountOptions = {}) {
      const mounted = mount({ egress: DIRECT, vpnSeen: false, warn: true, ...options })
      open()
      const body = await dialog()
      await within(body).findByRole('option', { name: 'Brave' })
      await within(body).findByRole('button', { name: 'Launch without VPN' })
      return { ...mounted, body }
    }

    it('carries the warning: its sentence, both offers, and a button that names it', async () => {
      const { body, checkVpnWarning, answerVpnWarning } = await warned()
      expect(within(body).getByTestId('launch-no-vpn').textContent).toBe(NO_VPN_LINE)
      expect(within(body).getByRole('button', { name: 'Set up a proxy' })).toBeDefined()
      expect(muteBox(body)?.checked).toBe(false)
      expect(within(body).queryByRole('button', { name: 'Launch' })).toBeNull()
      expect(launchButton('Launch without VPN').disabled).toBe(false)
      expect(checkVpnWarning).toHaveBeenCalledExactlyOnceWith({ caseId: 'case-1' }, 'session')
      expect(answerVpnWarning).not.toHaveBeenCalled()
    })

    it('asks main again on the press, answers that the Operator continued, then launches', async () => {
      const { checkVpnWarning, answerVpnWarning, activateCase, launch } = await warned()
      fireEvent.click(launchButton('Launch without VPN'))
      await waitFor(() =>
        expect(launch).toHaveBeenCalledWith(CHROME.executablePath, { connection: 'pipe' })
      )
      expect(checkVpnWarning).toHaveBeenCalledTimes(2)
      expect(checkVpnWarning).toHaveBeenLastCalledWith({ caseId: 'case-1' }, 'session')
      expect(answerVpnWarning).toHaveBeenCalledExactlyOnceWith({
        caseId: 'case-1',
        occasion: 'session',
        choice: 'continue'
      })
      expect(checkVpnWarning.mock.invocationCallOrder[1]).toBeLessThan(
        answerVpnWarning.mock.invocationCallOrder[0]
      )
      expect(answerVpnWarning.mock.invocationCallOrder[0]).toBeLessThan(
        activateCase.mock.invocationCallOrder[0]
      )
      expect(activateCase.mock.invocationCallOrder[0]).toBeLessThan(
        launch.mock.invocationCallOrder[0]
      )
      // The dialog was the warning: the one mounted at the root never opened.
      expect(useVpnWarningStore.getState()).toMatchObject({ open: false, request: null })
    })

    it('mutes the network when the box is ticked', async () => {
      const { body, answerVpnWarning, launch } = await warned()
      fireEvent.click(muteBox(body)!)
      expect(muteBox(body)?.checked).toBe(true)
      fireEvent.click(launchButton('Launch without VPN'))
      await waitFor(() => expect(launch).toHaveBeenCalled())
      // The answer names the network the form showed, for main to compare with its own.
      expect(answerVpnWarning).toHaveBeenCalledExactlyOnceWith({
        caseId: 'case-1',
        occasion: 'session',
        choice: 'mute-network',
        network: 'network-a'
      })
    })

    it('offers no mute where main could not read the network', async () => {
      const { body, answerVpnWarning, launch } = await warned({ canMute: false })
      expect(muteBox(body)).toBeNull()
      expect(within(body).getByRole('button', { name: 'Set up a proxy' })).toBeDefined()
      fireEvent.click(launchButton('Launch without VPN'))
      await waitFor(() => expect(launch).toHaveBeenCalled())
      expect(answerVpnWarning.mock.calls[0][0].choice).toBe('continue')
    })

    it('mutes nothing when main can no longer read the network on the press', async () => {
      const { body, vpn, answerVpnWarning, launch } = await warned()
      fireEvent.click(muteBox(body)!)
      vpn.canMute = false
      fireEvent.click(launchButton('Launch without VPN'))
      await waitFor(() => expect(launch).toHaveBeenCalled())
      expect(answerVpnWarning.mock.calls[0][0].choice).toBe('continue')
    })

    it('mutes nothing when the press finds another network than the one the form showed', async () => {
      const { body, vpn, answerVpnWarning, launch } = await warned()
      fireEvent.click(muteBox(body)!)
      vpn.network = 'network-b'
      fireEvent.click(launchButton('Launch without VPN'))
      await waitFor(() => expect(launch).toHaveBeenCalled())
      expect(answerVpnWarning).toHaveBeenCalledExactlyOnceWith({
        caseId: 'case-1',
        occasion: 'session',
        choice: 'continue'
      })
    })

    // Absence is not a match: two checks that name no network did not see the same one.
    it('mutes nothing when main gives no reference to the network', async () => {
      const { checkVpnWarning, answerVpnWarning, launch } = mount({
        egress: DIRECT,
        vpnSeen: false,
        warn: true
      })
      checkVpnWarning.mockImplementation(async () => ({
        caseId: 'case-1',
        warn: true,
        canMute: true
      }))
      open()
      const body = await dialog()
      await within(body).findByRole('option', { name: 'Brave' })
      await within(body).findByRole('button', { name: 'Launch without VPN' })
      fireEvent.click(muteBox(body)!)
      fireEvent.click(launchButton('Launch without VPN'))
      await waitFor(() => expect(launch).toHaveBeenCalled())
      expect(answerVpnWarning.mock.calls[0][0].choice).toBe('continue')
    })

    it('drops the tick when a held launch finds another network', async () => {
      const { body, vpn, answerVpnWarning } = await warned({
        operatorName: '',
        saveSettings: async () => Promise.reject(new Error('disk full'))
      })
      fireEvent.change(within(body).getByRole('textbox', { name: 'Operator Name' }), {
        target: { value: 'A. Marsh' }
      })
      fireEvent.click(muteBox(body)!)
      vpn.network = 'network-b'
      fireEvent.click(launchButton('Launch without VPN'))
      await within(body).findByRole('alert')
      expect(muteBox(body)?.checked).toBe(false)
      expect(answerVpnWarning).not.toHaveBeenCalled()
    })

    it('launches, and answers nothing, when no warning is due any more on the press', async () => {
      const { vpn, checkVpnWarning, answerVpnWarning, activateCase, launch } = await warned()
      vpn.due = false
      fireEvent.click(launchButton('Launch without VPN'))
      await waitFor(() => expect(launch).toHaveBeenCalled())
      expect(checkVpnWarning).toHaveBeenCalledTimes(2)
      expect(activateCase).toHaveBeenCalledWith('case-1')
      expect(answerVpnWarning).not.toHaveBeenCalled()
    })

    it('opens the Egress setting from "Set up a proxy", and launches and answers nothing', async () => {
      const { body, answerVpnWarning, activateCase, launch } = await warned()
      fireEvent.click(within(body).getByRole('button', { name: 'Set up a proxy' }))
      expect(navigate).toHaveBeenCalledExactlyOnceWith({
        to: '/settings',
        search: { section: 'egress' }
      })
      expect(useAppStore.getState().startDialogCaseId).toBeNull()
      expect(answerVpnWarning).not.toHaveBeenCalled()
      expect(activateCase).not.toHaveBeenCalled()
      expect(launch).not.toHaveBeenCalled()
    })

    it('reads "Launch" once main was answered, when the launch then fails', async () => {
      const { body, checkVpnWarning, answerVpnWarning, launch } = await warned({
        launch: async () => Promise.reject({ message: 'gone', code: 'BROWSER_SPAWN_FAILED' })
      })
      fireEvent.click(launchButton('Launch without VPN'))
      expect((await within(body).findByRole('status')).textContent).toContain('The launch failed')
      expect(answerVpnWarning).toHaveBeenCalledOnce()
      expect(launchButton('Launch').disabled).toBe(false)
      expect(within(body).queryByRole('button', { name: 'Launch without VPN' })).toBeNull()
      expect(within(body).queryByRole('button', { name: 'Set up a proxy' })).toBeNull()
      expect(muteBox(body)).toBeNull()
      // The words follow the VPN status, which has not changed.
      expectCaveatBehindTip(within(body).getByTestId('launch-no-vpn'))
      fireEvent.click(launchButton('Launch'))
      await waitFor(() => expect(launch).toHaveBeenCalledTimes(2))
      expect(checkVpnWarning).toHaveBeenCalledTimes(3)
      expect(answerVpnWarning).toHaveBeenCalledOnce()
    })

    it('refuses, and launches nothing, when main cannot be told the Operator continued', async () => {
      const { body, answerVpnWarning, activateCase, launch } = await warned()
      answerVpnWarning.mockRejectedValueOnce(new Error('main is gone'))
      fireEvent.click(launchButton('Launch without VPN'))
      const card = await within(body).findByRole('status')
      expect(card.textContent).toBe('The launch failedmain is gone')
      expect(activateCase).not.toHaveBeenCalled()
      expect(launch).not.toHaveBeenCalled()
      expect(useAppStore.getState().startDialogCaseId).toBe('case-1')
      // Main was not told, so the warning is still due.
      expect(launchButton('Launch without VPN').disabled).toBe(false)
    })

    // The warning and the line have different sources: main's check, and the polled VPN status.
    it('shows its sentence even where the VPN status has not said a VPN is missing', async () => {
      const { body } = await warned({ vpnSeen: true })
      expect(within(body).getByTestId('launch-no-vpn').textContent).toBe(NO_VPN_LINE)
    })

    it('names the condition on the button when the launch would join a session too', async () => {
      useAppStore.setState({ sessionActive: true })
      const { body } = await warned()
      expect(within(body).queryByRole('button', { name: 'Launch and join' })).toBeNull()
    })

    it('saves a typed name after asking main, and before answering it', async () => {
      const { body, checkVpnWarning, answerVpnWarning, saveSettings, activateCase, launch } =
        await warned({ operatorName: '' })
      fireEvent.change(within(body).getByRole('textbox', { name: 'Operator Name' }), {
        target: { value: 'A. Marsh' }
      })
      fireEvent.click(launchButton('Launch without VPN'))
      await waitFor(() => expect(launch).toHaveBeenCalled())
      expect(checkVpnWarning.mock.invocationCallOrder[1]).toBeLessThan(
        saveSettings.mock.invocationCallOrder[0]
      )
      expect(saveSettings.mock.invocationCallOrder[0]).toBeLessThan(
        answerVpnWarning.mock.invocationCallOrder[0]
      )
      expect(answerVpnWarning.mock.invocationCallOrder[0]).toBeLessThan(
        activateCase.mock.invocationCallOrder[0]
      )
    })

    it('leaves main unanswered when the name cannot be saved', async () => {
      const { body, answerVpnWarning, activateCase, launch } = await warned({
        operatorName: '',
        saveSettings: async () => Promise.reject(new Error('disk full'))
      })
      fireEvent.change(within(body).getByRole('textbox', { name: 'Operator Name' }), {
        target: { value: 'A. Marsh' }
      })
      fireEvent.click(launchButton('Launch without VPN'))
      expect((await within(body).findByRole('alert')).textContent).toBe(
        'The name could not be saved.'
      )
      expect(answerVpnWarning).not.toHaveBeenCalled()
      expect(activateCase).not.toHaveBeenCalled()
      expect(launch).not.toHaveBeenCalled()
      expect(launchButton('Launch without VPN').disabled).toBe(false)
    })

    it('keeps the mute tick when the name cannot be saved', async () => {
      const { body } = await warned({
        operatorName: '',
        saveSettings: async () => Promise.reject(new Error('disk full'))
      })
      fireEvent.change(within(body).getByRole('textbox', { name: 'Operator Name' }), {
        target: { value: 'A. Marsh' }
      })
      fireEvent.click(muteBox(body)!)
      fireEvent.click(launchButton('Launch without VPN'))
      await within(body).findByRole('alert')
      expect(muteBox(body)?.checked).toBe(true)
    })

    it('saves nothing, answers nothing and launches nothing when cancelled while main is asked on the press', async () => {
      const {
        body,
        checkVpnWarning,
        answerVpnWarning,
        saveSettings,
        activateCase,
        launch,
        cancelLaunch
      } = await warned({ operatorName: '' })
      fireEvent.change(within(body).getByRole('textbox', { name: 'Operator Name' }), {
        target: { value: 'A. Marsh' }
      })
      let answerMain: (check: VpnWarningCheck) => void = () => {}
      checkVpnWarning.mockImplementationOnce(
        () =>
          new Promise<VpnWarningCheck>((resolve) => {
            answerMain = resolve
          })
      )
      fireEvent.click(launchButton('Launch without VPN'))
      fireEvent.click(await within(body).findByRole('button', { name: 'Cancel' }))
      await waitFor(() => expect(cancelLaunch).toHaveBeenCalledOnce())
      act(() => answerMain({ caseId: 'case-1', warn: true, canMute: true }))
      await waitFor(() => expect(useAppStore.getState().startDialogCaseId).toBeNull())
      expect(saveSettings).not.toHaveBeenCalled()
      expect(answerVpnWarning).not.toHaveBeenCalled()
      expect(activateCase).not.toHaveBeenCalled()
      expect(launch).not.toHaveBeenCalled()
    })

    it('answers nothing and launches nothing when cancelled while the name is being saved', async () => {
      let finishSave: () => void = () => {}
      const { body, answerVpnWarning, saveSettings, activateCase, launch, cancelLaunch } =
        await warned({
          operatorName: '',
          saveSettings: (partial) =>
            new Promise((resolve) => {
              finishSave = () => resolve({ operatorName: '', ...partial } as BirdbrainSettings)
            })
        })
      fireEvent.change(within(body).getByRole('textbox', { name: 'Operator Name' }), {
        target: { value: 'A. Marsh' }
      })
      fireEvent.click(launchButton('Launch without VPN'))
      await waitFor(() => expect(saveSettings).toHaveBeenCalledOnce())
      fireEvent.click(await within(body).findByRole('button', { name: 'Cancel' }))
      await waitFor(() => expect(cancelLaunch).toHaveBeenCalledOnce())
      act(() => finishSave())
      await waitFor(() => expect(useAppStore.getState().startDialogCaseId).toBeNull())
      expect(answerVpnWarning).not.toHaveBeenCalled()
      expect(activateCase).not.toHaveBeenCalled()
      expect(launch).not.toHaveBeenCalled()
    })

    it('asks again each time it opens, and keeps nothing from the opening before', async () => {
      const { body, checkVpnWarning } = await warned()
      fireEvent.click(muteBox(body)!)
      fireEvent.click(within(body).getByRole('button', { name: 'Cancel' }))
      expect(useAppStore.getState().startDialogCaseId).toBeNull()
      // The next opening's question stays unanswered, so what shows is what the dialog kept.
      checkVpnWarning.mockImplementationOnce(() => new Promise(() => {}))
      open()
      const again = await dialog()
      await within(again).findByRole('option', { name: 'Brave' })
      expect(checkVpnWarning).toHaveBeenCalledTimes(2)
      expect(launchButton('Launch').disabled).toBe(false)
      expect(within(again).queryByRole('button', { name: 'Launch without VPN' })).toBeNull()
      expect(muteBox(again)).toBeNull()
    })

    it('drops an answer that arrives after the dialog closed', async () => {
      let answer: (check: VpnWarningCheck) => void = () => {}
      const { checkVpnWarning } = mount({ egress: DIRECT, vpnSeen: false, warn: true })
      checkVpnWarning.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            answer = resolve
          })
      )
      open()
      const body = await dialog()
      await within(body).findByRole('option', { name: 'Brave' })
      fireEvent.click(within(body).getByRole('button', { name: 'Cancel' }))
      await act(async () => answer({ caseId: 'case-1', warn: true, canMute: true }))
      checkVpnWarning.mockImplementationOnce(() => new Promise(() => {}))
      open()
      const again = await dialog()
      await within(again).findByRole('option', { name: 'Brave' })
      expect(checkVpnWarning).toHaveBeenCalledTimes(2)
      expect(within(again).queryByRole('button', { name: 'Launch without VPN' })).toBeNull()
      expect(launchButton('Launch').disabled).toBe(false)
    })
  })

  describe('with no VPN warning due when it opens', () => {
    async function unwarned(options: MountOptions = {}) {
      const mounted = mount({ egress: DIRECT, ...options })
      open()
      const body = await dialog()
      await within(body).findByRole('option', { name: 'Brave' })
      await within(body).findByText('Direct')
      await waitFor(() => expect(mounted.checkVpnWarning).toHaveBeenCalledOnce())
      return { ...mounted, body }
    }

    // A muted network, or a Case already warned: the line follows the VPN status, and the
    // button follows main's answer.
    it('reads "Launch", offers nothing and answers nothing, though no VPN is seen', async () => {
      const { body, checkVpnWarning, answerVpnWarning, launch } = await unwarned({
        vpnSeen: false
      })
      expectCaveatBehindTip(await within(body).findByTestId('launch-no-vpn'))
      expect(within(body).queryByRole('button', { name: 'Set up a proxy' })).toBeNull()
      expect(muteBox(body)).toBeNull()
      fireEvent.click(launchButton('Launch'))
      await waitFor(() =>
        expect(launch).toHaveBeenCalledWith(CHROME.executablePath, { connection: 'pipe' })
      )
      expect(checkVpnWarning).toHaveBeenCalledTimes(2)
      expect(answerVpnWarning).not.toHaveBeenCalled()
    })

    it('holds the launch when a warning comes due on the press, and shows it', async () => {
      const { body, vpn, answerVpnWarning, saveSettings, activateCase, launch } = await unwarned({
        operatorName: ''
      })
      fireEvent.change(await within(body).findByRole('textbox', { name: 'Operator Name' }), {
        target: { value: 'A. Marsh' }
      })
      expect(within(body).queryByTestId('launch-no-vpn')).toBeNull()
      // The network changes while the dialog is open.
      vpn.due = true
      fireEvent.click(launchButton('Launch'))
      const named = await within(body).findByRole('button', { name: 'Launch without VPN' })
      expect(within(body).getByTestId('launch-no-vpn').textContent).toBe(NO_VPN_LINE)
      expect(within(body).getByRole('button', { name: 'Set up a proxy' })).toBeDefined()
      expect(muteBox(body)?.checked).toBe(false)
      expect(within(body).queryByRole('list', { name: 'Launch checks' })).toBeNull()
      expect(useAppStore.getState().startDialogCaseId).toBe('case-1')
      // Nothing was saved, answered or launched on a press that did not name the condition.
      expect(saveSettings).not.toHaveBeenCalled()
      expect(answerVpnWarning).not.toHaveBeenCalled()
      expect(activateCase).not.toHaveBeenCalled()
      expect(launch).not.toHaveBeenCalled()

      fireEvent.click(named)
      await waitFor(() =>
        expect(launch).toHaveBeenCalledWith(CHROME.executablePath, { connection: 'pipe' })
      )
      expect(saveSettings).toHaveBeenCalledExactlyOnceWith({ operatorName: 'A. Marsh' })
      expect(answerVpnWarning).toHaveBeenCalledExactlyOnceWith({
        caseId: 'case-1',
        occasion: 'session',
        choice: 'continue'
      })
    })

    it('closes, and launches nothing, when cancelled while main is asked and a warning comes due', async () => {
      let answer: (check: VpnWarningCheck) => void = () => {}
      const { body, checkVpnWarning, answerVpnWarning, activateCase, launch, cancelLaunch } =
        await unwarned()
      checkVpnWarning.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            answer = resolve
          })
      )
      fireEvent.click(launchButton('Launch'))
      fireEvent.click(await within(body).findByRole('button', { name: 'Cancel' }))
      await waitFor(() => expect(cancelLaunch).toHaveBeenCalledOnce())
      await act(async () => answer({ caseId: 'case-1', warn: true, canMute: true }))
      await waitFor(() => expect(useAppStore.getState().startDialogCaseId).toBeNull())
      expect(answerVpnWarning).not.toHaveBeenCalled()
      expect(activateCase).not.toHaveBeenCalled()
      expect(launch).not.toHaveBeenCalled()
    })

    it('keeps the answer to the press when the answer to the opening arrives after it', async () => {
      let answerOpening: (check: VpnWarningCheck) => void = () => {}
      const { checkVpnWarning, launch } = mount({ egress: DIRECT, warn: true })
      checkVpnWarning.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            answerOpening = resolve
          })
      )
      open()
      const body = await dialog()
      await within(body).findByRole('option', { name: 'Brave' })
      await within(body).findByText('Direct')
      await waitFor(() => expect(launchButton('Launch').disabled).toBe(false))
      fireEvent.click(launchButton('Launch'))
      await within(body).findByRole('button', { name: 'Launch without VPN' })
      await act(async () => answerOpening({ caseId: 'case-1', warn: false, canMute: false }))
      expect(within(body).getByRole('button', { name: 'Launch without VPN' })).toBeDefined()
      expect(launch).not.toHaveBeenCalled()
    })

    it('offers Cancel again after a cancelled launch fails for another reason', async () => {
      let failLaunch: () => void = () => {}
      const { body, launch, cancelLaunch } = await unwarned({
        launch: () =>
          new Promise((_, reject) => {
            failLaunch = () => reject({ message: 'gone', code: 'BROWSER_SPAWN_FAILED' })
          })
      })
      fireEvent.click(launchButton('Launch'))
      await waitFor(() => expect(launch).toHaveBeenCalledOnce())
      fireEvent.click(within(body).getByRole('button', { name: 'Cancel' }))
      await waitFor(() => expect(cancelLaunch).toHaveBeenCalledOnce())
      act(() => failLaunch())
      await within(body).findByRole('status')
      fireEvent.click(launchButton('Launch'))
      await waitFor(() => expect(launch).toHaveBeenCalledTimes(2))
      expect(within(body).queryByText('Cancelling…')).toBeNull()
      expect(within(body).getByRole('button', { name: 'Cancel' })).toHaveProperty('disabled', false)
    })

    it('closes when cancelled while main is asked on the press and the question fails', async () => {
      let failQuestion: () => void = () => {}
      const { body, checkVpnWarning, activateCase, launch, cancelLaunch } = await unwarned()
      checkVpnWarning.mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            failQuestion = () => reject(new Error('main is gone'))
          })
      )
      fireEvent.click(launchButton('Launch'))
      fireEvent.click(await within(body).findByRole('button', { name: 'Cancel' }))
      await waitFor(() => expect(cancelLaunch).toHaveBeenCalledOnce())
      act(() => failQuestion())
      await waitFor(() => expect(useAppStore.getState().startDialogCaseId).toBeNull())
      expect(activateCase).not.toHaveBeenCalled()
      expect(launch).not.toHaveBeenCalled()
      // The next opening is the form, with nothing left of the cancelled attempt.
      open()
      const again = await dialog()
      await within(again).findByRole('option', { name: 'Brave' })
      expect(within(again).queryByRole('status')).toBeNull()
      expect(within(again).queryByText('Cancelling…')).toBeNull()
    })

    // The outcome `confirmContact` gave a failed check before the dialog asked for itself.
    it('refuses, and launches nothing, when main cannot be asked on the press', async () => {
      const { body, checkVpnWarning, activateCase, launch } = await unwarned()
      checkVpnWarning.mockRejectedValueOnce(new Error('main is gone'))
      fireEvent.click(launchButton('Launch'))
      const card = await within(body).findByRole('status')
      expect(card.textContent).toBe('The launch failedmain is gone')
      expect(activateCase).not.toHaveBeenCalled()
      expect(launch).not.toHaveBeenCalled()
      expect(useAppStore.getState().startDialogCaseId).toBe('case-1')
      fireEvent.click(launchButton('Launch'))
      await waitFor(() => expect(launch).toHaveBeenCalledOnce())
      expect(checkVpnWarning).toHaveBeenCalledTimes(3)
    })

    it('shows no warning when main cannot be asked as it opens, and asks on the press', async () => {
      const { checkVpnWarning, answerVpnWarning, activateCase, launch } = mount({
        egress: DIRECT,
        warn: true
      })
      checkVpnWarning.mockRejectedValueOnce(new Error('main is not ready'))
      open()
      const body = await dialog()
      await within(body).findByRole('option', { name: 'Brave' })
      await within(body).findByText('Direct')
      await waitFor(() => expect(launchButton('Launch').disabled).toBe(false))
      expect(checkVpnWarning).toHaveBeenCalledOnce()
      expect(within(body).queryByRole('status')).toBeNull()
      fireEvent.click(launchButton('Launch'))
      await within(body).findByRole('button', { name: 'Launch without VPN' })
      expect(checkVpnWarning).toHaveBeenCalledTimes(2)
      expect(answerVpnWarning).not.toHaveBeenCalled()
      expect(activateCase).not.toHaveBeenCalled()
      expect(launch).not.toHaveBeenCalled()
    })
  })

  it('refuses with state 1 when Birdbrain found no browser', async () => {
    mount({ browsers: [] })
    open()
    const body = await dialog()
    const card = await within(body).findByRole('status')
    expect(card.className).toContain('border-l-danger-fg')
    expect(card.textContent).toContain('No supported browser found')
    expect(card.textContent).toContain('Choose one in Settings → Capture.')
    expect(launchButton('Launch').disabled).toBe(true)
  })

  // From Settings the entry is replaced, so "Return to Birdbrain" still leaves Settings.
  it.each([
    ['a Case', false],
    ['Settings', true]
  ])('opens Settings on the Capture tab from that card, over %s', async (_, onSettings) => {
    route.onSettings = onSettings
    mount({ browsers: [] })
    open()
    const card = await within(await dialog()).findByRole('status')
    fireEvent.click(within(card).getByRole('button', { name: 'Open Settings' }))
    expect(navigate).toHaveBeenCalledExactlyOnceWith({
      to: '/settings',
      search: { section: 'capture' },
      replace: onSettings
    })
    expect(useAppStore.getState().startDialogCaseId).toBeNull()
  })

  it.each([
    ['is gone when it is launched', 'BROWSER_NOT_FOUND', true],
    ['was closed as too old, which Settings does not mend', 'BROWSER_BELOW_FLOOR', false]
  ])('offers Settings for a browser that %s: %s', async (_, code, offered) => {
    mount({ launch: () => Promise.reject({ message: 'Refused.', code }) })
    open()
    const body = await dialog()
    await within(body).findByRole('option', { name: 'Brave' })
    fireEvent.click(launchButton('Launch'))
    const card = await within(body).findByRole('status')
    expect(within(card).queryByRole('button', { name: 'Open Settings' }) !== null).toBe(offered)
  })

  it('refuses before the launch where main offers none, and says why', async () => {
    const reason = 'Birdbrain has not validated the launched browser on macOS.'
    mount({ status: { state: 'none', launchUnavailable: reason } })
    open()
    const body = await dialog()
    const card = await within(body).findByRole('status')
    expect(card.textContent).toContain(reason)
    expect(launchButton('Launch').disabled).toBe(true)
  })

  it('gives that reason, not state 1, when it also found no browser', async () => {
    const reason = 'Birdbrain has not validated the launched browser on macOS.'
    mount({ browsers: [], status: { state: 'none', launchUnavailable: reason } })
    open()
    const body = await dialog()
    const card = await within(body).findByRole('status')
    expect(card.textContent).toContain(reason)
    expect(card.textContent).not.toContain('No supported browser found')
  })

  it('refuses with state 4 while a launched browser is open, and shows its Case', async () => {
    mount({ status: { state: 'open', browser: { ...SUMMARY, caseId: 'case-9' } } })
    open()
    const body = await dialog()
    const card = await within(body).findByRole('status')
    expect(card.textContent).toBe('A launched browser is already openShow panel')
    // The title is the reason, so the line of detail it used to carry is not drawn under it.
    expect(within(card).getByText('A launched browser is already open')).toBeDefined()
    expect(within(card).getByRole('button', { name: 'Show panel' })).toBeDefined()
    expect(card.textContent).not.toContain('Only one can be open at a time.')
    // The canvas numbers its states for its catalogue; the app shows no number, and state 4
    // refuses nothing that went wrong, so it has no danger rule.
    expect(card.textContent).not.toMatch(/^\d/)
    expect(card.className).not.toContain('border-l-danger-fg')
    expect(within(body).queryByRole('button', { name: /^Launch/ })).toBeNull()
    expect(within(body).getByRole('button', { name: 'Cancel' })).toBeDefined()
    // The top bar's mark can have hidden the panel, and Show panel has to bring it back.
    act(() => useAppStore.getState().setCaptureSessionPanelHidden(true))
    fireEvent.click(within(card).getByRole('button', { name: 'Show panel' }))
    expect(navigate).toHaveBeenCalledWith({
      to: '/cases/$caseId/captures',
      params: { caseId: 'case-9' }
    })
    expect(useAppStore.getState().startDialogCaseId).toBeNull()
    expect(useAppStore.getState().captureSessionPanelHidden).toBe(false)
  })

  it.each<LaunchedBrowserStatus>([
    { state: 'starting', browser: SUMMARY, step: 'browser' },
    { state: 'open', browser: SUMMARY },
    { state: 'closing', browser: SUMMARY }
  ])('has no launch button while a launched browser is $state', async (status) => {
    useAppStore.setState({ sessionActive: true })
    const { client } = mount({ status })
    open()
    const body = await dialog()
    await within(body).findByRole('option', { name: 'Brave' })
    await within(body).findByRole('status')
    expect(within(body).queryByRole('button', { name: /^Launch/ })).toBeNull()
    expect(within(body).getByRole('button', { name: 'Cancel' })).toBeDefined()
    // It comes back once the browser has closed.
    act(() =>
      client.setQueryData(queryKeys.launchedBrowserStatus, { state: 'closed', browser: SUMMARY })
    )
    expect(await within(body).findByRole('button', { name: 'Launch and join' })).toHaveProperty(
      'disabled',
      false
    )
  })

  // Main refuses a launch as state 4 where the status here is behind main's.
  it('drops the refusal for an open browser once that browser has closed', async () => {
    const { client, launch } = mount({
      launch: () => Promise.reject({ message: 'Already open.', code: 'BROWSER_ALREADY_RUNNING' })
    })
    const push = (status: LaunchedBrowserStatus) =>
      act(() => client.setQueryData(queryKeys.launchedBrowserStatus, status))
    open()
    const body = await dialog()
    await within(body).findByRole('option', { name: 'Brave' })
    fireEvent.click(launchButton('Launch'))
    const card = await within(body).findByRole('status')
    expect(card.textContent).toContain('A launched browser is already open')
    expect(launch).toHaveBeenCalledOnce()
    expect(within(body).queryByRole('button', { name: /^Launch/ })).toBeNull()
    push({ state: 'open', browser: SUMMARY })
    await within(body).findByRole('button', { name: 'Show panel' })
    expect(within(body).queryByRole('button', { name: /^Launch/ })).toBeNull()
    push({ state: 'closed', browser: SUMMARY })
    expect(await within(body).findByRole('button', { name: 'Launch' })).toHaveProperty(
      'disabled',
      false
    )
    expect(within(body).queryByRole('status')).toBeNull()
  })

  it('refuses before the launch when the Egress could not be read', async () => {
    mount({ egress: { kind: 'unavailable' } })
    open()
    const body = await dialog()
    const card = await within(body).findByRole('status')
    expect(card.textContent).toBe(
      'Birdbrain could not read the Egress settingChoose an Egress in Settings → Network.'
    )
    expect(launchButton('Launch').disabled).toBe(true)
  })

  it('activates the Case, launches the chosen browser, and closes once it is open', async () => {
    const { activateCase, launch } = mount()
    open()
    const body = await dialog()
    await within(body).findByRole('option', { name: 'Brave' })
    fireEvent.change(within(body).getByRole('combobox', { name: 'Browser' }), {
      target: { value: BRAVE.executablePath }
    })
    fireEvent.click(launchButton('Launch'))
    await waitFor(() =>
      expect(launch).toHaveBeenCalledWith(BRAVE.executablePath, { connection: 'pipe' })
    )
    expect(activateCase).toHaveBeenCalledWith('case-1')
    expect(activateCase.mock.invocationCallOrder[0]).toBeLessThan(
      launch.mock.invocationCallOrder[0]
    )
    await waitFor(() => expect(useAppStore.getState().startDialogCaseId).toBeNull())
  })

  // `1e`: the checklist follows the steps main reports.
  it('shows the launch checklist while the browser starts', async () => {
    let finish: (status: LaunchedBrowserStatus) => void = () => {}
    const { client } = mount({
      launch: () =>
        new Promise((resolve) => {
          finish = resolve
        })
    })
    open()
    const body = await dialog()
    await within(body).findByRole('option', { name: 'Brave' })
    fireEvent.click(launchButton('Launch'))
    const checks = await within(body).findByRole('list', { name: 'Launch checks' })
    expect(body.textContent).toContain('Launching Google Chrome…')
    expect(checks.textContent).toContain('Reaching Proxy · Harbor relay')

    act(() =>
      client.setQueryData(queryKeys.launchedBrowserStatus, {
        state: 'starting',
        browser: SUMMARY,
        step: 'first-tab'
      })
    )
    // The query notifies its readers on a later tick.
    await waitFor(() =>
      expect(
        within(checks)
          .getAllByRole('listitem')
          .map((item) => item.textContent)
      ).toEqual([
        '✓Proxy · Harbor relay is reachable',
        '✓Browser started',
        '◌Checking the connection on the first tab'
      ])
    )
    // A launch is ended by Cancel, not by Escape or a click outside.
    fireEvent.keyDown(window, { key: 'Escape' })
    fireEvent.click(document.querySelector('.fixed.inset-0.bg-black\\/50')!)
    expect(useAppStore.getState().startDialogCaseId).toBe('case-1')

    act(() => finish({ state: 'open', browser: SUMMARY }))
    await waitFor(() => expect(useAppStore.getState().startDialogCaseId).toBeNull())
  })

  // Main reports no launch while a refused browser's profile is still being removed.
  it('stays at the step a refused launch reached until the launch fails', async () => {
    let fail: (error: unknown) => void = () => {}
    const { client } = mount({
      launch: () =>
        new Promise((_, reject) => {
          fail = reject
        })
    })
    open()
    const body = await dialog()
    await within(body).findByRole('option', { name: 'Brave' })
    fireEvent.click(launchButton('Launch'))
    const checks = await within(body).findByRole('list', { name: 'Launch checks' })
    const report = (status: LaunchedBrowserStatus): Promise<void> =>
      act(async () => {
        client.setQueryData(queryKeys.launchedBrowserStatus, status)
        // The query notifies its readers on a later tick.
        await new Promise((resolve) => setTimeout(resolve, 20))
      })
    await report({ state: 'starting', browser: SUMMARY, step: 'browser' })
    const reached = checks.textContent
    expect(reached).toContain('✓Proxy · Harbor relay is reachable')
    await report({ state: 'none' })
    expect(checks.textContent).toBe(reached)

    act(() => fail(new Error('Google Chrome could not start.')))
    await waitFor(() =>
      expect(within(body).queryByRole('list', { name: 'Launch checks' })).toBeNull()
    )
  })

  it('cancels the launch, and closes once main reports it cancelled', async () => {
    let fail: (error: unknown) => void = () => {}
    const { cancelLaunch } = mount({
      launch: () =>
        new Promise((_, reject) => {
          fail = reject
        })
    })
    open()
    const body = await dialog()
    await within(body).findByRole('option', { name: 'Brave' })
    fireEvent.click(launchButton('Launch'))
    fireEvent.click(await within(body).findByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(cancelLaunch).toHaveBeenCalledOnce())
    expect(useAppStore.getState().startDialogCaseId).toBe('case-1')
    act(() => fail({ message: 'The launch was cancelled.', code: 'BROWSER_LAUNCH_CANCELLED' }))
    await waitFor(() => expect(useAppStore.getState().startDialogCaseId).toBeNull())
  })

  it('launches nothing when cancelled while the Case is still being activated', async () => {
    let activated: () => void = () => {}
    const { activateCase, launch, cancelLaunch } = mount()
    activateCase.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          activated = () =>
            resolve({ activeCaseId: 'case-1', sessionActive: false, captureCount: 0 })
        })
    )
    open()
    const body = await dialog()
    await within(body).findByRole('option', { name: 'Brave' })
    fireEvent.click(launchButton('Launch'))
    fireEvent.click(await within(body).findByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(cancelLaunch).toHaveBeenCalledOnce())
    expect(activateCase).toHaveBeenCalledOnce()
    act(() => activated())
    await waitFor(() => expect(useAppStore.getState().startDialogCaseId).toBeNull())
    expect(launch).not.toHaveBeenCalled()
  })

  it('shows a refusal from main as a card, and can launch again', async () => {
    const message =
      'The Egress proxy socks5://127.0.0.1:1080 did not accept a connection (connect ' +
      'ECONNREFUSED).'
    const launch = vi
      .fn<(path: string) => Promise<LaunchedBrowserStatus>>()
      .mockRejectedValueOnce({ message, code: 'EGRESS_PROXY_UNREACHABLE' })
      .mockResolvedValueOnce({ state: 'open', browser: SUMMARY })
    mount({ launch })
    open()
    const body = await dialog()
    await within(body).findByRole('option', { name: 'Brave' })
    fireEvent.click(launchButton('Launch'))
    const card = await within(body).findByRole('status')
    expect(card.textContent).toContain("Can't reach Proxy · Harbor relay")
    expect(card.textContent).toContain(message)
    expect(useAppStore.getState().startDialogCaseId).toBe('case-1')

    fireEvent.click(launchButton('Launch'))
    await waitFor(() => expect(useAppStore.getState().startDialogCaseId).toBeNull())
    expect(launch).toHaveBeenCalledTimes(2)
  })

  // The dialog says the refusal, so main's log entry raises no toast and the card cites it.
  describe('Report this', () => {
    const PROXY_DOWN = 'EGRESS_PROXY_UNREACHABLE'
    const reported = vi.fn()

    function failed(id: string, code: string | null): LogEntry {
      return {
        id,
        sessionId: 's1',
        timestamp: '2026-12-30T10:00:00.000Z',
        level: 'warn',
        source: 'launchedBrowser',
        code: 'launchedBrowser.launch_failed',
        error: { name: 'Error', code, stack: null }
      }
    }

    function onReport(event: Event) {
      reported((event as CustomEvent).detail)
    }

    beforeEach(() => {
      reported.mockClear()
      window.addEventListener('birdbrain:report', onReport)
    })
    afterEach(() => window.removeEventListener('birdbrain:report', onReport))

    // A launch the test refuses by hand, so that a log entry can arrive on either side of it.
    async function launching() {
      let refuse: (code?: string) => void = () => {}
      const mounted = mount({
        launch: () =>
          new Promise((_, reject) => {
            refuse = (code) => reject({ message: 'The proxy did not answer.', code })
          })
      })
      open()
      const body = await dialog()
      await within(body).findByRole('option', { name: 'Brave' })
      async function press() {
        const { launch } = mounted
        const before = launch.mock.calls.length
        fireEvent.click(launchButton('Launch'))
        await waitFor(() => expect(launch).toHaveBeenCalledTimes(before + 1))
      }
      await press()
      async function refused(code?: string) {
        refuse(code)
        return within(body).findByRole('status')
      }
      return { ...mounted, body, press, refused }
    }

    function link(card: HTMLElement) {
      return within(card).queryByRole('button', { name: 'Report this' })
    }

    it('cites the entry main logged before the launch rejected', async () => {
      const { mainLogs, refused } = await launching()
      mainLogs(failed('own', PROXY_DOWN))
      const card = await refused(PROXY_DOWN)
      fireEvent.click(link(card)!)
      expect(reported).toHaveBeenCalledExactlyOnceWith({ correlationId: 'own' })
      // The dialog stays, with its card.
      expect(useAppStore.getState().startDialogCaseId).toBe('case-1')
    })

    // Escape reaches every open dialog, and the report the link opens is one over this one.
    it('stays, with its card, on the Escape that closes the report over it', async () => {
      const { mainLogs, refused } = await launching()
      mainLogs(failed('own', PROXY_DOWN))
      const card = await refused(PROXY_DOWN)
      act(() => useAppStore.getState().registerOpenDialog())
      fireEvent.keyDown(window, { key: 'Escape' })
      expect(useAppStore.getState().startDialogCaseId).toBe('case-1')
      expect(link(card)).not.toBeNull()
      act(() => useAppStore.getState().unregisterOpenDialog())
      fireEvent.keyDown(window, { key: 'Escape' })
      expect(useAppStore.getState().startDialogCaseId).toBeNull()
    })

    it('cites the entry that arrives after the launch rejected', async () => {
      const { mainLogs, refused } = await launching()
      const card = await refused(PROXY_DOWN)
      expect(link(card)).toBeNull()
      act(() => mainLogs(failed('own', PROXY_DOWN)))
      fireEvent.click(link(card)!)
      expect(reported).toHaveBeenCalledExactlyOnceWith({ correlationId: 'own' })
    })

    it('has no link for a refusal main did not log, whatever else it logs', async () => {
      const { mainLogs, refused } = await launching()
      // A cookie import logs the same code for a profile it could not fill, and main refuses a
      // launch while one runs.
      mainLogs(failed('import', PROXY_DOWN))
      const card = await refused('BROWSER_SEEDING')
      act(() => mainLogs(failed('import-2', 'BROWSER_NO_CONNECTION')))
      act(() => mainLogs({ ...failed('ipc', 'BROWSER_SEEDING'), code: 'ipc.request_refused' }))
      expect(link(card)).toBeNull()
    })

    it("cites this launch's entry, not an import's with the same failure on either side", async () => {
      const { mainLogs, refused } = await launching()
      mainLogs(failed('import', PROXY_DOWN))
      mainLogs(failed('own', PROXY_DOWN))
      const card = await refused(PROXY_DOWN)
      act(() => mainLogs(failed('import-2', PROXY_DOWN)))
      fireEvent.click(link(card)!)
      expect(reported).toHaveBeenCalledExactlyOnceWith({ correlationId: 'own' })
    })

    it.each([
      ['a failure with no code', null, undefined],
      ['an unreadable Egress, which main logs with no code', null, 'EGRESS_UNAVAILABLE']
    ])('cites the entry for %s', async (_, logged, refusedAs) => {
      const { mainLogs, refused } = await launching()
      mainLogs(failed('own', logged))
      expect(link(await refused(refusedAs))).not.toBeNull()
    })

    it('has no link on a card for another refusal, and has it again on its own', async () => {
      const { mainLogs, refused, client, body } = await launching()
      const push = (status: LaunchedBrowserStatus) =>
        act(() => client.setQueryData(queryKeys.launchedBrowserStatus, status))
      mainLogs(failed('own', PROXY_DOWN))
      expect(link(await refused(PROXY_DOWN))).not.toBeNull()
      push({ state: 'open', browser: SUMMARY })
      await within(body).findByText('A launched browser is already open')
      expect(link(body)).toBeNull()
      push({ state: 'closed', browser: SUMMARY })
      await waitFor(() => expect(link(body)).not.toBeNull())
    })

    it('drops the entry of the launch before, on the next launch and when it closes', async () => {
      const { mainLogs, refused, press, logListeners, body } = await launching()
      mainLogs(failed('first', PROXY_DOWN))
      expect(link(await refused(PROXY_DOWN))).not.toBeNull()
      await press()
      const card = await refused('BROWSER_SEEDING')
      expect(link(card)).toBeNull()
      fireEvent.click(within(body).getByRole('button', { name: 'Cancel' }))
      expect(logListeners.size).toBe(0)
    })
  })

  // State 13: a browser an earlier run left open. It refuses nothing (ruling of 2026-11-27).
  describe('with a launched browser from an earlier run still open', () => {
    const LEFT: LaunchedBrowserLeftover = { label: 'Google Chrome', profile: 'session' }
    const TITLE = 'An old launched browser may still be open'

    it('shows the card and launches all the same', async () => {
      const { launch } = mount({ checkLeftovers: async () => [LEFT] })
      open()
      const body = await dialog()
      await within(body).findByText(TITLE)
      expect(launchButton('Launch').disabled).toBe(false)
      fireEvent.click(launchButton('Launch'))
      await waitFor(() => expect(launch).toHaveBeenCalledOnce())
    })

    it('shows a refusal too, nearer the buttons', async () => {
      mount({
        checkLeftovers: async () => [LEFT],
        status: { state: 'open', browser: SUMMARY }
      })
      open()
      const body = await dialog()
      await within(body).findByText(TITLE)
      const cards = within(body).getAllByRole('status')
      expect(cards.map((card) => card.textContent)).toEqual([
        expect.stringContaining(TITLE),
        'A launched browser is already openShow panel'
      ])
    })

    it('checks on each opening, and shows no answer from the opening before', async () => {
      let answer: (leftovers: LaunchedBrowserLeftover[]) => void = () => {}
      const { checkLeftovers } = mount({
        checkLeftovers: () => new Promise((resolve) => (answer = resolve))
      })
      expect(checkLeftovers).not.toHaveBeenCalled()
      open()
      await waitFor(() => expect(checkLeftovers).toHaveBeenCalledOnce())
      await act(async () => answer([LEFT]))
      const body = await dialog()
      await within(body).findByText(TITLE)
      // Opened again while the closed dialog is still fading out.
      fireEvent.click(within(body).getByRole('button', { name: 'Cancel' }))
      open()
      await waitFor(() => expect(checkLeftovers).toHaveBeenCalledTimes(2))
      const again = await dialog()
      expect(within(again).queryByText(TITLE)).toBeNull()
      await act(async () => answer([LEFT]))
      await within(again).findByText(TITLE)
    })
  })

  it('names a browser that did not answer on its debugging connection', async () => {
    const message = 'Google Chrome did not answer within 20 seconds, so Birdbrain closed it.'
    mount({ launch: async () => Promise.reject({ message, code: 'BROWSER_NO_CONNECTION' }) })
    open()
    const body = await dialog()
    await within(body).findByRole('option', { name: 'Brave' })
    fireEvent.click(launchButton('Launch'))
    const card = await within(body).findByRole('status')
    expect(card.textContent).toContain("Google Chrome didn't respond")
    expect(card.textContent).toContain(message)
  })

  it('says so when the cancel itself fails, and offers it again', async () => {
    mount({
      launch: () => new Promise(() => {}),
      cancelLaunch: async () => Promise.reject(new Error('IPC result is missing its envelope'))
    })
    open()
    const body = await dialog()
    await within(body).findByRole('option', { name: 'Brave' })
    fireEvent.click(launchButton('Launch'))
    fireEvent.click(await within(body).findByRole('button', { name: 'Cancel' }))
    expect((await within(body).findByRole('alert')).textContent).toBe(
      'IPC result is missing its envelope'
    )
    const cancel = within(body).getByRole('button', { name: 'Cancel' }) as HTMLButtonElement
    expect(cancel.disabled).toBe(false)
    expect(useAppStore.getState().startDialogCaseId).toBe('case-1')
  })

  it('opens again without the refusal it closed on', async () => {
    mount({
      launch: async () => Promise.reject({ message: 'gone', code: 'BROWSER_SPAWN_FAILED' })
    })
    open()
    const body = await dialog()
    await within(body).findByRole('option', { name: 'Brave' })
    fireEvent.click(launchButton('Launch'))
    expect((await within(body).findByRole('status')).textContent).toContain('The launch failed')
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(useAppStore.getState().startDialogCaseId).toBeNull()
    open()
    const again = await dialog()
    await within(again).findByRole('option', { name: 'Brave' })
    expect(within(again).queryByRole('status')).toBeNull()
  })

  it('closes on a click outside before a launch', async () => {
    mount()
    open()
    await dialog()
    fireEvent.click(document.querySelector('.fixed.inset-0.bg-black\\/50')!)
    expect(useAppStore.getState().startDialogCaseId).toBeNull()
  })

  it('closes with Cancel before a launch, and starts nothing', async () => {
    const { launch, activateCase } = mount()
    open()
    const body = await dialog()
    fireEvent.click(within(body).getByRole('button', { name: 'Cancel' }))
    expect(useAppStore.getState().startDialogCaseId).toBeNull()
    expect(launch).not.toHaveBeenCalled()
    expect(activateCase).not.toHaveBeenCalled()
  })

  // State 17 (ADR-0034, amended 2026-12-01).
  describe('port mode', () => {
    const WARNING =
      'For the whole Capture Session, other programs on this computer, under any user account, ' +
      'could take over the browser and read its cookies. That includes every account already ' +
      "signed in on a Persona's profile, not only the accounts you sign in to."
    // True over the pipe only: on a port, pages read `navigator.webdriver` as false.
    const SITES_CAN_TELL = 'Sites can tell that software drives this browser.'

    it('is off by default, warns once turned on, and launches in port mode', async () => {
      const { launch } = mount({ browsers: [CHROME], egress: DIRECT })
      open()
      const body = await dialog()
      const advanced = await within(body).findByRole('button', { name: 'Advanced' })
      expect(advanced.getAttribute('aria-expanded')).toBe('false')
      expect(within(body).queryByRole('checkbox')).toBeNull()
      const box = await portModeBox(body)
      expect(advanced.getAttribute('aria-expanded')).toBe('true')
      expect(box.checked).toBe(false)
      expect(box.disabled).toBe(false)
      expect(within(body).queryByTestId('launch-port-mode-warning')).toBeNull()
      expect(within(body).getByRole('img', { name: SITES_CAN_TELL })).toBeDefined()

      fireEvent.click(box)
      expect(within(body).queryByRole('img', { name: SITES_CAN_TELL })).toBeNull()
      const warning = within(body).getByTestId('launch-port-mode-warning')
      expect(warning.textContent).toBe('Port modei' + WARNING)
      const remark = within(warning).getByRole('img').getAttribute('aria-label')
      expect(remark).toContain('panel header shows ‘Port mode’')
      expect(remark).not.toContain('which signal')

      // Closing Advanced hides the box, never the warning about what it turned on.
      fireEvent.click(advanced)
      expect(within(body).queryByRole('checkbox')).toBeNull()
      expect(within(body).getByTestId('launch-port-mode-warning')).toBe(warning)

      await waitFor(() => expect(launchButton('Launch').disabled).toBe(false))
      fireEvent.click(launchButton('Launch'))
      await waitFor(() =>
        expect(launch).toHaveBeenCalledWith(CHROME.executablePath, { connection: 'port' })
      )
    })

    it("shows a joined session's port mode, cannot be changed, and launches in it", async () => {
      const { launch } = mount({
        browsers: [CHROME],
        egress: DIRECT,
        status: { state: 'closed', browser: { ...SUMMARY, connection: 'port' } }
      })
      useAppStore.setState({ sessionActive: true })
      open()
      const body = await dialog()
      // The warning is in view before Advanced is opened.
      expect((await within(body).findByTestId('launch-port-mode-warning')).textContent).toContain(
        WARNING
      )
      const box = await portModeBox(body)
      expect(box.checked).toBe(true)
      expect(box.disabled).toBe(true)
      expect(within(body).queryByRole('img', { name: SITES_CAN_TELL })).toBeNull()
      await waitFor(() => expect(launchButton('Launch and join').disabled).toBe(false))
      fireEvent.click(launchButton('Launch and join'))
      await waitFor(() =>
        expect(launch).toHaveBeenCalledWith(CHROME.executablePath, { connection: 'port' })
      )
    })

    it("shows a joined session's default connection, off and disabled", async () => {
      mount({
        browsers: [CHROME],
        egress: DIRECT,
        status: { state: 'none', sessionConnection: 'pipe' }
      })
      useAppStore.setState({ sessionActive: true })
      open()
      const body = await dialog()
      const box = await portModeBox(body)
      expect(box.checked).toBe(false)
      expect(box.disabled).toBe(true)
      expect(within(body).queryByTestId('launch-port-mode-warning')).toBeNull()
    })
  })

  // What the Capture Session captures without a click (#600, ruling 1 of 2026-12-13). The rule
  // the dialog sends is signed onto each passive Capture's entry as `passiveRule`, so these pin
  // which choice sends which rule.
  describe('passive capture', () => {
    const radio = (body: HTMLElement, name: string): HTMLInputElement =>
      within(body).getByRole('radio', { name }) as HTMLInputElement

    async function choices(body: HTMLElement): Promise<HTMLInputElement[]> {
      const group = await within(body).findByRole('radiogroup', {
        name: 'Capture without a click'
      })
      return within(group).getAllByRole('radio') as HTMLInputElement[]
    }

    const labelOf = (choice: HTMLInputElement): string | null | undefined =>
      choice.labels?.[0]?.textContent

    it('offers nothing, every page and the Selector matches, with nothing chosen, and sends no rule', async () => {
      const { launch } = mount({ browsers: [CHROME], egress: DIRECT })
      open()
      const body = await dialog()
      const offered = await choices(body)
      expect(offered.map(labelOf)).toEqual([
        'Nothing',
        'Pages as they load, in the tab in front',
        'Pages a Selector matches'
      ])
      expect(offered.map(({ checked }) => checked)).toEqual([true, false, false])
      expect(offered.some(({ disabled }) => disabled)).toBe(false)
      await waitFor(() => expect(launchButton('Launch').disabled).toBe(false))
      fireEvent.click(launchButton('Launch'))
      await waitFor(() =>
        expect(launch).toHaveBeenCalledWith(CHROME.executablePath, { connection: 'pipe' })
      )
    })

    it.each([
      ['Pages as they load, in the tab in front', 'every-page'],
      ['Pages a Selector matches', 'selector-match']
    ] as const)('sends the rule of "%s"', async (name, rule) => {
      const { launch } = mount({ browsers: [CHROME], egress: DIRECT })
      open()
      const body = await dialog()
      await choices(body)
      fireEvent.click(radio(body, name))
      expect(radio(body, name).checked).toBe(true)
      await waitFor(() => expect(launchButton('Launch').disabled).toBe(false))
      fireEvent.click(launchButton('Launch'))
      await waitFor(() =>
        expect(launch).toHaveBeenCalledWith(CHROME.executablePath, {
          connection: 'pipe',
          passive: rule
        })
      )
    })

    it('forgets the choice when it closes', async () => {
      mount({ browsers: [CHROME], egress: DIRECT })
      open()
      const body = await dialog()
      await choices(body)
      fireEvent.click(radio(body, 'Pages as they load, in the tab in front'))
      fireEvent.click(within(body).getByRole('button', { name: 'Cancel' }))
      expect(useAppStore.getState().startDialogCaseId).toBeNull()
      open()
      const offered = await choices(await dialog())
      expect(offered.map(({ checked }) => checked)).toEqual([true, false, false])
    })

    // Ruling 4 of 2026-12-13: a launch that joins takes the rule the session's earlier launch
    // named, as it takes the connection.
    it.each([
      [
        'a browser that closed',
        { state: 'closed', browser: { ...SUMMARY, passive: 'selector-match' } },
        'Pages a Selector matches',
        { passive: 'selector-match' }
      ],
      [
        'a launch that failed',
        { state: 'none', sessionConnection: 'pipe', sessionPassive: 'every-page' },
        'Pages as they load, in the tab in front',
        { passive: 'every-page' }
      ],
      ['a launch that named none', { state: 'none', sessionConnection: 'pipe' }, 'Nothing', {}]
    ] as const)(
      'shows the rule of a session joined after %s, offers no choice, and sends it',
      async (_, status, shown, sent) => {
        const { launch } = mount({
          browsers: [CHROME],
          egress: DIRECT,
          status: status as LaunchedBrowserStatus
        })
        useAppStore.setState({ sessionActive: true })
        open()
        const body = await dialog()
        const offered = await choices(body)
        expect(offered.filter(({ checked }) => checked).map(labelOf)).toEqual([shown])
        expect(offered.every(({ disabled }) => disabled)).toBe(true)
        await waitFor(() => expect(launchButton('Launch and join').disabled).toBe(false))
        fireEvent.click(launchButton('Launch and join'))
        await waitFor(() =>
          expect(launch).toHaveBeenCalledWith(CHROME.executablePath, {
            connection: 'pipe',
            ...sent
          })
        )
      }
    )

    it('gives the reason main refused a rule this build cannot take', async () => {
      const message = 'Passive capture is not available in this build.'
      mount({
        browsers: [CHROME],
        egress: DIRECT,
        launch: async () => Promise.reject({ message, code: 'PASSIVE_CAPTURE_UNAVAILABLE' })
      })
      open()
      const body = await dialog()
      await choices(body)
      fireEvent.click(radio(body, 'Pages as they load, in the tab in front'))
      await waitFor(() => expect(launchButton('Launch').disabled).toBe(false))
      fireEvent.click(launchButton('Launch'))
      const card = await within(body).findByRole('status')
      expect(card.textContent).toBe(`The launch failed${message}`)
    })
  })
})
