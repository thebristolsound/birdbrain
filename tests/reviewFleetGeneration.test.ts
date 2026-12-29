import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  reviewIdentity,
  newGeneration,
  generationUrl,
  generationVerdict,
  generationRulings,
  canonicalDescription,
  operationalRecord
  // @ts-expect-error - workflow script has no declarations
} from '../.github/scripts/review-fleet/generation.mjs'
import {
  renderState,
  relayBody,
  relayFor,
  codexFindings,
  CODEX
  // @ts-expect-error - workflow script has no declarations
} from '../.github/scripts/review-fleet/fleet.mjs'

const repo = 'owner/repo'
const head = 'a'.repeat(40)
const pr = {
  number: 7,
  title: 'Fix a defect',
  body: 'Closes #1\n\nPreserve the contract.',
  head: { sha: head },
  base: { ref: 'main', sha: 'b'.repeat(40) }
}
const source = { title: 'A contract', body: 'Required behavior', comments: 1 }
const comment = { id: 1, user: { login: 'owner' }, body: 'Trusted requirement' }
const identity = (
  over: { body?: string; title?: string; base?: typeof pr.base } = {},
  comments = [comment],
  contract = source
) =>
  reviewIdentity({ ...pr, ...over }, repo, {
    trusted: ['owner', 'machine'],
    read: () => contract,
    list: () => comments
  })
const review = () =>
  newGeneration(identity(), {
    runId: '123',
    runAttempt: 1,
    runUrl: `https://github.com/${repo}/actions/runs/123`
  })
const carrier = (value = review(), id = 10) => ({
  id,
  user: { login: 'machine' },
  body: renderState(
    { v: 1, sha: head, startedAt: '2026-12-02T00:00:00Z', review: value },
    { status: 'success', description: 'checked' }
  )
})

describe('review generation at merge authorization', () => {
  it('rejects a changed description or source before any replacement status exists', () => {
    const saved = review(),
      record = carrier(saved)
    const status = {
      creator: { login: 'machine' },
      state: 'success',
      target_url: generationUrl(saved, 10)
    }
    expect(generationVerdict(status, [record], 'machine', identity())).toBe('success')
    expect(
      generationVerdict(status, [record], 'machine', identity({ body: pr.body + '\nNew claim.' }))
    ).toBe('stale')
    expect(
      generationVerdict(
        status,
        [record],
        'machine',
        identity({}, [comment], { ...source, body: 'Changed requirement' })
      )
    ).toBe('stale')
    expect(
      generationVerdict(
        status,
        [record],
        'machine',
        identity({ base: { ...pr.base, sha: 'c'.repeat(40) } })
      )
    ).toBe('stale')
  })
  it('rejects missing, forged and obsolete carriers, even for an otherwise identical generation', () => {
    const saved = review(),
      record = carrier(saved)
    const status = {
      creator: { login: 'machine' },
      state: 'success',
      target_url: generationUrl(saved, 10)
    }
    expect(generationVerdict(status, [], 'machine', identity())).toBe('stale')
    expect(
      generationVerdict(
        { ...status, target_url: 'https://example.invalid/' },
        [record],
        'machine',
        identity()
      )
    ).toBe('stale')
    expect(
      generationVerdict(status, [{ ...record, user: { login: 'outsider' } }], 'machine', identity())
    ).toBe('stale')
    expect(generationVerdict(status, [record, carrier(review(), 11)], 'machine', identity())).toBe(
      'stale'
    )
    expect(
      generationVerdict(
        status,
        [{ ...record, body: record.body.replace('fleet: success', 'fleet: pending') }],
        'machine',
        identity()
      )
    ).toBe('stale')
  })
  it('ignores outsider comments and complete operational records but retains unknown machine text', () => {
    const initial = identity()
    const outsider = { id: 2, user: { login: 'outside' }, body: 'Untrusted text' }
    const release = { id: 3, user: { login: 'machine' }, body: 'Cycle release: PR #7' }
    const claim = {
      id: 4,
      user: { login: 'machine' },
      body: 'Cycle claim: PR #7\nreview\n<!-- dispatch run: 123 -->'
    }
    expect(identity({}, [comment, outsider, release, claim], { ...source, comments: 4 })).toEqual(
      initial
    )
    expect(
      identity({}, [comment, { ...release, body: release.body + '\nNew contract.' }])
    ).not.toEqual(initial)
    expect(identity({}, [{ ...comment, body: 'Changed trusted requirement' }])).not.toEqual(initial)
  })
  it('never suppresses a directly referenced operational comment', () => {
    const direct = {
      ...pr,
      body: 'Read https://github.com/owner/repo/issues/1#issuecomment-12345678'
    }
    const read = (body: string) =>
      reviewIdentity(direct, repo, {
        trusted: ['owner', 'machine'],
        read: () => ({ body }),
        list: () => []
      })
    expect(read('Cycle release: PR #7')).not.toEqual(read('Cycle release: PR #8'))
  })
})

describe('generation-bound Codex responses', () => {
  it('accepts the live bot sentence format only when it carries one exact generation', () => {
    const current = review(),
      old = review()
    const answer = `F1: CONFIRMED. Review generation: ${current.generation}. The reserved name is returned.`
    expect(generationRulings([answer], current.generation)).toEqual([answer])
    expect(generationRulings([answer], old.generation)).toEqual([])
    for (const ambiguous of [
      answer + ` Review generation: ${old.generation}`,
      answer + ` Review generation: ${current.generation}`,
      answer + ' Review generation: unknown',
      answer.replace(current.generation, current.generation + '-extra'),
      answer.replace(current.generation, current.generation + 'a')
    ])
      expect(generationRulings([ambiguous], current.generation)).toEqual([])
  })

  it('leaves a late reused F1 undecided unless the response names this exact generation', () => {
    const old = review(),
      current = review()
    const delayed = `Review generation: ${old.generation}\nF1: REFUTED`
    expect(generationRulings([delayed], current.generation)).toEqual([])
    const answer = `Review generation: ${current.generation}\nF1: CONFIRMED`
    expect(generationRulings([delayed, answer], current.generation)).toEqual([answer])
    expect(generationRulings([delayed + '\n' + answer], current.generation)).toEqual([])
    expect(relayBody({ review: current }, head)).toContain(
      `Review generation: ${current.generation}`
    )
    const relays = [
      {
        id: 1,
        user: { login: 'owner' },
        created_at: '2026-12-02',
        body: relayBody({ review: old }, head)
      }
    ]
    expect(relayFor(relays, 'owner', head, current.generation)).toBeNull()
  })
  it('does not recycle Codex findings created before the new request', () => {
    const findings = [
      {
        id: 1,
        user: { login: CODEX },
        commit_id: head,
        created_at: '2026-12-01',
        body: 'Old finding'
      },
      {
        id: 2,
        user: { login: CODEX },
        commit_id: head,
        created_at: '2026-12-03',
        body: 'Fresh finding'
      }
    ]
    expect(
      codexFindings(findings, head, '2026-12-02').map((row: { id: number }) => row.id)
    ).toEqual([2])
  })
})

describe('routine description edits', () => {
  const fixture = readFileSync(
    '.claude/skills/post-pr-body/scripts/fixtures/pass-no-evidence-section.md',
    'utf8'
  )
  it('exempts valid history attribution while malformed counts and new sources change identity', () => {
    const original = { ...pr, body: fixture }
    const changed = {
      ...original,
      body: fixture.replace(
        'No review findings yet.',
        '1 taken, 0 not taken.\n\n<details>\n<summary>Each review finding and what happened to it</summary>\n\n- Taken: Codex, P2: the description had a typo. Fixed in the description.\n\n</details>'
      )
    }
    expect(canonicalDescription(changed)).toBe(canonicalDescription(original))
    expect(
      canonicalDescription({ ...changed, body: changed.body.replace('1 taken', '2 taken') })
    ).not.toBe(canonicalDescription(original))
    expect(
      canonicalDescription({
        ...changed,
        body: changed.body.replace('a typo', 'a link https://github.com/owner/repo/issues/2')
      })
    ).not.toBe(canonicalDescription(original))
  })
  it('requires fixing commits to exist in the reviewed commit list', () => {
    const body = fixture.replace(
      'No review findings yet.',
      '1 taken, 0 not taken.\n\n<details>\n<summary>Each review finding and what happened to it</summary>\n\n- Taken: Codex, P2: the code had a typo. Fixed in `aaaaaaa`.\n\n</details>'
    )
    expect(canonicalDescription({ ...pr, body }, { commits: [head] })).toBe(
      canonicalDescription({ ...pr, body: fixture })
    )
    expect(canonicalDescription({ ...pr, body })).not.toBe(
      canonicalDescription({ ...pr, body: fixture })
    )
  })
  it('does not classify an arbitrary machine paragraph as an operational record', () => {
    expect(operationalRecord('Cycle release: PR #7\nActually change the contract.')).toBe(false)
    expect(operationalRecord('Friction notes: changed requirement')).toBe(false)
  })
  it.each([
    [
      'the one-line disclosure',
      '> <sub>**Written by a-model via A Harness on behalf of Matt.**</sub>'
    ],
    ['the older two-line alert', '> [!NOTE]\n> Written by a-model via A Harness on behalf of Matt.']
  ])('reads an operational record under %s', (_, disclosure) => {
    expect(operationalRecord(`${disclosure}\n\nCycle release: PR #7`)).toBe(true)
    expect(operationalRecord(`${disclosure}\n\nChange the contract.`)).toBe(false)
  })
  it('exempts only attachment replacements backed by a trusted upload for this head', () => {
    const asset = (n: number) =>
      `https://github.com/user-attachments/assets/${String(n).repeat(8)}-aaaa-aaaa-aaaa-aaaaaaaaaaaa`
    const rows = (a: number, b: number) =>
      `- Before, Signals detail rail: ![before](${asset(a)})\n- After, Signals detail rail: ![after](${asset(b)})`
    const upload = (a: number, b: number, sha = head) => ({
      body: `Taken at ${sha}.\n\n<details>\n<summary>Screenshots</summary>\n\n${rows(a, b)}\n\n</details>`
    })
    const original = {
      ...pr,
      body: fixture.replace(
        /- Before, Signals detail rail:[^\n]+\n- After, Signals detail rail:[^\n]+/,
        rows(1, 2)
      )
    }
    const replaced = {
      ...original,
      body: original.body.replace(asset(1), asset(3)).replace(asset(2), asset(4))
    }
    const options = { uploads: [upload(1, 2), upload(3, 4)] }
    expect(canonicalDescription(original, options)).toBe(canonicalDescription(replaced, options))
    expect(canonicalDescription(replaced, { uploads: [upload(3, 4, 'c'.repeat(40))] })).not.toBe(
      canonicalDescription(original, options)
    )
    expect(
      canonicalDescription(
        { ...replaced, body: replaced.body.replaceAll('Signals detail rail', 'New claim') },
        options
      )
    ).not.toBe(canonicalDescription(original, options))
    const base = identity()
    expect(identity({}, [comment, { id: 2, user: { login: 'machine' }, ...upload(1, 2) }])).toEqual(
      base
    )
  })
  it('excludes a complete authenticated friction note but retains a malformed one', () => {
    const body =
      'Friction notes: one note\n\n1. A repeated read cost time.\n\n<details>\n<summary>Each note in full</summary>\n\n| # | from | kind | anchor | cost | fix |\n| --- | --- | --- | --- | --- | --- |\n| 1 | repo | friction | source.ts | time | add pointer |\n\n</details>\n\n<details>\n<summary>Where these came from</summary>\n\nRun: https://github.com/owner/repo/actions/runs/123\nCommit: ' +
      head +
      '\nDate: 2026-12-02\n\n</details>'
    expect(operationalRecord(body)).toBe(true)
    expect(identity({}, [comment, { id: 2, user: { login: 'machine' }, body }])).toEqual(identity())
    expect(operationalRecord(body.replace('Commit: ' + head, 'Commit: unknown'))).toBe(false)
  })
})
