import { spawnSync } from 'node:child_process'
import { lstatSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'

export function systemMounts(root = '/') {
  return ['/bin', '/lib', '/lib64'].flatMap((target) => [
    target === '/lib64' ? '--ro-bind-try' : '--ro-bind',
    join(root, target),
    target
  ])
}

// Authentication stays in the controller. Workers receive only explicit mounts and environment.
export function sandbox({
  work,
  input,
  output,
  modules,
  home,
  stdin,
  readOnlyWork = false,
  command,
  args = [],
  timeout = 60_000
}) {
  for (const dir of [work, input, output, modules, home].filter(Boolean)) {
    if (!lstatSync(dir).isDirectory() || realpathSync(dir) !== resolve(dir)) {
      throw new Error(`sandbox mount must be a real directory: ${dir}`)
    }
  }
  if (!Array.isArray(command) || command.length !== 1 || !command[0].startsWith('/')) {
    throw new Error('sandbox requires one absolute worker executable')
  }
  const node = spawnSync(
    'node',
    ['-p', 'JSON.stringify({path:process.execPath,major:process.versions.node.split(".")[0]})'],
    {
      encoding: 'utf8'
    }
  )
  if (node.error || node.status !== 0) throw new Error('Node 24 worker runtime unavailable')
  const runtime = JSON.parse(node.stdout)
  if (runtime.major !== '24') throw new Error('isolated workers require Node 24')
  const mounts = [
    '--ro-bind',
    '/usr',
    '/usr',
    ...systemMounts(),
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
    '--dir',
    '/home/worker',
    '--dir',
    '/runtime',
    '--ro-bind',
    runtime.path,
    '/runtime/node',
    '--ro-bind',
    '/etc/fonts',
    '/etc/fonts',
    '--ro-bind',
    '/etc/hosts',
    '/etc/hosts'
  ]
  if (work) mounts.push(readOnlyWork ? '--ro-bind' : '--bind', resolve(work), '/work')
  if (input) mounts.push('--ro-bind', resolve(input), '/input')
  if (output) mounts.push('--bind', resolve(output), '/output')
  if (modules) mounts.push('--ro-bind', resolve(modules), '/modules')
  if (home) mounts.push('--bind', resolve(home), '/home/worker')
  const result = spawnSync(
    'bwrap',
    [
      '--unshare-all',
      '--die-with-parent',
      '--new-session',
      '--cap-drop',
      'ALL',
      '--clearenv',
      ...mounts,
      '--setenv',
      'HOME',
      '/home/worker',
      '--setenv',
      'PATH',
      '/runtime:/usr/bin',
      '--setenv',
      'ELECTRON_RUN_AS_NODE',
      '1',
      '--setenv',
      'LANG',
      'C.UTF-8',
      '--setenv',
      'TZ',
      'UTC',
      '--chdir',
      work ? '/work' : '/tmp',
      '--',
      command[0],
      ...args
    ],
    { encoding: 'utf8', input: stdin, timeout, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024 }
  )
  if (result.error) throw new Error(`isolated worker unavailable: ${result.error.message}`)
  if (result.status !== 0) {
    throw new Error(`isolated worker failed (${result.status}): ${result.stderr || result.stdout}`)
  }
  return result.stdout
}
