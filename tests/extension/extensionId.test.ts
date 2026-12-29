// Chrome derives an extension's ID from the public key in its manifest: the first 16 bytes of the
// key's SHA-256, written in the letters a to p. The Capture Server answers only the ID the
// constant names (#930), so a key changed alone would shut the Companion out.
import { createHash } from 'crypto'
import { readFileSync } from 'fs'
import { join } from 'path'
import { expect, it } from 'vitest'
import { COMPANION_EXTENSION_ID } from '@shared/constants'

it('pins the ID that the manifest key gives', () => {
  const manifest = readFileSync(join(__dirname, '../../extension/manifest.json'), 'utf-8')
  const { key } = JSON.parse(manifest) as { key: string }
  const digest = createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex')
  const id = [...digest.slice(0, 32)].map((digit) => 'abcdefghijklmnop'[parseInt(digit, 16)])
  expect(COMPANION_EXTENSION_ID).toBe(id.join(''))
})
