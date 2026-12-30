// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ExportResult } from '@shared/ipc'
import type {
  AnnotationSummary,
  BirdbrainSettings,
  Case,
  ExportDialogPreflight,
  ExportOptions,
  UndrawnCapture
} from '@shared/types'

const { notifySuccess, notifyError } = vi.hoisted(() => ({
  notifySuccess: vi.fn(),
  notifyError: vi.fn()
}))
vi.mock('@renderer/lib/notify', () => ({
  notify: { success: notifySuccess, error: notifyError }
}))

import { ExportDialog } from '@renderer/components/export/ExportDialog'
import { fakeBridge } from '../renderer/fakeBridge'
import { NO_CONTENTS } from '../renderer/exportContents'
import { stubMatchMedia } from './matchMediaStub'

const CASE: Case = {
  id: 'case-1',
  name: 'Case One',
  isDemo: false,
  archived: false,
  createdAt: '2026-08-01T00:00:00.000Z',
  updatedAt: '2026-08-01T00:00:00.000Z'
}
const SUMMARY: AnnotationSummary = {
  captureCount: 3,
  groups: { boxes: 4, highlights: 1, labels: 2, strokes: 0, pins: 5, redactions: 4 },
  redactedCaptureCount: 2,
  pagesLeftOutCount: 3,
  imageRedactions: 0,
  redactedImageCount: 0,
  originalImagesLeftOutCount: 0,
  unverifiedAuthors: []
}
const PREFLIGHT: ExportDialogPreflight = {
  captureCount: 12,
  stampedCaptureCount: 12,
  unstampedCaptureCount: 0,
  pendingCaptureCount: 0,
  noneCaptureCount: 0,
  deletedCaptures: { status: 'read', count: 0, sites: [] },
  carriesOtherManifests: false,
  annotations: SUMMARY,
  contents: NO_CONTENTS,
  holdsExhibits: true
}
const OPERATOR = {
  operatorName: 'Riley Quinn',
  operatorRole: '',
  operatorOrganization: ''
} as BirdbrainSettings
const WRITTEN: ExportResult = { canceled: false, filePath: 'Case_One_evidence.zip' }
const BOX: UndrawnCapture = {
  captureId: 'cap-a',
  citation: '3',
  title: 'Harbor board',
  reason: 'The screenshot could not be read.',
  redaction: false
}
const REDACTED: UndrawnCapture = {
  captureId: 'cap-b',
  citation: '7',
  title: 'Ferry log',
  reason: 'A shape has no size.',
  redaction: true
}
const IMAGE: UndrawnCapture = {
  captureId: 'img-a',
  image: true,
  citation: '9',
  title: 'scan.bmp',
  reason: 'Birdbrain could not draw on the image file.',
  redaction: true
}
const SWITCHES = [
  'Rectangles and arrows',
  'Highlights',
  'Text labels',
  'Free-draw',
  'Pins and notes',
  'Redactions'
]

let preflight: ReturnType<typeof vi.fn>
let getCase: ReturnType<typeof vi.fn>
let generateReport: ReturnType<typeof vi.fn>

function renderDialog(onClose = vi.fn()) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
  })
  return render(
    <QueryClientProvider client={client}>
      <ExportDialog caseId="case-1" caseName="Case One" onClose={onClose} />
    </QueryClientProvider>
  )
}

const section = () => screen.getByTestId('export-annotations')
const toggle = (name: string) => screen.getByRole('switch', { name })
const isOn = (name: string) => toggle(name).getAttribute('aria-checked') === 'true'
const exportNow = () => fireEvent.click(screen.getByTestId('export-submit'))
const sent = (): ExportOptions[] =>
  generateReport.mock.calls.map(([, options]) => options as ExportOptions)

beforeEach(() => {
  stubMatchMedia(false)
  preflight = vi.fn().mockResolvedValue(PREFLIGHT)
  getCase = vi.fn().mockResolvedValue(CASE)
  generateReport = vi.fn().mockResolvedValue(WRITTEN)
  fakeBridge({
    export: { preflight, generateReport },
    cases: { get: getCase },
    selectors: { matchCounts: vi.fn().mockResolvedValue({}) },
    wayback: { listForCase: vi.fn().mockResolvedValue([]) },
    settings: { get: vi.fn().mockResolvedValue(OPERATOR) },
    onExportProgress: vi.fn(() => vi.fn()),
    onArchiveProgress: vi.fn(() => vi.fn())
  })
})

afterEach(() => {
  cleanup()
  notifySuccess.mockReset()
  notifyError.mockReset()
})

describe('annotations in the report', () => {
  it('counts the Captures with annotations, each group, and the Redactions', async () => {
    renderDialog()

    await screen.findByRole('heading', {
      name: 'Annotations in the report · 3 of 12 Captures'
    })
    const counts = ['boxes', 'highlights', 'labels', 'strokes', 'pins', 'redactions'].map(
      (group) => screen.getByTestId(`export-annotations-${group}`).textContent
    )
    expect(counts).toEqual(['4', '1', '2', '0', '5', '4 on 2 Captures'])

    fireEvent.click(screen.getByRole('radio', { name: /^Working Copy/ }))
    expect(
      screen.getByRole('heading', {
        name: 'Annotations in the copied screenshots · 3 of 12 Captures'
      })
    ).toBeTruthy()
  })

  it('offers every switch, all on, and an export with all on names no group', async () => {
    renderDialog()

    expect(screen.getAllByRole('switch')).toHaveLength(SWITCHES.length)
    expect(SWITCHES.map(isOn)).toEqual(SWITCHES.map(() => true))
    exportNow()

    await waitFor(() => expect(generateReport).toHaveBeenCalledTimes(1))
    expect(sent()[0]).not.toHaveProperty('withoutAnnotations')
    expect(sent()[0]).not.toHaveProperty('undrawnAccepted')
    expect(sent()[0]?.include.annotations).toBe('burned')
  })

  it.each([
    ['Rectangles and arrows', 'boxes'],
    ['Highlights', 'highlights'],
    ['Text labels', 'labels'],
    ['Free-draw', 'strokes'],
    ['Pins and notes', 'pins'],
    ['Redactions', 'redactions']
  ])('leaves out only the group of the %s switch', async (name, group) => {
    renderDialog()

    fireEvent.click(toggle(name))
    expect(SWITCHES.filter((other) => !isOn(other))).toEqual([name])
    exportNow()

    await waitFor(() => expect(generateReport).toHaveBeenCalledTimes(1))
    expect(sent()[0]?.withoutAnnotations).toEqual([group])
  })

  it('puts a group back when its switch is pressed again', async () => {
    renderDialog()

    fireEvent.click(toggle('Highlights'))
    fireEvent.click(toggle('Highlights'))
    exportNow()

    await waitFor(() => expect(generateReport).toHaveBeenCalledTimes(1))
    expect(sent()[0]).not.toHaveProperty('withoutAnnotations')
  })

  it('keeps Redactions on when every other switch is off and the choice changes', async () => {
    renderDialog()

    for (const name of SWITCHES.slice(0, -1)) fireEvent.click(toggle(name))
    fireEvent.click(screen.getByRole('radio', { name: /^Working Copy/ }))
    fireEvent.click(screen.getByRole('radio', { name: /^Evidence Package/ }))

    expect(isOn('Redactions')).toBe(true)
    exportNow()
    await waitFor(() => expect(generateReport).toHaveBeenCalledTimes(1))
    expect(sent()[0]?.withoutAnnotations).toEqual([
      'boxes',
      'highlights',
      'labels',
      'strokes',
      'pins'
    ])
  })

  it('says where a Redaction is black and where the original stays, for each class', () => {
    renderDialog()

    expect(section().textContent).toContain(
      'Solid black in the report only. The Evidence Package keeps every original.'
    )
    fireEvent.click(screen.getByRole('radio', { name: /^Working Copy/ }))
    expect(section().textContent).toContain(
      'Solid black in the copied screenshots and uploaded images. The Case, a Case Archive and ' +
        'an Evidence Package keep every original.'
    )
    expect(section().textContent).not.toContain('in the report')
  })

  it('follows the same switches in a Working Copy', async () => {
    renderDialog()

    fireEvent.click(screen.getByRole('radio', { name: /^Working Copy/ }))
    fireEvent.click(toggle('Pins and notes'))
    exportNow()

    await waitFor(() => expect(generateReport).toHaveBeenCalledTimes(1))
    expect(sent()[0]?.exportClass).toBe('working-copy')
    expect(sent()[0]?.withoutAnnotations).toEqual(['pins'])
  })

  it('names every member only in a Shared Case', async () => {
    const line = "Includes every member's annotations. Legends name each author."
    const { unmount } = renderDialog()
    await screen.findByText(/3 of 12 Captures/)
    expect(screen.queryByText(line)).toBeNull()
    unmount()

    getCase.mockResolvedValue({ ...CASE, sharedAt: '2026-08-02T00:00:00.000Z' })
    renderDialog()
    expect(await screen.findByText(line)).toBeTruthy()
  })

  it('names the authors left out because their signatures did not verify', async () => {
    const { unmount } = renderDialog()
    await screen.findByText(/3 of 12 Captures/)
    expect(screen.queryByTestId('export-annotations-unverified')).toBeNull()
    unmount()

    preflight.mockResolvedValue({
      ...PREFLIGHT,
      annotations: { ...SUMMARY, unverifiedAuthors: ['M. Osei', 'T. Reyes'] }
    })
    renderDialog()
    expect((await screen.findByTestId('export-annotations-unverified')).textContent).toBe(
      'Left out, because their signatures did not verify: annotations by M. Osei, T. Reyes.'
    )
  })

  it('keeps the switches, without any count, when the preflight fails', async () => {
    preflight.mockRejectedValue(new Error('manifest unreadable'))
    renderDialog()

    await screen.findByText(/^Birdbrain could not count deleted Captures/)
    expect(screen.getByRole('heading', { name: 'Annotations in the report' })).toBeTruthy()
    expect(screen.queryByTestId('export-annotations-pins')).toBeNull()
    fireEvent.click(toggle('Redactions'))
    expect(isOn('Redactions')).toBe(false)

    fireEvent.click(screen.getByRole('radio', { name: /^Working Copy/ }))
    expect(
      screen.getByRole('heading', { name: 'Annotations in the copied screenshots' })
    ).toBeTruthy()
  })

  it('does not show for a Case Archive, or without screenshots to draw into', () => {
    renderDialog()

    fireEvent.click(screen.getByRole('radio', { name: /^Case Archive/ }))
    expect(screen.queryByTestId('export-annotations')).toBeNull()

    fireEvent.click(screen.getByRole('radio', { name: /^Evidence Package/ }))
    expect(section()).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Customise contents' }))
    expect(screen.queryByText('Burn annotations into screenshots')).toBeNull()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Screenshots' }))
    expect(screen.queryByTestId('export-annotations')).toBeNull()
  })
})

// #2615: the saved page would show what a Redaction hides in the copied screenshot.
describe('the saved pages a Working Copy leaves out', () => {
  const line = () => screen.queryByTestId('export-pages-left-out')?.textContent ?? null
  const choose = (name: RegExp) => fireEvent.click(screen.getByRole('radio', { name }))
  const customise = () =>
    fireEvent.click(screen.getByRole('button', { name: /^(Customise contents|Custom selection)$/ }))
  const untick = (name: string) => fireEvent.click(screen.getByRole('checkbox', { name }))
  const read = () => screen.findByText('Whole Case · 12 Captures')
  const holding = (pagesLeftOutCount: number): ExportDialogPreflight => ({
    ...PREFLIGHT,
    annotations: { ...SUMMARY, pagesLeftOutCount }
  })
  const SOME =
    'The saved pages of 3 Captures are left out, because the pages would show what a Redaction ' +
    'hides.'
  const UNCOUNTED =
    'The saved page of each Capture with a Redaction is left out, because the page would show ' +
    'what the Redaction hides.'

  it.each([
    [0, null],
    [
      1,
      'The saved page of 1 Capture is left out, because the page would show what a Redaction hides.'
    ],
    [3, SOME]
  ])('says how many before the export: %i', async (count, expected) => {
    preflight.mockResolvedValue(holding(count))
    renderDialog()
    await read()
    choose(/^Working Copy/)

    expect(line()).toBe(expected)
  })

  it('says it with Screenshots off as well', async () => {
    renderDialog()
    await read()
    choose(/^Working Copy/)
    customise()
    untick('Screenshots')

    expect(screen.queryByTestId('export-annotations')).toBeNull()
    expect(line()).toBe(SOME)
  })

  it('says it without a number when the count could not be read', async () => {
    preflight.mockRejectedValue(new Error('manifest unreadable'))
    renderDialog()
    choose(/^Working Copy/)

    await waitFor(() => expect(line()).toBe(UNCOUNTED))
  })

  it('says nothing while the count is still being read', () => {
    preflight.mockReturnValue(new Promise(() => {}))
    renderDialog()
    choose(/^Working Copy/)

    expect(line()).toBeNull()
  })

  it('says nothing for an Evidence Package or a Case Archive', async () => {
    renderDialog()
    await read()
    expect(line()).toBeNull()

    choose(/^Working Copy/)
    expect(line()).toBe(SOME)
    choose(/^Case Archive/)
    expect(line()).toBeNull()
  })

  it('says nothing with page archives off', async () => {
    renderDialog()
    await read()
    choose(/^Working Copy/)
    customise()
    untick('Captures (page archives)')

    expect(line()).toBeNull()
  })

  it('says nothing with Redactions off, with or without Screenshots', async () => {
    renderDialog()
    await read()
    choose(/^Working Copy/)
    fireEvent.click(toggle('Redactions'))
    expect(line()).toBeNull()
    customise()
    untick('Screenshots')
    expect(line()).toBeNull()
  })
})

// #1195
describe('the uploaded images whose original a Working Copy leaves out', () => {
  const line = () => screen.queryByTestId('export-original-images-left-out')?.textContent ?? null
  const count = () => screen.getByTestId('export-annotations-redactions').textContent
  const choose = (name: RegExp) => fireEvent.click(screen.getByRole('radio', { name }))
  const read = () => screen.findByText('Whole Case · 12 Captures')
  const holding = (over: Partial<AnnotationSummary>) =>
    preflight.mockResolvedValue({ ...PREFLIGHT, annotations: { ...SUMMARY, ...over } })
  const ONE =
    'The original of 1 uploaded image is left out, with the files Birdbrain made from it, ' +
    'because they could show what a Redaction hides. The Working Copy holds a PNG copy with the ' +
    'Redactions drawn in, or nothing of the image when one cannot be drawn.'

  it.each([
    [0, null],
    [1, ONE],
    [
      2,
      'The originals of 2 uploaded images are left out, with the files Birdbrain made from ' +
        'them, because they could show what a Redaction hides. The Working Copy holds a PNG copy ' +
        'of each with its Redactions drawn in, or nothing of an image when one cannot be drawn.'
    ]
  ])('says how many before the export: %i', async (originalImagesLeftOutCount, expected) => {
    holding({ originalImagesLeftOutCount })
    renderDialog()
    await read()
    expect(line()).toBeNull()
    choose(/^Working Copy/)

    expect(line()).toBe(expected)
  })

  it('says it with Screenshots off as well, and not with Redactions off', async () => {
    holding({ originalImagesLeftOutCount: 1 })
    renderDialog()
    await read()
    choose(/^Working Copy/)
    fireEvent.click(toggle('Redactions'))
    expect(line()).toBeNull()
    fireEvent.click(toggle('Redactions'))
    fireEvent.click(screen.getByRole('button', { name: 'Customise contents' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Screenshots' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Captures (page archives)' }))

    expect(line()).toBe(ONE)
  })

  it('says it without a number when the count could not be read', async () => {
    preflight.mockRejectedValue(new Error('manifest unreadable'))
    renderDialog()
    choose(/^Working Copy/)

    await waitFor(() =>
      expect(line()).toBe(
        'The original of each uploaded image with a Redaction is left out, with the files ' +
          'Birdbrain made from it, because they could show what the Redaction hides. The ' +
          'Working Copy holds a PNG copy with the Redactions drawn in, or nothing of an image ' +
          'when one cannot be drawn.'
      )
    )
  })

  it.each([
    [{}, '4 on 2 Captures', '4 on 2 Captures'],
    [
      // The original of a second image is left out: its layer could not be read.
      { imageRedactions: 3, redactedImageCount: 1, originalImagesLeftOutCount: 2 },
      '4 on 2 Captures',
      '4 on 2 Captures · 3 on 1 uploaded image'
    ],
    [
      {
        imageRedactions: 1,
        redactedImageCount: 1,
        redactedCaptureCount: 0,
        groups: { ...SUMMARY.groups, redactions: 0 }
      },
      '0',
      '1 on 1 uploaded image'
    ]
  ])('counts their Redactions for a Working Copy alone: %j', async (over, evidence, copy) => {
    holding(over)
    renderDialog()
    await read()
    expect(count()).toBe(evidence)
    choose(/^Working Copy/)
    expect(count()).toBe(copy)
  })

  describe('with Screenshots off', () => {
    const withoutScreenshots = () => {
      choose(/^Working Copy/)
      fireEvent.click(screen.getByRole('button', { name: /^(Customise|Custom )/ }))
      fireEvent.click(screen.getByRole('checkbox', { name: 'Screenshots' }))
    }
    const switches = () => screen.queryAllByRole('switch').map((shown) => shown.textContent)

    it('keeps the switch for Redactions alone, since it still decides on the images', async () => {
      getCase.mockResolvedValue({ ...CASE, sharedAt: '2026-08-02T00:00:00.000Z' })
      holding({
        imageRedactions: 3,
        redactedImageCount: 1,
        originalImagesLeftOutCount: 1,
        unverifiedAuthors: ['M. Osei']
      })
      renderDialog()
      await read()
      choose(/^Working Copy/)
      fireEvent.click(toggle('Redactions'))
      withoutScreenshots()

      expect(switches()).toHaveLength(1)
      expect(isOn('Redactions')).toBe(false)
      expect(section().textContent).toBe(
        'Redactions on uploaded imagesRedactions3 on 1 uploaded imageSolid black in the ' +
          'uploaded images. The Case, a Case Archive and an Evidence Package keep every original.'
      )
      expect(line()).toBeNull()

      fireEvent.click(toggle('Redactions'))
      expect(line()).toBe(ONE)
      exportNow()
      await waitFor(() => expect(generateReport).toHaveBeenCalledTimes(1))
      expect(sent()[0]?.include.screenshots).toBe(false)
      expect(sent()[0]).not.toHaveProperty('withoutAnnotations')
    })

    it('keeps it when the images could not be counted, and not when there is none', async () => {
      const { unmount } = renderDialog()
      await read()
      withoutScreenshots()
      expect(switches()).toEqual([])
      unmount()

      preflight.mockRejectedValue(new Error('manifest unreadable'))
      renderDialog()
      withoutScreenshots()
      await waitFor(() => expect(switches()).toHaveLength(1))
    })

    it('shows none for an Evidence Package, which redacts no uploaded image', async () => {
      holding({ originalImagesLeftOutCount: 1 })
      renderDialog()
      await read()
      fireEvent.click(screen.getByRole('button', { name: 'Customise contents' }))
      fireEvent.click(screen.getByRole('checkbox', { name: 'Screenshots' }))
      expect(switches()).toEqual([])
    })
  })
})

describe('annotations that cannot be drawn', () => {
  const prompt = () => screen.findByTestId('export-undrawn')

  it('asks, and names each Capture with its reason', async () => {
    generateReport.mockResolvedValue({ canceled: false, undrawn: [BOX, REDACTED] })
    renderDialog()
    exportNow()

    const asked = await prompt()
    expect(within(asked).getByRole('heading').textContent).toBe(
      "Couldn't draw annotations on 2 Captures. Export without them?"
    )
    expect(
      within(asked)
        .getAllByRole('listitem')
        .map((item) => item.textContent)
    ).toEqual([
      'Exhibit 3 · Harbor boardThe screenshot could not be read.',
      'Exhibit 7 · Ferry logA shape has no size.'
    ])
    expect(
      within(asked)
        .getAllByRole('button')
        .map((button) => button.textContent)
    ).toEqual(['Cancel', 'Export without'])
    expect(notifySuccess).not.toHaveBeenCalled()
  })

  it('says that the image is left out only when a Redaction cannot be drawn', async () => {
    generateReport.mockResolvedValueOnce({ canceled: false, undrawn: [BOX] })
    renderDialog()
    exportNow()

    expect((await prompt()).textContent).toContain("Couldn't draw annotations on 1 Capture.")
    expect(screen.queryByTestId('export-undrawn-redactions')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    generateReport.mockResolvedValueOnce({ canceled: false, undrawn: [BOX, REDACTED] })
    await screen.findByTestId('export-submit')
    exportNow()

    expect((await screen.findByTestId('export-undrawn-redactions')).textContent).toBe(
      '1 Capture has a Redaction that cannot be drawn. Its image would show what the Redaction ' +
        'hides, so it is left out of the report.'
    )
  })

  describe('in a Working Copy', () => {
    const askedOf = async (undrawn: UndrawnCapture[], pageArchives = true) => {
      generateReport.mockResolvedValue({ canceled: false, undrawn })
      renderDialog()
      fireEvent.click(screen.getByRole('radio', { name: /^Working Copy/ }))
      if (!pageArchives) {
        fireEvent.click(screen.getByRole('button', { name: 'Customise contents' }))
        fireEvent.click(screen.getByRole('checkbox', { name: 'Captures (page archives)' }))
      }
      exportNow()
      return (await screen.findByTestId('export-undrawn-redactions')).textContent
    }

    it('says that the saved page is left out as well as the image', async () => {
      expect(await askedOf([BOX, REDACTED])).toBe(
        '1 Capture has a Redaction that cannot be drawn. Its image and its saved page would ' +
          'show what the Redaction hides, so both are left out of the Working Copy.'
      )
    })

    it('says so of more than one', async () => {
      expect(await askedOf([REDACTED, { ...REDACTED, captureId: 'cap-c' }])).toBe(
        '2 Captures have a Redaction that cannot be drawn. Their images and their saved pages ' +
          'would show what the Redactions hide, so they are left out of the Working Copy.'
      )
    })

    it('names an uploaded image apart from a Capture, and what goes with it', async () => {
      expect(await askedOf([REDACTED, IMAGE])).toBe(
        '1 Capture has a Redaction that cannot be drawn. Its image and its saved page would ' +
          'show what the Redaction hides, so both are left out of the Working Copy. ' +
          '1 uploaded image has a Redaction that cannot be drawn. The image and the files ' +
          'Birdbrain made from it are left out of the Working Copy.'
      )
      expect(screen.getByRole('heading').textContent).toBe(
        "Couldn't draw annotations on 1 Capture and 1 uploaded image. Export without them?"
      )
      fireEvent.click(screen.getByRole('button', { name: 'Export without' }))
      await waitFor(() => expect(generateReport).toHaveBeenCalledTimes(2))
      expect(sent()[1]?.undrawnAccepted).toEqual([
        { captureId: 'cap-b', redaction: true },
        { captureId: 'img-a', redaction: true }
      ])
    })

    it('asks about uploaded images alone', async () => {
      expect(await askedOf([IMAGE, { ...IMAGE, captureId: 'img-b' }])).toBe(
        '2 uploaded images have a Redaction that cannot be drawn. The images and the files ' +
          'Birdbrain made from them are left out of the Working Copy.'
      )
      expect(screen.getByRole('heading').textContent).toBe(
        "Couldn't draw annotations on 2 uploaded images. Export without them?"
      )
    })

    it('names only the image with page archives off', async () => {
      expect(await askedOf([REDACTED], false)).toBe(
        '1 Capture has a Redaction that cannot be drawn. Its image would show what the ' +
          'Redaction hides, so it is left out of the Working Copy.'
      )
    })
  })

  it('returns to the form on Cancel, with the switches kept and nothing more sent', async () => {
    const onClose = vi.fn()
    generateReport.mockResolvedValue({ canceled: false, undrawn: [BOX] })
    renderDialog(onClose)
    fireEvent.click(toggle('Highlights'))
    exportNow()

    await prompt()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    await screen.findByTestId('export-submit')
    expect(isOn('Highlights')).toBe(false)
    expect(generateReport).toHaveBeenCalledTimes(1)
    expect(onClose).not.toHaveBeenCalled()
    expect(notifySuccess).not.toHaveBeenCalled()
  })

  it('exports without them, and asks again only for Captures not yet agreed to', async () => {
    const onClose = vi.fn()
    generateReport
      .mockResolvedValueOnce({ canceled: false, undrawn: [BOX] })
      .mockResolvedValueOnce({ canceled: false, undrawn: [REDACTED] })
    renderDialog(onClose)
    fireEvent.click(toggle('Pins and notes'))
    exportNow()

    await screen.findByText('Exhibit 3 · Harbor board')
    fireEvent.click(screen.getByRole('button', { name: 'Export without' }))
    await screen.findByText('Exhibit 7 · Ferry log')
    fireEvent.click(screen.getByRole('button', { name: 'Export without' }))

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(sent().map(({ undrawnAccepted }) => undrawnAccepted)).toEqual([
      undefined,
      [{ captureId: 'cap-a', redaction: false }],
      [
        { captureId: 'cap-a', redaction: false },
        { captureId: 'cap-b', redaction: true }
      ]
    ])
    expect(sent().every(({ withoutAnnotations }) => withoutAnnotations?.[0] === 'pins')).toBe(true)
    expect(notifySuccess).toHaveBeenCalledTimes(1)
  })

  it('sends the newer answer about a Capture it asks about twice', async () => {
    generateReport
      .mockResolvedValueOnce({ canceled: false, undrawn: [BOX] })
      .mockResolvedValueOnce({ canceled: false, undrawn: [{ ...BOX, redaction: true }] })
    renderDialog()
    exportNow()
    await prompt()
    fireEvent.click(screen.getByRole('button', { name: 'Export without' }))
    await screen.findByTestId('export-undrawn-redactions')
    fireEvent.click(screen.getByRole('button', { name: 'Export without' }))

    await waitFor(() => expect(generateReport).toHaveBeenCalledTimes(3))
    expect(sent()[2].undrawnAccepted).toEqual([{ captureId: 'cap-a', redaction: true }])
  })

  it('forgets an earlier agreement when Export is pressed again from the form', async () => {
    generateReport
      .mockResolvedValueOnce({ canceled: false, undrawn: [BOX] })
      .mockResolvedValueOnce({ canceled: true })
    renderDialog()
    exportNow()
    await prompt()
    fireEvent.click(screen.getByRole('button', { name: 'Export without' }))
    await screen.findByTestId('export-submit')
    exportNow()

    await waitFor(() => expect(generateReport).toHaveBeenCalledTimes(3))
    expect(sent()[2]).not.toHaveProperty('undrawnAccepted')
  })

  it('says that no file was written when the dialog was closed before the question', async () => {
    let answer!: (result: ExportResult) => void
    generateReport.mockReturnValue(new Promise<ExportResult>((resolve) => (answer = resolve)))
    const { unmount } = renderDialog()
    exportNow()
    await waitFor(() => expect(generateReport).toHaveBeenCalledTimes(1))
    unmount()
    answer({ canceled: false, undrawn: [BOX, REDACTED] })

    await waitFor(() => expect(notifyError).toHaveBeenCalledTimes(1))
    expect(notifyError).toHaveBeenCalledWith(
      "Export stopped: no file was written. Couldn't draw annotations on 2 Captures. Export " +
        'without them? Open Export to choose.'
    )
  })
})
