import { describe, expect, it } from 'vitest'
import {
  ledgerBody,
  newLedger,
  readLedger,
  reserveVerification
  // @ts-expect-error - trusted workflow script has no type declarations
} from '../.github/scripts/review-fleet/ledger.mjs'

const identity = { repo: 'owner/repo', pr: 7, head: 'a'.repeat(40) }
const machine = 'machine'
const comment = (ledger = newLedger(identity)) => ({
  id: 42,
  user: { login: machine },
  body: ledgerBody(ledger)
})
const found = (comments = [comment()]) => readLedger(comments, machine, identity)
const request = () => ({
  found: found(),
  identity,
  generation: 'generation-one',
  findings: [11],
  runId: '100',
  runAttempt: 1,
  now: '2026-12-02T00:00:00Z'
})

describe('head-level verification allocation journal', () => {
  it('authenticates the journal and rejects malformed, duplicate and mismatched records', () => {
    expect(found()).toMatchObject({ id: 42, ledger: { starts: [] } })
    expect(found([{ ...comment(), user: { login: 'outsider' } }])).toBeNull()
    expect(() => found([comment(), { ...comment(), id: 43 }])).toThrow('duplicate')
    expect(() =>
      found([{ ...comment(), body: comment().body.replace('"starts":[]', '"starts":null') }])
    ).toThrow('unknown')
    expect(() => readLedger([comment()], machine, { ...identity, repo: 'other/repo' })).toThrow(
      'unknown'
    )
  })

  it('carries three starts across generations and does not authorize a fourth', () => {
    let saved = comment()
    for (let index = 0; index < 3; index++) {
      const result = reserveVerification({
        ...request(),
        found: found([saved]),
        generation: `generation-${index}`,
        runId: String(100 + index),
        write: (_id: number, body: string) => {
          saved = { ...saved, body }
        },
        read: () => found([saved])
      })
      expect(result.ledger.starts).toHaveLength(index + 1)
    }
    let writes = 0
    expect(() =>
      reserveVerification({
        ...request(),
        found: found([saved]),
        write: () => writes++,
        read: () => found([saved])
      })
    ).toThrow('exhausted')
    expect(writes).toBe(0)
  })

  it('never initializes a missing store during recovery', () => {
    expect(() => reserveVerification({ ...request(), found: null })).toThrow('unknown')
  })

  it('refuses failed writes and missing or altered authenticated read-back', () => {
    expect(() =>
      reserveVerification({
        ...request(),
        write: () => {
          throw Error('write failed')
        }
      })
    ).toThrow('write failed')
    expect(() => reserveVerification({ ...request(), write: () => {}, read: () => null })).toThrow(
      'read back'
    )
    expect(() =>
      reserveVerification({ ...request(), write: () => {}, read: () => found() })
    ).toThrow('read back')
  })

  it('does not grant duplicate requests or missing run identities another allocation', () => {
    let saved = comment()
    const persist = {
      write: (_id: number, body: string) => {
        saved = { ...saved, body }
      },
      read: () => found([saved])
    }
    reserveVerification({ ...request(), ...persist })
    expect(() => reserveVerification({ ...request(), found: found([saved]), ...persist })).toThrow(
      'unknown'
    )
    expect(() => reserveVerification({ ...request(), runId: undefined, ...persist })).toThrow(
      'unknown'
    )
  })
})

it('excludes only schema-valid journals from automatic source conversation inputs', async () => {
  // @ts-expect-error - trusted workflow script has no type declarations
  const { trustedComments } = await import('../.github/scripts/review-fleet/inputs.mjs')
  const source = { path: 'issues/7', body: 'contract', comments_total: 3 }
  const journal = comment()
  const unknown = { ...journal, id: 43, body: journal.body.replace('"starts":[]', '"starts":null') }
  const human = { ...journal, id: 44, user: { login: 'owner' } }
  const result = trustedComments([source], identity.repo, () => [journal, unknown, human], [
    'owner',
    machine
  ])
  expect(result[0].comments.map((row: { id: number }) => row.id)).toEqual([43, 44])
})
