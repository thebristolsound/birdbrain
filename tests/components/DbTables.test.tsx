// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, within, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { DbTables } from '@renderer/components/settings/db/DbTables'
import { queryKeys } from '@renderer/lib/api/keys'
import { fakeBridge } from '../renderer/fakeBridge'

const columns = [
  { name: 'id', type: 'TEXT', pk: true },
  { name: 'value', type: 'TEXT', pk: false }
]

function withClient(client: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
}

function renderTables() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return { ...render(<DbTables />, { wrapper: withClient(client) }), client }
}

afterEach(() => {
  cleanup()
})

describe('DbTables accessible names (#1537)', () => {
  it('names the table picker, the pagination buttons and the row-editor fields', async () => {
    const tableRows = vi
      .fn()
      .mockResolvedValue({ rows: [{ id: '1', value: 'one' }], total: 1, columns })
    fakeBridge({ db: { tableRows } })
    renderTables()
    await screen.findByText('one')

    expect(screen.getByLabelText('Table').tagName).toBe('SELECT')
    // Icon-only outline buttons draw their edge in the control colour.
    for (const name of ['Previous page', 'Next page']) {
      const classes = screen.getByRole('button', { name }).className.split(/\s+/)
      expect(classes).toContain('border-control')
      expect(classes).not.toContain('border-border-strong')
    }
    expect(screen.getByRole('button', { name: 'Edit row' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Delete row' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Edit row' }))
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByLabelText(/^id/).tagName).toBe('INPUT')
    expect(within(dialog).getByLabelText(/^value/)).toHaveProperty('value', 'one')
  })
})

// #1069. The row controls show on a table with a column outside its key. Two such columns
// reached selector_matches with match provenance; dbAdmin.test.ts pins that column shape.
describe('DbTables row controls', () => {
  const key = [
    { name: 'selector_id', type: 'TEXT', pk: true },
    { name: 'capture_id', type: 'TEXT', pk: true }
  ]
  const row = { selector_id: 'sel-1', capture_id: 'cap-1' }

  it('offers edit and delete for the columns selector_matches has, with both provenance values in the editor', async () => {
    const tableRows = vi.fn().mockResolvedValue({
      rows: [{ ...row, matched_at: '2026-04-06T09:30:00.000Z', match_origin: 'rescan' }],
      total: 1,
      columns: [
        ...key,
        { name: 'matched_at', type: 'TEXT', pk: false },
        { name: 'match_origin', type: 'TEXT', pk: false }
      ]
    })
    fakeBridge({ db: { tableRows } })
    renderTables()
    await screen.findByText('rescan')

    expect(screen.getByRole('button', { name: 'Delete row' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Edit row' }))
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByLabelText(/^match_origin/)).toHaveProperty('value', 'rescan')
    expect(within(dialog).getByLabelText(/^matched_at/)).toHaveProperty(
      'value',
      '2026-04-06T09:30:00.000Z'
    )
  })

  it('offers neither on a table whose every column is in its key', async () => {
    const tableRows = vi.fn().mockResolvedValue({ rows: [row], total: 1, columns: key })
    fakeBridge({ db: { tableRows } })
    renderTables()
    await screen.findByText('sel-1')

    expect(screen.queryByRole('button', { name: 'Edit row' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Delete row' })).toBeNull()
  })
})

describe('DbTables row editor save failures (#1538)', () => {
  const reason = 'NOT NULL constraint failed: cases.value'
  const page0 = { rows: [{ id: '1', value: 'only-row' }], total: 1, columns }

  async function openEditor(name: 'Create' | 'Edit row'): Promise<HTMLElement> {
    fireEvent.click(screen.getByRole('button', { name }))
    return screen.findByRole('dialog')
  }

  function submit(dialog: HTMLElement, value: string) {
    fireEvent.change(within(dialog).getByLabelText(/^value/), { target: { value } })
    fireEvent.click(within(dialog).getByRole('button', { name: /^(Create|Save)$/ }))
  }

  // The closed editor stays in the DOM for its exit animation, about 600ms.
  async function editorGone() {
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull(), { timeout: 3000 })
  }

  it('shows why a create failed inside the editor only, and keeps the typed value', async () => {
    const createRow = vi.fn().mockRejectedValue(new Error(reason))
    fakeBridge({ db: { tableRows: vi.fn().mockResolvedValue(page0), createRow } })
    renderTables()
    await screen.findByText('only-row')

    const dialog = await openEditor('Create')
    const id = (within(dialog).getByLabelText(/^id/) as HTMLInputElement).value
    submit(dialog, 'typed')

    expect((await within(dialog).findByRole('alert')).textContent).toBe(reason)
    expect(screen.getAllByText(reason)).toHaveLength(1)
    expect(within(dialog).getByLabelText(/^value/)).toHaveProperty('value', 'typed')
    expect(within(dialog).getByLabelText(/^id/)).toHaveProperty('value', id)
    expect(createRow.mock.calls).toEqual([[{ table: 'cases', data: { id, value: 'typed' } }]])
  })

  it('shows why an edit failed inside the editor only, and keeps the typed value', async () => {
    const updateRow = vi.fn().mockRejectedValue(new Error(reason))
    fakeBridge({ db: { tableRows: vi.fn().mockResolvedValue(page0), updateRow } })
    renderTables()
    await screen.findByText('only-row')

    const dialog = await openEditor('Edit row')
    submit(dialog, 'typed')

    expect((await within(dialog).findByRole('alert')).textContent).toBe(reason)
    expect(screen.getAllByText(reason)).toHaveLength(1)
    expect(within(dialog).getByLabelText(/^value/)).toHaveProperty('value', 'typed')
    expect(updateRow.mock.calls).toEqual([
      [{ table: 'cases', pk: { id: '1' }, data: { value: 'typed' } }]
    ])
  })

  it('drops the reason when the editor is closed and reopened', async () => {
    const createRow = vi.fn().mockRejectedValue(new Error(reason))
    fakeBridge({ db: { tableRows: vi.fn().mockResolvedValue(page0), createRow } })
    renderTables()
    await screen.findByText('only-row')

    const dialog = await openEditor('Create')
    submit(dialog, 'typed')
    expect((await within(dialog).findByRole('alert')).textContent).toBe(reason)

    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await editorGone()
    expect(screen.queryByText(reason)).toBeNull()

    await openEditor('Create')
    expect(screen.queryByText(reason)).toBeNull()
  })

  it('drops the reason after a retry that succeeds', async () => {
    const createRow = vi.fn().mockRejectedValueOnce(new Error(reason)).mockResolvedValue({})
    fakeBridge({ db: { tableRows: vi.fn().mockResolvedValue(page0), createRow } })
    renderTables()
    await screen.findByText('only-row')

    const dialog = await openEditor('Create')
    submit(dialog, 'typed')
    expect((await within(dialog).findByRole('alert')).textContent).toBe(reason)

    submit(dialog, 'typed again')
    await editorGone()
    expect(createRow).toHaveBeenCalledTimes(2)
    expect(screen.queryByText(reason)).toBeNull()

    await openEditor('Create')
    expect(screen.queryByText(reason)).toBeNull()
  })

  it('shows the reason in the editor when a failed read has the same text', async () => {
    const tableRows = vi.fn().mockResolvedValueOnce(page0).mockRejectedValue(new Error(reason))
    const createRow = vi.fn().mockRejectedValue(new Error(reason))
    fakeBridge({ db: { tableRows, createRow } })
    const { client } = renderTables()
    await screen.findByText('only-row')
    await act(async () => {
      await client.invalidateQueries()
    })
    expect(await screen.findByText(reason)).toBeDefined()

    const dialog = await openEditor('Create')
    submit(dialog, 'typed')

    expect((await within(dialog).findByRole('alert')).textContent).toBe(reason)
  })

  it('keeps a save that fails after its editor closed out of the next editor', async () => {
    let fail: (err: Error) => void = () => {}
    const createRow = vi.fn(() => new Promise((_resolve, reject) => (fail = reject)))
    fakeBridge({ db: { tableRows: vi.fn().mockResolvedValue(page0), createRow } })
    renderTables()
    await screen.findByText('only-row')

    const first = await openEditor('Create')
    submit(first, 'typed')
    await waitFor(() => expect(createRow).toHaveBeenCalled())
    fireEvent.click(within(first).getByRole('button', { name: 'Cancel' }))
    await editorGone()

    const next = await openEditor('Edit row')
    await act(async () => fail(new Error(reason)))
    expect(within(next).queryByRole('alert')).toBeNull()
    expect(within(next).getByLabelText(/^value/)).toHaveProperty('value', 'only-row')
  })
})

describe('DbTables', () => {
  it('keeps the previous page of rows on screen while the next page is loading', async () => {
    // total: 51 with PAGE_SIZE 50 makes a second page reachable, so the Next
    // button is enabled after the first page resolves.
    const page0 = { rows: [{ id: '1', value: 'page-zero-row' }], total: 51, columns }
    let resolvePage1: (value: unknown) => void = () => {}
    const page1Pending = new Promise((resolve) => {
      resolvePage1 = resolve
    })

    const tableRows = vi.fn()
    tableRows.mockResolvedValueOnce(page0)
    tableRows.mockReturnValueOnce(page1Pending)
    fakeBridge({ db: { tableRows } })

    const { container } = renderTables()

    expect(await screen.findByText('page-zero-row')).toBeDefined()

    const nextButton = container.querySelector('svg.lucide-chevron-right')?.closest('button')
    expect(nextButton).toBeTruthy()
    fireEvent.click(nextButton!)

    await waitFor(() => expect(tableRows).toHaveBeenCalledTimes(2))
    // Confirms the page really did advance (offset 50 = page 1) while the
    // first page's row is still on screen, rather than the assertion below
    // passing merely because nothing happened.
    expect(tableRows).toHaveBeenNthCalledWith(2, { table: 'cases', offset: 50, limit: 50 })
    expect(screen.getByText('page-zero-row')).toBeDefined()

    resolvePage1({ rows: [{ id: '2', value: 'page-one-row' }], total: 51, columns })

    expect(await screen.findByText('page-one-row')).toBeDefined()
    expect(screen.queryByText('page-zero-row')).toBeNull()
  })

  it('shows nothing from the previous table while a different table loads', async () => {
    const casesPage = { rows: [{ id: '1', value: 'cases-row' }], total: 1, columns }

    const tableRows = vi.fn()
    tableRows.mockResolvedValueOnce(casesPage)
    tableRows.mockReturnValueOnce(new Promise(() => {}))
    fakeBridge({ db: { tableRows } })

    renderTables()

    expect(await screen.findByText('cases-row')).toBeDefined()

    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'notes' } })

    await waitFor(() =>
      expect(tableRows).toHaveBeenNthCalledWith(2, { table: 'notes', offset: 0, limit: 50 })
    )
    // The held page stops at the table boundary. Nothing marks a held frame as
    // stale — rows, headings and the row count all come from the old table's
    // result — while the selector above it already reads the new table.
    expect(screen.queryByText('cases-row')).toBeNull()
    expect(screen.getByText('Loading...')).toBeDefined()
  })

  it('shows a live read failure and a failed write at the same time', async () => {
    const page0 = { rows: [{ id: '1', value: 'only-row' }], total: 1, columns }

    const tableRows = vi.fn()
    tableRows.mockResolvedValueOnce(page0)
    tableRows.mockRejectedValue(new Error('database disk image is malformed'))
    const deleteRow = vi.fn().mockRejectedValue(new Error('FOREIGN KEY constraint failed'))
    fakeBridge({ db: { tableRows, deleteRow } })

    const { client } = renderTables()

    expect(await screen.findByText('only-row')).toBeDefined()

    await act(async () => {
      await client.invalidateQueries()
    })

    expect(await screen.findByText('database disk image is malformed')).toBeDefined()
    // A failed refetch keeps the last good rows on screen, which is what leaves
    // a row there to click while the table can no longer be read.
    expect(screen.getByText('only-row')).toBeDefined()

    fireEvent.click(screen.getByTitle('Delete'))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }))

    // The banner is the only surface that gives a failed delete's reason, so
    // suppressing it behind the read error would hide that reason. Both stay up.
    expect(await screen.findByText('FOREIGN KEY constraint failed')).toBeDefined()
    expect(screen.getByText('database disk image is malformed')).toBeDefined()
    expect(screen.getByText('only-row')).toBeDefined()
  })

  it('keeps the write failure up across a read recovery rather than re-raising it later', async () => {
    const page0 = { rows: [{ id: '1', value: 'only-row' }], total: 1, columns }

    const tableRows = vi.fn()
    tableRows.mockResolvedValueOnce(page0)
    tableRows.mockRejectedValueOnce(new Error('database disk image is malformed'))
    tableRows.mockResolvedValue(page0)
    const deleteRow = vi.fn().mockRejectedValue(new Error('FOREIGN KEY constraint failed'))
    fakeBridge({ db: { tableRows, deleteRow } })

    const { client } = renderTables()

    expect(await screen.findByText('only-row')).toBeDefined()

    await act(async () => {
      await client.invalidateQueries()
    })
    expect(await screen.findByText('database disk image is malformed')).toBeDefined()

    fireEvent.click(screen.getByTitle('Delete'))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }))
    expect(await screen.findByText('FOREIGN KEY constraint failed')).toBeDefined()

    // The write error is cleared only by a table/page change or a later
    // success, so holding it back during the outage would not discard it — it
    // would appear for the first time here, beside freshly loaded rows and
    // attached to a click from minutes ago. Showing it throughout is what
    // keeps it anchored to when it happened.
    await act(async () => {
      await client.invalidateQueries()
    })

    await waitFor(() => expect(screen.queryByText('database disk image is malformed')).toBeNull())
    expect(screen.getByText('FOREIGN KEY constraint failed')).toBeDefined()
  })

  it('shows one banner when the read and the write fail with the same message', async () => {
    const page0 = { rows: [{ id: '1', value: 'only-row' }], total: 1, columns }
    const malformed = 'database disk image is malformed'

    const tableRows = vi.fn()
    tableRows.mockResolvedValueOnce(page0)
    tableRows.mockRejectedValue(new Error(malformed))
    const deleteRow = vi.fn().mockRejectedValue(new Error(malformed))
    fakeBridge({ db: { tableRows, deleteRow } })

    const { client } = renderTables()

    expect(await screen.findByText('only-row')).toBeDefined()

    // Read first, then write, so both are provably live when the banners are
    // counted — asserting on the message alone would otherwise be satisfied by
    // the moment when only one of the two had arrived.
    await act(async () => {
      await client.invalidateQueries()
    })
    await waitFor(() =>
      expect(client.getQueryState(queryKeys.dbTableRows('cases', 0, 50))?.status).toBe('error')
    )

    fireEvent.click(screen.getByTitle('Delete'))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(deleteRow).toHaveBeenCalled())
    await act(async () => {})

    // One SQLite fault broke the delete and the refetch it triggered. That is
    // one problem, and printing it twice would read as two.
    expect(screen.getAllByText(malformed)).toHaveLength(1)
  })
})
