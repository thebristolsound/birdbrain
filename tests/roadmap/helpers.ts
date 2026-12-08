export type Issue = {
  number: number
  title: string
  url: string
  state: 'open' | 'closed'
  stateReason: string | null
  labels: string[]
  status: string | null
  createdAt: string
  updatedAt: string
  parent: number | null
  blockedBy: number
  subTotal: number
}

export type Pull = {
  number: number
  title: string
  url: string
  draft: boolean
  updatedAt: string
  labels: string[]
  closes: number[]
}

export type Snapshot = {
  repo: string
  root: Issue
  issues: Issue[]
  children: Record<number, Issue[]>
  pulls: Pull[]
}

export const NOW = Date.parse('2026-12-06T12:00:00.000Z')
const REPO = 'acme/widgets'

export const issue = (number: number, over: Partial<Issue> = {}): Issue => ({
  number,
  title: `Issue ${number}`,
  url: `https://github.com/${REPO}/issues/${number}`,
  state: 'open',
  stateReason: null,
  labels: [],
  status: 'Backlog',
  createdAt: '2026-12-05T12:00:00.000Z',
  updatedAt: '2026-12-05T12:00:00.000Z',
  parent: null,
  blockedBy: 0,
  subTotal: 0,
  ...over
})

export const pull = (number: number, over: Partial<Pull> = {}): Pull => ({
  number,
  title: `Pull ${number}`,
  url: `https://github.com/${REPO}/pull/${number}`,
  draft: false,
  updatedAt: '2026-12-05T12:00:00.000Z',
  labels: [],
  closes: [],
  ...over
})

// A snapshot from a tree written parent to children. Open issues outside the tree go
// in `loose`. The open issue list is derived, the way GitHub would return it.
export const snapshotOf = ({
  root,
  children,
  loose = [],
  pulls = []
}: {
  root: Issue
  children: Record<number, Issue[]>
  loose?: Issue[]
  pulls?: Pull[]
}): Snapshot => {
  const listed = Object.values(children).flat()
  return {
    repo: REPO,
    root,
    issues: [root, ...listed, ...loose].filter((entry) => entry.state === 'open'),
    children,
    pulls
  }
}

export const ROOT = issue(1, { title: 'Delivery roadmap', labels: ['roadmap:root'], subTotal: 2 })
export const programme = (number: number, over: Partial<Issue> = {}) =>
  issue(number, { title: `Programme ${number}`, labels: ['roadmap:programme'], ...over })
export const lane = (number: number, over: Partial<Issue> = {}) =>
  issue(number, { title: `Lane ${number}`, labels: ['roadmap:lane'], ...over })
