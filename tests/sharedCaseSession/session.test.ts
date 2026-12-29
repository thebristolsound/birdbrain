import { describe, expect, it } from 'vitest'
// @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
import { parseArgs } from '../../scripts/shared-case-session/lib/args.mjs'
// @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
import { createBudget, DEFAULT_LIMIT } from '../../scripts/shared-case-session/lib/budget.mjs'
// @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
import { compareCopies } from '../../scripts/shared-case-session/lib/compare.mjs'
// @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
import { createSites, SITE_NAMES } from '../../scripts/shared-case-session/lib/sites.mjs'

const copy = (name: string, over: Record<string, unknown> = {}) => ({
  name,
  caseId: 'case-1',
  entries: 3,
  chain: { valid: true },
  captures: [
    { id: 'c1', title: 'Contact', url: 'http://a/', tags: ['b', 'a'], status: 'verified' }
  ],
  notes: [{ id: 'n1', title: 'Conclusion', body: 'text', captureId: undefined }],
  comments: [{ id: 'p1', body: 'look here', captureId: 'c1' }],
  ...over
})
const problems = (over: Record<string, unknown>): string[] =>
  compareCopies(copy('rowan'), copy('imani', over))

describe('comparing the two copies', () => {
  it('finds nothing when both hold the same rows, in any tag order', () => {
    const captures = [
      { id: 'c1', title: 'Contact', url: 'http://a/', tags: ['a', 'b'], status: 'verified' }
    ]
    expect(problems({ captures })).toEqual([])
  })

  it('reports a note whose text differs, with both texts', () => {
    const [problem, ...rest] = problems({ notes: [{ id: 'n1', title: 'Conclusion', body: 'old' }] })
    expect(rest).toEqual([])
    expect(problem).toContain('notes n1 differs')
    expect(problem).toContain('"text"')
    expect(problem).toContain('"old"')
  })

  it('reports a row that only one copy has, from either side', () => {
    expect(problems({ notes: [] })).toEqual([expect.stringMatching(/^only rowan has notes n1/)])
    const extra = [...copy('x').notes, { id: 'n2', title: '', body: 'more' }]
    expect(problems({ notes: extra })).toEqual([expect.stringMatching(/^only imani has notes n2/)])
  })

  it.each([
    ['tags', ['a']],
    ['url', 'http://b/'],
    ['title', 'Contact us']
  ])('reports a capture whose %s differs', (part, value) => {
    const captures = [{ ...copy('x').captures[0], [part]: value }]
    expect(problems({ captures })).toEqual([expect.stringMatching(/^captures c1 differs/)])
  })

  it('reports a comment that differs, and copies of two different Cases', () => {
    const comments = [{ id: 'p1', body: 'look', captureId: 'c1' }]
    expect(problems({ comments })).toEqual([expect.stringMatching(/^comments p1 differs/)])
    expect(problems({ caseId: 'case-2' })).toEqual(['the copies hold two different Cases'])
  })

  it('reports a capture that does not verify, and a chain that is not valid', () => {
    const captures = [{ ...copy('x').captures[0], status: 'failed' }]
    expect(problems({ captures })).toEqual(['imani: Contact reads failed'])
    expect(problems({ chain: { valid: false } })).toEqual([
      "imani's own Manifest chain is not valid"
    ])
  })

  it.each(['caseId', 'captures', 'notes', 'comments', 'chain'])(
    'fails when %s could not be read',
    (part) => {
      expect(problems({ [part]: undefined })).toEqual([`imani returned no ${part}`])
    }
  )

  it('fails when a Manifest is empty, whose chain counts as valid', () => {
    expect(problems({ entries: 0 })).toEqual(['imani returned no entries'])
  })

  it('fails when a copy is closed, or when neither copy captured anything', () => {
    const closed = compareCopies(copy('rowan'), { name: 'imani', error: 'the app is closed' })
    expect(closed[0]).toBe('imani could not be read: the app is closed')
    const empty = { captures: [] }
    expect(compareCopies(copy('rowan', empty), copy('imani', empty))).toEqual([
      'rowan holds no captures',
      'imani holds no captures'
    ])
  })
})

describe('the command limit', () => {
  it('allows exactly the limit, warns on the way and then refuses', () => {
    const budget = createBudget(21)
    const taken = Array.from({ length: 22 }, () => budget.take())
    expect(taken.filter((t) => t.allowed)).toHaveLength(21)
    expect(taken[0].note).toBe('20 commands left: agree a conclusion.')
    expect(taken[1].note).toBeNull()
    expect(taken[21]).toMatchObject({ allowed: false, note: expect.stringContaining('all 21') })
    expect(budget.used()).toBe(21)
  })

  it.each([0, -1, 1.5, Number.NaN])('refuses a limit of %s', (limit) => {
    expect(() => createBudget(limit)).toThrow('1 or more')
  })
})

describe('the made-up websites', () => {
  it('changes the contact page only after the app has read it, and not for browse', () => {
    let time = 0
    const sites = createSites({ port: 80, now: () => time, changesAfterMs: 1000 })
    const address = 'http://northmere.localhost/contact'
    time = 5000
    expect(sites.text(address)).toContain('mossgate77@post.example')
    expect(sites.html('northmere.localhost', '/contact')).toContain('mossgate77@post.example')
    time = 5999
    expect(sites.text(address)).toContain('01632 960417')
    time = 6000
    expect(sites.text(address)).toContain('01632 960555')
    expect(sites.html('northmere.localhost', '/contact')).not.toContain('mossgate77')
  })

  it('has a page at every link it shows, and none at other addresses', () => {
    const sites = createSites({ port: 80 })
    const seen = new Set<string>(sites.urls)
    for (const address of seen) {
      const text = sites.text(address)
      expect(text, address).not.toBeNull()
      for (const [link] of text.matchAll(/http:\/\/\S+/g)) seen.add(link)
    }
    expect(seen.size).toBeGreaterThan(SITE_NAMES.length)
    expect(sites.html('northmere.localhost', '/nowhere')).toBeNull()
    expect(sites.html(undefined, '/')).toBeNull()
    expect(sites.html('northmere.localhost', '//')).toBeNull()
  })
})

describe('the command line', () => {
  it('reads each command', () => {
    expect(parseArgs(['start'])).toEqual({ command: 'start', limit: DEFAULT_LIMIT })
    expect(parseArgs(['start', '--limit', '40'])).toEqual({ command: 'start', limit: 40 })
    expect(parseArgs(['desk', 'rowan', 'click', 'e4', 'right'])).toEqual({
      command: 'desk',
      person: 'rowan',
      tool: 'click',
      args: ['e4', 'right']
    })
    expect(parseArgs(['check'])).toEqual({ command: 'check' })
  })

  it.each([
    [[], 'unknown command'],
    [['start', '--limit', '0'], '1 or more'],
    [['start', '40'], '--limit'],
    [['desk', 'dana', 'look'], 'no desk for "dana"'],
    [['desk', 'constructor', 'look'], 'no desk for'],
    [['desk', 'rowan'], 'name a desk command'],
    [['stop', 'now'], 'takes no options']
  ])('refuses %j', (args, message) => {
    expect(() => parseArgs(args)).toThrow(message)
  })
})
