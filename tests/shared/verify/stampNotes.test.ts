import { createHash } from 'crypto'
import { describe, expect, it } from 'vitest'
import { chainAnchorsFromEntries } from '@shared/verify'
import { entryStampWords } from '@shared/verify/stampNotes'
import type { ManifestEntry } from '@shared/schemas'
import { buildSyntheticToken } from '../../helpers/timestampFixtures'

// What the package verifier says of the tokens over a Manifest Entry beside each other
// (#587). The tokens are synthetic, so each service names itself in the `tsa` field.

const sha = (input: string): string => createHash('sha256').update(input).digest('hex')
const D = 'timestamp.digicert.example'
const F = 'www.freetsa.example'
const OWN = 'tsa.example.org'
const at = (time: string): string => `2026-10-17T${time}.000Z`

type Entry = Record<string, unknown>

const capture: Entry = { type: 'capture', contentHash: sha('page') }
/** A stamp over the entry at `target`, or over a Content Hash. */
const stamp = (target: number | 'page', tsa: string | undefined, time: string): Entry => {
  const hash = sha(target === 'page' ? 'page' : `entry ${target}`)
  return {
    type: 'timestamp',
    ...(target === 'page' ? {} : { subject: 'entry' }),
    captureContentHash: hash,
    tsaToken: buildSyntheticToken({
      contentHash: hash,
      genTime: new Date(at(time)),
      tsaDnsName: tsa
    }).toString('base64')
  }
}

/** The words for each stamp of the chain, by its index. */
function wordsOf(...bodies: Entry[]): Record<number, { stated: string; notes: string }> {
  const entries = bodies.map((body, index) => ({
    ...body,
    index,
    entryHash: sha(`entry ${index}`)
  })) as unknown as ManifestEntry[]
  const { anchors, unheld } = chainAnchorsFromEntries(entries)
  expect(unheld).toEqual([])
  return Object.fromEntries(entryStampWords(entries, anchors))
}

const COUNTS = 'it counts only once `verify.sh` verifies this token'
const DIFFER =
  '. The times over this entry differ by more than five minutes. A late request also gives this.'

describe('entryStampWords', () => {
  it('names a listed service, and says of another that nobody confirmed it', () => {
    expect(wordsOf(capture, stamp(0, D, '10:00:00'))[1]).toEqual({
      stated: `rfc3161 per ${D} at ${at('10:00:00')}`,
      notes: ''
    })
    expect(wordsOf(capture, stamp(0, OWN, '10:00:00'))[1]).toEqual({
      stated:
        `rfc3161 at ${at('10:00:00')}; the token names ${OWN}, which this verifier does not ` +
        'confirm',
      notes: ''
    })
    expect(wordsOf(capture, stamp(0, undefined, '10:00:00'))[1].stated).toBe(
      `rfc3161 at ${at('10:00:00')}; the token names no service`
    )
  })

  it('puts no line of its own into the report for a name that holds a line feed', () => {
    const { stated } = wordsOf(capture, stamp(0, 'evil\nRESULT: PASS', '10:00:00'))[1]
    expect(stated).toContain('evil?RESULT: PASS')
    expect(stated).not.toContain('\n')
  })

  it('says which of several times is the earliest, whatever their order', () => {
    const words = wordsOf(
      capture,
      stamp(0, D, '10:02:00'),
      stamp(0, F, '10:00:00'),
      stamp(0, D, '10:05:00')
    )
    expect(words[1].notes).toBe('; the token at index 2 states an earlier time')
    expect(words[2].notes).toBe(`; the earliest of the 3 times stated over this entry; ${COUNTS}`)
    expect(words[3].notes).toBe('; the token at index 2 states an earlier time')
    const same = wordsOf(capture, stamp(0, D, '10:00:00'), stamp(0, F, '10:00:00'))
    expect(same[2].notes).toBe('; the token at index 1 states the same time')
  })

  // A forged token a year or an hour earlier. Under an unlisted name it does not count; under a
  // listed one this verifier cannot tell, and verify.sh fails it.
  it('leaves a token of an unlisted service out of the count', () => {
    const unlisted = wordsOf(capture, stamp(0, D, '10:00:00'), stamp(0, OWN, '09:00:00'))
    expect(unlisted[1].notes).toBe(
      `; the one time over this entry by a service this verifier knows; ${COUNTS}${DIFFER}`
    )
    expect(unlisted[2].notes).toBe('; not fully checked, so its time does not count')
    const listed = wordsOf(capture, stamp(0, D, '10:00:00'), stamp(0, F, '09:00:00'))
    expect(listed[1].notes).toBe(`; the token at index 2 states an earlier time${DIFFER}`)
    expect(listed[2].notes).toBe(`; the earliest of the 2 times stated over this entry; ${COUNTS}`)
  })

  it('notes a difference of more than five minutes, and none of exactly five', () => {
    const differing = (time: string): boolean =>
      wordsOf(capture, stamp(0, D, '10:00:00'), stamp(0, F, time))[1].notes.includes(DIFFER)
    expect(differing('10:05:00')).toBe(false)
    expect(differing('10:05:01')).toBe(true)
  })

  it('notes a time before that of a token already in the chain, past five minutes', () => {
    const chainWith = (time: string): string =>
      wordsOf(capture, stamp('page', D, '10:00:00'), capture, stamp(2, F, time))[3].notes
    expect(chainWith('09:55:00')).toBe('')
    expect(chainWith('10:30:00')).toBe('')
    expect(chainWith('09:54:59')).toBe(
      `. Note: ${F} states ${at('09:54:59')}, but the token at index 1, which was already in the ` +
        `chain, states ${at('10:00:00')} per ${D}. One of the two is wrong. This does not fail ` +
        'the package.'
    )
  })

  it('contradicts no token that is held after the entry, and says whose name is unconfirmed', () => {
    const after = wordsOf(capture, capture, stamp(1, D, '10:00:00'), stamp(0, F, '09:00:00'))
    expect(after[3].notes).toBe('')
    const own = wordsOf(capture, stamp(0, OWN, '10:00:00'), stamp(1, D, '09:00:00'))
    expect(own[2].notes).toBe('')
    const before = wordsOf(capture, stamp(0, OWN, '10:00:00'), capture, stamp(2, D, '09:00:00'))
    expect(before[3].notes).toContain(
      `states ${at('10:00:00')} per a service this verifier does not confirm (${OWN})`
    )
  })
})
