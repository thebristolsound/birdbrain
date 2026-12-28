// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { DatabaseAdmin } from '@renderer/components/settings/DatabaseAdmin'
import { DbMaintenance } from '@renderer/components/settings/db/DbMaintenance'
import { OperatorConfig } from '@renderer/components/settings/OperatorConfig'
import { NetworkConfig } from '@renderer/components/settings/NetworkConfig'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@renderer/components/ui/tabs'
import { DEFAULT_TSA_URL } from '@shared/constants'
import { fakeBridge } from '../renderer/fakeBridge'

function mount(children: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={client}>{children}</QueryClientProvider>)
}

afterEach(cleanup)

describe('database maintenance', () => {
  it('offers the mock maintenance row on the Database card', async () => {
    fakeBridge({
      db: {
        stats: vi
          .fn()
          .mockResolvedValue({ schemaVersion: 1, dbFileSize: 0, walFileSize: 0, tables: [] })
      }
    })
    mount(<DatabaseAdmin />)
    expect(screen.getByRole('heading', { name: 'Database' })).toBeDefined()
    expect(screen.getByRole('button', { name: 'Vacuum' })).toBeDefined()
    expect(screen.getByRole('button', { name: 'Rebuild FTS index' })).toBeDefined()
    expect(screen.getByRole('button', { name: 'Integrity check' })).toBeDefined()
    await screen.findByText('v1')
  })

  it('reports the checked property and never claims capture verification', async () => {
    const integrityCheck = vi.fn().mockResolvedValue({ ok: true, issues: [] })
    fakeBridge({ db: { integrityCheck } })
    mount(<DbMaintenance />)
    fireEvent.click(screen.getByRole('button', { name: 'Integrity check' }))
    expect(await screen.findByRole('status')).toHaveProperty(
      'textContent',
      'SQLite integrity and foreign-key checks passed.'
    )
    expect(screen.getByText(/does not verify capture files, manifests or timestamps/)).toBeDefined()
    expect(integrityCheck).toHaveBeenCalledOnce()
  })

  it('displays failures from SQLite rather than success', async () => {
    fakeBridge({
      db: {
        integrityCheck: vi
          .fn()
          .mockResolvedValue({ ok: false, issues: ['CHECK constraint failed in fixture'] })
      }
    })
    mount(<DbMaintenance />)
    fireEvent.click(screen.getByRole('button', { name: 'Integrity check' }))
    expect(await screen.findByText('CHECK constraint failed in fixture')).toBeDefined()
    expect(screen.getByRole('status').textContent).toContain('found problems')
  })

  it('disables maintenance during a check and recovers after an error', async () => {
    let fail: (error: Error) => void = () => {}
    fakeBridge({
      db: {
        integrityCheck: vi.fn(
          () =>
            new Promise((_, reject) => {
              fail = reject
            })
        )
      }
    })
    mount(<DbMaintenance />)
    fireEvent.click(screen.getByRole('button', { name: 'Integrity check' }))
    await screen.findByRole('button', { name: 'Checking…' })
    expect(
      screen.getAllByRole('button').every((button) => (button as HTMLButtonElement).disabled)
    ).toBe(true)
    fail(new Error('Database is locked'))
    expect(await screen.findByRole('status')).toHaveProperty('textContent', 'Database is locked')
    expect(
      (screen.getByRole('button', { name: 'Integrity check' }) as HTMLButtonElement).disabled
    ).toBe(false)
  })

  it('keeps vacuum and search-index rebuilding wired to their existing operations', async () => {
    const vacuum = vi.fn().mockResolvedValue({ freedBytes: 1024 })
    const rebuildFts = vi.fn().mockResolvedValue({
      rowsIndexed: 5,
      textsHealed: 2,
      fieldExhibitsIndexed: 3,
      fieldExhibitsNoSource: 2,
      fieldExhibitsFailed: 1
    })
    fakeBridge({ db: { vacuum, rebuildFts } })
    mount(<DbMaintenance />)
    fireEvent.click(screen.getByRole('button', { name: 'Vacuum' }))
    expect(await screen.findByRole('status')).toHaveProperty(
      'textContent',
      'Vacuum complete. Freed 1,024 bytes.'
    )
    fireEvent.click(screen.getByRole('button', { name: 'Rebuild FTS index' }))
    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toBe(
        'Rebuilt FTS indexes. 5 rows indexed, 2 text(s) healed from disk. ' +
          'Link and header search: 3 capture(s) indexed, 2 whose stored page was not found, 1 failed.'
      )
    )
    expect(vacuum).toHaveBeenCalledOnce()
    expect(rebuildFts).toHaveBeenCalledOnce()
  })
})

describe('Operator card', () => {
  it('labels the five fields and preserves operator and timestamp saves', async () => {
    const identity = {
      operatorName: 'A. Analyst',
      operatorRole: 'Analyst',
      operatorOrganization: 'Research',
      installationId: 'install-1'
    }
    const update = vi.fn().mockResolvedValue({ ...identity, tsaUrl: DEFAULT_TSA_URL })
    fakeBridge({
      settings: {
        getIdentity: vi.fn().mockResolvedValue(identity),
        get: vi.fn().mockResolvedValue({ tsaUrl: DEFAULT_TSA_URL }),
        update
      }
    })
    mount(<OperatorConfig />)
    expect(await screen.findByRole('heading', { name: 'Operator', level: 2 })).toBeDefined()
    const name = screen.getByLabelText(/Operator Name/)
    // A cleared name is announced as invalid, with the message as its description (#1537).
    expect(name.getAttribute('aria-invalid')).toBeNull()
    fireEvent.change(name, { target: { value: '' } })
    fireEvent.blur(name)
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Operator name is required')
    expect(name.getAttribute('aria-invalid')).toBe('true')
    expect(name.getAttribute('aria-describedby')).toBe(alert.id)
    fireEvent.change(name, { target: { value: 'Alex' } })
    expect(name.getAttribute('aria-invalid')).toBeNull()
    expect(screen.getByLabelText('Installation ID')).toHaveProperty('readOnly', true)
    expect(screen.getAllByRole('textbox')).toHaveLength(5)
    fireEvent.change(name, { target: { value: 'New Operator' } })
    fireEvent.blur(name)
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith({
        operatorName: 'New Operator',
        operatorRole: 'Analyst',
        operatorOrganization: 'Research'
      })
    )
    fireEvent.change(screen.getByLabelText('Role'), { target: { value: 'Researcher' } })
    fireEvent.change(screen.getByLabelText('Organization'), { target: { value: 'Team' } })
    fireEvent.blur(name)
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith({
        operatorName: 'New Operator',
        operatorRole: 'Researcher',
        operatorOrganization: 'Team'
      })
    )
    fireEvent.change(name, { target: { value: '' } })
    fireEvent.blur(name)
    expect(
      await screen.findByText('Operator name is required for capture and export.')
    ).toBeDefined()
    const tsa = screen.getByLabelText('Trusted Timestamp Authority')
    fireEvent.change(tsa, { target: { value: '' } })
    fireEvent.blur(tsa)
    await waitFor(() => expect(update).toHaveBeenCalledWith({ tsaUrl: DEFAULT_TSA_URL }))
  })

  it('says where each field goes and what the timestamp authority sees', async () => {
    fakeBridge({
      settings: {
        getIdentity: vi.fn().mockResolvedValue({
          operatorName: 'A. Analyst',
          operatorRole: 'Analyst',
          operatorOrganization: 'Research',
          installationId: 'install-1'
        }),
        get: vi.fn().mockResolvedValue({ tsaUrl: DEFAULT_TSA_URL, tsaEnabled: true })
      }
    })
    mount(<OperatorConfig />)
    const field = async (label: string | RegExp) => {
      const input = await screen.findByLabelText(label)
      return {
        placeholder: input.getAttribute('placeholder'),
        help: input.parentElement?.querySelector('p')?.textContent
      }
    }

    expect({
      name: await field(/Operator Name/),
      role: await field('Role'),
      organization: await field('Organization'),
      authority: await field('Trusted Timestamp Authority'),
      installation: await field('Installation ID')
    }).toEqual({
      name: {
        placeholder: 'Alex Smith',
        help: 'Written into every Manifest Entry, so exports and Shared Cases carry it.'
      },
      role: {
        placeholder: 'Researcher, Analyst',
        help: 'Goes into exports and Case Archives.'
      },
      organization: {
        placeholder: 'Independent Research Group',
        help: 'Goes into exports and Case Archives.'
      },
      authority: {
        placeholder: DEFAULT_TSA_URL,
        help: 'Each request sends this authority a hash, never content, and it sees the address your Egress sends from. Defaults to DigiCert.'
      },
      installation: {
        placeholder: null,
        help: 'Written into every Manifest Entry, so exports and Shared Cases carry it. Cannot be changed.'
      }
    })
  })

  // #1169. The switch is the whole point of the issue, so all three of its jobs
  // are pinned: it shows the persisted state, it writes the opt-out, and it says
  // what declining costs and what it does not.
  describe('trusted-timestamping switch', () => {
    function mountOperator(tsaEnabled: boolean | undefined) {
      // Resolves with the merged settings, as settings:update does: the pane
      // shows the stored address after a save (#1522).
      const update = vi.fn(async (partial: object) => ({
        tsaUrl: DEFAULT_TSA_URL,
        tsaEnabled,
        ...partial
      }))
      fakeBridge({
        settings: {
          getIdentity: vi.fn().mockResolvedValue({
            operatorName: 'A. Analyst',
            operatorRole: 'Analyst',
            operatorOrganization: 'Research',
            installationId: 'install-1'
          }),
          get: vi.fn().mockResolvedValue({ tsaUrl: DEFAULT_TSA_URL, tsaEnabled }),
          update
        }
      })
      mount(<OperatorConfig />)
      return update
    }

    it('reads on, and writes the opt-out when switched off', async () => {
      const update = mountOperator(true)
      const toggle = await screen.findByRole('switch', { name: 'Trusted timestamping' })
      await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'))
      fireEvent.click(toggle)
      await waitFor(() => expect(update).toHaveBeenCalledWith({ tsaEnabled: false }))
    })

    it('reads off, writes the opt-back-in, and says the authority is not in use', async () => {
      const update = mountOperator(false)
      const toggle = await screen.findByRole('switch', { name: 'Trusted timestamping' })
      await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('false'))
      expect(screen.getByText('Not in use while trusted timestamping is off.')).toBeDefined()
      fireEvent.click(toggle)
      await waitFor(() => expect(update).toHaveBeenCalledWith({ tsaEnabled: true }))
    })

    // Fix-round finding. Parking the field forced the one order that can leak:
    // an operator who wanted a different authority had to switch timestamping on
    // first, and the worker's retry tick or the next capture could reach the old
    // endpoint before the new URL was typed and saved on blur. Nothing is sent
    // while the switch is off, so the field stays editable and the authority can
    // be corrected before opting back in.
    it('keeps the endpoint editable while timestamping is off', async () => {
      const update = mountOperator(false)
      const tsa = await screen.findByLabelText('Trusted Timestamp Authority')
      expect(tsa).toHaveProperty('disabled', false)
      fireEvent.change(tsa, { target: { value: 'https://other.example/tsr' } })
      fireEvent.blur(tsa)
      await waitFor(() =>
        expect(update).toHaveBeenCalledWith({ tsaUrl: 'https://other.example/tsr' })
      )
      expect(update).not.toHaveBeenCalledWith({ tsaEnabled: true })
    })

    it('states the consequence of declining, including that it is reversible', async () => {
      mountOperator(true)
      const copy = await screen.findByText(/nothing is sent to the timestamp authority\./i)
      expect(copy.textContent).toMatch(/captures made meanwhile are stamped once it is back on/i)
    })

    // The switch governs what happens next, not what already happened: tokens
    // obtained before it was switched off stay valid and their captures keep
    // asserting trusted time everywhere, so the copy may not read as a claim
    // over the installation's evidence as a whole.
    it('gives captures made while it is off a later time, and keeps earlier timestamps', async () => {
      mountOperator(true)
      const copy = await screen.findByText(/nothing is sent to the timestamp authority\./i)
      expect(copy.textContent).toBe(
        'With this off, nothing is sent to the timestamp authority. Captures made meanwhile are stamped once it is back on, with that later time. Existing trusted timestamps are kept.'
      )
    })

    it('reads a settings file written before the switch existed as on', async () => {
      mountOperator(undefined)
      const toggle = await screen.findByRole('switch', { name: 'Trusted timestamping' })
      await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'))
    })
  })

  // #1522. An invalid address used to be saved as the default without a word,
  // moving an operator off the authority they had chosen.
  describe('Trusted Timestamp Authority field', () => {
    const CUSTOM = 'https://custom.example/tsr'

    // A bridge that stores what update is given, trimmed as main stores it, so
    // a remount reads back what a save left behind.
    function storingBridge(initial: string) {
      let stored = { tsaUrl: initial, tsaEnabled: true }
      const update = vi.fn(async (partial: { tsaUrl?: string }) => {
        stored = { ...stored, ...partial, tsaUrl: partial.tsaUrl?.trim() ?? stored.tsaUrl }
        return stored
      })
      fakeBridge({
        settings: {
          getIdentity: vi.fn().mockResolvedValue({
            operatorName: 'A. Analyst',
            operatorRole: '',
            operatorOrganization: '',
            installationId: 'install-1'
          }),
          get: vi.fn(async () => stored),
          update
        }
      })
      return update
    }

    async function tsaField() {
      const field = await screen.findByLabelText('Trusted Timestamp Authority')
      await waitFor(() => expect((field as HTMLInputElement).value).not.toBe(''))
      return field as HTMLInputElement
    }

    it.each(['not a url', 'ftp://example.test/tsa', '  not a url  '])(
      'refuses %j with an error, sends nothing and keeps the typed text',
      async (typed) => {
        const update = storingBridge(CUSTOM)
        mount(<OperatorConfig />)
        const field = await tsaField()
        fireEvent.change(field, { target: { value: typed } })
        fireEvent.blur(field)
        const alert = await screen.findByRole('alert')
        expect(alert.textContent).toBe(
          'Not an http:// or https:// address. The saved authority has not changed.'
        )
        expect(field.getAttribute('aria-invalid')).toBe('true')
        expect(field.getAttribute('aria-describedby')).toBe(alert.id)
        expect(field.value).toBe(typed)
        expect(update).not.toHaveBeenCalled()
      }
    )

    it('stores the default for an empty field and shows no error', async () => {
      const update = storingBridge(CUSTOM)
      mount(<OperatorConfig />)
      const field = await tsaField()
      fireEvent.change(field, { target: { value: '  ' } })
      fireEvent.blur(field)
      await waitFor(() => expect(field.value).toBe(DEFAULT_TSA_URL))
      expect(update).toHaveBeenCalledWith({ tsaUrl: DEFAULT_TSA_URL })
      expect(screen.queryByRole('alert')).toBeNull()
    })

    it('shows the stored value after a save and clears an earlier error', async () => {
      const update = storingBridge(DEFAULT_TSA_URL)
      mount(<OperatorConfig />)
      const field = await tsaField()
      fireEvent.change(field, { target: { value: 'not a url' } })
      fireEvent.blur(field)
      await screen.findByRole('alert')
      fireEvent.change(field, { target: { value: `  ${CUSTOM}  ` } })
      fireEvent.blur(field)
      await waitFor(() => expect(field.value).toBe(CUSTOM))
      expect(update).toHaveBeenCalledWith({ tsaUrl: CUSTOM })
      expect(screen.queryByRole('alert')).toBeNull()
      expect(field.getAttribute('aria-invalid')).toBeNull()
    })

    it('shows the valid authority on reopening after a refused edit', async () => {
      storingBridge(DEFAULT_TSA_URL)
      const first = mount(<OperatorConfig />)
      const field = await tsaField()
      fireEvent.change(field, { target: { value: CUSTOM } })
      fireEvent.blur(field)
      await waitFor(() => expect(field.value).toBe(CUSTOM))
      fireEvent.change(field, { target: { value: 'not a url' } })
      fireEvent.blur(field)
      await screen.findByRole('alert')
      first.unmount()
      mount(<OperatorConfig />)
      await waitFor(async () => expect((await tsaField()).value).toBe(CUSTOM))
      expect(screen.queryByRole('alert')).toBeNull()
    })

    it('keeps the typed text and says so when main refuses the save', async () => {
      const update = storingBridge(CUSTOM)
      update.mockRejectedValueOnce(new Error('Invalid settings'))
      mount(<OperatorConfig />)
      const field = await tsaField()
      fireEvent.change(field, { target: { value: 'https://other.example/tsr' } })
      fireEvent.blur(field)
      expect((await screen.findByRole('alert')).textContent).toBe('The address could not be saved.')
      expect(field.value).toBe('https://other.example/tsr')
    })
  })
})

it('binds nested tab orientation to its own root', () => {
  mount(
    <Tabs orientation="vertical" defaultValue="outer">
      <TabsList aria-label="Settings">
        <TabsTrigger value="outer">Diagnostics</TabsTrigger>
      </TabsList>
      <TabsContent value="outer">
        <Tabs defaultValue="snapshot">
          <TabsList aria-label="Diagnostics">
            <TabsTrigger value="snapshot">Snapshot</TabsTrigger>
            <TabsTrigger value="log">Log</TabsTrigger>
          </TabsList>
          <TabsContent value="snapshot">Snapshot content</TabsContent>
          <TabsContent value="log">Log content</TabsContent>
        </Tabs>
      </TabsContent>
    </Tabs>
  )
  const outer = screen.getByRole('tablist', { name: 'Settings' })
  const inner = screen.getByRole('tablist', { name: 'Diagnostics' })
  expect(outer.getAttribute('data-orientation')).toBe('vertical')
  expect(inner.getAttribute('data-orientation')).toBe('horizontal')
  expect(
    within(inner)
      .getAllByRole('tab')
      .every((tab) => tab.getAttribute('data-orientation') === 'horizontal')
  ).toBe(true)
  fireEvent.mouseDown(within(inner).getByRole('tab', { name: 'Log' }), {
    button: 0,
    ctrlKey: false
  })
  expect(screen.getByText('Log content')).toBeDefined()
})

// ADR-0032. Direct saves at once; a Proxy or Tor saves only an address that
// parses, so a half-typed or refused one never becomes the route.
describe('Egress setting', () => {
  function mountEgress(egress?: object, launchedBrowser?: Record<string, unknown>) {
    const update = vi.fn(async (partial: object) => ({
      tsaUrl: DEFAULT_TSA_URL,
      egress,
      ...partial
    }))
    fakeBridge({
      settings: {
        getIdentity: vi.fn().mockResolvedValue({
          operatorName: 'A. Analyst',
          operatorRole: '',
          operatorOrganization: '',
          installationId: 'install-1'
        }),
        get: vi.fn().mockResolvedValue({ tsaUrl: DEFAULT_TSA_URL, egress }),
        update
      },
      ...(launchedBrowser && { launchedBrowser })
    })
    mount(<NetworkConfig />)
    return update
  }

  // Shared Case sync uses neither the proxy nor Tor, and the text says so (ADR-0032 rule 1).
  it('names what leaves through the Egress, and Shared Case sync as what does not', async () => {
    mountEgress()
    const text = (await screen.findByText(/leave through the Egress/)).textContent
    expect(text).toBe(
      'Background Captures, the launched browser, Wayback, timestamp requests, filter lists and ' +
        'update checks leave through the Egress. Shared Case sync does not. If a proxy or Tor is ' +
        'down, they fail rather than connect from this computer, and while either is chosen no ' +
        'TLS Cert Chain is re-fetched.'
    )
    const group = screen.getByRole('radiogroup', { name: 'Egress' })
    expect(group.textContent).toBe(
      "DirectThis computer's own connection, through any VPN on it or its network." +
        'ProxyA SOCKS5 or HTTP proxy that needs no login.' +
        "TorYour own Tor. It hides this computer's IP address only: a background Capture still " +
        'names Birdbrain to the site.'
    )
  })

  it('saves Tor on its Tor Browser preset, and Direct at once', async () => {
    const update = mountEgress()
    const group = await screen.findByRole('radiogroup', { name: 'Egress' })
    expect(within(group).getByRole('radio', { name: /Direct/ })).toHaveProperty('checked', true)
    fireEvent.click(within(group).getByRole('radio', { name: /Tor/ }))
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith({
        egress: { kind: 'tor', proxyUrl: 'socks5://127.0.0.1:9150', label: '' }
      })
    )
    fireEvent.click(screen.getByRole('button', { name: 'Tor service (9050)' }))
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith({
        egress: { kind: 'tor', proxyUrl: 'socks5://127.0.0.1:9050', label: '' }
      })
    )
    fireEvent.click(within(group).getByRole('radio', { name: /Direct/ }))
    await waitFor(() => expect(update).toHaveBeenLastCalledWith({ egress: { kind: 'direct' } }))
  })

  it('refuses a SOCKS4 or login address with a message, and saves a valid one normalised', async () => {
    const update = mountEgress()
    const group = await screen.findByRole('radiogroup', { name: 'Egress' })
    fireEvent.click(within(group).getByRole('radio', { name: /Proxy/ }))
    const address = await screen.findByLabelText('Proxy address')

    fireEvent.change(address, { target: { value: 'socks4://127.0.0.1:1080' } })
    fireEvent.blur(address)
    expect((await screen.findByRole('alert')).textContent).toContain('SOCKS4')
    fireEvent.change(address, { target: { value: 'socks5://me:pw@127.0.0.1:1080' } })
    fireEvent.blur(address)
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('login'))
    expect(update).not.toHaveBeenCalled()

    fireEvent.change(screen.getByLabelText('Label'), { target: { value: 'Lab tunnel' } })
    fireEvent.change(address, { target: { value: 'socks5://127.0.0.1:1080/' } })
    fireEvent.blur(address)
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith({
        egress: { kind: 'proxy', proxyUrl: 'socks5://127.0.0.1:1080', label: 'Lab tunnel' }
      })
    )
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('says when the saved Egress could not be read, and checks no choice', async () => {
    mountEgress({ kind: 'unavailable' })
    expect((await screen.findByRole('alert')).textContent).toBe(
      'The saved Egress could not be read. Until you choose one, Birdbrain starts none of these; ' +
        'Shared Case sync still runs.'
    )
    const group = screen.getByRole('radiogroup', { name: 'Egress' })
    for (const radio of within(group).getAllByRole('radio')) {
      expect(radio).toHaveProperty('checked', false)
    }
  })

  it('says the saved Egress stays when Proxy is chosen with no address', async () => {
    const update = mountEgress()
    const group = await screen.findByRole('radiogroup', { name: 'Egress' })
    fireEvent.click(within(group).getByRole('radio', { name: /Proxy/ }))
    expect(
      await screen.findByText('The saved Egress stays until you enter an address.')
    ).toBeDefined()
    expect(update).not.toHaveBeenCalled()
  })

  it('follows the saved Egress when the file stops reading and reads again', async () => {
    const tor = { kind: 'tor', proxyUrl: 'socks5://127.0.0.1:9150', label: '' }
    fakeBridge({
      settings: {
        getIdentity: vi.fn().mockResolvedValue({
          operatorName: 'A. Analyst',
          operatorRole: '',
          operatorOrganization: '',
          installationId: 'install-1'
        }),
        get: vi.fn().mockResolvedValue({ tsaUrl: DEFAULT_TSA_URL, egress: tor }),
        update: vi.fn()
      }
    })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <NetworkConfig />
      </QueryClientProvider>
    )
    const group = await screen.findByRole('radiogroup', { name: 'Egress' })
    const torRadio = within(group).getByRole('radio', { name: /Tor/ })
    await waitFor(() => expect(torRadio).toHaveProperty('checked', true))

    act(() => {
      client.setQueryData(['settings'], {
        tsaUrl: DEFAULT_TSA_URL,
        egress: { kind: 'unavailable' }
      })
    })
    await waitFor(() => expect(torRadio).toHaveProperty('checked', false))
    act(() => {
      client.setQueryData(['settings'], { tsaUrl: DEFAULT_TSA_URL, egress: tor })
    })
    await waitFor(() => expect(torRadio).toHaveProperty('checked', true))
  })

  // State 14: the browser keeps the Egress it launched with, so a change waits for the Operator.
  describe('while a launched browser is open', () => {
    const tor = { kind: 'tor', proxyUrl: 'socks5://127.0.0.1:9150', label: '' }
    const browser = {
      family: 'chrome',
      label: 'Google Chrome',
      caseId: 'case-1',
      version: '149.0.7827.55',
      extensionWarnings: []
    }

    function mountOpen(endSession = vi.fn(async () => ({ state: 'none' }))) {
      const update = mountEgress(tor, {
        status: vi.fn(async () => ({ state: 'open', browser })),
        endSession
      })
      return { update, endSession }
    }

    async function chooseDirect() {
      const group = await screen.findByRole('radiogroup', { name: 'Egress' })
      await waitFor(() =>
        expect(within(group).getByRole('radio', { name: /Tor/ })).toHaveProperty('checked', true)
      )
      // The status query has to have answered before the choice, as it has in the app.
      await waitFor(() => expect(window.birdbrain.launchedBrowser.status).toHaveBeenCalled())
      await act(async () => {})
      fireEvent.click(within(group).getByRole('radio', { name: /Direct/ }))
      return group
    }

    it('asks first, naming the browser it closes', async () => {
      const { update, endSession } = mountOpen()
      await chooseDirect()
      const dialog = await screen.findByRole('dialog')
      expect(within(dialog).getByText('Change the Egress to Direct?')).toBeDefined()
      expect(
        within(dialog).getByText('This ends the Capture Session and closes Launched Google Chrome.')
      ).toBeDefined()
      expect(update).not.toHaveBeenCalled()
      expect(endSession).not.toHaveBeenCalled()
    })

    it('leaves the setting and the browser as they were on Cancel', async () => {
      const { update, endSession } = mountOpen()
      const group = await chooseDirect()
      fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(within(group).getByRole('radio', { name: /Tor/ })).toHaveProperty('checked', true)
      expect(update).not.toHaveBeenCalled()
      expect(endSession).not.toHaveBeenCalled()
    })

    it('keeps the Egress when the confirmation is dismissed by Escape or a click outside', async () => {
      const { update, endSession } = mountOpen()
      const group = await chooseDirect()
      await screen.findByRole('dialog')
      fireEvent.keyDown(window, { key: 'Escape' })
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      fireEvent.click(within(group).getByRole('radio', { name: /Direct/ }))
      await screen.findByRole('dialog')
      fireEvent.click(document.querySelector('.fixed.inset-0.bg-black\\/50')!)
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(within(group).getByRole('radio', { name: /Tor/ })).toHaveProperty('checked', true)
      expect(update).not.toHaveBeenCalled()
      expect(endSession).not.toHaveBeenCalled()
    })

    it('ends the Capture Session before the new Egress is saved', async () => {
      const order: string[] = []
      const endSession = vi.fn(async () => {
        order.push('endSession')
        return { state: 'none' }
      })
      const { update } = mountOpen(endSession)
      update.mockImplementation(async (partial: object) => {
        order.push('update')
        return { tsaUrl: DEFAULT_TSA_URL, egress: tor, ...partial }
      })
      await chooseDirect()
      fireEvent.click(await screen.findByRole('button', { name: 'End and change' }))
      await waitFor(() => expect(update).toHaveBeenCalledWith({ egress: { kind: 'direct' } }))
      expect(order).toEqual(['endSession', 'update'])
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    })

    it('keeps the saved Egress when the browser would not exit', async () => {
      const { update } = mountOpen(
        vi.fn(async () => ({
          state: 'none',
          notice: {
            code: 'BROWSER_DID_NOT_EXIT',
            message: 'Google Chrome did not exit after Birdbrain killed it.'
          }
        }))
      )
      const group = await chooseDirect()
      fireEvent.click(await screen.findByRole('button', { name: 'End and change' }))
      expect((await screen.findByRole('alert')).textContent).toBe(
        'Google Chrome did not exit after Birdbrain killed it. The saved Egress has not changed.'
      )
      expect(update).not.toHaveBeenCalled()
      expect(within(group).getByRole('radio', { name: /Tor/ })).toHaveProperty('checked', true)
    })

    it('keeps the saved Egress when the Capture Session could not be ended', async () => {
      const { update } = mountOpen(vi.fn(async () => Promise.reject(new Error('gone'))))
      await chooseDirect()
      fireEvent.click(await screen.findByRole('button', { name: 'End and change' }))
      expect((await screen.findByRole('alert')).textContent).toBe(
        'The Capture Session could not be ended. The saved Egress has not changed.'
      )
      expect(update).not.toHaveBeenCalled()
    })

    it('asks about a new address on the same kind of Egress', async () => {
      const proxy = { kind: 'proxy', proxyUrl: 'socks5://127.0.0.1:1080', label: 'Lab' }
      const update = mountEgress(proxy, {
        status: vi.fn(async () => ({ state: 'open', browser }))
      })
      const address = await screen.findByLabelText('Proxy address')
      await waitFor(() => expect(address).toHaveProperty('value', proxy.proxyUrl))
      await waitFor(() => expect(window.birdbrain.launchedBrowser.status).toHaveBeenCalled())
      await act(async () => {})
      // An unchanged address is no change, and saves as before.
      fireEvent.blur(address)
      await waitFor(() => expect(update).toHaveBeenCalledWith({ egress: proxy }))
      expect(screen.queryByRole('dialog')).toBeNull()
      fireEvent.change(address, { target: { value: 'socks5://127.0.0.1:1081' } })
      fireEvent.blur(address)
      const dialog = await screen.findByRole('dialog')
      expect(within(dialog).getByText('Change the Egress?')).toBeDefined()
      fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
      await waitFor(() => expect(address).toHaveProperty('value', proxy.proxyUrl))
      expect(update).toHaveBeenCalledOnce()
    })

    it('does not ask once the browser has closed', async () => {
      const update = mountEgress(tor, {
        status: vi.fn(async () => ({ state: 'closed', browser }))
      })
      const group = await screen.findByRole('radiogroup', { name: 'Egress' })
      await waitFor(() => expect(window.birdbrain.launchedBrowser.status).toHaveBeenCalled())
      await act(async () => {})
      fireEvent.click(within(group).getByRole('radio', { name: /Direct/ }))
      await waitFor(() => expect(update).toHaveBeenCalledWith({ egress: { kind: 'direct' } }))
      expect(screen.queryByRole('dialog')).toBeNull()
    })
  })

  it('shows a stored proxy with its address and label', async () => {
    mountEgress({ kind: 'proxy', proxyUrl: 'http://10.0.0.2:3128', label: 'Office' })
    await waitFor(() =>
      expect(screen.getByLabelText('Proxy address')).toHaveProperty('value', 'http://10.0.0.2:3128')
    )
    expect(screen.getByLabelText('Label')).toHaveProperty('value', 'Office')
    expect(
      within(screen.getByRole('radiogroup', { name: 'Egress' })).getByRole('radio', {
        name: /Proxy/
      })
    ).toHaveProperty('checked', true)
  })
})
