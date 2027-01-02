import { createCipheriv, createHash, pbkdf2Sync } from 'crypto'
import { mkdirSync } from 'fs'
import { dirname } from 'path'
import Database from 'better-sqlite3'

// Builds a Chromium cookie file with invented cookies, encrypted as the browser encrypts them.

export const chromiumKey = (secret: string, iterations = 1): Buffer =>
  pbkdf2Sync(secret, 'saltysalt', iterations, 16, 'sha1')

export interface CookieFixture {
  host: string
  name: string
  value: string
  // No key leaves the value unencrypted, as in a browser with no encryption.
  key?: Buffer
  prefix?: string
  // Replaces the encrypted bytes, for a value no key opens.
  encrypted?: Buffer
  path?: string
  // Seconds since the Unix epoch; absent is a session cookie.
  expires?: number
  secure?: boolean
  httpOnly?: boolean
  sameSite?: number
  partition?: string
}

export interface StoreFixture {
  version?: number
  // False for a table from before partitioned cookies.
  partitions?: boolean
  walMode?: boolean
}

function encrypt(cookie: CookieFixture, version: number): Buffer {
  const { key, host, value, prefix = 'v10' } = cookie
  if (cookie.encrypted) return cookie.encrypted
  if (!key) return Buffer.alloc(0)
  const cipher = createCipheriv('aes-128-cbc', key, Buffer.alloc(16, ' '))
  const hash = version >= 24 ? createHash('sha256').update(host).digest() : Buffer.alloc(0)
  return Buffer.concat([
    Buffer.from(prefix),
    cipher.update(Buffer.concat([hash, Buffer.from(value)])),
    cipher.final()
  ])
}

export function writeChromiumCookies(
  file: string,
  cookies: readonly CookieFixture[],
  { version = 24, partitions = true, walMode = false }: StoreFixture = {}
): void {
  mkdirSync(dirname(file), { recursive: true })
  const db = new Database(file)
  try {
    if (walMode) db.pragma('journal_mode = WAL')
    db.exec(`
      CREATE TABLE meta(key LONGVARCHAR NOT NULL UNIQUE PRIMARY KEY, value LONGVARCHAR);
      CREATE TABLE cookies(
        host_key TEXT NOT NULL, ${partitions ? 'top_frame_site_key TEXT NOT NULL,' : ''}
        name TEXT NOT NULL, value TEXT NOT NULL, encrypted_value BLOB NOT NULL,
        path TEXT NOT NULL, expires_utc INTEGER NOT NULL, is_secure INTEGER NOT NULL,
        is_httponly INTEGER NOT NULL, samesite INTEGER NOT NULL
      );
    `)
    db.prepare("INSERT INTO meta VALUES ('version', ?)").run(String(version))
    const columns = ['host_key', ...(partitions ? ['top_frame_site_key'] : [])]
    const insert = db.prepare(
      `INSERT INTO cookies (${columns.join(', ')}, name, value, encrypted_value, path, expires_utc,
         is_secure, is_httponly, samesite)
       VALUES (${columns.map(() => '?').join(', ')}, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    for (const cookie of cookies) {
      const encrypted = encrypt(cookie, version)
      const expires = cookie.expires
      insert.run(
        cookie.host,
        ...(partitions ? [cookie.partition ?? ''] : []),
        cookie.name,
        encrypted.length > 0 ? '' : cookie.value,
        encrypted,
        cookie.path ?? '/',
        expires === undefined ? 0 : BigInt(expires + 11_644_473_600) * 1_000_000n,
        cookie.secure ? 1 : 0,
        cookie.httpOnly ? 1 : 0,
        cookie.sameSite ?? -1
      )
    }
  } finally {
    db.close()
  }
}
