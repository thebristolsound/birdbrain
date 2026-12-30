// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import type { EnqueueResult, RecaptureCapturesPayload } from '@shared/ipc'
import type { Persona } from '@shared/types'
import { RecaptureWithPersonaDialog } from '@renderer/components/captures/RecaptureWithPersonaDialog'
import { ContactStoppedError } from '@renderer/lib/vpnWarning'
import { fakeBridge, quietVpnWarning } from '../renderer/fakeBridge'

function personaOf(id: string, label: string, lastImportAt: string | null): Persona {
  return { id, label, notes: '', createdAt: '', lastImportAt, lastImportCount: null }
}

const harbor = personaOf('p-harbor', 'Harbor Desk', '2026-12-01T00:00:00Z')
const quay = personaOf('p-quay', 'Quay Watch', null)
const pier = personaOf('p-pier', 'Pier Office', '2026-12-01T00:00:00Z')
const dock = personaOf('p-dock', 'Dock Gate', '2026-12-01T00:00:00Z')
const COOKIES: Record<string, number> = { 'p-harbor': 14, 'p-quay': 0, 'p-pier': 0, 'p-dock': 1 }

const LONG = `https://ferrylog.example/${'timetable/'.repeat(8)}winter`
const CAPTURES = [
  { id: 'cap-1', url: 'https://ferrylog.example/schedule' },
  { id: 'cap-2', url: 'https://ferrylog.example/notices' },
  { id: 'cap-3', url: 'https://harbour.example/berths' },
  { id: 'cap-long', url: LONG }
]

let enqueueCaptures: ReturnType<
  typeof vi.fn<(payload: RecaptureCapturesPayload) => Promise<EnqueueResult>>
>
let personas: Persona[]

const accepted = (n: number): EnqueueResult => ({
  batchId: 'b',
  accepted: n,
  jobIds: [],
  rejected: []
})

beforeEach(() => {
  personas = [harbor, quay, pier, dock]
  enqueueCaptures = vi
    .fn<(payload: RecaptureCapturesPayload) => Promise<EnqueueResult>>()
    .mockResolvedValue(accepted(2))
  fakeBridge({
    persona: {
      list: vi.fn(async () => personas),
      describe: vi.fn(async (id: string) => ({ count: COOKIES[id], earliestExpiry: null }))
    },
    captures: { list: vi.fn(async () => CAPTURES) },
    recapture: { enqueueCaptures },
    egress: quietVpnWarning()
  })
})

afterEach(cleanup)

function renderDialog(captureIds = ['cap-1', 'cap-2'], onOpenChange = vi.fn()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
  render(
    <RecaptureWithPersonaDialog
      caseId="case1"
      captureIds={captureIds}
      open
      onOpenChange={onOpenChange}
    />,
    { wrapper: Wrapper }
  )
  return onOpenChange
}

// A Persona's row is the label that wraps its radio, its name and its cookie count.
async function rowOf(label: string) {
  const name = await screen.findByText(label, { selector: 'span[title]' })
  const row = name.closest('label')
  if (!row) throw new Error(`no row for ${label}`)
  return row
}

async function choose(label: string) {
  fireEvent.click(within(await rowOf(label)).getByRole('radio'))
}

function sendButton() {
  return screen.getByTestId<HTMLButtonElement>('recapture-persona-send')
}

describe('RecaptureWithPersonaDialog', () => {
  it("lists No Persona, then each Persona with its cookie store's words", async () => {
    renderDialog()

    await within(await rowOf('Harbor Desk')).findByText('14 cookies')
    await within(await rowOf('Quay Watch')).findByText('none imported')
    await within(await rowOf('Pier Office')).findByText('no cookies now')
    await within(await rowOf('Dock Gate')).findByText('1 cookie')
    const names = screen.getAllByRole('radio').map((radio) => radio.closest('label')?.textContent)
    expect(
      names.map((text) => text?.replace(/\d+ cookies?|none imported|no cookies now/, ''))
    ).toEqual(['No Persona', 'Harbor Desk', 'Quay Watch', 'Pier Office', 'Dock Gate'])
  })

  it('starts at No Persona, where it cannot send', async () => {
    renderDialog()
    await rowOf('Harbor Desk')

    expect(screen.getByRole<HTMLInputElement>('radio', { name: 'No Persona' }).checked).toBe(true)
    expect(screen.getByTestId('recapture-persona-none').textContent).toBe(
      'Choose a Persona. Recapture already captures with none.'
    )
    expect(sendButton().disabled).toBe(true)
    expect(sendButton().textContent).toBe('Recapture')
    fireEvent.click(sendButton())
    expect(enqueueCaptures).not.toHaveBeenCalled()
  })

  it('offers only No Persona and cannot send when no Persona exists', async () => {
    personas = []
    renderDialog()

    await waitFor(() => expect(screen.getAllByRole('radio')).toHaveLength(1))
    expect(sendButton().disabled).toBe(true)
  })

  it('states the consequence before the send, then sends the ids with the Persona', async () => {
    renderDialog()
    await choose('Harbor Desk')

    expect(screen.getByTestId('recapture-persona-consequence').textContent).toBe(
      'Each site, and any site it embeds or redirects to, can receive the cookies Harbor Desk ' +
        'holds for it. A sent request cannot be taken back.'
    )
    expect(screen.queryByTestId('recapture-persona-none')).toBeNull()
    expect(sendButton().textContent).toBe('Recapture as Harbor Desk')
    expect(enqueueCaptures).not.toHaveBeenCalled()

    fireEvent.click(sendButton())
    await waitFor(() => expect(enqueueCaptures).toHaveBeenCalledTimes(1))
    expect(enqueueCaptures).toHaveBeenCalledWith({
      caseId: 'case1',
      captureIds: ['cap-1', 'cap-2'],
      personaId: 'p-harbor'
    })
  })

  it('sends once while the first send is in flight', async () => {
    let settle: (result: EnqueueResult) => void = () => {}
    enqueueCaptures.mockImplementation(
      () => new Promise<EnqueueResult>((resolve) => (settle = resolve))
    )
    renderDialog()
    await choose('Harbor Desk')

    fireEvent.click(sendButton())
    await screen.findByText('Queueing 2…')
    expect(sendButton().disabled).toBe(true)
    expect(screen.getAllByRole<HTMLInputElement>('radio').every((r) => r.disabled)).toBe(true)
    fireEvent.click(sendButton())
    expect(enqueueCaptures).toHaveBeenCalledTimes(1)

    settle(accepted(2))
    expect((await screen.findByTestId('recapture-persona-result')).textContent).toBe(
      '2 queued as Harbor Desk'
    )
  })

  it('shows the count queued and each rejected Capture with its reason, then closes', async () => {
    enqueueCaptures.mockResolvedValue({
      ...accepted(1),
      rejected: [{ url: 'https://ferrylog.example/notices', reason: 'blocked by exclusion rule' }]
    })
    const onOpenChange = renderDialog()
    await choose('Harbor Desk')
    fireEvent.click(sendButton())

    const result = await screen.findByTestId('recapture-persona-result')
    expect(result.querySelector('span')?.textContent).toBe('1 queued as Harbor Desk, 1 rejected')
    const items = within(screen.getByTestId('recapture-persona-rejections')).getAllByRole(
      'listitem'
    )
    expect(items.map((li) => li.textContent)).toEqual([
      'https://ferrylog.example/notices · blocked by exclusion rule'
    ])
    expect(screen.queryByTestId('recapture-persona-send')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  describe('when the chosen Persona was deleted before the send', () => {
    const THREE = ['cap-1', 'cap-2', 'cap-3']
    const refusal =
      'Harbor Desk was deleted, so nothing was queued. Choose another Persona or none, then capture again.'

    // Main's answer once Harbor Desk is gone, and the list as main then gives it.
    function deleteHarborBeforeSend(rejectedIds = THREE) {
      enqueueCaptures.mockImplementationOnce(async () => {
        personas = personas.filter(({ id }) => id !== harbor.id)
        return {
          ...accepted(0),
          rejected: CAPTURES.filter(({ id }) => rejectedIds.includes(id)).map(({ url }) => ({
            url,
            reason: refusal
          })),
          personaDeleted: refusal
        }
      })
    }

    const labels = () =>
      screen
        .getAllByRole('radio')
        .map((radio) => radio.closest('label')?.querySelector('span')?.textContent)
    const noPersona = () => screen.getByRole<HTMLInputElement>('radio', { name: 'No Persona' })

    it('shows the refusal once and returns to the Persona choice at No Persona', async () => {
      deleteHarborBeforeSend()
      renderDialog(THREE)
      await choose('Harbor Desk')
      fireEvent.click(sendButton())

      expect((await screen.findByRole('alert')).textContent).toBe(refusal)
      expect(screen.getAllByText(refusal)).toHaveLength(1)
      expect(screen.queryByTestId('recapture-persona-result')).toBeNull()
      expect(labels()).toEqual(['No Persona', 'Quay Watch', 'Pier Office', 'Dock Gate'])
      expect(noPersona().checked).toBe(true)
      expect(screen.getAllByRole<HTMLInputElement>('radio').some((r) => r.disabled)).toBe(false)
      expect(sendButton().textContent).toBe('Recapture')
      expect(sendButton().disabled).toBe(true)
      expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy()
    })

    it('clears the refusal on another choice and sends the same Captures once', async () => {
      deleteHarborBeforeSend()
      enqueueCaptures.mockResolvedValue(accepted(3))
      renderDialog(THREE)
      await choose('Harbor Desk')
      fireEvent.click(sendButton())
      await screen.findByRole('alert')

      await choose('Pier Office')
      expect(screen.queryByRole('alert')).toBeNull()
      fireEvent.click(sendButton())
      expect((await screen.findByTestId('recapture-persona-result')).textContent).toBe(
        '3 queued as Pier Office'
      )
      expect(enqueueCaptures.mock.calls.map(([payload]) => payload)).toEqual([
        { caseId: 'case1', captureIds: THREE, personaId: 'p-harbor' },
        { caseId: 'case1', captureIds: THREE, personaId: 'p-pier' }
      ])
    })

    it('drops the deleted Persona when the list cannot be read again', async () => {
      const list = vi
        .fn<() => Promise<Persona[]>>()
        .mockRejectedValue(new Error('persona list unreadable'))
        .mockResolvedValueOnce(personas)
      const describePersona = vi.fn(async (id: string) => ({
        count: COOKIES[id],
        earliestExpiry: null
      }))
      fakeBridge({
        persona: { list, describe: describePersona },
        captures: { list: vi.fn(async () => CAPTURES) },
        recapture: { enqueueCaptures },
        egress: quietVpnWarning()
      })
      deleteHarborBeforeSend()
      renderDialog(THREE)
      await within(await rowOf('Harbor Desk')).findByText('14 cookies')
      await choose('Harbor Desk')
      fireEvent.click(sendButton())

      await screen.findByRole('alert')
      await waitFor(() => expect(list).toHaveBeenCalledTimes(2))
      expect(labels()).toEqual(['No Persona', 'Quay Watch', 'Pier Office', 'Dock Gate'])
      // Main refuses to describe a deleted Persona, so its cookies are not asked for again.
      expect(describePersona.mock.calls.filter(([id]) => id === 'p-harbor')).toHaveLength(1)
    })

    it('leaves only No Persona, with no send, when it was the only Persona', async () => {
      personas = [harbor]
      deleteHarborBeforeSend()
      renderDialog(THREE)
      await choose('Harbor Desk')
      fireEvent.click(sendButton())

      expect((await screen.findByRole('alert')).textContent).toBe(refusal)
      expect(labels()).toEqual(['No Persona'])
      expect(noPersona().checked).toBe(true)
      expect(sendButton().disabled).toBe(true)
    })

    it('shows the refusal when none of the Captures exist any more', async () => {
      deleteHarborBeforeSend([])
      renderDialog(THREE)
      await choose('Harbor Desk')
      fireEvent.click(sendButton())

      expect((await screen.findByRole('alert')).textContent).toBe(refusal)
      expect(screen.queryByTestId('recapture-persona-result')).toBeNull()
    })
  })

  it('lists each of three Captures refused for one shared reason that is not the Persona', async () => {
    const reason = 'Operator name required'
    enqueueCaptures.mockResolvedValue({
      ...accepted(0),
      rejected: CAPTURES.slice(0, 3).map(({ url }) => ({ url, reason }))
    })
    renderDialog(['cap-1', 'cap-2', 'cap-3'])
    await choose('Harbor Desk')
    fireEvent.click(sendButton())

    const list = await screen.findByTestId('recapture-persona-rejections')
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((li) => li.textContent)
    ).toEqual(CAPTURES.slice(0, 3).map(({ url }) => `${url} · ${reason}`))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('names one Capture by its address, keeping both ends of a long one', async () => {
    renderDialog(['cap-1'])
    const subtitle = await screen.findByTestId('recapture-persona-subtitle')
    await waitFor(() => expect(subtitle.textContent).toBe('https://ferrylog.example/schedule'))
    cleanup()

    renderDialog(['cap-long'])
    const long = await screen.findByTestId('recapture-persona-subtitle')
    await waitFor(() => expect(long.getAttribute('title')).toBe(LONG))
    expect(long.textContent).toHaveLength(56)
    expect(long.textContent?.startsWith('https://ferrylog.example/')).toBe(true)
    expect(long.textContent).toContain('…')
    expect(long.textContent?.endsWith('/winter')).toBe(true)
  })

  it('names several Captures by count and site, or by how many sites', async () => {
    renderDialog(['cap-1', 'cap-2'])
    const oneSite = await screen.findByTestId('recapture-persona-subtitle')
    await waitFor(() => expect(oneSite.textContent).toBe('2 Captures · ferrylog.example'))
    cleanup()

    renderDialog(['cap-1', 'cap-2', 'cap-3'])
    const twoSites = await screen.findByTestId('recapture-persona-subtitle')
    await waitFor(() => expect(twoSites.textContent).toBe('3 Captures · 2 sites'))
    await choose('Harbor Desk')
    expect(screen.getByTestId('recapture-persona-consequence').textContent).toBe(
      'Each site, and any site it embeds or redirects to, can receive the cookies Harbor Desk ' +
        'holds for it. A sent request cannot be taken back.'
    )
  })

  it('reports a failed send in place and keeps the send open', async () => {
    enqueueCaptures.mockRejectedValue(new Error('queue offline'))
    renderDialog()
    await choose('Harbor Desk')
    fireEvent.click(sendButton())

    expect((await screen.findByRole('alert')).textContent).toBe('queue offline')
    expect(sendButton().disabled).toBe(false)
  })

  it('reports nothing when the Operator stops at the VPN warning', async () => {
    enqueueCaptures.mockRejectedValue(new ContactStoppedError())
    renderDialog()
    await choose('Harbor Desk')
    fireEvent.click(sendButton())

    await waitFor(() => expect(enqueueCaptures).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(sendButton().disabled).toBe(false))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('closes through Cancel without sending', async () => {
    const onOpenChange = renderDialog()
    await choose('Harbor Desk')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(enqueueCaptures).not.toHaveBeenCalled()
  })

  it('starts again at No Persona when reopened on new Captures before it has closed', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const dialog = (captureIds: string[], open: boolean) => (
      <QueryClientProvider client={client}>
        <RecaptureWithPersonaDialog
          caseId="case1"
          captureIds={captureIds}
          open={open}
          onOpenChange={vi.fn()}
        />
      </QueryClientProvider>
    )
    const { rerender } = render(dialog(['cap-1', 'cap-2'], true))
    await choose('Harbor Desk')

    rerender(dialog(['cap-1', 'cap-2'], false))
    // Still on screen: the closing animation has not let the old content go.
    expect(screen.getByTestId('recapture-persona-dialog')).toBeTruthy()
    rerender(dialog(['cap-3'], true))

    expect(screen.getAllByTestId('recapture-persona-dialog')).toHaveLength(1)
    expect(screen.getByRole<HTMLInputElement>('radio', { name: 'No Persona' }).checked).toBe(true)
    expect(sendButton().disabled).toBe(true)
    expect(sendButton().textContent).toBe('Recapture')
    fireEvent.click(sendButton())
    expect(enqueueCaptures).not.toHaveBeenCalled()

    await choose('Quay Watch')
    fireEvent.click(sendButton())
    await waitFor(() => expect(enqueueCaptures).toHaveBeenCalledTimes(1))
    expect(enqueueCaptures).toHaveBeenCalledWith({
      caseId: 'case1',
      captureIds: ['cap-3'],
      personaId: 'p-quay'
    })
  })
})
