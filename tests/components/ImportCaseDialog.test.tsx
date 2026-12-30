// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react'
import type { ArchiveInspectReport } from '@shared/types'
import type { ArchiveProgressEvent } from '@shared/ipc'

const navigateSpy = vi.fn()
const importMutateSpy = vi.fn()
const openEncryptedSpy = vi.fn()
let importIsPending = false

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => navigateSpy
}))

vi.mock('@renderer/lib/api/cases', () => ({
  openEncryptedCaseArchive: (...args: unknown[]) => openEncryptedSpy(...args),
  useCasesMutations: () => ({
    importArchive: {
      mutateAsync: importMutateSpy,
      get isPending() {
        return importIsPending
      }
    }
  })
}))

vi.mock('motion/react', async () => {
  const React = await import('react')
  const motion = new Proxy(
    {},
    {
      get: (_, tag: string) =>
        React.forwardRef<HTMLElement, Record<string, unknown> & { children?: React.ReactNode }>(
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
            return React.createElement(tag, { ...domProps, ref }, children as React.ReactNode)
          }
        )
    }
  )

  return {
    motion,
    AnimatePresence: ({ children }: { children: React.ReactNode }) => children
  }
})

import { ImportCaseDialog } from '@renderer/components/dashboard/cases/ImportCaseDialog'
import { fakeBridge } from '../renderer/fakeBridge'

function makeReport(overrides: Partial<ArchiveInspectReport> = {}): ArchiveInspectReport {
  return {
    archivePath: '/tmp/case.birdbrain',
    schemaVersion: 12,
    exportedAt: '2026-06-01T00:00:00.000Z',
    toolVersion: '1.0.1',
    caseName: 'Op Nightshade',
    caseDescription: 'Investigation into shell companies',
    sourceInstallationId: 'inst-abc123',
    sourceOperatorName: 'Jane Investigator',
    counts: {
      captures: 42,
      notes: 3,
      tags: 5,
      selectors: 2,
      annotations: 1,
      extractedData: 7,
      archiveRefs: 0
    },
    verification: {
      overallValid: true,
      chainValid: true,
      artifactCount: 42,
      artifactFailureCount: 0,
      captureCount: 42,
      captureHashFailureCount: 0
    },
    ...overrides
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('ImportCaseDialog', () => {
  let onArchiveProgress: ReturnType<typeof vi.fn>
  let progressCb: ((event: ArchiveProgressEvent) => void) | null

  beforeEach(() => {
    navigateSpy.mockClear()
    importMutateSpy.mockReset()
    importMutateSpy.mockResolvedValue({ newCaseId: 'case-new-1' })
    importIsPending = false
    progressCb = null
    onArchiveProgress = vi.fn((cb: (event: ArchiveProgressEvent) => void) => {
      progressCb = cb
      return vi.fn()
    })
    fakeBridge({ onArchiveProgress })
  })

  afterEach(() => {
    cleanup()
  })

  it('shows case name and archive counts', () => {
    render(<ImportCaseDialog report={makeReport()} onClose={vi.fn()} />)

    expect(screen.getByText('Op Nightshade')).toBeDefined()
    expect(screen.getByText('42')).toBeDefined()
    expect(screen.getByText('Captures')).toBeDefined()
  })

  it('shows the archive refs count', () => {
    render(
      <ImportCaseDialog
        report={makeReport({ counts: { ...makeReport().counts, archiveRefs: 4 } })}
        onClose={vi.fn()}
      />
    )

    expect(screen.getByText('Archive refs')).toBeDefined()
    expect(screen.getByText('4')).toBeDefined()
  })

  it('renders the live step and percent from archive progress events during import', async () => {
    const gate = deferred<{ newCaseId: string }>()
    importMutateSpy.mockImplementation(() => {
      importIsPending = true
      return gate.promise
    })
    const { rerender } = render(<ImportCaseDialog report={makeReport()} onClose={vi.fn()} />)

    fireEvent.click(screen.getByText('Import case'))
    rerender(<ImportCaseDialog report={makeReport()} onClose={vi.fn()} />)

    await waitFor(() => expect(onArchiveProgress).toHaveBeenCalled())

    act(() => {
      progressCb?.({ step: 'Writing captures...', percent: 45 })
    })

    expect(await screen.findByText('Writing captures...')).toBeDefined()
    expect(screen.getByText('45%')).toBeDefined()

    importIsPending = false
    gate.resolve({ newCaseId: 'case-new-1' })
  })

  it('ignores progress events that carry a caseId (those belong to export)', async () => {
    const gate = deferred<{ newCaseId: string }>()
    importMutateSpy.mockImplementation(() => {
      importIsPending = true
      return gate.promise
    })
    const { rerender } = render(<ImportCaseDialog report={makeReport()} onClose={vi.fn()} />)

    fireEvent.click(screen.getByText('Import case'))
    rerender(<ImportCaseDialog report={makeReport()} onClose={vi.fn()} />)

    await waitFor(() => expect(onArchiveProgress).toHaveBeenCalled())

    act(() => {
      progressCb?.({ caseId: 'some-case', step: 'Should not show', percent: 99 })
    })

    expect(screen.queryByText('Should not show')).toBeNull()

    importIsPending = false
    gate.resolve({ newCaseId: 'case-new-1' })
  })

  // #1523: the passing banner names the checks the inspection ran and says the
  // imported Captures start unverified, rather than calling the archive verified.
  it('names each passed archive check and says the imported Captures start unverified', () => {
    render(<ImportCaseDialog report={makeReport()} onClose={vi.fn()} />)

    const banner = screen.getByTestId('archive-checks-passed')
    expect(banner.textContent).toContain('Archive checks passed')
    expect([...banner.querySelectorAll('li')].map((li) => li.textContent)).toEqual([
      "Custody chain valid against the archive's own signing key",
      'Packaged files match the hashes the archive records',
      'Packaged Captures match their recorded hashes'
    ])
    expect(banner.textContent).toContain(
      'The imported Case lists every Capture as unverified until you run Verify all on this installation.'
    )
    expect(screen.queryByText('Archive verified')).toBeNull()
    expect(screen.queryByText('Verification failed')).toBeNull()
  })

  it('shows no passed-checks banner for a failing or unreadable archive', () => {
    const failing = {
      overallValid: false,
      chainValid: false,
      artifactCount: 42,
      artifactFailureCount: 0,
      captureCount: 42,
      captureHashFailureCount: 0
    }
    render(<ImportCaseDialog report={makeReport({ verification: failing })} onClose={vi.fn()} />)
    expect(screen.queryByTestId('archive-checks-passed')).toBeNull()
    cleanup()

    render(
      <ImportCaseDialog
        report={makeReport({ verification: failing, verifierTooOld: { reason: 'too old' } })}
        onClose={vi.fn()}
      />
    )
    expect(screen.queryByTestId('archive-checks-passed')).toBeNull()
  })

  it('disables import for a failing report until the override checkbox is ticked', () => {
    const report = makeReport({
      verification: {
        overallValid: false,
        chainValid: false,
        chainReason: 'signature mismatch',
        artifactCount: 42,
        artifactFailureCount: 2,
        captureCount: 42,
        captureHashFailureCount: 1
      }
    })
    render(<ImportCaseDialog report={report} onClose={vi.fn()} />)

    expect(screen.getByText('Verification failed')).toBeDefined()
    expect(screen.getByText(/signature mismatch/)).toBeDefined()
    expect(screen.getByText(/2 artifacts failed hash verification/)).toBeDefined()
    expect(screen.getByText(/1 capture failed hash verification/)).toBeDefined()

    expect((screen.getByText('Import case') as HTMLButtonElement).disabled).toBe(true)

    const checkbox = screen.getByRole('checkbox') as HTMLInputElement
    fireEvent.click(checkbox)

    expect((screen.getByText('Import case') as HTMLButtonElement).disabled).toBe(false)
  })

  // X25: a manifest this build cannot read is not a failed verification, so
  // the override that records one is never offered for it.
  it('shows the verifier-too-old state with its reason and no tamper override', () => {
    const reason = "Entry type 'annotation-burn' from a newer schema; verifier too old"
    const report = makeReport({
      verification: {
        overallValid: false,
        chainValid: false,
        chainReason: reason,
        artifactCount: 42,
        artifactFailureCount: 0,
        captureCount: 42,
        captureHashFailureCount: 0
      },
      verifierTooOld: { reason }
    })
    render(<ImportCaseDialog report={report} onClose={vi.fn()} />)

    const state = screen.getByTestId('archive-verifier-too-old')
    expect(state.textContent).toContain('too old to read this archive')
    expect(state.textContent).toContain(reason)
    expect(screen.queryByText('Verification failed')).toBeNull()
    expect(screen.queryByText(/Custody chain invalid/)).toBeNull()
    expect(screen.queryByRole('checkbox')).toBeNull()
    expect((screen.getByText('Import case') as HTMLButtonElement).disabled).toBe(true)
  })

  it('still lists byte-level failures alongside the verifier-too-old state', () => {
    const report = makeReport({
      verification: {
        overallValid: false,
        chainValid: false,
        artifactCount: 42,
        artifactFailureCount: 1,
        captureCount: 42,
        captureHashFailureCount: 2
      },
      verifierTooOld: { reason: 'verifier too old' }
    })
    render(<ImportCaseDialog report={report} onClose={vi.fn()} />)

    const state = screen.getByTestId('archive-verifier-too-old')
    expect(state.textContent).toContain('1 artifact failed hash verification')
    expect(state.textContent).toContain('2 captures failed hash verification')
    expect(screen.queryByRole('checkbox')).toBeNull()
  })

  it('confirms with overrideTamper true for a failing report after override', async () => {
    const onClose = vi.fn()
    const report = makeReport({
      verification: {
        overallValid: false,
        chainValid: false,
        chainReason: 'signature mismatch',
        artifactCount: 42,
        artifactFailureCount: 2,
        captureCount: 42,
        captureHashFailureCount: 1
      }
    })
    render(<ImportCaseDialog report={report} onClose={onClose} />)

    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByText('Import case'))

    await waitFor(() =>
      expect(importMutateSpy).toHaveBeenCalledWith({
        archivePath: '/tmp/case.birdbrain',
        overrideTamper: true
      })
    )
    await waitFor(() =>
      expect(navigateSpy).toHaveBeenCalledWith({
        to: '/cases/$caseId',
        params: { caseId: 'case-new-1' }
      })
    )
    expect(onClose).toHaveBeenCalled()
  })

  it('imports a verified report with overrideTamper false and navigates to the new case', async () => {
    const onClose = vi.fn()
    render(<ImportCaseDialog report={makeReport()} onClose={onClose} />)

    fireEvent.click(screen.getByText('Import case'))

    await waitFor(() =>
      expect(importMutateSpy).toHaveBeenCalledWith({
        archivePath: '/tmp/case.birdbrain',
        overrideTamper: false
      })
    )
    expect(navigateSpy).toHaveBeenCalledWith({
      to: '/cases/$caseId',
      params: { caseId: 'case-new-1' }
    })
    expect(onClose).toHaveBeenCalled()
  })

  it('surfaces an error without closing the dialog', async () => {
    importMutateSpy.mockRejectedValueOnce(new Error('disk full'))
    const onClose = vi.fn()
    render(<ImportCaseDialog report={makeReport()} onClose={onClose} />)

    fireEvent.click(screen.getByText('Import case'))

    expect(await screen.findByText(/disk full/)).toBeDefined()
    expect(onClose).not.toHaveBeenCalled()
  })
})

describe('ImportCaseDialog with an encrypted archive (#418)', () => {
  const PASSPHRASE = '  brass anchor  tidal maple '
  const LOCKED = { archivePath: '/tmp/case.birdbrain.age', encrypted: true } as const
  const WRONG = 'The passphrase is wrong, or the file is damaged.'

  const refused = (message: string, code: string) => Object.assign(new Error(message), { code })
  const field = () => screen.getByLabelText<HTMLInputElement>('Passphrase')
  const openButton = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Open archive' })
  const tryPassphrase = (value: string) => {
    fireEvent.change(field(), { target: { value } })
    fireEvent.submit(field().form!)
  }

  beforeEach(() => {
    navigateSpy.mockClear()
    importMutateSpy.mockReset()
    importMutateSpy.mockResolvedValue({ newCaseId: 'case-new-1' })
    openEncryptedSpy.mockReset()
    importIsPending = false
    fakeBridge({ onArchiveProgress: vi.fn(() => vi.fn()) })
  })

  afterEach(() => {
    cleanup()
  })

  it('says the file is encrypted, claims nothing about its contents, and asks for the passphrase', () => {
    render(<ImportCaseDialog report={LOCKED} onClose={vi.fn()} />)

    const notice = screen.getByTestId('archive-encrypted').textContent
    expect(notice).toContain('This file is encrypted')
    expect(notice).toContain('nothing about its contents has been checked')
    expect(document.activeElement).toBe(field())
    expect(field().type).toBe('password')
    expect(openButton().disabled).toBe(true)
    expect(screen.queryByTestId('archive-checks-passed')).toBeNull()
    expect(screen.queryByText('Verification failed')).toBeNull()
    expect(screen.queryByText('Captures')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Import case' })).toBeNull()

    fireEvent.submit(field().form!)
    expect(openEncryptedSpy).not.toHaveBeenCalled()
  })

  it('shows the report once opened, and imports with the passphrase as it was typed', async () => {
    openEncryptedSpy.mockResolvedValue(makeReport({ archivePath: LOCKED.archivePath }))
    const onClose = vi.fn()
    render(<ImportCaseDialog report={LOCKED} onClose={onClose} />)

    tryPassphrase(PASSPHRASE)
    expect(await screen.findByTestId('archive-checks-passed')).toBeDefined()
    expect(openEncryptedSpy).toHaveBeenCalledExactlyOnceWith(LOCKED.archivePath, PASSPHRASE)
    expect(screen.getByText('Op Nightshade')).toBeDefined()
    expect(screen.queryByLabelText('Passphrase')).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(screen.getByText('Cancel')))
    expect(importMutateSpy).not.toHaveBeenCalled()

    fireEvent.click(screen.getByText('Import case'))
    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(importMutateSpy).toHaveBeenCalledExactlyOnceWith({
      archivePath: LOCKED.archivePath,
      overrideTamper: false,
      passphrase: PASSPHRASE
    })
  })

  it('keeps the tamper choice for an archive that opens and then fails its checks', async () => {
    openEncryptedSpy.mockResolvedValue(
      makeReport({ verification: { ...makeReport().verification, overallValid: false } })
    )
    render(<ImportCaseDialog report={LOCKED} onClose={vi.fn()} />)

    tryPassphrase(PASSPHRASE)
    expect(await screen.findByText('Verification failed')).toBeDefined()
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByText('Import case'))
    await waitFor(() =>
      expect(importMutateSpy).toHaveBeenCalledWith(
        expect.objectContaining({ overrideTamper: true, passphrase: PASSPHRASE })
      )
    )
  })

  it('reports a wrong passphrase, offers no import, and takes another try', async () => {
    openEncryptedSpy.mockRejectedValueOnce(refused(WRONG, 'passphrase-or-header'))
    render(<ImportCaseDialog report={LOCKED} onClose={vi.fn()} />)

    tryPassphrase('brass anchor')
    expect((await screen.findByRole('alert')).textContent).toBe(WRONG)
    expect(screen.queryByRole('checkbox')).toBeNull()
    expect(screen.queryByText(/Import anyway/)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Import case' })).toBeNull()
    expect(document.activeElement).toBe(field())
    expect(importMutateSpy).not.toHaveBeenCalled()

    openEncryptedSpy.mockResolvedValueOnce(makeReport())
    tryPassphrase(PASSPHRASE)
    expect(await screen.findByTestId('archive-checks-passed')).toBeDefined()
  })

  it.each([
    [
      'a file damaged after its header',
      refused('The passphrase is right, but the file is damaged.', 'contents')
    ],
    [
      'a file too large for the free memory',
      new Error('This computer does not have enough free memory to open the file.')
    ],
    [
      'an archive from a newer version',
      new Error(
        'This archive was created by a newer version of Birdbrain. Update Birdbrain to import it.'
      )
    ],
    [
      'an archive encrypted twice',
      refused('Birdbrain cannot import this file because it is encrypted twice.', 'encrypted-again')
    ],
    [
      'a file that no passphrase opens',
      refused(
        'Birdbrain cannot open this file: it is damaged, or it is locked in a way that Birdbrain does not support.',
        'unsupported-lock'
      )
    ]
  ])('gives only the reason for %s, and a way to close', async (_, error) => {
    openEncryptedSpy.mockRejectedValue(error)
    const onClose = vi.fn()
    render(<ImportCaseDialog report={LOCKED} onClose={onClose} />)

    tryPassphrase(PASSPHRASE)
    expect((await screen.findByRole('alert')).textContent).toBe(error.message)
    // It may have been opened by now, so nothing says that it was not.
    expect(screen.queryByTestId('archive-encrypted')).toBeNull()
    expect(screen.queryByLabelText('Passphrase')).toBeNull()
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual(['Close'])
    await waitFor(() => expect(document.activeElement).toBe(screen.getByText('Close')))

    fireEvent.click(screen.getByText('Close'))
    expect(onClose).toHaveBeenCalledOnce()
    expect(importMutateSpy).not.toHaveBeenCalled()
  })

  it('opens the file once at a time, and can be closed meanwhile', async () => {
    openEncryptedSpy.mockReturnValue(new Promise(() => {}))
    const onClose = vi.fn()
    render(<ImportCaseDialog report={LOCKED} onClose={onClose} />)

    tryPassphrase(PASSPHRASE)
    expect(await screen.findByRole('button', { name: 'Opening…' })).toBeDefined()
    fireEvent.submit(field().form!)
    expect(openEncryptedSpy).toHaveBeenCalledOnce()

    fireEvent.click(screen.getByText('Cancel'))
    expect(onClose).toHaveBeenCalledOnce()
  })
})

// jsdom lays nothing out, so these read the structure: which element scrolls, and what sits
// outside it (#1539). `e2e/case-archive.spec.ts` checks the rendered result at 900 by 600.
describe('ImportCaseDialog layout', () => {
  const failing = makeReport({
    verification: {
      overallValid: false,
      chainValid: false,
      chainReason: 'signature mismatch',
      artifactCount: 42,
      artifactFailureCount: 2,
      captureCount: 42,
      captureHashFailureCount: 1
    }
  })

  beforeEach(() => {
    importMutateSpy.mockReset()
    importIsPending = false
    fakeBridge({ onArchiveProgress: vi.fn(() => vi.fn()) })
  })

  afterEach(() => {
    cleanup()
  })

  function scrollingAncestor(el: HTMLElement): HTMLElement | null {
    const dialog = screen.getByRole('dialog')
    for (let node = el.parentElement; node && dialog.contains(node); node = node.parentElement) {
      if (/(^|\s)overflow-(y-)?(auto|scroll)(\s|$)/.test(node.getAttribute('class') ?? '')) {
        return node
      }
    }
    return null
  }

  it('scrolls the findings and keeps the heading and both buttons outside them', () => {
    render(<ImportCaseDialog report={failing} onClose={vi.fn()} />)

    const body = scrollingAncestor(screen.getByText('Verification failed'))
    expect(body).not.toBeNull()
    expect(scrollingAncestor(screen.getByRole('checkbox'))).toBe(body)
    expect(scrollingAncestor(screen.getByText('Investigation into shell companies'))).toBe(body)
    expect(scrollingAncestor(screen.getByText('Import Case Archive'))).toBeNull()
    expect(scrollingAncestor(screen.getByText('Cancel'))).toBeNull()
    expect(scrollingAncestor(screen.getByText('Import case'))).toBeNull()
  })

  // The archive supplies its own description, at any length, so nothing of the archive's may
  // stand above the verdict.
  it.each([
    ['a failed archive', failing, 'Verification failed'],
    [
      'an archive from a newer build',
      makeReport({
        verification: failing.verification,
        verifierTooOld: { reason: 'Manifest entry at index 3 has schemaVersion 99' }
      }),
      /too old to read/
    ],
    ['a passing archive', makeReport(), 'Archive checks passed']
  ])("puts the verdict above the archive's own description for %s", (_name, report, verdict) => {
    render(<ImportCaseDialog report={report} onClose={vi.fn()} />)

    const body = screen.getByTestId('import-dialog-scroll')
    expect(body.firstElementChild?.contains(screen.getByText(verdict))).toBe(true)
    expect(body.firstElementChild?.contains(screen.getByText(report.caseDescription!))).toBe(false)
  })

  it('shows the running progress outside the findings', () => {
    importIsPending = true
    render(<ImportCaseDialog report={failing} onClose={vi.fn()} />)

    expect(scrollingAncestor(screen.getByText('Verification failed'))).not.toBeNull()
    expect(scrollingAncestor(screen.getByRole('progressbar'))).toBeNull()
  })

  it('shows an import error outside the findings, capped and scrolling on its own', async () => {
    importMutateSpy.mockRejectedValueOnce(new Error('disk full'))
    render(<ImportCaseDialog report={failing} onClose={vi.fn()} />)

    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByText('Import case'))

    const error = await screen.findByText('disk full')
    expect(scrollingAncestor(error)).toBeNull()
    expect(error.className).toMatch(/(^|\s)max-h-/)
    expect(error.className).toMatch(/(^|\s)overflow-y-auto(\s|$)/)
  })
})

// Focus, Tab and Escape only (#1536). The tamper override and the import call
// are pinned above; these pin that the keyboard reaches neither by accident.
describe('ImportCaseDialog keyboard', () => {
  const failing = {
    overallValid: false,
    chainValid: false,
    chainReason: 'signature mismatch',
    artifactCount: 42,
    artifactFailureCount: 2,
    captureCount: 42,
    captureHashFailureCount: 1
  }

  beforeEach(() => {
    importMutateSpy.mockReset()
    importIsPending = false
    fakeBridge({ onArchiveProgress: vi.fn(() => vi.fn()) })
  })

  afterEach(() => {
    cleanup()
  })

  it('is a modal dialog named by its heading', () => {
    render(<ImportCaseDialog report={makeReport()} onClose={vi.fn()} />)

    const dialog = screen.getByRole('dialog', { name: 'Import Case Archive' })
    expect(dialog.getAttribute('aria-modal')).toBe('true')
  })

  it('lands on Cancel, not on the tamper override, when a failing archive opens', () => {
    render(<ImportCaseDialog report={makeReport({ verification: failing })} onClose={vi.fn()} />)

    expect(document.activeElement).toBe(screen.getByText('Cancel'))
    expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(false)
  })

  it('closes on Escape without importing', () => {
    const onClose = vi.fn()
    render(<ImportCaseDialog report={makeReport()} onClose={onClose} />)

    fireEvent.keyDown(window, { key: 'Escape' })

    expect(onClose).toHaveBeenCalledTimes(1)
    expect(importMutateSpy).not.toHaveBeenCalled()
  })

  it('ignores Escape while an import is running, as the overlay click does', () => {
    importIsPending = true
    const onClose = vi.fn()
    render(<ImportCaseDialog report={makeReport()} onClose={onClose} />)

    fireEvent.keyDown(window, { key: 'Escape' })

    expect(onClose).not.toHaveBeenCalled()
  })

  it('keeps Tab inside the panel and leaves the override unticked', () => {
    render(<ImportCaseDialog report={makeReport({ verification: failing })} onClose={vi.fn()} />)
    const cancel = screen.getByText('Cancel')
    const checkbox = screen.getByRole('checkbox') as HTMLInputElement

    // Import case is disabled on a failing archive, so Cancel is the last stop
    // and Tab wraps round to the override, the first.
    fireEvent.keyDown(cancel, { key: 'Tab' })
    expect(document.activeElement).toBe(checkbox)

    fireEvent.keyDown(checkbox, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(cancel)
    expect(checkbox.checked).toBe(false)
  })

  // A report with no override holds no control, and the trap skips the browser's own Tab stop on
  // a scrolling box, so without one here the keyboard could not scroll the report (#1539).
  it('makes a report with no override a Tab stop, and lands on Cancel all the same', () => {
    render(<ImportCaseDialog report={makeReport()} onClose={vi.fn()} />)
    const importCase = screen.getByText('Import case')
    expect(document.activeElement).toBe(screen.getByText('Cancel'))

    importCase.focus()
    fireEvent.keyDown(importCase, { key: 'Tab' })
    const report = document.activeElement as HTMLElement
    expect(report.contains(screen.getByTestId('archive-checks-passed'))).toBe(true)
    fireEvent.keyDown(report, { key: 'Tab' })
    expect(document.activeElement).toBe(screen.getByText('Cancel'))
  })

  it('hands focus back to the opener when the parent unmounts it', () => {
    const { rerender } = render(
      <>
        <button data-testid="opener">Import</button>
      </>
    )
    const opener = screen.getByTestId('opener')
    opener.focus()
    rerender(
      <>
        <button data-testid="opener">Import</button>
        <ImportCaseDialog report={makeReport()} onClose={vi.fn()} />
      </>
    )
    expect(document.activeElement).toBe(screen.getByText('Cancel'))

    rerender(
      <>
        <button data-testid="opener">Import</button>
      </>
    )

    expect(document.activeElement).toBe(opener)
  })
})
