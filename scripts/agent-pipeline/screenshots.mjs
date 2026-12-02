import { execFileSync } from 'node:child_process'
import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Buffer } from 'node:buffer'
import { sandbox } from './sandbox.mjs'
import { exportSnapshot } from './snapshot.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const SHA = /^[a-f0-9]{40}$/
const SCENARIOS = ['dashboard', 'capture', 'settings']

export function validateManifest(manifest, identity) {
  if (
    manifest?.schemaVersion !== 1 ||
    Object.keys(manifest).sort().join(',') !==
      'adapter,base,fixture,head,scenarios,schemaVersion,theme,viewport' ||
    manifest.adapter !== 'app' ||
    !SHA.test(manifest.head) ||
    !SHA.test(manifest.base) ||
    manifest.head !== identity.head ||
    manifest.base !== identity.base ||
    manifest.viewport?.width !== 1440 ||
    manifest.viewport?.height !== 900 ||
    manifest.theme !== 'dark' ||
    manifest.fixture !== 'invented-v1' ||
    JSON.stringify(manifest.scenarios) !== JSON.stringify(SCENARIOS)
  ) {
    throw new Error('unsupported or stale screenshot manifest')
  }
  return SCENARIOS.flatMap((scenario) =>
    ['before', 'after'].map((side) => `${scenario}-${side}.png`)
  )
}

export function stageArtifacts(directory, identity, modules) {
  if (!lstatSync(directory).isDirectory() || lstatSync(directory).isSymbolicLink()) {
    throw new Error('artifact directory must be real')
  }
  const read = (name, max) => {
    const fd = openSync(join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > max) {
        throw new Error(`invalid bounded artifact: ${name}`)
      }
      const bytes = Buffer.alloc(stat.size + 1)
      let size = 0
      while (size < bytes.length) {
        const count = readSync(fd, bytes, size, bytes.length - size, null)
        if (count === 0) break
        size += count
      }
      const after = fstatSync(fd)
      if (size !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) {
        throw new Error(`artifact changed while reading: ${name}`)
      }
      return bytes.subarray(0, size)
    } finally {
      closeSync(fd)
    }
  }
  const manifest = JSON.parse(read('manifest.json', 16_384).toString())
  const names = validateManifest(manifest, identity)
  const actual = readdirSync(directory).sort()
  if (JSON.stringify(actual) !== JSON.stringify(['manifest.json', ...names].sort())) {
    throw new Error('unexpected artifact files')
  }
  const staging = mkdtempSync(join(tmpdir(), 'birdbrain-upload-'))
  try {
    for (const name of names) writeFileSync(join(staging, name), read(name, 10 * 1024 * 1024))
    writeFileSync(
      join(staging, 'decode.cjs'),
      `
      const sharp = require('/modules/sharp')
      ;(async () => {
        for (const name of ${JSON.stringify(names)}) {
          const image = sharp('/input/' + name, {limitInputPixels: 1440 * 900})
          const info = await image.metadata()
          if (info.format !== 'png' || info.width !== 1440 || info.height !== 900 || info.pages > 1) {
            throw Error('invalid PNG dimensions or format')
          }
          await image.raw().toBuffer()
        }
      })().catch(error => { console.error(error.message); process.exitCode = 1 })
    `
    )
    sandbox({ input: staging, modules, command: ['/runtime/node'], args: ['/input/decode.cjs'] })
    rmSync(join(staging, 'decode.cjs'))
    writeFileSync(join(staging, 'manifest.json'), JSON.stringify(manifest))
    return { directory: staging, manifest, paths: names.map((name) => join(staging, name)) }
  } catch (error) {
    rmSync(staging, { recursive: true, force: true })
    throw error
  }
}

export function assertCurrentPair(manifest, current) {
  validateManifest(manifest, current)
}

export function captureApp(repository, base, head, output) {
  if (!SHA.test(base) || !SHA.test(head)) throw new Error('capture requires full commit SHAs')
  mkdirSync(output, { recursive: false })
  const temporary = mkdtempSync(join(tmpdir(), 'birdbrain-capture-'))
  try {
    const input = join(temporary, 'driver')
    mkdirSync(input)
    writeFileSync(join(input, 'capture-worker.mjs'), readFileSync(join(HERE, 'capture-worker.mjs')))
    const lock = execFileSync('git', ['-C', repository, 'show', `${head}:pnpm-lock.yaml`])
    for (const [side, sha] of [
      ['before', base],
      ['after', head]
    ]) {
      const versionLock = execFileSync('git', ['-C', repository, 'show', `${sha}:pnpm-lock.yaml`])
      if (
        !lock.equals(versionLock) ||
        !lock.equals(readFileSync(join(repository, 'pnpm-lock.yaml')))
      ) {
        throw new Error('provision matching dependencies before capture')
      }
      const work = join(temporary, side)
      exportSnapshot(repository, sha, work)
      // Reflinks have independent writes. Hard links would let candidate code modify host dependencies.
      execFileSync('cp', [
        '-a',
        '--reflink=auto',
        join(repository, 'node_modules'),
        join(work, 'node_modules')
      ])
      sandbox({
        work,
        command: ['/runtime/node'],
        args: ['node_modules/electron-vite/bin/electron-vite.js', 'build'],
        timeout: 300_000
      })
      sandbox({
        work,
        input,
        output: resolve(output),
        command: ['/usr/bin/xvfb-run'],
        args: [
          '-a',
          '-s',
          '-screen 0 1440x900x24 -extension GLX',
          '/runtime/node',
          '/input/capture-worker.mjs',
          side
        ],
        timeout: 120_000
      })
      rmSync(work, { recursive: true, force: true })
    }
    const manifest = {
      schemaVersion: 1,
      adapter: 'app',
      base,
      head,
      viewport: { width: 1440, height: 900 },
      theme: 'dark',
      fixture: 'invented-v1',
      scenarios: SCENARIOS
    }
    writeFileSync(join(output, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
    return manifest
  } finally {
    rmSync(temporary, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [base, head, output] = process.argv.slice(2)
  if (!output)
    throw new Error(
      'usage: node scripts/agent-pipeline/screenshots.mjs <base-sha> <head-sha> <new-output>'
    )
  captureApp(process.cwd(), base, head, output)
}
