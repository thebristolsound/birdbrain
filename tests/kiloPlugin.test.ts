import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
// @ts-expect-error - Kilo loads plain JavaScript plugins without declarations.
import plugin from '../.kilo/plugin/birdbrain-hooks.js'

const root = resolve(__dirname, '..')
const implementer = 'birdbrain-implementer'
const skills = ['post-commit-message', 'post-pr-body', 'teardown', 'unslop']
let tree: string

async function hooks(childDirectory = tree) {
  const client = {
    session: {
      get: async ({ path }: { path: { id: string } }) => ({
        data: { directory: path.id === 'child' ? childDirectory : undefined }
      })
    },
    command: {
      list: async () => ({
        data: skills.map((name) => ({ name, source: 'skill', template: 'registry override' }))
      })
    }
  }
  return plugin.server({ worktree: tree, directory: tree, client })
}

beforeEach(() => {
  tree = mkdtempSync(join(tmpdir(), 'birdbrain-kilo-'))
  const userHome = join(tree, 'home')
  vi.stubEnv('BIRDBRAIN_DISPATCH', '0')
  vi.stubEnv('HOME', userHome)
  vi.stubEnv('USERPROFILE', userHome)
  for (const name of skills) {
    const dir =
      name === 'unslop'
        ? join(userHome, '.agents/skills', name)
        : join(tree, '.claude/skills', name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), name + ' contents')
  }
  mkdirSync(join(tree, 'scripts'))
  writeFileSync(join(tree, 'scripts/install-tools.sh'), 'echo /pinned/tools')
  const scripts = [
    '.claude/hooks/guard-maintainer-labels.sh',
    '.claude/hooks/verify-before-stop.sh',
    ...['post-commit-message', 'post-pr-body', 'post-comment'].map(
      (skill) => `.claude/skills/${skill}/scripts/check.sh`
    )
  ]
  for (const script of scripts) {
    mkdirSync(dirname(join(tree, script)), { recursive: true })
    copyFileSync(join(root, script), join(tree, script))
  }
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(tree, { recursive: true, force: true })
})

it('prepends the toolchain while preserving the shell environment', async () => {
  const output = { env: { PATH: '/user/bin' } }
  const pluginHooks = await hooks()
  await pluginHooks['shell.env']({}, output)
  expect(output.env.PATH).toBe('/pinned/tools:/user/bin')
})

it('preloads the implementer skills and routes bash checks by session', async () => {
  const h = await hooks()
  const message = { agent: implementer, system: 'existing' }
  await h['chat.message']({ sessionID: 'child' }, { message })
  expect(message.system).toContain('existing')
  for (const skill of skills) expect(message.system).toContain(skill + ' contents')
  expect(message.system).not.toContain('registry override')
  const bash = (sessionID: string, command: string) =>
    h['tool.execute.before']({ tool: 'bash', sessionID }, { args: { command } })
  await expect(bash('parent', 'gh pr edit 0 --add-label merge')).rejects.toThrow('maintainer-only')
  await expect(bash('child', 'git commit -m inline')).rejects.toThrow('post-commit-message')
  await expect(bash('parent', 'git commit -m inline')).resolves.toBeUndefined()
})

it('returns changed-file prose findings alongside the edit result', async () => {
  writeFileSync(
    join(tree, '.claude/hooks/vale-prose.sh'),
    'node -p "JSON.parse(require(\'fs\').readFileSync(0)).tool_input.file_path" >&2\nexit 2'
  )
  const h = await hooks()
  const output = { output: 'Edited' }
  await h['tool.execute.after']({ tool: 'edit', args: { filePath: 'guide.md' } }, output)
  expect(output.output).toBe('Edited\n' + join(tree, 'guide.md'))
})

it('withholds implementer results until verification covers the commit', async () => {
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], {
      cwd: tree,
      encoding: 'utf8'
    }).trim()
  git('init', '-q')
  writeFileSync(join(tree, '.gitignore'), '.preflight/\nchild/\nhome/\n')
  git('add', '.gitignore', '.claude', 'scripts')
  git('commit', '-qm', 'base')
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  const child = join(tree, 'child')
  git('worktree', 'add', '--detach', child)
  git('-C', child, 'commit', '--allow-empty', '-qm', 'work')
  const h = await hooks(child)
  h['chat.params']({ sessionID: 'child', agent: implementer })
  const shell = (cwd: string) => h['shell.env']({ cwd, sessionID: 'child' }, { env: {} })
  await expect(shell(join(child, 'scripts'))).resolves.toBeUndefined()
  await expect(shell(tree)).rejects.toThrow('assigned checkout')
  const input = { tool: 'task', args: { subagent_type: implementer } }
  const finish = () => h['tool.execute.after'](input, { metadata: { sessionId: 'child' } })
  await expect(finish).rejects.toThrow(/no verification block[\s\S]*Resume task_id child/)
  mkdirSync(join(child, '.preflight'))
  writeFileSync(
    join(child, '.preflight/verification.md'),
    '<!-- preflight v1 sha=' + git('-C', child, 'rev-parse', 'HEAD') + ' status=pass -->'
  )
  await expect(finish()).resolves.toBeUndefined()
  await expect(h['tool.execute.after'](input, {})).rejects.toThrow('Missing implementer session ID')
  await expect(
    h['tool.execute.after'](input, { metadata: { sessionId: 'unknown' } })
  ).rejects.toThrow('Missing implementer checkout')
  git('update-ref', '-d', 'refs/remotes/origin/main')
  await expect(finish()).rejects.toThrow(/origin\/main/)

  await expect(
    h['tool.execute.before']({ tool: 'task' }, { args: { ...input.args, background: true } })
  ).rejects.toThrow('foreground')
})
