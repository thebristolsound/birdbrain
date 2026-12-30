import { describe, it, expect } from 'vitest'
import { createHash } from 'crypto'
import { entryTimeLimitsFromEntries } from '@shared/verify'
import { buildSyntheticToken } from '../../helpers/timestampFixtures'

// The "after" limit in verify-core (#798): an entry's hash covers every entry
// before it, so an entry that follows a token was signed no earlier than the
// time in that token. The rule reads one chain.

const sha = (input: string): string => createHash('sha256').update(input).digest('hex')
const TSA = 'tsa.example.com'
const EARLY = '2026-10-17T10:00:00.000Z'
const LATE = '2026-10-17T12:00:00.000Z'
// What the computer's clock said, which no limit may repeat.
const CLOCK = '2031-01-01T00:00:00.000Z'

const token = (hash: string, time: string, tsaDnsName: string | undefined = TSA): string =>
  buildSyntheticToken({ contentHash: hash, genTime: new Date(time), tsaDnsName }).toString('base64')

type Entry = Record<string, unknown>

// Numbers the entries as a chain does.
const chain = (...entries: Entry[]): Entry[] =>
  entries.map((entry, index) => ({ ...entry, index, timestamp: CLOCK, entryHash: sha(`${index}`) }))

const capture = (captureId: string, contentHash = sha(captureId)): Entry => ({
  type: 'capture',
  captureId,
  contentHash,
  schemaVersion: 2
})
const stamp = (hash: string, time: string, fields: Entry = {}): Entry => ({
  type: 'timestamp',
  captureContentHash: hash,
  tsaToken: token(hash, time),
  schemaVersion: 2,
  ...fields
})
const limitsOf = (entries: Entry[]) => {
  const limits = entryTimeLimitsFromEntries(entries)
  return entries.map((entry) => limits.get(entry))
}

describe('entryTimeLimitsFromEntries', () => {
  it('gives each entry after a token its time, its company and its index', () => {
    const entries = chain(
      capture('one'),
      stamp(sha('one'), EARLY),
      capture('two'),
      { type: 'deletion', captureId: 'one' },
      capture('three')
    )
    const limit = { stampedAt: EARLY, tsaName: TSA, stampIndex: 1 }
    expect(limitsOf(entries)).toEqual([undefined, undefined, limit, limit, limit])
  })

  it('gives nothing for a chain with no token, or with none before the entry', () => {
    expect(limitsOf([])).toEqual([])
    expect(limitsOf(chain(capture('one'), capture('two')))).toEqual([undefined, undefined])
    expect(limitsOf(chain(capture('one'), stamp(sha('one'), EARLY)))[0]).toBeUndefined()
  })

  it('takes the latest time, whatever the order of the tokens', () => {
    const entries = chain(
      stamp(sha('one'), LATE),
      stamp(sha('two'), EARLY),
      capture('three'),
      stamp(sha('three'), '2026-10-17T13:00:00.000Z'),
      capture('four')
    )
    const [, second, third, , fifth] = limitsOf(entries)
    expect(second).toEqual({ stampedAt: LATE, tsaName: TSA, stampIndex: 0 })
    expect(third).toEqual({ stampedAt: LATE, tsaName: TSA, stampIndex: 0 })
    expect(fifth).toMatchObject({ stampedAt: '2026-10-17T13:00:00.000Z', stampIndex: 3 })
  })

  it('names the first of two tokens that state one time', () => {
    const entries = chain(stamp(sha('a'), EARLY), stamp(sha('b'), EARLY), capture('c'))
    expect(limitsOf(entries)[2]).toMatchObject({ stampIndex: 0 })
  })

  it('counts no token that is unreadable, absent, or attests another hash', () => {
    for (const fields of [
      { tsaToken: token(sha('other'), EARLY) },
      { tsaToken: 'not a token' },
      { tsaToken: undefined },
      { tsaToken: 7 },
      { captureContentHash: undefined }
    ]) {
      const entries = chain(stamp(sha('one'), EARLY, fields), capture('two'))
      expect(limitsOf(entries)[1], JSON.stringify(fields)).toBeUndefined()
    }
  })

  it('keeps a sound limit past a later token that does not count', () => {
    const entries = chain(
      stamp(sha('one'), EARLY),
      stamp(sha('two'), LATE, { tsaToken: token(sha('other'), LATE) }),
      capture('three')
    )
    expect(limitsOf(entries)[2]).toMatchObject({ stampedAt: EARLY, stampIndex: 0 })
  })

  it('counts a stamp over a merge, and no stamp whose subject no schema defines', () => {
    const merge = { type: 'merge', heads: [] }
    const after = (subject: unknown) =>
      limitsOf(chain(merge, stamp(sha('merge'), EARLY, { subject }), capture('two')))[2]
    expect(after('entry')).toEqual({ stampedAt: EARLY, tsaName: TSA, stampIndex: 1 })
    expect(after('content')).toEqual({ stampedAt: EARLY, tsaName: TSA, stampIndex: 1 })
    expect(after('something else')).toBeUndefined()
  })

  it('counts the token of a Capture deleted since', () => {
    const entries = chain(
      capture('one'),
      stamp(sha('one'), EARLY),
      { type: 'deletion', captureId: 'one' },
      capture('two')
    )
    expect(limitsOf(entries)[3]).toMatchObject({ stampedAt: EARLY, stampIndex: 1 })
  })

  it('tells two Captures of one Content Hash apart by their entries', () => {
    const hash = sha('same page')
    const entries = chain(capture('one', hash), stamp(sha('other'), EARLY), capture('two', hash))
    expect(limitsOf(entries)[0]).toBeUndefined()
    expect(limitsOf(entries)[2]).toMatchObject({ stampedAt: EARLY })
  })

  it('leaves the company out when the token names none', () => {
    const unnamed = buildSyntheticToken({ contentHash: sha('one'), genTime: new Date(EARLY) })
    const entries = chain(
      stamp(sha('one'), EARLY, { tsaToken: unnamed.toString('base64') }),
      capture('two')
    )
    expect(limitsOf(entries)[1]).toEqual({ stampedAt: EARLY, stampIndex: 0 })
  })

  it('counts no token in an entry that carries no index to name it by', () => {
    const [first, second] = chain(stamp(sha('one'), EARLY), capture('two'))
    expect(limitsOf([{ ...first, index: undefined }, second])[1]).toBeUndefined()
  })
})
