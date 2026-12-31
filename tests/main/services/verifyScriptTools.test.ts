import { describe, expect, it } from 'vitest'
import { VERIFY_SCRIPT } from '@main/services/verifyScript'
import { shellCommands } from '../../helpers/shellCommands'

// verify.sh says it names every tool it uses and exits 2 without one. A tool it
// runs and does not name breaks that: where the tool is missing, a check reports
// a failure or skips its work instead (#1517).

const BUILTINS = [
  ...['[', ':', 'break', 'cd', 'command', 'continue', 'exec', 'exit', 'printf', 'read'],
  ...['return', 'set', 'shift', 'trap']
]

/** The tools `script` runs: every command word that is no builtin and no function of its own. */
function toolsRun(script: string): string[] {
  const { commands, functions } = shellCommands(script)
  const own = new Set([...BUILTINS, ...functions])
  return [...commands].filter((name) => !own.has(name)).sort()
}

/**
 * The command words the script takes from its parameters: a path helper bind_content_address is
 * given, and what each_service runs for each known service.
 */
const PASSED_IN = ['$4', '"$@"']

const names = (list: string): string[] =>
  list
    .replace(/\(or (\w+)(?:, on macOS)?\)/, ', $1')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '')
    .sort()

describe('the tools verify.sh declares', () => {
  const header = VERIFY_SCRIPT.match(/# REQUIRED TOOLS\.[^:]*:\n((?:# {3}\S.*\n)+)/)?.[1] ?? ''
  const message = VERIFY_SCRIPT.match(/: needs (.*)\.\\n' >&2/)?.[1] ?? ''
  const used = toolsRun(VERIFY_SCRIPT).filter((name) => !PASSED_IN.includes(name))

  it('are the whole of what it runs: a command passed in is a function of its own', () => {
    const { functions } = shellCommands(VERIFY_SCRIPT)
    const passed = [...VERIFY_SCRIPT.matchAll(/\bbind_content_address "\$\w+" "\$\w+" \w+ (\w+)/g)]
    expect(passed).toHaveLength(VERIFY_SCRIPT.match(/\bbind_content_address (?!\()/g)?.length ?? 0)
    expect(passed.length).toBeGreaterThan(0)
    const perService = [...VERIFY_SCRIPT.matchAll(/^ *each_service (\w+)$/gm)]
    expect(perService).toHaveLength(VERIFY_SCRIPT.match(/\beach_service (?!\()/g)?.length ?? 0)
    expect(perService.length).toBeGreaterThan(0)
    for (const [call, helper] of [...passed, ...perService]) {
      expect(functions, call).toContain(helper)
    }
  })

  it('are the tools it runs, in the header list and in the message of exit 2', () => {
    expect(used).toContain('openssl')
    expect(names(header.replace(/^#/gm, '').replace(/\.\s*$/, ''))).toEqual(used)
    expect(names(message)).toEqual(used)
  })

  it('are each checked for before any check runs', () => {
    // shasum stands in for sha256sum, which is the one the script asks for.
    const needed = [...VERIFY_SCRIPT.matchAll(/^ *need (\w+)$/gm)].map(([, name]) => name)
    expect([...needed, 'shasum'].sort()).toEqual(used)
  })

  it('would not hold a tool the script runs from any place a command can stand', () => {
    const places = [
      'sed 1',
      'x=$(sed 1)',
      'x="a $(sed "b") c"',
      'printf a | sed 1',
      'if ! sed 1; then :; fi',
      '[ -f a ] && sed 1',
      'f() { sed 1; }',
      'case "$1" in a | b) sed 1 ;; esac',
      'case "$1" in a) : ;; *) sed 1 ;; esac',
      'LC_ALL=C sed 1',
      '>out 2>&1 sed 1',
      "trap 'sed 1' EXIT",
      'while read -r a; do sed 1; done <in',
      'x=$(($(sed 1) + 1))',
      'x=${y:-$(sed 1)}'
    ]
    for (const place of places) expect(toolsRun(place), place).toEqual(['sed'])
    // Nor would it name a word that is only text or an argument.
    for (const text of ["printf 'sed; sed'", '# sed', 'printf %s sed', ': "sed | sed"']) {
      expect(toolsRun(text), text).toEqual([])
    }
  })
})
