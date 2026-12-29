import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { HUE_ON_IMAGE, hueFor, nextFreeHue, pinColorFor, type RosterHue } from '@shared/memberHues'
import type { CaseMember } from '@shared/types'

const css = readFileSync(join(process.cwd(), 'src/renderer/styles/globals.css'), 'utf-8')
const light = css.split('@theme {')[1]?.split('}')[0] ?? ''

function lightToken(name: string): string | undefined {
  return new RegExp(`--color-${name}:\\s*(#[0-9a-fA-F]{6});`).exec(light)?.[1].toLowerCase()
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((start) => {
    const c = parseInt(hex.slice(start, start + 2), 16) / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

const onWhite = (hex: string) => (1.05 / (luminance(hex) + 0.05)).toFixed(2)

const person = (installationId: string, addedAtIndex: number): CaseMember => ({
  caseId: 'case-1',
  installationId,
  publicKeyPem: `key-${installationId}`,
  memberCode: installationId,
  operatorName: installationId,
  nodeId: `node-${installationId}`,
  role: addedAtIndex === 0 ? 'owner' : 'member',
  addedAtIndex,
  revokedAtIndex: null
})

// The Owner `O`, then the first `count` members in the order they joined.
const MEMBERS = ['A', 'B', 'C', 'D', 'E', 'F']
const rosterOf = (count: number) => ['O', ...MEMBERS.slice(0, count)].map(person)
// The hue of each member's place in that order.
const RANK_HUES = [1, 2, 3, 4, 1, 2]

describe('the hue of each person in a Shared Case', () => {
  it.each([1, 2, 3, 4])(
    'differs for everyone on every copy, with the Owner and %i other members',
    (count) => {
      const ids = rosterOf(count).map((m) => m.installationId)
      for (const viewer of ids) {
        const hues = ids.map((id) => hueFor(rosterOf(count), viewer, id))
        expect(new Set(hues).size, `on the copy of ${viewer}: ${hues.join(', ')}`).toBe(count + 1)
      }
    }
  )

  it.each([
    ['A', 1],
    ['B', 2],
    ['C', 3],
    ['D', 4]
  ] as const)('on the copy of %s the Owner is hue %i, whoever joins or leaves', (viewer, hue) => {
    const joined = MEMBERS.indexOf(viewer) + 1
    for (let count = joined; count <= MEMBERS.length; count++) {
      const roster = rosterOf(count)
      expect(hueFor(roster, viewer, 'O'), `${count} members`).toBe(hue)
      for (const revoked of MEMBERS.slice(0, count)) {
        const after = roster.map((m) =>
          m.installationId === revoked ? { ...m, revokedAtIndex: 50 } : m
        )
        expect(hueFor(after, viewer, 'O'), `${count} members, ${revoked} revoked`).toBe(hue)
      }
    }
  })

  it.each([1, 2, 3, 4, 5, 6])(
    'follows the order they joined for %i members, on every copy',
    (count) => {
      const members = MEMBERS.slice(0, count)
      for (const viewer of ['O', ...members]) {
        expect(
          members.map((id) => hueFor(rosterOf(count), viewer, id)),
          `on the copy of ${viewer}`
        ).toEqual(members.map((id, i) => (id === viewer ? 'accent' : RANK_HUES[i])))
      }
      expect(hueFor(rosterOf(count), 'O', 'O')).toBe('accent')
    }
  )

  it.each([5, 6])('repeats a hue for the Owner with %i other members', (count) => {
    expect(MEMBERS.slice(0, count).map((viewer) => hueFor(rosterOf(count), viewer, 'O'))).toEqual(
      RANK_HUES.slice(0, count)
    )
  })

  it('is the slot after the last member for anyone without a place on the roster', () => {
    const roster = rosterOf(3)
    expect(hueFor(roster, 'B', 'off-roster')).toBe(4)
    expect(nextFreeHue(roster)).toBe(4)
    // The Owner, to a viewer who has no place either.
    expect(hueFor(roster, '', 'O')).toBe(4)
    expect(hueFor(roster, 'off-roster', 'O')).toBe(4)
  })
})

describe('member hues on an image', () => {
  it.each([
    ['accent', 'accent'],
    [1, 'member-1'],
    [2, 'member-2'],
    [3, 'member-3'],
    [4, 'member-4']
  ] as [RosterHue, string][])('hue %s is the light-theme --color-%s', (hue, token) => {
    expect(lightToken(token)).toBeDefined()
    expect(HUE_ON_IMAGE[hue]).toBe(lightToken(token))
  })

  // White on each: the pin's number. The accent is this installation's pins.
  it.each([
    ['accent', '6.92'],
    [1, '4.10'],
    [2, '5.02'],
    [3, '5.48'],
    [4, '6.29']
  ] as [RosterHue, string][])('a white number on hue %s measures %s to 1', (hue, ratio) => {
    expect(onWhite(HUE_ON_IMAGE[hue])).toBe(ratio)
  })

  it("draws a layer with no hue in this installation's accent", () => {
    expect(pinColorFor(undefined)).toBe(HUE_ON_IMAGE.accent)
    expect(pinColorFor(3)).toBe(HUE_ON_IMAGE[3])
  })
})
