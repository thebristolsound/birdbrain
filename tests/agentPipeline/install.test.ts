import { expect, it } from 'vitest'
// @ts-expect-error - local controller has no declarations
import { timerUnits } from '../../scripts/agent-pipeline/install.mjs'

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
