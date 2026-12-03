import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, readlinkSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export function scanTree(root, allowed) {
  const files = Object.create(null)
  const sources = Object.create(null)
  const walk = (prefix = '') => {
    for (const name of readdirSync(join(root, prefix)).sort()) {
      const relative = prefix ? `${prefix}/${name}` : name
      const path = join(root, relative)
      const stat = lstatSync(path)
      if (stat.isDirectory()) {
        walk(relative)
        continue
      }
      if (Object.keys(files).length >= 20_000 || stat.size > 64 * 1024 * 1024) {
        throw new Error('replay tree exceeds its ceiling')
      }
      if (stat.isSymbolicLink()) files[relative] = `link:${readlinkSync(path)}`
      else if (stat.isFile()) {
        const bytes = readFileSync(path)
        files[relative] = `${stat.mode & 0o777}:${createHash('sha256').update(bytes).digest('hex')}`
        if (allowed.includes(relative)) {
          if (bytes.length > 256 * 1024) throw new Error('candidate source exceeds 256 KiB')
          sources[relative] = bytes.toString('base64')
        }
      } else throw new Error('unsupported replay file')
    }
  }
  walk()
  return { files, sources }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(scanTree('/work', JSON.parse(process.argv[2]))))
}
