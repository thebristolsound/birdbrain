import { describe, expect, it } from 'vitest'
// @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
import { checkReplica, checkRun } from '../../scripts/shared-case-stress/lib/check.mjs'
// @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
import { createModel } from '../../scripts/shared-case-stress/lib/model.mjs'
// @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
import { isQuiet, isTurnedAway } from '../../scripts/shared-case-stress/lib/settle.mjs'
// @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
import { parseArgs } from '../../scripts/shared-case-stress/lib/args.mjs'

const model = () => {
  const made = createModel()
  made.captures.set('c1', { slug: 'page', by: 'AX' })
  made.notes.set('n1', { title: 'note', body: 'text', captureId: 'c1', by: 'AX' })
  made.tags.set('c1', new Set(['money']))
  made.pins.set('p1', { captureId: 'c1', body: 'pin', by: 'AX' })
  return made
}
const view = (over: Record<string, unknown> = {}) => ({
  code: 'BX',
  captures: [{ id: 'c1', status: 'verified' }],
  notes: [
    { id: 'n1', title: 'note', body: 'text', captureId: 'c1' },
    { id: 'p1', title: 'pin', body: 'pin' }
  ],
  tags: [{ captureId: 'c1', names: ['money'] }],
  pins: [{ id: 'p1', body: 'pin', signed: true }],
  chain: { valid: true },
  evidencePackage: { exitCode: 0, detail: 'PASS' },
  ...over
})

describe('checkReplica', () => {
  it('accepts a copy that holds exactly what was written', () => {
    expect(checkReplica(model(), view())).toEqual([])
  })

  it.each([
    ['a capture that is not there', { captures: [] }, 'BX is missing capture "page" by AX'],
    [
      'a capture whose bytes changed',
      { captures: [{ id: 'c1', status: 'tampered' }] },
      'BX reads capture "page" by AX as tampered'
    ],
    [
      'a capture with no verdict',
      { captures: [{ id: 'c1' }] },
      'BX reads capture "page" by AX as unchecked'
    ],
    [
      'a capture that came back',
      { captures: [...view().captures, { id: 'c9', status: 'verified' }] },
      'BX lists capture c9, which should not be there'
    ],
    [
      'an old note text',
      { notes: [{ ...view().notes[0], body: 'old' }, view().notes[1]] },
      'BX has "old" in note "note", expected "text"'
    ],
    [
      'a note that came back',
      { notes: [...view().notes, { id: 'n9', title: 'gone', body: '' }] },
      'BX lists note "gone", which should not be there'
    ],
    [
      'a note title that changed',
      { notes: [{ ...view().notes[0], title: 'other' }, view().notes[1]] },
      'BX has the title "other" on note "note"'
    ],
    [
      'a note taken off its capture',
      { notes: [{ ...view().notes[0], captureId: undefined }, view().notes[1]] },
      'BX does not show note "note" on the capture it was written on'
    ],
    [
      'a pin whose text has no note',
      { notes: [view().notes[0]] },
      'BX is missing the note that holds the text of pin "pin" by AX'
    ],
    ['a tag that is not there', { tags: [] }, 'BX is missing tag "money" on "page"'],
    [
      'a tag nobody added',
      { tags: [{ captureId: 'c1', names: ['money', 'alias'] }] },
      'BX shows tag "alias" on "page", which nobody added'
    ],
    ['a pin that is not there', { pins: [] }, 'BX is missing pin "pin" by AX on "page"'],
    [
      'an old pin text',
      { pins: [{ id: 'p1', body: 'old', signed: true }] },
      'BX has "old" in a pin by AX, expected "pin"'
    ],
    [
      'a pin whose signature does not verify',
      { pins: [{ id: 'p1', body: 'pin', signed: false }] },
      'BX cannot verify the signature on pin "pin" by AX'
    ],
    [
      'a pin nobody added',
      { pins: [...view().pins, { id: 'p9', body: 'odd', signed: true }] },
      'BX shows pin "odd", which nobody added'
    ],
    [
      'a broken Manifest',
      { chain: { valid: false, brokenAt: 4, reason: 'hash mismatch' } },
      'BX has a broken Manifest at entry 4: hash mismatch'
    ],
    [
      'a package the verifier rejects',
      { evidencePackage: { exitCode: 4, detail: 'no signed entry' } },
      'BX exports an Evidence Package the verifier exits 4 on: no signed entry'
    ]
  ])('reports %s', (_what, over, problem) => {
    expect(checkReplica(model(), view(over))).toEqual([problem])
  })

  it('does not compare the tags, pins and note link of a deleted capture', () => {
    const deleted = model()
    deleted.captures.delete('c1')
    const notes = [{ id: 'n1', title: 'note', body: 'text' }]
    expect(checkReplica(deleted, view({ captures: [], tags: [], pins: [], notes }))).toEqual([])
  })

  it.each(['captures', 'notes', 'tags', 'pins', 'chain', 'evidencePackage'])(
    'reports a view with no %s instead of passing it',
    (part) => {
      expect(checkReplica(model(), view({ [part]: undefined }))).toEqual([
        `BX could not be checked: no ${part} was read`
      ])
    }
  )
})

describe('checkRun', () => {
  const replica = () => ({ model: model(), view: view() })

  it('accepts copies that all match', () => {
    expect(checkRun({ expectedCopies: 2, replicas: [replica(), replica()] })).toEqual([])
  })

  it.each([
    ['no copies at all', { expectedCopies: 0, replicas: [] }, /fewer than two copies/],
    ['a copy that was not read', { expectedCopies: 2, replicas: [replica()] }, /1 of 2 copies/],
    [
      'a walk that wrote nothing',
      {
        expectedCopies: 2,
        replicas: Array.from({ length: 2 }, () => ({
          model: createModel(),
          view: view({ captures: [], notes: [], tags: [], pins: [] })
        }))
      },
      /no captures or no notes to compare/
    ]
  ])('fails on %s', (_what, input, problem) => {
    expect(checkRun(input).join('\n')).toMatch(problem)
  })
})

describe('reading a sync outcome', () => {
  const synced = { outcome: 'synced', entries: 0, blobs: 0, rowsApplied: 0, errors: 0 }

  it('is quiet only when every other member was reached and gave nothing new', () => {
    expect(isQuiet([synced, synced], 2)).toBe(true)
    // Merge entries alone, #2769.
    expect(isQuiet([{ ...synced, entries: 3 }], 1)).toBe(true)
    expect(isQuiet([synced], 2)).toBe(false)
    expect(isQuiet([], 1)).toBe(false)
    for (const over of [{ blobs: 1 }, { rowsApplied: 1 }, { errors: 1 }, { outcome: 'failed' }])
      expect(isQuiet([{ ...synced, ...over }], 1)).toBe(false)
  })

  it('is turned away only when every member answered, ended it and gave nothing', () => {
    const refused = { ...synced, errors: 1 }
    expect(isTurnedAway([refused, refused], 2)).toBe(true)
    expect(isTurnedAway([refused], 2)).toBe(false)
    expect(isTurnedAway([], 1)).toBe(false)
    expect(isTurnedAway([synced], 1)).toBe(false)
    const others = [{ entries: 1 }, { blobs: 1 }, { rowsApplied: 1 }, { outcome: 'unreachable' }]
    for (const over of others) expect(isTurnedAway([{ ...refused, ...over }], 1)).toBe(false)
  })
})

describe('parseArgs', () => {
  it('fills in the defaults and picks a seed', () => {
    expect(parseArgs([], () => 42)).toEqual({
      copies: 3,
      steps: 60,
      kill: 0.1,
      seed: 42,
      revoke: false,
      selfTest: false,
      keep: false
    })
  })

  it('reads every option', () => {
    const argv = '--copies 4 --steps 9 --seed 0 --kill 0 --out d --revoke --self-test --keep'
    expect(parseArgs(argv.split(' '))).toEqual({
      copies: 4,
      steps: 9,
      seed: 0,
      kill: 0,
      out: 'd',
      revoke: true,
      selfTest: true,
      keep: true
    })
  })

  it.each([
    ['--copies', '1'],
    ['--copies', '9'],
    ['--steps', '0'],
    ['--steps', '1.5'],
    ['--steps', undefined],
    ['--kill', '2'],
    ['--kill', ''],
    ['--seed', '-1'],
    ['--out', undefined]
  ])('refuses %s %s', (name, value) => {
    expect(() => parseArgs(value === undefined ? [name] : [name, value])).toThrow(name)
  })

  it('refuses an unknown option and a revocation that leaves one copy', () => {
    expect(() => parseArgs(['--step', '3'])).toThrow('unknown option --step')
    expect(() => parseArgs(['--revoke', '--copies', '2'])).toThrow('at least 3 copies')
  })
})
