// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useState, type ReactNode } from 'react'
import { NO_OPERATOR_NAME } from '@shared/constants'
import type { Persona } from '@shared/types'
import { AddUrlsBox } from '@renderer/components/captures/AddUrlsBox'
import { PasteUrlsDialog } from '@renderer/components/captures/PasteUrlsDialog'
import { notify } from '@renderer/lib/notify'
import { queryClient as appQueryClient } from '@renderer/lib/queryClient'
import { settleVpnWarning, useVpnWarningStore } from '@renderer/lib/vpnWarning'
import { fakeBridge, quietVpnWarning } from '../renderer/fakeBridge'

// The dialog's sentence for a call that main did not complete.
const NO_ANSWER =
  'Birdbrain did not answer. Your list is still here, but it may already be queued, and sending it again can capture every address twice.'

let enqueue: ReturnType<typeof vi.fn>

function renderBox(
  onQueued = vi.fn(),
  onCancel?: () => void,
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
) {
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
  render(<AddUrlsBox caseId="case1" onQueued={onQueued} onCancel={onCancel} />, {
    wrapper: Wrapper
  })
  return onQueued
}

function type(value: string) {
  fireEvent.change(screen.getByTestId('add-urls-input'), { target: { value } })
}

function paste(value: string) {
  type(value)
  fireEvent.click(screen.getByTestId('add-urls-submit'))
}

function box() {
  return screen.getByTestId<HTMLTextAreaElement>('add-urls-input')
}

function submit() {
  return screen.getByTestId<HTMLButtonElement>('add-urls-submit')
}

// The count, and the line of repeats and unreadable lines under it.
function parsed() {
  const lines = screen.queryByTestId('add-urls-count')?.querySelectorAll('p') ?? []
  return [...lines].map((p) => p.textContent)
}

beforeEach(() => {
  enqueue = vi.fn(async ({ urls }: { urls: string[] }) => ({ accepted: urls.length, rejected: [] }))
  fakeBridge({ recapture: { enqueue }, egress: quietVpnWarning() })
  vi.spyOn(notify, 'error').mockImplementation(() => {})
})

afterEach(() => {
  cleanup()
  appQueryClient.clear()
  vi.restoreAllMocks()
})

describe('AddUrlsBox', () => {
  it('opens tall enough to show a multi-line paste', () => {
    renderBox()
    expect(screen.getByTestId('add-urls-input').getAttribute('rows')).toBe('4')
  })

  it('counts the addresses, the repeats and the unreadable lines before anything is sent', () => {
    renderBox()
    expect(parsed()).toEqual([])
    expect(submit().textContent).toBe('Capture 0')
    expect(submit().disabled).toBe(true)

    // The drawing's Batch of 25: 22 addresses, two repeats and an unreadable line 4.
    const pages = Array.from({ length: 20 }, (_, i) => `https://ferrylog.example/notices/${i}`)
    type(
      [
        'https://ferrylog.example/schedule',
        'https://ferrylog.example/crew',
        'https://ferrylog.example/crew',
        'ferrylog dot example/fares',
        ...pages,
        'https://ferrylog.example/schedule'
      ].join('\n')
    )

    expect(parsed()).toEqual([
      '22 addresses to queue',
      '2 repeats will be dropped · 1 line is not an address: line 4'
    ])
    expect(submit().textContent).toBe('Capture 22')
    expect(submit().disabled).toBe(false)
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('counts one of each in the singular, and says nothing more of a clean list', () => {
    renderBox()
    type('https://example.com/a\nhttps://example.com/a')
    expect(parsed()).toEqual(['1 address to queue', '1 repeat will be dropped'])

    type('http://example.com/a\nhttps://example.com/a')
    expect(parsed()).toEqual(['2 addresses to queue'])
  })

  // The number is the line's in the box, so a blank line above it counts.
  it('names every line that is not an http or https address, and stays off with no other', () => {
    renderBox()
    type('\nftp://example.com/a\n\n  example.com/b  \r\nmailto:a@example.com\nexample.com/b')

    expect(parsed()).toEqual([
      '0 addresses to queue',
      '4 lines are not addresses: lines 2, 4, 5, 6'
    ])
    expect(submit().textContent).toBe('Capture 0')
    expect(submit().disabled).toBe(true)
  })

  it('keeps the unreadable lines short in a long paste', () => {
    renderBox()
    type(Array.from({ length: 600 }, (_, i) => `note ${i}`).join('\n'))

    expect(parsed()).toEqual([
      '0 addresses to queue',
      '600 lines are not addresses: lines 1, 2, 3, 4, 5, 6, 7, 8, 9, 10 and 590 more'
    ])
  })

  it('sends each address once, and leaves the unreadable lines in the open dialog', async () => {
    const onQueued = renderBox()

    paste('https://example.com/a\n\n  not a url  \r\nhttps://example.com/a\nftp://example.com\n')

    expect((await screen.findByTestId('add-urls-feedback')).textContent).toBe('1 queued')
    expect(enqueue.mock.calls[0][0].urls).toEqual(['https://example.com/a'])
    expect(box().value).toBe('not a url\nftp://example.com')
    expect(parsed()).toEqual(['0 addresses to queue', '2 lines are not addresses: lines 1, 2'])
    expect(onQueued).not.toHaveBeenCalled()
  })

  it('puts the count above the Persona row, and the Persona row above the buttons', async () => {
    fakeBridge({
      recapture: { enqueue },
      egress: quietVpnWarning(),
      persona: { list: vi.fn(async () => [personaOf('p-harbor', 'Harbor Desk')]) }
    })
    renderBox()
    type('https://example.com/a')

    const picker = await screen.findByTestId('add-urls-persona')
    const order = [box(), screen.getByTestId('add-urls-count'), picker, submit()]
    for (const [i, el] of order.slice(1).entries()) {
      expect(order[i].compareDocumentPosition(el)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    }
  })

  it('groups the addresses the ignore rules refused, whichever rule it was', async () => {
    enqueue.mockResolvedValue({
      accepted: 19,
      rejected: [
        { url: 'https://ferrylog.example/admin', reason: 'Ignored by your rule */admin' },
        { url: 'https://ferrylog.example/login', reason: 'Ignored by your rule */login' },
        { url: 'https://ferrylog.example/account', reason: 'Ignored by your rule */login' }
      ]
    })
    const onQueued = renderBox()
    paste('https://ferrylog.example/admin')

    const feedback = await screen.findByTestId('add-urls-feedback')
    expect(feedback.querySelector('span')?.textContent).toBe('19 queued, 3 ignored by your rules')
    expect(screen.getByTestId('add-urls-ignored').textContent).toBe(
      'https://ferrylog.example/admin · https://ferrylog.example/login · ' +
        'https://ferrylog.example/account'
    )
    expect(screen.queryByTestId('add-urls-rejections')).toBeNull()
    expect(box().value).toBe('')
    expect(parsed()).toEqual([])
    expect(onQueued).not.toHaveBeenCalled()
  })

  it("keeps main's reason beside each address refused for another cause", async () => {
    enqueue.mockResolvedValue({
      accepted: 0,
      rejected: [
        { url: 'http://localhost/a', reason: 'Points at this computer' },
        { url: 'https://blocked.example', reason: 'Ignored by your rule blocked.example' },
        { url: 'https://example.com', reason: 'Case is archived' }
      ]
    })
    const onQueued = renderBox()

    paste('http://localhost/a\nhttps://blocked.example\nhttps://example.com')

    const list = await screen.findByTestId('add-urls-rejections')
    expect([...list.querySelectorAll('li')].map((li) => li.textContent)).toEqual([
      'http://localhost/a: Points at this computer',
      'https://example.com: Case is archived'
    ])
    expect(screen.getByTestId('add-urls-ignored').textContent).toBe('https://blocked.example')
    expect(screen.getByTestId('add-urls-feedback').querySelector('span')?.textContent).toBe(
      '0 queued, 1 ignored by your rules, 2 rejected'
    )
    expect(onQueued).not.toHaveBeenCalled()
  })

  it('says once that no Operator name is set, and keeps the list', async () => {
    enqueue.mockImplementation(async ({ urls }: { urls: string[] }) => ({
      accepted: 0,
      rejected: urls.map((url) => ({ url, reason: 'Operator name required' }))
    }))
    renderBox()
    paste('https://example.com/a\nhttps://example.com/b')

    expect((await screen.findByRole('alert')).textContent).toBe(NO_OPERATOR_NAME)
    expect(screen.queryByTestId('add-urls-feedback')).toBeNull()
    expect(box().value).toBe('https://example.com/a\nhttps://example.com/b')
    expect(submit().disabled).toBe(false)
  })

  it('does not blame the Operator name for an answer that names no refusal', async () => {
    enqueue.mockResolvedValue({ accepted: 0, rejected: [] })
    const onQueued = renderBox()
    paste('https://example.com/a')

    expect((await screen.findByTestId('add-urls-feedback')).textContent).toBe('0 queued')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(box().value).toBe('https://example.com/a')
    expect(onQueued).not.toHaveBeenCalled()
  })

  it('dismisses once everything queues cleanly', async () => {
    const onQueued = renderBox()
    paste('https://example.com/a\nhttps://example.com/b')

    await waitFor(() => expect(onQueued).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId('add-urls-feedback').textContent).toBe('2 queued')
    expect(screen.queryByTestId('add-urls-rejections')).toBeNull()
  })

  // A repeat was announced before the press, and its address did queue.
  it('dismisses after a list whose only dropped lines were repeats', async () => {
    const onQueued = renderBox()
    paste('https://example.com/a\nhttps://example.com/b\nhttps://example.com/a')

    await waitFor(() => expect(onQueued).toHaveBeenCalledTimes(1))
    expect(enqueue.mock.calls[0][0].urls).toEqual([
      'https://example.com/a',
      'https://example.com/b'
    ])
    expect(box().value).toBe('')
  })

  it('says that the list may already be queued when the call is rejected, and keeps it', async () => {
    enqueue.mockRejectedValue(new Error('queue offline'))
    renderBox()
    paste('https://example.com/a\nnot a url')

    expect((await screen.findByRole('alert')).textContent).toBe(NO_ANSWER)
    expect(box().value).toBe('https://example.com/a\nnot a url')
  })

  // The app's own client raises a notice for every failed mutation. Here it may not say that the
  // list was not queued, and it is all the Operator sees once the dialog is closed.
  it.each([
    ['the dialog is open', () => {}],
    ['the dialog was closed meanwhile', () => cleanup()]
  ])(
    'raises one notice that the list may be queued for a call that fails when %s',
    async (_, then) => {
      let fail!: (err: Error) => void
      enqueue.mockImplementation(() => new Promise((_resolve, reject) => (fail = reject)))
      renderBox(vi.fn(), undefined, appQueryClient)
      paste('https://example.com/a')
      await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1))
      then()
      const cause = new Error('queue offline')
      fail(cause)

      await waitFor(() => expect(notify.error).toHaveBeenCalledTimes(1))
      expect(notify.error).toHaveBeenCalledWith(
        'Birdbrain did not answer. The list you pasted may already be queued.',
        { code: 'mutation.failed', cause }
      )
    }
  )

  // The Operator stopped it, so nothing failed.
  it('says that nothing was sent when the Operator stops at the VPN warning', async () => {
    fakeBridge({
      recapture: { enqueue },
      egress: {
        checkVpnWarning: vi.fn(async () => ({
          caseId: 'case1',
          warn: true,
          canMute: false,
          network: null
        }))
      }
    })
    renderBox()
    paste('https://example.com/a')
    await waitFor(() => expect(useVpnWarningStore.getState().open).toBe(true))
    settleVpnWarning('dismiss')

    expect((await screen.findByTestId('add-urls-feedback')).textContent).toBe('Nothing was sent.')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(box().value).toBe('https://example.com/a')
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('closes through Cancel, which reads Close once something has queued', async () => {
    enqueue.mockResolvedValue({
      accepted: 1,
      rejected: [{ url: 'http://localhost', reason: 'Points at this computer' }]
    })
    const onCancel = vi.fn()
    renderBox(vi.fn(), onCancel)
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull()

    paste('https://example.com/a\nhttp://localhost')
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

    expect((await screen.findByRole('alert')).textContent).toBe(NO_ANSWER)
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

    paste('http://localhost')
    await screen.findByRole('button', { name: 'Close' })
    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1))
    reply({
      accepted: 0,
      rejected: [{ url: 'http://localhost', reason: 'Points at this computer' }]
    })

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
    enqueue.mockResolvedValue({
      accepted: 3,
      rejected: [{ url: 'http://localhost', reason: 'Points at this computer' }]
    })
    renderBox()
    fireEvent.change(await picker(), { target: { value: 'p-harbor' } })

    expect(screen.getByTestId('add-urls-persona-consequence').textContent).toBe(
      'Each site, and any site it embeds or redirects to, can receive the cookies Harbor Desk ' +
        'holds for it. A sent request cannot be taken back.'
    )
    expect(enqueue).not.toHaveBeenCalled()

    paste('https://example.com/a\nhttp://localhost')
    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1))
    expect(enqueue.mock.calls[0][0]).toEqual({
      urls: ['https://example.com/a', 'http://localhost'],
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
        { url: 'https://a.test', reason: 'Case is archived' },
        { url: 'https://b.test', reason: 'Case is archived' }
      ]
    })
    renderBox()
    fireEvent.change(await picker(), { target: { value: 'p-harbor' } })
    paste('https://a.test\nhttps://b.test')

    expect((await screen.findByTestId('add-urls-rejections')).querySelectorAll('li')).toHaveLength(
      2
    )
    expect(screen.queryByTestId('add-urls-refused')).toBeNull()
    expect((await picker()).value).toBe('p-harbor')
  })
})
