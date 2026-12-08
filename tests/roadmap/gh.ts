// A stand-in for `gh api` (scripts/repo-health/lib/gh.mjs): answers a read from
// fixtures keyed by endpoint, throws on a read it has no answer for, and records each
// write with the payload it was sent.

export type Write = { method: string; endpoint: string; payload: Record<string, unknown> }

export type FakeGh = ((args: string[], input?: string) => unknown) & {
  calls: string[]
  writes: Write[]
  graphqlArgs: string[][]
}

const VALUE_FLAGS = ['-X', '-f', '--input']

export const fakeGh = (fixtures: Record<string, unknown>): FakeGh => {
  const graphql = [...((fixtures.graphql as unknown[] | undefined) ?? [])]
  const gh = ((args: string[], input?: string) => {
    let method = 'GET'
    let endpoint = ''
    for (let index = 0; index < args.length; index++) {
      if (args[index] === '-X') method = args[index + 1]
      if (VALUE_FLAGS.includes(args[index])) index++
      else if (!args[index].startsWith('-') && endpoint === '') endpoint = args[index]
    }
    if (method !== 'GET') {
      gh.writes.push({ method, endpoint, payload: JSON.parse(input ?? 'null') })
      return {}
    }
    gh.calls.push(endpoint)
    if (endpoint === 'graphql') {
      gh.graphqlArgs.push(args)
      if (graphql.length === 0) throw new Error('gh api graphql failed (exit 1): no fixture')
      return graphql.shift()
    }
    if (!(endpoint in fixtures)) throw new Error(`gh api ${endpoint} failed (exit 1): Not Found`)
    return fixtures[endpoint]
  }) as FakeGh
  gh.calls = []
  gh.writes = []
  gh.graphqlArgs = []
  return gh
}

type RawOptions = {
  labels?: { name: string }[]
  state?: 'open' | 'closed'
  status?: string | null
  parent?: number | null
  blockedBy?: number
  subs?: number
  repo?: string | null
}

// One issue as the REST API returns it, with only the fields the reader uses.
export const rawIssue = (
  number: number,
  {
    labels = [],
    state = 'open',
    status = 'Backlog',
    parent = null,
    blockedBy = 0,
    subs = 0,
    repo = 'acme/widgets'
  }: RawOptions = {}
) => ({
  number,
  ...(repo === null ? {} : { repository_url: `https://api.github.com/repos/${repo}` }),
  title: `Issue ${number}`,
  html_url: `https://github.com/${repo ?? 'acme/widgets'}/issues/${number}`,
  state,
  state_reason: state === 'closed' ? 'completed' : null,
  labels,
  status: status === null ? null : { id: 1, name: status, category: 'x' },
  created_at: '2026-12-05T12:00:00Z',
  updated_at: '2026-12-05T12:00:00Z',
  parent_issue_url:
    parent === null ? null : `https://api.github.com/repos/acme/widgets/issues/${parent}`,
  issue_dependencies_summary: { blocked_by: blockedBy, total_blocked_by: blockedBy },
  sub_issues_summary: { total: subs, completed: 0, percent_completed: 0 }
})

type RawPull = {
  number: number
  closes?: number[]
  closesElsewhere?: number[]
  closesTotal?: number | null
  labels?: string[]
  draft?: boolean
}

// One page of the GraphQL pull request query.
export const pullsPage = (pulls: RawPull[], next: string | null = null) => ({
  data: {
    repository: {
      pullRequests: {
        pageInfo: { hasNextPage: next !== null, endCursor: next },
        nodes: pulls.map(
          ({
            number,
            closes = [],
            closesElsewhere = [],
            closesTotal = closes.length + closesElsewhere.length,
            labels = [],
            draft = false
          }) => ({
            number,
            title: `Pull ${number}`,
            url: `https://github.com/acme/widgets/pull/${number}`,
            isDraft: draft,
            updatedAt: '2026-12-05T12:00:00Z',
            labels: { nodes: labels.map((name) => ({ name })) },
            closingIssuesReferences: {
              ...(closesTotal === null ? {} : { totalCount: closesTotal }),
              nodes: [
                ...closes.map((closed) => ({
                  number: closed,
                  repository: { nameWithOwner: 'acme/widgets' }
                })),
                ...closesElsewhere.map((closed) => ({
                  number: closed,
                  repository: { nameWithOwner: 'other/place' }
                }))
              ]
            }
          })
        )
      }
    }
  }
})
