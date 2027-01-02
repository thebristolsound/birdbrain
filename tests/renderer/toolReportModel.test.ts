import { describe, it, expect } from 'vitest'
import type {
  Capture,
  ExhibitToolReportResult,
  InventoryStagedRow,
  StagingToolReportResult,
  ToolReportRecording
} from '@shared/types'
import {
  adapterName,
  filterCounts,
  heldLabel,
  offersRecording,
  propertiesLine,
  readsAsToolReport,
  recordRows,
  refusalReason,
  reportName,
  selectedAddresses,
  toolReportOutcome,
  unrecordedReason
} from '@renderer/components/data/toolReportModel'
import type { AdapterDescription, ToolReportRefusal } from '../../src/packages/tool-report/index'
import { CAPTURE_A, STAGED_PDF, THUMB_A } from './dataFixtures'

const MAIGRET: AdapterDescription = {
  id: 'maigret-ndjson',
  version: 1,
  tool: 'Maigret',
  identifierKind: 'handle'
}
const SHERLOCK: AdapterDescription = {
  id: 'sherlock-csv',
  version: 1,
  tool: 'Sherlock',
  identifierKind: 'handle'
}

function staged(kind: string): InventoryStagedRow {
  return { ...STAGED_PDF, kind }
}

function capture(id: string, url: string, timestamp: string, exhibitCitation?: string): Capture {
  return {
    id,
    caseId: 'case1',
    url,
    title: id,
    hash: 'h',
    timestamp,
    createdAt: timestamp,
    format: 'mhtml',
    method: 'extension',
    ...(exhibitCitation ? { exhibitCitation } : {})
  }
}

function refused(kind: ToolReportRefusal['kind'], line?: number): StagingToolReportResult {
  return {
    status: 'report',
    report: { ok: false, refusal: { kind, message: 'main says', ...(line ? { line } : {}) } }
  }
}

describe('readsAsToolReport (decision 1: attachments only, as at commit)', () => {
  it('reads an attachment, pooled or committed, and nothing else', () => {
    expect(readsAsToolReport(staged('attachment'))).toBe(true)
    expect(readsAsToolReport(staged('document'))).toBe(false)
    expect(readsAsToolReport(staged('image'))).toBe(false)
    expect(readsAsToolReport({ ...CAPTURE_A, kind: 'attachment' })).toBe(true)
    expect(readsAsToolReport({ ...CAPTURE_A, kind: 'document' })).toBe(false)
    expect(readsAsToolReport({ ...CAPTURE_A, kind: 'image' })).toBe(false)
    expect(readsAsToolReport(CAPTURE_A)).toBe(false)
    expect(readsAsToolReport(THUMB_A)).toBe(false)
  })
})

describe('adapter labels', () => {
  it('name the tool, then the id and version as the Derivation name will', () => {
    expect(adapterName(MAIGRET)).toBe('Maigret reader maigret-ndjson.v1')
  })

  it('name a report by its tool and how many records it lists', () => {
    const report = (count: number) =>
      reportName({
        ok: true,
        adapter: SHERLOCK,
        records: Array.from({ length: count }, () => ({
          site: 'harborboard.example',
          address: null,
          identifier: null,
          similar: null,
          line: 1
        }))
      })
    expect([0, 1, 1200].map(report)).toEqual([
      'Sherlock report, 0 records',
      'Sherlock report, 1 record',
      'Sherlock report, 1,200 records'
    ])
  })
})

describe('toolReportOutcome (decision 3)', () => {
  // The size the pool recorded when the file arrived, within the 32 MB limit.
  const ARRIVED = 1126
  const arrivedAt = (sizeBytes: number | null, result: StagingToolReportResult) =>
    toolReportOutcome(result, { entity: 'staged-file', sizeBytes })
  const outcome = (result: StagingToolReportResult) => arrivedAt(ARRIVED, result)

  it('puts a file no adapter recognized in Details, with its reason', () => {
    expect(outcome(refused('empty-file'))).toEqual({
      place: 'properties',
      reason: 'The file is empty.'
    })
    expect(outcome(refused('unknown-format'))).toEqual({
      place: 'properties',
      reason: 'Birdbrain reads Maigret NDJSON reports and Sherlock CSV reports.'
    })
  })

  // Known-answer: main answers the size limit before it compares hashes, so the recorded size
  // tells a file that arrived too large from one that grew after it arrived.
  it('puts a file that arrived over the size limit in Details, and one that grew past it in the tab as changed', () => {
    const tooLarge = {
      place: 'properties',
      reason: 'The file is over the 32 MB limit for tool reports.'
    }
    const changed = {
      place: 'refused',
      reason: 'The stored file does not match its recorded hash.'
    }
    expect(arrivedAt(33_554_433, refused('size-limit'))).toEqual(tooLarge)
    expect(arrivedAt(null, refused('size-limit'))).toEqual(tooLarge)
    expect(arrivedAt(33_554_432, refused('size-limit'))).toEqual(changed)
    expect(arrivedAt(ARRIVED, refused('size-limit'))).toEqual(changed)
  })

  it('puts a claimed file’s refusal in the tab, with its reason', () => {
    expect(outcome(refused('invalid-record', 214))).toEqual({
      place: 'refused',
      reason: 'Line 214 could not be read.'
    })
    expect(outcome(refused('ambiguous-format'))).toEqual({
      place: 'refused',
      reason: 'The file matches more than one report format.'
    })
    expect(outcome(refused('record-limit'))).toEqual({
      place: 'refused',
      reason: 'The report has more than 25,000 records, the limit.'
    })
  })

  it('puts each pool refusal in the tab, saying the stored file does not match or is gone', () => {
    const pool = (reason: 'changed' | 'missing' | 'not_found') =>
      outcome({ status: 'refused', reason })
    expect(pool('changed')).toEqual({
      place: 'refused',
      reason: 'The stored file does not match its recorded hash.'
    })
    expect(pool('missing')).toEqual({
      place: 'refused',
      reason: 'The stored file is not on disk.'
    })
    expect(pool('not_found')).toEqual({
      place: 'refused',
      reason: 'This file is no longer uncommitted. It may have been committed or discarded.'
    })
  })

  it('lists a reading, zero records included', () => {
    const report = { ok: true as const, adapter: SHERLOCK, records: [] }
    expect(outcome({ status: 'report', report })).toEqual({
      place: 'list',
      report,
      reading: { kind: 'pooled' }
    })
  })

  it('words a bad line with no line number', () => {
    expect(refusalReason({ kind: 'invalid-record', message: 'x' })).toBe(
      'A line in the file could not be read.'
    )
  })
})

// The same tab over a committed attachment, which main checks against its signed entry (#2299).
describe('toolReportOutcome of a committed file', () => {
  // The row's size, which main does not read, is within the limit in every case.
  const outcome = (result: ExhibitToolReportResult) =>
    toolReportOutcome(result, { entity: 'exhibit', sizeBytes: 1126 })

  it.each([
    ['changed', 'refused', 'The stored file does not match its recorded hash.'],
    ['missing', 'refused', 'The stored file is not on disk.'],
    ['not_found', 'refused', 'This Exhibit is no longer in the Case.'],
    ['unverified', 'properties', 'The Manifest does not confirm this file.'],
    [
      'unsupported',
      'properties',
      'This file could not be checked. The Manifest has an entry from a newer version of ' +
        'Birdbrain.'
    ]
  ] as const)('puts %s in its place, %s, with its reason', (refusal, place, reason) => {
    expect(outcome({ status: 'refused', reason: refusal })).toEqual({
      place,
      reason
    })
  })

  it.each([
    [
      'list-changed',
      'The stored list does not match its hash in the Manifest, so it is not shown.'
    ],
    ['list-missing', 'The stored list is not on disk.'],
    ['list-unreadable', 'This version of Birdbrain cannot read the stored list.']
  ] as const)('shows no list for a recorded one that is %s', (refusal, reason) => {
    expect(outcome({ status: 'refused', reason: refusal })).toEqual({ place: 'unshown', reason })
  })

  const preview = (result: StagingToolReportResult): ExhibitToolReportResult =>
    result.status === 'report' ? { ...result, recording: 'possible' } : result

  it('answers a parsed file as the pooled file is answered', () => {
    const report = { ok: true as const, adapter: SHERLOCK, records: [] }
    expect(outcome(preview({ status: 'report', report }))).toEqual({
      place: 'list',
      report,
      reading: { kind: 'preview', recording: 'possible' }
    })
    expect(outcome(preview(refused('unknown-format'))).place).toBe('properties')
    expect(outcome(preview(refused('invalid-record', 214)))).toEqual({
      place: 'refused',
      reason: 'Line 214 could not be read.'
    })
  })

  // Main refuses the signed size before it reads, so there is no grown file to tell apart.
  it('says a file over the size limit was committed over it', () => {
    expect(outcome(preview(refused('size-limit')))).toEqual({
      place: 'properties',
      reason: 'The file is over the 32 MB limit for tool reports.'
    })
  })

  it('shows a recorded list with what its entry says', () => {
    const report = { ok: true as const, adapter: SHERLOCK, records: [] }
    const said = { recordedAt: '2026-12-01T10:02:00.000Z', earlierVersion: 1, newerVersion: 3 }
    expect(outcome({ status: 'recorded', report, ...said })).toEqual({
      place: 'list',
      report,
      reading: { kind: 'recorded', ...said }
    })
  })
})

describe('Read as tool report (frame 7)', () => {
  const report = { ok: true as const, adapter: SHERLOCK, records: [] }

  it('is offered on the Operator’s own file without a recorded reading, and nowhere else', () => {
    const preview = { status: 'report', report } as const
    expect(offersRecording({ ...preview, recording: 'possible' })).toBe(true)
    expect(offersRecording({ ...preview, recording: 'other-member' })).toBe(false)
    expect(offersRecording({ ...preview, recording: 'unconfirmed' })).toBe(false)
    expect(offersRecording(preview)).toBe(false)
    expect(offersRecording({ status: 'refused', reason: 'changed' })).toBe(false)
    const recordedAt = '2026-12-01T10:02:00.000Z'
    expect(
      offersRecording({
        status: 'recorded',
        report,
        recordedAt,
        earlierVersion: 1,
        newerVersion: 3
      })
    ).toBe(false)
  })

  it('has a line in Details beside it', () => {
    const reading = { kind: 'preview', recording: 'possible' } as const
    const list = { place: 'list', report, reading } as const
    expect(propertiesLine(list, true)).toBe("This report's list is not stored.")
    expect(propertiesLine(list, false)).toBeUndefined()
    expect(propertiesLine({ place: 'refused', reason: 'Why.' }, true)).toBe(
      'Not read as a tool report. Why.'
    )
    expect(propertiesLine({ place: 'refused', reason: 'Why.' }, false)).toBeUndefined()
    expect(propertiesLine({ place: 'properties', reason: 'Why.' }, false)).toBe(
      'Not read as a tool report. Why.'
    )
  })

  it.each<[ToolReportRecording, string | null]>([
    [{ status: 'recorded', adapter: SHERLOCK, recordCount: 0 }, null],
    [
      { status: 'unrecorded', reason: 'operator_name_required' },
      'Set an Operator name in Settings.'
    ],
    [
      { status: 'unrecorded', reason: 'other-member' },
      'Only the member who added this file can store its list.'
    ],
    [
      { status: 'unrecorded', reason: 'exhibit-unconfirmed' },
      'The Manifest does not confirm this file.'
    ],
    [
      { status: 'unrecorded', reason: 'already-recorded' },
      'A list from this reader version is already stored.'
    ],
    [{ status: 'unrecorded', reason: 'failed' }, 'An error occurred. See the log.'],
    [{ status: 'unchecked', reason: 'failed' }, 'An error occurred. See the log.'],
    [{ status: 'unchecked', reason: 'not_found' }, 'This Exhibit is no longer in the Case.'],
    [
      { status: 'unchecked', reason: 'changed' },
      'The stored file does not match its recorded hash.'
    ],
    [
      { status: 'unread', refusal: { kind: 'invalid-record', message: 'x', line: 4 } },
      'Line 4 could not be read.'
    ]
  ])('gives the reason of %o', (result, reason) => {
    expect(unrecordedReason(result)).toBe(reason)
  })
})

describe('recordRows', () => {
  // Pinned literals: the held mark is a known-answer test, so nothing here is derived.
  const RECORDS = [
    {
      site: 'harborboard.example',
      address: 'https://harborboard.example/members/quayside_dana',
      identifier: 'quayside_dana',
      similar: false,
      line: 1
    },
    {
      site: 'ferrylog.example',
      address: 'https://FERRYLOG.example/u/quayside_dana/',
      identifier: 'quayside_dana',
      similar: false,
      line: 2
    },
    { site: 'pierchat.example', address: null, identifier: null, similar: null, line: 3 },
    {
      site: 'ferrylog.example',
      address: 'https://ferrylog.example/u/quayside.dana',
      identifier: 'quayside.dana',
      similar: false,
      line: 4
    }
  ]
  const CAPTURES = [
    capture('cap-old', 'https://ferrylog.example/u/quayside_dana', '2026-12-01T09:00:00Z', '7'),
    capture(
      'cap-new',
      'https://ferrylog.example/u/quayside_dana#top',
      '2026-12-02T09:00:00Z',
      '12'
    ),
    capture('cap-other', 'https://elsewhere.example/', '2026-12-03T09:00:00Z', '13')
  ]

  it('sorts by site, then source line, and marks exactly the held address', () => {
    const rows = recordRows(RECORDS, CAPTURES)
    expect(rows.map(({ key, filter, held }) => [key, filter, held?.id ?? null])).toEqual([
      [1, 'held', 'cap-new'],
      [3, 'new', null],
      [0, 'new', null],
      [2, 'no-address', null]
    ])
  })

  it('counts each filter', () => {
    expect(filterCounts(recordRows(RECORDS, CAPTURES))).toEqual({
      all: 4,
      new: 2,
      queued: 0,
      held: 1,
      'no-address': 1
    })
  })

  // #2448. A waiting job is named by its id, and gives the address it was asked for.
  const states = (...args: Parameters<typeof recordRows>) =>
    recordRows(...args).map(({ key, filter, held }) => [key, filter, held?.id ?? null])

  it('marks every record that shares a waiting job’s address as queued', () => {
    const shared = {
      ...RECORDS[0],
      site: 'mirror.example',
      address: 'https://HARBORBOARD.example/members/quayside_dana/',
      line: 5
    }
    const waiting = new Map([['j1', 'https://harborboard.example/members/quayside_dana']])
    expect(states([...RECORDS, shared], CAPTURES, waiting)).toEqual([
      [1, 'held', 'cap-new'],
      [3, 'new', null],
      [0, 'queued', null],
      [4, 'queued', null],
      [2, 'no-address', null]
    ])
  })

  it('keeps a held record held while a recapture of it waits', () => {
    const waiting = new Map([['j1', 'https://ferrylog.example/u/quayside_dana']])
    expect(states(RECORDS, CAPTURES, waiting)[0]).toEqual([1, 'held', 'cap-new'])
  })

  // The planner's decision on #2448: the mark compares stored addresses, so a Capture that a
  // redirect stored under another address does not hold the address that was asked for.
  it('reads a record as new again when its Capture was stored under another address', () => {
    const asked = 'https://ferrylog.example/u/quayside.dana'
    expect(states(RECORDS, CAPTURES, new Map([['j1', asked]]))[1]).toEqual([3, 'queued', null])
    const redirected = capture('cap-login', 'https://ferrylog.example/login', 't', '14')
    expect(states(RECORDS, [...CAPTURES, redirected], new Map())[1]).toEqual([3, 'new', null])
  })

  it('counts a queued record under its own filter, so the filters add up to all', () => {
    const waiting = new Map([['j1', RECORDS[0].address!]])
    const counts = filterCounts(recordRows(RECORDS, CAPTURES, waiting))
    expect(counts).toEqual({ all: 4, new: 1, queued: 1, held: 1, 'no-address': 1 })
  })

  it('never sends a queued address again, selected or not', () => {
    const waiting = new Map([['j1', RECORDS[0].address!]])
    const rows = recordRows(RECORDS, CAPTURES, waiting)
    expect(selectedAddresses(rows, new Set([0, 1, 2, 3]))).toEqual([RECORDS[3].address])
  })

  it('sends each selected new address once, and never a held or absent one', () => {
    const rows = recordRows(
      [...RECORDS, { ...RECORDS[0], site: 'harborboard.example', line: 9 }],
      CAPTURES
    )
    expect(selectedAddresses(rows, new Set([0, 1, 2, 4]))).toEqual([
      'https://harborboard.example/members/quayside_dana'
    ])
    expect(selectedAddresses(rows, new Set())).toEqual([])
  })
})

// #2449: in this tab, an address that chooses its page after `#/` or `#!` is a page of its own.
describe('recordRows with an address that chooses its page after the hash sign', () => {
  const FRONT = 'https://b.example/'
  const ALICE = 'https://b.example/#/profile/alice'
  const rowsOf = (addresses: string[], captured: string[], waiting: string[] = []) =>
    recordRows(
      addresses.map((address, i) => ({
        site: 'b.example',
        address,
        identifier: null,
        similar: null,
        line: i
      })),
      captured.map((url, i) => capture(`cap-${i}`, url, `2026-12-0${i + 1}T09:00:00Z`)),
      new Map(waiting.map((url, i) => [`j${i}`, url]))
    )
  const states = (...args: Parameters<typeof rowsOf>) =>
    rowsOf(...args).map(({ filter, held }) => [filter, held?.id ?? null])

  it.each([ALICE, 'https://b.example/#!/alice', 'https://b.example/#!alice'])(
    'does not hold %s by a Capture of the plain page',
    (address) => {
      expect(states([address], [FRONT])).toEqual([['new', null]])
    }
  )

  it('holds the record by a Capture of its exact address, and names that Capture', () => {
    expect(states([ALICE], [FRONT, ALICE, 'https://b.example/#/profile/bob'])).toEqual([
      ['held', 'cap-1']
    ])
    // Scheme and host compare as they do for every other address.
    expect(states(['HTTPS://B.example:443/#/profile/alice'], [ALICE])).toEqual([['held', 'cap-0']])
  })

  it.each([
    [ALICE, 'https://b.example/#/profile/bob'],
    ['https://b.example/#!alice', 'https://b.example/#!bob']
  ])('queues both %s and %s when both are selected', (first, second) => {
    const rows = rowsOf([first, second], [])
    expect(selectedAddresses(rows, new Set([0, 1]))).toEqual([first, second])
  })

  it('marks only the queued page as queued', () => {
    expect(states([FRONT, ALICE, 'https://b.example/#/profile/bob'], [], [ALICE])).toEqual([
      ['new', null],
      ['queued', null],
      ['new', null]
    ])
  })

  it('still ignores any other fragment', () => {
    expect(states(['https://b.example/#section-2', 'https://b.example/#'], [FRONT])).toEqual([
      ['held', 'cap-0'],
      ['held', 'cap-0']
    ])
    expect(states([FRONT], ['https://b.example/#section-2'])).toEqual([['held', 'cap-0']])
  })

  it.each([ALICE, 'https://b.example/#!alice'])(
    'does not hold the plain page by a Capture of %s',
    (captured) => {
      expect(states([FRONT], [captured])).toEqual([['new', null]])
    }
  )

  it('compares an address that does not parse as it is written', () => {
    expect(states(['not a url #/a'], ['not a url #/a', FRONT])).toEqual([['held', 'cap-0']])
    expect(states(['not a url #/a'], [], ['not a url #/b'])).toEqual([['new', null]])
  })
})

describe('heldLabel (decision 6)', () => {
  it('names the Capture by its citation, and says when it has none', () => {
    expect(heldLabel(capture('c', 'https://a.example/', 't', 'NK-12'))).toBe('Capture NK-12')
    expect(heldLabel(capture('c', 'https://a.example/', 't'))).toBe('Unnumbered Capture')
  })
})
