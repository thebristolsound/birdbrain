import { describe, expect, it } from 'vitest'
import { decodeRecords, encodeRecords, readToolReport } from '../index'
import type { ToolReportSuccess } from '../index'
import { MAIGRET, MAIGRET_RECORDS, SHERLOCK, fixture, sha256, utf8 } from './helpers'

// The stored form of the Maigret fixture's reading, written out by hand: UTF-8 JSON with
// no whitespace, the adapter before the records, and each object's keys in this order.
const MAIGRET_STORED =
  '{"adapter":{"id":"maigret-ndjson","version":1,"tool":"Maigret","identifierKind":"handle"},' +
  '"records":[' +
  '{"site":"ExampleForum","address":"https://forum.example/members/fixture_handle_01",' +
  '"identifier":"fixture_handle_01","line":1},' +
  '{"site":"ExampleCode","address":"https://code.example/fixture_handle_01",' +
  '"identifier":"fixture_handle_01","line":2},' +
  '{"site":"ExamplePhotos","address":"https://photos.example/u/fixture_handle_01",' +
  '"identifier":"fixture_handle_01","line":3}' +
  ']}'

function reading(name: string): ToolReportSuccess {
  const report = readToolReport(fixture(name))
  if (!report.ok) throw new Error(report.refusal.message)
  return report
}

const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes)

const failed = (message: RegExp) => ({
  ok: false,
  error: { kind: 'invalid-stored-records', message: expect.stringMatching(message) }
})

describe('encodeRecords', () => {
  it('writes the pinned bytes for the Maigret fixture reading', () => {
    const bytes = encodeRecords(reading('maigret-0.6.7-ndjson.json'))
    expect(text(bytes)).toBe(MAIGRET_STORED)
    expect(sha256(bytes)).toBe('74701e12b363686f1fa803818c68da7ff27a2bc324c34763ce03d5af9ceb3ea2')
  })

  it('writes the pinned bytes for a reading of no records', () => {
    const bytes = encodeRecords({ ok: true, adapter: SHERLOCK, records: [] })
    expect(text(bytes)).toBe(
      '{"adapter":{"id":"sherlock-csv","version":1,"tool":"Sherlock","identifierKind":"handle"},"records":[]}'
    )
  })

  it('gives the same bytes for the same reading', () => {
    const first = encodeRecords(reading('sherlock-0.16.2-print-all.csv'))
    const second = encodeRecords(reading('sherlock-0.16.2-print-all.csv'))
    expect(first).toEqual(second)
  })

  it('gives the same bytes whatever order the reading holds its keys in', () => {
    const [{ site, address, identifier, line }, ...rest] = MAIGRET_RECORDS
    const { id, version, tool, identifierKind } = MAIGRET
    const shuffled = {
      records: [{ line, identifier, address, site, extra: 'dropped' }, ...rest],
      adapter: { identifierKind, tool, version, id },
      ok: true
    } as ToolReportSuccess
    expect(text(encodeRecords(shuffled))).toBe(MAIGRET_STORED)
  })

  it('writes text outside ASCII as UTF-8', () => {
    const records = [{ site: 'Caf\u00e9 "\u{1f600}"\n', address: null, identifier: null, line: 1 }]
    const bytes = encodeRecords({ ok: true, adapter: SHERLOCK, records })
    expect(text(bytes)).toContain('"site":"Caf\u00e9 \\"\u{1f600}\\"\\n"')
    expect(decodeRecords(bytes)).toEqual({ ok: true, adapter: SHERLOCK, records })
  })
})

describe('decodeRecords', () => {
  it.each(['maigret-0.6.7-ndjson.json', 'sherlock-0.16.2.csv', 'sherlock-0.16.2-print-all.csv'])(
    'returns the reading of %s that was encoded',
    (name) => {
      const report = reading(name)
      expect(report.records.length).toBe(3)
      expect(decodeRecords(encodeRecords(report))).toEqual(report)
    }
  )

  it('decodes the pinned bytes to the Maigret records', () => {
    expect(decodeRecords(utf8(MAIGRET_STORED))).toEqual({
      ok: true,
      adapter: MAIGRET,
      records: MAIGRET_RECORDS
    })
  })

  it('decodes a record with no address and no identifier', () => {
    const stored =
      '{"adapter":{"id":"probe","version":2,"tool":"Probe","identifierKind":"mail-address"},' +
      '"records":[{"site":"ExampleMail","address":null,"identifier":null,"line":7}]}'
    expect(decodeRecords(utf8(stored))).toEqual({
      ok: true,
      adapter: { id: 'probe', version: 2, tool: 'Probe', identifierKind: 'mail-address' },
      records: [{ site: 'ExampleMail', address: null, identifier: null, line: 7 }]
    })
  })

  it.each([
    ['truncated JSON', MAIGRET_STORED.slice(0, -1)],
    ['no bytes', ''],
    ['a report file', '{"sitename": "ExampleForum"}\n{']
  ])('refuses %s as invalid JSON', (_, stored) => {
    expect(decodeRecords(utf8(stored))).toEqual(failed(/not valid JSON/))
  })

  it('refuses bytes that are not UTF-8', () => {
    const bytes = utf8(MAIGRET_STORED)
    bytes[30] = 0xff
    expect(decodeRecords(bytes)).toEqual(failed(/not valid UTF-8/))
  })

  const adapter = '{"id":"probe","version":1,"tool":"Probe","identifierKind":"handle"}'
  const record = '{"site":"S","address":null,"identifier":null,"line":1}'

  it.each([
    ['a list', `[${record}]`],
    ['null', 'null'],
    ['an object with no adapter', `{"records":[${record}]}`],
    ['an object with no records', `{"adapter":${adapter}}`],
    ['an object with a third key', `{"adapter":${adapter},"records":[],"note":"x"}`],
    ['a Maigret report line', '{"sitename":"ExampleForum","username":"fixture_handle_01"}']
  ])('refuses %s as the wrong shape', (_, stored) => {
    expect(decodeRecords(utf8(stored))).toEqual(failed(/not an object holding an adapter/))
  })

  it.each([
    ['an empty id', '{"id":"","version":1,"tool":"Probe","identifierKind":"handle"}'],
    ['a numeric id', '{"id":4,"version":1,"tool":"Probe","identifierKind":"handle"}'],
    ['version zero', '{"id":"probe","version":0,"tool":"Probe","identifierKind":"handle"}'],
    [
      'a fractional version',
      '{"id":"probe","version":1.5,"tool":"Probe","identifierKind":"handle"}'
    ],
    ['a text version', '{"id":"probe","version":"1","tool":"Probe","identifierKind":"handle"}'],
    ['an empty tool', '{"id":"probe","version":1,"tool":"","identifierKind":"handle"}'],
    [
      'an unknown identifier kind',
      '{"id":"probe","version":1,"tool":"Probe","identifierKind":"phone"}'
    ],
    ['a missing key', '{"id":"probe","version":1,"tool":"Probe"}'],
    [
      'an extra key',
      '{"id":"probe","version":1,"tool":"Probe","identifierKind":"handle","note":"x"}'
    ],
    ['a list', '[]'],
    ['null', 'null']
  ])('refuses an adapter description with %s', (_, description) => {
    expect(decodeRecords(utf8(`{"adapter":${description},"records":[]}`))).toEqual(
      failed(/adapter description with invalid fields/)
    )
  })

  it('refuses records that are not a list', () => {
    expect(decodeRecords(utf8(`{"adapter":${adapter},"records":{"0":${record}}}`))).toEqual(
      failed(/no list of records/)
    )
  })

  it.each([
    ['a numeric site', '{"site":1,"address":null,"identifier":null,"line":1}'],
    ['a numeric address', '{"site":"S","address":1,"identifier":null,"line":1}'],
    ['a list for an identifier', '{"site":"S","address":null,"identifier":[],"line":1}'],
    ['line zero', '{"site":"S","address":null,"identifier":null,"line":0}'],
    ['a fractional line', '{"site":"S","address":null,"identifier":null,"line":1.5}'],
    ['a text line', '{"site":"S","address":null,"identifier":null,"line":"1"}'],
    ['no address key', '{"site":"S","identifier":null,"line":1}'],
    ['an extra key', '{"site":"S","address":null,"identifier":null,"line":1,"note":"x"}'],
    ['a list', '["S",null,null,1]'],
    ['null', 'null']
  ])('refuses a saved list whose second record has %s', (_, second) => {
    const stored = `{"adapter":${adapter},"records":[${record},${second}]}`
    expect(decodeRecords(utf8(stored))).toEqual(failed(/invalid fields in record 2/))
  })

  it('refuses a saved list of more records than a reading keeps', () => {
    const list = (count: number) =>
      utf8(`{"adapter":${adapter},"records":[${Array(count).fill(record).join(',')}]}`)
    expect(decodeRecords(list(25_000))).toMatchObject({ ok: true })
    expect(decodeRecords(list(25_001))).toEqual(failed(/more than 25000 records/))
  })
})
