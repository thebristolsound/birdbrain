import { describe, expect, it } from 'vitest'
// @ts-expect-error - build script with no type declarations; the tsconfigs exclude scripts/
import { stress } from '../../scripts/shared-case-stress/lib/run.mjs'
import { fakeCopies, type Faults } from './fakeCopies'

type Options = { copies?: number; kill?: number; revoke?: boolean; selfTest?: boolean }

async function run(options: Options = {}, faults: Faults = {}) {
  const { copies: count = 3, kill = 0.2, revoke = false, selfTest = false } = options
  const copies = fakeCopies(count, faults)
  const steps: Array<Record<string, unknown>> = []
  const result = await stress({
    copies,
    options: { seed: 7, steps: 60, kill, revoke, selfTest },
    record: (entry: Record<string, unknown>) => steps.push(entry)
  })
  return { ...result, steps, kills: copies.reduce((sum, copy) => sum + copy.kills, 0) }
}

describe('a stress run', () => {
  it('finds nothing wrong with copies that sync, and has done every kind of action', async () => {
    const { problems, counts, kills, copies, selfTest } = await run()
    expect(problems).toEqual([])
    expect(Object.keys(counts).sort()).toEqual(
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
    expect(counts.kill).toBe(kills)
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

  it('reports an action the app refused', async () => {
    const { problems } = await run({}, { refuses: { code: 'CX', method: 'annotations.upsertPin' } })
    expect(problems).toContain('CX was refused a pin: refused on purpose')
  })
})

describe('a run that revokes a member', () => {
  it('holds the revoked copy to what it had plus what it wrote since', async () => {
    const { problems, copies } = await run({ revoke: true })
    expect(problems).toEqual([])
    expect(copies[2].notes).not.toBe(copies[0].notes)
  })

  it('reports content that still crosses to or from the revoked copy', async () => {
    const { problems } = await run({ revoke: true }, { servesRevoked: true })
    expect(problems.join('\n')).toMatch(/CX still syncs after its revocation/)
    expect(problems.join('\n')).toMatch(/CX lists note "[AB]X note \d+", which should not be there/)
  })
})

describe('the self-test', () => {
  it('passes when the damage it does to one copy is reported', async () => {
    const { problems, selfTest } = await run({ selfTest: true })
    expect(problems).toEqual([])
    expect(selfTest).toBe('passed')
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
