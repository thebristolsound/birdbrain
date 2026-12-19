import { describe, it, expect } from 'vitest'
import { matchParts, textMatcher } from '@shared/textMatch'

describe('textMatcher', () => {
  it('finds the text whatever its case, as plain text, with the spaces around it left out', () => {
    const matches = textMatcher(' (FAILED) ')
    expect(matches('It (failed) twice')).toBe(true)
    expect(matches('It failed twice')).toBe(false)
  })

  it('matches everything with no text', () => {
    expect(textMatcher('  ')('anything')).toBe(true)
  })
})

describe('matchParts', () => {
  it('splits a note around every match, keeping the case it was written in', () => {
    expect(matchParts('Login and LOGout', 'log')).toEqual([
      { text: 'Log', match: true },
      { text: 'in and ', match: false },
      { text: 'LOG', match: true },
      { text: 'out', match: false }
    ])
  })

  it('returns the note whole with no filter or no match', () => {
    expect(matchParts('a note', '')).toEqual([{ text: 'a note', match: false }])
    expect(matchParts('a note', 'zz')).toEqual([{ text: 'a note', match: false }])
  })

  it('marks the match after a letter whose lower case is longer', () => {
    expect(matchParts('İstanbul gate', 'gate')).toEqual([
      { text: 'İstanbul ', match: false },
      { text: 'gate', match: true }
    ])
  })

  it('takes the filter as plain text', () => {
    expect(matchParts('a (b) a.b', '(b)')).toEqual([
      { text: 'a ', match: false },
      { text: '(b)', match: true },
      { text: ' a.b', match: false }
    ])
    expect(matchParts('axb', 'a.b')).toEqual([{ text: 'axb', match: false }])
  })

  it('marks a note that is all match', () => {
    expect(matchParts('pin', 'PIN')).toEqual([{ text: 'pin', match: true }])
  })
})
