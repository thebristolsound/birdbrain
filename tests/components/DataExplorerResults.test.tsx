// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import type { ExhibitVerification } from '@shared/types'
import type { CaseManifestSnapshot } from '@shared/manifestSnapshot'

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ caseId: 'case1' }),
  useNavigate: () => vi.fn()
}))
vi.mock('@renderer/lib/notify', () => ({
  notify: { error: vi.fn(), warn: vi.fn(), success: vi.fn(), info: vi.fn() }
}))

import { DataExplorer } from '@renderer/components/dashboard/cases/DataExplorer'
import { certRole, commonName, parseHeaders } from '@renderer/components/data/HeadersTlsTab'
import { splitLine, highlightRegex } from '@renderer/components/data/ExtractedTextTab'
import { useAppStore } from '@renderer/stores/appStore'
import { fakeBridge } from '../renderer/fakeBridge'
import { CAPTURE_A, CAPTURES, HASH_A, INVENTORY, LEDGER_PDF } from '../renderer/dataFixtures'

const SNAPSHOT: CaseManifestSnapshot = {
  caseId: 'case1',
  entries: [
    {
      index: 0,
      parsed: true,
      entry: {
        type: 'capture',
        captureId: 'cap-a',
        caseId: 'case1',
        url: 'https://example.com/page',
        timestamp: '2026-09-01T10:00:00.000Z',
        contentHash: HASH_A,
        sizeBytes: 2048,
        operatorId: 'op',
        operatorName: 'Op',
        toolVersion: '1.0.0',
        index: 0,
        prevHash: '',
        schemaVersion: 2,
        entryHash: 'e'.repeat(64)
      }
    },
    {
      index: 1,
      parsed: true,
      entry: {
        type: 'derivation',
        caseId: 'case1',
        parentExhibitId: 'cap-a',
        parentContentHash: HASH_A,
        derivation: 'thumbnail',
        derivationToolVersion: '1.0.0',
        outputHash: 'c'.repeat(64),
        outputPath: 'case1/cap-a_thumb.jpg',
        timestamp: '2026-09-01T10:00:05.000Z',
        operatorId: 'op',
        operatorName: 'Op',
        toolVersion: '1.0.0',
        index: 1,
        prevHash: 'e'.repeat(64),
        schemaVersion: 3,
        entryHash: 'f'.repeat(64)
      }
    }
  ],
  chain: { valid: true },
  signers: [{ fromIndex: 0, toIndex: 1, fingerprint: 'ab'.repeat(32), source: 'local' }],
  head: { index: 1, entryHash: 'f'.repeat(64) },
  citationRule: { prefixed: false, localMemberCode: null }
}

const SELECTORS = [
  {
    id: 's1',
    caseId: 'case1',
    pattern: 'proton',
    isRegex: false,
    enabled: true,
    label: 'proton.me'
  },
  { id: 's2', caseId: 'case1', pattern: 'bc1q\\w+', isRegex: true, enabled: true }
]

let verify: ReturnType<typeof vi.fn>
let matchingCaptures: ReturnType<typeof vi.fn>
let getContent: ReturnType<typeof vi.fn>
let snapshotStub: CaseManifestSnapshot

function renderExplorer() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
  return render(<DataExplorer />, { wrapper: Wrapper })
}

function text(node: Element | ChildNode | null | undefined): string {
  return node?.textContent ?? ''
}

async function tree() {
  return within(await screen.findByRole('tree', { name: 'Case data' }))
}

async function select(key: string) {
  fireEvent.click(
    (await tree()).getByTestId(`data-tree-node-${key}`).querySelector('button:last-of-type')!
  )
}

/** The screen on its Files list; it opens on the Summary. */
async function openFiles() {
  renderExplorer()
  await select('data-sources')
}

const MATCHED_CAPTURE = { ...CAPTURES[0], lastVerifiedStatus: 'verified' as const }

/** One Capture that matched, so no file has a problem of its own. */
function onlyMatchedCapture() {
  window.birdbrain.exhibits.inventory = vi.fn(async () => ({ caseId: 'case1', rows: [CAPTURE_A] }))
  window.birdbrain.captures.list = vi.fn(async () => [MATCHED_CAPTURE])
}

const tabNames = () => screen.getAllByRole('tab').map(text)
const notes = () => screen.queryAllByTestId('artifact-note').map(text)
const check = (id: string) => text(screen.getByTestId(`last-check-${id}`))

beforeEach(() => {
  snapshotStub = SNAPSHOT
  verify = vi.fn(async (_caseId: string, exhibitId: string): Promise<ExhibitVerification> => ({
    exhibitId,
    caseId: 'case1',
    kind: 'capture',
    status: exhibitId === 'cap-a' ? 'verified' : 'legacy',
    derived:
      exhibitId === 'cap-a'
        ? [{ derivedFileId: 'thumb-a', derivation: 'thumbnail', status: 'verified' }]
        : []
  }))
  matchingCaptures = vi.fn(async () => ['cap-legacy'])
  getContent = vi.fn(async (id: string, type: string) =>
    id === 'cap-a' && type === 'txt' ? 'first line\nmail me at proton.me today\nlast' : null
  )
  fakeBridge({
    exhibits: {
      inventory: vi.fn(async () => ({ caseId: 'case1', rows: INVENTORY })),
      verify
    },
    captures: {
      list: vi.fn(async () =>
        CAPTURES.map((c) =>
          c.id === 'cap-a'
            ? {
                ...c,
                httpStatus: 200,
                headers: JSON.stringify({ server: 'nginx', 'content-type': 'text/html' }),
                tlsCertChain: {
                  url: 'https://example.com/page',
                  refetchedAt: '2026-09-01T10:00:02.000Z',
                  chain: [
                    {
                      subject: 'CN=example.com',
                      issuer: 'CN=Test CA',
                      validFrom: '2026-01-01',
                      validTo: '2027-01-01',
                      fingerprint256: 'ab'.repeat(32),
                      serialNumber: '1',
                      subjectAltNames: ['example.com']
                    }
                  ]
                }
              }
            : c
        )
      ),
      getContent
    },
    selectors: {
      list: vi.fn(async () => SELECTORS),
      matchCounts: vi.fn(async () => ({ s1: 1 })),
      matchingCaptures
    },
    manifest: { snapshot: vi.fn(async () => snapshotStub) },
    extractedData: { count: vi.fn(async () => 5) }
  })
})

afterEach(() => {
  cleanup()
  useAppStore.setState({ exhibitChecks: {} })
})

describe('DataExplorer results and tabs (#1150)', () => {
  it('leads with the text of a Capture, and gives a tab to everything else it holds', async () => {
    await openFiles()
    fireEvent.click(await screen.findByTestId('artifact-row-cap-a'))
    const strip = within(await screen.findByTestId('artifact-tabs'))
    // No MHTML parts tab: the fixture names no stored MHTML, and a tab with no data is absent.
    await waitFor(() =>
      expect(tabNames()).toEqual(['Text', 'Details', 'Headers & TLS', 'Manifest'])
    )
    expect(strip.getByRole('tab', { name: 'Text' }).getAttribute('aria-selected')).toBe('true')
    const textTab = within(strip.getByTestId('extracted-text-tab'))
    expect(text(textTab.getByText('mail me at proton.me today'))).toBeTruthy()
    expect(getContent).toHaveBeenCalledWith('cap-a', 'txt')

    fireEvent.click(strip.getByRole('tab', { name: 'Headers & TLS' }))
    const headers = within(strip.getByTestId('headers-tls-tab'))
    expect(text(headers.getByText('server').nextSibling)).toBe('nginx')
    expect(text(headers.getByTestId('tls-section'))).toContain(
      'Fetched from https://example.com/page at 2026-09-01 10:00:02 UTC, in a separate connection ' +
        'after the Capture. It does not show which certificate the captured page used.'
    )

    fireEvent.click(strip.getByRole('tab', { name: 'Manifest' }))
    const ledger = within(strip.getByTestId('manifest-ledger-tab'))
    expect(ledger.getByTestId('ledger-row-0').getAttribute('data-entry-type')).toBe('capture')
    expect(ledger.getByTestId('ledger-row-1').getAttribute('data-entry-type')).toBe('derivation')
    expect(text(ledger.getByTestId('chain-verdict'))).toBe('Manifest check passed, 2 entries')
  })

  it('lists only the entries that name the file in its tab, with a route to them all', async () => {
    const [capture, other] = SNAPSHOT.entries
    if (!other.parsed || other.entry.type !== 'derivation') throw new Error('fixture shape')
    snapshotStub = {
      ...SNAPSHOT,
      entries: [
        capture,
        {
          ...other,
          entry: { ...other.entry, parentExhibitId: 'cap-other', outputHash: 'd'.repeat(64) }
        }
      ]
    }
    await openFiles()
    fireEvent.click(await screen.findByTestId('artifact-row-cap-a'))
    fireEvent.click(await screen.findByRole('tab', { name: 'Manifest' }))
    const ledger = within(await screen.findByTestId('manifest-ledger-tab'))
    expect(ledger.getByTestId('ledger-row-0')).toBeTruthy()
    expect(ledger.queryByTestId('ledger-row-1')).toBeNull()
    const heads = () =>
      Array.from(ledger.getByTestId('ledger-rows').firstElementChild?.children ?? []).map(text)
    expect(heads()).toEqual(['Entry', 'Time (UTC)', 'Event', 'By', 'About'])
    fireEvent.click(ledger.getByTestId('ledger-technical'))
    expect(heads().slice(5)).toEqual(['Entry hash', 'Previous hash'])

    fireEvent.click(ledger.getByTestId('ledger-show-all'))
    const view = within(await screen.findByTestId('manifest-ledger-view'))
    expect(view.getByTestId('ledger-row-1')).toBeTruthy()
  })

  it('gives a legacy Capture with no text and no headers only the Details tab', async () => {
    await openFiles()
    fireEvent.click(await screen.findByTestId('artifact-row-cap-legacy'))
    await waitFor(() => expect(getContent).toHaveBeenCalledWith('cap-legacy', 'txt'))
    await waitFor(() => expect(tabNames()).toEqual(['Details']))
  })

  it('filters the table to a Selector’s matched Exhibits with no snippet, and highlights the text', async () => {
    renderExplorer()
    const rail = await tree()
    await waitFor(() => expect(rail.getByLabelText('Expand Selector matches')).toBeTruthy())
    fireEvent.click(rail.getByLabelText('Expand Selector matches'))
    expect(text(rail.getByTestId('data-tree-count-keyword:s1'))).toBe('1')
    expect(text(rail.getByTestId('data-tree-node-keyword:s2'))).toContain('bc1q\\w+')

    await select('keyword:s1')
    expect(screen.getByTestId('data-node-title').textContent).toBe('Matches for proton.me')
    await waitFor(() => expect(matchingCaptures).toHaveBeenCalledWith('case1', ['s1']))
    expect(await screen.findByTestId('artifact-row-cap-legacy')).toBeTruthy()
    expect(screen.queryByTestId('artifact-row-cap-a')).toBeNull()
    expect(screen.queryByTestId('artifact-row-thumb-a')).toBeNull()
    expect(screen.queryByTestId('text-hit')).toBeNull()

    // The highlight is live from the Selector when a row with text is open.
    matchingCaptures.mockResolvedValue(['cap-a'])
    await select('data-sources')
    await select('keyword:s1')
    fireEvent.click(await screen.findByTestId('artifact-row-cap-a'))
    fireEvent.click(await screen.findByRole('tab', { name: 'Text' }))
    expect((await screen.findAllByTestId('text-hit')).map((m) => m.textContent)).toEqual(['proton'])
  })

  it('runs Verify all in sequence with its progress, and then lists what is still wrong', async () => {
    renderExplorer()
    await select('integrity-exceptions')
    const counts = () => text(screen.getByTestId('problem-counts'))
    // Persisted state: cap-a changed. cap-legacy has no file on disk.
    expect(counts()).toBe('2 of 2 Exhibits have a problem.')
    expect([check('cap-a'), check('cap-legacy')]).toEqual(['Changed', 'Missing'])

    // Sequential (X37): the second verify is not requested until the first
    // resolves, and the progress counter advances between them.
    let releaseFirst: (() => void) | undefined
    const firstDone = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const original = verify.getMockImplementation() as (
      caseId: string,
      exhibitId: string
    ) => Promise<ExhibitVerification>
    verify.mockImplementation(async (caseId: string, exhibitId: string) => {
      if (exhibitId === 'cap-a') await firstDone
      return original(caseId, exhibitId)
    })
    fireEvent.click(screen.getByTestId('verify-all'))
    await waitFor(() => expect(verify).toHaveBeenCalledTimes(1))
    expect(text(screen.getByTestId('verify-all-progress'))).toBe('0 of 2')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(verify).toHaveBeenCalledTimes(1)
    releaseFirst!()
    await waitFor(() => expect(verify).toHaveBeenCalledTimes(2))
    // One call for each Exhibit, in inventory order, never for the pool.
    expect(verify.mock.calls.map((c) => c[1])).toEqual(['cap-a', 'cap-legacy'])
    await waitFor(() =>
      expect(counts()).toBe('1 of 2 Exhibits has a problem. 1 matched when last checked.')
    )
    expect(screen.queryByTestId('artifact-row-cap-a')).toBeNull()
    expect(text((await tree()).getByTestId('data-tree-count-integrity-exceptions'))).toBe('1')
  })

  it('opens on a Summary whose lines lead to what they name', async () => {
    verify.mockImplementation(async (_caseId: string, exhibitId: string) => ({
      exhibitId,
      caseId: 'case1',
      kind: 'capture',
      status: exhibitId === 'cap-a' ? 'tampered' : 'verified'
    }))
    renderExplorer()
    const summary = within(await screen.findByTestId('summary-view'))
    expect(text(await summary.findByTestId('summary-line-changed'))).toBe(
      'Example pageThe stored file does not match its recorded hash'
    )
    expect(text(summary.getByTestId('summary-line-missing-now'))).toBe(
      'Old pageThe stored file is not on disk'
    )
    expect(text(summary.getByTestId('summary-line-staged'))).toBe('1 file is not committed')
    expect(text(summary.getByTestId('summary-line-s1'))).toBe('proton.me')
    expect(summary.queryByTestId('summary-line-s2')).toBeNull()

    fireEvent.click(summary.getByTestId('summary-line-changed'))
    expect(screen.getByTestId('data-node-title').textContent).toBe('Example page')
    await waitFor(() =>
      expect(notes()).toEqual(['A stored file of this Capture does not match its recorded hash.'])
    )

    await select('summary')
    fireEvent.click(screen.getByTestId('summary-line-staged'))
    expect(screen.getByTestId('data-node-title').textContent).toBe('Uncommitted files')
    await select('summary')
    fireEvent.click(screen.getByTestId('summary-line-s1'))
    expect(screen.getByTestId('data-node-title').textContent).toBe('Matches for proton.me')
  })

  it('puts a failed Manifest check first, in the Summary, in the tree and under Problems', async () => {
    snapshotStub = {
      ...SNAPSHOT,
      chain: { valid: false, brokenAt: 1, reason: 'hash mismatch' },
      signers: []
    }
    renderExplorer()
    const line = await screen.findByTestId('summary-line-manifest')
    expect(text(line)).toBe('The Manifest check failed at entry 1Hash mismatch')
    expect(
      screen.getByTestId('summary-problems').querySelector('[data-testid^="summary-line-"]')
    ).toBe(line)
    expect((await tree()).getByRole('img', { name: 'Has problems' })).toBeTruthy()
    await select('integrity-exceptions')
    expect(text(screen.getByTestId('problem-counts'))).toContain(
      'The Manifest check failed at entry 1. Hash mismatch.'
    )
  })

  it('marks Problems when this version cannot check the Manifest, with no file to count', async () => {
    onlyMatchedCapture()
    snapshotStub = {
      ...SNAPSHOT,
      chain: { valid: false, unsupported: { index: 1, supportedSchemaVersion: 3 } },
      signers: []
    }
    renderExplorer()
    await screen.findByTestId('summary-line-manifest')
    const node = (await tree()).getByTestId('data-tree-node-integrity-exceptions')
    expect(within(node).getByRole('img', { name: 'Has problems' }).className).toContain(
      'bg-warning-fg'
    )
    expect(screen.queryByTestId('data-tree-count-integrity-exceptions')).toBeNull()
    await select('integrity-exceptions')
    expect(screen.getByText('No other problem was found when last checked.')).toBeTruthy()
    expect(screen.queryByText(/matched its recorded hash/)).toBeNull()
  })

  it('marks a changed file as danger when the Manifest problem is only a warning', async () => {
    snapshotStub = {
      ...SNAPSHOT,
      chain: { valid: false, unsupported: { index: 1, supportedSchemaVersion: 3 } },
      signers: []
    }
    renderExplorer()
    await screen.findByTestId('summary-line-manifest')
    expect(
      (await tree()).getByRole('img', { name: 'Has problems' }).className.split(' ')
    ).toContain('bg-danger-fg')
  })

  it('says how many Exhibits matched while others have no result', async () => {
    window.birdbrain.exhibits.inventory = vi.fn(async () => ({
      caseId: 'case1',
      rows: [CAPTURE_A, LEDGER_PDF]
    }))
    window.birdbrain.captures.list = vi.fn(async () => [MATCHED_CAPTURE])
    renderExplorer()
    expect(text(await screen.findByTestId('summary-no-problems'))).toBe(
      '1 of 2 Exhibits matched its recorded hash when last checked.'
    )
  })

  it('shows the message of a check under More details', async () => {
    verify.mockImplementation(async (_caseId: string, exhibitId: string) => ({
      exhibitId,
      caseId: 'case1',
      kind: 'capture',
      status: 'tampered',
      reason: 'sha256 differs',
      derived: [
        {
          derivedFileId: 'thumb-a',
          derivation: 'thumbnail',
          status: 'missing',
          reason: 'thumbnail not found'
        }
      ]
    }))
    renderExplorer()
    await select('integrity-exceptions')
    fireEvent.click(screen.getByTestId('verify-all'))
    await waitFor(() => expect(verify).toHaveBeenCalledTimes(2))
    fireEvent.click(await screen.findByTestId('artifact-row-cap-a'))
    fireEvent.click(screen.getByRole('tab', { name: 'Details' }))
    const more = screen.getByTestId('more-details')
    fireEvent.click(within(more).getByRole('button'))
    expect(text(more)).toContain('Check messagesha256 differs')

    // A file made from it shows its own message, not its Exhibit's.
    fireEvent.click(screen.getByTestId('made-file-thumb-a'))
    await waitFor(() =>
      expect(screen.getByTestId('data-node-title').textContent).not.toBe('Problems')
    )
    const made = screen.getByTestId('more-details')
    fireEvent.click(within(made).getByRole('button'))
    expect(text(made)).toContain('Check messagethumbnail not found')
    expect(text(made)).not.toContain('sha256 differs')
  })

  it('says the Manifest could not be read, and nothing about problems, when its read fails', async () => {
    onlyMatchedCapture()
    window.birdbrain.manifest.snapshot = vi.fn(async () => {
      throw new Error('disk offline')
    })
    renderExplorer()
    const failure = 'Failed to load the Manifest: disk offline'
    expect(await screen.findByText(failure)).toBeTruthy()
    expect(screen.queryByTestId('summary-no-problems')).toBeNull()
    expect((await tree()).getByRole('img', { name: 'Has problems' }).className).toContain(
      'bg-warning-fg'
    )

    // Problems would otherwise read as complete without the Manifest.
    await select('integrity-exceptions')
    // The one Capture matched, and that is not said as if nothing else could be wrong.
    expect(screen.getByText('Incomplete without the Manifest.')).toBeTruthy()
    expect(screen.queryByText(/matched its recorded hash/)).toBeNull()
    const notice = screen.getByText(failure).closest<HTMLElement>('[data-testid="read-failed"]')!
    window.birdbrain.manifest.snapshot = vi.fn(async () => snapshotStub)
    fireEvent.click(within(notice).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByText(failure)).toBeNull())
  })

  it('says under Problems that the Manifest is still being read', async () => {
    onlyMatchedCapture()
    window.birdbrain.manifest.snapshot = vi.fn(() => new Promise<CaseManifestSnapshot>(() => {}))
    renderExplorer()
    await select('integrity-exceptions')
    expect(await screen.findByText('Loading the Manifest…')).toBeTruthy()
    expect(screen.queryByText('Incomplete without the Manifest.')).toBeNull()
  })

  it('says a check that threw did not finish, and not the result stored before it', async () => {
    verify.mockImplementation(async (_caseId: string, exhibitId: string) => {
      if (exhibitId === 'cap-a') throw new Error('EBUSY')
      return { exhibitId, caseId: 'case1', kind: 'capture', status: 'verified' }
    })
    renderExplorer()
    await select('integrity-exceptions')
    expect(check('cap-a')).toBe('Changed')
    fireEvent.click(screen.getByTestId('verify-all'))
    await waitFor(() => expect(verify).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(check('cap-a')).toBe('Did not finish'))
    fireEvent.click(screen.getByTestId('artifact-row-cap-a'))
    expect(notes()).toEqual(['The last check did not finish. Verify it again.'])
  })

  it('omits the text tab for a zero-byte sidecar and the ledger tab when only an unreadable line names the row', async () => {
    getContent.mockResolvedValue('')
    snapshotStub = {
      ...SNAPSHOT,
      entries: [{ index: 0, parsed: false, reason: 'Entry does not match the manifest schema' }],
      chain: { valid: false, unsupported: { index: 0, supportedSchemaVersion: 3 } },
      signers: [],
      head: { index: 0, entryHash: 'z'.repeat(64) }
    }
    await openFiles()
    fireEvent.click(await screen.findByTestId('artifact-row-cap-a'))
    await waitFor(() => expect(getContent).toHaveBeenCalledWith('cap-a', 'txt'))
    await waitFor(() => expect(tabNames()).toEqual(['Details', 'Headers & TLS']))
  })

  it('shows the whole Manifest with its check, and the signing key on request', async () => {
    renderExplorer()
    await select('manifest-ledger')
    const view = within(await screen.findByTestId('manifest-ledger-view'))
    expect(text(view.getByTestId('chain-verdict'))).toBe('Manifest check passed, 2 entries')
    expect(view.queryByTestId('ledger-signer')).toBeNull()
    fireEvent.click(view.getByTestId('ledger-technical'))
    expect(text(view.getByTestId('ledger-signer'))).toBe(
      "Entries 0 to 1: signed with this installation's key, abababababab"
    )
    expect(view.getByTestId('ledger-signer').getAttribute('title')).toBe('ab'.repeat(32))
    expect(view.getByTestId('ledger-row-0').getAttribute('data-entry-type')).toBe('capture')
    expect(text(view.getByTestId('ledger-row-0'))).toContain('https://example.com/page')
    expect(screen.queryByTestId('artifact-table')).toBeNull()
  })

  it('shows unsigned entries as their own stretch with no key in the text or the title', async () => {
    snapshotStub = {
      ...SNAPSHOT,
      signers: [
        { fromIndex: 0, toIndex: 0, fingerprint: null, source: 'unsigned' },
        { fromIndex: 1, toIndex: 1, fingerprint: 'ab'.repeat(32), source: 'local' }
      ]
    }
    renderExplorer()
    await select('manifest-ledger')
    const view = within(await screen.findByTestId('manifest-ledger-view'))
    fireEvent.click(view.getByTestId('ledger-technical'))
    const signers = view.getAllByTestId('ledger-signer')
    expect(signers.map(text)).toEqual([
      'Entry 0: not signed',
      "Entry 1: signed with this installation's key, abababababab"
    ])
    expect(signers.map((el) => el.getAttribute('title'))).toEqual([null, 'ab'.repeat(32)])
  })

  it('shows a too-old verdict as its own outcome and never as tampering', async () => {
    snapshotStub = {
      ...SNAPSHOT,
      entries: [
        ...SNAPSHOT.entries,
        { index: 2, parsed: false, reason: 'Entry does not match the manifest schema' }
      ],
      chain: {
        valid: false,
        unsupported: {
          index: 2,
          entryType: 'hologram',
          schemaVersionSeen: 4,
          supportedSchemaVersion: 3
        }
      },
      signers: [],
      head: { index: 2, entryHash: 'g'.repeat(64) }
    }
    renderExplorer()
    await select('manifest-ledger')
    const view = within(await screen.findByTestId('manifest-ledger-view'))
    const verdict = view.getByTestId('chain-verdict')
    expect(verdict.getAttribute('data-tone')).toBe('unsupported')
    expect(text(verdict)).toContain('Cannot check the Manifest. Entry 2')
    expect(text(verdict)).not.toMatch(/broken|tamper/i)
    fireEvent.click(view.getByTestId('ledger-technical'))
    expect(text(view.getByTestId('ledger-signers'))).toBe(
      'Signing keys are listed only when the Manifest check passes.'
    )
    expect(view.getByTestId('ledger-row-2').getAttribute('data-entry-type')).toBe('unreadable')
  })
})

describe('TLS card helpers (#1552)', () => {
  const cert = (subject: string, issuer: string) => ({
    subject,
    issuer,
    validFrom: '',
    validTo: '',
    fingerprint256: '',
    serialNumber: '',
    subjectAltNames: []
  })

  it('reads the role from the chain position and a self-named issuer only', () => {
    expect(certRole(cert('CN=a.example', 'CN=R11'), 0)).toBe('Site')
    // A self-named leaf is still the leaf: position 0 is what was served.
    expect(certRole(cert('CN=self', 'CN=self'), 0)).toBe('Site')
    expect(certRole(cert('CN=R11', 'CN=ISRG Root X1'), 1)).toBe('Intermediate')
    expect(certRole(cert('CN=ISRG Root X1', 'CN=ISRG Root X1'), 2)).toBe('Root')
    // A chain the origin sent without its root ends on an intermediate.
    expect(certRole(cert('CN=R11', 'CN=ISRG Root X1'), 2)).toBe('Intermediate')
  })

  it('takes the common name from a recorded name, or keeps the whole name', () => {
    expect(commonName('C=US, CN=R11, O=Let’s Encrypt')).toBe('R11')
    expect(commonName('CN=*.example.com')).toBe('*.example.com')
    expect(commonName('O=No CN Here')).toBe('O=No CN Here')
    expect(commonName('')).toBe('')
  })
})

describe('tab helpers', () => {
  it('parses object and array header shapes and falls back to text', () => {
    expect(parseHeaders('{"a":"1"}')).toEqual([['a', '1']])
    expect(parseHeaders('[{"name":"x","value":"y"}]')).toEqual([['x', 'y']])
    expect(parseHeaders('raw: text')).toEqual([['headers', 'raw: text']])
    expect(parseHeaders('')).toEqual([])
    expect(parseHeaders(undefined)).toEqual([])
  })

  it('splits a line around literal and regex hits, and survives a bad regex', () => {
    expect(splitLine('a proton b', highlightRegex({ pattern: 'proton', isRegex: false }))).toEqual([
      { text: 'a ', hit: false },
      { text: 'proton', hit: true },
      { text: ' b', hit: false }
    ])
    expect(splitLine('x.y', highlightRegex({ pattern: '.', isRegex: false }))).toEqual([
      { text: 'x', hit: false },
      { text: '.', hit: true },
      { text: 'y', hit: false }
    ])
    expect(splitLine('bc1qabc', highlightRegex({ pattern: 'bc1q\\w+', isRegex: true }))).toEqual([
      { text: 'bc1qabc', hit: true }
    ])
    expect(highlightRegex({ pattern: '(', isRegex: true })).toBeNull()
    expect(splitLine('plain', null)).toEqual([{ text: 'plain', hit: false }])
  })
})
