import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { ESLint } from 'eslint'

// ESLint loads the whole configuration and the TypeScript parser on first use,
// which takes seconds when other sessions share the cores.
vi.setConfig({ testTimeout: 60_000 })

const REPO = join(__dirname, '..')
const RULE = 'no-restricted-globals'

// The lines of `code` the repository's own configuration reports the rule on
// as an error, as if the code sat at `file`. A warning does not fail lint.
async function restrictedLines(code: string, file: string): Promise<number[]> {
  const eslint = new ESLint({ cwd: REPO })
  const [result] = await eslint.lintText(code, { filePath: join(REPO, file) })
  return result.messages
    .filter((message) => message.ruleId === RULE && message.severity === 2)
    .map((message) => message.line)
}

// The tool report package reads bytes it was handed and reaches nothing
// (ADR-0061). This rule refuses the bare and `globalThis.` forms of the network
// globals and `process` in its production files; .dependency-cruiser.cjs
// refuses the imports (tests/toolReportBoundaries.test.ts).
describe('the tool report globals lint rule', () => {
  const CODE = [
    "void fetch('https://probe.example/')",
    "void globalThis.fetch('https://probe.example/')",
    'void new XMLHttpRequest()',
    "void new WebSocket('wss://probe.example/')",
    "void new EventSource('https://probe.example/')",
    'void process.env',
    'void globalThis.process',
    "void new globalThis.WebSocket('wss://probe.example/')",
    'void new globalThis.XMLHttpRequest()',
    "void new globalThis.EventSource('https://probe.example/')",
    'void new TextDecoder()',
    'void JSON.parse("1")'
  ].join('\n')

  it.each([
    'src/packages/tool-report/index.ts',
    'src/packages/tool-report/lib/probe.ts',
    'src/packages/tool-report/lib/probe.tsx',
    'src/packages/tool-report/lib/deep/probe.ts'
  ])('fails each network global and process in %s', async (file) => {
    expect(await restrictedLines(CODE, file)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  })

  // The forms the rule does not report, which review has to catch.
  it('reports nothing for another global object or an aliased globalThis', async () => {
    const unreported = [
      "void global.fetch('https://probe.example/')",
      "void window.fetch('https://probe.example/')",
      "void self.fetch('https://probe.example/')",
      'const alias = globalThis',
      "void alias.fetch('https://probe.example/')",
      'const { fetch: renamed } = globalThis',
      "void renamed('https://probe.example/')"
    ].join('\n')
    const file = 'src/packages/tool-report/lib/probe.ts'
    expect(await restrictedLines(unreported, file)).toEqual([])
  })

  it.each([
    'src/packages/tool-report/tests/probe.test.ts',
    'src/packages/tool-report/tests/helpers.ts'
  ])("leaves the package's tests alone, in %s", async (file) => {
    expect(await restrictedLines(CODE, file)).toEqual([])
  })

  it.each(['src/packages/example/lib/probe.ts', 'src/main/probe.ts', 'src/shared/probe.ts'])(
    'does not apply outside the package, in %s',
    async (file) => {
      expect(await restrictedLines(CODE, file)).toEqual([])
    }
  )
})
