// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import type {
  DiagnosticsSnapshot,
  StorageProbeReport,
  UnreconciledDeletionReport
} from '@shared/types'

// hoisted: the component is imported statically below, so the sonner mock has
// to be in place before notify's own top-level import of it runs.
const toastFns = vi.hoisted(() => ({
  error: vi.fn(),
  warning: vi.fn(),
  success: vi.fn(),
  info: vi.fn()
}))
vi.mock('sonner', () => ({ toast: toastFns }))

// Strips the animation-only props (they are not valid DOM attributes) and
// forwards the rest — Button renders through motion.button, so dropping props
// here would silently drop its onClick.
vi.mock('motion/react', async () => {
  const React = await import('react')
  const motion = new Proxy(
    {},
    {
      get: (_, tag: string) =>
        React.forwardRef<HTMLElement, Record<string, unknown> & { children?: ReactNode }>(
          ({ children, ...props }, ref) => {
            const {
              initial,
              animate,
              exit,
              transition,
              whileTap,
              whileHover,
              layout,
              ...domProps
            } = props
            void initial
            void animate
            void exit
            void transition
            void whileTap
            void whileHover
            void layout
            // forwardRef wraps P in PropsWithoutRef, which collapses an index-signature
            // props type through Omit and widens children to unknown. Narrow it back.
            return React.createElement(tag, { ...domProps, ref }, children as ReactNode)
          }
        )
    }
  )
  return { motion, AnimatePresence: ({ children }: { children: ReactNode }) => children }
})

import { DiagnosticsPanel } from '@renderer/components/settings/DiagnosticsPanel'
import { fakeBridge } from '../renderer/fakeBridge'

const STORAGE_ROOT = '/home/tester/Birdbrain'

const snapshot: DiagnosticsSnapshot = {
  generatedAt: '2026-08-04T10:00:00.000Z',
  app: {
    version: '1.2.3',
    electron: '38.0.0',
    chrome: '140.0.0',
    node: '20.20.2',
    platform: 'linux',
    arch: 'x64',
    packaged: false,
    installFormat: 'dev'
  },
  uptimeSeconds: 42,
  processes: [],
  eventLoop: { currentLagMs: 3, maxLagLastMinuteMs: 12, stalls: [] },
  storage: {
    storageRoot: STORAGE_ROOT,
    dbPath: `${STORAGE_ROOT}/birdbrain.db`,
    dbSizeBytes: 2048,
    walSizeBytes: 0
  },
  data: {
    schemaVersion: 42,
    latestSchemaVersion: 42,
    cases: 1,
    captures: 2,
    notes: 0,
    selectors: 0,
    extractedData: 0
  },
  slowOps: [],
  keyProtection: { signingKey: 'protected' },
  trustedTimestamping: { enabled: true },
  refusedLaunches: []
}

const cleanReport: UnreconciledDeletionReport = {
  generatedAt: '2026-08-04T10:00:00.000Z',
  available: true,
  casesScanned: 3,
  findings: [],
  unscanned: []
}

let log: ReturnType<typeof vi.fn>
let openPath: ReturnType<typeof vi.fn>
let openStorageRoot: ReturnType<typeof vi.fn>
let unreconciledDeletions: ReturnType<typeof vi.fn>

function renderPanel() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
  return render(<DiagnosticsPanel />, { wrapper: Wrapper })
}

async function clickStorageRoot() {
  fireEvent.click(await screen.findByText(STORAGE_ROOT))
}

describe('DiagnosticsPanel storage folder action', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    log = vi.fn().mockResolvedValue('cid-1')
    openPath = vi.fn().mockResolvedValue(undefined)
    openStorageRoot = vi.fn().mockResolvedValue(undefined)
    unreconciledDeletions = vi.fn().mockResolvedValue(cleanReport)
    fakeBridge({
      diagnostics: {
        get: vi.fn().mockResolvedValue(snapshot),
        log,
        openStorageRoot,
        unreconciledDeletions
      },
      shell: { openPath }
    })
  })

  afterEach(() => {
    cleanup()
  })

  it('puts exactly the two mock actions in the header and exports logs', async () => {
    const exportLogs = vi.fn().mockResolvedValue({ path: '/tmp/logs.zip' })
    fakeBridge({
      diagnostics: { get: vi.fn().mockResolvedValue(snapshot), unreconciledDeletions, exportLogs }
    })
    renderPanel()
    const heading = await screen.findByRole('heading', { name: 'Diagnostics' })
    const header = within(heading.parentElement!)
    expect(header.getAllByRole('button').map((button) => button.textContent)).toEqual([
      'Export logs',
      'Report a problem'
    ])
    expect(heading.querySelector('svg')).toBeNull()
    fireEvent.click(header.getByRole('button', { name: 'Export logs' }))
    await waitFor(() => expect(exportLogs).toHaveBeenCalledOnce())
    await waitFor(() => expect(toastFns.success).toHaveBeenCalled())
  })

  it('does not report cancelled exports as successful', async () => {
    fakeBridge({
      diagnostics: {
        get: vi.fn().mockResolvedValue(snapshot),
        unreconciledDeletions,
        exportLogs: vi.fn().mockResolvedValue(null)
      }
    })
    renderPanel()
    fireEvent.click(await screen.findByRole('button', { name: 'Export logs' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Export logs' })).toBeDefined())
    expect(toastFns.success).not.toHaveBeenCalled()
  })

  it('shows export failure and makes the action usable again', async () => {
    fakeBridge({
      diagnostics: {
        get: vi.fn().mockResolvedValue(snapshot),
        unreconciledDeletions,
        log,
        exportLogs: vi.fn().mockRejectedValue(new Error('Disk is full'))
      }
    })
    renderPanel()
    fireEvent.click(await screen.findByRole('button', { name: 'Export logs' }))
    await waitFor(() => expect(toastFns.error).toHaveBeenCalled())
    expect(
      (screen.getByRole('button', { name: 'Export logs' }) as HTMLButtonElement).disabled
    ).toBe(false)
  })

  // #654. On the same tab as the running copy's Version and Install values.
  it('lists each launch that found Birdbrain already open', async () => {
    const at = ['2026-08-04T09:30:00.000Z', '2026-08-03T18:00:00.000Z']
    fakeBridge({
      diagnostics: {
        get: vi.fn().mockResolvedValue({
          ...snapshot,
          refusedLaunches: [
            { at: at[0], version: '1.2.4', platform: 'linux', installFormat: 'appimage' },
            { at: at[1], version: '1.2.2', platform: 'linux', installFormat: 'deb' }
          ]
        }),
        unreconciledDeletions
      }
    })
    renderPanel()

    const heading = await screen.findByRole('heading', { name: 'Launches while already open' })
    const section = within(heading.parentElement!)
    expect(section.getAllByRole('listitem').map((row) => row.textContent)).toEqual([
      `${new Date(at[0]).toLocaleString()}Version 1.2.4 · appimage`,
      `${new Date(at[1]).toLocaleString()}Version 1.2.2 · deb`
    ])
    expect(
      section.getByText(
        'Birdbrain was already open, so each of these launches handed over to it and closed.'
      )
    ).toBeDefined()
    expect(screen.getByText('1.2.3')).toBeDefined()
  })

  it('leaves the section out when no launch found Birdbrain already open', async () => {
    renderPanel()
    await screen.findByText('Protected')
    expect(screen.queryByText('Launches while already open')).toBeNull()
  })

  it('shows the signing key as protected from the snapshot', async () => {
    renderPanel()
    expect(await screen.findByText('Protected')).toBeDefined()
  })

  it('flags an unprotected signing key and explains why', async () => {
    fakeBridge({
      diagnostics: {
        get: vi.fn().mockResolvedValue({
          ...snapshot,
          keyProtection: { signingKey: 'plaintext' }
        }),
        log,
        openStorageRoot,
        unreconciledDeletions
      },
      shell: { openPath }
    })
    renderPanel()
    expect(await screen.findByText('Unprotected')).toBeDefined()
    expect(
      screen.getByText(
        'Stored unencrypted: no OS credential store was available when it was made. Anything ' +
          'that can read this user’s files can sign with it.'
      )
    ).toBeDefined()
  })

  // #1169. The enabled state shows the state and no prose: three review rounds
  // each found the sentence describing the disclosure either over- or
  // understating it, so the panel no longer carries one and this pins its
  // absence. Settings → Operator is where the disclosure is described.
  it('shows the state with no disclosure prose while timestamping is on', async () => {
    renderPanel()
    expect(await screen.findByText('Enabled')).toBeDefined()
    expect(screen.queryByText(/content hash is sent/)).toBeNull()
    expect(screen.queryByText(/IP address and the time of the request/)).toBeNull()
  })

  it('states that nothing is sent when timestamping is declined', async () => {
    fakeBridge({
      diagnostics: {
        get: vi.fn().mockResolvedValue({
          ...snapshot,
          trustedTimestamping: { enabled: false }
        }),
        log,
        openStorageRoot,
        unreconciledDeletions
      },
      shell: { openPath }
    })
    renderPanel()
    expect(await screen.findByText('Disabled')).toBeDefined()
    const copy = await screen.findByText(/Nothing is sent to the timestamp authority/)
    // Scoped to new captures (#1169 review). Tokens obtained earlier still assert
    // trusted time in the badge and in every export, so a flat claim over the
    // installation's evidence would tell an operator their retained timestamps
    // assert nothing.
    expect(copy.textContent).toBe(
      'Nothing is sent to the timestamp authority. New Captures stay unstamped until you turn it ' +
        'on under Settings → Operator.'
    )
  })

  // #363: the root is opened on its own main-derived channel. The generic
  // shell:openPath is allowlist-gated and never held the root, so routing the
  // click there is exactly the always-fails behaviour this pins against.
  it('opens the storage folder via the diagnostics channel, never shell:openPath', async () => {
    renderPanel()
    await clickStorageRoot()

    await waitFor(() => expect(openStorageRoot).toHaveBeenCalledOnce())
    expect(openStorageRoot).toHaveBeenCalledWith()
    expect(openPath).not.toHaveBeenCalled()
    expect(toastFns.error).not.toHaveBeenCalled()
  })

  it('surfaces a rejected open and keeps the storage path out of the durable log', async () => {
    // The rejection embeds the storage path the way a real fs/shell error does.
    // Without it the assertion below passes even if notify serialised the whole
    // toast message, because a path-free message contains no path to find.
    openStorageRoot.mockRejectedValue(
      new Error(`EACCES: permission denied, scandir '${STORAGE_ROOT}'`)
    )
    renderPanel()
    await clickStorageRoot()

    await waitFor(() => expect(toastFns.error).toHaveBeenCalled())
    expect(toastFns.error.mock.calls[0][0]).toContain('EACCES: permission denied')
    // The path is deliberately NOT withheld from the toast: the toast is
    // ephemeral, the panel prints storageRoot verbatim as the button that was
    // just clicked, and #350's third criterion scopes the ban to durable
    // messages. Asserted so a future "sanitise this" edit turns red here.
    expect(toastFns.error.mock.calls[0][0]).toContain(STORAGE_ROOT)

    // notify writes the code and the cause's constructor name, never prose —
    // the path the operator sees in the toast must not reach the log file.
    await waitFor(() => expect(log).toHaveBeenCalled())
    const payload = JSON.stringify(log.mock.calls[0][0])
    expect(payload).not.toContain(STORAGE_ROOT)
    expect(payload).not.toContain('tester')
    expect(payload).toContain('"error":"Error"')
  })
})

// #921. The copied snapshot is what an operator pastes into a bug report, so a
// write that failed must say so rather than leave the previous clipboard to be
// pasted as this one.
describe('DiagnosticsPanel Copy report', () => {
  let unhandled: Mock<(reason: unknown) => void>

  function stubClipboard(writeText: ReturnType<typeof vi.fn>) {
    Object.defineProperty(window.navigator, 'clipboard', {
      value: { writeText },
      configurable: true
    })
  }

  beforeEach(() => {
    vi.clearAllMocks()
    log = vi.fn().mockResolvedValue('cid-1')
    fakeBridge({
      diagnostics: {
        get: vi.fn().mockResolvedValue(snapshot),
        log,
        unreconciledDeletions: vi.fn().mockResolvedValue(cleanReport)
      }
    })
    unhandled = vi.fn<(reason: unknown) => void>()
    process.on('unhandledRejection', unhandled)
  })

  afterEach(() => {
    process.off('unhandledRejection', unhandled)
    cleanup()
  })

  it('names the failed copy, logs it, and leaves the button unchanged', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('Document is not focused.'))
    stubClipboard(writeText)
    renderPanel()

    fireEvent.click(await screen.findByText('Copy report'))

    await waitFor(() => expect(toastFns.error).toHaveBeenCalled())
    expect(writeText).toHaveBeenCalledOnce()
    expect(toastFns.error.mock.calls[0][0]).toBe(
      "Couldn't copy the diagnostics report to your clipboard"
    )
    await waitFor(() => expect(log).toHaveBeenCalled())
    expect(log.mock.calls[0][0]).toMatchObject({ level: 'error', error: 'Error' })
    expect(screen.getByText('Copy report')).toBeDefined()
    expect(screen.queryByText('Copied')).toBeNull()
    // Node reports an unhandled rejection only after the microtask queue drains.
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(unhandled).not.toHaveBeenCalled()
  })

  it('shows Copied after a successful write, with no error', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    stubClipboard(writeText)
    fakeBridge({
      diagnostics: {
        get: vi.fn().mockResolvedValue({
          ...snapshot,
          slowOps: [
            { at: snapshot.generatedAt, kind: 'extract', detail: 'https://example.test/', ms: 900 }
          ]
        }),
        log,
        unreconciledDeletions: vi.fn().mockResolvedValue(cleanReport)
      }
    })
    renderPanel()

    fireEvent.click(await screen.findByText('Copy report'))

    expect(await screen.findByText('Copied')).toBeDefined()
    expect(writeText).toHaveBeenCalledOnce()
    // A slow operation's detail is a captured page URL, so it is blanked.
    const copied = JSON.parse(writeText.mock.calls[0][0] as string) as DiagnosticsSnapshot
    expect(copied.slowOps).toEqual([
      { at: snapshot.generatedAt, kind: 'extract', detail: '', ms: 900 }
    ])
    expect(toastFns.error).not.toHaveBeenCalled()
    expect(log).not.toHaveBeenCalled()
  })
})

// #622. The panel is the only surface for the crash artefact in wave 1, so its
// copy carries the whole ADR-0004 claim: what the scan established, and what it
// deliberately did not look at.
describe('DiagnosticsPanel unreconciled deletions', () => {
  const finding = {
    caseId: 'case-1',
    caseName: 'Operation Kingfisher',
    captureId: 'cap-abc-123',
    manifestIndex: 7,
    entryTimestamp: '2026-08-03T09:15:00.000Z',
    operatorName: 'A. Analyst',
    caseArchived: false
  }

  function mount(report: UnreconciledDeletionReport) {
    fakeBridge({
      diagnostics: {
        get: vi.fn().mockResolvedValue(snapshot),
        log: vi.fn().mockResolvedValue('cid-1'),
        openStorageRoot: vi.fn().mockResolvedValue(undefined),
        unreconciledDeletions: vi.fn().mockResolvedValue(report)
      },
      shell: { openPath: vi.fn() }
    })
    return renderPanel()
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    cleanup()
  })

  // Before the first result lands the section must not read as a clean scan.
  it('says it is still checking while the scan is in flight', async () => {
    fakeBridge({
      diagnostics: {
        get: vi.fn().mockResolvedValue(snapshot),
        log: vi.fn().mockResolvedValue('cid-1'),
        openStorageRoot: vi.fn().mockResolvedValue(undefined),
        unreconciledDeletions: vi.fn(() => new Promise(() => {}))
      },
      shell: { openPath: vi.fn() }
    })
    renderPanel()

    expect(await screen.findByText(/Checking case manifests against the database/)).toBeDefined()
    expect(screen.queryByText(/None found/)).toBeNull()
  })

  // The scan is off the 2s poll, so Refresh is the only way to re-run it.
  it('re-runs the scan alongside the snapshot when Refresh is clicked', async () => {
    const scan = vi.fn().mockResolvedValue(cleanReport)
    const get = vi.fn().mockResolvedValue(snapshot)
    fakeBridge({
      diagnostics: {
        get,
        log: vi.fn().mockResolvedValue('cid-1'),
        openStorageRoot: vi.fn().mockResolvedValue(undefined),
        unreconciledDeletions: scan
      },
      shell: { openPath: vi.fn() }
    })
    renderPanel()
    await screen.findByText(/None found/)
    expect(scan).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByText('Refresh'))

    await waitFor(() => expect(scan).toHaveBeenCalledTimes(2))
    expect(get.mock.calls.length).toBeGreaterThan(1)
  })

  it('states exactly what is known and the recovery action for a finding', async () => {
    mount({ ...cleanReport, casesScanned: 1, findings: [finding] })

    expect(await screen.findByText('cap-abc-123')).toBeDefined()
    expect(screen.getByText('#7')).toBeDefined()
    expect(screen.getByText('Operation Kingfisher')).toBeDefined()
    expect(screen.getByText(/Recorded deleted .* by A\. Analyst/)).toBeDefined()

    // The claim: chain verified, row present. The non-claim: on-disk files.
    expect(screen.getByText(/the case manifest chain verifies/)).toBeDefined()
    expect(screen.getByText(/whose row is still in the database/)).toBeDefined()
    expect(screen.getByText(/whether the capture.s files are still on disk/)).toBeDefined()
    expect(screen.getByText(/this check never reads them/)).toBeDefined()

    // The recovery action, and what it leaves in the Manifest.
    expect(
      screen.getByText(
        'To reconcile, delete the Capture again from its Case. That signs a new deletion entry ' +
          'and removes the row; the first entry stays in the Manifest.'
      )
    ).toBeDefined()
    expect(screen.queryByText(/is archived/)).toBeNull()
  })

  // #670. The scan covers archived cases and the case list leaves them out. A
  // delete does not check for one, and the app has no unarchive control (#2118).
  it('says why the Case list does not show an archived case, and asks for no unarchive', async () => {
    mount({ ...cleanReport, casesScanned: 1, findings: [{ ...finding, caseArchived: true }] })

    expect(await screen.findByText('cap-abc-123')).toBeDefined()
    expect(
      screen.getByText('This Case is archived, so the Case list does not show it.')
    ).toBeDefined()
    expect(screen.queryByText(/unarchiv/)).toBeNull()
  })

  it('shows the #580 reason on an entry that recorded one', async () => {
    mount({
      ...cleanReport,
      casesScanned: 1,
      findings: [{ ...finding, reason: 'pipeline self-test cleanup' }]
    })

    expect(await screen.findByText(/pipeline self-test cleanup/)).toBeDefined()
  })

  it('reports a clean scan as none found, naming how many cases were verified', async () => {
    mount(cleanReport)

    expect(
      await screen.findByText(
        'None found in 3 Cases whose Manifest chain verifies, archived ones included. Every ' +
          'Capture those Manifests record as deleted is gone from the database.'
      )
    ).toBeDefined()
    expect(screen.queryByText(/delete the Capture again/)).toBeNull()
  })

  it('reports a clean scan of one case in the singular', async () => {
    mount({ ...cleanReport, casesScanned: 1 })

    expect(
      await screen.findByText(
        'None found in 1 Case whose Manifest chain verifies, archived Cases included. Every ' +
          'Capture its Manifest records as deleted is gone from the database.'
      )
    ).toBeDefined()
  })

  // An empty findings list over a scan that never ran would read as "clean".
  it('says the scan did not run rather than none found when unavailable', async () => {
    mount({ ...cleanReport, available: false, casesScanned: 0 })

    expect(
      await screen.findByText('Not run: the database or the signing key was not available.')
    ).toBeDefined()
    expect(screen.queryByText(/None found/)).toBeNull()
  })

  // The finding asserts a valid chain; over a chain that does not verify the
  // panel must decline to assert anything at all about that case.
  it('names a case it could not scan and disclaims any finding about it', async () => {
    mount({
      ...cleanReport,
      casesScanned: 0,
      unscanned: [{ caseId: 'case-2', caseName: 'Broken Chain', reason: 'Entry hash mismatch' }]
    })

    expect(await screen.findByText('Not scanned')).toBeDefined()
    expect(screen.getByText('Broken Chain')).toBeDefined()
    expect(screen.getByText('Entry hash mismatch')).toBeDefined()
    expect(screen.getByText('Nothing is claimed about deletions in that Case.')).toBeDefined()
    // The clean bill has to be absent, the way it is for available: false. It
    // was not: the sentence keys only on findings.length, so the panel asserted
    // "every capture the manifests record as deleted is gone" across zero
    // scanned cases while naming a case it could not read.
    expect(screen.queryByText(/is gone from the database/)).toBeNull()
  })

  // A scan that covered something but not everything. The count is true and
  // worth showing; the claim about it is not, because it would extend to cases
  // the scan never read.
  it('withholds the clean bill when the scan skipped a case', async () => {
    mount({
      ...cleanReport,
      casesScanned: 2,
      unscanned: [{ caseId: 'case-9', caseName: 'Missing Manifest', reason: 'manifest is missing' }]
    })

    expect(
      await screen.findByText(
        'None found in 2 Cases whose Manifest chain verifies, archived ones included.'
      )
    ).toBeDefined()
    expect(screen.queryByText(/is gone from the database/)).toBeNull()
  })

  // Case names, capture ids and operator names are investigation data. The
  // clipboard is one keystroke from an issue tracker.
  it('keeps findings out of the Copy report payload', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(window.navigator, 'clipboard', {
      value: { writeText },
      configurable: true
    })
    mount({ ...cleanReport, casesScanned: 1, findings: [finding] })

    fireEvent.click(await screen.findByText('Copy report'))

    await waitFor(() => expect(writeText).toHaveBeenCalled())
    const copied = writeText.mock.calls[0][0] as string
    expect(copied).not.toContain('cap-abc-123')
    expect(copied).not.toContain('Operation Kingfisher')
    expect(copied).not.toContain('A. Analyst')
  })
})

// #1184. The self-test runs in a temporary folder, so this is the only place the
// app says whether the storage folder takes a write.
describe('DiagnosticsPanel storage folder check', () => {
  const WRITABLE = 'Writable: Birdbrain wrote, read back and removed a small test file here.'
  const CHECKING = 'Checking whether this folder is writable…'
  const PROBE_ERROR = `EACCES: permission denied, open '${STORAGE_ROOT}/.birdbrain-write-test-1'`

  const writable: StorageProbeReport = {
    storageRoot: STORAGE_ROOT,
    unusedConfiguredRoot: null,
    writable: true
  }
  const notWritable: StorageProbeReport = {
    storageRoot: STORAGE_ROOT,
    unusedConfiguredRoot: null,
    writable: false,
    error: { name: 'Error', message: PROBE_ERROR }
  }

  let get: ReturnType<typeof vi.fn>

  function mount(probeStorageRoot: ReturnType<typeof vi.fn>) {
    fakeBridge({
      diagnostics: {
        get,
        log,
        unreconciledDeletions: vi.fn().mockResolvedValue(cleanReport),
        probeStorageRoot
      }
    })
    return renderPanel()
  }

  beforeEach(() => {
    vi.clearAllMocks()
    log = vi.fn().mockResolvedValue('cid-1')
    get = vi.fn().mockResolvedValue(snapshot)
  })

  afterEach(() => {
    cleanup()
  })

  it('shows the storage folder as writable', async () => {
    mount(vi.fn().mockResolvedValue(writable))

    expect(await screen.findByText(WRITABLE)).toBeDefined()
    expect(screen.queryByText(/Not writable/)).toBeNull()
    expect(screen.queryByText(/the folder chosen under/)).toBeNull()
  })

  it('shows the error when the storage folder is not writable', async () => {
    mount(vi.fn().mockResolvedValue(notWritable))

    expect(await screen.findByText(`Not writable: ${PROBE_ERROR}`)).toBeDefined()
    expect(screen.queryByText(WRITABLE)).toBeNull()
  })

  it('checks on Refresh and not on the poll', async () => {
    const probe = vi.fn().mockResolvedValue(writable)
    mount(probe)
    await screen.findByText(WRITABLE)

    await waitFor(() => expect(get.mock.calls.length).toBeGreaterThan(1), { timeout: 5000 })
    expect(probe).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByText('Refresh'))
    await waitFor(() => expect(probe).toHaveBeenCalledTimes(2))
  })

  // The app's client keeps answers fresh for 30 seconds, so the test needs one that does too.
  it('checks again when the panel is reopened within 30 seconds', async () => {
    const probe = vi
      .fn()
      .mockResolvedValueOnce(writable)
      .mockImplementation(() => new Promise(() => {}))
    fakeBridge({
      diagnostics: {
        get,
        log,
        unreconciledDeletions: vi.fn().mockResolvedValue(cleanReport),
        probeStorageRoot: probe
      }
    })
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 30_000 } }
    })
    const panel = (
      <QueryClientProvider client={client}>
        <DiagnosticsPanel />
      </QueryClientProvider>
    )
    const first = render(panel)
    await screen.findByText(WRITABLE)
    first.unmount()

    render(panel)
    expect(await screen.findByText(CHECKING)).toBeDefined()
    expect(screen.queryByText(WRITABLE)).toBeNull()
    expect(probe).toHaveBeenCalledTimes(2)
  })

  it('does not show a pending check as writable', async () => {
    mount(vi.fn(() => new Promise(() => {})))

    expect(await screen.findByText(CHECKING)).toBeDefined()
    expect(screen.queryByText(WRITABLE)).toBeNull()
  })

  it('drops the earlier result while Refresh runs and after it rejects', async () => {
    let reject: (err: Error) => void = () => {}
    const probe = vi
      .fn()
      .mockResolvedValueOnce(writable)
      .mockImplementationOnce(() => new Promise((_, r) => (reject = r)))
    mount(probe)
    await screen.findByText(WRITABLE)

    fireEvent.click(screen.getByText('Refresh'))
    expect(await screen.findByText(CHECKING)).toBeDefined()
    expect(screen.queryByText(WRITABLE)).toBeNull()

    reject(new Error('no answer'))
    expect(
      await screen.findByText('Could not check whether this folder is writable: no answer')
    ).toBeDefined()
    expect(screen.queryByText(WRITABLE)).toBeNull()
    expect(toastFns.error).not.toHaveBeenCalled()
  })

  it('says when the configured folder is not the one in use', async () => {
    mount(vi.fn().mockResolvedValue({ ...writable, unusedConfiguredRoot: '/mnt/evidence' }))

    expect(
      await screen.findByText(
        `Birdbrain is using ${STORAGE_ROOT}, not /mnt/evidence, the folder chosen under ` +
          'Settings → Storage. It switches at the next start, if it can open or create that folder.'
      )
    ).toBeDefined()
    expect(screen.getByText(WRITABLE)).toBeDefined()
  })

  it.each([
    ['a folder that is not writable', () => Promise.resolve(notWritable)],
    ['a check that failed', () => Promise.reject(new Error(PROBE_ERROR))]
  ])('keeps the error text out of the Copy report text for %s', async (_state, answer) => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(window.navigator, 'clipboard', {
      value: { writeText },
      configurable: true
    })
    mount(vi.fn(answer))
    await screen.findByText(/EACCES: permission denied/)

    fireEvent.click(screen.getByText('Copy report'))

    await waitFor(() => expect(writeText).toHaveBeenCalledOnce())
    const copied = writeText.mock.calls[0][0] as string
    expect(copied).not.toContain('EACCES')
    expect(copied).not.toContain(STORAGE_ROOT)
  })
})
