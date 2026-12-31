import { describe, expect, it } from 'vitest'
import {
  MAX_REPORT_BYTES,
  MAX_STORED_RECORDS_BYTES,
  decodeRecords,
  encodeRecords,
  listAdapters,
  readToolReport
} from '../index'
import type { ToolReportSuccess } from '../index'
import {
  MAIGRET,
  MAIGRET_RECORDS,
  SHERLOCK,
  fixture,
  sha256,
  sherlock,
  sherlockRow,
  utf8
} from './helpers'

// The stored form of the Maigret fixture's reading, written out by hand: UTF-8 JSON with
// no whitespace, the adapter before the records, and each object's keys in this order.
const MAIGRET_STORED =
  '{"adapter":{"id":"maigret-ndjson","version":1,"tool":"Maigret","identifierKind":"handle"},' +
  '"records":[' +
  '{"site":"ExampleForum","address":"https://forum.example/members/fixture_handle_01",' +
  '"identifier":"fixture_handle_01","similar":false,"line":1},' +
  '{"site":"ExampleCode","address":"https://code.example/fixture_handle_01",' +
  '"identifier":"fixture_handle_01","similar":false,"line":2},' +
  '{"site":"ExamplePhotos","address":"https://photos.example/u/fixture_handle_01",' +
  '"identifier":"fixture_handle_01","similar":false,"line":3}' +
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
    expect(sha256(bytes)).toBe('23554289e20ce083ad250cd30975c233a95dcad529a34d65c64cbc446909107d')
  })

  it('writes the mark of a search for similar names', () => {
    const bytes = encodeRecords(reading('maigret-0.6.7-similar-ndjson.json'))
    expect(text(bytes)).toContain(
      '{"site":"ExampleSearch","address":"https://search.example/people?q=fixture_handle_01",' +
        '"identifier":"fixture_handle_01","similar":true,"line":2}'
    )
    expect(decodeRecords(bytes)).toEqual(reading('maigret-0.6.7-similar-ndjson.json'))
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
    const [{ site, address, identifier, similar, line }, ...rest] = MAIGRET_RECORDS
    const { id, version, tool, identifierKind } = MAIGRET
    const shuffled = {
      records: [{ line, similar, identifier, address, site, extra: 'dropped' }, ...rest],
      adapter: { identifierKind, tool, version, id },
      ok: true
    } as ToolReportSuccess
    expect(text(encodeRecords(shuffled))).toBe(MAIGRET_STORED)
  })

  it('writes text outside ASCII as UTF-8', () => {
    const records = [
      { site: 'Caf\u00e9 "\u{1f600}"\n', address: null, identifier: null, similar: null, line: 1 }
    ]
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
      '"records":[{"site":"ExampleMail","address":null,"identifier":null,"similar":null,"line":7}]}'
    expect(decodeRecords(utf8(stored))).toEqual({
      ok: true,
      adapter: { id: 'probe', version: 2, tool: 'Probe', identifierKind: 'mail-address' },
      records: [{ site: 'ExampleMail', address: null, identifier: null, similar: null, line: 7 }]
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
  const record = '{"site":"S","address":null,"identifier":null,"similar":null,"line":1}'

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
    ['a numeric site', '{"site":1,"address":null,"identifier":null,"similar":null,"line":1}'],
    ['a numeric address', '{"site":"S","address":1,"identifier":null,"similar":null,"line":1}'],
    ['a numeric identifier', '{"site":"S","address":null,"identifier":1,"similar":null,"line":1}'],
    ['line zero', '{"site":"S","address":null,"identifier":null,"similar":null,"line":0}'],
    [
      'a fractional line',
      '{"site":"S","address":null,"identifier":null,"similar":null,"line":1.5}'
    ],
    ['a text line', '{"site":"S","address":null,"identifier":null,"similar":null,"line":"1"}'],
    ['no address key', '{"site":"S","identifier":null,"similar":null,"line":1}'],
    [
      'an extra key',
      '{"site":"S","address":null,"identifier":null,"similar":null,"line":1,"note":"x"}'
    ],
    ['a text mark', '{"site":"S","address":null,"identifier":null,"similar":"true","line":1}'],
    ['no mark', '{"site":"S","address":null,"identifier":null,"line":1}'],
    ['a list', '["S",null,null,null,1]'],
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

// Each refusal here has to come before JSON.parse runs. The inputs that end without their
// closing brackets show the order: JSON.parse refuses them, so a check placed after it
// would report invalid JSON.
describe('the checks before the parse', () => {
  const adapter = '{"id":"probe","version":1,"tool":"Probe","identifierKind":"handle"}'
  const record = '{"site":"S","address":null,"identifier":null,"similar":null,"line":1}'
  const stored = (records: string): Uint8Array =>
    utf8(`{"adapter":${adapter},"records":[${records}]}`)
  const records = (count: number): string => Array(count).fill(record).join(',')
  const ones = (count: number): string => Array(count).fill('1').join(',')

  const TOO_DEEP = /nests deeper than the 3 levels one may/
  const TOO_MANY = /more than 25000 records/
  const TOO_MANY_COMMAS = /more than 125003 commas between values/

  it.each([
    [
      'a list for an identifier',
      stored('{"site":"S","address":null,"identifier":[],"similar":null,"line":1}')
    ],
    [
      'an object for a site',
      stored('{"site":{},"address":null,"identifier":null,"similar":null,"line":1}')
    ],
    ['four open brackets and nothing else', utf8('[[[[')],
    ['a million open brackets', new Uint8Array(1_000_000).fill(0x5b)],
    ['a million open braces', new Uint8Array(1_000_000).fill(0x7b)]
  ])('refuses %s as nested too deep', (_, bytes) => {
    expect(decodeRecords(bytes)).toEqual(failed(TOO_DEEP))
  })

  // The UTF-8 decode refuses these bytes as well, so the sentence shows the pass runs first.
  it('refuses bytes that nest too deep and are not UTF-8 for their nesting', () => {
    expect(decodeRecords(Uint8Array.of(0xff, 0x5b, 0x5b, 0x5b, 0x5b))).toEqual(failed(TOO_DEEP))
  })

  it('reads three levels of brackets as far as the shape check', () => {
    expect(decodeRecords(utf8('[[[]]]'))).toEqual(failed(/not an object holding an adapter/))
    expect(decodeRecords(utf8('[[['))).toEqual(failed(/not valid JSON/))
    // A level that closed no longer counts towards the depth of what follows it.
    expect(decodeRecords(utf8('[[],[[]],{},[{}]]'))).toEqual(
      failed(/not an object holding an adapter/)
    )
  })

  it('refuses a list of 25,001 elements that never closes', () => {
    const open = `{"adapter":${adapter},"records":[`
    expect(decodeRecords(utf8(open + '{},'.repeat(25_000) + '{}'))).toEqual(failed(TOO_MANY))
    expect(decodeRecords(utf8(open + '{},'.repeat(24_999) + '{}'))).toEqual(
      failed(/not valid JSON/)
    )
  })

  it('counts the elements of a list at the depth of the records alone', () => {
    const keys = Array.from({ length: 25_001 }, (_, index) => `"k${index}":1`).join(',')
    expect(decodeRecords(utf8(`{"adapter":{${keys}},"records":[]}`))).toEqual(
      failed(/adapter description with invalid fields/)
    )
    expect(decodeRecords(stored(`[${ones(25_001)}]`))).toEqual(failed(/invalid fields in record 1/))
    expect(decodeRecords(utf8(`[${ones(25_001)}]`))).toEqual(
      failed(/not an object holding an adapter/)
    )
  })

  it('counts each list from its own first element', () => {
    expect(decodeRecords(utf8(`[[${ones(20_000)}],[${ones(20_000)}]]`))).toEqual(
      failed(/not an object holding an adapter/)
    )
  })

  it('refuses one comma more than a full list of records has', () => {
    const extra = '{"site":"S","address":null,"identifier":null,"similar":null,"line":1,"note":1}'
    expect(decodeRecords(stored(`${records(24_999)},${extra}`))).toEqual(failed(TOO_MANY_COMMAS))
    expect(decodeRecords(stored(`${records(24_998)},${extra}`))).toEqual(
      failed(/invalid fields in record 24999/)
    )
  })

  it('refuses 125,004 commas in a list that never closes', () => {
    expect(decodeRecords(utf8(`[${ones(125_005)}`))).toEqual(failed(TOO_MANY_COMMAS))
    expect(decodeRecords(utf8(`[${ones(125_004)}`))).toEqual(failed(/not valid JSON/))
  })

  it('counts no byte but the comma towards the comma limit', () => {
    for (let byte = 0; byte < 256; byte += 1) {
      // The comma is counted, and the two open brackets are refused for their depth.
      if (byte === 0x2c || byte === 0x5b || byte === 0x7b) continue
      expect(decodeRecords(new Uint8Array(125_004).fill(byte))).toEqual(
        failed(/not valid JSON|not valid UTF-8|not an object holding an adapter/)
      )
    }
  })

  it.each([
    ['brackets and braces', '[[[[{{{{'],
    ['an escaped quote before brackets', 'a"[[[[{{{{'],
    ['a final backslash', '\\'],
    ['an escaped backslash before a quote', '\\\\"[[[['],
    ['125,004 commas', ','.repeat(125_004)]
  ])('reads %s inside a string as text', (_, site) => {
    const reading: ToolReportSuccess = {
      ok: true,
      adapter: SHERLOCK,
      // The address follows the site, so a site read as ending early or late leaves these
      // brackets outside a string.
      records: [{ site, address: '[[[[{{{{', identifier: null, similar: null, line: 1 }]
    }
    const bytes = encodeRecords(reading)
    expect(text(bytes)).toContain(`"site":${JSON.stringify(site)},"address":"[[[[{{{{"`)
    expect(decodeRecords(bytes)).toEqual(reading)
  })

  it('reads 25,000 commas inside a string in the list as one element', () => {
    expect(decodeRecords(stored(`"${','.repeat(25_000)}"`))).toEqual(
      failed(/invalid fields in record 1/)
    )
  })
})

describe('the stored byte ceiling', () => {
  it('is six times the report limit plus 80 bytes for each of 25,000 records', () => {
    expect(MAX_STORED_RECORDS_BYTES).toBe(6 * MAX_REPORT_BYTES + 80 * 25_000)
    expect(MAX_STORED_RECORDS_BYTES).toBe(203_326_592)
  })

  // A saved list of exactly `size` bytes: the Maigret list, then spaces, which JSON allows
  // after a value.
  function storedOfSize(size: number): Uint8Array {
    const bytes = new Uint8Array(size).fill(0x20)
    bytes.set(utf8(MAIGRET_STORED))
    return bytes
  }

  // The pass before the parse visits every one of these bytes. Under coverage that takes
  // seconds, and about twice as long on the hosted runner, so this test has its own timeout.
  it('decodes a saved list of 203,326,592 bytes', { timeout: 45_000 }, () => {
    expect(decodeRecords(storedOfSize(203_326_592))).toEqual({
      ok: true,
      adapter: MAIGRET,
      records: MAIGRET_RECORDS
    })
  })

  it('refuses a saved list of 203,326,593 bytes that would decode', () => {
    expect(decodeRecords(storedOfSize(203_326_593))).toEqual(
      failed(/is 203326593 bytes, over the 203326592 bytes/)
    )
  })

  // Bytes a later step refuses: a size check placed after that step would give its refusal.
  it.each([
    ['are not UTF-8', 0xff],
    ['nest too deep', 0x5b]
  ])('refuses 203,326,593 bytes that %s for their size', (_, byte) => {
    expect(decodeRecords(new Uint8Array(203_326_593).fill(byte))).toEqual(
      failed(/is 203326593 bytes, over the 203326592 bytes/)
    )
  })

  it('writes six bytes at most for each byte of a report of control bytes', () => {
    const report = sherlock([sherlockRow('Alpha', { name: '\u0001'.repeat(60_000) })])
    const read = readToolReport(report)
    if (!read.ok) throw new Error(read.refusal.message)
    const stored = encodeRecords(read)
    expect(stored.length).toBeGreaterThan(5.9 * report.length)
    expect(stored.length).toBeLessThanOrEqual(6 * report.length)
    expect(decodeRecords(stored)).toEqual(read)
  })

  it.each(listAdapters())(
    'writes 80 bytes a record at most around the text of a full $id reading',
    (adapter) => {
      // The widest a record is with no text in it: no address, no identifier, and the
      // last line a report of the largest size can have.
      const records = Array.from({ length: 25_000 }, () => ({
        site: '',
        address: null,
        identifier: null,
        similar: false,
        line: MAX_REPORT_BYTES + 1
      }))
      const stored = encodeRecords({ ok: true, adapter, records })
      expect(stored.length).toBeLessThanOrEqual(80 * 25_000)
      expect(decodeRecords(stored)).toEqual({ ok: true, adapter, records })
    }
  )
})
