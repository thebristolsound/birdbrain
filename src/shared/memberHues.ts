import type { CaseMember } from '@shared/types'

// The member hue rule, here so the main process draws a member's pins in the
// report by the rule the Members screen uses (#2542).

// This installation is always the accent; every other member who is not the
// Owner takes the hue of its rank in the Owner's `member-add` order, revoked
// members included so nobody's hue moves when one is revoked (assessment
// item 20). `faint` is the chip of a revoked row and of the ledger's Timeline
// toggle.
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
  const rankOf = (id: string) => ranked.findIndex((m) => m.installationId === id) + 1
  const rank = rankOf(installationId)
  if (rank > 0) return rankHue(rank)
  // The Owner has no rank of its own. On a member's copy it takes the hue of
  // the viewer's rank, which is free there because the viewer is the accent.
  // Past five people the hues repeat (#2375).
  const isOwner = members.some((m) => m.role === 'owner' && m.installationId === installationId)
  const viewerRank = rankOf(selfInstallationId)
  if (isOwner && viewerRank > 0) return rankHue(viewerRank)
  // An installation off the roster takes the slot after the last member, as a
  // pending join does.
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
