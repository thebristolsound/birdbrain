import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'

export function exportSnapshot(repository, revision, destination) {
  if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error('snapshot requires a full commit SHA')
  mkdirSync(destination, { recursive: false })
  const archive = execFileSync('git', ['-C', repository, 'archive', '--format=tar', revision], {
    maxBuffer: 128 * 1024 * 1024
  })
  execFileSync(
    'tar',
    ['--extract', '--no-same-owner', '--no-same-permissions', '--directory', resolve(destination)],
    {
      input: archive
    }
  )
}
