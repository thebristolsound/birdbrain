import { describe, expect, it } from 'vitest'
import { listAdapters, readToolReport } from '../index'
import type { Adapter } from '../index'
import {
  MAIGRET,
  MAIGRET_RECORDS,
  SIMILAR_RECORDS,
  SHERLOCK,
  SHERLOCK_RECORDS,
  fixture,
  refused,
  sha256,
  utf8
} from './helpers'

describe('the fixture files', () => {
  // The bytes each tool wrote, as stored. .gitattributes keeps a checkout from changing them
  // (tests/toolReportFixtureAttributes.test.ts).
  it.each([
    [
      'maigret-0.6.7-ndjson.json',
      '08ab025ea4ab40308f512d7717c2fdb7ab67ee34d7ec0aa8ab633ab3aec3f1a7'
    ],
    [
      'maigret-0.6.7-similar-ndjson.json',
      '82a1f8844d347e22f8032b25761814c80ed757fd06c8f0995142d84159b55d00'
    ],
    [
      'maigret-0.6.7-simple.json',
      '1412614b2b97acbdd19f6fa9601f720fdaacbc6e6b0f6bbbbf9be926e235ded5'
    ],
    ['maigret-0.6.7.csv', '2402f854f1c07a9f40729fd0a5431472063d296b6f8bd2505e0b2eac07d3137f'],
    ['sherlock-0.16.2.csv', '8f70512a9dbe410e5e8f6554ff1f0b13b5ab8a2ee4f884e8affd2b15cd9760b8'],
    [
      'sherlock-0.16.2-print-all.csv',
      '28c9b34f31558537c34f6d037c17cfc622d02f67d5a42796064c1be9a6e25eba'
    ]
  ])('%s has its pinned SHA-256', (name, digest) => {
    expect(sha256(fixture(name))).toBe(digest)
  })
})

describe('the known-answer reads', () => {
  it('reads the three lines of the Maigret report', () => {
    expect(readToolReport(fixture('maigret-0.6.7-ndjson.json'))).toEqual({
      ok: true,
      adapter: MAIGRET,
      records: MAIGRET_RECORDS
    })
  })

  // Maigret's own dossier of this run counts one account: it leaves the second line out.
  it('marks the line of a search for similar names', () => {
    expect(readToolReport(fixture('maigret-0.6.7-similar-ndjson.json'))).toEqual({
      ok: true,
      adapter: MAIGRET,
      records: SIMILAR_RECORDS
    })
  })

  // The print-all file holds five rows, two of them Available.
  it.each(['sherlock-0.16.2.csv', 'sherlock-0.16.2-print-all.csv'])(
    'reads the three claimed rows of %s',
    (name) => {
      expect(readToolReport(fixture(name))).toEqual({
        ok: true,
        adapter: SHERLOCK,
        records: SHERLOCK_RECORDS
      })
    }
  )

  it('lists the two adapters', () => {
    expect(listAdapters()).toEqual([MAIGRET, SHERLOCK])
  })

  it('hands out copies of the adapter descriptions', () => {
    listAdapters()[0].id = 'changed'
    const report = readToolReport(fixture('maigret-0.6.7-ndjson.json'))
    if (report.ok) report.adapter.version = 9
    expect(listAdapters()).toEqual([MAIGRET, SHERLOCK])
  })
})

describe('recognition', () => {
  it.each(['maigret-0.6.7-simple.json', 'maigret-0.6.7.csv'])('refuses %s as unknown', (name) => {
    expect(readToolReport(fixture(name))).toEqual(refused('unknown-format', /No adapter reads/))
  })

  it('refuses zero bytes as an empty file', () => {
    expect(readToolReport(new Uint8Array())).toEqual(refused('empty-file', /empty/))
  })

  it('refuses a file when no adapter is supplied', () => {
    expect(readToolReport(utf8('x'), [])).toEqual(refused('unknown-format', /No adapter reads/))
  })
})

describe('ambiguity', () => {
  const first: Adapter = {
    description: { id: 'probe-one', version: 1, tool: 'Probe', identifierKind: 'handle' },
    read: () => [{ site: 'One', address: null, identifier: null, similar: null, line: 1 }]
  }
  const second: Adapter = {
    description: { id: 'probe-two', version: 3, tool: 'Probe', identifierKind: 'mail-address' },
    read: () => [
      { site: 'Two', address: 'https://two.example/', identifier: 'two', similar: null, line: 1 }
    ]
  }
  const bytes = utf8('one file')

  it('reads the file through either adapter alone', () => {
    expect(readToolReport(bytes, [first])).toEqual({
      ok: true,
      adapter: { id: 'probe-one', version: 1, tool: 'Probe', identifierKind: 'handle' },
      records: [{ site: 'One', address: null, identifier: null, similar: null, line: 1 }]
    })
    expect(readToolReport(bytes, [second])).toEqual({
      ok: true,
      adapter: { id: 'probe-two', version: 3, tool: 'Probe', identifierKind: 'mail-address' },
      records: [
        { site: 'Two', address: 'https://two.example/', identifier: 'two', similar: null, line: 1 }
      ]
    })
  })

  it('refuses the file when both claim it', () => {
    expect(readToolReport(bytes, [first, second])).toEqual(
      refused('ambiguous-format', /probe-one, probe-two/)
    )
  })

  it('refuses the file when one of two claims is itself a refusal', () => {
    const damaged: Adapter = {
      description: second.description,
      read: () => ({ kind: 'invalid-record', message: 'Line 1: bad.', line: 1 })
    }
    expect(readToolReport(bytes, [first, damaged])).toEqual(
      refused('ambiguous-format', /probe-one, probe-two/)
    )
    expect(readToolReport(bytes, [damaged])).toEqual(refused('invalid-record', /bad/, 1))
  })

  it('leaves a file to the one adapter that claims it', () => {
    const declines: Adapter = { description: second.description, read: () => null }
    expect(readToolReport(bytes, [declines, first])).toMatchObject({
      ok: true,
      adapter: { id: 'probe-one' }
    })
  })
})
