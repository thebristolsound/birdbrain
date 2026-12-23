import { describe, expect, it } from 'vitest'
import {
  breakGlassAuthorized,
  closedIssues,
  credentialFiles,
  decide,
  approvalStamp,
  effectiveReview,
  fleetCovers,
  fleetVerdict,
  maintainerOf,
  trustedPrepass
  // @ts-expect-error - workflow script with no type declarations; the tsconfigs exclude .github/
} from '../.github/scripts/merge/gate.mjs'
// @ts-expect-error - workflow script with no type declarations; the tsconfigs exclude .github/
import { BREAK_GLASS_DESCRIPTION } from '../.github/scripts/review-fleet/fleet.mjs'

const HEAD = 'a'.repeat(40)
const base = {
  headSha: HEAD,
  author: 'birdbrain-agent',
  machine: 'birdbrain-agent',
  files: [] as string[],
  labels: [] as string[],
  maintainer: 'owner',
  prepass: 'absent',
  reviews: [] as Array<{ state: string; user: string; commit: string }>,
  approvalStamp: 'absent',
  autoMerge: false,
  secondFamily: { reviewed: true, open: 0, unlocated: false, localBlocker: false }
}

describe('merge-gate decide', () => {
  it('requires auto-merge to be known off on fleet-labelled PRs even while the fleet is disabled', () => {
    for (const autoMerge of [true, null, undefined]) {
      const verdict = decide({ ...base, labels: ['review:fleet'], autoMerge, fleetRequired: false })
      expect(verdict.pass).toBe(false)
      expect(verdict.reasons).toContain(
        'fleet review requires auto-merge off and a fresh maintainer merge action'
      )
    }
    expect(decide({ ...base, labels: ['review:fleet'], fleetRequired: false }).pass).toBe(true)
  })

  it('passes a PR with no agent label', () => {
    expect(decide(base).pass).toBe(true)
  })

  it('blocks an agent PR until a trusted pre-pass succeeds at head', () => {
    for (const label of ['agent-pr', 'agent-authored']) {
      expect(decide({ ...base, labels: [label], prepass: 'pending' }).pass).toBe(false)
      expect(decide({ ...base, labels: [label], prepass: 'success' }).pass).toBe(true)
    }
  })

  it("skips the pre-pass on an agent PR opened under the maintainer's account", () => {
    expect(decide({ ...base, author: 'owner', labels: ['agent-authored'] }).pass).toBe(true)
  })

  it('reads the evidence-affecting label as no gate of its own', () => {
    expect(decide({ ...base, labels: ['evidence-affecting'] }).pass).toBe(true)
  })
})

describe('merge-gate on changes that reach the release credentials', () => {
  const approve = [{ state: 'APPROVED', user: 'owner', commit: HEAD }]

  it('names every workflow and every release script, and nothing else', () => {
    expect(
      credentialFiles([
        '.github/workflows/release.yml',
        '.github/workflows/new.yml',
        '.github/scripts/release/publish.sh',
        '.github/scripts/dispatch/run.sh',
        'src/main/index.ts',
        'docs/.github/workflows/x.yml'
      ])
    ).toEqual([
      '.github/workflows/release.yml',
      '.github/workflows/new.yml',
      '.github/scripts/release/publish.sh'
    ])
  })

  it('blocks such a PR from anyone but the maintainer until the maintainer signs off at head', () => {
    for (const author of ['birdbrain-agent', 'dependabot[bot]', 'someone']) {
      const files = ['.github/scripts/release/publish.sh']
      const blocked = decide({ ...base, author, files })
      expect(blocked.pass).toBe(false)
      expect(blocked.credential).toBe(true)
      expect(blocked.reasons[0]).toContain('.github/scripts/release/publish.sh')
      expect(blocked.reasons[0]).toContain('no sign-off at head')
      expect(decide({ ...base, author, files, reviews: approve }).pass).toBe(true)
      const stale = [{ ...approve[0], commit: 'b'.repeat(40) }]
      expect(decide({ ...base, author, files, reviews: stale }).pass).toBe(false)
    }
  })

  it('rejects an approval from someone else', () => {
    const files = ['.github/workflows/ci.yml']
    const other = [{ state: 'APPROVED', user: 'someone', commit: HEAD }]
    expect(decide({ ...base, files, reviews: other }).pass).toBe(false)
  })

  it('lets a later change request withdraw an approval on the same commit', () => {
    const files = ['.github/workflows/ci.yml']
    const reviews = [
      ...approve,
      { state: 'COMMENTED', user: 'owner', commit: HEAD },
      { state: 'CHANGES_REQUESTED', user: 'owner', commit: HEAD }
    ]
    expect(decide({ ...base, files, reviews }).pass).toBe(false)
  })

  it('needs both a pre-pass and a sign-off on such an agent PR', () => {
    const files = ['.github/workflows/ci.yml']
    const labels = ['agent-pr', 'approved']
    const verdict = decide({ ...base, files, labels, approvalStamp: 'success', prepass: 'failure' })
    expect(verdict.pass).toBe(false)
    expect(verdict.reasons).toHaveLength(1)
    expect(
      decide({ ...base, files, labels, approvalStamp: 'success', prepass: 'success' }).pass
    ).toBe(true)
  })

  it('accepts the stamped approved label as the sign-off', () => {
    const files = ['.github/workflows/ci.yml']
    const labels = ['approved']
    expect(decide({ ...base, files, labels, approvalStamp: 'success' }).pass).toBe(true)
    expect(decide({ ...base, files, labels, approvalStamp: 'absent' }).pass).toBe(false)
  })

  it("passes such a PR opened under the maintainer's account", () => {
    const files = ['.github/workflows/release.yml']
    expect(decide({ ...base, author: 'owner', files }).pass).toBe(true)
  })
})

describe('merge-gate facts', () => {
  it('reads closed issues from a Closes first line only', () => {
    expect(closedIssues('Closes #12, #34\n\n## Summary')).toEqual([12, 34])
    expect(closedIssues('No issue: follow-up to #12')).toEqual([])
    expect(closedIssues(null)).toEqual([])
  })

  it('reads the maintainer from the CODEOWNERS star line', () => {
    expect(maintainerOf('# owners\n* @owner\n')).toBe('owner')
    expect(maintainerOf('docs/ @someone\n')).toBeNull()
  })

  it('takes the newest pre-pass from a trusted account', () => {
    const statuses = [
      { context: 'agent/pre-pass', state: 'success', creator: { login: 'github-actions[bot]' } },
      { context: 'agent/pre-pass', state: 'failure', creator: { login: 'birdbrain-agent' } },
      { context: 'agent/pre-pass', state: 'success', creator: { login: 'owner' } }
    ]
    expect(trustedPrepass(statuses, ['owner', 'birdbrain-agent'])).toBe('failure')
    expect(trustedPrepass([], ['owner'])).toBe('absent')
  })

  it('reads the sign-off stamp only from the workflow token', () => {
    const stamp = (state: string, login: string) => ({
      context: 'merge/approved',
      state,
      creator: { login }
    })
    expect(approvalStamp([stamp('success', 'github-actions[bot]')])).toBe('success')
    expect(approvalStamp([stamp('success', 'owner')])).toBe('absent')
    expect(approvalStamp([])).toBe('absent')
  })

  it("reads the maintainer's newest decisive review", () => {
    const reviews = [
      { state: 'CHANGES_REQUESTED', user: 'owner', commit: HEAD },
      { state: 'APPROVED', user: 'owner', commit: HEAD },
      { state: 'COMMENTED', user: 'owner', commit: HEAD },
      { state: 'CHANGES_REQUESTED', user: 'someone', commit: HEAD }
    ]
    expect(effectiveReview(reviews, 'owner')?.state).toBe('APPROVED')
    expect(effectiveReview([], 'owner')).toBeNull()
  })
})

describe('merge-gate review fleet (ADR-0057)', () => {
  const covered = {
    ...base,
    author: 'owner',
    fleetRequired: true,
    fleet: 'absent',
    breakGlass: false
  }

  it('blocks a covered PR until review/fleet succeeds at head', () => {
    for (const fleet of ['absent', 'pending', 'failure', 'error']) {
      const v = decide({ ...covered, fleet })
      expect(v.pass).toBe(false)
      expect(v.reasons.join(' ')).toContain(`review/fleet is ${fleet}`)
    }
    expect(decide({ ...covered, fleet: 'success' }).pass).toBe(true)
  })

  it('lets break-glass stand in for the fleet and the second-family review, and nothing else', () => {
    const secondFamily = { reviewed: false, detail: 'Codex has not read it' }
    expect(decide({ ...covered, fleet: 'success', secondFamily }).pass).toBe(false)
    expect(decide({ ...covered, secondFamily, breakGlass: true }).pass).toBe(true)
    expect(decide({ ...covered, breakGlass: true }).pass).toBe(true)
    const files = ['.github/workflows/ci.yml']
    const credential = { ...covered, author: 'someone', breakGlass: true, files }
    expect(decide(credential).pass).toBe(false)
  })

  it('does not require the fleet on a PR it does not cover', () => {
    expect(decide({ ...covered, fleetRequired: false }).pass).toBe(true)
  })

  it('covers same-repository PRs by the maintainer or the machine while enabled', () => {
    const who = {
      enabled: true,
      maintainer: 'owner',
      machine: 'bot',
      sameRepo: true,
      labels: ['review:fleet']
    }
    expect(fleetCovers({ ...who, author: 'owner' })).toBe(true)
    expect(fleetCovers({ ...who, author: 'bot' })).toBe(true)
    expect(fleetCovers({ ...who, author: 'dependabot[bot]' })).toBe(false)
    expect(fleetCovers({ ...who, author: 'owner', sameRepo: false })).toBe(false)
    expect(fleetCovers({ ...who, author: 'owner', enabled: false })).toBe(false)
  })

  it('covers a PR only while it carries the review:fleet label', () => {
    const who = { enabled: true, maintainer: 'owner', machine: 'bot', sameRepo: true }
    expect(fleetCovers({ ...who, author: 'owner', labels: [] })).toBe(false)
    expect(fleetCovers({ ...who, author: 'bot', labels: ['review:requested'] })).toBe(false)
    expect(fleetCovers({ ...who, author: 'owner', labels: ['merge', 'review:fleet'] })).toBe(true)
  })

  it("reads only the machine account's newest review/fleet status", () => {
    const statuses = [
      { context: 'review/fleet', state: 'success', creator: { login: 'intruder' } },
      { context: 'review/fleet', state: 'failure', creator: { login: 'bot' } },
      { context: 'review/fleet', state: 'success', creator: { login: 'bot' } }
    ]
    expect(fleetVerdict(statuses, 'bot')).toBe('failure')
    expect(fleetVerdict([], 'bot')).toBe('absent')
  })

  it("reads the fleet's break-glass success as an override, not a review", () => {
    const override = [
      {
        context: 'review/fleet',
        state: 'success',
        description: BREAK_GLASS_DESCRIPTION,
        creator: { login: 'bot' }
      }
    ]
    expect(fleetVerdict(override, 'bot')).toBe('override')
  })
})

describe('dedicated override stamp', () => {
  const stamp = {
    context: 'merge/break-glass',
    description: `Review override by owner on ${HEAD}`,
    state: 'success',
    creator: { login: 'github-actions[bot]' }
  }
  it('requires the live label, maintainer actor and latest trusted success', () => {
    const authorized = (labels: string[], statuses: unknown[], actor = 'owner') =>
      breakGlassAuthorized(labels, statuses, actor, 'owner', HEAD)
    expect(authorized(['break-glass'], [stamp])).toBe(true)
    expect(authorized([], [stamp])).toBe(false)
    expect(authorized(['break-glass'], [stamp], 'other')).toBe(false)
    expect(authorized(['break-glass'], [{ ...stamp, state: 'failure' }, stamp])).toBe(false)
  })
})
