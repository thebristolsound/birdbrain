import { afterEach, describe, expect, it, vi } from 'vitest'

// What the verifier prints around its checks, read from the source of the CLI.
// tests/verifier/binary.test.ts covers the built binary and needs one to run.

const verifyEvidencePackage = vi.hoisted(() => vi.fn())
vi.mock('@shared/verify/evidencePackage', () => ({ verifyEvidencePackage }))

const argv = process.argv

afterEach(() => {
  process.argv = argv
  vi.restoreAllMocks()
})

// The CLI runs, prints and exits when it is imported. Line breaks are folded, so
// a test reads the sentence and not where it wraps.
async function runCli(...args: string[]): Promise<{ output: string; exitCode: unknown }> {
  let output = ''
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    output += String(chunk)
    return true
  })
  const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
  process.argv = ['node', 'birdbrain-verify', ...args]
  vi.resetModules()
  await import('../../src/verifier/cli')
  return { output: output.replace(/\s+/g, ' '), exitCode: exit.mock.lastCall?.[0] }
}

describe('verifier CLI text', () => {
  it('says in its help what a pass covers', async () => {
    const { output, exitCode } = await runCli('--help')

    expect(exitCode).toBe(0)
    expect(output).toContain(
      'A PASS means integrity + internal consistency: the manifest chain is valid, the bytes of ' +
        "every active exhibit in the package's scope match its entry, for each of them that has a " +
        'timestamp token in the chain, the enclosed token matches its entry and names the same ' +
        'content hash, and every timestamp over an entry of a chain names the hash of that ' +
        'entry. It is NOT a standalone authenticity claim.'
    )
  })

  it('says how to get a newer verifier when it is too old for the package', async () => {
    verifyEvidencePackage.mockReturnValue({
      pass: false,
      checks: [],
      unsupported: { reason: 'entry 3 is from a newer schema' }
    })
    const { output, exitCode } = await runCli('/some/package')

    expect(exitCode).toBe(3)
    expect(output).toContain('RESULT: VERIFIER TOO OLD — entry 3 is from a newer schema')
    expect(output).toContain(
      'Build a newer verifier from the Birdbrain source (VERIFY.md, Manifest schema version) ' +
        'and re-run.'
    )
    expect(output).not.toContain('README')
  })
})
