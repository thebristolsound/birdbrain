import { afterEach, describe, expect, it } from 'vitest'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { setTimeout } from 'node:timers/promises'
// @ts-expect-error - local script has no declarations
import { sandbox } from '../../scripts/agent-pipeline/sandbox.mjs'
// @ts-expect-error - local script has no declarations
import { startRun, finishRun } from '../../scripts/agent-pipeline/runs.mjs'

const directories: string[] = []
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'pipeline-'))
  directories.push(dir)
  return dir
}
afterEach(() =>
  directories.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }))
)

describe('persistent task allocations', () => {
  it('retains a lock when recorded run IDs are missing, even if the caller also lacks one', () => {
    for (const missingCallerId of [false, true]) {
      const dir = temp()
      const run = startRun(dir, 'one')
      if (missingCallerId) delete run.id
      for (const name of readdirSync(dir)) {
        const record = JSON.parse(readFileSync(join(dir, name), 'utf8'))
        delete record.id
        writeFileSync(join(dir, name), JSON.stringify(record))
      }
      expect(() => finishRun(dir, run, 'report')).toThrow('ownership')
      expect(existsSync(join(dir, 'run.lock'))).toBe(true)
      expect(readdirSync(dir).some((name) => name.endsWith('.report.json'))).toBe(false)
    }
  })
  it('retains unfinished allocations and rejects a different finisher', () => {
    const dir = temp()
    const run = startRun(dir, 'planning:2026-W49')
    expect(() => startRun(dir, 'planning:2026-W50')).toThrow()
    expect(() => finishRun(dir, { ...run, id: 'someone-else' }, 'report')).toThrow('ownership')
    expect(() => finishRun(dir, run, '')).toThrow('report')
    const report = join(dir, 'local-report.json')
    expect(() => finishRun(dir, run, report)).toThrow('ENOENT')
    expect(() => startRun(dir, 'another')).toThrow()
    writeFileSync(report, '{"status":"completed"}')
    finishRun(dir, run, report)
    expect(() => startRun(dir, 'planning:2026-W49')).toThrow()
    // The failed duplicate retains its newly acquired lock, even for a new fingerprint.
    expect(() => startRun(dir, 'changed-fingerprint')).toThrow()
  })
  it('keeps the next allocation possible after a completed run, with durable reports', () => {
    const dir = temp()
    const run = startRun(dir, 'one')
    const report = join(dir, 'report')
    writeFileSync(report, '{"status":"completed"}')
    finishRun(dir, run, report)
    expect(startRun(dir, 'two').id).not.toBe(run.id)
    expect(() => startRun(dir, '')).toThrow('allocation')
  })
})

describe.skipIf(process.env.BIRDBRAIN_PIPELINE_PROBES !== '1')('real bubblewrap boundaries', () => {
  it('kills a worker and its descendants at the deadline', async () => {
    const output = temp()
    expect(() =>
      sandbox({
        output,
        command: ['/runtime/node'],
        timeout: 100,
        args: [
          '-e',
          `
      require('child_process').spawn('/runtime/node', ['-e',
        "setTimeout(()=>require('fs').writeFileSync('/output/survived','bad'),300)"], {stdio:'ignore'})
      setInterval(()=>{},1000)
    `
        ]
      })
    ).toThrow('unavailable')
    await setTimeout(400)
    expect(() => readFileSync(join(output, 'survived'))).toThrow()
  })
  it('confines hostile reads, writes, inherited secrets, and symlink targets', () => {
    const host = temp()
    const work = temp()
    const input = temp()
    writeFileSync(join(host, 'canary'), 'host-only-sentinel')
    writeFileSync(join(input, 'contract'), 'untrusted issue')
    symlinkSync(join(host, 'canary'), join(work, 'escape'))
    const result = sandbox({
      work,
      input,
      command: ['/runtime/node'],
      args: [
        '-e',
        `
      const fs = require('fs')
      for (const path of [${JSON.stringify(join(host, 'canary'))}, '/work/escape']) {
        if (fs.existsSync(path)) throw Error('host read succeeded')
      }
      if (process.env.GH_TOKEN || process.env.DISPLAY || process.env.SSH_AUTH_SOCK) {
        throw Error('host environment leaked')
      }
      try { fs.writeFileSync('/input/contract', 'mutated'); process.exit(9) } catch {}
      fs.writeFileSync('/work/patch', fs.readFileSync('/input/contract'))
      console.log('isolated')
    `
      ]
    })
    expect(result.trim()).toBe('isolated')
    expect(readFileSync(join(work, 'patch'), 'utf8')).toBe('untrusted issue')
    expect(readFileSync(join(host, 'canary'), 'utf8')).toBe('host-only-sentinel')
    expect(readFileSync(join(input, 'contract'), 'utf8')).toBe('untrusted issue')
    expect(() => sandbox({ work, command: ['/bin/false'] })).toThrow('isolated worker failed')
    const link = join(host, 'link')
    symlinkSync(work, link)
    expect(() => sandbox({ work: link, command: ['/bin/true'] })).toThrow('real directory')
  })
  it('cannot reach the host loopback server', async () => {
    let requests = 0
    const server = createServer((_request, response) => {
      requests++
      response.end('answer')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('missing address')
      const result = sandbox({
        command: ['/runtime/node'],
        args: [
          '-e',
          `
        fetch('http://127.0.0.1:${address.port}').then(() => process.exit(9), () => console.log('blocked'))
      `
        ]
      })
      expect(result.trim()).toBe('blocked')
      expect(requests).toBe(0)
    } finally {
      server.close()
    }
  })
})
