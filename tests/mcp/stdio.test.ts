import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { spawn } from 'child_process'
import { createHash } from 'crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { build } from 'esbuild'
import { closeDatabase, openDatabaseReadOnly } from '@main/services/db/core'
import { getCaseInventory } from '@main/services/exhibits'
import type { CaseInventory, InventoryExhibitRow } from '@shared/types'
import { seedCaseAwaitingRenumber, seedMcpUserData, type McpCase } from '../helpers/mcpCase'

vi.mock('@main/services/tlsCertChain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@main/services/tlsCertChain')>()
  return { ...actual, fetchCertChain: vi.fn(async () => null) }
})

// Every file under the data folder, by content hash. SQLite's -wal and -shm files are left
// out: a read-only connection creates them, with the WAL empty (see server.test.ts).
function folderFingerprint(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile() || /-(wal|shm)$/.test(entry.name)) continue
    const path = join(entry.parentPath, entry.name)
    out[path] = createHash('sha256').update(readFileSync(path)).digest('hex')
  }
  return out
}

const INITIALIZE = [
  {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'smoke', version: '0' }
    }
  },
  { jsonrpc: '2.0', method: 'notifications/initialized' }
]

interface Run {
  code: number | null
  stdout: string
  stderr: string
}

// The entry as a client launches it: its own process, under Electron as Node,
// speaking newline-delimited JSON-RPC on stdio. The bundle is built from the
// current source rather than read from out/, which the CI test job never builds.
describe('Birdbrain MCP server over stdio (ADR-0038)', () => {
  let tempDir: string
  let bundle: string
  let fixture: McpCase
  let awaiting: { caseId: string; captureId: string }

  function run(args: string[], messages: object[]): Promise<Run> {
    const env = { ...process.env }
    delete env.BIRDBRAIN_USER_DATA
    const child = spawn(process.execPath, [bundle, ...args], {
      env: { ...env, ELECTRON_RUN_AS_NODE: '1', NODE_PATH: join(process.cwd(), 'node_modules') }
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString()
      // Close stdin once every request has its response; the server then exits.
      const answered = stdout.split('\n').filter((line) => line.includes('"id"')).length
      if (answered === messages.filter((m) => 'id' in m).length) child.stdin.end()
    })
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()))
    for (const message of messages) child.stdin.write(JSON.stringify(message) + '\n')
    if (messages.length === 0) child.stdin.end()
    return new Promise((resolve) => child.on('close', (code) => resolve({ code, stdout, stderr })))
  }

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-mcp-stdio-'))
    fixture = await seedMcpUserData(tempDir)
    awaiting = await seedCaseAwaitingRenumber(tempDir)
    bundle = join(tempDir, 'mcp.cjs')
    await build({
      entryPoints: ['src/mcp/index.ts'],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node20',
      outfile: bundle,
      tsconfig: 'tsconfig.node.json',
      packages: 'external',
      logLevel: 'error'
    })
  })

  afterAll(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('refuses to start without a data folder', async () => {
    const { code, stdout, stderr } = await run([], [])

    expect(code).toBe(1)
    expect(stderr).toContain('No Birdbrain data folder given')
    expect(stdout).toBe('')
  })

  it('serves tool calls and writes only protocol messages to stdout', async () => {
    const { code, stdout, stderr } = await run(
      ['--user-data', tempDir],
      [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'smoke', version: '0' }
          }
        },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'verify_capture', arguments: { captureId: fixture.captureId } }
        }
      ]
    )

    expect(stderr).toBe('')
    expect(code).toBe(0)
    const lines = stdout.trim().split('\n')
    expect(lines).toHaveLength(2)
    const [initialized, verified] = lines.map(
      (line) =>
        JSON.parse(line) as {
          id: number
          result: { serverInfo?: { name: string }; content?: Array<{ text: string }> }
        }
    )
    expect([initialized.id, verified.id]).toEqual([1, 2])
    expect(initialized.result.serverInfo?.name).toBe('birdbrain')
    expect(JSON.parse(verified.result.content![0].text)).toMatchObject({
      captureId: fixture.captureId,
      status: 'verified'
    })
  })

  it('serves list_exhibits from the real process', async () => {
    const { stdout } = await run(
      ['--user-data', tempDir],
      [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'smoke', version: '0' }
          }
        },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'list_exhibits', arguments: { caseId: fixture.caseId } }
        }
      ]
    )
    const listed = JSON.parse(stdout.trim().split('\n')[1]) as {
      error?: unknown
      result?: { isError?: boolean }
    }
    expect(JSON.stringify(listed)).not.toContain('Settings not initialized')
    expect(listed.error).toBeUndefined()
    expect(listed.result?.isError).not.toBe(true)
  })

  // The app's read is this test process's own: the seed loaded settings from the same folder.
  it("answers the app's inventory and writes nothing, with or without usable settings", async () => {
    const settingsPath = join(tempDir, 'settings.json')
    const saved = readFileSync(settingsPath, 'utf-8')
    const states: Array<[string, string | null, string | undefined]> = [
      ['the saved name', saved, undefined],
      ['no settings file', null, 'operator_name_required'],
      [
        'a settings file the app rejects',
        JSON.stringify({ operatorName: 'Test Operator', theme: 'neon' }),
        'operator_name_required'
      ]
    ]
    const caseIds = [fixture.caseId, awaiting.caseId]

    try {
      for (const [label, file, reason] of states) {
        if (file === null) rmSync(settingsPath)
        else writeFileSync(settingsPath, file)
        const before = folderFingerprint(tempDir)

        const { code, stdout, stderr } = await run(
          ['--user-data', tempDir],
          [
            ...INITIALIZE,
            ...caseIds.map((caseId, i) => ({
              jsonrpc: '2.0',
              id: i + 2,
              method: 'tools/call',
              params: { name: 'list_exhibits', arguments: { caseId } }
            }))
          ]
        )

        expect({ label, code, stderr }).toEqual({ label, code: 0, stderr: '' })
        expect(folderFingerprint(tempDir), label).toEqual(before)
        expect(existsSync(settingsPath), label).toBe(file !== null)
        const served = stdout
          .trim()
          .split('\n')
          .slice(1)
          .map((line) => {
            const { result } = JSON.parse(line) as {
              result: { isError?: boolean; content: Array<{ text: string }> }
            }
            expect(result.isError, label).toBeFalsy()
            return JSON.parse(result.content[0].text) as CaseInventory
          })
        openDatabaseReadOnly(join(tempDir, 'birdbrain.db'))
        const app = caseIds.map((caseId) => getCaseInventory(caseId))
        closeDatabase()
        expect(served, label).toEqual(app)
        const row = served[1].rows.find(
          (r): r is InventoryExhibitRow => r.id === awaiting.captureId
        )
        expect(row?.unnumberedReason, label).toBe(reason)
      }
    } finally {
      writeFileSync(settingsPath, saved)
    }
  })
})
