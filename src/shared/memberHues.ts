import type { CaseMember } from '@shared/types'

// The member hue rule, here so the main process draws a member's pins in the
// report by the rule the Members screen uses (#2542).

// This installation is always the accent; every other member takes the hue
// of its rank in the Owner's `member-add` order, revoked members included so
// nobody's hue moves when one is revoked (assessment item 20). `faint` is the
// chip of a revoked row and of the ledger's Timeline toggle.
export type MemberHue = 'accent' | 'faint' | 1 | 2 | 3 | 4

// The hues hueFor gives: every one but `faint`.
export type RosterHue = Exclude<MemberHue, 'faint'>

const HUE_COUNT = 4

function rankHue(rank: number): RosterHue {
  return (((rank - 1) % HUE_COUNT) + 1) as 1 | 2 | 3 | 4
}

function nonOwnersByAddition(members: readonly CaseMember[]): CaseMember[] {
  return members.filter((m) => m.role !== 'owner').sort((a, b) => a.addedAtIndex - b.addedAtIndex)
}

export function hueFor(
  members: readonly CaseMember[],
  selfInstallationId: string,
  installationId: string
): RosterHue {
  if (installationId === selfInstallationId) return 'accent'
  const ranked = nonOwnersByAddition(members)
  const rank = ranked.findIndex((m) => m.installationId === installationId)
  if (rank >= 0) return rankHue(rank + 1)
  // The Owner seen from a member's replica has no rank of its own (the mock
  // draws the Owner's view only): it takes the slot after the last member.
  // An installation off the roster takes the same slot, as a pending join
  // does.
  return rankHue(ranked.length + 1)
}

// The hue the next approved member takes: what a pending join's `JO?` chip
// shows.
export function nextFreeHue(members: readonly CaseMember[]): RosterHue {
  return rankHue(nonOwnersByAddition(members).length + 1)
}

// The light-theme values of --color-accent and --color-member-1 to -4 in
// globals.css, which the main process cannot read. A color drawn on a
// screenshot keeps its light-theme value in both themes, because the
// screenshot does not change with the theme.
export const HUE_ON_IMAGE: Record<RosterHue, string> = {
  accent: '#4346d1',
  1: '#0284c7',
  2: '#b45309',
  3: '#047857',
  4: '#be123c'
}

// The color of a layer's pins, from its `authorHue` (see CaptureAnnotations).
export function pinColorFor(authorHue: RosterHue | undefined): string {
  return HUE_ON_IMAGE[authorHue ?? 'accent']
}
