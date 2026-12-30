import { beforeEach, describe, expect, it, vi } from 'vitest'
import { IpcFailure } from '@main/ipcWrap'
import type { IpcCaller } from '@main/ipc/handlers'

const AnchorCaseMismatchError = vi.hoisted(
  () =>
    class extends Error {
      constructor(msg: string) {
        super(msg)
      }
    }
)
const MentionCaseMismatchError = vi.hoisted(
  () =>
    class extends Error {
      constructor(msg: string) {
        super(msg)
      }
    }
)

const captureRepo = vi.hoisted(() => ({ searchCaptures: vi.fn() }))
const extractedDataRepo = vi.hoisted(() => ({
  getExtractedCategories: vi.fn(),
  getExtractedSubcategories: vi.fn(),
  getExtractedItems: vi.fn(),
  getExtractedDataCountForCase: vi.fn(),
  searchExtractedData: vi.fn()
}))
const noteRepo = vi.hoisted(() => ({
  AnchorCaseMismatchError,
  listNotes: vi.fn(),
  getNote: vi.fn(),
  createNote: vi.fn(),
  updateNote: vi.fn(),
  deleteNote: vi.fn(),
  getNoteCount: vi.fn(),
  searchPinNotes: vi.fn(),
  searchShownNotes: vi.fn()
}))
const noteReferenceRepo = vi.hoisted(() => ({
  MentionCaseMismatchError,
  referencesForNote: vi.fn(),
  backlinksForTarget: vi.fn(),
  backlinkCountsForCase: vi.fn(),
  referenceEdgesForCase: vi.fn()
}))

vi.mock('@main/services/db/captureRepo', () => captureRepo)
vi.mock('@main/services/db/extractedDataRepo', () => extractedDataRepo)
vi.mock('@main/services/db/noteRepo', () => noteRepo)
vi.mock('@main/services/db/noteReferenceRepo', () => noteReferenceRepo)
const captureDeletions = vi.hoisted(() => vi.fn())
vi.mock('@main/services/captureDeletions', () => ({ captureDeletions }))

const { noteHandlers } = await import('@main/ipc/noteHandlers')

const caller: IpcCaller = { send: vi.fn() }

describe('noteHandlers', () => {
  function setup() {
    const captureLifecycle = {
      reprocessCase: vi.fn(async () => ({ processed: 2, failed: [], extracted: 5 }))
    }
    const handlers = noteHandlers({ captureLifecycle })
    return { captureLifecycle, handlers }
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('answers who deleted the Captures of a Case', () => {
    const { handlers } = setup()
    const deletions = [{ captureId: 'cap', operatorName: 'J. Lind', timestamp: '2026-12-13' }]
    captureDeletions.mockReturnValueOnce(deletions)
    expect(handlers['notes:captureDeletions'](caller, 'c1')).toBe(deletions)
    expect(captureDeletions).toHaveBeenCalledWith('c1')
    expect(() => handlers['notes:captureDeletions'](caller, 7 as never)).toThrow(IpcFailure)
  })

  it('maps cross-case anchor and mention errors on notes:create and notes:update', () => {
    const { handlers } = setup()

    noteRepo.createNote.mockImplementationOnce(() => {
      throw new AnchorCaseMismatchError('anchor in another case')
    })
    try {
      handlers['notes:create'](caller, { caseId: 'c1', title: 'T', body: '' })
      expect.unreachable()
    } catch (err) {
      expect(err).toBeInstanceOf(IpcFailure)
      expect(err).toMatchObject({ code: 'ANCHOR_CASE_MISMATCH' })
    }

    noteRepo.updateNote.mockImplementationOnce(() => {
      throw new MentionCaseMismatchError('mention in another case')
    })
    try {
      handlers['notes:update'](caller, { id: 'n1', title: 'T' })
      expect.unreachable()
    } catch (err) {
      expect(err).toMatchObject({ code: 'MENTION_CASE_MISMATCH' })
    }
  })

  it('validates notes:backlinks and notes:referenceEdges payloads', () => {
    const { handlers } = setup()

    for (const bad of [
      null,
      { caseId: 'c1', targetId: 't1', targetType: 'unknown' },
      { caseId: 1, targetId: 't1', targetType: 'capture' }
    ]) {
      try {
        handlers['notes:backlinks'](caller, bad as never)
        expect.unreachable()
      } catch (err) {
        expect(err).toMatchObject({ code: 'INVALID_BACKLINKS_PAYLOAD' })
      }
    }

    noteReferenceRepo.backlinksForTarget.mockReturnValueOnce([])
    expect(
      handlers['notes:backlinks'](caller, {
        caseId: 'c1',
        targetId: 'cap-1',
        targetType: 'capture'
      })
    ).toEqual([])

    expect(() => handlers['notes:referenceEdges'](caller, 123 as never)).toThrow(IpcFailure)
  })

  it('maps FTS5 errors on notes:search and search:query to SEARCH_FAILED', () => {
    const { handlers } = setup()
    noteRepo.searchShownNotes.mockImplementationOnce(() => {
      throw new Error('fts5 syntax error')
    })
    captureRepo.searchCaptures.mockImplementationOnce(() => {
      throw new Error('fts5 syntax error')
    })

    for (const run of [
      () => handlers['notes:search'](caller, 'c1', 'foo AND'),
      () => handlers['search:query'](caller, 'c1', 'foo AND')
    ]) {
      try {
        run()
        expect.unreachable()
      } catch (err) {
        expect(err).toMatchObject({ code: 'SEARCH_FAILED' })
      }
    }
  })

  it('searches pin notes, and refuses a payload that is not two strings', () => {
    const { handlers } = setup()
    noteRepo.searchPinNotes.mockReturnValueOnce([])
    expect(handlers['notes:searchPins'](caller, 'c1', 'ferry')).toEqual([])
    expect(noteRepo.searchPinNotes).toHaveBeenCalledWith('c1', 'ferry')
    expect(() => handlers['notes:searchPins'](caller, 'c1', undefined as never)).toThrow(
      'Invalid pin note search'
    )
  })

  it('forwards extractedData:* channels including reprocess', async () => {
    const { captureLifecycle, handlers } = setup()
    extractedDataRepo.getExtractedCategories.mockReturnValueOnce(['emails'])
    extractedDataRepo.getExtractedSubcategories.mockReturnValueOnce(['personal'])
    extractedDataRepo.getExtractedItems.mockReturnValueOnce([])
    extractedDataRepo.getExtractedDataCountForCase.mockReturnValueOnce(3)
    const found = { results: [], truncated: false }
    extractedDataRepo.searchExtractedData.mockReturnValueOnce(found)

    expect(handlers['extractedData:categories'](caller, 'c1')).toEqual(['emails'])
    expect(handlers['extractedData:subcategories'](caller, 'c1', 'emails')).toEqual(['personal'])
    expect(handlers['extractedData:items'](caller, 'c1', 'emails', 'personal')).toEqual([])
    expect(handlers['extractedData:count'](caller, 'c1')).toBe(3)
    expect(handlers['extractedData:search'](caller, 'c1', 'alice')).toEqual(found)
    await expect(handlers['extractedData:reprocess'](caller, 'c1')).resolves.toEqual({
      processed: 2,
      failed: [],
      extracted: 5
    })
    expect(captureLifecycle.reprocessCase).toHaveBeenCalledWith('c1')
  })
})
