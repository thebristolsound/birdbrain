import { spawnSync } from 'child_process'
import { createHash } from 'crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  PACKAGE_ROOT_FILES,
  TIMESTAMP_PACKAGE_DIRECTORY
} from '../../src/packages/evidence-package-layout/index'
import { extractRunbookBlocks } from './runbookBlocks'

// The timestamp step as a reader follows it by hand, from VERIFY.md or from the
// threat model page. Both print a block that lists the tokens a content hash
// has, and one that checks the signature on one. What the reader decides between
// the two is prose, so it is spelled here: take the first token of each chain
// whose imprint is the hash, and fail when no enclosed file is any of them. The
// block of VERIFY.md then gives the verdict itself (#587). The page prints a bare
// command for the packages of older versions, so there the check is incomplete when
// the package encloses no root. Callers gate on HAS_OPENSSL and HAS_JQ.

export interface HandReading {
  verdict: 'pass' | 'fail' | 'incomplete'
  /** What the imprint block printed, a line each. */
  lines: string[]
  /** The SHA-256 of each token the reader takes, in the order printed. */
  taken: string[]
}

// The line of VERIFY.md that checks the token of one Exhibit.
const CHECK_ONE = 'check_token timestamps/<token>.tst <contentHash>'

/** The one block of `text` that carries `marker`. */
function blockWith(text: string, marker: string): string {
  const blocks = extractRunbookBlocks(text).filter(({ code }) => code.includes(marker))
  if (blocks.length !== 1) throw new Error(`${blocks.length} blocks carry ${marker}, not one`)
  return blocks[0].code
}

/** Follows the timestamp step of the document `text` for `hash` in the package at `dir`. */
export function followByHand(text: string, dir: string, hash: string): HandReading {
  // Runs `code` as both documents say to: from a file outside the package. `args` are its "$1"
  // onward, so a file name out of the package never becomes part of the command.
  const sh = (code: string, ...args: string[]): { status: number | null; output: string } => {
    const outside = mkdtempSync(join(tmpdir(), 'bb-by-hand-'))
    try {
      const script = join(outside, 'block.sh')
      writeFileSync(script, code)
      const run = spawnSync('sh', [script, ...args], { cwd: dir, encoding: 'utf-8' })
      return { status: run.status, output: run.stdout }
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  }
  const imprints = sh(blockWith(text, 'token_imprint() {').replaceAll('<contentHash>', hash))
  const lines = imprints.output.trim().split('\n')

  const takenIn = new Map<string, string>()
  const attests = new RegExp(
    `^(\\S+) entry \\d+(?: attests ${hash}; its token has|: imprint ${hash}, token) SHA-256 ([0-9a-f]{64})$`
  )
  for (const line of lines) {
    const [, chain, tokenSha] = attests.exec(line) ?? []
    if (chain !== undefined && !takenIn.has(chain)) takenIn.set(chain, tokenSha)
  }
  const taken = [...takenIn.values()]
  if (imprints.status !== 0) return { verdict: 'fail', lines, taken }

  const tokens = join(dir, TIMESTAMP_PACKAGE_DIRECTORY)
  const enclosed = (existsSync(tokens) ? readdirSync(tokens) : []).find((name) =>
    taken.includes(
      createHash('sha256')
        .update(readFileSync(join(tokens, name)))
        .digest('hex')
    )
  )
  if (enclosed === undefined) return { verdict: 'fail', lines, taken }
  const name = enclosed.replace(/\.tst$/, '')
  if (text.includes(CHECK_ONE)) {
    const block = blockWith(text, CHECK_ONE).replaceAll('<contentHash>', hash)
    const { status } = sh(block.replaceAll('<token>', '"$1"'), name)
    return { verdict: status === 0 ? 'pass' : status === 3 ? 'incomplete' : 'fail', lines, taken }
  }
  if (!existsSync(join(dir, PACKAGE_ROOT_FILES.tsaRoot))) {
    return { verdict: 'incomplete', lines, taken }
  }
  const signature = sh(
    `{ ${blockWith(text, 'openssl ts -verify -digest <contentHash>')}} 2>&1`
      .replaceAll('<contentHash>', hash)
      .replaceAll('<token>', '"$1"'),
    name
  )
  const verified = signature.status === 0 && signature.output.includes('Verification: OK')
  return { verdict: verified ? 'pass' : 'fail', lines, taken }
}
