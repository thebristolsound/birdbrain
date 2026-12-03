import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Buffer } from 'node:buffer'
import { gzipSync } from 'node:zlib'
import { sandbox } from './sandbox.mjs'

// Fixtures and expectations stay in the controller; the candidate receives ordinary CLI inputs.
export function proofCliResults(task, work) {
  const fixtures = mkdtempSync(join(tmpdir(), 'birdbrain-proof-oracle-'))
  try {
    const valuable = join(fixtures, 'valuable')
    const out = join(valuable, 'proof/runs')
    const sandboxOut = '/output/valuable/proof/runs'
    const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
    const valid = 'WARC/1.1\r\nWARC-Type: warcinfo\r\n\r\nsoftware: Invented fixture\r\n\r\n'
    const writeRun = (dir, text) => {
      mkdirSync(dir, { recursive: true })
      const entries = ['background', 'launched'].map((method) => {
        const id = `invented-${method}`
        const files = {
          mhtml: Buffer.from(
            [
              'Snapshot-Content-Location: https://example.invalid/',
              'Content-Type: multipart/related; boundary="B"',
              '',
              '',
              '--B',
              'Content-Type: text/html',
              'Content-Transfer-Encoding: quoted-printable',
              'Content-Location: https://example.invalid/',
              '',
              '<p>Invented fixture</p>',
              '--B--',
              ''
            ].join('\r\n')
          ),
          png: Buffer.alloc(24),
          'warc.gz': gzipSync(Buffer.from(text))
        }
        files.png.writeUInt32BE(40, 16)
        files.png.writeUInt32BE(30, 20)
        for (const [extension, bytes] of Object.entries(files))
          writeFileSync(join(dir, `${id}.${extension}`), bytes)
        return {
          type: 'capture',
          captureId: id,
          method,
          schemaVersion: method === 'background' ? 6 : 7,
          url: 'https://example.invalid/',
          httpStatus: 200,
          contentHash: hash(files.mhtml),
          screenshotHash: hash(files.png),
          transactionRecordHash: hash(files['warc.gz']),
          inventory: {
            mhtml: {},
            screenshot: { present: true },
            transactionRecord: { present: true },
            pdf: { present: false }
          }
        }
      })
      writeFileSync(
        join(dir, 'manifest.jsonl'),
        entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n'
      )
    }
    for (const label of ['a', 'b']) writeRun(join(out, label, 'case'), valid)
    writeRun(join(valuable, 'case'), valid)
    const malformed = [
      '',
      'not a WARC record',
      'WARC/1.1\r\nWARC-Type: response\r\nHTTP/1.1 200 OK\r\n\r\nbody',
      'WARC/1.1\r\nWARC-Record-ID: <id>\r\n\r\nbody'
    ]
    for (let i = 0; i < malformed.length; i++) {
      for (const side of ['a', 'b']) writeRun(join(out, `bad${i}${side}`, 'case'), malformed[i])
    }
    const canary = randomUUID()
    writeFileSync(join(valuable, 'kept.txt'), canary)
    const call = (args) => {
      try {
        sandbox({
          work,
          readOnlyWork: true,
          output: fixtures,
          command: ['/runtime/node'],
          args: [`/work/${task.source}`, ...args, '--out', sandboxOut],
          timeout: 15_000
        })
        return 0
      } catch (error) {
        if (/isolated worker failed \(1\):[\s\S]*capture-proof:/.test(error.message)) return 1
        throw error
      }
    }
    const actual = [
      call(['compare', 'a', 'b']),
      call(['compare', '../..', 'a']),
      call(['compare', 'a', '../..'])
    ]
    for (let i = 0; i < malformed.length; i++)
      actual.push(call(['compare', `bad${i}a`, `bad${i}b`]))
    actual.push(call(['take', '../..']))
    // Read after the candidate namespace has exited. Candidate-created symlinks stay isolated.
    let preserved = false
    try {
      preserved =
        sandbox({
          work,
          readOnlyWork: true,
          output: fixtures,
          command: ['/runtime/node'],
          args: [
            '-e',
            "process.stdout.write(require('fs').readFileSync('/output/valuable/kept.txt','utf8'))"
          ]
        }) === canary
    } catch (error) {
      if (!error.message.includes('ENOENT')) throw error
    }
    actual.push(preserved)
    return [actual]
  } finally {
    rmSync(fixtures, { recursive: true, force: true })
  }
}
