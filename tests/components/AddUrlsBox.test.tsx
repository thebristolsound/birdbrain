// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useState, type ReactNode } from 'react'
import type { Persona } from '@shared/types'
import { AddUrlsBox } from '@renderer/components/captures/AddUrlsBox'
import { PasteUrlsDialog } from '@renderer/components/captures/PasteUrlsDialog'
import { fakeBridge, quietVpnWarning } from '../renderer/fakeBridge'

let enqueue: ReturnType<typeof vi.fn>

function renderBox(onQueued = vi.fn(), onCancel?: () => void) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
  render(<AddUrlsBox caseId="case1" onQueued={onQueued} onCancel={onCancel} />, {
    wrapper: Wrapper
  })
  return onQueued
}

function paste(value: string) {
  fireEvent.change(screen.getByTestId('add-urls-input'), { target: { value } })
  fireEvent.click(screen.getByTestId('add-urls-submit'))
}

beforeEach(() => {
  enqueue = vi.fn(async ({ urls }: { urls: string[] }) => ({ accepted: urls.length, rejected: [] }))
  fakeBridge({ recapture: { enqueue }, egress: quietVpnWarning() })
})

afterEach(() => {
  cleanup()
})

describe('AddUrlsBox', () => {
  it('opens tall enough to show a multi-line paste', () => {
    renderBox()
    expect(screen.getByTestId('add-urls-input').getAttribute('rows')).toBe('4')
  })

  it('takes one entry per line, so a malformed line is one rejection', async () => {
    enqueue.mockResolvedValue({
      accepted: 1,
      rejected: [{ url: 'not a url', reason: 'invalid URL' }]
    })
    renderBox()

    paste('https://example.com/a\n\n  not a url  \r\nhttps://example.com/a\n')

    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1))
    expect(enqueue.mock.calls[0][0].urls).toEqual(['https://example.com/a', 'not a url'])
  })

  it('names each rejected entry beside its own reason', async () => {
    enqueue.mockResolvedValue({
      accepted: 0,
      rejected: [
        { url: 'ftp://example.com', reason: 'unsupported scheme' },
        { url: 'https://blocked.example', reason: 'blocked by exclusion rule *.example' }
      ]
    })
    const onQueued = renderBox()

    paste('ftp://example.com\nhttps://blocked.example')

    const list = await screen.findByTestId('add-urls-rejections')
    const items = [...list.querySelectorAll('li')].map((li) => li.textContent)
    expect(items).toEqual([
      'ftp://example.com: unsupported scheme',
      'https://blocked.example: blocked by exclusion rule *.example'
    ])
    expect(screen.getByTestId('add-urls-feedback').textContent).toContain('0 queued, 2 rejected')
    expect(onQueued).not.toHaveBeenCalled()
  })

  it('dismisses once everything queues cleanly', async () => {
    const onQueued = renderBox()
    paste('https://example.com/a\nhttps://example.com/b')

    await waitFor(() => expect(onQueued).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId('add-urls-feedback').textContent).toBe('2 queued')
    expect(screen.queryByTestId('add-urls-rejections')).toBeNull()
  })

  it('reports a failed enqueue in place', async () => {
    enqueue.mockRejectedValue(new Error('queue offline'))
    renderBox()
    paste('https://example.com/a')

    expect((await screen.findByTestId('add-urls-feedback')).textContent).toBe('queue offline')
  })

  it('closes through Cancel, which reads Close once something has queued', async () => {
    enqueue.mockResolvedValue({ accepted: 1, rejected: [{ url: 'x', reason: 'invalid URL' }] })
    const onCancel = vi.fn()
    renderBox(vi.fn(), onCancel)
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull()

    paste('https://example.com/a\nx')
    fireEvent.click(await screen.findByRole('button', { name: 'Close' }))

    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('reads Close while a send is pending, and closing neither stops nor resends it', async () => {
    let reply!: (result: { accepted: number; rejected: [] }) => void
    enqueue.mockImplementation(() => new Promise((resolve) => (reply = resolve)))
    const onCancel = vi.fn()
    const onQueued = renderBox(vi.fn(), onCancel)
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy()

    paste('https://example.com/a')
    const close = await screen.findByRole('button', { name: 'Close' })
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
    expect(close.hasAttribute('disabled')).toBe(false)
    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1))
    fireEvent.click(close)

    expect(onCancel).toHaveBeenCalledTimes(1)
    reply({ accepted: 1, rejected: [] })
    await waitFor(() => expect(onQueued).toHaveBeenCalledTimes(1))
    expect(enqueue).toHaveBeenCalledTimes(1)
  })

  it('reads Cancel again when a pending send fails', async () => {
    let fail!: (err: Error) => void
    enqueue.mockImplementation(() => new Promise((_, reject) => (fail = reject)))
    renderBox()

    paste('https://example.com/a')
    await screen.findByRole('button', { name: 'Close' })
    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1))
    fail(new Error('queue offline'))

    expect((await screen.findByTestId('add-urls-feedback')).textContent).toBe('queue offline')
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull()
  })

  it('reads Cancel again when a pending send queues nothing', async () => {
    let reply!: (result: {
      accepted: number
      rejected: Array<{ url: string; reason: string }>
    }) => void
    enqueue.mockImplementation(() => new Promise((resolve) => (reply = resolve)))
    renderBox()

    paste('ftp://example.com')
    await screen.findByRole('button', { name: 'Close' })
    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1))
    reply({ accepted: 0, rejected: [{ url: 'ftp://example.com', reason: 'unsupported scheme' }] })

    expect((await screen.findByTestId('add-urls-feedback')).textContent).toContain('0 queued')
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy()
  })
})

describe('AddUrlsBox in the Paste URLs dialog', () => {
  function Harness() {
    const [open, setOpen] = useState(true)
    return (
      <>
        <button onClick={() => setOpen(true)}>Reopen</button>
        <PasteUrlsDialog caseId="case1" open={open} onOpenChange={setOpen} />
      </>
    )
  }

  // A reply that lands after the Operator closed the dialog and opened it again belongs to the
  // closed opening, so it must leave the new draft and the open dialog alone. The closing
  // animation keeps the old content on screen for a moment, and the dialog can reopen inside it.
  it.each([
    ['after the closed content has gone', true],
    ['before the closed content has gone', false]
  ])('leaves a draft reopened %s intact when the earlier send replies late', async (_, settle) => {
    let reply!: (result: { accepted: number; rejected: [] }) => void
    enqueue.mockImplementation(() => new Promise((resolve) => (reply = resolve)))
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <Harness />
      </QueryClientProvider>
    )

    paste('https://example.com/a')
    fireEvent.click(await screen.findByRole('button', { name: 'Close' }))
    if (settle) await waitFor(() => expect(screen.queryByTestId('add-urls-input')).toBeNull())
    fireEvent.click(screen.getByRole('button', { name: 'Reopen' }))
    fireEvent.change(await screen.findByTestId('add-urls-input'), {
      target: { value: 'https://example.com/b' }
    })
    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1))
    reply({ accepted: 1, rejected: [] })
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(screen.getByTestId<HTMLTextAreaElement>('add-urls-input').value).toBe(
      'https://example.com/b'
    )
    expect(screen.queryByTestId('add-urls-feedback')).toBeNull()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy()
    expect(enqueue).toHaveBeenCalledTimes(1)
  })
})

function personaOf(id: string, label: string): Persona {
  return { id, label, notes: '', createdAt: '', lastImportAt: null, lastImportCount: null }
}

describe('AddUrlsBox, Capture as', () => {
  const harbor = personaOf('p-harbor', 'Harbor Desk')
  const quay = personaOf('p-quay', 'Quay Watch')
  const refusal =
    'Harbor Desk was deleted, so nothing was queued. Choose another Persona or none, then capture again.'
  let live: Persona[]

  beforeEach(() => {
    live = [harbor, quay]
    fakeBridge({
      recapture: { enqueue },
      egress: quietVpnWarning(),
      persona: { list: vi.fn(async () => live) }
    })
  })

  function picker() {
    return screen.findByTestId<HTMLSelectElement>('add-urls-persona')
  }

  it('offers no picker and sends no Persona while none exists', async () => {
    const list = vi.fn(async () => [])
    fakeBridge({ recapture: { enqueue }, egress: quietVpnWarning(), persona: { list } })
    renderBox()
    await waitFor(() => expect(list).toHaveBeenCalled())

    paste('https://example.com/a')

    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1))
    expect(screen.queryByTestId('add-urls-persona')).toBeNull()
    expect(enqueue.mock.calls[0][0]).not.toHaveProperty('personaId')
  })

  // The suite's outer stub leaves the list unstubbed, so reading it fails.
  it('offers no picker when the list cannot be read', async () => {
    fakeBridge({ recapture: { enqueue }, egress: quietVpnWarning() })
    renderBox()
    paste('https://example.com/a')

    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1))
    expect(screen.queryByTestId('add-urls-persona')).toBeNull()
  })

  it('lists No Persona first, starts there and sends no Persona from it', async () => {
    renderBox()
    const select = await picker()

    expect([...select.options].map((o) => o.textContent)).toEqual([
      'No Persona',
      'Harbor Desk',
      'Quay Watch'
    ])
    expect(select.value).toBe('none')
    expect(screen.queryByTestId('add-urls-persona-consequence')).toBeNull()

    paste('https://example.com/a')
    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1))
    expect(enqueue.mock.calls[0][0]).not.toHaveProperty('personaId')
  })

  it('states the consequence before the send, then sends the chosen Persona and names it', async () => {
    enqueue.mockResolvedValue({ accepted: 3, rejected: [{ url: 'x', reason: 'invalid URL' }] })
    renderBox()
    fireEvent.change(await picker(), { target: { value: 'p-harbor' } })

    expect(screen.getByTestId('add-urls-persona-consequence').textContent).toBe(
      'Each site, and any site it embeds or redirects to, can receive the cookies Harbor Desk ' +
        'holds for it. A sent request cannot be taken back.'
    )
    expect(enqueue).not.toHaveBeenCalled()

    paste('https://example.com/a\nx')
    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1))
    expect(enqueue.mock.calls[0][0]).toEqual({
      urls: ['https://example.com/a', 'x'],
      caseId: 'case1',
      personaId: 'p-harbor'
    })
    expect(
      (await screen.findByTestId('add-urls-feedback')).querySelector('span')?.textContent
    ).toBe('3 queued as Harbor Desk, 1 rejected')
  })

  it("shows main's refusal once and stops offering the deleted Persona", async () => {
    enqueue.mockImplementation(async ({ urls }: { urls: string[] }) => {
      live = [quay]
      return { accepted: 0, rejected: urls.map((url) => ({ url, reason: refusal })) }
    })
    renderBox()
    fireEvent.change(await picker(), { target: { value: 'p-harbor' } })
    paste('https://example.com/a\nhttps://example.com/b')

    expect((await screen.findByTestId('add-urls-refused')).textContent).toBe(refusal)
    expect(screen.getAllByText(refusal)).toHaveLength(1)
    expect(screen.queryByTestId('add-urls-feedback')).toBeNull()
    const select = await picker()
    await waitFor(() =>
      expect([...select.options].map((o) => o.textContent)).toEqual([
        'Choose a Persona',
        'No Persona',
        'Quay Watch'
      ])
    )
    expect(select.value).toBe('')
    expect(screen.getByTestId<HTMLButtonElement>('add-urls-submit').disabled).toBe(true)

    fireEvent.change(select, { target: { value: 'none' } })
    expect(screen.getByTestId<HTMLButtonElement>('add-urls-submit').disabled).toBe(false)
    expect(screen.queryByTestId('add-urls-refused')).toBeNull()
  })

  it("keeps main's reasons on screen when the Persona list cannot be read again", async () => {
    let readFails = false
    const list = vi.fn(async () => {
      if (readFails) throw new Error('persona list unreadable')
      return live
    })
    fakeBridge({ recapture: { enqueue }, egress: quietVpnWarning(), persona: { list } })
    enqueue.mockImplementation(async ({ urls }: { urls: string[] }) => {
      readFails = true
      return { accepted: 0, rejected: urls.map((url) => ({ url, reason: refusal })) }
    })
    renderBox()
    fireEvent.change(await picker(), { target: { value: 'p-harbor' } })
    paste('https://example.com/a\nhttps://example.com/b')

    const items = (await screen.findByTestId('add-urls-rejections')).querySelectorAll('li')
    expect([...items].map((li) => li.textContent)).toEqual([
      `https://example.com/a: ${refusal}`,
      `https://example.com/b: ${refusal}`
    ])
    expect(screen.getByTestId('add-urls-feedback').querySelector('span')?.textContent).toBe(
      '0 queued as Harbor Desk, 2 rejected'
    )
    expect(list).toHaveBeenCalledTimes(2)
    expect(screen.queryByText('persona list unreadable')).toBeNull()
  })

  it('lists one shared reason as rejections while the Persona still exists', async () => {
    enqueue.mockResolvedValue({
      accepted: 0,
      rejected: [
        { url: 'ftp://a.test', reason: 'unsupported scheme' },
        { url: 'ftp://b.test', reason: 'unsupported scheme' }
      ]
    })
    renderBox()
    fireEvent.change(await picker(), { target: { value: 'p-harbor' } })
    paste('ftp://a.test\nftp://b.test')

    expect((await screen.findByTestId('add-urls-rejections')).querySelectorAll('li')).toHaveLength(
      2
    )
    expect(screen.queryByTestId('add-urls-refused')).toBeNull()
    expect((await picker()).value).toBe('p-harbor')
  })
})
