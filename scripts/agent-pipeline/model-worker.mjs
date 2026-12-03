// This file is copied by the controller, never loaded from a candidate checkout.
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { resolve, sep } from 'node:path'

const args = JSON.parse(readFileSync(0, 'utf8'))
const target = resolve('/', args.path ?? '')
if (!['/work', '/input'].some((root) => target === root || target.startsWith(root + sep))) {
  throw new Error('read path must be inside the task snapshot')
}
const actual = await import('node:fs').then((fs) => fs.realpathSync(target))
if (!['/work', '/input'].some((root) => actual === root || actual.startsWith(root + sep))) {
  throw new Error('read symlink leaves the task snapshot')
}
let result
if (args.operation === 'list') {
  result = readdirSync(actual, { withFileTypes: true }).map((entry) => ({
    name: entry.name,
    directory: entry.isDirectory()
  }))
} else if (args.operation === 'grep') {
  if (typeof args.pattern !== 'string' || args.pattern.length > 500)
    throw new Error('invalid grep pattern')
  try {
    result = execFileSync(
      '/usr/bin/rg',
      ['-n', '--max-count', '40', '--max-columns', '300', '--', args.pattern, actual],
      { encoding: 'utf8', maxBuffer: 256 * 1024 }
    )
  } catch (error) {
    if (error.status !== 1) throw error
    result = ''
  }
} else if (args.operation === 'read') {
  if (!statSync(actual).isFile() || statSync(actual).size > 2 * 1024 * 1024)
    throw new Error('invalid bounded input file')
  const offset = args.offset ?? 0
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('invalid read offset')
  const text = readFileSync(actual, 'utf8')
  result = {
    text: text.slice(offset, offset + 128 * 1024),
    nextOffset: offset + 128 * 1024 < text.length ? offset + 128 * 1024 : null
  }
} else throw new Error('unknown read operation')
process.stdout.write(JSON.stringify(result))
