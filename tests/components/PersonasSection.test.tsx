// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, render, screen, fireEvent, waitFor, within, cleanup } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import type {
  KeptSignIn,
  LaunchedBrowserOption,
  LaunchedBrowserStatus,
  LaunchedBrowserSummary,
  Persona,
  PersonaImportResult,
  PersonaProfilesResult
} from '@shared/types'
import type { PersonaCookieSummary } from '@shared/ipc'
import { PersonasSection } from '@renderer/components/settings/PersonasSection'
import { useAppStore } from '@renderer/stores/appStore'
import { queryClient as appQueryClient } from '@renderer/lib/queryClient'
import { fakeBridge } from '../renderer/fakeBridge'

// The app's client toasts every failed mutation through notify.
const notifyError = vi.hoisted(() => vi.fn())
vi.mock('@renderer/lib/notify', () => ({ notify: { error: notifyError } }))

const persona: Persona = {
  id: 'p-1',
  label: 'Research account',
  notes: '',
  createdAt: '2026-09-20T10:00:00.000Z',
  lastImportAt: null,
  lastImportCount: null
}

let list: ReturnType<typeof vi.fn>
let create: ReturnType<typeof vi.fn>
let update: ReturnType<typeof vi.fn>
let remove: ReturnType<typeof vi.fn>
let importCookies: ReturnType<typeof vi.fn>
let storageState: ReturnType<typeof vi.fn>
let describePersona: ReturnType<typeof vi.fn>
let keptSignIns: ReturnType<typeof vi.fn>
let clearKeptSignIn: ReturnType<typeof vi.fn>

const NO_BROWSER: PersonaProfilesResult = { state: 'not-seeded', reason: 'no-browser' }
const SEEDED = {
  family: 'chrome' as const,
  label: 'Google Chrome',
  state: 'seeded' as const,
  accepted: 14,
  rejected: []
}

// Each row of a table's text, header first.
function rowsOf(container: HTMLElement): string[][] {
  return [...container.querySelectorAll('tr')].map((row) =>
    [...row.querySelectorAll('th, td')].map((cell) => cell.textContent ?? '')
  )
}

// The clock every row is rendered against: 2026-12-01 12:00 UTC.
const NOW_MS = Date.UTC(2026, 11, 1, 12)
const NOW_S = NOW_MS / 1000
const DAY_S = 86_400

function renderSection(
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
) {
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
  return render(<PersonasSection nowMs={NOW_MS} />, { wrapper: Wrapper })
}

// The row's cookie line once the count has loaded.
async function cookieLine() {
  await waitFor(() =>
    expect(screen.getByTestId('persona-cookies').getAttribute('data-state')).not.toBe('loading')
  )
  return screen.getByTestId('persona-cookies')
}

function bridge(
  personas: Persona[],
  encryptionAvailable = true,
  launched: LaunchedBrowserStatus = { state: 'none' },
  browsers: LaunchedBrowserOption[] = []
) {
  list = vi.fn(async () => personas)
  create = vi.fn(async (params: { label: string }) => ({ ...persona, id: 'p-new', ...params }))
  update = vi.fn(async (params: { id: string; label?: string }) => ({ ...persona, ...params }))
  remove = vi.fn(async () => true)
  importCookies = vi.fn(async (): Promise<PersonaImportResult | null> => null)
  storageState = vi.fn(async () => ({ encryptionAvailable }))
  describePersona = vi.fn(async (): Promise<PersonaCookieSummary> => ({
    count: 0,
    earliestExpiry: null
  }))
  keptSignIns = vi.fn(async (): Promise<KeptSignIn[]> => [])
  clearKeptSignIn = vi.fn(async () => undefined)
  fakeBridge({
    persona: {
      list,
      create,
      update,
      delete: remove,
      import: importCookies,
      storageState,
      describe: describePersona,
      keptSignIns,
      clearKeptSignIn
    },
    launchedBrowser: { status: vi.fn(async () => launched), list: vi.fn(async () => browsers) }
  })
}

// Import stays disabled until the storage state has loaded, so a click
// waits for the button to enable.
async function enabledImportButton() {
  const button = (await screen.findByTestId('persona-import')) as HTMLButtonElement
  await waitFor(() => expect(button.disabled).toBe(false))
  return button
}

// The button opens a menu of the two sources (#2948).
async function importFromFile() {
  fireEvent.click(await enabledImportButton())
  fireEvent.click(screen.getByRole('menuitem', { name: 'From a file…' }))
}

beforeEach(() => bridge([]))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('PersonasSection empty state', () => {
  // Decision 2 and 10 (ADR-0030): the term is Persona, framed as a signed-in
  // browser identity, and nothing exists until the operator adds one.
  it('frames a persona as a signed-in browser identity and offers one button', async () => {
    renderSection()
    await screen.findByTestId('personas-empty')
    expect(screen.getByText(/a signed-in browser identity, yours or a pseudonym/)).toBeTruthy()
    expect(screen.getByText(/Pasted URLs, Recaptures and a launched browser can/)).toBeTruthy()
    expect(screen.getByText(/Captures from the extension cannot\./)).toBeTruthy()
    expect(screen.getAllByTestId('persona-add')).toHaveLength(1)
    expect(screen.queryByTestId('personas-list')).toBeNull()
  })

  it('creates a persona from the label form and hides the form afterwards', async () => {
    renderSection()
    fireEvent.click(await screen.findByTestId('persona-add'))
    const input = screen.getByTestId('persona-new-label')
    expect((screen.getByTestId('persona-create') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(input, { target: { value: '  Sock puppet ' } })
    fireEvent.click(screen.getByTestId('persona-create'))
    await waitFor(() => expect(create).toHaveBeenCalledWith({ label: 'Sock puppet' }))
    await waitFor(() => expect(screen.queryByTestId('persona-new-label')).toBeNull())
    expect(list).toHaveBeenCalledTimes(2)
  })

  // A call-site border class would win the merge in Input and drop the field under 3:1.
  it('keeps the input border token on the label field', async () => {
    renderSection()
    fireEvent.click(await screen.findByTestId('persona-add'))
    const { className } = screen.getByTestId('persona-new-label')
    expect(className).toContain('border-input')
    expect(className).not.toContain('border-border')
  })
})

describe('PersonasSection rows', () => {
  beforeEach(() => bridge([persona]))

  it('lists the persona with a second add button and no import summary', async () => {
    renderSection()
    await screen.findByTestId('persona-row-p-1')
    expect(screen.queryByTestId('persona-import-summary')).toBeNull()
    expect(screen.getByTestId('persona-add')).toBeTruthy()
    expect(screen.queryByTestId('personas-empty')).toBeNull()
  })

  it('renames on blur with a trimmed label and skips an unchanged or blank one', async () => {
    renderSection()
    const input = (await screen.findByTestId('persona-label')) as HTMLInputElement
    fireEvent.change(input, { target: { value: ' Renamed ' } })
    fireEvent.blur(input)
    await waitFor(() => expect(update).toHaveBeenCalledWith({ id: 'p-1', label: 'Renamed' }))
    expect(input.value).toBe('Renamed')

    fireEvent.change(input, { target: { value: '   ' } })
    fireEvent.blur(input)
    await waitFor(() => expect(input.value).toBe('Research account'))
    fireEvent.blur(input)
    expect(update).toHaveBeenCalledTimes(1)
  })

  it('shows the trimmed label when the trimmed value is unchanged', async () => {
    renderSection()
    const input = (await screen.findByTestId('persona-label')) as HTMLInputElement
    fireEvent.change(input, { target: { value: '  Research account  ' } })
    fireEvent.blur(input)
    await waitFor(() => expect(input.value).toBe('Research account'))
    expect(update).not.toHaveBeenCalled()
  })

  it('imports through the bridge, and the Details list each store and the skipped lines', async () => {
    importCookies.mockResolvedValueOnce({
      accepted: 2,
      rejected: [
        { line: 4, reason: 'expired' },
        { line: 5, reason: 'unknown-same-site' },
        { line: 9, reason: 'rejected-by-session' },
        { line: 10, reason: 'expired' }
      ],
      importedAt: '2026-09-23T12:00:00.000Z',
      profiles: {
        state: 'seeded',
        stores: [{ ...SEEDED, accepted: 3, rejected: [] }]
      }
    })
    renderSection()
    await importFromFile()
    await waitFor(() => expect(importCookies).toHaveBeenCalledWith('p-1'))
    const summary = await screen.findByTestId('persona-import-summary')
    expect(summary.textContent).toBe(
      'Imported just now into the in-app session and the Google Chrome profile. ' +
        'The in-app session refused 1 of 3. Details'
    )
    expect(summary.getAttribute('data-tone')).toBe('attention')
    fireEvent.click(screen.getByTestId('persona-import-details'))
    const panel = await screen.findByTestId('persona-import-details-panel')
    expect(rowsOf(panel)).toEqual([
      ['Store', 'Accepted', 'Refused'],
      ['In-app session', '2', '1'],
      ['Google Chrome profile', '3', '0']
    ])
    expect(panel.textContent).toContain(
      '3 lines of the file skipped: 2 expired, 1 unknown SameSite.'
    )
  })

  it('shows the supported-format message on the row when the file is refused', async () => {
    // The shape the preload rejects with: a plain object, because the context
    // bridge strips `.code` from an Error (#1949).
    importCookies.mockRejectedValueOnce({
      message: 'Only a Netscape cookies.txt export ...',
      code: 'PERSONA_COOKIE_FILE_UNSUPPORTED'
    })
    renderSection()
    await importFromFile()
    const error = await screen.findByTestId('persona-import-error')
    expect(error.textContent).toBe('Only a Netscape cookies.txt export ...')

    await importFromFile()
    await waitFor(() => expect(screen.queryByTestId('persona-import-error')).toBeNull())
  })

  it('leaves any other import failure to the toast', async () => {
    // A refusal with another reason, in the shape the preload rejects with.
    importCookies.mockRejectedValueOnce({
      message: 'No persona with that id',
      code: 'PERSONA_NOT_FOUND'
    })
    renderSection()
    await importFromFile()
    await waitFor(() => expect(importCookies).toHaveBeenCalled())
    await waitFor(() => expect(importCookies.mock.results[0]?.type).toBe('return'))
    expect(screen.queryByTestId('persona-import-error')).toBeNull()
  })

  it('leaves the summary alone when the file dialog is cancelled', async () => {
    renderSection()
    await importFromFile()
    await waitFor(() => expect(importCookies).toHaveBeenCalled())
    await waitFor(() => expect(importCookies.mock.results[0]?.type).toBe('return'))
    expect(screen.queryByTestId('persona-import-summary')).toBeNull()
    expect((await cookieLine()).textContent).toBe(
      'No cookies yet. Import cookies to sign this Persona in.'
    )
  })

  it('confirms a delete, names the consequence, and deletes on confirm', async () => {
    renderSection()
    fireEvent.click(await screen.findByTestId('persona-delete'))
    const dialog = await screen.findByTestId('delete-persona-dialog')
    expect(dialog.textContent).toContain(
      'Its cookies and other browser data are cleared from this machine. Captures already made ' +
        'with it keep its name. This cannot be undone.'
    )
    expect(remove).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('delete-persona-confirm'))
    await waitFor(() => expect(remove).toHaveBeenCalledWith('p-1'))
    await waitFor(() => expect(screen.queryByTestId('delete-persona-dialog')).toBeNull())
  })

  it('cancel closes the delete dialog without deleting', async () => {
    renderSection()
    fireEvent.click(await screen.findByTestId('persona-delete'))
    await screen.findByTestId('delete-persona-dialog')
    fireEvent.click(screen.getByTestId('delete-persona-cancel'))
    await waitFor(() => expect(screen.queryByTestId('delete-persona-dialog')).toBeNull())
    expect(remove).not.toHaveBeenCalled()
  })

  it('keeps the dialog open when the delete fails', async () => {
    remove.mockRejectedValueOnce(new Error('partition busy'))
    renderSection()
    fireEvent.click(await screen.findByTestId('persona-delete'))
    await screen.findByTestId('delete-persona-dialog')
    fireEvent.click(screen.getByTestId('delete-persona-confirm'))
    await waitFor(() => expect(remove).toHaveBeenCalled())
    expect(screen.getByTestId('delete-persona-dialog')).toBeTruthy()
  })
})

// State 15 (`1q`, #1833): no delete of a Persona whose launched browser runs.
describe('PersonasSection delete while the Persona’s browser runs', () => {
  const launchedUnder = (id: string): LaunchedBrowserSummary => ({
    family: 'chrome',
    label: 'Google Chrome',
    caseId: 'case-1',
    connection: 'pipe',
    persona: { id, label: 'Research account' },
    version: '149.0.7827.55',
    extensionWarnings: [],
    sessionStartedAt: null,
    tabs: []
  })

  beforeEach(() => useAppStore.setState({ stopConfirmOpen: false }))

  it('refuses with the reason, offers to end the Capture Session, and deletes nothing', async () => {
    bridge([persona], true, { state: 'open', browser: launchedUnder('p-1') })
    renderSection()
    fireEvent.click(await screen.findByTestId('persona-delete'))
    const dialog = await screen.findByTestId('delete-persona-refused')
    expect(dialog.textContent).toBe(
      'Research account’s browser is open' +
        'End the Capture Session before deleting this Persona.' +
        'CancelEnd Capture Session…'
    )
    expect(screen.queryByTestId('delete-persona-confirm')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'End Capture Session…' }))
    await waitFor(() => expect(screen.queryByTestId('delete-persona-refused')).toBeNull())
    expect(useAppStore.getState().stopConfirmOpen).toBe(true)
    expect(remove).not.toHaveBeenCalled()
  })

  it.each([
    ['starting', { state: 'starting', browser: launchedUnder('p-1'), step: 'browser' }],
    ['closing', { state: 'closing', browser: launchedUnder('p-1') }]
  ] as const)('refuses while the browser is %s, with only Cancel', async (_state, status) => {
    bridge([persona], true, status)
    renderSection()
    fireEvent.click(await screen.findByTestId('persona-delete'))
    const dialog = await screen.findByTestId('delete-persona-refused')
    expect(screen.queryByRole('button', { name: 'End Capture Session…' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(dialog.isConnected).toBe(false))
    expect(remove).not.toHaveBeenCalled()
  })

  it('shows the refusal when main refuses a delete the status had not caught up with', async () => {
    bridge([persona])
    remove.mockRejectedValueOnce({
      message: "Research account's browser is open.",
      code: 'PERSONA_BROWSER_OPEN'
    })
    renderSection()
    fireEvent.click(await screen.findByTestId('persona-delete'))
    await screen.findByTestId('delete-persona-dialog')
    fireEvent.click(screen.getByTestId('delete-persona-confirm'))
    expect(await screen.findByTestId('delete-persona-refused')).toBeTruthy()
    expect(screen.queryByTestId('delete-persona-dialog')).toBeNull()
  })

  // The app's client: state 15 is the answer to main's refusal, so only another failure toasts.
  describe('with the app’s failure toast', () => {
    beforeEach(() => notifyError.mockReset())
    afterEach(() => appQueryClient.clear())

    it('shows state 15 and no toast when main refuses for the open browser', async () => {
      bridge([persona])
      remove.mockRejectedValueOnce({
        message: "Research account's browser is open.",
        code: 'PERSONA_BROWSER_OPEN'
      })
      renderSection(appQueryClient)
      fireEvent.click(await screen.findByTestId('persona-delete'))
      fireEvent.click(await screen.findByTestId('delete-persona-confirm'))
      expect(await screen.findByTestId('delete-persona-refused')).toBeTruthy()
      expect(notifyError).not.toHaveBeenCalled()
    })

    it('toasts any other failure and keeps the confirmation open', async () => {
      bridge([persona])
      const failure = new Error('The disk is full')
      remove.mockRejectedValueOnce(failure)
      renderSection(appQueryClient)
      fireEvent.click(await screen.findByTestId('persona-delete'))
      fireEvent.click(await screen.findByTestId('delete-persona-confirm'))
      await waitFor(() =>
        expect(notifyError).toHaveBeenCalledWith("Couldn't delete persona.", {
          code: 'mutation.failed',
          cause: failure
        })
      )
      expect(screen.getByTestId('delete-persona-dialog')).toBeTruthy()
      expect(screen.queryByTestId('delete-persona-refused')).toBeNull()
      expect(within(screen.getByTestId('delete-persona-dialog')).queryByRole('alert')).toBeNull()
    })

    // #2450: a browser left from an earlier run holds the profile.
    describe('while a leftover browser holds the profile', () => {
      const HELD_LINE = 'A browser is still using this Persona. Close it and try again.'
      const held = {
        message: "A browser still holds the Persona's browser profile (chrome)",
        code: 'PERSONA_PROFILE_IN_USE'
      }

      const confirmation = () => within(screen.getByTestId('delete-persona-dialog'))

      async function refusedOnce() {
        bridge([persona])
        remove.mockRejectedValueOnce(held)
        renderSection(appQueryClient)
        fireEvent.click(await screen.findByTestId('persona-delete'))
        fireEvent.click(await screen.findByTestId('delete-persona-confirm'))
        return confirmation().findByRole('alert')
      }

      it('says so in the open confirmation, announced, with no toast and no refetch', async () => {
        const line = await refusedOnce()
        expect(line.textContent).toBe(HELD_LINE)
        expect(screen.queryByTestId('delete-persona-refused')).toBeNull()
        expect(notifyError).not.toHaveBeenCalled()
        expect(list).toHaveBeenCalledTimes(1)
      })

      it('clears the line on a new attempt, and deletes once the browser has closed', async () => {
        await refusedOnce()
        let settle: (deleted: boolean) => void = () => {}
        remove.mockImplementationOnce(() => new Promise<boolean>((resolve) => (settle = resolve)))
        fireEvent.click(screen.getByTestId('delete-persona-confirm'))
        await waitFor(() => expect(confirmation().queryByRole('alert')).toBeNull())

        settle(true)
        await waitFor(() => expect(screen.queryByTestId('delete-persona-dialog')).toBeNull())
        expect(remove).toHaveBeenCalledTimes(2)
        await waitFor(() => expect(list).toHaveBeenCalledTimes(2))
        expect(notifyError).not.toHaveBeenCalled()
      })

      it('leaves another failure of the second attempt to the notice alone', async () => {
        await refusedOnce()
        remove.mockRejectedValueOnce(new Error('The disk is full'))
        fireEvent.click(screen.getByTestId('delete-persona-confirm'))
        await waitFor(() => expect(notifyError).toHaveBeenCalledTimes(1))
        expect(confirmation().queryByRole('alert')).toBeNull()
      })
    })

    it('closes and refetches the list once the delete is done', async () => {
      bridge([persona])
      renderSection(appQueryClient)
      fireEvent.click(await screen.findByTestId('persona-delete'))
      await waitFor(() => expect(list).toHaveBeenCalledTimes(1))
      fireEvent.click(await screen.findByTestId('delete-persona-confirm'))
      await waitFor(() => expect(screen.queryByTestId('delete-persona-dialog')).toBeNull())
      expect(remove).toHaveBeenCalledWith('p-1')
      await waitFor(() => expect(list).toHaveBeenCalledTimes(2))
      expect(notifyError).not.toHaveBeenCalled()
    })
  })

  it.each([
    ['another Persona', { state: 'open', browser: launchedUnder('p-2') }],
    ['the browser has closed', { state: 'closed', browser: launchedUnder('p-1') }]
  ] as const)('confirms the delete as usual when %s', async (_case, status) => {
    bridge([persona], true, status)
    renderSection()
    fireEvent.click(await screen.findByTestId('persona-delete'))
    await screen.findByTestId('delete-persona-dialog')
    fireEvent.click(screen.getByTestId('delete-persona-confirm'))
    await waitFor(() => expect(remove).toHaveBeenCalledWith('p-1'))
  })
})

// #2382: each row shows what the Persona's session holds, read through
// `persona:describe`, and points at "Import cookies" when it holds nothing or
// its earliest expiry is within seven days of the injected clock.
describe('PersonasSection cookie count and expiry', () => {
  const imported = (agoMs: number): Persona => ({
    ...persona,
    lastImportAt: new Date(NOW_MS - agoMs).toISOString(),
    lastImportCount: 3
  })
  const HOUR_MS = 3_600_000

  function holds(summary: PersonaCookieSummary) {
    describePersona.mockResolvedValue(summary)
  }

  it('asks main to describe each persona by id', async () => {
    bridge([persona, { ...persona, id: 'p-2', label: 'Second' }])
    renderSection()
    await waitFor(() => expect(describePersona).toHaveBeenCalledTimes(2))
    expect(describePersona.mock.calls.map(([id]) => id).sort()).toEqual(['p-1', 'p-2'])
  })

  it('shows zero and the hint for a persona that has never imported', async () => {
    bridge([persona])
    renderSection()
    const line = await cookieLine()
    expect(line.textContent).toBe('No cookies yet. Import cookies to sign this Persona in.')
    expect(line.getAttribute('data-state')).toBe('hint')
    const importButton = screen.getByTestId('persona-import')
    expect(importButton.getAttribute('aria-describedby')).toBe(line.id)
    expect(importButton.className).not.toContain('ring-accent')
  })

  // An empty session with an import on record must not read as never imported.
  it('names the last import when a persona that imported holds no cookies', async () => {
    bridge([imported(3 * 24 * HOUR_MS)])
    renderSection()
    const line = await cookieLine()
    expect(line.textContent).toBe('No cookies now. Import cookies again.')
    expect(line.getAttribute('data-state')).toBe('hint')
    expect(screen.getByTestId('persona-last-import').textContent).toBe(
      'Imported 3 cookies 3 days ago.'
    )
    const importButton = screen.getByTestId('persona-import')
    expect(importButton.getAttribute('aria-describedby')).toBe(line.id)
    expect(importButton.className).not.toContain('ring-accent')
  })

  it('shows the count and the earliest expiry after the fixture import', async () => {
    bridge([persona])
    renderSection()
    expect((await cookieLine()).getAttribute('data-state')).toBe('hint')

    // What main reports once tests/fixtures/cookies/cookie-editor.json is in
    // the session (personaSessions.test.ts).
    holds({ count: 3, earliestExpiry: 4102444800 })
    list.mockResolvedValue([imported(0)])
    importCookies.mockResolvedValueOnce({
      accepted: 3,
      rejected: [],
      importedAt: new Date(NOW_MS).toISOString(),
      profiles: NO_BROWSER
    })
    await importFromFile()

    await waitFor(() =>
      expect(screen.getByTestId('persona-cookies').textContent).toBe(
        '3 cookies · earliest expiry 1 Jan 2100'
      )
    )
    expect(screen.getByTestId('persona-cookies').getAttribute('data-state')).toBe('held')
    expect(screen.getByTestId('persona-import-summary').textContent).toBe(
      'Imported just now into the in-app session. No browser profile was filled, because no ' +
        'supported browser is set up. A later import fills it.'
    )
    // The line from this import stands in for the recorded one.
    expect(screen.queryByTestId('persona-last-import')).toBeNull()
  })

  it('shows no hint while the earliest expiry is more than seven days away', async () => {
    bridge([imported(3 * 24 * HOUR_MS)])
    holds({ count: 14, earliestExpiry: NOW_S + 7 * DAY_S + 1 })
    renderSection()
    const line = await cookieLine()
    expect(line.textContent).toBe('14 cookies · earliest expiry 8 Dec 2026')
    expect(line.getAttribute('data-state')).toBe('held')
    const importButton = screen.getByTestId('persona-import')
    expect(importButton.hasAttribute('aria-describedby')).toBe(false)
    expect(importButton.className).not.toContain('ring-accent')
  })

  it('shows the hint and marks the import button when the expiry is within seven days', async () => {
    bridge([imported(3 * 24 * HOUR_MS)])
    holds({ count: 14, earliestExpiry: NOW_S + 3 * DAY_S + 3600 })
    renderSection()
    const line = await cookieLine()
    expect(line.textContent).toBe(
      '14 cookies · earliest expiry in 3 days, 4 Dec 2026. Import cookies again before then.'
    )
    expect(line.getAttribute('data-state')).toBe('hint')
    const importButton = screen.getByTestId('persona-import')
    expect(importButton.getAttribute('aria-describedby')).toBe(line.id)
    expect(importButton.className).toContain('ring-accent')
    expect(screen.getByTestId('persona-last-import').textContent).toBe(
      'Imported 3 cookies 3 days ago.'
    )
  })

  const expiring: Array<[string, number, string]> = [
    [
      'exactly seven days',
      7 * DAY_S,
      '2 cookies · earliest expiry in 7 days, 8 Dec 2026. Import cookies again before then.'
    ],
    [
      'one day',
      DAY_S,
      '2 cookies · earliest expiry in 1 day, 2 Dec 2026. Import cookies again before then.'
    ],
    [
      'under a day',
      3600,
      '2 cookies · earliest expiry in less than a day, 1 Dec 2026. Import cookies again before then.'
    ],
    ['this second', 0, '2 cookies · earliest expiry passed, 1 Dec 2026. Import cookies again.'],
    ['already past', -3600, '2 cookies · earliest expiry passed, 1 Dec 2026. Import cookies again.']
  ]
  it.each(expiring)('words an expiry of %s', async (_name, offset, text) => {
    bridge([persona])
    holds({ count: 2, earliestExpiry: NOW_S + offset })
    renderSection()
    const line = await cookieLine()
    expect(line.textContent).toBe(text)
    expect(line.getAttribute('data-state')).toBe('hint')
  })

  it('counts cookies with no expiry date and shows no hint for them', async () => {
    bridge([imported(HOUR_MS)])
    holds({ count: 6, earliestExpiry: null })
    renderSection()
    const line = await cookieLine()
    expect(line.textContent).toBe('6 cookies, none with an expiry date')
    expect(line.getAttribute('data-state')).toBe('held')
    expect(screen.getByTestId('persona-last-import').textContent).toBe(
      'Imported 3 cookies 1 hour ago.'
    )
  })

  it('words one cookie in the singular and an old import by its date', async () => {
    bridge([{ ...persona, lastImportAt: '2026-03-12T09:30:00.000Z', lastImportCount: 1 }])
    holds({ count: 1, earliestExpiry: null })
    renderSection()
    expect((await cookieLine()).textContent).toBe('1 cookie, with no expiry date')
    // #1833, frame B: the row keeps no store counts, so a new render shows the recorded line.
    expect(screen.getByTestId('persona-last-import').textContent).toBe(
      'Imported 1 cookie on 12 Mar 2026.'
    )
    expect(screen.queryByTestId('persona-import-summary')).toBeNull()
  })

  it('leaves the import time out when the row records none', async () => {
    bridge([persona])
    holds({ count: 1, earliestExpiry: 4102444800 })
    renderSection()
    expect((await cookieLine()).textContent).toBe('1 cookie · earliest expiry 1 Jan 2100')
  })

  it('shows a placeholder while the count is loading', async () => {
    bridge([persona])
    describePersona.mockImplementation(() => new Promise(() => undefined))
    renderSection()
    const line = await screen.findByTestId('persona-cookies')
    expect(line.getAttribute('data-state')).toBe('loading')
    expect(line.textContent).toBe('Reading this Persona’s cookies')
    expect(screen.getByTestId('persona-import').hasAttribute('aria-describedby')).toBe(false)
  })

  it('says so when the cookies cannot be read', async () => {
    bridge([persona])
    describePersona.mockRejectedValue(new Error('store locked'))
    renderSection()
    const line = await cookieLine()
    expect(line.getAttribute('data-state')).toBe('unreadable')
    expect(line.getAttribute('role')).toBe('alert')
    expect(line.textContent).toBe('Could not read this Persona’s cookies.')
  })

  it('shows a failed re-read as unreadable, not the earlier count', async () => {
    bridge([persona])
    holds({ count: 3, earliestExpiry: 4102444800 })
    renderSection()
    expect((await cookieLine()).getAttribute('data-state')).toBe('held')

    describePersona.mockRejectedValue(new Error('store locked'))
    importCookies.mockResolvedValueOnce({
      accepted: 1,
      rejected: [],
      importedAt: new Date(NOW_MS).toISOString(),
      profiles: NO_BROWSER
    })
    await importFromFile()
    await waitFor(() =>
      expect(screen.getByTestId('persona-cookies').getAttribute('data-state')).toBe('unreadable')
    )
  })
})

// With no injected clock the section reads the time itself, once a minute.
describe('PersonasSection clock while Settings stays open', () => {
  beforeEach(() => {
    // Timeouts stay real so waitFor can poll.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    vi.setSystemTime(NOW_MS)
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('moves the import time and the seven-day boundary as time passes', async () => {
    bridge([{ ...persona, lastImportAt: new Date(NOW_MS).toISOString(), lastImportCount: 14 }])
    describePersona.mockResolvedValue({ count: 14, earliestExpiry: NOW_S + 7 * DAY_S + 90 })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <PersonasSection />
      </QueryClientProvider>
    )
    const line = await cookieLine()
    const recorded = screen.getByTestId('persona-last-import')
    expect(line.textContent).toBe('14 cookies · earliest expiry 8 Dec 2026')
    expect(recorded.textContent).toBe('Imported 14 cookies just now.')

    act(() => {
      vi.advanceTimersByTime(60_000)
    })
    expect(recorded.textContent).toBe('Imported 14 cookies 1 minute ago.')
    expect(line.getAttribute('data-state')).toBe('held')

    act(() => {
      vi.advanceTimersByTime(60_000)
    })
    expect(line.textContent).toBe(
      '14 cookies · earliest expiry in 6 days, 8 Dec 2026. Import cookies again before then.'
    )
    expect(line.getAttribute('data-state')).toBe('hint')
  })
})

describe('PersonasSection cookie warning and the #414 acknowledgement', () => {
  beforeEach(() => bridge([persona], false))

  it('shows the warning and blocks import until acknowledged', async () => {
    renderSection()
    await screen.findByTestId('persona-unprotected-warning')
    const importButton = (await screen.findByTestId('persona-import')) as HTMLButtonElement
    await waitFor(() => expect(importButton.disabled).toBe(true))
    fireEvent.click(screen.getByTestId('persona-unprotected-acknowledge'))
    await waitFor(() => expect(importButton.disabled).toBe(false))
    await importFromFile()
    await waitFor(() => expect(importCookies).toHaveBeenCalledWith('p-1'))
  })

  // The build leaves cookie encryption off, so the store is unencrypted
  // whatever the credential store reports (persona cookies at-rest
  // assessment, 2026-10-11); the text must not tie protection to it.
  it('says imported cookies are unencrypted without crediting the credential store', async () => {
    renderSection()
    const warning = (await screen.findByTestId('persona-unprotected-warning')).textContent
    expect(warning).toMatch(/^Imported cookies are stored unencrypted on disk, readable by/)
    expect(warning).toMatch(/anything that can read this user’s files\./)
    expect(warning).not.toMatch(/credential store|protected|operating system/i)
  })

  it('blocks import while the storage state is unknown, warning without acknowledgement', async () => {
    storageState.mockImplementation(() => new Promise(() => undefined))
    renderSection()
    const importButton = (await screen.findByTestId('persona-import')) as HTMLButtonElement
    expect(importButton.disabled).toBe(true)
    expect(screen.getByTestId('persona-unprotected-warning')).toBeTruthy()
    expect(screen.queryByTestId('persona-unprotected-acknowledge')).toBeNull()
  })

  it('keeps import blocked when the storage state cannot be read', async () => {
    storageState.mockRejectedValue(new Error('ipc down'))
    renderSection()
    const importButton = (await screen.findByTestId('persona-import')) as HTMLButtonElement
    await waitFor(() => expect(storageState).toHaveBeenCalled())
    await new Promise((r) => setTimeout(r, 0))
    expect(importButton.disabled).toBe(true)
    fireEvent.click(importButton)
    expect(screen.queryByRole('menu')).toBeNull()
    expect(importCookies).not.toHaveBeenCalled()
  })

  // Ruling 10 of 2026-11-05: the cookies are unencrypted on every machine, so a
  // machine where safeStorage reports a key shows the warning too. Only the
  // acknowledgement still depends on the key.
  it('shows the warning without the acknowledgement when safeStorage reports a key', async () => {
    bridge([persona], true)
    renderSection()
    await enabledImportButton()
    expect(screen.getByTestId('persona-unprotected-warning').textContent).toMatch(
      /^Imported cookies are stored unencrypted on disk/
    )
    expect(screen.queryByTestId('persona-unprotected-acknowledge')).toBeNull()
  })
})

// #1833, frame C and accepted answer 3: the two limits, once, under the warning.
describe('PersonasSection launched-browser limits', () => {
  it('states both limits under the warning, in the drawing’s wording', async () => {
    renderSection()
    const limits = await screen.findByTestId('persona-launched-limits')
    expect(limits.textContent).toBe(
      'In a launched browser' +
        'A cookie with no expiry date may be gone once the launched browser closes.' +
        'Signing in by hand in a launched browser does not carry over to background Captures.'
    )
  })
})

// #1833, frame B, under the ruling of 2026-12-09: the warning follows safeStorage alone.
describe('PersonasSection fixed-key warning', () => {
  const option = (
    family: LaunchedBrowserOption['family'],
    label: string,
    executablePath: string,
    chosen = false
  ): LaunchedBrowserOption => ({ family, label, executablePath, chosen, lastVersion: null })
  const CHROME = option('chrome', 'Google Chrome', '/opt/google/chrome/chrome')
  const harbor: Persona = { ...persona, label: 'Harbor Desk' }

  async function warning(): Promise<HTMLElement> {
    await cookieLine()
    return screen.findByTestId('persona-fixed-key')
  }

  it('shows alone under the cookie line when safeStorage reports no key', async () => {
    bridge([harbor], false, { state: 'none' }, [CHROME])
    describePersona.mockResolvedValue({ count: 14, earliestExpiry: 1_804_809_600 })
    renderSection()
    await waitFor(async () =>
      expect((await warning()).textContent).toBe(
        'Birdbrain could not use a system keyring, so another program running as you may be able to ' +
          "read the cookies in Harbor Desk's Google Chrome profile."
      )
    )
    expect((await cookieLine()).getAttribute('data-state')).toBe('held')
  })

  it('shows beside the expiry hint', async () => {
    bridge([harbor], false, { state: 'none' }, [CHROME])
    describePersona.mockResolvedValue({ count: 14, earliestExpiry: NOW_S + 3 * DAY_S + 3600 })
    renderSection()
    expect((await cookieLine()).getAttribute('data-state')).toBe('hint')
    expect((await warning()).textContent).toMatch(/^Birdbrain could not use a system keyring/)
  })

  it('shows nowhere when safeStorage reports a key', async () => {
    bridge([harbor], true, { state: 'none' }, [CHROME])
    renderSection()
    await cookieLine()
    await enabledImportButton()
    expect(screen.queryByTestId('persona-fixed-key')).toBeNull()
  })

  it('names one profile per family, the chosen executable for its family', async () => {
    bridge([harbor], false, { state: 'none' }, [
      CHROME,
      option('brave', 'Brave', '/opt/brave.com/brave/brave'),
      option('brave', 'Brave Origin', '/opt/brave.com/brave-origin/brave', true),
      option('chromium', 'Chromium', '/usr/lib/chromium/chromium')
    ])
    renderSection()
    await waitFor(async () =>
      expect((await warning()).textContent).toBe(
        'Birdbrain could not use a system keyring, so another program running as you may be able to ' +
          "read the cookies in Harbor Desk's Google Chrome, Brave Origin and Chromium profiles."
      )
    )
  })

  it.each([
    ['no browser is found', { state: 'none' } as const, []],
    [
      'the platform offers no launched browser',
      { state: 'none', launchUnavailable: 'Not on macOS yet.' } as const,
      [CHROME]
    ]
  ])('names the launched browser profile when %s', async (_case, status, browsers) => {
    bridge([harbor], false, status, browsers)
    renderSection()
    await waitFor(async () =>
      expect((await warning()).textContent).toBe(
        'Birdbrain could not use a system keyring, so another program running as you may be able to ' +
          "read the cookies in Harbor Desk's launched browser profile."
      )
    )
  })
})

// #1833, frame A: one line for the stores an import filled, with the counts behind Details.
describe('PersonasSection import result', () => {
  const EDGE_LIKE = { ...SEEDED, family: 'chromium' as const, label: 'Chromium' }
  const BRAVE = { ...SEEDED, family: 'brave' as const, label: 'Brave' }
  const result = (profiles: PersonaProfilesResult, accepted = 14): PersonaImportResult => ({
    accepted,
    rejected: [],
    importedAt: new Date(NOW_MS).toISOString(),
    profiles
  })

  async function summaryAfter(imported: PersonaImportResult): Promise<HTMLElement> {
    bridge([persona])
    importCookies.mockResolvedValueOnce(imported)
    renderSection()
    await importFromFile()
    return screen.findByTestId('persona-import-summary')
  }

  it('names the one browser profile it filled, with no Details', async () => {
    const summary = await summaryAfter(result({ state: 'seeded', stores: [SEEDED] }))
    expect(summary.textContent).toBe(
      'Imported just now into the in-app session and the Google Chrome profile.'
    )
    expect(summary.getAttribute('data-tone')).toBe('plain')
    expect(screen.queryByTestId('persona-import-details')).toBeNull()
  })

  it('counts several browser profiles, and the Details list every store', async () => {
    const summary = await summaryAfter(
      result({ state: 'seeded', stores: [SEEDED, EDGE_LIKE, BRAVE] })
    )
    expect(summary.textContent).toBe(
      'Imported just now into the in-app session and 3 browser profiles. Details'
    )
    expect(summary.getAttribute('data-tone')).toBe('plain')
    fireEvent.click(screen.getByTestId('persona-import-details'))
    const panel = await screen.findByTestId('persona-import-details-panel')
    expect(panel.textContent).toMatch(/^Last import · just now/)
    expect(rowsOf(panel)).toEqual([
      ['Store', 'Accepted', 'Refused'],
      ['In-app session', '14', '0'],
      ['Google Chrome profile', '14', '0'],
      ['Chromium profile', '14', '0'],
      ['Brave profile', '14', '0']
    ])
  })

  it('names a store that refused some cookies', async () => {
    const refusing = {
      ...EDGE_LIKE,
      accepted: 12,
      rejected: [
        { line: 3, reason: 'rejected-by-session' as const },
        { line: 8, reason: 'rejected-by-session' as const }
      ]
    }
    const summary = await summaryAfter(
      result({ state: 'seeded', stores: [SEEDED, refusing, BRAVE] })
    )
    expect(summary.textContent).toBe(
      'Imported just now into the in-app session and 3 browser profiles. ' +
        'The Chromium profile refused 2 of 14. Details'
    )
    expect(summary.getAttribute('data-tone')).toBe('attention')
  })

  it('names a store that could not be filled, and the stores that were', async () => {
    const failed = {
      family: 'chromium' as const,
      label: 'Chromium',
      state: 'failed' as const,
      message: 'Chromium could not be started: spawn EACCES'
    }
    const summary = await summaryAfter(result({ state: 'seeded', stores: [SEEDED, failed, BRAVE] }))
    expect(summary.textContent).toBe(
      'The Chromium profile could not be filled. The in-app session, Google Chrome and Brave ' +
        'were. Details'
    )
    expect(summary.getAttribute('data-tone')).toBe('failed')
    fireEvent.click(screen.getByTestId('persona-import-details'))
    const panel = await screen.findByTestId('persona-import-details-panel')
    expect(rowsOf(panel).slice(1)).toEqual([
      ['In-app session', '14', '0'],
      ['Google Chrome profile', '14', '0'],
      ['Brave profile', '14', '0']
    ])
    expect(panel.textContent).toContain(
      'Chromium profile: Chromium could not be started: spawn EACCES'
    )
  })

  it('words two failed stores and the in-app session alone', async () => {
    const failed = (label: string) => ({
      family: 'chrome' as const,
      label,
      state: 'failed' as const,
      message: 'Birdbrain stopped filling browser profiles.'
    })
    const summary = await summaryAfter(
      result({ state: 'seeded', stores: [failed('Google Chrome'), failed('Brave')] })
    )
    expect(summary.textContent).toBe(
      'The Google Chrome and Brave profiles could not be filled. The in-app session was. Details'
    )
  })

  it.each([
    [
      'no supported browser is set up',
      NO_BROWSER,
      'Imported just now into the in-app session. No browser profile was filled, because no ' +
        'supported browser is set up. A later import fills it.',
      'plain'
    ],
    [
      'another launched browser is open',
      { state: 'not-seeded', reason: 'browser-running' } as const,
      'Imported just now into the in-app session only. Browser profiles were not filled while ' +
        'another launched browser is open. Import again after it closes.',
      'attention'
    ],
    [
      'no seeding launch could start',
      {
        state: 'not-seeded',
        reason: 'not-started',
        message: 'The launched browser is not available on macOS yet.'
      } as const,
      'Imported just now into the in-app session only. Browser profiles were not filled. ' +
        'The launched browser is not available on macOS yet.',
      'attention'
    ]
  ])('says so when %s', async (_case, profiles, text, tone) => {
    const summary = await summaryAfter(result(profiles))
    expect(summary.textContent).toBe(text)
    expect(summary.getAttribute('data-tone')).toBe(tone)
    expect(screen.queryByTestId('persona-import-details')).toBeNull()
  })

  it('words an import that loaded no cookie as such, with what it skipped', async () => {
    const summary = await summaryAfter({
      ...result({ state: 'not-seeded', reason: 'no-cookies' }, 0),
      rejected: [
        { line: 2, reason: 'expired' },
        { line: 3, reason: 'expired' },
        { line: 4, reason: 'malformed' }
      ]
    })
    expect(summary.textContent).toBe(
      'Imported 0 cookies just now, 3 skipped (2 expired, 1 malformed). No browser profile was ' +
        'filled.'
    )
    expect(summary.getAttribute('data-tone')).toBe('attention')
    expect(screen.queryByTestId('persona-import-details')).toBeNull()
  })

  it('says what it fills while the import runs, and holds the delete', async () => {
    bridge([persona], true, { state: 'none' }, [
      {
        family: 'chrome',
        label: 'Google Chrome',
        executablePath: '/opt/google/chrome/chrome',
        chosen: false,
        lastVersion: null
      },
      {
        family: 'brave',
        label: 'Brave',
        executablePath: '/opt/brave.com/brave/brave',
        chosen: false,
        lastVersion: null
      }
    ])
    let finish: (value: PersonaImportResult) => void = () => {}
    importCookies.mockImplementationOnce(
      () => new Promise<PersonaImportResult>((resolve) => (finish = resolve))
    )
    renderSection()
    await waitFor(() => expect(screen.queryByTestId('persona-row-p-1')).not.toBeNull())
    await importFromFile()
    const progress = await screen.findByTestId('persona-import-progress')
    await waitFor(() =>
      expect(progress.textContent).toBe(
        'Filling the in-app session, then the Google Chrome and Brave profiles. Each browser ' +
          'starts with no window.'
      )
    )
    expect(screen.getByTestId('persona-import').textContent).toBe('Importing')
    expect((screen.getByTestId('persona-delete') as HTMLButtonElement).disabled).toBe(true)

    await act(async () => finish(result(NO_BROWSER)))
    await screen.findByTestId('persona-import-summary')
    expect(screen.queryByTestId('persona-import-progress')).toBeNull()
    expect((screen.getByTestId('persona-delete') as HTMLButtonElement).disabled).toBe(false)
  })

  it.each([
    [[], 'Filling the in-app session.'],
    [
      [
        {
          family: 'chrome' as const,
          label: 'Google Chrome',
          executablePath: '/opt/google/chrome/chrome',
          chosen: false,
          lastVersion: null
        }
      ],
      'Filling the in-app session, then the Google Chrome profile. The browser starts with no ' +
        'window.'
    ]
  ])('words the running import for %j', async (browsers, text) => {
    bridge([persona], true, { state: 'none' }, browsers)
    importCookies.mockImplementationOnce(() => new Promise(() => undefined))
    renderSection()
    await waitFor(() => expect(screen.queryByTestId('persona-row-p-1')).not.toBeNull())
    await importFromFile()
    await waitFor(async () =>
      expect((await screen.findByTestId('persona-import-progress')).textContent).toBe(text)
    )
  })

  describe('with the app’s failure toast', () => {
    beforeEach(() => notifyError.mockReset())
    afterEach(() => appQueryClient.clear())

    it("shows the refusal on the row, and no toast, while the Persona's browser is open", async () => {
      bridge([persona])
      importCookies.mockRejectedValueOnce({
        message:
          "Not imported. Research account's launched browser is open. Close it and import again. " +
          'Nothing changed.',
        code: 'PERSONA_BROWSER_OPEN'
      })
      renderSection(appQueryClient)
      await importFromFile()
      const refusal = await screen.findByTestId('persona-import-error')
      expect(refusal.textContent).toBe(
        "Not imported. Research account's launched browser is open. Close it and import again. " +
          'Nothing changed.'
      )
      expect(refusal.querySelector('svg')).not.toBeNull()
      expect(screen.queryByTestId('persona-import-summary')).toBeNull()
      expect(notifyError).not.toHaveBeenCalled()
    })
  })
})

describe('PersonasSection sign-ins kept from removed Personas (#2637)', () => {
  const DATED: KeptSignIn = { personaId: 'gone-1', lastUsedAt: '2026-11-12T23:30:00.000Z' }
  const UNDATED: KeptSignIn = { personaId: 'gone-2', lastUsedAt: null }
  const ENTRY = 'Sign-in kept from a removed Persona'

  const rows = () => screen.queryAllByTestId(/^kept-sign-in-gone-/)
  const dialog = () => within(screen.getByTestId('clear-kept-sign-in-dialog'))

  async function openDialog(client?: QueryClient) {
    renderSection(client)
    const row = await screen.findByTestId('kept-sign-in-gone-1')
    fireEvent.click(within(row).getByRole('button', { name: 'Clear' }))
    await screen.findByTestId('clear-kept-sign-in-dialog')
  }

  it('lists each one with its last-used date and a Clear button', async () => {
    keptSignIns.mockResolvedValue([DATED, UNDATED])
    renderSection()
    await screen.findByTestId('kept-sign-in-gone-1')
    expect(rows().map((row) => [...row.querySelectorAll('p')].map((p) => p.textContent))).toEqual([
      [ENTRY, 'Last used 12 Nov 2026.'],
      [ENTRY, 'Its last use could not be read.']
    ])
    const [first, second] = rows().map((row) => within(row).getByRole('button', { name: 'Clear' }))
    // Two entries read alike, so each button is described by its own entry's date.
    const described = (button: HTMLElement) =>
      document.getElementById(button.getAttribute('aria-describedby') ?? '')?.textContent
    expect(described(first)).toBe('Last used 12 Nov 2026.')
    expect(described(second)).toBe('Its last use could not be read.')
  })

  it('shows nothing new when there is none', async () => {
    renderSection()
    await screen.findByTestId('personas-empty')
    await waitFor(() => expect(keptSignIns).toHaveBeenCalledTimes(1))
    expect(screen.queryByTestId('kept-sign-ins')).toBeNull()
    expect(screen.queryByTestId('kept-sign-ins-unreadable')).toBeNull()
  })

  it('says so when they cannot be listed', async () => {
    keptSignIns.mockRejectedValue(new Error('EACCES'))
    renderSection()
    expect((await screen.findByTestId('kept-sign-ins-unreadable')).textContent).toBe(
      'Could not check for sign-ins kept from removed Personas.'
    )
  })

  it('asks first, says what a clear gives up, and changes nothing on Cancel', async () => {
    keptSignIns.mockResolvedValue([DATED])
    await openDialog()
    expect(
      dialog().getByText(/restoring a newer database will no longer bring the sign-in back/i)
    ).toBeTruthy()
    fireEvent.click(dialog().getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByTestId('clear-kept-sign-in-dialog')).toBeNull())
    expect(clearKeptSignIn).not.toHaveBeenCalled()
  })

  describe('with the app’s failure toast', () => {
    beforeEach(() => notifyError.mockReset())
    afterEach(() => appQueryClient.clear())

    it('clears the one confirmed, closes and drops its entry', async () => {
      keptSignIns.mockResolvedValueOnce([DATED, UNDATED]).mockResolvedValue([UNDATED])
      await openDialog(appQueryClient)
      fireEvent.click(screen.getByTestId('clear-kept-sign-in-confirm'))
      await waitFor(() => expect(screen.queryByTestId('clear-kept-sign-in-dialog')).toBeNull())
      expect(clearKeptSignIn).toHaveBeenCalledWith('gone-1')
      await waitFor(() => expect(screen.queryByTestId('kept-sign-in-gone-1')).toBeNull())
      expect(screen.getByTestId('kept-sign-in-gone-2')).toBeTruthy()
      expect(notifyError).not.toHaveBeenCalled()
    })

    it.each(['PERSONA_PROFILE_IN_USE', 'PERSONA_BROWSER_OPEN'])(
      'says in the confirmation that a browser still uses it on %s, with no toast',
      async (code) => {
        keptSignIns.mockResolvedValue([DATED])
        clearKeptSignIn.mockRejectedValueOnce({ message: 'held', code })
        await openDialog(appQueryClient)
        fireEvent.click(screen.getByTestId('clear-kept-sign-in-confirm'))
        expect((await dialog().findByRole('alert')).textContent).toBe(
          'A browser is still using this sign-in. Close it and try again.'
        )
        expect(screen.getByTestId('kept-sign-in-gone-1')).toBeTruthy()
        expect(notifyError).not.toHaveBeenCalled()

        fireEvent.click(screen.getByTestId('clear-kept-sign-in-confirm'))
        await waitFor(() => expect(screen.queryByTestId('clear-kept-sign-in-dialog')).toBeNull())
        expect(clearKeptSignIn).toHaveBeenCalledTimes(2)
      }
    )

    it('toasts any other failure, and keeps the confirmation and the entry', async () => {
      keptSignIns.mockResolvedValue([DATED])
      const failure = new Error('EBUSY')
      clearKeptSignIn.mockRejectedValueOnce(failure)
      await openDialog(appQueryClient)
      fireEvent.click(screen.getByTestId('clear-kept-sign-in-confirm'))
      await waitFor(() =>
        expect(notifyError).toHaveBeenCalledWith("Couldn't clear the kept sign-in.", {
          code: 'mutation.failed',
          cause: failure
        })
      )
      expect(dialog().queryByRole('alert')).toBeNull()
      expect(screen.getByTestId('kept-sign-in-gone-1')).toBeTruthy()
      // Part of it may be gone, so the list is read again.
      await waitFor(() => expect(keptSignIns).toHaveBeenCalledTimes(2))
    })
  })
})
