import { execFile, spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const implementer = 'birdbrain-implementer'
const checks = [
  '.claude/hooks/guard-maintainer-labels.sh',
  '.claude/skills/post-commit-message/scripts/check.sh',
  '.claude/skills/post-pr-body/scripts/check.sh',
  '.claude/skills/post-comment/scripts/check.sh'
]

async function server({ directory, worktree, client }) {
  const agents = new Map()
  const options = { cwd: worktree, encoding: 'utf8' }
  const pinned = spawnSync('bash', ['scripts/install-tools.sh', '--no-install'], options)
  if (pinned.error) throw pinned.error
  if (pinned.status !== 0) console.error(pinned.stderr || 'Run scripts/setup-worktree.sh')
  const prefix = pinned.stdout.trim()
  const path = (base) => (prefix ? prefix + delimiter + base : base)
  const env = { ...process.env, PATH: path(process.env.PATH), CLAUDE_PROJECT_DIR: worktree }

  function check(script, payload) {
    const result = spawnSync('bash', [join(worktree, script)], {
      ...options,
      env,
      input: JSON.stringify(payload)
    })
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error(result.stderr.trim() || script + ' failed')
  }

  async function implementerDirectory(id) {
    const { data } = await client.session.get({ path: { id }, throwOnError: true })
    if (!data?.directory || !isAbsolute(data.directory))
      throw new Error('Missing implementer checkout')
    return data.directory
  }

  let refresh
  function refreshRefs() {
    return execute('bash', ['.claude/hooks/session-start.sh', '--refs-only'], {
      ...options,
      env
    }).then(
      ({ stdout }) => console.error(stdout.trimEnd()),
      (error) => console.error('origin/main may be stale:', error.message)
    )
  }

  return {
    event: async ({ event }) => {
      if (event.type === 'session.created') await (refresh ??= refreshRefs())
      if (event.type === 'session.deleted') agents.delete(event.properties.info.id)
    },
    'chat.message': async ({ sessionID }, { message }) => {
      agents.set(sessionID, message.agent)
      if (message.agent !== implementer) return
      const dirs = [
        ...['post-commit-message', 'post-pr-body', 'teardown'].map((name) =>
          join(worktree, '.claude/skills', name)
        ),
        join(homedir(), '.agents/skills/unslop')
      ]
      const skills = await Promise.all(
        dirs.map(async (dir) => {
          const file = join(dir, 'SKILL.md')
          const body = (await readFile(file, 'utf8')).trim()
          if (!body) throw new Error('Empty required skill: ' + file)
          return body + '\n\nBase directory for this skill: ' + dir
        })
      )
      message.system = [message.system, ...skills].filter(Boolean).join('\n\n')
    },
    'chat.params': ({ sessionID, agent }) => {
      agents.set(sessionID, agent)
    },
    'shell.env': async ({ cwd, sessionID }, output) => {
      if (agents.get(sessionID) === implementer) {
        const assigned = await implementerDirectory(sessionID)
        if (cwd !== assigned) {
          const root = async (dir) =>
            (await execute('git', ['rev-parse', '--show-toplevel'], { cwd: dir })).stdout.trim()
          if ((await root(cwd)) !== (await root(assigned))) {
            throw new Error('Run implementer shell commands in the assigned checkout.')
          }
        }
      }
      output.env.PATH = path(output.env.PATH ?? process.env.PATH)
    },
    'tool.execute.before': async ({ tool, sessionID }, { args }) => {
      await refresh
      if (tool === 'task' && args.subagent_type === implementer && args.background) {
        throw new Error('Run the implementer in the foreground so its verification gates handoff.')
      }
      if (tool !== 'bash') return
      const payload = {
        cwd: resolve(directory, args.workdir ?? '.'),
        agent_type: agents.get(sessionID),
        tool_input: { command: args.command }
      }
      for (const script of checks) check(script, payload)
    },
    'tool.execute.after': async ({ tool, args }, output) => {
      if (tool === 'task' && args.subagent_type === implementer) {
        // ACP exposes this agent only as a subagent. Gate its result before the parent receives it.
        const id = output.metadata?.sessionId
        if (!id) throw new Error('Missing implementer session ID')
        try {
          const cwd = await implementerDirectory(id)
          // The shared stop hook assumes a checkout with both refs. Check that premise first.
          await execute('git', ['rev-list', '--count', 'origin/main..HEAD'], {
            cwd
          })
          check('.claude/hooks/verify-before-stop.sh', {
            cwd,
            agent_type: implementer
          })
        } catch (error) {
          throw new Error(`${error.message}\nResume task_id ${id} to continue.`)
        }
      }
      if ((tool === 'edit' || tool === 'write') && /\.mdx?$/i.test(args.filePath)) {
        try {
          check('.claude/hooks/vale-prose.sh', {
            tool_input: { file_path: resolve(directory, args.filePath) }
          })
        } catch (error) {
          output.output += '\n' + error.message
        }
      }
    }
  }
}

export default { id: 'birdbrain-hooks', server }
