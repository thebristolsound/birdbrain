import { beforeEach, describe, expect, it, vi, afterEach } from 'vitest'
import { fireEvent, render, screen, waitFor, cleanup } from '@testing-library/react'
import { ReportProblemDialog } from '@renderer/components/diagnostics/ReportProblemDialog'
import { fakeBridge } from '../renderer/fakeBridge'

// vi.hoisted: vi.mock is lifted above every top-level const, so a plain
// `const notifyError = vi.fn()` is still in its TDZ when the factory runs.
const { notifyError } = vi.hoisted(() => ({ notifyError: vi.fn() }))
vi.mock('@renderer/lib/notify', () => ({ notify: { error: notifyError } }))

const createReport = vi.fn().mockResolvedValue({ path: 'C:/x/report.zip' })

beforeEach(() => {
  vi.clearAllMocks()
  createReport.mockResolvedValue({ path: 'C:/x/report.zip' })
  fakeBridge({ diagnostics: { createReport } })
})

afterEach(() => {
  cleanup()
})

describe('ReportProblemDialog', () => {
  it('lists exactly what the bundle will contain', () => {
    render(<ReportProblemDialog open onOpenChange={() => {}} />)
    expect(screen.getByText(/diagnostics.json/)).toBeTruthy()
    expect(screen.getByText(/birdbrain.log/)).toBeTruthy()
    expect(
      screen.getByText(
        'No captures, database or settings file. Saved on your computer and never sent: you attach it yourself.'
      )
    ).toBeTruthy()
  })

  // report.md carries getInstallationId(), the value captures record as their
  // operatorId, and the log carries Case and Capture ids that a package carries
  // too, so the dialog has to say what attaching it publicly links.
  it('discloses the ids that link the bundle to an export', () => {
    render(<ReportProblemDialog open onOpenChange={() => {}} />)
    expect(screen.getByText(/platform, installation ID, and/)).toBeTruthy()
    expect(
      screen.getByText(
        'Exports carry your installation ID and the Case and Capture ids in the log, so a public issue with this file can be linked to them.'
      )
    ).toBeTruthy()
  })

  // #654. The snapshot in diagnostics.json carries them.
  it('names the launches that found Birdbrain already open', () => {
    render(<ReportProblemDialog open onOpenChange={() => {}} />)
    const entry = screen.getByText('diagnostics.json').closest('li')
    expect(entry?.textContent).toContain(
      'the last 20 launches that found Birdbrain already open (when, and their version, platform and install format)'
    )
  })

  // The log keeps stack frames, relative to the app's own folder (logSafe.ts).
  it('says what the log holds and what it leaves out', () => {
    render(<ReportProblemDialog open onOpenChange={() => {}} />)
    expect(
      screen.getByText(/ids, error codes and stack traces but no URLs, Case names or paths/)
    ).toBeTruthy()
  })

  it('does not point the tester at a tester chat', () => {
    render(<ReportProblemDialog open onOpenChange={() => {}} />)
    expect(screen.queryByText(/chat/i)).toBeNull()
    expect(screen.queryByText(/api key/i)).toBeNull()
  })

  it('sends the three fields when submitted', async () => {
    render(<ReportProblemDialog open onOpenChange={() => {}} />)
    fireEvent.change(screen.getByLabelText(/what did you do/i), { target: { value: 'captured' } })
    fireEvent.change(screen.getByLabelText(/what did you expect/i), { target: { value: 'saved' } })
    fireEvent.change(screen.getByLabelText(/what happened/i), { target: { value: 'nothing' } })
    fireEvent.click(screen.getByRole('button', { name: /create report/i }))

    await waitFor(() =>
      expect(createReport).toHaveBeenCalledWith(
        expect.objectContaining({ whatYouDid: 'captured', whatHappened: 'nothing' })
      )
    )
  })

  it('closes the dialog once the report is created', async () => {
    const onOpenChange = vi.fn()
    render(<ReportProblemDialog open onOpenChange={onOpenChange} />)
    fireEvent.click(screen.getByRole('button', { name: /create report/i }))
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
  })

  it('stays open when the user cancels the save dialog', async () => {
    createReport.mockResolvedValue(null)
    const onOpenChange = vi.fn()
    render(<ReportProblemDialog open onOpenChange={onOpenChange} />)
    fireEvent.click(screen.getByRole('button', { name: /create report/i }))
    await waitFor(() => expect(createReport).toHaveBeenCalled())
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it('passes the correlationId through when provided', async () => {
    render(<ReportProblemDialog open onOpenChange={() => {}} correlationId="log-123" />)
    fireEvent.click(screen.getByRole('button', { name: /create report/i }))
    await waitFor(() =>
      expect(createReport).toHaveBeenCalledWith(
        expect.objectContaining({ correlationId: 'log-123' })
      )
    )
  })

  // An unwritable destination or a full disk rejects createReport. Before this
  // was caught, the rejection went unhandled (the submit handler is invoked with
  // `void`), the dialog just stopped spinning, and the tester got no reason and
  // no next step — in the one workflow whose whole job is reporting a failure.
  it('surfaces a failure and keeps the typed text when saving rejects', async () => {
    createReport.mockRejectedValue(new Error('EACCES: permission denied'))
    const onOpenChange = vi.fn()
    render(<ReportProblemDialog open onOpenChange={onOpenChange} />)

    const whatHappened = screen.getByLabelText(/what happened/i)
    fireEvent.change(whatHappened, { target: { value: 'it exploded' } })
    fireEvent.click(screen.getByRole('button', { name: /create report/i }))

    await waitFor(() => expect(notifyError).toHaveBeenCalled())
    expect(notifyError.mock.calls[0][1]).toMatchObject({ code: 'app.bug_report_failed' })

    // Dialog stays open, and what the tester typed is still there.
    expect(onOpenChange).not.toHaveBeenCalled()
    expect((screen.getByLabelText(/what happened/i) as HTMLTextAreaElement).value).toBe(
      'it exploded'
    )
  })
})
