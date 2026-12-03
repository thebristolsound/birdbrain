import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

// Only vendor provisioning runs here. No repository or issue content reaches this process.
const [modules, output] = process.argv.slice(2)
if (!modules || !output)
  throw new Error('usage: provision-docs.mjs <mint-modules> <new-runtime-home>')
if (JSON.parse(readFileSync(join(modules, 'mint/package.json'))).version !== '4.2.952') {
  throw new Error('expected mint@4.2.952')
}
mkdirSync(output, { recursive: false, mode: 0o700 })
const entry = pathToFileURL(realpathSync(join(resolve(modules), 'mint/index.js'))).href
const result = spawnSync(
  process.execPath,
  [
    '--input-type=module',
    '-e',
    `
  import {createRequire} from 'node:module'
  const require = createRequire(${JSON.stringify(entry)})
  const cli = require.resolve('@mintlify/cli')
  const previewRequire = createRequire(cli)
  const preview = await import(previewRequire.resolve('@mintlify/previewing'))
  const version = await preview.getLatestClientVersion()
  if (!version?.trim()) throw Error('preview version unavailable')
  await preview.downloadTargetMint({targetVersion:version,existingVersion:null})
  console.log(JSON.stringify({schemaVersion:1,mint:'4.2.952',client:version.trim()}))
`
  ],
  {
    cwd: resolve(output),
    env: { PATH: process.env.PATH, HOME: resolve(output) },
    encoding: 'utf8',
    timeout: 180_000,
    killSignal: 'SIGKILL',
    maxBuffer: 1024 * 1024
  }
)
if (result.error || result.status !== 0)
  throw new Error(`docs provisioning failed: ${result.error?.message ?? result.stderr}`)
const record = JSON.parse(result.stdout.trim())
writeFileSync(join(output, 'runtime.json'), JSON.stringify(record))
console.log(JSON.stringify(record))
