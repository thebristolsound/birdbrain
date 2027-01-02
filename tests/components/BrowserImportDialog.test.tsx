// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type {
  BrowserImportProfile,
  BrowserImportSite,
  Persona,
  PersonaBrowserImportResult
} from '@shared/types'
import { PersonasSection } from '@renderer/components/settings/PersonasSection'
import { fakeBridge } from '../renderer/fakeBridge'

vi.mock('@renderer/lib/notify', () => ({ notify: { error: vi.fn() } }))

// Import cookies → From a browser… on a Persona's row (#2948), from the menu to the row's summary.

const persona: Persona = {
  id: 'p-1',
  label: 'Ada',
  notes: '',
  createdAt: '2026-09-20T10:00:00.000Z',
  lastImportAt: null,
  lastImportCount: null
}
const OTHER: Persona = { ...persona, id: 'p-2', label: 'Grace' }
const MAIN: BrowserImportProfile = {
  id: 'f1',
  browser: 'firefox',
  label: 'Firefox',
  name: 'default-release'
}
const WORK: BrowserImportProfile = { id: 'f2', browser: 'firefox', label: 'Firefox', name: 'Work' }
const SITES: BrowserImportSite[] = [
  { site: 'example.com', cookies: 3 },
  { site: 'example.net', cookies: 1 },
  { site: 'forum.test', cookies: 2 }
]
const DONE: PersonaBrowserImportResult = {
  accepted: 4,
  rejected: [],
  importedAt: '2026-12-01T12:00:00.000Z',
  profiles: { state: 'not-seeded', reason: 'no-browser' },
  isolated: 0,
  undecryptable: 0
}

const refusal = (code: string, message: string) => Object.assign(new Error(message), { code })
const BROWSER_OPEN = refusal('SOURCE_BROWSER_RUNNING', 'from main')

let browserProfiles: ReturnType<typeof vi.fn>
let browserSites: ReturnType<typeof vi.fn>
let importFromBrowser: ReturnType<typeof vi.fn>
let importFile: ReturnType<typeof vi.fn>
let encryptionAvailable: boolean
let personas: Persona[]
let queryClient: QueryClient

beforeEach(() => {
  encryptionAvailable = true
  personas = [persona]
  browserProfiles = vi.fn(async () => [MAIN])
  browserSites = vi.fn(async () => SITES)
  importFromBrowser = vi.fn(async () => DONE)
  importFile = vi.fn(async () => null)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function renderSection() {
  fakeBridge({
    persona: {
      list: vi.fn(async () => personas),
      storageState: vi.fn(async () => ({ encryptionAvailable })),
      describe: vi.fn(async () => ({ count: 0, earliestExpiry: null })),
      keptSignIns: vi.fn(async () => []),
      import: importFile,
      browserProfiles,
      browserSites,
      importFromBrowser
    },
    launchedBrowser: {
      status: vi.fn(async () => ({ state: 'none' })),
      list: vi.fn(async () => [])
    }
  })
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={queryClient}>
      <PersonasSection nowMs={Date.UTC(2026, 11, 1, 12)} />
    </QueryClientProvider>
  )
}

async function openMenu() {
  const button = (await screen.findByTestId('persona-import')) as HTMLButtonElement
  await waitFor(() => expect(button.disabled).toBe(false))
  fireEvent.click(button)
}

async function openDialog() {
  renderSection()
  await openMenu()
  fireEvent.click(screen.getByRole('menuitem', { name: 'From a browser…' }))
  return screen.findByRole('dialog', { name: 'Import sign-ins into Ada' })
}

const site = (name: string) =>
  screen.findByRole('checkbox', { name: new RegExp(`^${name}`) }) as Promise<HTMLInputElement>
const submit = () => screen.getByTestId('browser-import-submit') as HTMLButtonElement
const alone = () => screen.getByTestId('browser-import-alone') as HTMLInputElement
const status = () => screen.getByTestId('browser-import-status').textContent
const closed = () => waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

describe('the menu on Import cookies', () => {
  it('offers a browser and a file, and the file import stays as it was', async () => {
    renderSection()
    await openMenu()
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      'From a browser…',
      'From a file…'
    ])
    fireEvent.click(screen.getByRole('menuitem', { name: 'From a file…' }))
    await waitFor(() => expect(importFile).toHaveBeenCalledExactlyOnceWith('p-1'))
    expect(browserProfiles).not.toHaveBeenCalled()
  })

  it('opens for neither until the storage warning is acknowledged', async () => {
    encryptionAvailable = false
    renderSection()
    const acknowledge = await screen.findByTestId('persona-unprotected-acknowledge')
    fireEvent.click(screen.getByTestId('persona-import'))
    expect(screen.queryByRole('menu')).toBeNull()
    fireEvent.click(acknowledge)
    await openMenu()
    expect(screen.getByRole('menu')).toBeTruthy()
  })
})

describe('the browser import dialog', () => {
  it('chooses the one profile, ticks nothing, and imports the ticked sites alone', async () => {
    await openDialog()
    const first = await site('example.com')
    expect(screen.getByTestId('browser-import-profile').textContent).toBe(
      'From the Firefox profile default-release'
    )
    expect(browserSites).toHaveBeenCalledExactlyOnceWith('f1')
    const list = screen.getByRole('list', { name: 'Sites' })
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((item) => item.textContent)
    ).toEqual(['example.com 3 cookies', 'example.net 1 cookie', 'forum.test 2 cookies'])
    expect(within(list).getAllByRole('checkbox', { checked: false })).toHaveLength(3)
    expect(submit().disabled).toBe(true)
    expect(submit().textContent).toBe('Import sites')
    expect(status()).toBe('3 sites, none ticked.')

    fireEvent.click(first)
    expect(submit().textContent).toBe('Import 1 site')
    fireEvent.click(await site('forum.test'))
    fireEvent.click(await site('example.net'))
    fireEvent.click(await site('example.net'))
    expect(submit().textContent).toBe('Import 2 sites')
    expect(status()).toBe('3 sites, 2 ticked.')

    fireEvent.click(submit())
    await closed()
    expect(importFromBrowser).toHaveBeenCalledExactlyOnceWith({
      personaId: 'p-1',
      profileId: 'f1',
      sites: ['example.com', 'forum.test']
    })
    expect(screen.getByTestId('persona-import-summary').textContent).toMatch(
      /^Imported just now into the in-app session\./
    )
  })

  it('reads no site until one of several profiles is chosen, and starts over for another', async () => {
    browserProfiles.mockResolvedValue([MAIN, WORK])
    await openDialog()
    const work = await screen.findByRole('radio', { name: 'Firefox: Work' })
    expect(screen.getAllByRole('radio', { checked: false })).toHaveLength(2)
    expect(browserSites).not.toHaveBeenCalled()
    expect(submit().disabled).toBe(true)

    fireEvent.click(work)
    fireEvent.click(await site('example.com'))
    fireEvent.click(alone())
    expect(browserSites.mock.calls).toEqual([['f2']])

    fireEvent.click(screen.getByRole('radio', { name: 'Firefox: default-release' }))
    expect((await site('example.com')).checked).toBe(false)
    expect(alone().checked).toBe(false)
    expect(submit().disabled).toBe(true)
  })

  it('searches the sites, and keeps a ticked one that the search hides', async () => {
    await openDialog()
    fireEvent.click(await site('example.com'))
    const search = screen.getByRole('textbox', { name: 'Search sites' })
    fireEvent.change(search, { target: { value: ' FORUM ' } })
    expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toContain(
      'forum.test 2 cookies'
    )
    expect(screen.queryByRole('checkbox', { name: /^example.com/ })).toBeNull()
    expect(status()).toBe('1 of 3 sites shown, 1 ticked.')
    expect(submit().textContent).toBe('Import 1 site')
    fireEvent.change(search, { target: { value: 'nowhere' } })
    expect(screen.getByText('No site matches.')).toBeTruthy()
  })

  it('imports every site only under the statement, and brings the ticks back without it', async () => {
    await openDialog()
    fireEvent.click(await site('example.com'))
    fireEvent.click(alone())
    expect((await site('forum.test')).checked).toBe(true)
    expect(submit().textContent).toBe('Import all 3 sites')
    expect(status()).toBe('3 sites, all ticked.')
    // The list does not change what "every site" means.
    fireEvent.click(await site('forum.test'))
    expect((await site('forum.test')).checked).toBe(true)

    fireEvent.click(alone())
    expect((await site('forum.test')).checked).toBe(false)
    expect((await site('example.com')).checked).toBe(true)
    expect(submit().textContent).toBe('Import 1 site')

    fireEvent.click(alone())
    fireEvent.click(submit())
    await waitFor(() =>
      expect(importFromBrowser).toHaveBeenCalledExactlyOnceWith({
        personaId: 'p-1',
        profileId: 'f1',
        everySite: true,
        profileServesPersonaAlone: true
      })
    )
  })

  it('asks for Firefox to be closed, and reads again on Try again', async () => {
    browserSites.mockRejectedValueOnce(BROWSER_OPEN)
    await openDialog()
    const problem = await screen.findByTestId('browser-import-problem')
    expect(within(problem).getByRole('alert').textContent).toBe(
      "Close Firefox to continue. Birdbrain can't read its cookies while it is open."
    )
    expect(screen.queryByTestId('browser-import-empty')).toBeNull()
    expect(submit().disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(document.activeElement).toBe(screen.getByTestId('browser-import-status'))
    expect(await site('example.com')).toBeTruthy()
    expect(screen.queryByTestId('browser-import-problem')).toBeNull()
  })

  it.each([
    [
      'a profile main cannot read',
      refusal('COOKIE_STORE_UNREADABLE', 'Main says so.'),
      'Main says so.'
    ],
    [
      'any other failure',
      new Error('secret path'),
      'Birdbrain could not read this browser profile.'
    ]
  ])('shows %s as its own problem, not as empty', async (_, error, text) => {
    browserSites.mockRejectedValue(error)
    await openDialog()
    expect((await screen.findByTestId('browser-import-problem')).textContent).toBe(
      `${text}Try again`
    )
    expect(screen.queryByTestId('browser-import-empty')).toBeNull()
  })

  it('says when a profile has nothing to import, and when the profiles cannot be looked for', async () => {
    browserSites.mockResolvedValue([])
    await openDialog()
    expect((await screen.findByTestId('browser-import-empty')).textContent).toBe(
      'This profile has no cookies that can be imported. Firefox does not save a sign-in that ends ' +
        'when it closes, and one kept in a Firefox container can’t be imported.'
    )
    cleanup()
    browserProfiles.mockRejectedValue(new Error('ipc down'))
    await openDialog()
    expect((await screen.findByTestId('browser-import-problem')).textContent).toBe(
      'Birdbrain could not look for browser profiles.Try again'
    )
    expect(screen.queryByTestId('browser-import-none')).toBeNull()
  })

  it.each([
    ['Win32', true, 'Firefox'],
    ['Linux x86_64', false, 'Firefox, Chrome, Chromium, Brave or Edge']
  ])('offers a file when %s has no browser profile', async (platform, namesChrome, browsers) => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform)
    browserProfiles.mockResolvedValue([])
    await openDialog()
    const none = await screen.findByTestId('browser-import-none')
    expect(none.textContent).toContain(`Birdbrain found no ${browsers} profile with cookies`)
    expect(none.textContent?.includes('Chrome and Edge do not let')).toBe(namesChrome)
    fireEvent.click(within(none).getByRole('button', { name: 'Import from a file…' }))
    await closed()
    await waitFor(() => expect(importFile).toHaveBeenCalledExactlyOnceWith('p-1'))
  })

  it('keeps the ticked sites over a refused import, and shows why', async () => {
    importFromBrowser.mockRejectedValueOnce(
      refusal('PERSONA_BROWSER_OPEN', "Not imported. Ada's launched browser is open.")
    )
    await openDialog()
    fireEvent.click(await site('example.com'))
    fireEvent.click(submit())
    expect((await screen.findByTestId('browser-import-refused')).textContent).toBe(
      "Not imported. Ada's launched browser is open."
    )
    expect(submit().textContent).toBe('Import 1 site')
    fireEvent.click(submit())
    await closed()
    expect(importFromBrowser).toHaveBeenCalledTimes(2)
    expect(screen.queryByTestId('persona-import-error')).toBeNull()
  })

  it('leaves the outcome to the row when it is closed while the import runs', async () => {
    let finish: (result: PersonaBrowserImportResult) => void = () => undefined
    importFromBrowser.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
    await openDialog()
    fireEvent.click(await site('example.com'))
    fireEvent.click(submit())
    await waitFor(() => expect(submit().textContent).toBe('Importing'))
    fireEvent.click(submit())
    expect(importFromBrowser).toHaveBeenCalledTimes(1)
    fireEvent.click(await site('forum.test'))
    expect((await site('forum.test')).checked).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    await closed()
    const row = screen.getByTestId('persona-import')
    expect(row.textContent).toBe('Importing')
    expect(row.getAttribute('aria-disabled')).toBe('true')
    await waitFor(() => expect(document.activeElement).toBe(row))
    fireEvent.click(row)
    expect(screen.queryByRole('menu')).toBeNull()
    finish(DONE)
    expect(await screen.findByTestId('persona-import-summary')).toBeTruthy()
    expect(row.textContent).not.toBe('Importing')
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it.each([
    ['a browser', 'From a browser…'],
    ['a file', 'From a file…']
  ])(
    'keeps one Persona importing, and its refusal, while another imports from %s',
    async (_source, item) => {
      personas = [persona, OTHER]
      let refuse: (error: Error) => void = () => undefined
      importFromBrowser.mockReturnValueOnce(new Promise((_resolve, reject) => (refuse = reject)))
      importFromBrowser.mockReturnValueOnce(new Promise(() => undefined))
      importFile.mockReturnValueOnce(new Promise(() => undefined))
      renderSection()
      const [ada, grace] = await screen.findAllByTestId('persona-import')
      const choose = async (button: HTMLElement, name: string) => {
        await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false))
        fireEvent.click(button)
        fireEvent.click(screen.getByRole('menuitem', { name }))
      }
      const importSite = async () => {
        fireEvent.click(await site('example.com'))
        fireEvent.click(submit())
        fireEvent.click(await screen.findByRole('button', { name: 'Close' }))
        await closed()
      }
      await choose(ada, 'From a browser…')
      await importSite()
      await choose(grace, item)
      if (item === 'From a browser…') await importSite()
      await waitFor(() => expect(grace.textContent).toBe('Importing'))
      expect(ada.textContent).toBe('Importing')
      fireEvent.click(ada)
      expect(screen.queryByRole('menu')).toBeNull()
      refuse(refusal('SITE_UNKNOWN', 'Nothing changed.'))
      expect((await screen.findByTestId('persona-import-error')).textContent).toContain(
        'Nothing changed.'
      )
      expect(ada.textContent).not.toBe('Importing')
      expect(grace.textContent).toBe('Importing')
    }
  )

  it('leaves the refusal on a row while another Persona imports', async () => {
    personas = [persona, OTHER]
    importFromBrowser.mockRejectedValueOnce(refusal('SITE_UNKNOWN', 'Nothing changed.'))
    importFile.mockReturnValueOnce(new Promise(() => undefined))
    renderSection()
    const [ada, grace] = await screen.findAllByTestId('persona-import')
    await waitFor(() => expect((ada as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(ada)
    fireEvent.click(screen.getByRole('menuitem', { name: 'From a browser…' }))
    fireEvent.click(await site('example.com'))
    fireEvent.click(submit())
    await screen.findByTestId('browser-import-refused')
    fireEvent.keyDown(window, { key: 'Escape' })
    await closed()
    fireEvent.click(grace)
    fireEvent.click(screen.getByRole('menuitem', { name: 'From a file…' }))
    await waitFor(() => expect(grace.textContent).toBe('Importing'))
    expect(screen.getByTestId('persona-import-error').textContent).toContain('Nothing changed.')
  })

  it('changes nothing when it is closed before the import, and reads again when reopened', async () => {
    await openDialog()
    fireEvent.click(await site('example.com'))
    fireEvent.keyDown(window, { key: 'Escape' })
    await closed()
    expect(importFromBrowser).not.toHaveBeenCalled()
    await openMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: 'From a browser…' }))
    expect((await site('example.com')).checked).toBe(false)
    expect(browserSites).toHaveBeenCalledTimes(2)
  })

  it('keeps the names of the sites no longer than it is open', async () => {
    await openDialog()
    await site('example.com')
    const held = () =>
      queryClient
        .getQueryCache()
        .findAll({ queryKey: ['browserImport'] })
        .map(({ queryKey }) => queryKey[1])
    expect(held()).toEqual(['profiles', 'sites'])
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await closed()
    await waitFor(() => expect(held()).toEqual([]))
  })

  it('reads the sites again after a refusal, and drops a ticked one that has gone', async () => {
    const gone = 'The browser no longer has cookies for a picked site.'
    importFromBrowser.mockRejectedValueOnce(refusal('SITE_UNKNOWN', gone))
    await openDialog()
    fireEvent.click(await site('example.com'))
    fireEvent.click(await site('forum.test'))
    browserSites.mockResolvedValue(SITES.slice(0, 2))
    fireEvent.click(submit())
    const refused = await screen.findByTestId('browser-import-refused')
    expect([refused.getAttribute('role'), refused.textContent]).toEqual(['alert', gone])
    await waitFor(() => expect(submit().textContent).toBe('Import 1 site'))
    expect(screen.queryByRole('checkbox', { name: /^forum.test/ })).toBeNull()
    fireEvent.click(submit())
    await closed()
    expect(importFromBrowser.mock.calls[1][0].sites).toEqual(['example.com'])
  })

  it('asks for Firefox to be closed when it was opened before the import, and keeps the ticks', async () => {
    importFromBrowser.mockRejectedValueOnce(BROWSER_OPEN)
    await openDialog()
    fireEvent.click(await site('example.com'))
    browserSites.mockRejectedValueOnce(BROWSER_OPEN)
    fireEvent.click(submit())
    const again = await screen.findByRole('button', { name: 'Try again' })
    expect(screen.queryByTestId('browser-import-refused')).toBeNull()
    fireEvent.click(again)
    expect((await site('example.com')).checked).toBe(true)
    expect(screen.queryByTestId('browser-import-refused')).toBeNull()
    expect(submit().textContent).toBe('Import 1 site')
  })

  it('takes a refusal away with the profile it was about', async () => {
    browserProfiles.mockResolvedValue([MAIN, WORK])
    importFromBrowser.mockRejectedValueOnce(refusal('PERSONA_BROWSER_OPEN', 'Not imported.'))
    await openDialog()
    fireEvent.click(await screen.findByRole('radio', { name: 'Firefox: Work' }))
    fireEvent.change(await screen.findByRole('textbox', { name: 'Search sites' }), {
      target: { value: 'example' }
    })
    fireEvent.click(await site('example.com'))
    fireEvent.click(submit())
    await screen.findByTestId('browser-import-refused')
    fireEvent.click(screen.getByRole('radio', { name: 'Firefox: default-release' }))
    expect(await site('forum.test')).toBeTruthy()
    expect(screen.queryByTestId('browser-import-refused')).toBeNull()
  })

  it('carries no tick and no statement over to the profile that is left when the chosen one goes', async () => {
    browserProfiles.mockResolvedValueOnce([MAIN, WORK])
    importFromBrowser.mockRejectedValueOnce(refusal('SOURCE_PROFILE_UNKNOWN', 'It is gone.'))
    await openDialog()
    fireEvent.click(await screen.findByRole('radio', { name: 'Firefox: Work' }))
    fireEvent.click(await site('example.com'))
    fireEvent.click(alone())
    browserProfiles.mockResolvedValue([MAIN])
    browserSites.mockRejectedValueOnce(refusal('SOURCE_PROFILE_UNKNOWN', 'It is gone.'))
    fireEvent.click(submit())
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    expect((await screen.findByTestId('browser-import-profile')).textContent).toContain(
      'default-release'
    )
    expect((await site('example.com')).checked).toBe(false)
    expect(alone().checked).toBe(false)
    expect(submit().disabled).toBe(true)
  })

  it('does not show the refusal of an earlier import when it is opened again', async () => {
    importFromBrowser.mockRejectedValueOnce(refusal('PERSONA_BROWSER_OPEN', 'Not imported.'))
    await openDialog()
    fireEvent.click(await site('example.com'))
    fireEvent.click(submit())
    await screen.findByTestId('browser-import-refused')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await closed()
    expect(screen.getByTestId('persona-import-error').textContent).toContain('Not imported.')
    await openMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: 'From a browser…' }))
    await site('example.com')
    expect(screen.queryByTestId('browser-import-refused')).toBeNull()
    expect(screen.queryByTestId('persona-import-error')).toBeNull()
  })

  it('keeps the keyboard inside while an import runs, and says that it runs', async () => {
    browserProfiles.mockResolvedValue([MAIN, WORK])
    importFromBrowser.mockReturnValueOnce(new Promise(() => undefined))
    await openDialog()
    fireEvent.click(await screen.findByRole('radio', { name: 'Firefox: Work' }))
    fireEvent.click(await site('example.com'))
    submit().focus()
    fireEvent.click(submit())
    await waitFor(() => expect(status()).toBe('Importing…'))
    expect(document.activeElement).toBe(submit())
    expect(submit().getAttribute('aria-disabled')).toBe('true')
    for (const radio of screen.getAllByRole('radio')) {
      expect((radio as HTMLInputElement).disabled).toBe(true)
    }
    expect(alone().disabled).toBe(true)
    expect((await site('example.com')).getAttribute('aria-disabled')).toBe('true')
    const visited = [1, 2, 3, 4].map(() => {
      fireEvent.keyDown(document.activeElement as Element, { key: 'Tab' })
      return document.activeElement
    })
    expect(visited).toEqual([
      screen.getByRole('textbox', { name: 'Search sites' }),
      await site('example.com'),
      screen.getByRole('button', { name: 'Close' }),
      submit()
    ])
  })

  it('tells a screen reader how the list works and what the statement means', async () => {
    await openDialog()
    await site('example.com')
    const described = (element: HTMLElement) =>
      document.getElementById(element.getAttribute('aria-describedby') ?? '')?.textContent
    expect(described(screen.getByRole('list', { name: 'Sites' }))).toMatch(/^The arrow keys move/)
    expect(described(alone())).toMatch(/^Tick this to import every site\./)
    expect(screen.getByTestId('browser-import-status').getAttribute('role')).toBe('status')
    expect(screen.getByText(/^A sign-in that ends when Firefox closes can’t be/)).toBeTruthy()
  })

  it('makes the list one Tab stop that the arrow keys walk', async () => {
    await openDialog()
    const first = await site('example.com')
    const last = await site('forum.test')
    const stops = () =>
      within(screen.getByRole('list', { name: 'Sites' }))
        .getAllByRole('checkbox')
        .filter((box) => box.tabIndex === 0)
    expect(stops()).toEqual([first])
    first.focus()
    for (const [key, target] of [
      ['ArrowUp', first],
      ['End', last],
      ['ArrowDown', last],
      ['Home', first],
      ['ArrowDown', await site('example.net')]
    ] as const) {
      fireEvent.keyDown(document.activeElement as Element, { key })
      expect(document.activeElement).toBe(target)
      expect(stops()).toEqual([target])
    }
  })
})

describe('a Chromium browser in the dialog', () => {
  const CHROME: BrowserImportProfile = {
    id: 'c1',
    browser: 'chrome',
    label: 'Google Chrome',
    name: 'Person 1'
  }
  beforeEach(() => browserProfiles.mockResolvedValue([CHROME]))

  // Always Allow would leave the key open to Birdbrain for good (ADR-0052).
  it.each([
    ['MacIntel', CHROME, true],
    ['Linux x86_64', CHROME, false],
    ['MacIntel', MAIN, false]
  ])('on %s asks for Allow before the prompt for %j: %s', async (platform, profile, asks) => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform)
    browserProfiles.mockResolvedValue([profile])
    await openDialog()
    await site('example.com')
    const notice = screen.queryByTestId('browser-import-allow')?.textContent
    expect(notice !== undefined).toBe(asks)
    // Heard with the button, before the press that raises the prompt.
    const hint = document.getElementById(submit().getAttribute('aria-describedby') ?? '')
    expect(hint?.textContent).toBe(notice)
    if (asks) {
      expect(notice).toMatch(/may use Google Chrome’s key\. Choose Allow, not Always Allow\./)
    }
    // Firefox alone keeps a sign-in that ends with it out of its cookies.
    expect(screen.queryByText(/ends when Firefox closes/) !== null).toBe(profile === MAIN)
  })

  it('is named where the dialog names a browser', async () => {
    browserSites.mockRejectedValueOnce(BROWSER_OPEN).mockResolvedValueOnce([])
    await openDialog()
    expect((await screen.findByTestId('browser-import-problem')).textContent).toMatch(
      /^Close Google Chrome to continue\./
    )
    expect(screen.getByTestId('browser-import-profile').textContent).toBe(
      'From the Google Chrome profile Person 1'
    )
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect((await screen.findByTestId('browser-import-empty')).textContent).toBe(
      'This profile has no cookies that can be imported.'
    )
  })

  it('shows a refused key prompt, and keeps the ticks for another try', async () => {
    importFromBrowser.mockRejectedValueOnce(refusal('KEY_REFUSED', 'Try again and choose Allow.'))
    await openDialog()
    fireEvent.click(await site('example.com'))
    fireEvent.click(submit())
    expect((await screen.findByTestId('browser-import-refused')).textContent).toBe(
      'Try again and choose Allow.'
    )
    expect((await site('example.com')).checked).toBe(true)
  })
})

describe("the row's summary of a browser import", () => {
  async function summaryOf(result: Partial<PersonaBrowserImportResult>) {
    importFromBrowser.mockResolvedValueOnce({ ...DONE, ...result })
    await openDialog()
    fireEvent.click(await site('example.com'))
    fireEvent.click(submit())
    return screen.findByTestId('persona-import-summary')
  }

  it.each([
    [1, '1 cookie was left out, because the browser keeps it in a container'],
    [5, '5 cookies were left out, because the browser keeps them in a container']
  ])('says that %i were left out', async (isolated, text) => {
    expect((await summaryOf({ isolated })).textContent).toContain(text)
  })

  it.each([
    [1, '1 cookie was left out, because Birdbrain could not decrypt it.'],
    [3, '3 cookies were left out, because Birdbrain could not decrypt them.']
  ])('says that %i could not be decrypted', async (undecryptable, text) => {
    const summary = await summaryOf({ undecryptable })
    expect(summary.textContent).toContain(text)
    expect(summary.textContent).not.toContain('container')
  })

  it('says so as well when nothing was imported', async () => {
    const summary = await summaryOf({
      accepted: 0,
      rejected: [{ line: 1, reason: 'expired' }],
      profiles: { state: 'not-seeded', reason: 'no-cookies' },
      isolated: 2
    })
    expect(summary.textContent).toContain('Imported 0 cookies just now, 1 skipped (1 expired).')
    expect(summary.textContent).toContain('2 cookies were left out')
  })

  it('counts skipped cookies, not lines of a file', async () => {
    await summaryOf({ rejected: [{ line: 1, reason: 'expired' }] })
    await closed()
    fireEvent.click(screen.getByTestId('persona-import-details'))
    const panel = await screen.findByTestId('persona-import-details-panel')
    expect(panel.textContent).toContain('1 cookie skipped: 1 expired.')
    expect(panel.textContent).not.toContain('of the file')
  })
})
