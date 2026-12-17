import { execFileSync } from 'child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

// A leaf for 127.0.0.1 from a test authority made for this run. No key material is committed.
export function makeTestCertificate(): { key: string; cert: string; ca: string } {
  const dir = mkdtempSync(join(tmpdir(), 'birdbrain-tr-tls-'))
  const run = (args: string[]) => execFileSync('openssl', args, { stdio: 'pipe', cwd: dir })
  const key = ['-newkey', 'rsa:2048', '-nodes']
  try {
    run(
      ['req', '-x509', ...key, '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '2'].concat([
        '-subj',
        '/CN=Birdbrain Test CA'
      ])
    )
    run(['req', ...key, '-keyout', 'leaf.key', '-out', 'leaf.csr', '-subj', '/CN=127.0.0.1'])
    writeFileSync(join(dir, 'leaf.ext'), 'subjectAltName=IP:127.0.0.1\n')
    run(
      ['x509', '-req', '-in', 'leaf.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key'].concat([
        '-CAcreateserial',
        '-out',
        'leaf.pem',
        '-days',
        '2',
        '-extfile',
        'leaf.ext'
      ])
    )
    return {
      key: readFileSync(join(dir, 'leaf.key'), 'utf8'),
      cert: readFileSync(join(dir, 'leaf.pem'), 'utf8'),
      ca: readFileSync(join(dir, 'ca.pem'), 'utf8')
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
