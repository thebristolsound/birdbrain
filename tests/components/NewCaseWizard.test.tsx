// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react'
import {
  NewCaseWizard,
  validateNewCaseSearch
} from '@renderer/components/dashboard/cases/NewCaseWizard'

// Hoisted so the wizard's own module graph shares the instances the
// assertions read, and so `create` can resolve to a case with an id.
const createCase = vi.hoisted(() => vi.fn(async () => ({ id: 'case-1' })))
const createSelector = vi.hoisted(() => vi.fn())
const navigate = vi.hoisted(() => vi.fn())
const notifySuccess = vi.hoisted(() => vi.fn())
// The form is the `blank` branch; the start step's own tests clear it.
const search = vi.hoisted(() => ({ current: { blank: true } as Record<string, true> }))
const inspectCaseArchive = vi.hoisted(() => vi.fn())

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => navigate,
  useSearch: () => search.current
}))

vi.mock('@renderer/lib/api/cases', () => ({ inspectCaseArchive }))
vi.mock('@renderer/components/dashboard/cases/ImportCaseDialog', () => ({
  ImportCaseDialog: ({
    report,
    onClose
  }: {
    report: { archivePath: string }
    onClose: () => void
  }) => (
    <div role="dialog" aria-label={`Import ${report.archivePath}`}>
      <button onClick={onClose}>Close import</button>
    </div>
  )
}))

vi.mock('@renderer/lib/notify', () => ({
  notify: { success: notifySuccess }
}))

vi.mock('@renderer/lib/queries', () => ({
  useCasesMutations: () => ({ create: { mutateAsync: createCase } }),
  useSettingsMutations: () => ({ update: { mutateAsync: vi.fn() } })
}))

vi.mock('@renderer/lib/api/selectors', () => ({
  createSelector
}))

afterEach(() => {
  cleanup()
  search.current = { blank: true }
  inspectCaseArchive.mockReset()
  createSelector.mockReset()
  navigate.mockReset()
  notifySuccess.mockReset()
  vi.restoreAllMocks()
})

describe('NewCaseWizard accessibility (#1537)', () => {
  it('labels both fields programmatically', () => {
    render(<NewCaseWizard />)
    expect(screen.getByLabelText('Case Name')).toBe(screen.getByTestId('case-name-input'))
    expect(screen.getByLabelText('Description')).toBe(screen.getByTestId('case-description-input'))
  })

  it('exposes the selected state of a preset chip and groups the chips under their label', () => {
    render(<NewCaseWizard />)
    const chip = screen.getByRole('button', { name: 'Email Addresses' })
    expect(chip.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(chip)
    expect(chip.getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('group', { name: 'Initial Selectors' }).contains(chip)).toBe(true)
  })

  it('keeps the progress dots decorative', () => {
    const { container } = render(<NewCaseWizard />)
    const dots = container.querySelector('[aria-hidden="true"]')
    expect(dots).toBeTruthy()
    expect(dots!.querySelectorAll('div').length).toBe(3)
  })
})

describe('NewCaseWizard', () => {
  // Presets are picked by the operator during case creation, so the selectors
  // they produce are 'manual' (#395). Without this the wizard's rows would land
  // with no origin and read as legacy, which is the hole the column exists to
  // close.
  it('stamps preset selectors as added by hand', async () => {
    render(<NewCaseWizard />)

    fireEvent.change(screen.getByTestId('case-name-input'), { target: { value: 'Case' } })
    fireEvent.click(screen.getByText('Email Addresses'))
    fireEvent.click(screen.getByTestId('case-create-btn'))

    await waitFor(() => expect(createSelector).toHaveBeenCalledOnce())
    expect(createSelector).toHaveBeenCalledWith(
      expect.objectContaining({ caseId: 'case-1', label: 'Email Addresses', origin: 'manual' })
    )
  })

  // The mock's post-create confirmation (Birdbrain.dc.html 5872): the case name
  // and how many selectors the wizard armed, pluralised the same way.
  it('confirms the new case and its armed selector count in a toast', async () => {
    render(<NewCaseWizard />)

    fireEvent.change(screen.getByTestId('case-name-input'), { target: { value: '  Nightjar ' } })
    fireEvent.click(screen.getByText('Email Addresses'))
    fireEvent.click(screen.getByText('IP Addresses'))
    fireEvent.click(screen.getByTestId('case-create-btn'))

    await waitFor(() => expect(notifySuccess).toHaveBeenCalledOnce())
    expect(notifySuccess).toHaveBeenCalledWith('Case created', {
      description: '“Nightjar” is ready — 2 selectors armed.'
    })
    expect(navigate).toHaveBeenCalledWith({ to: '/cases/$caseId', params: { caseId: 'case-1' } })
  })

  it('uses the singular for one armed selector', async () => {
    render(<NewCaseWizard />)

    fireEvent.change(screen.getByTestId('case-name-input'), { target: { value: 'Nightjar' } })
    fireEvent.click(screen.getByText('Usernames'))
    fireEvent.click(screen.getByTestId('case-create-btn'))

    await waitFor(() => expect(notifySuccess).toHaveBeenCalledOnce())
    expect(notifySuccess.mock.calls[0][1].description).toBe(
      '“Nightjar” is ready — 1 selector armed.'
    )
  })
})

describe('NewCaseWizard start step (#1514)', () => {
  it('opens on the three ways a Case begins', () => {
    search.current = {}
    render(<NewCaseWizard />)
    expect(screen.getByRole('heading', { name: 'Start a Case' })).toBeTruthy()
    expect(screen.queryByTestId('case-name-input')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /Blank Case/ }))
    expect(navigate).toHaveBeenLastCalledWith({ to: '/cases/new', search: { blank: true } })
    fireEvent.click(screen.getByRole('button', { name: /Join a shared Case/ }))
    expect(navigate).toHaveBeenLastCalledWith({ to: '/cases/new', search: { join: true } })
  })

  it('imports an archive from the start step and reports a failed inspection', async () => {
    search.current = {}
    inspectCaseArchive.mockRejectedValueOnce(new Error('Not a Case Archive'))
    render(<NewCaseWizard />)
    fireEvent.click(screen.getByRole('button', { name: /Import a Case Archive/ }))
    expect(inspectCaseArchive).toHaveBeenCalledOnce()
    expect((await screen.findByRole('alert')).textContent).toBe('Not a Case Archive')

    // A second attempt clears the earlier failure.
    inspectCaseArchive.mockResolvedValueOnce(null)
    fireEvent.click(screen.getByRole('button', { name: /Import a Case Archive/ }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  })

  it('opens the import dialog on the inspected archive, and nothing when the picker is cancelled', async () => {
    search.current = {}
    inspectCaseArchive.mockResolvedValueOnce(null)
    render(<NewCaseWizard />)
    const importOption = screen.getByRole('button', { name: /Import a Case Archive/ })
    fireEvent.click(importOption)
    await waitFor(() => expect(inspectCaseArchive).toHaveBeenCalledOnce())
    expect(screen.queryByRole('dialog')).toBeNull()

    inspectCaseArchive.mockResolvedValueOnce({ archivePath: '/cases/kestrel.birdbrain' })
    fireEvent.click(importOption)
    fireEvent.click(
      within(
        await screen.findByRole('dialog', { name: 'Import /cases/kestrel.birdbrain' })
      ).getByRole('button', { name: 'Close import' })
    )
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('reads the branch flags from the search string', () => {
    expect(validateNewCaseSearch({})).toEqual({ join: undefined, blank: undefined })
    expect(validateNewCaseSearch({ blank: 'true', join: 'nope' })).toEqual({
      join: undefined,
      blank: true
    })
    expect(validateNewCaseSearch({ join: true })).toEqual({ join: true, blank: undefined })
  })
})
