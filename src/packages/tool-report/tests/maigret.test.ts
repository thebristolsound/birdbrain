import { describe, expect, it } from 'vitest'
import { readToolReport } from '../index'
import { MAIGRET, MAIGRET_RECORDS, maigretLines, ndjson, refused, utf8 } from './helpers'
import type { MaigretLine } from './helpers'

const success = { ok: true, adapter: MAIGRET, records: MAIGRET_RECORDS }

// The fixture with line `n` (1-based) changed.
const withLine = (n: number, change: (line: MaigretLine) => void): Uint8Array => {
  const lines = maigretLines()
  change(lines[n - 1])
  return ndjson(lines)
}

// A value no real field holds, different for each line and each decoy field.
const decoy = (field: string, index: number): string => `https://decoy.example/${field}/${index}`

const DECOYS: Record<string, (line: MaigretLine, index: number) => void> = {
  url_probe: (line, index) => (line.url_probe = decoy('url_probe', index)),
  'status.url': (line, index) => (line.status.url = decoy('status.url', index)),
  'status.site_name': (line, index) => (line.status.site_name = decoy('site_name', index)),
  'status.username': (line, index) => (line.status.username = decoy('username', index)),
  'site.usernameClaimed': (line, index) => (line.site.usernameClaimed = decoy('claimed', index))
}

describe('the Maigret adapter: decoys', () => {
  it('reads the fixture unchanged once it is parsed and written again', () => {
    expect(readToolReport(ndjson(maigretLines()))).toEqual(success)
  })

  it.each(Object.keys(DECOYS))('does not read %s', (field) => {
    const lines = maigretLines()
    lines.forEach((line, index) => DECOYS[field](line, index))
    expect(readToolReport(ndjson(lines))).toEqual(success)
  })

  it('does not read any of the five decoy fields at once', () => {
    const lines = maigretLines()
    lines.forEach((line, index) => Object.values(DECOYS).forEach((set) => set(line, index)))
    expect(readToolReport(ndjson(lines))).toEqual(success)
  })

  it('does not read url_main', () => {
    const lines = maigretLines()
    lines.forEach((line, index) => (line.url_main = decoy('url_main', index)))
    expect(readToolReport(ndjson(lines))).toEqual(success)
  })

  it('keeps the text of a mapped value as written', () => {
    const bytes = withLine(1, (line) => (line.sitename = '  Example Forumé '))
    expect(readToolReport(bytes)).toMatchObject({
      ok: true,
      records: [{ site: '  Example Forumé ', line: 1 }, { line: 2 }, { line: 3 }]
    })
  })
})

describe('the Maigret adapter: recognition', () => {
  const tail = maigretLines().slice(1)

  it.each([
    ['truncated JSON', '{"sitename": "ExampleForum", "username": '],
    ['an object with no sitename key', '{"username": "fixture_handle_01"}'],
    ['a JSON array', '[{"sitename": "ExampleForum"}]'],
    ['a JSON string', '"sitename"'],
    ['JSON null', 'null'],
    ['a blank line', '']
  ])('does not claim a file whose first line is %s', (_, firstLine) => {
    const rest = tail.map((line) => JSON.stringify(line)).join('\n')
    expect(readToolReport(utf8(`${firstLine}\n${rest}\n`))).toEqual(
      refused('unknown-format', /No adapter reads/)
    )
  })

  it.each([
    ['null', null],
    ['a number', 7],
    ['an object', { name: 'ExampleForum' }],
    ['an empty string', ''],
    ['whitespace', ' \t']
  ])('claims a first line whose sitename is %s, then refuses it', (_, value) => {
    expect(readToolReport(withLine(1, (line) => (line.sitename = value)))).toEqual(
      refused('invalid-record', /"sitename" is not a string/, 1)
    )
  })

  it.each([1, 2])('refuses the report when line %i has no url_user', (n) => {
    expect(readToolReport(withLine(n, (line) => delete line.url_user))).toEqual(
      refused('invalid-record', /no "url_user" field/, n)
    )
  })

  it('does not claim a file that starts with a byte order mark', () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...ndjson(maigretLines())])
    expect(readToolReport(bytes)).toEqual(refused('unknown-format', /No adapter reads/))
  })

  it('does not claim a file whose first line is not UTF-8', () => {
    const bytes = ndjson(maigretLines())
    bytes[20] = 0xff
    expect(readToolReport(bytes)).toEqual(refused('unknown-format', /No adapter reads/))
  })
})

describe('the Maigret adapter: line endings', () => {
  it.each([
    ['no final terminator', '\n', ''],
    ['a final LF', '\n', '\n'],
    ['a final CRLF', '\n', '\r\n'],
    ['CRLF throughout', '\r\n', '\r\n'],
    ['CRLF between lines and no final terminator', '\r\n', '']
  ])('reads the report with %s', (_, ending, last) => {
    expect(readToolReport(ndjson(maigretLines(), ending, last))).toEqual(success)
  })

  it.each([
    ['LF', '\n'],
    ['CRLF', '\r\n']
  ])('refuses a blank line between records, under %s', (_, ending) => {
    const [first, ...rest] = maigretLines()
    const bytes = utf8(
      [JSON.stringify(first), '', ...rest.map((line) => JSON.stringify(line))].join(ending) + ending
    )
    expect(readToolReport(bytes)).toEqual(refused('invalid-record', /line is blank/, 2))
  })

  it.each([
    ['LF', '\n'],
    ['CRLF', '\r\n']
  ])('refuses a second final terminator, under %s', (_, ending) => {
    const bytes = ndjson(maigretLines(), ending, ending + ending)
    expect(readToolReport(bytes)).toEqual(refused('invalid-record', /line is blank/, 4))
  })
})

describe('the Maigret adapter: refusals', () => {
  it.each(['sitename', 'username'])('refuses the report when line 2 has no %s', (field) => {
    expect(readToolReport(withLine(2, (line) => delete line[field]))).toEqual(
      refused('invalid-record', new RegExp(`no "${field}" field`), 2)
    )
  })

  const badValues: [string, unknown][] = [
    ['null', null],
    ['a number', 12],
    ['a list', ['ExampleCode']],
    ['an empty string', ''],
    ['whitespace', '  \n']
  ]

  describe.each(['sitename', 'username', 'url_user'])('with %s on line 2 set to', (field) => {
    it.each(badValues)('%s', (_, value) => {
      expect(readToolReport(withLine(2, (line) => (line[field] = value)))).toEqual(
        refused('invalid-record', new RegExp(`"${field}" is not a string`), 2)
      )
    })
  })

  const statusChanges: [string, (line: MaigretLine) => void, RegExp][] = [
    ['has no nested status.status', (line) => delete line.status.status, /no "status.status"/],
    [
      'has a string where the status object goes',
      (line) => Object.assign(line, { status: 'Claimed' }),
      /"status" is not an object/
    ],
    ['has no status at all', (line) => Reflect.deleteProperty(line, 'status'), /"status" is not/],
    ['is Available', (line) => (line.status.status = 'Available'), /is not "Claimed"/],
    ['has an unknown status', (line) => (line.status.status = 'Sideways'), /is not "Claimed"/],
    ['has a lowercase status', (line) => (line.status.status = 'claimed'), /is not "Claimed"/],
    ['has a null status', (line) => (line.status.status = null), /is not "Claimed"/]
  ]

  describe.each([1, 2])('when line %i', (n) => {
    it.each(statusChanges)('%s', (_, change, message) => {
      expect(readToolReport(withLine(n, change))).toEqual(refused('invalid-record', message, n))
    })
  })

  it.each([
    ['not JSON', '{"sitename": "ExampleCode"', /not valid JSON/],
    ['a JSON list', '["ExampleCode"]', /not a JSON object/],
    ['a JSON number', '7', /not a JSON object/],
    ['spaces alone', '   ', /not valid JSON/]
  ])('refuses the report when line 2 is %s', (_, text, message) => {
    const [first, , third] = maigretLines().map((line) => JSON.stringify(line))
    expect(readToolReport(utf8(`${first}\n${text}\n${third}\n`))).toEqual(
      refused('invalid-record', message, 2)
    )
  })

  // Maigret names the type of an identifier that is not a username, and nothing otherwise. The
  // stored list says every identifier of this adapter is a handle.
  it('refuses a report on an identifier that is not a username', () => {
    expect(readToolReport(withLine(2, (line) => (line.site.type = 'gaia_id')))).toEqual(
      refused('invalid-record', /"site.type" is not "username"/, 2)
    )
    expect(readToolReport(withLine(2, (line) => (line.site.type = 'username')))).toEqual(success)
  })

  // Every Maigret version that writes this report states the mark on every line, so a line without
  // it is not one it wrote. No reading may take that for an account or for a similar name.
  it('refuses a line that does not say whether its page is one of similar names', () => {
    expect(readToolReport(withLine(2, (line) => delete line.is_similar))).toEqual(
      refused('invalid-record', /no "is_similar" field/, 2)
    )
  })

  it.each([null, 'true', 0, {}])('refuses a line whose is_similar is %j', (value) => {
    expect(readToolReport(withLine(2, (line) => (line.is_similar = value)))).toEqual(
      refused('invalid-record', /"is_similar" is not true or false/, 2)
    )
  })

  // JSON.parse keeps the last of two members with one name, so the list would give one value of a
  // line that states two.
  it.each([
    ['sitename', '"sitename": "Other"'],
    ['username', '"username" : "other"'],
    ['url_user', '"\\u0075rl_user": "https://other.example/"'],
    ['is_similar', '"is_similar": true'],
    ['status', '"status": {"status": "Claimed"}'],
    ['status.status', '"status": {"status": "Available", "status": "Claimed"}'],
    ['site.type', '"site": {"type": "gaia_id", "type": "username"}']
  ])('refuses a line that states %s twice', (field, member) => {
    const [first, second, third] = maigretLines()
    const [owner] = field.split('.')
    const line = field.includes('.') ? { ...second, [owner]: undefined } : second
    const text = JSON.stringify(line).replace(/^\{/, () => `{${member}, `)
    const bytes = utf8([JSON.stringify(first), text, JSON.stringify(third)].join('\n'))
    expect(readToolReport(bytes)).toEqual(
      refused('invalid-record', new RegExp(`states "${field}" more than once`), 2)
    )
  })

  it('reads a line where a name is repeated in a part it does not use', () => {
    const bytes = utf8(
      maigretLines()
        .map((line) =>
          JSON.stringify(line).replace(
            /^\{/,
            () =>
              '{"ids": {"username": "a", "username": "b"}, "status.status": 1, "more": [{"sitename": 1, "sitename": 2}], "text": "\\"username\\": \\"c\\"", '
          )
        )
        .join('\n')
    )
    expect(readToolReport(bytes)).toEqual(success)
  })

  it('refuses the report at the line whose bytes are not UTF-8', () => {
    const bytes = ndjson(maigretLines())
    const secondLine = bytes.indexOf(0x0a) + 1
    bytes[secondLine + 20] = 0xff
    expect(readToolReport(bytes)).toEqual(refused('invalid-record', /not valid UTF-8/, 2))
  })
})
