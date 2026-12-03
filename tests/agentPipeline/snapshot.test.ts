import { afterEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error - local script has no declarations
import { exportSnapshot } from '../../scripts/agent-pipeline/snapshot.mjs'
// @ts-expect-error - local script has no declarations
import { capturePair } from '../../scripts/agent-pipeline/screenshots.mjs'

const directories: string[] = []
afterEach(() =>
  directories.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }))
)

describe.skipIf(process.env.BIRDBRAIN_PIPELINE_PROBES !== '1')(
  'archive provisioning boundary',
  () => {
    it('exports no history and refuses a candidate-controlled dependency directory', () => {
      const root = mkdtempSync(join(tmpdir(), 'snapshot-test-'))
      directories.push(root)
      const repo = join(root, 'repo')
      const outside = join(root, 'private')
      mkdirSync(repo)
      mkdirSync(outside)
      writeFileSync(join(outside, 'canary'), 'untouched')
      writeFileSync(join(repo, 'payload.txt'), 'fixture')
      writeFileSync(join(repo, 'pnpm-lock.yaml'), 'fixture lock')
      symlinkSync(outside, join(repo, 'node_modules'))
      const git = (...args: string[]) =>
        execFileSync(
          'git',
          [
            '-C',
            repo,
            '-c',
            'user.name=Fixture',
            '-c',
            'user.email=fixture@example.invalid',
            '-c',
            'commit.gpgsign=false',
            ...args
          ],
          { encoding: 'utf8' }
        )
      git('init', '-q')
      git('add', '-f', '--', 'payload.txt', 'pnpm-lock.yaml', 'node_modules')
      const message = join(root, 'message.txt')
      writeFileSync(message, 'test(fixture): pin archive inputs\n')
      git('commit', '-q', '-F', message)
      const sha = git('rev-parse', 'HEAD').trim()
      const snapshot = join(root, 'snapshot')
      exportSnapshot(repo, sha, snapshot)
      expect(readFileSync(join(snapshot, 'payload.txt'), 'utf8')).toBe('fixture')
      expect(existsSync(join(snapshot, '.git'))).toBe(false)
      expect(readlinkSync(join(snapshot, 'node_modules'))).toBe(outside)
      expect(() => capturePair(repo, sha, sha, join(root, 'shots'))).toThrow(
        'snapshot supplies node_modules'
      )
      expect(readFileSync(join(outside, 'canary'), 'utf8')).toBe('untouched')
    })
  }
)
