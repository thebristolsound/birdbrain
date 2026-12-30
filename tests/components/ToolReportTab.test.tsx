// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, within, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { Capture } from '@shared/types'
import { bridgePath } from '@shared/birdbrainApi'
import {
  IPC_CHANNELS,
  type BackgroundJobState,
  type BackgroundJobView,
  type EnqueueResult
} from '@shared/ipc'
import { ToolReportTab } from '@renderer/components/data/ToolReportTab'
import type { ReportReading, ToolReportOutcome } from '@renderer/components/data/toolReportModel'
import type { ToolReportRecorder } from '@renderer/components/data/useToolReportRecorder'
import { useToolReportCapture } from '@renderer/components/data/useToolReportCapture'
import { queryKeys } from '@renderer/lib/api/keys'
import { followWaitingJobs } from '@renderer/lib/api/recapture'
import { settleVpnWarning, useVpnWarningStore } from '@renderer/lib/vpnWarning'
import type { AdapterDescription, ToolReportRecord } from '../../src/packages/tool-report/index'
import { fakeBridge, quietVpnWarning } from '../renderer/fakeBridge'

vi.mock('@renderer/lib/notify', () => ({
  notify: { error: vi.fn(), warn: vi.fn(), success: vi.fn(), info: vi.fn() }
}))

const MAIGRET: AdapterDescription = {
  id: 'maigret-ndjson',
  version: 1,
  tool: 'Maigret',
  identifierKind: 'handle'
}

// Pinned literals for the held-mark and absent-field known-answer tests: one address the Case
// holds (under another case and a trailing slash), two it does not, and one record with no
// address and no identifier.
const RECORDS: ToolReportRecord[] = [
  {
    site: 'harborboard.example',
    address: 'https://harborboard.example/members/quayside_dana',
    identifier: 'quayside_dana',
    similar: false,
    line: 1
  },
  {
    site: 'ferrylog.example',
    address: 'https://FERRYLOG.example/u/quayside_dana/',
    identifier: 'quayside_dana',
    similar: false,
    line: 2
  },
  { site: 'pierchat.example', address: null, identifier: null, similar: null, line: 3 },
  {
    site: 'tidepool.example',
    address: 'https://tidepool.example/@quayside.dana',
    identifier: 'quayside.dana',
    similar: false,
    line: 4
  }
]

const HELD: Capture = {
  id: 'cap-12',
  caseId: 'case1',
  url: 'https://ferrylog.example/u/quayside_dana',
  title: 'ferrylog',
  hash: 'h',
  timestamp: '2026-12-01T09:00:00.000Z',
  createdAt: '2026-12-01T09:00:00.000Z',
  format: 'mhtml',
  method: 'extension',
  exhibitNumber: 12,
  exhibitCitation: '12'
}

// The Case coming to hold another fixture address, as a Capture of it lands.
const heldAt = (id: string, url: string): Capture => ({ ...HELD, id, url, exhibitCitation: id })

const RECORDED = {
  kind: 'recorded',
  recordedAt: '2026-12-01T10:02:00.000Z',
  earlierVersion: null,
  newerVersion: null
} as const

const list = (
  records: ToolReportRecord[],
  reading: ReportReading = { kind: 'pooled' }
): ToolReportOutcome & { place: 'list' } => ({
  place: 'list',
  report: { ok: true, adapter: MAIGRET, records },
  reading
})

// The records the list shows at full width. jsdom applies no container query, so a record
// outside the chosen filter is read by the class that hides it at that width.
const listed = () =>
  within(screen.getByTestId('tool-report-list'))
    .getAllByRole('row')
    .slice(1)
    .filter((row) => !row.className.split(' ').includes('@2xl/report:hidden'))
    .map((row) => row.getAttribute('data-testid'))

interface HarnessProps {
  outcome: Parameters<typeof ToolReportTab>[0]['outcome']
  captures: Capture[]
  recorder: ToolReportRecorder
  onOpenCapture: (id: string) => void
  // The selected row, and whether the strip shows this tab, as the Data screen sets them.
  rowId: string
  shown: boolean
}

function Harness({ rowId, shown, ...tab }: HarnessProps) {
  const capture = useToolReportCapture('case1', rowId)
  return shown ? <ToolReportTab {...tab} capture={capture} /> : null
}

let stopFollowing: (() => void) | undefined

function renderTab({
  outcome,
  captures = [HELD],
  recorder = { record: vi.fn(), pending: false, failure: null },
  onOpenCapture = vi.fn()
}: {
  outcome: HarnessProps['outcome']
  captures?: Capture[]
  recorder?: ToolReportRecorder
  onOpenCapture?: (id: string) => void
}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  // As useServerStatus follows the jobs for the whole app.
  stopFollowing = followWaitingJobs(client)
  let props: HarnessProps = {
    outcome,
    captures,
    recorder,
    onOpenCapture,
    rowId: 'staged-1',
    shown: true
  }
  const view = render(
    <QueryClientProvider client={client}>
      <Harness {...props} />
    </QueryClientProvider>
  )
  const rerender = (next: Partial<HarnessProps>) => {
    props = { ...props, ...next }
    view.rerender(
      <QueryClientProvider client={client}>
        <Harness {...props} />
      </QueryClientProvider>
    )
  }
  return { onOpenCapture, rerender, client }
}

// Every Wayback method on the bridge, stubbed so a call to any of them is seen.
function waybackStubs() {
  const methods = Object.values(IPC_CHANNELS)
    .map((channel) => bridgePath(channel))
    .filter((path) => path.startsWith('wayback.'))
    .map((path) => path.slice('wayback.'.length))
  return Object.fromEntries(methods.map((method) => [method, vi.fn(async () => null)]))
}

const noJobs = async () => []

function enqueueStub(rejected: { url: string; reason: string }[] = []) {
  return vi.fn(async ({ urls }: { urls: string[] }) => ({
    batchId: 'b1',
    accepted: urls.length - rejected.length,
    jobIds: [],
    rejected
  }))
}

// The recapture bridge with a job list, and `emit` for main's `event:recaptureJob`.
function jobBridge(listJobs: () => Promise<BackgroundJobView[]>, recapture = {}) {
  let push: (job: BackgroundJobView) => void = () => {}
  const list = vi.fn(listJobs)
  fakeBridge({
    recapture: { listJobs: list, ...recapture },
    egress: quietVpnWarning(),
    onRecaptureJob: (callback: typeof push) => {
      push = callback
      return () => {}
    }
  })
  return { list, emit: (...jobs: BackgroundJobView[]) => act(async () => jobs.forEach(push)) }
}

function job(jobId: string, url: string, state: BackgroundJobState, caseId = 'case1') {
  const view: BackgroundJobView = {
    jobId,
    batchId: 'b1',
    caseId,
    url,
    state,
    attempts: 0,
    queuedAt: '2026-12-28T09:00:00.000Z'
  }
  return view
}

afterEach(() => {
  stopFollowing?.()
  cleanup()
  vi.restoreAllMocks()
})

describe('ToolReportTab states (#2443, frames 2 to 4)', () => {
  // Frame 9 on #2299.
  it('says that a recorded list it cannot show is not an empty report', () => {
    fakeBridge({ recapture: { listJobs: noJobs } })
    renderTab({ outcome: { place: 'unshown', reason: 'The recorded list is not shown.' } })
    expect(screen.getByTestId('tool-report-refused').textContent).toBe(
      'The recorded list is not shown. This is not an empty report.'
    )
  })

  it('says the file is being read, whole or not at all', () => {
    fakeBridge({ recapture: { listJobs: noJobs } })
    renderTab({ outcome: undefined })
    expect(screen.getByTestId('tool-report-reading').textContent).toContain(
      'Reading the file. A report is read whole or not at all.'
    )
  })

  it('shows a refusal with its reason and no records', () => {
    fakeBridge({ recapture: { listJobs: noJobs } })
    renderTab({
      outcome: {
        place: 'refused',
        reason: 'The stored file does not match its recorded hash.'
      }
    })
    expect(screen.getByTestId('tool-report-refused').textContent).toBe(
      'Not read as a tool report. The stored file does not match its recorded hash. ' +
        'No records are shown.'
    )
    expect(screen.queryByRole('table')).toBeNull()
    expect(screen.queryByRole('checkbox')).toBeNull()
  })

  it('shows a zero-record reading with its adapter and count, and offers no Capture', () => {
    fakeBridge({ recapture: { listJobs: noJobs } })
    renderTab({ outcome: list([]) })
    expect(screen.getByTestId('tool-report-empty').textContent).toContain(
      'Read by the Maigret adapter maigret-ndjson.v1: 0 records. Nothing to capture.'
    )
    expect((screen.getByTestId('tool-report-capture') as HTMLButtonElement).disabled).toBe(true)
    expect(screen.queryByRole('checkbox')).toBeNull()
  })
})

describe('ToolReportTab list (#2443, frame 1)', () => {
  it('shows the records, the adapter, the not anchored label and the preview notice', () => {
    fakeBridge({ recapture: { listJobs: noJobs } })
    renderTab({ outcome: list(RECORDS) })
    expect(screen.getByTestId('tool-report-not-anchored').textContent).toBe('not anchored')
    expect(screen.getByTestId('tool-report-adapter').textContent).toBe(
      'Preview · read by the Maigret adapter maigret-ndjson.v1'
    )
    expect(screen.getByTestId('tool-report-notice').textContent).toBe(
      'A Capture made from a preview carries no record of this report. Commit the file to keep one.'
    )
    // Sorted by site.
    const rows = within(screen.getByTestId('tool-report-list')).getAllByRole('row').slice(1)
    expect(rows.map((row) => row.getAttribute('data-testid'))).toEqual([
      'tool-report-record-1',
      'tool-report-record-0',
      'tool-report-record-2',
      'tool-report-record-3'
    ])
    expect(screen.getByTestId('tool-report-filter-all').textContent).toBe('All 4')
    expect(screen.getByTestId('tool-report-filter-new').textContent).toBe('Not in this Case 2')
    expect(screen.getByTestId('tool-report-filter-held').textContent).toBe('In this Case 1')
    expect(screen.getByTestId('tool-report-filter-no-address').textContent).toBe('No address 1')
  })

  // #2299. Maigret's own dossier leaves such a page out of the accounts it found.
  it('marks a page of similar names in the row and counts it in the notice', () => {
    fakeBridge({ recapture: { listJobs: noJobs } })
    const similar = { ...RECORDS[3], similar: true }
    const { rerender } = renderTab({ outcome: list([...RECORDS.slice(0, 3), similar], RECORDED) })
    const row = (key: number) => screen.getByTestId(`tool-report-record-${key}`).textContent
    expect(row(3)).toContain('similar to quayside.dana')
    for (const key of [0, 1, 2]) expect(row(key)).not.toContain('similar')
    const notice = () => screen.getByTestId('tool-report-notice').textContent
    expect(notice()).toBe(
      'This list is stored, and the Manifest holds its hash. ' +
        'A Capture made from it carries no record of this report. ' +
        'Maigret marks 1 of these records as a page of similar names, not as an account.'
    )
    rerender({ outcome: list([{ ...RECORDS[0], similar: true }, similar]) })
    expect(notice()).toBe(
      'A Capture made from a preview carries no record of this report. ' +
        'Commit the file to keep one. ' +
        'Maigret marks 2 of these records as pages of similar names, not as accounts.'
    )
  })

  // #2299. Committing a committed file again is not on offer.
  it.each<[ReportReading & { kind: 'preview' }, string]>([
    [
      { kind: 'preview', recording: 'possible' },
      'This preview is not stored. A Capture made from it carries no record of this report. ' +
        'Choose Read as tool report in Properties to store the list.'
    ],
    [
      { kind: 'preview', recording: 'other-member' },
      'Only the installation that added this Exhibit can record a reading. ' +
        'This preview is not stored.'
    ],
    [
      { kind: 'preview', recording: 'unconfirmed' },
      'This preview is not stored. A Capture made from it carries no record of this report.'
    ]
  ])('says that a committed file’s preview is not stored: %o', (reading, notice) => {
    fakeBridge({ recapture: { listJobs: noJobs } })
    renderTab({ outcome: list(RECORDS, reading) })
    expect(screen.getByTestId('tool-report-not-anchored').textContent).toBe('not anchored')
    expect(screen.getByTestId('tool-report-adapter').textContent).toBe(
      'Preview · read by the Maigret adapter maigret-ndjson.v1'
    )
    expect(screen.getByTestId('tool-report-notice').textContent).toBe(notice)
    expect(screen.queryByTestId('tool-report-newer')).toBeNull()
  })

  // Frame 6.
  it('shows a recorded list as anchored, with its time, and no reading beside it', () => {
    fakeBridge({ recapture: { listJobs: noJobs } })
    renderTab({ outcome: list(RECORDS, RECORDED) })
    expect(screen.getByTestId('tool-report-anchored').textContent).toBe('anchored')
    expect(screen.queryByTestId('tool-report-not-anchored')).toBeNull()
    expect(screen.getByTestId('tool-report-adapter').textContent).toBe(
      'Recorded Dec 1, 2026 10:02:00 UTC · Maigret adapter maigret-ndjson.v1'
    )
    expect(screen.getByTestId('tool-report-notice').textContent).toBe(
      'This list is stored, and the Manifest holds its hash. ' +
        'A Capture made from it carries no record of this report.'
    )
    expect(screen.queryByTestId('tool-report-earlier')).toBeNull()
    expect(screen.queryByTestId('tool-report-newer')).toBeNull()
  })

  it.each([
    ['with records', RECORDS],
    ['with none', []]
  ])('names the earlier reading and offers the newer adapter, %s', (_name, records) => {
    fakeBridge({ recapture: { listJobs: noJobs } })
    const recorder = { record: vi.fn(), pending: false, failure: 'Why. Nothing was recorded.' }
    const reading = { ...RECORDED, earlierVersion: 0, newerVersion: 2 }
    renderTab({ outcome: list(records, reading), recorder })
    expect(screen.getByTestId('tool-report-anchored')).toBeTruthy()
    expect(screen.getByTestId('tool-report-earlier').textContent).toBe(
      'An earlier reading, v0, is in the Manifest.'
    )
    expect(screen.getByTestId('tool-report-newer').textContent).toBe(
      'This version of Birdbrain has the Maigret adapter maigret-ndjson.v2. ' +
        'Its reading is added beside this one; neither is replaced.' +
        'Read with v2Why. Nothing was recorded.'
    )
    fireEvent.click(screen.getByTestId('tool-report-read-newer'))
    expect(recorder.record).toHaveBeenCalledOnce()
  })

  it('marks exactly the record whose address the Case holds, and opens that Capture', () => {
    fakeBridge({ recapture: { listJobs: noJobs } })
    const { onOpenCapture } = renderTab({ outcome: list(RECORDS) })
    const marks = screen.getAllByTestId(/^tool-report-held-/)
    expect(marks.map((mark) => mark.getAttribute('data-testid'))).toEqual(['tool-report-held-1'])
    expect(marks[0].textContent).toBe('Capture 12')
    expect(marks[0].tagName).toBe('BUTTON')
    const held = within(screen.getByTestId('tool-report-record-1'))
    expect((held.getByRole('checkbox') as HTMLInputElement).disabled).toBe(true)
    expect(held.getByRole('checkbox').getAttribute('aria-label')).toBe('Already in this Case')
    fireEvent.click(marks[0])
    expect(onOpenCapture).toHaveBeenCalledWith('cap-12')
  })

  it('lists a record with no address and no identifier, and offers no Capture for it', async () => {
    const enqueue = enqueueStub()
    fakeBridge({ recapture: { listJobs: noJobs, enqueue }, egress: quietVpnWarning() })
    renderTab({ outcome: list(RECORDS) })
    const absent = within(screen.getByTestId('tool-report-record-2'))
    expect(absent.getByText('pierchat.example')).toBeTruthy()
    expect(absent.getByText('No address')).toBeTruthy()
    expect(absent.getByText('No identifier')).toBeTruthy()
    const box = absent.getByRole('checkbox') as HTMLInputElement
    expect(box.disabled).toBe(true)
    expect(box.getAttribute('aria-label')).toBe('No address')

    fireEvent.click(screen.getByTestId('tool-report-select-all'))
    fireEvent.click(screen.getByTestId('tool-report-capture'))
    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1))
    expect(enqueue.mock.calls[0][0].urls).toEqual([
      'https://harborboard.example/members/quayside_dana',
      'https://tidepool.example/@quayside.dana'
    ])
  })

  it('selects all but the held and addressless records, and words the all-selected state', () => {
    fakeBridge({ recapture: { listJobs: noJobs } })
    renderTab({ outcome: list(RECORDS) })
    expect(screen.getByTestId('tool-report-selected').textContent).toBe('0 selected')
    expect(screen.getByTestId('tool-report-select-all').textContent).toBe(
      'Select all 2 not in this Case'
    )
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select harborboard.example' }))
    expect(screen.getByTestId('tool-report-selected').textContent).toBe('1 selected')
    const header = screen.getByRole('checkbox', {
      name: 'Select all not in this Case'
    }) as HTMLInputElement
    expect(header.indeterminate).toBe(true)
    expect(screen.getByTestId('tool-report-capture').textContent).toBe('Capture 1')

    fireEvent.click(header)
    expect(screen.getByTestId('tool-report-selected').textContent).toBe(
      'All 2 not in this Case selected'
    )
    expect(header.checked).toBe(true)
    expect(screen.getByTestId('tool-report-capture').textContent).toBe('Capture 2')
    expect(screen.getByTestId('tool-report-record-1').className).not.toContain('bg-accent-subtle')

    fireEvent.click(screen.getByTestId('tool-report-select-all'))
    expect(screen.getByTestId('tool-report-select-all').textContent).toBe(
      'Select all 2 not in this Case'
    )
    expect(screen.getByTestId('tool-report-selected').textContent).toBe('0 selected')

    fireEvent.click(screen.getByRole('checkbox', { name: 'Select tidepool.example' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select tidepool.example' }))
    expect(screen.getByTestId('tool-report-selected').textContent).toBe('0 selected')
    fireEvent.click(header)
    fireEvent.click(header)
    expect(header.checked).toBe(false)
  })

  it('narrows the list to one filter, and disables a filter with nothing under it', () => {
    fakeBridge({ recapture: { listJobs: noJobs } })
    renderTab({ outcome: list(RECORDS.filter(({ address }) => address !== null)) })
    expect(
      (screen.getByTestId('tool-report-filter-no-address') as HTMLButtonElement).disabled
    ).toBe(true)
    fireEvent.click(screen.getByTestId('tool-report-filter-held'))
    expect(screen.getByTestId('tool-report-filter-held').getAttribute('aria-pressed')).toBe('true')
    expect(listed()).toEqual(['tool-report-record-1'])
  })

  // Frame 5 draws no filters, so the narrow layout cannot leave one hiding records.
  it('hides a record outside the chosen filter only at the width that shows the filters', () => {
    fakeBridge({ recapture: { listJobs: noJobs } })
    renderTab({ outcome: list(RECORDS) })
    const filters = screen.getByRole('group', { name: 'Show records' })
    expect(filters.className.split(' ')).toEqual(
      expect.arrayContaining(['hidden', '@2xl/report:inline-flex'])
    )
    fireEvent.click(screen.getByTestId('tool-report-filter-held'))
    const rows = within(screen.getByTestId('tool-report-list')).getAllByRole('row').slice(1)
    expect(rows.map((row) => row.getAttribute('data-testid'))).toEqual([
      'tool-report-record-1',
      'tool-report-record-0',
      'tool-report-record-2',
      'tool-report-record-3'
    ])
    for (const row of rows.slice(1)) {
      const classes = row.className.split(' ')
      expect(classes).toContain('@2xl/report:hidden')
      expect(classes).not.toContain('hidden')
    }
  })

  it('offers no select-all when every address is held', () => {
    fakeBridge({ recapture: { listJobs: noJobs } })
    renderTab({ outcome: list([RECORDS[1]]) })
    expect(screen.queryByTestId('tool-report-select-all')).toBeNull()
    expect(
      (screen.getByRole('checkbox', { name: 'Select all not in this Case' }) as HTMLInputElement)
        .disabled
    ).toBe(true)
  })

  it('reads 0 selected, not all selected, when every address is held', () => {
    fakeBridge({ recapture: { listJobs: noJobs } })
    renderTab({ outcome: list([RECORDS[1]]) })
    expect(screen.getByTestId('tool-report-selected').textContent).toBe('0 selected')
    expect(
      (screen.getByRole('checkbox', { name: 'Select all not in this Case' }) as HTMLInputElement)
        .checked
    ).toBe(false)
  })

  it('stops counting a selected record once the Case holds its address', () => {
    fakeBridge({ recapture: { listJobs: noJobs } })
    const { rerender } = renderTab({ outcome: list(RECORDS) })
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select tidepool.example' }))
    expect(screen.getByTestId('tool-report-selected').textContent).toBe('1 selected')

    rerender({ captures: [HELD, heldAt('cap-13', RECORDS[3].address!)] })
    expect(screen.getByTestId('tool-report-selected').textContent).toBe('0 selected')
    const capture = screen.getByTestId('tool-report-capture') as HTMLButtonElement
    expect([capture.textContent, capture.disabled]).toEqual(['Capture', true])
  })

  it('ticks exactly the selected records, and no longer one the Case comes to hold', () => {
    fakeBridge({ recapture: { listJobs: noJobs } })
    const { rerender } = renderTab({ outcome: list(RECORDS) })
    const ticked = () =>
      within(screen.getByTestId('tool-report-list'))
        .getAllByRole('row')
        .slice(1)
        .filter((row) => (within(row).getByRole('checkbox') as HTMLInputElement).checked)
        .map((row) => row.getAttribute('data-testid'))
    expect(ticked()).toEqual([])

    fireEvent.click(screen.getByRole('checkbox', { name: 'Select tidepool.example' }))
    expect(ticked()).toEqual(['tool-report-record-3'])
    rerender({ captures: [HELD, heldAt('cap-13', RECORDS[3].address!)] })
    expect(ticked()).toEqual([])
  })

  it('returns to All when the chosen filter has no record left under it', () => {
    fakeBridge({ recapture: { listJobs: noJobs } })
    const { rerender } = renderTab({ outcome: list(RECORDS) })
    fireEvent.click(screen.getByTestId('tool-report-filter-new'))
    expect(listed()).toEqual(['tool-report-record-0', 'tool-report-record-3'])

    rerender({
      captures: [HELD, heldAt('cap-13', RECORDS[0].address!), heldAt('cap-14', RECORDS[3].address!)]
    })
    expect(screen.getByTestId('tool-report-filter-all').getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByTestId('tool-report-filter-new').getAttribute('aria-pressed')).toBe('false')
    expect(listed()).toEqual([
      'tool-report-record-1',
      'tool-report-record-0',
      'tool-report-record-2',
      'tool-report-record-3'
    ])
  })
})

describe('ToolReportTab Capture (#2443)', () => {
  it('asks the VPN warning before it queues the selected addresses', async () => {
    const enqueue = enqueueStub()
    const egress = quietVpnWarning()
    fakeBridge({ recapture: { listJobs: noJobs, enqueue }, egress })
    renderTab({ outcome: list(RECORDS) })
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select tidepool.example' }))
    fireEvent.click(screen.getByTestId('tool-report-capture'))
    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1))
    expect(egress.checkVpnWarning).toHaveBeenCalledWith({ caseId: 'case1' }, 'site')
    expect(egress.checkVpnWarning.mock.invocationCallOrder[0]).toBeLessThan(
      enqueue.mock.invocationCallOrder[0]
    )
    expect(enqueue).toHaveBeenCalledWith({
      urls: ['https://tidepool.example/@quayside.dana'],
      caseId: 'case1',
      supersedesCaptureId: undefined,
      linkedFrom: undefined
    })
    expect((await screen.findByTestId('tool-report-sent')).textContent).toBe('1 queued')
    expect(screen.getByTestId('tool-report-selected').textContent).toBe('0 selected')
  })

  it('sends nothing when the Operator stops at the VPN warning', async () => {
    const enqueue = enqueueStub()
    fakeBridge({
      recapture: { listJobs: noJobs, enqueue },
      egress: { checkVpnWarning: vi.fn(async () => ({ caseId: 'case1', warn: true })) }
    })
    renderTab({ outcome: list(RECORDS) })
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select tidepool.example' }))
    fireEvent.click(screen.getByTestId('tool-report-capture'))
    await waitFor(() => expect(useVpnWarningStore.getState().open).toBe(true))
    settleVpnWarning('dismiss')
    await waitFor(() =>
      expect((screen.getByTestId('tool-report-capture') as HTMLButtonElement).disabled).toBe(false)
    )
    expect(enqueue).not.toHaveBeenCalled()
    expect(screen.queryByTestId('tool-report-sent')).toBeNull()
  })

  // The strip unmounts the tab when another of the row's tabs is opened.
  function pendingEnqueue() {
    let answer!: (result: EnqueueResult) => void
    const enqueue = vi.fn(
      () =>
        new Promise<EnqueueResult>((resolve) => {
          answer = resolve
        })
    )
    fakeBridge({ recapture: { listJobs: noJobs, enqueue }, egress: quietVpnWarning() })
    const settle = () =>
      act(async () =>
        answer({ batchId: 'b1', accepted: 0, jobIds: [], rejected: [{ url: TIDE, reason: WHY }] })
      )
    return { enqueue, settle }
  }
  const TIDE = 'https://tidepool.example/@quayside.dana'
  const WHY = 'Points at a loopback address'

  it('shows main’s reasons when the tab unmounts before the queue answers and mounts again', async () => {
    const { enqueue, settle } = pendingEnqueue()
    const { rerender } = renderTab({ outcome: list(RECORDS) })
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select tidepool.example' }))
    fireEvent.click(screen.getByTestId('tool-report-capture'))
    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1))

    rerender({ shown: false })
    await settle()
    rerender({ shown: true })
    expect(text(screen.getByTestId('tool-report-sent'))).toContain('0 queued, 1 rejected')
    expect(text(screen.getByTestId('tool-report-rejections'))).toBe(`${TIDE}: ${WHY}`)
  })

  it('drops an answer that arrives after another row was selected', async () => {
    const { enqueue, settle } = pendingEnqueue()
    const { rerender } = renderTab({ outcome: list(RECORDS) })
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select tidepool.example' }))
    fireEvent.click(screen.getByTestId('tool-report-capture'))
    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1))

    rerender({ rowId: 'staged-2' })
    await settle()
    expect(screen.queryByTestId('tool-report-sent')).toBeNull()
    rerender({ rowId: 'staged-1' })
    expect(screen.queryByTestId('tool-report-sent')).toBeNull()
  })

  // jsdom applies no layout, so this reads the floors the smallest window relies on; the
  // screenshots at 900 by 600 show them on screen.
  it('floors the panel at its heading and one reason when main rejects, and the records at one line', async () => {
    const enqueue = enqueueStub([{ url: TIDE, reason: WHY }])
    enqueue.mockResolvedValueOnce({ batchId: 'b0', accepted: 1, jobIds: [], rejected: [] })
    fakeBridge({ recapture: { listJobs: noJobs, enqueue }, egress: quietVpnWarning() })
    renderTab({ outcome: list(RECORDS) })
    expect(screen.getByTestId('tool-report-list').className.split(' ')).toContain('min-h-6')
    const panel = async (heading: string) => {
      fireEvent.click(screen.getByRole('checkbox', { name: 'Select tidepool.example' }))
      fireEvent.click(screen.getByTestId('tool-report-capture'))
      await waitFor(() => expect(text(screen.queryByTestId('tool-report-sent'))).toBe(heading))
      return screen.getByTestId('tool-report-sent').className.split(' ')
    }

    const queued = await panel('1 queued')
    expect([queued.includes('min-h-8'), queued.includes('min-h-14')]).toEqual([true, false])
    const rejected = await panel(`0 queued, 1 rejected${TIDE}: ${WHY}`)
    expect(rejected).toEqual(expect.arrayContaining(['max-h-32', 'min-h-14']))
  })
})

describe('ToolReportTab addresses that choose their page after the hash sign (#2449)', () => {
  it('offers Capture for a page after #/ when the Case holds only the plain page', async () => {
    const PROFILE = 'https://b.example/#/profile/alice'
    const enqueue = enqueueStub()
    fakeBridge({ recapture: { listJobs: noJobs, enqueue }, egress: quietVpnWarning() })
    renderTab({
      outcome: list([
        { site: 'b.example', address: PROFILE, identifier: 'alice', similar: null, line: 1 }
      ]),
      captures: [heldAt('12', 'https://b.example/')]
    })
    expect(screen.queryByTestId('tool-report-held-0')).toBeNull()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select b.example' }))
    fireEvent.click(screen.getByTestId('tool-report-capture'))
    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1))
    expect(enqueue.mock.calls[0][0].urls).toEqual([PROFILE])
  })
})

describe('ToolReportTab queued records (#2448)', () => {
  const HARBOR = RECORDS[0].address!
  const TIDE = RECORDS[3].address!
  const box = (key: number) =>
    within(screen.getByTestId(`tool-report-record-${key}`)).getByRole(
      'checkbox'
    ) as HTMLInputElement
  const queued = () =>
    screen.queryAllByTestId(/^tool-report-queued-/).map((mark) => mark.getAttribute('data-testid'))
  const filter = (id: string) => text(screen.getByTestId(`tool-report-filter-${id}`))
  const UNKNOWN =
    'Birdbrain cannot tell which records are queued, because the list of waiting Captures ' +
    'could not be read.'

  it('reads each accepted record as Queued after Capture, and Select all skips it', async () => {
    const enqueue = enqueueStub()
    const { emit } = jobBridge(async () => [], { enqueue })
    renderTab({ outcome: list(RECORDS) })
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select tidepool.example' }))
    fireEvent.click(screen.getByTestId('tool-report-capture'))
    await screen.findByTestId('tool-report-sent')
    await emit(job('j1', TIDE, 'queued'))

    await waitFor(() => expect(queued()).toEqual(['tool-report-queued-3']))
    expect(text(screen.getByTestId('tool-report-queued-3'))).toBe('Queued')
    expect([box(3).disabled, box(3).getAttribute('aria-label')]).toEqual([true, 'Already queued'])
    // The narrow layout shows the mark in the address's place, as it does the held mark.
    const narrow = (key: number) =>
      within(screen.getByTestId(`tool-report-record-${key}`))
        .getAllByRole('cell')
        .slice(-2)
        .map((cell) => !cell.className.split(' ').includes('hidden'))
    const [ADDRESS, MARK] = [
      [true, false],
      [false, true]
    ]
    expect([0, 1, 3].map(narrow)).toEqual([ADDRESS, MARK, MARK])
    expect(filter('queued')).toBe('Queued 1')
    expect(filter('new')).toBe('Not in this Case 1')

    fireEvent.click(screen.getByTestId('tool-report-select-all'))
    fireEvent.click(screen.getByTestId('tool-report-capture'))
    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(2))
    expect(enqueue.mock.calls.map(([{ urls }]) => urls)).toEqual([[TIDE], [HARBOR]])
  })

  it('reads a record as held once its Capture is stored', async () => {
    const { emit } = jobBridge(async () => [job('j1', TIDE, 'running')])
    const { rerender } = renderTab({ outcome: list(RECORDS) })
    await waitFor(() => expect(queued()).toEqual(['tool-report-queued-3']))
    // Main sends the Capture before the job's end.
    rerender({ captures: [HELD, heldAt('13', TIDE)] })
    expect(queued()).toEqual([])
    await emit(job('j1', TIDE, 'stored'))
    expect(text(screen.getByTestId('tool-report-held-3'))).toBe('Capture 13')
    expect(box(3).disabled).toBe(true)
  })

  it.each(['failed', 'skipped', 'cancelled'] as const)(
    'can select a record again when its job is %s',
    async (state) => {
      const { emit } = jobBridge(async () => [job('j1', TIDE, 'queued')])
      renderTab({ outcome: list(RECORDS) })
      await waitFor(() => expect(box(3).disabled).toBe(true))
      await emit(job('j1', TIDE, state))
      await waitFor(() => expect(box(3).disabled).toBe(false))
      expect(queued()).toEqual([])
    }
  )

  // The planner's decision on #2448: the held mark keeps comparing stored addresses.
  it('can select a record again when a redirect stored its Capture under another address', async () => {
    const { emit } = jobBridge(async () => [job('j1', TIDE, 'queued')])
    const { rerender } = renderTab({ outcome: list(RECORDS) })
    await waitFor(() => expect(box(3).disabled).toBe(true))
    rerender({ captures: [HELD, heldAt('13', 'https://tidepool.example/login')] })
    await emit(job('j1', TIDE, 'stored'))
    await waitFor(() => expect(box(3).disabled).toBe(false))
    expect(screen.queryByTestId('tool-report-held-3')).toBeNull()
  })

  it('still reads Queued after leaving the tab and coming back', async () => {
    const { emit } = jobBridge(async () => [])
    const { rerender } = renderTab({ outcome: list(RECORDS) })
    await act(async () => {})
    rerender({ shown: false })
    await emit(job('j1', TIDE, 'queued'))
    rerender({ shown: true })
    await waitFor(() => expect(queued()).toEqual(['tool-report-queued-3']))
  })

  // After a restart the jobs left waiting are `held`; the list also keeps jobs that ended.
  it('reads the jobs a restart left waiting, and no job that ended', async () => {
    const { list: listJobs } = jobBridge(async () => [
      job('j1', TIDE, 'held'),
      job('j2', HARBOR, 'failed'),
      job('j3', HARBOR, 'stored')
    ])
    renderTab({ outcome: list(RECORDS) })
    await waitFor(() => expect(queued()).toEqual(['tool-report-queued-3']))
    expect(box(0).disabled).toBe(false)
    expect(listJobs.mock.calls).toEqual([[{ caseId: 'case1' }]])
  })

  it('reads an address queued from another screen, for this Case and no other', async () => {
    const { emit } = jobBridge(async () => [])
    renderTab({ outcome: list(RECORDS) })
    await act(async () => {})
    await emit(job('j1', TIDE, 'queued', 'case2'), job('j2', HARBOR, 'queued'))
    await waitFor(() => expect(queued()).toEqual(['tool-report-queued-0']))
    expect(box(3).disabled).toBe(false)
  })

  it('reads every record that shares the queued address as Queued', async () => {
    const twin = { ...RECORDS[3], address: 'https://TIDEPOOL.example/@quayside.dana/', line: 5 }
    jobBridge(async () => [job('j1', TIDE, 'queued')])
    renderTab({ outcome: list([...RECORDS, twin]) })
    await waitFor(() => expect(queued()).toEqual(['tool-report-queued-3', 'tool-report-queued-4']))
  })

  it('keeps records selectable and says so when the job list cannot be read, until a Retry', async () => {
    const { list: listJobs } = jobBridge(async () => [job('j1', TIDE, 'queued')])
    listJobs.mockRejectedValueOnce(new Error('database is locked'))
    renderTab({ outcome: list(RECORDS) })
    const notice = await screen.findByTestId('tool-report-queue-unread')
    expect(text(notice)).toContain(UNKNOWN)
    expect([box(0).disabled, box(3).disabled]).toEqual([false, false])

    fireEvent.click(within(notice).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(queued()).toEqual(['tool-report-queued-3']))
    expect(screen.queryByTestId('tool-report-queue-unread')).toBeNull()
  })

  // A mark from an earlier read would keep a record disabled with nothing on screen to say why.
  it('drops the marks and says so when a later read of the job list fails', async () => {
    const { list: listJobs } = jobBridge(async () => [job('j1', TIDE, 'queued')])
    const { client } = renderTab({ outcome: list(RECORDS) })
    await waitFor(() => expect(box(3).disabled).toBe(true))
    listJobs.mockRejectedValueOnce(new Error('database is locked'))
    await act(() => client.invalidateQueries({ queryKey: queryKeys.waitingJobs('case1') }))
    expect(text(await screen.findByTestId('tool-report-queue-unread'))).toContain(UNKNOWN)
    expect(box(3).disabled).toBe(false)
    expect(queued()).toEqual([])
  })
})

// The guarantees table of the adapter design: an address reaches the network only through
// the queue, and text from a report is never run or rendered as markup.
describe('ToolReportTab hostile content (#2443)', () => {
  const TAG = '<img src="x" onerror="window.__toolReportRan = true">'
  const HOSTILE: ToolReportRecord[] = [
    { site: TAG, address: 'file:///etc/passwd', identifier: '<b>dana</b>', similar: null, line: 1 },
    {
      site: 'script.example',
      address: 'javascript:alert(1)',
      identifier: 'dana',
      similar: null,
      line: 2
    },
    {
      site: 'loop.example',
      address: 'http://127.0.0.1:19845/',
      identifier: 'dana',
      similar: null,
      line: 3
    }
  ]
  const REASONS = [
    { url: 'file:///etc/passwd', reason: 'Only http/https URLs supported' },
    { url: 'javascript:alert(1)', reason: 'Only http/https URLs supported' },
    { url: 'http://127.0.0.1:19845/', reason: 'Points at a loopback address' }
  ]

  it('renders every field as text, fetches nothing, and sends the addresses only to the queue', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const xhrSpy = vi.spyOn(XMLHttpRequest.prototype, 'open')
    const wayback = waybackStubs()
    const enqueue = enqueueStub(REASONS)
    fakeBridge({ recapture: { listJobs: noJobs, enqueue }, egress: quietVpnWarning(), wayback })
    renderTab({ outcome: list(HOSTILE), captures: [] })

    const tab = screen.getByTestId('tool-report')
    expect(within(tab).getByText(TAG)).toBeTruthy()
    expect(within(tab).getByText('<b>dana</b>')).toBeTruthy()
    for (const { url } of REASONS) expect(within(tab).getByText(url).tagName).toBe('SPAN')
    expect(tab.querySelectorAll('a, img, script, iframe, [href], [src]')).toHaveLength(0)
    expect((window as unknown as { __toolReportRan?: boolean }).__toolReportRan).toBeUndefined()

    fireEvent.click(screen.getByTestId('tool-report-select-all'))
    fireEvent.click(screen.getByTestId('tool-report-capture'))
    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1))
    expect(enqueue.mock.calls[0][0].urls).toEqual([
      'file:///etc/passwd',
      'http://127.0.0.1:19845/',
      'javascript:alert(1)'
    ])

    const sent = await screen.findByTestId('tool-report-sent')
    expect(text(sent)).toContain('0 queued, 3 rejected')
    const rejections = within(screen.getByTestId('tool-report-rejections'))
      .getAllByRole('listitem')
      .map((item) => item.textContent)
    expect(rejections).toEqual([
      'file:///etc/passwd: Only http/https URLs supported',
      'javascript:alert(1): Only http/https URLs supported',
      'http://127.0.0.1:19845/: Points at a loopback address'
    ])

    expect(Object.keys(wayback).length).toBeGreaterThan(0)
    for (const method of Object.values(wayback)) expect(method).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(xhrSpy).not.toHaveBeenCalled()
  })
})

function text(node: Element | null): string {
  return node?.textContent ?? ''
}
