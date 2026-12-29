// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react'
import {
  NewCaseWizard,
  validateNewCaseSearch
} from '@renderer/components/dashboard/cases/NewCaseWizard'
import { OperatorConfig } from '@renderer/components/settings/OperatorConfig'
import { identityQueryOptions, settingsQueryOptions } from '@renderer/lib/api/settings'
import type { BirdbrainSettings } from '@shared/types'
import { fakeBridge } from '../renderer/fakeBridge'

// Hoisted so the wizard's own module graph shares the instances the
// assertions read, and so `create` can resolve to a case with an id.
const createCase = vi.hoisted(() => vi.fn(async () => ({ id: 'case-1' })))
const listCases = vi.hoisted(() => vi.fn(async (): Promise<{ id: string; name: string }[]> => []))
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

vi.mock('@renderer/lib/api/cases', () => ({
  inspectCaseArchive,
  casesQueryOptions: { queryKey: ['cases'], queryFn: listCases },
  useCasesMutations: () => ({ create: { mutateAsync: createCase } })
}))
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

vi.mock('@renderer/lib/api/selectors', () => ({
  createSelector
}))

type SettingsPatch = Partial<BirdbrainSettings>

interface MountOptions {
  operatorName?: string
  getSettings?: () => Promise<SettingsPatch>
  saveSettings?: (partial: SettingsPatch) => Promise<SettingsPatch>
}

// Main's side of the settings: a save changes what the next read answers.
function mount({ operatorName = 'A. Marsh', getSettings, saveSettings }: MountOptions = {}) {
  let saved: SettingsPatch = { operatorName, tsaUrl: '' }
  const update = vi.fn(
    saveSettings ?? (async (partial: SettingsPatch) => (saved = { ...saved, ...partial }))
  )
  fakeBridge({
    settings: {
      get: vi.fn(getSettings ?? (async () => saved)),
      update,
      getIdentity: vi.fn(async () => ({
        installationId: 'installation-1',
        operatorName: saved.operatorName,
        operatorRole: '',
        operatorOrganization: ''
      }))
    }
  })
  // The app's own staleTime (`queryClient.ts`), which decides what a later screen reads again.
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 30_000 } }
  })
  const view = render(
    <QueryClientProvider client={client}>
      <NewCaseWizard />
    </QueryClientProvider>
  )
  return { ...view, client, update }
}

afterEach(() => {
  cleanup()
  createCase.mockClear()
  listCases.mockReset().mockResolvedValue([])
  search.current = { blank: true }
  inspectCaseArchive.mockReset()
  createSelector.mockReset()
  navigate.mockReset()
  notifySuccess.mockReset()
  vi.restoreAllMocks()
})

describe('NewCaseWizard accessibility (#1537)', () => {
  it('labels both fields programmatically', () => {
    mount()
    expect(screen.getByLabelText('Case Name')).toBe(screen.getByTestId('case-name-input'))
    expect(screen.getByLabelText('Description')).toBe(screen.getByTestId('case-description-input'))
  })

  it('exposes the selected state of a preset chip and groups the chips under their label', () => {
    mount()
    const chip = screen.getByRole('button', { name: 'Email Addresses' })
    expect(chip.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(chip)
    expect(chip.getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('group', { name: 'Initial Selectors' }).contains(chip)).toBe(true)
  })

  it('draws no progress dots', () => {
    const { container } = mount()
    expect(container.querySelector('.rounded-full')).toBeNull()
  })
})

describe('NewCaseWizard', () => {
  // The main pane clips what overflows it (#1539), so the form brings its own scroll area: the
  // full pane, with the centred column inside it. `e2e/cases.spec.ts` checks the wheel.
  it('scrolls the blank form in a full-height area around the centred column', () => {
    mount()

    const create = screen.getByTestId('case-create-btn')
    const column = create.closest('.max-w-2xl')
    const scroller = create.closest('.h-full.overflow-y-auto')
    expect(column).not.toBeNull()
    expect(scroller).not.toBeNull()
    expect(scroller).not.toBe(column)
    expect(scroller?.contains(column)).toBe(true)
    expect(scroller?.contains(screen.getByTestId('case-name-input'))).toBe(true)
  })

  // cn() runs twMerge, so each class here replaced one of the primitive's own. The border colour
  // is the only focus mark of both fields, so the bottom border has to stay on each.
  it.each([
    ['name', 'case-name-input', 'text-xl', 'Name the case…'],
    [
      'description',
      'case-description-input',
      'text-xs',
      'Optional — scope, subjects, the tip that opened this case'
    ]
  ])('draws the %s as text over a bottom border that marks focus', (_, testId, size, hint) => {
    mount()

    const field = screen.getByTestId<HTMLInputElement | HTMLTextAreaElement>(testId)
    const classes = field.className.split(' ')
    expect(classes).toEqual(
      expect.arrayContaining(['border-0', 'border-b', 'focus:border-accent', 'bg-transparent'])
    )
    expect(classes).toContain(size)
    expect(classes).not.toContain('border')
    expect(classes).not.toContain('bg-canvas')
    expect(field.placeholder).toBe(hint)
  })

  it('sets the name in the display font', () => {
    mount()
    expect(screen.getByTestId('case-name-input').className).toContain('font-display')
  })

  it('creates the case with the description typed into the form', async () => {
    mount()

    fireEvent.change(screen.getByTestId('case-name-input'), { target: { value: 'Nightjar' } })
    fireEvent.change(screen.getByTestId('case-description-input'), {
      target: { value: ' Shell companies ' }
    })
    fireEvent.click(screen.getByTestId('case-create-btn'))

    await waitFor(() =>
      expect(createCase).toHaveBeenLastCalledWith({
        name: 'Nightjar',
        description: 'Shell companies',
        type: 'custom'
      })
    )
  })

  it('goes back to the dashboard on Cancel, and creates nothing', async () => {
    mount()

    fireEvent.change(screen.getByTestId('case-name-input'), { target: { value: 'Nightjar' } })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(navigate).toHaveBeenLastCalledWith({ to: '/' })
    // Long enough for a create to have started, were Cancel to submit the form.
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)))
    expect(createCase).not.toHaveBeenCalled()
  })

  // Presets are picked by the operator during case creation, so the selectors
  // they produce are 'manual' (#395). Without this the wizard's rows would land
  // with no origin and read as legacy, which is the hole the column exists to
  // close.
  it('stamps preset selectors as added by hand', async () => {
    mount()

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
    mount()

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
    mount()

    fireEvent.change(screen.getByTestId('case-name-input'), { target: { value: 'Nightjar' } })
    fireEvent.click(screen.getByText('Usernames'))
    fireEvent.click(screen.getByTestId('case-create-btn'))

    await waitFor(() => expect(notifySuccess).toHaveBeenCalledOnce())
    expect(notifySuccess.mock.calls[0][1].description).toBe(
      '“Nightjar” is ready — 1 selector armed.'
    )
  })
})

describe('NewCaseWizard name checks (#1526)', () => {
  const IN_USE = 'A case with this name already exists.'
  const EMPTY = 'Enter a case name.'
  const nameField = () => screen.getByTestId<HTMLInputElement>('case-name-input')
  const createButton = () => screen.getByTestId<HTMLButtonElement>('case-create-btn')
  const typeName = (value: string) => fireEvent.change(nameField(), { target: { value } })
  const describedBy = () =>
    document.getElementById(nameField().getAttribute('aria-describedby') ?? '')?.textContent

  it('warns that a name is in use, in any letter case and spacing, and still creates the Case', async () => {
    listCases.mockResolvedValue([{ id: 'case-0', name: ' Nightjar' }])
    mount()

    typeName('  nightJAR ')
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe(IN_USE))
    expect(describedBy()).toBe(IN_USE)
    expect(nameField().getAttribute('aria-invalid')).toBeNull()

    fireEvent.click(createButton())
    await waitFor(() => expect(createCase).toHaveBeenCalledOnce())
    expect(createCase).toHaveBeenCalledWith(expect.objectContaining({ name: 'nightJAR' }))
  })

  it('says nothing about a new name, or about a blank one', async () => {
    listCases.mockResolvedValue([
      { id: 'case-0', name: 'Nightjar' },
      { id: 'case-1', name: ' ' }
    ])
    mount()

    // The first name shows that the list is read, so silence after it is an answer.
    typeName('Nightjar')
    await screen.findByText(IN_USE)
    typeName('Nightjar 2')
    expect(screen.getByRole('status').textContent).toBe('')
    typeName('  ')
    expect(screen.getByRole('status').textContent).toBe('')
  })

  it('gives no warning when the Case list cannot be read, and still creates the Case', async () => {
    listCases.mockRejectedValue(new Error('database is locked'))
    const { client } = mount()

    typeName('Nightjar')
    await waitFor(() => expect(client.getQueryState(['cases'])?.status).toBe('error'))
    expect(screen.queryByText(IN_USE)).toBeNull()
    fireEvent.click(createButton())
    await waitFor(() => expect(createCase).toHaveBeenCalledOnce())
  })

  // The create refetches the Case list before the form leaves the screen.
  it('gives no warning about the Case it is creating', async () => {
    let finishCreate: () => void = () => {}
    createCase.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishCreate = () => resolve({ id: 'case-1' })
        })
    )
    const { client } = mount()
    await waitFor(() => expect(client.getQueryData(['cases'])).toEqual([]))

    typeName('Nightjar')
    fireEvent.click(createButton())
    await waitFor(() => expect(createCase).toHaveBeenCalledOnce())
    listCases.mockResolvedValue([{ id: 'case-1', name: 'Nightjar' }])
    await act(() => client.refetchQueries({ queryKey: ['cases'] }))
    expect(client.getQueryData(['cases'])).toHaveLength(1)
    // The cache has the new list before the form draws it.
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)))
    expect(screen.queryByText(IN_USE)).toBeNull()

    finishCreate()
    await waitFor(() => expect(navigate).toHaveBeenCalled())
  })

  it.each([
    ['an empty name', ''],
    ['a name made only of spaces', '   ']
  ])('refuses %s with a message, and creates and saves nothing', async (_, typed) => {
    const { update } = mount({ operatorName: '' })
    fireEvent.change(await screen.findByLabelText('Operator Name'), {
      target: { value: 'A. Marsh' }
    })
    typeName(typed)

    expect(createButton().disabled).toBe(false)
    createButton().focus()
    fireEvent.click(createButton())

    expect(screen.getByRole('alert').textContent).toBe(EMPTY)
    expect(describedBy()).toBe(EMPTY)
    expect(nameField().getAttribute('aria-invalid')).toBe('true')
    expect(document.activeElement).toBe(nameField())
    // Long enough for a save or a create to have started, were the press not refused.
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(createCase).not.toHaveBeenCalled()
    expect(update).not.toHaveBeenCalled()

    typeName('N')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(nameField().getAttribute('aria-invalid')).toBeNull()
  })

  // jsdom turns no Enter key press into a submit; `e2e/cases.spec.ts` presses the key.
  it('creates one Case when the form is submitted twice', async () => {
    mount()

    typeName('Nightjar')
    const form = nameField().closest('form')
    expect(form).not.toBeNull()
    fireEvent.submit(form!)
    expect(createButton().disabled).toBe(true)
    fireEvent.submit(form!)

    await waitFor(() => expect(navigate).toHaveBeenCalledOnce())
    expect(createCase).toHaveBeenCalledOnce()
  })

  it('shows the empty-name message when the form is submitted without a name', () => {
    mount()

    fireEvent.submit(nameField().closest('form')!)
    expect(screen.getByRole('alert').textContent).toBe(EMPTY)
    expect(createCase).not.toHaveBeenCalled()
  })
})

describe('NewCaseWizard Operator Name (#2747)', () => {
  const NOTE =
    'Recorded with every Capture, and exports carry it. Captures are refused until a name is set.'

  const queryField = () => screen.queryByLabelText<HTMLInputElement>('Operator Name')
  const findField = () => screen.findByLabelText<HTMLInputElement>('Operator Name')

  function submit(caseName = 'Nightjar') {
    fireEvent.change(screen.getByTestId('case-name-input'), { target: { value: caseName } })
    fireEvent.click(screen.getByTestId('case-create-btn'))
  }

  it.each([
    ['no name', ''],
    ['a name made only of spaces', '   ']
  ])('asks for the name when %s is saved', async (_, operatorName) => {
    mount({ operatorName })

    const field = await findField()
    expect(field.value).toBe('')
    expect(field.placeholder).toBe('e.g. Alex Smith')
    const note = document.getElementById(field.getAttribute('aria-describedby') ?? '')
    expect(note?.textContent).toBe(NOTE)
  })

  it('keeps the first focus on the Case Name', async () => {
    mount({ operatorName: '' })

    await findField()
    expect(document.activeElement).toBe(screen.getByTestId('case-name-input'))
  })

  it('does not ask when a name is saved', async () => {
    const { client } = mount()

    await waitFor(() =>
      expect(client.getQueryData(settingsQueryOptions.queryKey)?.operatorName).toBe('A. Marsh')
    )
    expect(queryField()).toBeNull()
  })

  it('does not ask while the settings are loading', async () => {
    let finishLoad: () => void = () => {}
    mount({
      getSettings: () =>
        new Promise((resolve) => {
          finishLoad = () => resolve({ operatorName: '' })
        })
    })

    await waitFor(() => expect(window.birdbrain.settings.get).toHaveBeenCalledOnce())
    expect(queryField()).toBeNull()
    finishLoad()
    expect(await findField()).toBeTruthy()
  })

  it.each([
    ['empty', ''],
    ['only spaces', '   ']
  ])('creates the Case and saves no name when the field is %s', async (_, typed) => {
    const { update } = mount({ operatorName: '' })

    fireEvent.change(await findField(), { target: { value: typed } })
    submit()

    await waitFor(() => expect(navigate).toHaveBeenCalled())
    expect(createCase).toHaveBeenCalledOnce()
    expect(update).toHaveBeenCalledExactlyOnceWith({ hasCompletedOnboarding: true })
  })

  it('creates no Case until the typed name is saved', async () => {
    let finishSave: () => void = () => {}
    const { update } = mount({
      operatorName: '',
      saveSettings: (partial) =>
        partial.operatorName === undefined
          ? Promise.resolve(partial)
          : new Promise((resolve) => {
              finishSave = () => resolve(partial)
            })
    })

    fireEvent.change(await findField(), { target: { value: 'A. Marsh' } })
    submit()

    await waitFor(() => expect(update).toHaveBeenCalledWith({ operatorName: 'A. Marsh' }))
    // Long enough for the Case to have been created, were the form not waiting.
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(createCase).not.toHaveBeenCalled()
    finishSave()
    await waitFor(() => expect(createCase).toHaveBeenCalledOnce())
    await waitFor(() => expect(navigate).toHaveBeenCalled())
  })

  it('says so when the save fails, keeps what was typed and creates no Case', async () => {
    mount({ operatorName: '', saveSettings: () => Promise.reject(new Error('disk full')) })

    const field = await findField()
    fireEvent.change(field, { target: { value: 'A. Marsh' } })
    submit()

    expect((await screen.findByRole('alert')).textContent).toBe('The name could not be saved.')
    expect(createCase).not.toHaveBeenCalled()
    expect(navigate).not.toHaveBeenCalled()
    expect(field.value).toBe('A. Marsh')
    expect(field.getAttribute('aria-invalid')).toBe('true')
    expect(screen.getByTestId<HTMLInputElement>('case-name-input').value).toBe('Nightjar')
    await waitFor(() =>
      expect(screen.getByTestId<HTMLButtonElement>('case-create-btn').disabled).toBe(false)
    )

    fireEvent.change(field, { target: { value: 'A. Marsh.' } })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  // Settings fills its fields once, from the first identity it reads, so an identity read
  // before the save and still fresh would leave the name blank there.
  it('shows the saved name in Settings, opened there earlier without one', async () => {
    const { client } = mount({ operatorName: '' })
    await client.prefetchQuery(identityQueryOptions)

    fireEvent.change(await findField(), { target: { value: 'A. Marsh' } })
    submit()
    await waitFor(() => expect(navigate).toHaveBeenCalled())
    cleanup()

    render(
      <QueryClientProvider client={client}>
        <OperatorConfig />
      </QueryClientProvider>
    )
    expect((await screen.findByLabelText<HTMLInputElement>(/^Operator Name/)).value).toBe(
      'A. Marsh'
    )
  })
})

describe('NewCaseWizard start step (#1514)', () => {
  it('opens on the three ways a Case begins', () => {
    search.current = {}
    mount()
    expect(screen.getByRole('heading', { name: 'Start a Case' })).toBeTruthy()
    expect(
      screen.getByText(
        'Paste an invite from the Case’s Owner. Syncs while Birdbrain is open here and on ' +
          'another member’s computer.'
      )
    ).toBeTruthy()
    expect(screen.queryByTestId('case-name-input')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /Blank Case/ }))
    expect(navigate).toHaveBeenLastCalledWith({ to: '/cases/new', search: { blank: true } })
    fireEvent.click(screen.getByRole('button', { name: /Join a shared Case/ }))
    expect(navigate).toHaveBeenLastCalledWith({ to: '/cases/new', search: { join: true } })
  })

  it('imports an archive from the start step and reports a failed inspection', async () => {
    search.current = {}
    inspectCaseArchive.mockRejectedValueOnce(new Error('Not a Case Archive'))
    mount()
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
    mount()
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
