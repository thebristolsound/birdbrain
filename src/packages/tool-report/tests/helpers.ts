import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect } from 'vitest'
import type { AdapterDescription, ToolReportRecord, ToolReportRefusal } from '../index'

export const fixture = (name: string): Uint8Array =>
  new Uint8Array(readFileSync(join(__dirname, 'fixtures', name)))

export const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text)

export const sha256 = (bytes: Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex')

export const MAIGRET: AdapterDescription = {
  id: 'maigret-ndjson',
  version: 1,
  tool: 'Maigret',
  identifierKind: 'handle'
}
export const SHERLOCK: AdapterDescription = {
  id: 'sherlock-csv',
  version: 1,
  tool: 'Sherlock',
  identifierKind: 'handle'
}

// Written out by hand from the fixture files. Each address is the fixture's `url_user`;
// its `url_main` is the site's home page (`https://forum.example/`), so an adapter that
// read that column would fail every test that names these.
const FORUM = 'https://forum.example/members/fixture_handle_01'
const CODE = 'https://code.example/fixture_handle_01'
const PHOTOS = 'https://photos.example/u/fixture_handle_01'
const identifier = 'fixture_handle_01'

export const MAIGRET_RECORDS: ToolReportRecord[] = [
  { site: 'ExampleForum', address: FORUM, identifier, similar: false, line: 1 },
  { site: 'ExampleCode', address: CODE, identifier, similar: false, line: 2 },
  { site: 'ExamplePhotos', address: PHOTOS, identifier, similar: false, line: 3 }
]

// The two lines of the report of a site and of a search for similar names.
export const SIMILAR_RECORDS: ToolReportRecord[] = [
  { site: 'ExampleForum', address: FORUM, identifier, similar: false, line: 1 },
  {
    site: 'ExampleSearch',
    address: 'https://search.example/people?q=fixture_handle_01',
    identifier,
    similar: true,
    line: 2
  }
]

export const SHERLOCK_RECORDS: ToolReportRecord[] = [
  { site: 'ExampleForum', address: FORUM, identifier, similar: null, line: 2 },
  { site: 'ExamplePhotos', address: PHOTOS, identifier, similar: null, line: 3 },
  { site: 'ExampleCode', address: CODE, identifier, similar: null, line: 4 }
]

// The whole result of a refused reading. `toEqual` against it fails when the result also
// carries records, a different kind, or a line where none is expected.
export function refused(
  kind: ToolReportRefusal['kind'],
  message: RegExp,
  line?: number
): { ok: false; refusal: object } {
  const refusal = { kind, message: expect.stringMatching(message) }
  return { ok: false, refusal: line === undefined ? refusal : { ...refusal, line } }
}

export type MaigretLine = Record<string, unknown> & {
  site: Record<string, unknown>
  status: Record<string, unknown>
}

// The three lines of the Maigret fixture as objects a test can change.
export const maigretLines = (): MaigretLine[] =>
  new TextDecoder()
    .decode(fixture('maigret-0.6.7-ndjson.json'))
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line) as MaigretLine)

export const ndjson = (lines: unknown[], ending = '\n', last = ending): Uint8Array =>
  utf8(lines.map((line) => JSON.stringify(line)).join(ending) + last)

export const SHERLOCK_HEADER = 'username,name,url_main,url_user,exists,http_status,response_time_s'

// A Sherlock row for a site named `name`, with any cell replaced.
export function sherlockRow(name: string, cells: Partial<Record<string, string>> = {}): string {
  const host = name.toLowerCase()
  const row: Record<string, string | undefined> = {
    username: 'fixture_handle_01',
    name,
    url_main: `https://${host}.example/`,
    url_user: `https://${host}.example/u/fixture_handle_01`,
    exists: 'Claimed',
    http_status: '200',
    response_time_s: '0.01',
    ...cells
  }
  return SHERLOCK_HEADER.split(',')
    .map((column) => row[column])
    .join(',')
}

export const sherlock = (rows: string[], ending = '\r\n', last = ending): Uint8Array =>
  utf8([SHERLOCK_HEADER, ...rows].join(ending) + last)

export const sherlockRecord = (name: string, line: number): ToolReportRecord => ({
  site: name,
  address: `https://${name.toLowerCase()}.example/u/fixture_handle_01`,
  identifier: 'fixture_handle_01',
  similar: null,
  line
})
