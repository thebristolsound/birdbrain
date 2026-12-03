import { describe, expect, it } from 'vitest'
// @ts-expect-error - trusted workflow script has no declarations
import { manualIdentityMatches } from '../.github/scripts/merge/identity.mjs'

const pr = () => ({
  state: 'open',
  draft: false,
  auto_merge: null,
  head: { sha: 'a'.repeat(40) },
  base: { ref: 'main', sha: 'b'.repeat(40) },
  body: 'The reviewed contract',
  labels: [{ name: 'review:fleet' }]
})

describe('fresh manual merge identity', () => {
  it('accepts a known unchanged identity after disarming a previously queued merge', () => {
    expect(manualIdentityMatches({ ...pr(), auto_merge: { enabled_by: 'owner' } }, pr())).toBe(true)
  })
  it('rejects two missing or empty hashes rather than treating them as equal', () => {
    for (const field of ['head', 'base'] as const) {
      for (const sha of [undefined, null, '', 'short', ['a'.repeat(40)]]) {
        const incomplete = { ...pr(), [field]: { ...pr()[field], sha } }
        expect(manualIdentityMatches(incomplete, incomplete)).toBe(false)
      }
    }
    expect(manualIdentityMatches(undefined, undefined)).toBe(false)
  })
  it('rejects an absent contract or request label', () => {
    for (const body of [undefined, '', '   ']) {
      const incomplete = { ...pr(), body }
      expect(manualIdentityMatches(incomplete, incomplete)).toBe(false)
    }
    expect(manualIdentityMatches({ ...pr(), labels: [] }, { ...pr(), labels: [] })).toBe(false)
  })
  it('rejects changes to the reviewed head, base or contract', () => {
    for (const current of [
      { ...pr(), head: { sha: 'c'.repeat(40) } },
      { ...pr(), base: { ref: 'main', sha: 'c'.repeat(40) } },
      { ...pr(), base: { ref: 'stacked', sha: 'b'.repeat(40) } },
      { ...pr(), body: 'A different contract' }
    ])
      expect(manualIdentityMatches(pr(), current)).toBe(false)
  })
  it('rejects an armed or unknown merge state, a draft, and a closed PR', () => {
    for (const current of [
      { ...pr(), auto_merge: {} },
      { ...pr(), auto_merge: undefined },
      { ...pr(), draft: true },
      { ...pr(), draft: undefined },
      { ...pr(), state: 'closed' }
    ])
      expect(manualIdentityMatches(pr(), current)).toBe(false)
  })
})
