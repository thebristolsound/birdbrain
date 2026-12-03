import { afterEach, describe, expect, it } from 'vitest'
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { execFileSync, spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
// @ts-expect-error - local script has no declarations
import { systemMounts } from '../../scripts/agent-pipeline/sandbox.mjs'

const directories: string[] = []
afterEach(() =>
  directories.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }))
)

describe.skipIf(
  process.env.BIRDBRAIN_PIPELINE_PROBES !== '1' ||
    process.platform !== 'linux' ||
    process.arch !== 'x64'
)('runtime loader layout', () => {
  it('runs an ELF binary whose interpreter is in usr/lib64, where the former alias fails', () => {
    const root = mkdtempSync(join(tmpdir(), 'loader-layout-'))
    directories.push(root)
    for (const name of ['usr/bin', 'usr/lib', 'usr/lib64'])
      mkdirSync(join(root, name), { recursive: true })
    for (const [name, target] of [
      ['bin', 'usr/bin'],
      ['lib', 'usr/lib'],
      ['lib64', 'usr/lib64']
    ])
      symlinkSync(target, join(root, name))
    const binary = realpathSync('/bin/true')
    const interpreter = /Requesting program interpreter: (\S+)\]/.exec(
      execFileSync('readelf', ['-l', binary], { encoding: 'utf8' })
    )?.[1]
    const libc = /libc\.so\.6 => (\S+)/.exec(
      execFileSync('ldd', [binary], { encoding: 'utf8' })
    )?.[1]
    if (!interpreter || !libc) throw new Error('missing trusted ELF runtime fixture inputs')
    copyFileSync(binary, join(root, 'usr/bin/true'))
    copyFileSync(realpathSync(interpreter), join(root, 'usr/lib64', basename(interpreter)))
    copyFileSync(libc, join(root, 'usr/lib/libc.so.6'))
    const common = [
      '--unshare-all',
      '--die-with-parent',
      '--clearenv',
      '--ro-bind',
      join(root, 'usr'),
      '/usr',
      '--setenv',
      'LD_LIBRARY_PATH',
      '/usr/lib'
    ]
    const former = spawnSync(
      'bwrap',
      [
        ...common,
        '--symlink',
        'usr/bin',
        '/bin',
        '--symlink',
        'usr/lib',
        '/lib',
        '--symlink',
        'usr/lib',
        '/lib64',
        '--',
        '/bin/true'
      ],
      { encoding: 'utf8' }
    )
    expect(former.status).not.toBe(0)
    expect(former.stderr).toContain('No such file or directory')
    const fixed = spawnSync('bwrap', [...common, ...systemMounts(root), '--', '/bin/true'], {
      encoding: 'utf8'
    })
    expect(fixed.status, fixed.stderr).toBe(0)
  })
})
