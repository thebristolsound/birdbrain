import { writeFileSync } from 'fs'
import { join } from 'path'
import { randomBytes } from 'crypto'
import { logger } from '@main/services/logger'

// The app's own token for the Capture Server, new at each launch. Versions before #2379 kept one
// for the life of the installation and gave it to any local program or extension that asked, so
// one read back from the file would let those callers in without pairing. The file is for the
// end-to-end tests; the app's self-test reads the token from memory, and the browser extension has
// its own session tokens (companionPairing.ts).
//
// The token is written as plain hex. Unlike the signing key (signingKey.ts), it does not go
// through Electron's safeStorage. Decided in #1368: any process that can read this file can
// already read the database beside it in userData and, unless the operator configures another
// storage directory, the captures.
const TOKEN_FILENAME = 'server-token'

const token = (): string => randomBytes(32).toString('hex')

let currentToken = token()

export function initServerToken(userDataPath: string): void {
  currentToken = token()
  try {
    writeFileSync(join(userDataPath, TOKEN_FILENAME), currentToken, {
      encoding: 'utf-8',
      mode: 0o600
    })
  } catch (err) {
    logger.warn('serverToken', 'serverToken.token_persist_failed', undefined, err)
  }
}

export function getServerToken(): string {
  return currentToken
}
