// Reads a shell command on stdin and prints one simple command per line, split on unquoted
// ; & | and newlines, with each $(...) on a line of its own. Text it cannot follow (a heredoc, a
// backtick, an unclosed quote) comes out whole on one line, so check.sh can only block more.
import { readFileSync } from 'fs'

const s = readFileSync(0, 'utf8')
const out = [],
  stack = []
let cur = '',
  quote = '',
  depth = 0
for (let i = 0; i < s.length; i++) {
  const c = s[i]
  if (quote === "'") {
    cur += c === '\n' ? ' ' : c
    if (c === quote) quote = ''
  } else if (c === '\\') {
    const next = s[++i] ?? ''
    cur += next === '\n' ? ' ' : c + next
  } else if (c === '$' && s[i + 1] === '(') {
    i++
    stack.push([cur, quote, depth])
    cur = ''
    quote = ''
    depth = 0
  } else if (quote) {
    cur += c === '\n' ? ' ' : c
    if (c === quote) quote = ''
  } else if (c === '"' || c === "'") {
    quote = c
    cur += c
  } else if (c === '#' && (i === 0 || /[\s;&|(]/.test(s[i - 1]))) {
    while (i + 1 < s.length && s[i + 1] !== '\n') i++
  } else if (c === ')' && depth === 0 && stack.length) {
    out.push(cur)
    ;[cur, quote, depth] = stack.pop()
    cur += '$()'
  } else if (c === '&' && ('>' === s[i - 1] || '<' === s[i - 1] || s[i + 1] === '>')) {
    cur += c
  } else if (';&|\n'.includes(c)) {
    out.push(cur)
    cur = ''
  } else {
    if (c === '(') depth++
    if (c === ')' && depth > 0) depth--
    cur += c
  }
}
out.push(cur)
const followed = !quote && !stack.length && !s.includes('<<') && !s.includes('`')
const whole = s.replace(/\\?\n/g, ' ')
process.stdout.write((followed ? out : [whole]).join('\n') + '\n')
