// The command words of a POSIX shell script, read without running it, so a
// command on a path no test takes is found too. It knows the shell verify.sh is
// written in: no here-documents, no backquotes, and it throws on either.

export interface ShellCommands {
  commands: Set<string>
  functions: Set<string>
}

/** After one of these a command can still follow. */
const PREFIXES = new Set('! { } if then elif else fi while until do done'.split(' '))

export function shellCommands(script: string): ShellCommands {
  const commands = new Set<string>()
  const functions = new Set<string>()
  let at = 0

  const unsupported = (what: string): never => {
    throw new Error(`${what} at: ${script.slice(at, at + 40)}`)
  }

  /** Reads `$...`; what a substitution runs is recorded, and its text is not returned. */
  const expansion = (): void => {
    if (script.startsWith('$((', at)) {
      at += 3
      for (let depth = 0; depth > 0 || !script.startsWith('))', at);) {
        if (at >= script.length) unsupported('unclosed arithmetic')
        if (script[at] === '$') expansion()
        else {
          if (script[at] === '(') depth++
          if (script[at] === ')') depth--
          at++
        }
      }
      at += 2
    } else if (script.startsWith('$(', at)) {
      at += 2
      list(true)
    } else if (script.startsWith('${', at)) {
      at += 2
      while (script[at] !== '}') {
        if (at >= script.length) unsupported('unclosed parameter')
        if (script[at] === '$') expansion()
        else if (script[at] === '"') doubleQuoted()
        else at += script[at] === '\\' ? 2 : 1
      }
      at++
    } else at++
  }

  const doubleQuoted = (): void => {
    for (at++; script[at] !== '"';) {
      if (at >= script.length) unsupported('unclosed quote')
      if (script[at] === '`') unsupported('backquote')
      if (script[at] === '$') expansion()
      else at += script[at] === '\\' ? 2 : 1
    }
    at++
  }

  /** Reads one word and returns it as written, with quoted text reduced to its content. */
  const word = (): string => {
    let text = ''
    while (at < script.length && !/[\s;&|()<>]/.test(script[at])) {
      const start = at
      if (script[at] === '`') unsupported('backquote')
      if (script[at] === "'") {
        at = script.indexOf("'", at + 1) + 1
        if (at === 0) unsupported('unclosed quote')
        text += script.slice(start + 1, at - 1)
        continue
      }
      if (script[at] === '"') doubleQuoted()
      else if (script[at] === '$') expansion()
      else at += script[at] === '\\' ? 2 : 1
      text += script.slice(start, at)
    }
    return text
  }

  /** Reads commands to the end, or to the parenthesis that closes a substitution. */
  function list(nested: boolean): void {
    let expectsCommand = true
    let command = ''
    const cases: Array<'subject' | 'pattern' | 'body'> = []
    while (at < script.length) {
      const char = script[at]
      const inCase = cases[cases.length - 1]
      if (char === '\\' && script[at + 1] === '\n') at += 2
      else if (char === '#') while (at < script.length && script[at] !== '\n') at++
      else if (char === '<' || char === '>') {
        if (script.startsWith('<<', at)) unsupported('here-document')
        while (/[<>&]/.test(script[at])) at++
        while (script[at] === ' ') at++
        word()
      } else if (char === ')') {
        at++
        if (inCase === 'pattern') cases[cases.length - 1] = 'body'
        else if (nested) return
        expectsCommand = true
      } else if (/[\n;&|(]/.test(char)) {
        if (script.startsWith(';;', at)) {
          cases[cases.length - 1] = 'pattern'
          at++
        }
        at++
        expectsCommand = true
      } else if (/\s/.test(char)) at++
      else {
        const text = word()
        if (/^\d+$/.test(text) && /[<>]/.test(script[at] ?? '')) continue
        if (inCase === 'subject') {
          if (text === 'in') cases[cases.length - 1] = 'pattern'
        } else if (text === 'esac' && (expectsCommand || inCase === 'pattern')) {
          cases.pop()
        } else if (inCase === 'pattern') continue
        else if (!expectsCommand) {
          if (command === 'trap') {
            for (const name of shellCommands(text).commands) commands.add(name)
            command = ''
          }
        } else if (text === 'case') cases.push('subject')
        else if (script.startsWith('()', at)) {
          functions.add(text)
          at += 2
        } else if (!PREFIXES.has(text) && !/^\w+=/.test(text)) {
          command = text
          // `for` names a variable and its words; the next command follows `do`.
          if (text !== 'for') commands.add(text)
          expectsCommand = false
        }
      }
    }
    if (nested) unsupported('unclosed substitution')
  }

  list(false)
  return { commands, functions }
}
