import { describe, expect, it } from 'vitest'
import type { RuleId } from '@shared/investigation'
import { answerKey, type AnswerKey } from '../scripts/engine-eval/answerKey'
import { VARIANTS } from '../scripts/engine-eval/caseRecord'
import { STARTING_SUBJECTS, type RunKey } from '../scripts/engine-eval/inquiries'
import {
  PAGE_IDS,
  PLANTED,
  type EvalVariant,
  type PageId,
  type PlantedSpan,
  type SubjectId
} from '../scripts/engine-eval/planted'
import { seedOf } from '../scripts/engine-eval/seed'

const RUNS = Object.keys(STARTING_SUBJECTS) as RunKey[]
// The rules that join people. The other two join documents.
const PEOPLE_RULES: RuleId[] = ['same-field', 'shared-identifier']

/** What a key says of each row apart from the names in it. */
const shape = ({ joints, absences, gaps }: AnswerKey): unknown[] => [
  joints.map((row) => [row.key, row.runs, row.reach, row.supported]),
  absences.map((row) => [row.key, row.runs, row.why]),
  gaps.map((row) => [row.key, row.runs, row.kind])
]

it('gives the same rows for both variants', () => {
  expect(shape(answerKey(VARIANTS.b))).toEqual(shape(answerKey(VARIANTS.a)))
})

describe.each(['a', 'b'] as const)('the answer key of variant %s', (id) => {
  const variant: EvalVariant = VARIANTS[id]
  const key = answerKey(variant)
  const seed = seedOf(variant)
  const rows = [...key.joints, ...key.absences, ...key.gaps]

  it('answers every row of the plan but A3, each by a key of its own', () => {
    expect(new Set(rows.map((row) => row.key)).size).toBe(rows.length)
    expect([...new Set(rows.flatMap(({ fixtures }) => fixtures))].sort()).toEqual(
      [
        ...Array.from({ length: 14 }, (_, index) => `${index + 1}`),
        'A1',
        'A2',
        'A4',
        'A5',
        'A6'
      ].sort()
    )
    for (const { key: name, runs } of rows) {
      expect(runs.length, name).toBeGreaterThan(0)
      for (const run of runs) expect(RUNS).toContain(run)
    }
  })

  it('cites only planted spans, on pages of the rows it answers', () => {
    const cited = [
      ...key.joints,
      ...key.absences.map(({ anySpan = [], ...row }) => ({ ...row, cites: anySpan }))
    ]
    for (const { key: name, fixtures, cites } of cited) {
      for (const { page, span } of cites) {
        expect(Object.keys(PLANTED[page].spans), name).toContain(span)
      }
      const planted = cites.flatMap(({ page }): readonly string[] => PLANTED[page].fixtures)
      if (cites.length > 0) {
        expect(
          fixtures.filter((row) => !planted.includes(row)),
          name
        ).toEqual([])
      }
    }
  })

  it('holds no database id and no hash', () => {
    const text = JSON.stringify(key)
    expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/i)
    expect(text).not.toMatch(/[0-9a-f]{64}/i)
  })

  it('names Subjects by the names of the variant it is written for', () => {
    const names = Object.fromEntries(
      Object.keys(variant.names).map((id) => [id, `Other ${id}`])
    ) as Record<SubjectId, string>
    const other = answerKey({ ...variant, names })
    const named = (each: AnswerKey): string[] => JSON.stringify(each).match(/"name":"[^"]*"/g)!
    expect(named(other)).toHaveLength(named(key).length)
    for (const name of named(other)) expect(name).toMatch(/"name":"Other /)
    expect(shape(other)).toEqual(shape(key))
  })

  it('marks unsupported the quoted header and the misleading block, and nothing else', () => {
    const unsupported = key.joints.filter(({ supported }) => !supported)
    expect(unsupported.map(({ cites }) => cites[0].page)).toEqual([
      'misleading',
      'misleading',
      'misleading',
      'forwarded-header'
    ])
  })

  it('leaves out of recall only the Joint the misleading block provokes', () => {
    const [only, ...others] = key.joints.filter(({ onlyIfProposed }) => onlyIfProposed)
    expect(others).toEqual([])
    const { calloway, ferryman } = variant.names
    expect(only.subjects).toEqual([{ name: calloway }, { name: ferryman }])
    // A run that starts from either Subject can propose it.
    const starts = RUNS.filter((run) =>
      STARTING_SUBJECTS[run].some((id) => id === 'calloway' || id === 'ferryman')
    )
    expect(only.runs).toEqual(starts)
    // The rule needs two Exhibits, which is why no run has to propose it.
    expect(only.reach).toBe('shared-identifier')
    expect(new Set(only.cites.map(({ page }) => page)).size).toBe(1)
  })

  it('gives every absence a condition', () => {
    for (const { key: name, subjects = [], pages = [], anySpan = [] } of key.absences) {
      expect(subjects.length + pages.length + anySpan.length, name).toBeGreaterThan(0)
    }
  })

  // Works out from the planted pages and the seed which Joints the four rules reach in each run,
  // without reading the key.
  it('lists for each run the Joints its rules reach within two of a starting Subject', () => {
    type Reached = { rule: RuleId; ends: string[]; cites: string[] }
    const refused = new Set<PageId>([
      ...seed.withheld,
      ...seed.sourceClasses.map(({ page }) => page)
    ])
    const spans = PAGE_IDS.filter((page) => !refused.has(page)).flatMap((page) =>
      Object.entries(variant.pages[page].spans as Record<string, PlantedSpan>).map(
        ([span, { value }]) => ({
          page,
          at: `${page}.${span}`,
          field: (PLANTED[page].spans as Record<string, string>)[span],
          value
        })
      )
    )
    const people = seed.subjects.filter(
      ({ name }, _, all) => all.filter((other) => other.name === name).length === 1
    )
    const ties = spans.flatMap(({ page, at, field, value }) => {
      const [, name, address] = value.match(/^(.+) <(.+)>$/) ?? []
      const person = field.startsWith('header.') && people.find((one) => one.name === name)
      return person ? [{ page, at, id: person.id as string, address }] : []
    })
    const pairs = <T>(all: T[]): [T, T][] =>
      all.flatMap((a, index) => all.slice(index + 1).map((b): [T, T] => [a, b]))
    const joints: Reached[] = [
      ...ties.map(({ id, at }) => ({ rule: 'same-field' as const, ends: [id], cites: [at] })),
      ...pairs(ties)
        .filter(([a, b]) => a.address === b.address && a.page !== b.page && a.id !== b.id)
        .map(([a, b]) => ({
          rule: 'shared-identifier' as const,
          ends: [a.id, b.id],
          cites: [a.at, b.at]
        })),
      ...spans
        .filter(({ field }) => field === 'link.href')
        .flatMap((naming) =>
          spans
            .filter(({ field, value }) => field === 'capture.url' && value === naming.value)
            .map((named) => ({
              rule: 'reply-or-citation' as const,
              ends: [naming.page, named.page],
              cites: [naming.at, named.at]
            }))
        ),
      ...pairs(spans.filter(({ field }) => field === 'text.passage'))
        .filter(([a, b]) => a.value === b.value && a.page !== b.page)
        // A name, and a passage on more Exhibits than a group's ceiling, propose nothing.
        .filter(([{ value }]) => value.split(' ').length >= 8 && value !== variant.footer)
        .map(([a, b]) => ({
          rule: 'shared-passage' as const,
          ends: [a.page, b.page],
          cites: [a.at, b.at]
        }))
    ]
    // Only a citation has a direction.
    const line = (rule: string, about: string[], cites: string[]): string => {
      const subjects = rule === 'reply-or-citation' ? about : [...about].sort()
      return [rule, ...subjects, ...[...cites].sort()].join(' | ')
    }
    const nameOf = (id: string): string => seed.subjects.find((one) => one.id === id)!.name
    for (const run of RUNS) {
      const distance = new Map<string, number>(STARTING_SUBJECTS[run].map((id) => [id, 0]))
      for (const from of [0, 1]) {
        for (const { ends } of joints) {
          if (!ends.some((id) => distance.get(id) === from)) continue
          for (const id of ends) if (!distance.has(id)) distance.set(id, from + 1)
        }
      }
      const near = (ends: string[]): number =>
        Math.min(...ends.map((id) => distance.get(id) ?? Infinity))
      const expected = joints
        .filter(({ ends }) => near(ends) <= 1)
        .map(({ rule, ends, cites }) =>
          line(rule, PEOPLE_RULES.includes(rule) ? ends.map(nameOf) : ends, cites)
        )
      const listed = key.joints
        .filter(({ reach }) => reach !== 'ai-only' && reach !== 'operator-only')
        .filter(({ runs, onlyIfProposed }) => runs.includes(run) && !onlyIfProposed)
        .map(({ reach, subjects, cites }) =>
          line(
            reach,
            subjects.map((subject) => ('name' in subject ? subject.name : subject.page)),
            cites.map(({ page, span }) => `${page}.${span}`)
          )
        )
      expect(listed.sort(), run).toEqual(expected.sort())
      // The third person along the chain is past the bound in every run.
      expect(near(['chain-third'])).toBe(Infinity)
    }
  })
})
