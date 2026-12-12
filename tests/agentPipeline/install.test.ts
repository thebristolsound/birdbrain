import { expect, it } from 'vitest'
// @ts-expect-error - local controller has no declarations
import { pinnedCodex, timerUnits } from '../../scripts/agent-pipeline/install.mjs'
// @ts-expect-error - local controller has no declarations
import { CODEX_VERSION } from '../../scripts/agent-pipeline/model.mjs'

const paths = {
  repository: '/repo/main',
  release: '/approved/revision',
  node: '/runtime/node',
  codexHome: '/private/codex',
  path: '/runtime:/usr/bin'
}
it('schedules only two direct controller jobs, with no service restart or unbounded supervisor', () => {
  const units = timerUnits(paths)
  expect(Object.keys(units)).toHaveLength(4)
  expect(units['birdbrain-pipeline-plan.timer']).toContain(
    'OnCalendar=Mon *-*-* 09:00:00 America/Los_Angeles'
  )
  expect(units['birdbrain-pipeline-replay.timer']).toContain(
    'OnCalendar=Tue *-*-* 09:00:00 America/Los_Angeles'
  )
  for (const action of ['plan', 'replay']) {
    const service = units[`birdbrain-pipeline-${action}.service`]
    expect(service).toContain(
      `ExecStart=/runtime/node /approved/revision/scripts/agent-pipeline/jobs.mjs ${action}\n`
    )
    expect(service).toContain('Restart=no\nKillMode=control-group\nTimeoutStartSec=2h')
    expect(service).toContain('UMask=0077')
  }
})
it.each(['/tmp/has spaces', '/tmp/%h', '/repo\nExecStart=/bin/sh', '', 'relative/path'])(
  'rejects paths that could alter the service command: %s',
  (repository) => {
    expect(() => timerUnits({ ...paths, repository })).toThrow('scheduler paths')
  }
)
it('runs the Codex version the controller pins, not the one mise calls latest', () => {
  const calls: [string, string[]][] = []
  const codex = pinnedCodex((file: string, args: string[]) => {
    calls.push([file, args])
    return `/mise/installs/codex/${CODEX_VERSION}`
  })
  expect(calls).toEqual([['mise', ['where', `codex@${CODEX_VERSION}`]]])
  expect(codex).toBe(`/mise/installs/codex/${CODEX_VERSION}/bin/codex`)
})
it('stops the install when the pinned Codex version is not installed', () => {
  expect(() =>
    pinnedCodex(() => {
      throw new Error(`codex@${CODEX_VERSION} not installed`)
    })
  ).toThrow('not installed')
})
