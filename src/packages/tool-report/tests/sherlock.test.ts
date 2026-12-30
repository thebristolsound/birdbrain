import { describe, expect, it } from 'vitest'
import { decodeRecords, encodeRecords, readToolReport } from '../index'
import {
  SHERLOCK,
  SHERLOCK_HEADER,
  SHERLOCK_RECORDS,
  fixture,
  refused,
  sherlock,
  sherlockRecord,
  sherlockRow,
  utf8
} from './helpers'

const read = (rows: string[], ending = '\r\n', last = ending) =>
  readToolReport(sherlock(rows, ending, last))

const records = (list: unknown[]) => ({ ok: true, adapter: SHERLOCK, records: list })

const fixtureText = new TextDecoder().decode(fixture('sherlock-0.16.2.csv'))

describe('the Sherlock adapter: which rows it keeps', () => {
  it('keeps a Claimed row whose http_status is 404 and drops an Available row with 200', () => {
    const rows = [
      sherlockRow('Alpha', { http_status: '404' }),
      sherlockRow('Beta', { exists: 'Available', http_status: '200' })
    ]
    expect(read(rows)).toEqual(records([sherlockRecord('Alpha', 2)]))
  })

  it('keeps the gap in line numbers an Available row leaves', () => {
    const rows = [
      sherlockRow('Alpha'),
      sherlockRow('Beta', { exists: 'Available' }),
      sherlockRow('Gamma')
    ]
    expect(read(rows)).toEqual(records([sherlockRecord('Alpha', 2), sherlockRecord('Gamma', 4)]))
  })

  it('reads url_user and never url_main', () => {
    const rows = [sherlockRow('Alpha', { url_main: 'https://decoy.example/' })]
    expect(read(rows)).toEqual(records([sherlockRecord('Alpha', 2)]))
  })

  it('keeps a cell holding the text null as a string', () => {
    const rows = [sherlockRow('Alpha', { name: 'null', username: 'null' })]
    expect(read(rows)).toEqual(
      records([
        {
          site: 'null',
          address: 'https://alpha.example/u/fixture_handle_01',
          identifier: 'null',
          similar: null,
          line: 2
        }
      ])
    )
  })

  it('asks no mapped value of a row it does not keep', () => {
    const rows = [sherlockRow('', { exists: 'Available', username: '', url_user: ' ' })]
    expect(read(rows)).toEqual(records([]))
  })
})

describe('the Sherlock adapter: zero records', () => {
  it.each([
    ['no final terminator', ''],
    ['a final CRLF', '\r\n'],
    ['a final LF', '\n']
  ])('reads a header alone, with %s, as a report of no records', (_, last) => {
    expect(readToolReport(utf8(SHERLOCK_HEADER + last))).toEqual(records([]))
  })

  it('keeps the one row whose status is Claimed', () => {
    expect(read([sherlockRow('Alpha', { exists: 'Claimed' })])).toEqual(
      records([sherlockRecord('Alpha', 2)])
    )
  })

  it.each(['Available', 'Unknown', 'Illegal', 'WAF'])(
    'keeps no row whose status is %s',
    (exists) => {
      expect(read([sherlockRow('Alpha', { exists })])).toEqual(records([]))
    }
  )

  it('keeps the Claimed row alone from a file holding all five statuses', () => {
    const rows = ['Available', 'Unknown', 'Claimed', 'Illegal', 'WAF'].map((exists) =>
      sherlockRow(`Site${exists}`, { exists })
    )
    expect(read(rows)).toEqual(records([sherlockRecord('SiteClaimed', 4)]))
  })

  it.each(['claimed', 'Waf'])('refuses the near-miss status %s at its line', (exists) => {
    const rows = [sherlockRow('Alpha'), sherlockRow('Beta', { exists }), sherlockRow('Gamma')]
    expect(read(rows)).toEqual(refused('invalid-record', /"exists" cell is not a status/, 3))
  })

  it('keeps a reading of no records through the stored form', () => {
    const report = readToolReport(utf8(SHERLOCK_HEADER))
    if (!report.ok) throw new Error(report.refusal.message)
    expect(decodeRecords(encodeRecords(report))).toEqual(records([]))
  })
})

describe('the Sherlock adapter: recognition', () => {
  it.each([
    ['a quoted header cell', `"username",${SHERLOCK_HEADER.slice(9)}`],
    ['a header with an eighth column', `${SHERLOCK_HEADER},extra`],
    ['a header missing its last letter', SHERLOCK_HEADER.slice(0, -1)],
    ['a header that ends in a bare carriage return', `${SHERLOCK_HEADER}\r`],
    ['a header after a blank line', `\r\n${SHERLOCK_HEADER}`],
    ['a header after a byte order mark', `\ufeff${SHERLOCK_HEADER}`]
  ])('does not claim %s', (_, header) => {
    expect(readToolReport(utf8(`${header}\r\n${sherlockRow('Alpha')}\r\n`))).toEqual(
      refused('unknown-format', /No adapter reads/)
    )
  })

  it('does not claim a header holding a byte that is not UTF-8', () => {
    const bytes = sherlock([sherlockRow('Alpha')])
    bytes[3] = 0xff
    expect(readToolReport(bytes)).toEqual(refused('unknown-format', /No adapter reads/))
  })
})

describe('the Sherlock adapter: line endings', () => {
  const rows = [sherlockRow('Alpha'), sherlockRow('Beta')]
  const both = records([sherlockRecord('Alpha', 2), sherlockRecord('Beta', 3)])

  it.each([
    ['CRLF and no final terminator', '\r\n', ''],
    ['CRLF and a final CRLF', '\r\n', '\r\n'],
    ['LF and no final terminator', '\n', ''],
    ['LF and a final LF', '\n', '\n'],
    ['LF and a final CRLF', '\n', '\r\n']
  ])('reads rows that end in %s', (_, ending, last) => {
    expect(read(rows, ending, last)).toEqual(both)
  })

  it.each([
    ['CRLF', '\r\n'],
    ['LF', '\n']
  ])('refuses a blank line between rows, under %s', (_, ending) => {
    expect(read([sherlockRow('Alpha'), '', sherlockRow('Beta')], ending)).toEqual(
      refused('invalid-record', /line is blank/, 3)
    )
  })

  it.each([
    ['CRLF', '\r\n'],
    ['LF', '\n']
  ])('refuses a second final terminator, under %s', (_, ending) => {
    expect(read(rows, ending, ending + ending)).toEqual(
      refused('invalid-record', /line is blank/, 4)
    )
    expect(readToolReport(utf8(SHERLOCK_HEADER + ending + ending))).toEqual(
      refused('invalid-record', /line is blank/, 2)
    )
  })
})

describe('the Sherlock adapter: CSV forms', () => {
  it('reads a bare-LF copy of the fixture as the same three records', () => {
    const bare = fixtureText.replaceAll('\r\n', '\n')
    expect(bare).not.toContain('\r')
    expect(readToolReport(utf8(bare))).toEqual(records(SHERLOCK_RECORDS))
  })

  it('reads a quoted site name holding a comma as one field', () => {
    const rows = [sherlockRow('Alpha', { name: '"Alpha, the forum"' })]
    expect(read(rows)).toEqual(
      records([{ ...sherlockRecord('Alpha', 2), site: 'Alpha, the forum' }])
    )
  })

  it('reads a doubled quote inside a quoted field as one quote', () => {
    const rows = [sherlockRow('Alpha', { name: '"The ""Alpha"" forum"', username: '""""' })]
    expect(read(rows)).toEqual(
      records([{ ...sherlockRecord('Alpha', 2), site: 'The "Alpha" forum', identifier: '"' }])
    )
  })

  it.each([
    ['CRLF', '\r\n'],
    ['LF', '\n']
  ])('starts the row after a quoted line break on line 4, under %s', (_, ending) => {
    const rows = [sherlockRow('Alpha', { name: `"Alpha${ending}forum"` }), sherlockRow('Beta')]
    expect(read(rows, ending)).toEqual(
      records([
        { ...sherlockRecord('Alpha', 2), site: `Alpha${ending}forum` },
        sherlockRecord('Beta', 4)
      ])
    )
  })

  it('counts a line feed, and not a lone carriage return, as a line inside a quoted field', () => {
    const rows = [sherlockRow('Alpha', { name: '"Alpha\rforum"' }), sherlockRow('Beta')]
    expect(read(rows)).toEqual(
      records([{ ...sherlockRecord('Alpha', 2), site: 'Alpha\rforum' }, sherlockRecord('Beta', 3)])
    )
  })

  it('reads an empty last cell before the end of the file', () => {
    const rows = [sherlockRow('Alpha', { response_time_s: '' })]
    expect(read(rows, '\r\n', '')).toEqual(records([sherlockRecord('Alpha', 2)]))
  })

  it('reads a quoted last cell that ends the file', () => {
    const rows = [sherlockRow('Alpha', { response_time_s: '"0.01"' })]
    expect(read(rows, '\r\n', '')).toEqual(records([sherlockRecord('Alpha', 2)]))
  })
})

describe('the Sherlock adapter: refusals', () => {
  describe.each(['username', 'name', 'url_user'])(
    'with a Claimed row whose %s cell is',
    (column) => {
      it.each([
        ['empty', ''],
        ['whitespace', '  '],
        ['a quoted empty string', '""']
      ])('%s', (_, value) => {
        const rows = [sherlockRow('Alpha'), sherlockRow('Beta', { [column]: value })]
        expect(read(rows)).toEqual(
          refused('invalid-record', new RegExp(`"${column}" cell is blank`), 3)
        )
      })
    }
  )

  it('refuses a row of six cells', () => {
    const six = sherlockRow('Beta').split(',').slice(0, 6).join(',')
    expect(read([sherlockRow('Alpha'), six])).toEqual(
      refused('invalid-record', /6 cells where the header has 7/, 3)
    )
  })

  it('refuses a row of eight cells', () => {
    expect(read([sherlockRow('Alpha'), `${sherlockRow('Beta')},extra`])).toEqual(
      refused('invalid-record', /more than 7 cells where the header has 7/, 3)
    )
  })

  it('refuses a row of commas alone without counting its cells', () => {
    expect(read([sherlockRow('Alpha'), ','.repeat(5_000)])).toEqual(
      refused('invalid-record', /more than 7 cells where the header has 7/, 3)
    )
  })

  it('refuses a row at its eighth cell, before it reads that cell', () => {
    expect(read([sherlockRow('Alpha'), `${sherlockRow('Beta')},"never closed`])).toEqual(
      refused('invalid-record', /more than 7 cells where the header has 7/, 3)
    )
  })

  it('refuses a quote that opens on line 2 and never closes', () => {
    const rows = [sherlockRow('Alpha', { name: '"Alpha' }), sherlockRow('Beta')]
    expect(read(rows)).toEqual(refused('invalid-record', /never closed/, 2))
  })

  it('refuses an unknown exists value in the first data row', () => {
    expect(read([sherlockRow('Alpha', { exists: 'Sideways' }), sherlockRow('Beta')])).toEqual(
      refused('invalid-record', /"exists" cell is not a status/, 2)
    )
  })

  it.each([
    ['text after a closing quote', { name: '"Alpha"forum' }, /follows the closing quote/],
    ['a quote inside an unquoted cell', { name: 'Al"pha' }, /quote sits inside an unquoted/],
    ['a carriage return with no line feed', { name: 'Al\rpha' }, /carriage return/]
  ])('refuses %s', (_, cells, message) => {
    const rows = [sherlockRow('Alpha'), sherlockRow('Beta', cells)]
    expect(read(rows)).toEqual(refused('invalid-record', message, 3))
  })

  it('refuses a file that ends in a bare carriage return', () => {
    expect(read([sherlockRow('Alpha')], '\r\n', '\r')).toEqual(
      refused('invalid-record', /carriage return/, 2)
    )
  })

  it('refuses the report at the row holding a byte that is not UTF-8', () => {
    const bytes = sherlock([sherlockRow('Alpha'), sherlockRow('Beta')])
    bytes[bytes.length - 12] = 0xff
    expect(readToolReport(bytes)).toEqual(refused('invalid-record', /not valid UTF-8/, 3))
  })
})
