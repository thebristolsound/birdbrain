import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IpcFailure } from '@main/ipcWrap'
import type { IpcCaller } from '@main/ipc/handlers'

const caseRepo = vi.hoisted(() => ({ getCase: vi.fn() }))
const selectorRepo = vi.hoisted(() => ({
  listSelectors: vi.fn(),
  getSelector: vi.fn(),
  deleteSelector: vi.fn(),
  listActiveSelectors: vi.fn(),
  getSelectorMatchCounts: vi.fn(),
  getCapturesMatchingSelectors: vi.fn(),
  getSelectorCoverage: vi.fn(),
  getSelectorCaptureMatrix: vi.fn(),
  getLatestSelectorRescan: vi.fn(),
  getSelectorMatchesForExport: vi.fn()
}))

vi.mock('@main/services/db/caseRepo', () => caseRepo)
vi.mock('@main/services/db/selectorRepo', () => selectorRepo)

const { selectorHandlers } = await import('@main/ipc/selectorHandlers')

const caller: IpcCaller = { send: vi.fn() }

describe('selectorHandlers', () => {
  let outDir = ''

  function setup() {
    const showSaveDialog = vi.fn(async () => ({
      canceled: false,
      filePath: join(outDir, 'matches.csv')
    }))
    const selectorLifecycle = {
      createSelector: vi.fn((p) => ({ id: 's1', ...p })),
      bulkCreateSelectors: vi.fn(() => []),
      updateSelector: vi.fn((p) => p),
      rescanSelector: vi.fn(() => 'pass-1')
    }
    const sessionService = {
      snapshot: vi.fn(() => ({
        sessionActive: false,
        activeCaseId: 'case-1',
        captureCount: 0,
        startedAt: null,
        extensionLastSeen: 0
      }))
    }
    const rememberRevealOnly = vi.fn()
    const handlers = selectorHandlers({
      dialog: { showSaveDialog },
      rememberRevealOnly,
      selectorLifecycle,
      sessionService
    })
    return { showSaveDialog, rememberRevealOnly, selectorLifecycle, sessionService, handlers }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    outDir = mkdtempSync(join(tmpdir(), 'birdbrain-selector-ipc-'))
  })

  afterEach(() => {
    rmSync(outDir, { recursive: true, force: true })
  })

  it('refuses empty patterns and invalid regexes on create, bulkCreate, and update', () => {
    const { selectorLifecycle, handlers } = setup()

    try {
      handlers['selectors:create'](caller, { caseId: 'c1', pattern: '   ' })
      expect.unreachable()
    } catch (err) {
      expect(err).toBeInstanceOf(IpcFailure)
      expect(err).toMatchObject({ code: 'SELECTOR_PATTERN_EMPTY' })
    }

    try {
      handlers['selectors:create'](caller, { caseId: 'c1', pattern: 'a(b', isRegex: true })
      expect.unreachable()
    } catch (err) {
      expect(err).toMatchObject({ code: 'SELECTOR_PATTERN_INVALID' })
    }

    try {
      handlers['selectors:bulkCreate'](caller, {
        caseId: 'c1',
        selectors: [{ pattern: '[unclosed', isRegex: true }]
      })
      expect.unreachable()
    } catch (err) {
      expect(err).toMatchObject({ code: 'SELECTOR_PATTERN_INVALID' })
    }

    selectorRepo.getSelector.mockReturnValueOnce({ id: 's1', pattern: 'a(b', isRegex: false })
    try {
      handlers['selectors:update'](caller, { id: 's1', isRegex: true })
      expect.unreachable()
    } catch (err) {
      expect(err).toMatchObject({ code: 'SELECTOR_PATTERN_INVALID' })
    }

    expect(selectorLifecycle.createSelector).not.toHaveBeenCalled()
    expect(selectorLifecycle.bulkCreateSelectors).not.toHaveBeenCalled()
    expect(selectorLifecycle.updateSelector).not.toHaveBeenCalled()
  })

  it('reads the latest rescan of the selector it is given', () => {
    const { handlers } = setup()
    const rescan = { startedAt: '2026-12-30T00:00:00.000Z', finished: null }
    selectorRepo.getLatestSelectorRescan.mockReturnValueOnce(rescan)

    expect(handlers['selectors:latestRescan'](caller, 's1')).toBe(rescan)
    expect(selectorRepo.getLatestSelectorRescan).toHaveBeenCalledWith('s1')
  })

  it('passes activeCaseId from sessionService to listActiveSelectors', () => {
    const { handlers } = setup()
    selectorRepo.listActiveSelectors.mockReturnValueOnce([])

    expect(handlers['selectors:listActive'](caller)).toEqual([])
    expect(selectorRepo.listActiveSelectors).toHaveBeenCalledWith('case-1')
  })

  it('exports selector matches as CSV with scoped filename when selectorId is given', async () => {
    const { showSaveDialog, handlers } = setup()
    caseRepo.getCase.mockReturnValueOnce({ id: 'c1', name: 'Harbor Case' })
    selectorRepo.getSelector.mockReturnValueOnce({ id: 's1', label: 'Vessel ID', pattern: 'IMO' })
    selectorRepo.getSelectorMatchesForExport.mockReturnValueOnce([
      {
        selectorPattern: 'IMO',
        selectorLabel: 'Vessel ID',
        isRegex: false,
        captureUrl: 'https://example.com/',
        captureTitle: 'Ship',
        captureTimestamp: '2026-04-05T12:00:00.000Z'
      }
    ])

    const res = await handlers['selectors:exportMatches'](caller, 'c1', 's1')
    expect(res).toEqual({ exported: true, path: join(outDir, 'matches.csv') })
    expect(showSaveDialog).toHaveBeenCalledWith({
      defaultPath: 'Harbor Case_Vessel ID_matches.csv',
      filters: [{ name: 'CSV', extensions: ['csv'] }]
    })
    expect(readFileSync(join(outDir, 'matches.csv'), 'utf-8')).toContain('Vessel ID')
  })

  describe('the permission to show a saved CSV in its folder', () => {
    beforeEach(() => {
      caseRepo.getCase.mockReturnValueOnce({ id: 'c1', name: 'Harbor Case' })
      selectorRepo.getSelectorMatchesForExport.mockReturnValueOnce([])
    })

    it('is given to the chosen path, once the file is written', async () => {
      const { rememberRevealOnly, handlers } = setup()
      rememberRevealOnly.mockImplementationOnce((path: string) => {
        expect(existsSync(path)).toBe(true)
      })

      await handlers['selectors:exportMatches'](caller, 'c1')

      expect(rememberRevealOnly).toHaveBeenCalledExactlyOnceWith(join(outDir, 'matches.csv'))
    })

    it('is not given when the dialog is canceled', async () => {
      const { showSaveDialog, rememberRevealOnly, handlers } = setup()
      showSaveDialog.mockResolvedValueOnce({ canceled: true, filePath: join(outDir, 'no.csv') })

      expect(await handlers['selectors:exportMatches'](caller, 'c1')).toEqual({ exported: false })

      expect(rememberRevealOnly).not.toHaveBeenCalled()
    })

    it('is not given when the file cannot be written', async () => {
      const { showSaveDialog, rememberRevealOnly, handlers } = setup()
      showSaveDialog.mockResolvedValueOnce({
        canceled: false,
        filePath: join(outDir, 'no-such-folder', 'matches.csv')
      })

      await expect(handlers['selectors:exportMatches'](caller, 'c1')).rejects.toThrow('ENOENT')

      expect(rememberRevealOnly).not.toHaveBeenCalled()
    })
  })
})
