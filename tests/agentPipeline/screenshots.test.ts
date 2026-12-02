import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
// @ts-expect-error - local script has no declarations
import * as screenshots from '../../scripts/agent-pipeline/screenshots.mjs'
// @ts-expect-error - local script has no declarations
import { sandbox } from '../../scripts/agent-pipeline/sandbox.mjs'

const { validateManifest, stageArtifacts, assertCurrentPair } = screenshots

const identity = { base: 'a'.repeat(40), head: 'b'.repeat(40) }
const manifest = {
  schemaVersion: 1,
  adapter: 'app',
  ...identity,
  viewport: { width: 1440, height: 900 },
  theme: 'dark',
  fixture: 'invented-v1',
  scenarios: ['dashboard', 'capture', 'settings']
}
const directories: string[] = []
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'screenshots-'))
  directories.push(dir)
  return dir
}
afterEach(() =>
  directories.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }))
)
describe('screenshot artifact boundary', () => {
  it('rejects changed bases, changed heads, unsupported screens and traversal names', () => {
    expect(validateManifest(manifest, identity)).toHaveLength(6)
    for (const changed of [{ head: 'c'.repeat(40) }, { base: 'd'.repeat(40) }]) {
      expect(() => assertCurrentPair(manifest, { ...identity, ...changed })).toThrow('stale')
    }
    expect(() => validateManifest({ ...manifest, scenarios: ['../secret'] }, identity)).toThrow()
    expect(() => validateManifest({ ...manifest, adapter: 'docs' }, identity)).toThrow()
    const docs = {
      ...manifest,
      adapter: 'docs',
      scenarios: ['overview'],
      runtime: { schemaVersion: 1, mint: '4.2.952', client: '0.0.4415' }
    }
    expect(validateManifest(docs, identity)).toEqual(['overview-before.png', 'overview-after.png'])
    expect(() => validateManifest({ ...docs, runtime: { mint: 'wrong' } }, identity)).toThrow(
      'runtime'
    )
  })
  it.skipIf(process.env.BIRDBRAIN_PIPELINE_PROBES !== '1')(
    'stages only decoder-validated regular PNGs into a new trusted directory',
    () => {
      const dir = temp()
      const names = validateManifest(manifest, identity)
      sandbox({
        output: dir,
        modules: resolve('node_modules'),
        command: ['/runtime/node'],
        args: [
          '-e',
          `
      const sharp = require('/modules/sharp')
      Promise.all(${JSON.stringify(names)}.map(name => sharp({create:{width:1440,height:900,
        channels:3,background:'#ffffff'}}).png().toFile('/output/'+name)))
        .catch(error => { console.error(error); process.exitCode=1 })
    `
        ]
      })
      writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest))
      const staged = stageArtifacts(dir, identity, resolve('node_modules'))
      directories.push(staged.directory)
      expect(staged.paths).toHaveLength(6)
      expect(readFileSync(staged.paths[0])).toEqual(readFileSync(join(dir, names[0])))
      writeFileSync(join(dir, 'extra'), 'host file')
      expect(() => stageArtifacts(dir, identity, resolve('node_modules'))).toThrow('unexpected')
      rmSync(join(dir, 'extra'))
      rmSync(join(dir, names[0]))
      symlinkSync('/etc/passwd', join(dir, names[0]))
      expect(() => stageArtifacts(dir, identity, resolve('node_modules'))).toThrow()
      rmSync(join(dir, names[0]))
      writeFileSync(join(dir, names[0]), 'not a PNG')
      expect(() => stageArtifacts(dir, identity, resolve('node_modules'))).toThrow(
        'isolated worker failed'
      )
    }
  )
})
