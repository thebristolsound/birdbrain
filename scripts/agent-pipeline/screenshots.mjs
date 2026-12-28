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
const ADAPTERS = {
  app: {
    scenarios: ['dashboard', 'capture', 'settings'],
    width: 1440,
    height: 900,
    driver: 'capture-worker.mjs',
    build: ['node_modules/electron-vite/bin/electron-vite.js', 'build']
  },
  extension: {
    scenarios: ['popup', 'options'],
    width: 480,
    height: 700,
    driver: 'extension-worker.mjs',
    build: ['node_modules/vite/bin/vite.js', 'build', '--config', 'extension/vite.config.ts']
  },
  docs: {
    scenarios: ['overview'],
    width: 1440,
    height: 900,
    driver: 'docs-worker.mjs'
  }
}

export function validateManifest(manifest, identity) {
  const adapter = ADAPTERS[manifest?.adapter]
  if (
    manifest?.schemaVersion !== 1 ||
    Object.keys(manifest).sort().join(',') !==
      (manifest.adapter === 'docs'
        ? 'adapter,base,fixture,head,runtime,scenarios,schemaVersion,theme,viewport'
        : 'adapter,base,fixture,head,scenarios,schemaVersion,theme,viewport') ||
    !adapter ||
    !SHA.test(manifest.head) ||
    !SHA.test(manifest.base) ||
    manifest.head !== identity.head ||
    manifest.base !== identity.base ||
    manifest.viewport?.width !== adapter.width ||
    manifest.viewport?.height !== adapter.height ||
    manifest.theme !== 'dark' ||
    manifest.fixture !== 'invented-v1' ||
    JSON.stringify(manifest.scenarios) !== JSON.stringify(adapter.scenarios)
  ) {
    throw new Error('unsupported or stale screenshot manifest')
  }
  if (
    manifest.adapter === 'docs' &&
    (manifest.runtime?.mint !== '4.2.952' ||
      !/^\d+\.\d+\.\d+$/.test(manifest.runtime?.client ?? ''))
  ) {
    throw new Error('missing pinned docs runtime')
  }
  return adapter.scenarios.flatMap((scenario) =>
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
  const { width, height } = manifest.viewport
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
          const image = sharp('/input/' + name, {limitInputPixels: ${width} * ${height}})
          const info = await image.metadata()
          if (info.format !== 'png' || info.width !== ${width} || info.height !== ${height} || info.pages > 1) {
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

export function capturePair(repository, base, head, output, kind = 'app', mintModules, mintHome) {
  const adapter = ADAPTERS[kind]
  if (!adapter) throw new Error(`unsupported screenshot adapter: ${kind}`)
  let runtime
  if (
    kind === 'docs' &&
    (!mintModules ||
      !mintHome ||
      JSON.parse(readFileSync(join(mintModules, 'mint/package.json'))).version !== '4.2.952')
  ) {
    throw new Error('docs capture requires provisioned mint@4.2.952 modules')
  }
  if (kind === 'docs') {
    runtime = JSON.parse(readFileSync(join(mintHome, 'runtime.json')))
    if (
      runtime.schemaVersion !== 1 ||
      runtime.mint !== '4.2.952' ||
      runtime.client !==
        readFileSync(
          join(mintHome, '.mintlify/previews/shared/mint/mint-version.txt'),
          'utf8'
        ).trim()
    ) {
      throw new Error('docs preview runtime does not match its provision record')
    }
  }
  if (!SHA.test(base) || !SHA.test(head)) throw new Error('capture requires full commit SHAs')
  mkdirSync(output, { recursive: false })
  const temporary = mkdtempSync(join(tmpdir(), 'birdbrain-capture-'))
  try {
    const input = join(temporary, 'driver')
    mkdirSync(input)
    writeFileSync(join(input, adapter.driver), readFileSync(join(HERE, adapter.driver)))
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
      if (readdirSync(work).includes('node_modules')) {
        throw new Error(
          'snapshot supplies node_modules; provisioned dependencies cannot be replaced'
        )
      }
      // Reflinks have independent writes. Hard links would let candidate code modify host dependencies.
      execFileSync('cp', [
        '-a',
        '--reflink=auto',
        join(repository, 'node_modules'),
        join(work, 'node_modules')
      ])
      let home
      if (kind === 'docs') {
        home = join(temporary, `${side}-home`)
        mkdirSync(join(home, '.mintlify/previews'), { recursive: true })
        execFileSync('cp', [
          '-a',
          '--reflink=auto',
          join(resolve(mintHome), '.mintlify/previews/shared'),
          join(home, '.mintlify/previews/shared')
        ])
      }
      if (adapter.build)
        sandbox({
          work,
          command: ['/runtime/node'],
          args: adapter.build,
          timeout: 300_000
        })
      if (kind === 'extension')
        sandbox({
          work,
          command: ['/bin/sh'],
          args: [
            '-c',
            'BUILD_TARGET=content node node_modules/vite/bin/vite.js build --config extension/vite.config.ts'
          ],
          timeout: 300_000
        })
      sandbox({
        work,
        input,
        modules: kind === 'docs' ? mintModules : undefined,
        home,
        output: resolve(output),
        command: ['/usr/bin/xvfb-run'],
        args: [
          '-a',
          '-s',
          '-screen 0 1440x900x24 -extension GLX',
          '/runtime/node',
          `/input/${adapter.driver}`,
          ...(kind === 'extension'
            ? ['--repo', '/work', '--output', '/output', '--label', side, ...adapter.scenarios]
            : [side])
        ],
        timeout: 120_000
      })
      rmSync(work, { recursive: true, force: true })
    }
    const manifest = {
      schemaVersion: 1,
      adapter: kind,
      base,
      head,
      viewport: { width: adapter.width, height: adapter.height },
      theme: 'dark',
      fixture: 'invented-v1',
      scenarios: adapter.scenarios
    }
    if (runtime) manifest.runtime = runtime
    writeFileSync(join(output, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
    return manifest
  } finally {
    rmSync(temporary, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [base, head, output, kind = 'app'] = process.argv.slice(2)
  if (!output)
    throw new Error(
      'usage: node scripts/agent-pipeline/screenshots.mjs <base-sha> <head-sha> <new-output> [app|extension|docs]'
    )
  capturePair(
    process.cwd(),
    base,
    head,
    output,
    kind,
    process.env.BIRDBRAIN_MINT_MODULES,
    process.env.BIRDBRAIN_MINT_HOME
  )
}
