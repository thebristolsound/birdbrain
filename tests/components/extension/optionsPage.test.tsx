// @vitest-environment jsdom
// The extension options page (#406), where the browser is paired with the app
// (#2379). Its states — loading, not paired, desktop app closed, paired — are
// each pinned here.
//
// Lives under tests/components/ because that is the only .tsx glob the jsdom
// vitest project runs — a tests/extension/*.test.tsx would be collected by no
// project at all.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import type { CaptureServerStatus, CaptureServerUnpairedStatus } from '@shared/schemas'

vi.mock('@extension/utils/api', async () => {
  const actual =
    await vi.importActual<typeof import('@extension/utils/api')>('@extension/utils/api')
  return {
    // The page must display the address the client actually calls, so the real
    // constant is used rather than a second literal in this file.
    BASE_URL: actual.BASE_URL,
    getStatus: vi.fn()
  }
})
vi.mock('@extension/utils/pairing', () => ({ readPairing: vi.fn(), pairWithApp: vi.fn() }))

import { BASE_URL, getStatus } from '@extension/utils/api'
import { pairWithApp, readPairing, type Pairing } from '@extension/utils/pairing'
import { OptionsPage } from '@extension/options/OptionsApp'

const PAIRING = {
  pairingId: 'pairing-1',
  secret: 'the-pairing-secret',
  pairedAt: '2026-12-01T10:02:00.000Z'
}
const NOT_PAIRED: CaptureServerUnpairedStatus = {
  running: true,
  paired: false,
  protocol: 1,
  theme: 'dark'
}

function status(overrides: Partial<CaptureServerStatus> = {}): CaptureServerStatus {
  return {
    running: true,
    paired: true,
    protocol: 1,
    activeCase: { id: 'case-a', name: 'Operation Nightjar' },
    sessionActive: false,
    captureCount: 12,
    autoCaptureMode: 'notify',
    cases: [],
    ignoredUrlPatterns: [],
    captureScreenshots: true,
    dedupeWindowSeconds: 60,
    theme: 'dark',
    ...overrides
  }
}

const createdTabs: string[] = []
const sendMessage = vi.fn(async () => undefined)

function stubChrome(
  manifest: { version: string; version_name?: string } = { version: '1.2.3' }
): void {
  vi.stubGlobal('chrome', {
    runtime: {
      lastError: undefined,
      getManifest: () => manifest,
      sendMessage
    },
    tabs: {
      create: ({ url }: { url: string }) => createdTabs.push(url)
    }
  })
}

function serve(
  answer: CaptureServerStatus | CaptureServerUnpairedStatus,
  pairing: Pairing | null
): void {
  vi.mocked(getStatus).mockResolvedValue(answer)
  vi.mocked(readPairing).mockResolvedValue(pairing)
}

async function renderPage(): Promise<void> {
  render(<OptionsPage />)
  await waitFor(() => expect(vi.mocked(getStatus)).toHaveBeenCalled())
}

beforeEach(() => {
  createdTabs.length = 0
  stubChrome()
  serve(status(), PAIRING)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('extension options page', () => {
  it('shows the shipped Birdbrain icon, as the popup does', async () => {
    await renderPage()

    expect(document.querySelector('img')?.getAttribute('src')).toBe('/icons/icon-48.png')
  })

  it('asks the server to skip the case list it never shows', async () => {
    await renderPage()

    expect(vi.mocked(getStatus)).toHaveBeenCalledWith({ includeCases: false })
  })

  it('shows the one address the client talks to, as a fact', async () => {
    await renderPage()

    expect(await screen.findByText('http://127.0.0.1:19845')).toBeTruthy()
    expect(BASE_URL).toBe('http://127.0.0.1:19845')
  })

  it('follows the app for the screenshot setting', async () => {
    serve(status({ captureScreenshots: false }), PAIRING)
    await renderPage()

    const row = (await screen.findByText('Screenshots')).parentElement!
    await waitFor(() => expect(row.textContent).toContain('Off'))
    expect(screen.queryByText('On')).toBeNull()
  })

  it('reports the connection from the status response', async () => {
    await renderPage()

    expect(await screen.findByText('Connected')).toBeTruthy()
    expect(screen.getByText('Status refreshes every 30 seconds.')).toBeTruthy()
  })

  it('says the app is closed, and what to do about it, when status fails', async () => {
    vi.mocked(getStatus).mockRejectedValue(new Error('ECONNREFUSED'))
    await renderPage()

    expect(await screen.findByText('Not connected')).toBeTruthy()
    expect(
      screen.getByText('Open the desktop app. This page checks again every 30 seconds.')
    ).toBeTruthy()
    // No status means no honest claim about the app's screenshot setting.
    expect(screen.getByText('Unknown')).toBeTruthy()
    // The connection note already says to open the app, so nothing repeats it.
    expect(screen.queryByText(/Open the desktop app to see the setting/)).toBeNull()
    expect(screen.queryByText(/token is read back/)).toBeNull()
    expect(document.querySelectorAll('p:empty')).toHaveLength(0)
  })

  it('says where the screenshot setting is and what it does not change', async () => {
    await renderPage()

    expect(
      await screen.findByText(
        'Set in the app under Settings → Capture. MHTML and page text are captured either way. ' +
          'Very tall pages may have their screenshots cut short.'
      )
    ).toBeTruthy()
  })

  it('renders a neutral state before the first status resolves', () => {
    vi.mocked(getStatus).mockReturnValue(new Promise(() => {}))
    render(<OptionsPage />)

    expect(screen.getByText('Checking')).toBeTruthy()
    // The address is a constant, so it is stated even before anything resolves.
    expect(screen.getByText('http://127.0.0.1:19845')).toBeTruthy()
  })

  it('routes the footnote to app settings, the gear no longer does', async () => {
    await renderPage()

    fireEvent.click(await screen.findByRole('button', { name: 'Open Birdbrain settings' }))

    expect(createdTabs).toEqual(['birdbrain://settings'])
  })

  it('shows the full release string the build stamped into the manifest', async () => {
    stubChrome({ version: '1.0.1.26', version_name: '1.0.1-beta.26' })
    await renderPage()

    expect(await screen.findByText(/v1\.0\.1-beta\.26$/)).toBeTruthy()
  })

  it('applies the app theme so the page does not fight the popup', async () => {
    serve(status({ theme: 'light' }), PAIRING)
    await renderPage()

    await waitFor(() => expect(document.documentElement.classList.contains('dark')).toBe(false))
    expect(localStorage.getItem('bb-theme')).toBe('light')
  })
})

// Frame 9 of the accepted drawing on #1500.
describe('pairing on the options page', () => {
  const codeField = () => screen.getByLabelText('Pairing code') as HTMLInputElement
  const type = (value: string) => fireEvent.change(codeField(), { target: { value } })

  it('says since when this browser is paired, and shows no secret', async () => {
    const { container } = render(<OptionsPage />)
    expect(
      await screen.findByText('Paired with Birdbrain on this computer since 1 Dec 2026')
    ).toBeTruthy()
    expect(screen.queryByLabelText('Pairing code')).toBeNull()
    expect(container.innerHTML).not.toContain(PAIRING.secret)
  })

  // #2951. Typing a code there would pair the browser past its launch.
  it.each([status({ launchedBrowser: true }), NOT_PAIRED])(
    'takes no code in a browser Birdbrain opened (%#)',
    async (answer) => {
      serve(answer, { ...PAIRING, launched: true })
      await renderPage()
      await screen.findByText(
        'Birdbrain opened this browser and paired with it. The pairing ends when the browser closes.'
      )
      expect(screen.queryByRole('textbox')).toBeNull()
      expect(screen.queryByRole('button', { name: /pair/i })).toBeNull()
    }
  )

  it('asks for the code when the app does not know this browser, whatever is stored', async () => {
    serve(NOT_PAIRED, PAIRING)
    await renderPage()
    expect(await screen.findByText('Not paired')).toBeTruthy()
    expect(codeField()).toBeTruthy()
    expect(screen.queryByText(/Paired with Birdbrain on this computer since/)).toBeNull()
    expect(screen.getByText('Unknown')).toBeTruthy()
  })

  it('asks for a reload when the app speaks another version', async () => {
    serve({ ...NOT_PAIRED, protocol: 2 }, PAIRING)
    await renderPage()
    expect(await screen.findByText('Reload needed')).toBeTruthy()
    expect(
      screen.getByText(
        "The Companion's version does not match Birdbrain. " +
          'Reload Birdbrain Capture at chrome://extensions.'
      )
    ).toBeTruthy()
  })

  it('pairs on the eighth digit, then shows the pairing and tells the worker', async () => {
    serve(NOT_PAIRED, null)
    vi.mocked(pairWithApp).mockImplementation(async () => {
      serve(status(), PAIRING)
      return 'paired'
    })
    await renderPage()
    await screen.findByText('Not paired')

    type('4821 773')
    expect(codeField().value).toBe('4821773')
    expect(screen.getByText('4821')).toBeTruthy()
    expect(screen.getByText('773')).toBeTruthy()
    expect(pairWithApp).not.toHaveBeenCalled()

    type('4821 77301')
    expect(pairWithApp).toHaveBeenCalledExactlyOnceWith('48217730')
    expect(await screen.findByText(/since 1 Dec 2026/)).toBeTruthy()
    expect(await screen.findByText('Connected')).toBeTruthy()
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith({ type: 'CASE_ACTIVATED' })
  })

  it.each([
    ['refused', 'That code did not match. Check it in Birdbrain, Settings, Browser extension.'],
    ['unreachable', 'Birdbrain did not answer. Open the desktop app and enter the code again.'],
    ['failed', 'The pairing did not finish. Show a new code in Birdbrain and enter it here.']
  ] as const)(
    'says what to do when the pairing is %s, and clears the code',
    async (result, text) => {
      serve(NOT_PAIRED, null)
      vi.mocked(pairWithApp).mockResolvedValue(result)
      await renderPage()
      await screen.findByText('Not paired')
      type('48217730')

      expect((await screen.findByRole('alert')).textContent).toBe(text)
      expect(codeField().value).toBe('')
      expect(sendMessage).not.toHaveBeenCalled()
    }
  )

  it('takes no second code while one is being checked', async () => {
    serve(NOT_PAIRED, null)
    vi.mocked(pairWithApp).mockReturnValue(new Promise(() => {}))
    await renderPage()
    await screen.findByText('Not paired')
    type('48217730')
    type('11112222')

    expect(pairWithApp).toHaveBeenCalledOnce()
    expect(codeField().readOnly).toBe(true)
    expect(screen.getByText('Pairing with Birdbrain')).toBeTruthy()
  })

  it('pairs again on request', async () => {
    vi.mocked(pairWithApp).mockResolvedValue('paired')
    await renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Pair again' }))
    type('48217730')

    await waitFor(() => expect(screen.queryByLabelText('Pairing code')).toBeNull())
    expect(screen.getByRole('button', { name: 'Pair again' })).toBeTruthy()
  })
})
