// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { renderHook, waitFor, cleanup } from '@testing-library/react'
import {
  focusManager,
  onlineManager,
  QueryClient,
  QueryClientProvider,
  QueryObserver
} from '@tanstack/react-query'
import { createElement, type ReactNode } from 'react'
import { fakeBridge } from '../fakeBridge'
import { stagingToolReportQueryOptions, useStagingMutations } from '@renderer/lib/api/staging'
import { queryKeys } from '@renderer/lib/api/keys'
import { queryClient as appQueryClient } from '@renderer/lib/queryClient'

const notifyWarn = vi.hoisted(() => vi.fn())
const notifyError = vi.hoisted(() => vi.fn())
const notifyInfo = vi.hoisted(() => vi.fn())
vi.mock('@renderer/lib/notify', () => ({
  notify: { error: notifyError, warn: notifyWarn, success: vi.fn(), info: notifyInfo }
}))

afterEach(() => {
  cleanup()
  notifyWarn.mockReset()
  notifyError.mockReset()
  notifyInfo.mockReset()
})

function setup(client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  const invalidate = vi.spyOn(client, 'invalidateQueries')
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children)
  const { result } = renderHook(() => useStagingMutations('case1'), { wrapper })
  return { result, invalidate }
}

describe('useStagingMutations', () => {
  it('upload refreshes the inventory only when something landed', async () => {
    const upload = vi.fn(async (): Promise<Array<{ id: string }>> => [])
    fakeBridge({ staging: { upload } })
    const { result, invalidate } = setup()
    result.current.upload.mutate()
    await waitFor(() => expect(upload).toHaveBeenCalledWith('case1'))
    await waitFor(() => expect(result.current.upload.isSuccess).toBe(true))
    expect(invalidate).not.toHaveBeenCalled()

    upload.mockResolvedValueOnce([{ id: 's1' }])
    result.current.upload.mutate()
    await waitFor(() =>
      expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.exhibitInventory('case1') })
    )
  })

  // On the app's own client, whose mutation cache raises the generic notice.
  it.each([
    {
      failure: 'names the file, the reason and the files already pooled',
      rejection: {
        message:
          'big.bin was not added: it is over the 200 MB limit. ' +
          '2 files before it are in the Staging Pool.',
        code: 'STAGING_UPLOAD_FAILED'
      },
      said:
        'big.bin was not added: it is over the 200 MB limit. ' +
        '2 files before it are in the Staging Pool.'
    },
    {
      failure: 'keeps the general sentence for any other refusal',
      rejection: { message: 'Case not found', code: 'NOT_FOUND' },
      said: "Couldn't add files to the staging pool."
    }
  ])('a failed upload $failure, in one notice', async ({ rejection, said }) => {
    fakeBridge({ staging: { upload: vi.fn(() => Promise.reject(rejection)) } })
    const { result, invalidate } = setup(appQueryClient)
    result.current.upload.mutate()
    await waitFor(() => expect(result.current.upload.isError).toBe(true))
    expect(notifyError.mock.calls).toEqual([
      [said, { code: 'mutation.failed', cause: expect.any(Error) }]
    ])
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.exhibitInventory('case1') })
  })

  it('commit refreshes the inventory and the manifest snapshot', async () => {
    const commit = vi.fn(async () => ({ outcomes: [] }))
    fakeBridge({ staging: { commit } })
    const { result, invalidate } = setup()
    result.current.commit.mutate(['s1', 's2'])
    await waitFor(() => expect(commit).toHaveBeenCalledWith('case1', ['s1', 's2']))
    await waitFor(() =>
      expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.manifestSnapshot('case1') })
    )
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.exhibitInventory('case1') })
  })

  it('says a commit refused for want of an operator name was refused, once per batch (X47)', async () => {
    const commit = vi.fn(async () => ({
      outcomes: [
        { stagingId: 's1', status: 'refused', reason: 'operator_name_required' },
        { stagingId: 's2', status: 'refused', reason: 'operator_name_required' }
      ]
    }))
    fakeBridge({ staging: { commit } })
    const { result } = setup()
    result.current.commit.mutate(['s1', 's2'])
    await waitFor(() => expect(result.current.commit.isSuccess).toBe(true))
    expect(notifyWarn.mock.calls).toEqual([['No Operator name. Set one in Settings → Operator.']])
  })

  it('says nothing about a commit no operator check refused', async () => {
    const commit = vi.fn(async () => ({
      outcomes: [{ stagingId: 's1', status: 'refused', reason: 'changed' }]
    }))
    fakeBridge({ staging: { commit } })
    const { result } = setup()
    result.current.commit.mutate(['s1'])
    await waitFor(() => expect(result.current.commit.isSuccess).toBe(true))
    expect(notifyWarn).not.toHaveBeenCalled()
  })

  it('discard refreshes the inventory', async () => {
    const discard = vi.fn(async () => ({ discarded: ['s1'] }))
    fakeBridge({ staging: { discard } })
    const { result, invalidate } = setup()
    result.current.discard.mutate(['s1'])
    await waitFor(() => expect(discard).toHaveBeenCalledWith('case1', ['s1']))
    await waitFor(() =>
      expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.exhibitInventory('case1') })
    )
  })
})

// Decision 2 on #2443, with the design's rule that the preview reads the file each time it
// opens: one read per open, none on a window focus or a reconnect while the row stays open.
describe('stagingToolReportQueryOptions', () => {
  it('reads a pooled row for each open, and not again while it stays open', async () => {
    const readToolReport = vi.fn(async () => ({ status: 'refused', reason: 'missing' }))
    fakeBridge({ staging: { readToolReport } })
    const options = stagingToolReportQueryOptions('case1', 's1')
    expect(options.queryKey).toEqual(['staging', 'toolReport', 'case1', 's1'])
    expect(options.queryKey).toEqual(queryKeys.stagingToolReport('case1', 's1'))
    const client = new QueryClient()
    // Mounted, as the provider mounts it, so focus and reconnect reach its queries.
    client.mount()
    const open = new QueryObserver(client, options)
    const close = open.subscribe(() => {})
    try {
      await waitFor(() =>
        expect(open.getCurrentResult().data).toEqual({ status: 'refused', reason: 'missing' })
      )
      focusManager.setFocused(false)
      focusManager.setFocused(true)
      onlineManager.setOnline(false)
      onlineManager.setOnline(true)
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(readToolReport.mock.calls).toEqual([['case1', 's1']])
    } finally {
      close()
      focusManager.setFocused(undefined)
      onlineManager.setOnline(true)
    }

    const again = new QueryObserver(client, options).subscribe(() => {})
    await waitFor(() => expect(readToolReport).toHaveBeenCalledTimes(2))
    again()
    client.unmount()
  })
})

// #1190. A failed read leaves the PDF committed and signs nothing for the failed part.
describe('what a commit says of a PDF whose text or metadata was not recorded', () => {
  type Reasons = { text?: string; 'pdf-metadata'?: string }
  const committed = (id: string, reasons: Reasons) => ({
    stagingId: id,
    status: 'committed',
    exhibitId: `exhibit-${id}`,
    exhibitNumber: 1,
    derivations: (['text', 'pdf-metadata'] as const).map((derivation) =>
      reasons[derivation]
        ? { derivation, status: 'not-recorded', reason: reasons[derivation] }
        : { derivation, status: 'recorded' }
    )
  })
  const both = (reason: string): Reasons => ({ text: reason, 'pdf-metadata': reason })

  async function commit(outcomes: unknown[], rows = [{ id: 's1', name: 'scan.pdf' }]) {
    fakeBridge({ staging: { commit: vi.fn(async () => ({ outcomes })) } })
    const client = new QueryClient()
    client.setQueryData(queryKeys.exhibitInventory('case1'), { caseId: 'case1', rows })
    const { result } = setup(client)
    result.current.commit.mutate(['s1'])
    await waitFor(() => expect(result.current.commit.isSuccess).toBe(true))
  }

  it('says nothing when both were recorded, or when the file is no PDF', async () => {
    const other = { stagingId: 's2', status: 'committed', exhibitId: 'e2', exhibitNumber: 2 }
    await commit([committed('s1', {}), other])
    expect(notifyWarn).not.toHaveBeenCalled()
    expect(notifyInfo).not.toHaveBeenCalled()
  })

  it('names the PDF, what is missing and why, and logs it', async () => {
    await commit([committed('s1', both('password'))])
    expect(notifyWarn.mock.calls).toEqual([
      [
        'The text and metadata of scan.pdf were not recorded',
        {
          description: 'The reader needed a password. The PDF is committed.',
          code: 'exhibits.derivation_failed'
        }
      ]
    ])
  })

  it('says a scan has no text as information, not as a warning', async () => {
    await commit([committed('s1', { text: 'no-text' })])
    expect(notifyInfo.mock.calls).toEqual([
      [
        'The text of scan.pdf was not recorded',
        {
          description: 'No text was read, as from a scan. The PDF is committed.',
          wrap: true
        }
      ]
    ])
    expect(notifyWarn).not.toHaveBeenCalled()
  })

  it('finds the name when the inventory already holds the Exhibit, and does without', async () => {
    await commit(
      [committed('s1', { 'pdf-metadata': 'incomplete' })],
      [{ id: 'exhibit-s1', name: 'b.pdf' }]
    )
    await commit([committed('s1', { 'pdf-metadata': 'incomplete' })], [])
    expect(notifyWarn.mock.calls.map(([title]) => title)).toEqual([
      'The metadata of b.pdf was not recorded',
      'The metadata of the PDF was not recorded'
    ])
  })

  it('gives one notice for a batch, with the PDFs under each reason', async () => {
    const scans = ['s1', 's2', 's3', 's4', 's5']
    await commit(
      [...scans.map((id) => committed(id, { text: 'no-text' })), committed('s6', both('timeout'))],
      [...scans, 's6'].map((id) => ({ id, name: `${id}.pdf` }))
    )
    expect(notifyInfo).not.toHaveBeenCalled()
    expect(notifyWarn.mock.calls).toEqual([
      [
        'Text or metadata of 6 PDFs was not recorded',
        {
          description:
            's1.pdf, s2.pdf, s3.pdf and 2 more: No text was read, as from a scan. ' +
            's6.pdf: The reader did not finish in time and was stopped. The PDFs are committed.',
          code: 'exhibits.derivation_failed'
        }
      ]
    ])
  })
})

// #47. An image without EXIF data has no derivations, so it adds nothing to a notice.
describe('what a commit says of an image whose EXIF data was not recorded', () => {
  const committed = (id: string, derivation: string, reason: string) => ({
    stagingId: id,
    status: 'committed',
    exhibitId: `exhibit-${id}`,
    exhibitNumber: 1,
    derivations: [{ derivation, status: 'not-recorded', reason }]
  })

  async function commit(outcomes: unknown[], names: string[]) {
    fakeBridge({ staging: { commit: vi.fn(async () => ({ outcomes })) } })
    const client = new QueryClient()
    const rows = names.map((name, i) => ({ id: `s${i + 1}`, name }))
    client.setQueryData(queryKeys.exhibitInventory('case1'), { caseId: 'case1', rows })
    const { result } = setup(client)
    result.current.commit.mutate(['s1'])
    await waitFor(() => expect(result.current.commit.isSuccess).toBe(true))
    expect(notifyInfo).not.toHaveBeenCalled()
    return notifyWarn.mock.lastCall
  }

  it.each([
    ['unreadable', 'No EXIF data could be read, and the file may hold some.'],
    ['conflicting', 'The file gives two different values for one field.'],
    ['incomplete', 'The reader could not read all of it, so it was left unsigned.']
  ])('names the image and why: %s', async (reason, why) => {
    expect(await commit([committed('s1', 'exif', reason)], ['a.jpg'])).toEqual([
      'The EXIF data of a.jpg was not recorded',
      { description: `${why} The image is committed.`, code: 'exhibits.derivation_failed' }
    ])
  })

  it('does without the name', async () => {
    expect(await commit([committed('s1', 'exif', 'crashed')], [])).toMatchObject([
      'The EXIF data of the image was not recorded',
      {}
    ])
  })

  it('gives one notice for several images', async () => {
    const outcomes = [committed('s1', 'exif', 'crashed'), committed('s2', 'exif', 'unreadable')]
    expect(await commit(outcomes, ['a.jpg', 'b.png'])).toMatchObject([
      'EXIF data of 2 images was not recorded',
      {
        description:
          'a.jpg: The reader stopped before it was done. ' +
          'b.png: No EXIF data could be read, and the file may hold some. The images are committed.'
      }
    ])
  })

  it('gives one notice for a PDF and an image, a warning when only the PDF is a scan', async () => {
    const outcomes = [committed('s1', 'text', 'no-text'), committed('s2', 'exif', 'timeout')]
    expect(await commit(outcomes, ['scan.pdf', 'a.jpg'])).toMatchObject([
      'Data read from 2 files was not recorded',
      {
        description:
          'scan.pdf: No text was read, as from a scan. ' +
          'a.jpg: The reader did not finish in time and was stopped. The files are committed.'
      }
    ])
  })
})

describe('useStagingMutations and the tool report reading', () => {
  it('reads again each row a commit found changed, missing or gone, and no other', async () => {
    const commit = vi.fn(async () => ({
      outcomes: [
        { stagingId: 's1', status: 'refused', reason: 'changed' },
        { stagingId: 's2', status: 'refused', reason: 'missing' },
        { stagingId: 's3', status: 'refused', reason: 'not_found' },
        { stagingId: 's4', status: 'refused', reason: 'operator_name_required' },
        { stagingId: 's5', status: 'committed', exhibitId: 'e5', exhibitNumber: 5 },
        { stagingId: 's6', status: 'failed', error: 'Error' }
      ]
    }))
    fakeBridge({ staging: { commit } })
    const { result, invalidate } = setup()
    result.current.commit.mutate(['s1', 's2', 's3', 's4', 's5', 's6'])
    await waitFor(() => expect(result.current.commit.isSuccess).toBe(true))
    const readings = invalidate.mock.calls
      .map(([filters]) => filters?.queryKey)
      .filter((key) => key?.[0] === 'staging')
    expect(readings).toEqual(
      ['s1', 's2', 's3'].map((id) => queryKeys.stagingToolReport('case1', id))
    )
  })
})
