import { describe, expect, it } from 'vitest'
// @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
import { exitCodeOf, stress } from '../../scripts/shared-case-stress/lib/run.mjs'
import { fakeCopies, type Faults } from './fakeCopies'

type Options = { copies?: number; kill?: number; revoke?: boolean; selfTest?: boolean }

type Result = {
  counts: Record<string, number>
  settledAfterRounds: number | null
  idleEntries: number
  idleRounds: number
  revokedSync: unknown[]
  selfTest: string
  copies: Array<{ code: string; notes: number }>
}

async function run(options: Options = {}, faults: Faults = {}) {
  const { copies: count = 3, kill = 0.2, revoke = false, selfTest = false } = options
  const copies = fakeCopies(count, faults)
  const steps: Array<Record<string, unknown>> = []
  const problems: string[] = []
  let failure: Error | undefined
  const result: Partial<Result> = await stress({
    copies,
    problems,
    options: { seed: 7, steps: 60, kill, revoke, selfTest },
    record: (entry: Record<string, unknown>) => steps.push(entry)
  }).catch((error: Error) => {
    failure = error
    return {}
  })
  const total = (key: 'kills' | 'killsMidSync') => copies.reduce((sum, copy) => sum + copy[key], 0)
  return {
    ...result,
    problems,
    failure,
    steps,
    kills: total('kills'),
    killsMidSync: total('killsMidSync'),
    exitCode: exitCodeOf({ copies, problems, failure })
  }
}

describe('a stress run', () => {
  it('finds nothing wrong with copies that sync, and has done every kind of action', async () => {
    const { problems, counts, kills, killsMidSync, copies, selfTest, exitCode } = await run()
    expect(problems).toEqual([])
    expect(exitCode).toBe(0)
    expect(Object.keys(counts!).sort()).toEqual(
      [
        'capture',
        'deleteCapture',
        'deleteNote',
        'editNote',
        'kill',
        'note',
        'pin',
        'sync',
        'tag'
      ].sort()
    )
    expect(counts!.kill).toBe(kills)
    expect(killsMidSync).toBe(kills)
    expect(copies).toHaveLength(3)
    expect(selfTest).toBe('not run')
  })

  it('makes the same choices again for the same seed', async () => {
    const [first, second] = [await run(), await run()]
    expect(first.steps).toEqual(second.steps)
    expect(first.steps.length).toBeGreaterThan(100)
  })

  it.each(['captures', 'notes', 'tags', 'pins'] as const)(
    'reports a copy that never receives the %s of the others',
    async (table) => {
      const { problems } = await run({}, { drops: { code: 'BX', table } })
      const kind = table.slice(0, -1)
      expect(problems.join('\n')).toMatch(new RegExp(`BX is missing ${kind}`))
      expect(problems.join('\n')).not.toMatch(/[AC]X is missing/)
    }
  )

  it('reports a note a copy accepted and lost when it was killed', async () => {
    const { problems } = await run({ kill: 0.4 }, { forgetsOnKill: 'AX' })
    expect(problems.join('\n')).toMatch(/is missing note "AX note/)
  })

  it('reports copies that never stop fetching', async () => {
    const { problems, settledAfterRounds } = await run({}, { neverQuiet: true })
    expect(settledAfterRounds).toBeNull()
    expect(problems[0]).toMatch(/still fetching after 6 sync rounds at the end/)
  })

  it('counts the entries signed with nothing to fetch, and those alone', async () => {
    const { idleEntries, idleRounds } = await run()
    expect(idleEntries).toBe(3 * idleRounds!)
  })

  it.each([
    ['pins', /^BX cannot verify the signature on pin "[AC]X pin/],
    ['chain', /^BX has a broken Manifest at entry 1/]
  ] as const)('reports a copy that finds the %s of the Case unsound', async (what, problem) => {
    const { problems, exitCode } = await run({}, { doubts: { code: 'BX', what } })
    expect(problems.length).toBeGreaterThan(0)
    for (const found of problems) expect(found).toMatch(problem)
    expect(exitCode).toBe(1)
  })

  it('stops with the problem named when a copy dies', async () => {
    const { failure, exitCode, steps } = await run({}, { dies: { code: 'BX', atNote: 5 } })
    expect(failure?.message).toMatch(/^BX is gone, so the run stopped at step \d+$/)
    expect(exitCode).toBe(1)
    expect(steps.filter(({ outcome }) => outcome === 'refused')).toHaveLength(1)
  })

  it('keeps the kill in the history of a copy that does not open again', async () => {
    const { failure, exitCode, steps } = await run({}, { staysDead: 'CX' })
    expect(failure).toBeDefined()
    expect(exitCode).toBe(1)
    expect(steps).toContainEqual({ copy: 'CX', action: 'kill', outcome: 'done' })
  })

  it('skips a write whose capture another member deleted meanwhile', async () => {
    const { problems, steps } = await run({ kill: 0 }, { deletesUnderfoot: 'AX' })
    const skipped = steps.filter(({ copy, outcome }) => copy === 'AX' && outcome === 'skipped')
    for (const action of ['note', 'tag', 'pin'])
      expect(skipped).toContainEqual(expect.objectContaining({ action }))
    expect(problems.filter((problem) => problem.includes('was refused'))).toEqual([])
  })

  it('reports an action the app refused', async () => {
    const { problems } = await run({}, { refuses: { code: 'CX', method: 'annotations.upsertPin' } })
    expect(problems).toContain('CX was refused a pin: refused on purpose')
  })
})

describe('a run that revokes a member', () => {
  it('holds the revoked copy to what it had plus what it wrote since', async () => {
    const { problems, copies, revokedSync } = await run({ revoke: true })
    expect(problems).toEqual([])
    expect(copies![2].notes).not.toBe(copies![0].notes)
    expect(revokedSync).toHaveLength(2)
  })

  it('reports content that still crosses to or from the revoked copy', async () => {
    const { problems } = await run({ revoke: true }, { servesRevoked: true })
    expect(problems.join('\n')).toMatch(/CX was not turned away by every member/)
    expect(problems.join('\n')).toMatch(/CX lists note "[AB]X note \d+", which should not be there/)
  })
})

describe('a revoked copy that asks nobody', () => {
  it('is not taken for one that was turned away', async () => {
    const { problems } = await run({ revoke: true }, { dialsNobody: true })
    expect(problems).toEqual(['CX was not turned away by every member after its revocation: []'])
  })
})

describe('exitCodeOf', () => {
  it('is 2 for a run that ended with every copy still there', () => {
    const failure = new Error('no display')
    expect(exitCodeOf({ copies: [{ lost: false }], problems: ['a problem'], failure })).toBe(2)
  })
})

describe('the self-test', () => {
  it('passes when the damage it does to one copy is reported', async () => {
    const { problems, selfTest } = await run({ selfTest: true })
    expect(problems).toEqual([])
    expect(selfTest).toBe('passed')
  })

  it('does not run after a run that found problems', async () => {
    const { selfTest } = await run({ selfTest: true }, { drops: { code: 'BX', table: 'notes' } })
    expect(selfTest).toBe('not run')
  })

  it('fails when the checker does not see the damage', async () => {
    const { problems, selfTest } = await run({ selfTest: true }, { blindVerify: true })
    expect(selfTest).toBe('failed')
    expect(problems).toEqual([
      'self-test: the checker did not report the changed capture',
      'self-test: the checker did not report the package made from the changed capture'
    ])
  })
})
