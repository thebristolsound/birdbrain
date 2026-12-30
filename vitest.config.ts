import { defineConfig } from 'vitest/config'
import { resolve } from 'path'
import react from '@vitejs/plugin-react'
import babel from '@rolldown/plugin-babel'
import { reactCompilerBabel } from './scripts/react-compiler'
import { WeightedShardSequencer } from './scripts/weighted-shard-sequencer'

// Vitest's defaults are 5 s per test and 10 s per hook. Under the full suite with coverage,
// tests that take about 100 ms alone have crossed both (evidencePackage, export),
// and each miss cost a two-minute preflight rerun. A hang still fails, just later. Set per
// project: `extends: false` below means a root-level value would not reach them.
const TEST_TIMEOUT_MS = 15_000
const HOOK_TIMEOUT_MS = 30_000

// A CI shard job runs one part of the suite and writes a blob for the merge job. Its coverage
// is partial, so it writes no report and checks no threshold: the merge job does both over
// the whole suite. The variable alone must not switch thresholds off, since a merge or an
// unsharded run that inherited it would then pass with no gate. It counts only on a command
// line that carries --shard and no --merge-reports.
const hasFlag = (name: string) =>
  process.argv.some((arg) => arg === name || arg.startsWith(`${name}=`))
const isShardRun =
  process.env.BIRDBRAIN_VITEST_SHARD === '1' && hasFlag('--shard') && !hasFlag('--merge-reports')

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@main': resolve(__dirname, 'src/main'),
      '@shared': resolve(__dirname, 'src/shared'),
      '@renderer': resolve(__dirname, 'src/renderer'),
      '@extension': resolve(__dirname, 'extension/src')
    }
  },
  test: {
    globals: true,
    environment: 'node',
    include: ['tests/**/*.test.{ts,tsx}', 'src/packages/**/tests/**/*.test.{ts,mts,cts,tsx}'],
    // Splits a --shard run by recorded duration. An unsharded run never calls it.
    sequence: { sequencer: WeightedShardSequencer },
    coverage: {
      // The v8 provider, with the two changes that make coverage merged from shards equal
      // coverage from one run. The module's header gives the defect.
      provider: 'custom',
      customProviderModule: './scripts/shard-v8-coverage-provider',
      // 'json' emits coverage-final.json (per-statement hit counts), which
      // scripts/diff-coverage.mjs needs to score only the lines a PR changed.
      reporter: ['text', 'html', 'json-summary', 'json'],
      reportsDirectory: 'coverage',
      include: [
        'src/main/**/*.ts',
        'src/mcp/**/*.ts',
        'src/shared/**/*.ts',
        'src/renderer/**/*.{ts,tsx}',
        'src/packages/**/*.{ts,mts,cts}',
        'src/preload/**/*.ts',
        'extension/src/**/*.{ts,tsx}',
        // Of scripts/, only these are scored; the rest stays out. The ruling on #1139 adds just the
        // two trees above, and #1060, on the unscored scripts, was closed as not planned.
        'scripts/coverage-badge.mjs',
        'scripts/shared-case-session/lib/**/*.mjs',
        'scripts/ci/**/*.mjs',
        'scripts/slop-audit/**/*.mjs',
        'scripts/repo-health/**/*.mjs',
        'scripts/roadmap/**/*.mjs',
        'scripts/test-reliability/**/*.mjs',
        'scripts/jev-lens/**/*.mjs',
        'scripts/shared-case-stress/lib/**/*.mjs',
        'scripts/third-party-notices/**/*.mjs'
      ],
      exclude: [
        '**/*.d.ts',
        '**/types.ts',
        'src/main/index.ts',
        // The MCP entry runs in a child process (tests/mcp/stdio.test.ts), out of v8's reach.
        'src/mcp/index.ts',
        'src/mcp/stdoutGuard.ts',
        // The utility processes' entries run only under Electron's utilityProcess, which the
        // unit runner lacks; their handlers are tested directly.
        'src/main/services/extraction/process.ts',
        'src/main/services/mhtmlPartsProcess.ts',
        'src/main/services/pdfReader/process.ts',
        'src/main/services/exifReader/process.ts',
        'src/renderer/main.tsx',
        'src/renderer/routeTree.gen.ts',
        'src/packages/**/tests/**',
        'tests/**',
        'e2e/**',
        'out/**',
        'dist/**'
      ],
      // Coverage is a barbell: the forensic core is locked high, the
      // contract/data layers are held in their target band, and the global
      // floor only ratchets (most remaining uncovered code is presentational
      // .tsx exercised by E2E). With perFile unset (the default), each glob
      // threshold is checked against the AGGREGATE of its matched files, so
      // single-file globs are used for the contract layer to keep each file
      // gated on its own merit. Numbers sit a few points below the measured
      // values so the gate catches regressions without breaking on trivial
      // edits.
      thresholds: {
        // Global ratchet — prevents backslide, does not chase a single number.
        lines: 38,
        statements: 38,
        functions: 75,
        branches: 75,
        // Forensic core (top-level services) — locked at ~90%.
        'src/main/services/*.ts': {
          lines: 90,
          statements: 90,
          functions: 90,
          branches: 78
        },
        // Shared verification / schema / ipc contract types.
        'src/shared/**/*.ts': {
          lines: 90,
          statements: 90,
          functions: 90,
          branches: 70
        },
        // IPC contract layer — gated per file (measured: handlers ~92%,
        // wrap ~78%) so neither can backslide behind the other's coverage.
        'src/main/ipcHandlers.ts': {
          lines: 88,
          statements: 88,
          functions: 90,
          // 80 was calibrated against @vitest/coverage-v8 3.x. The 5.x
          // provider counts branches differently: on the same suite this file
          // reads 77.22 where it read 89.45, and the whole-repo figure moved
          // 88.89 -> 76.57. Re-calibrated, not a coverage regression; the rest
          // of this block still clears its old numbers and is untouched.
          branches: 74
        },
        'src/main/ipcWrap.ts': {
          lines: 75,
          statements: 75,
          functions: 90,
          branches: 78
        },
        // React Query data layer — query keys + invalidation correctness.
        // The per-domain modules carry the gate; queries.ts is a re-export
        // barrel until the last PR of #229 deletes it, and its entry goes with
        // it. Measured on the api aggregate: 92.94 lines/statements, 92.95
        // functions, 100 branches.
        'src/renderer/lib/api/*.ts': {
          lines: 90,
          statements: 90,
          functions: 90,
          branches: 90
        },
        'src/renderer/lib/queries.ts': {
          lines: 90,
          statements: 90,
          functions: 90,
          branches: 90
        }
      },
      // Last, so that it replaces the reporters and thresholds above on a shard run only.
      ...(isShardRun ? { reporter: [], thresholds: undefined } : {})
    },
    // Since Vitest 5 an inline project extends the config that declares it by
    // default, which merges the root include/plugins into both projects and
    // drags the main-process suites into jsdom. Each project already carries
    // the environment, aliases and plugins it needs, so opt out explicitly.
    projects: [
      {
        extends: false,
        resolve: {
          alias: {
            '@main': resolve(__dirname, 'src/main'),
            '@shared': resolve(__dirname, 'src/shared'),
            '@renderer': resolve(__dirname, 'src/renderer'),
            '@extension': resolve(__dirname, 'extension/src')
          }
        },
        test: {
          name: 'node',
          environment: 'node',
          testTimeout: TEST_TIMEOUT_MS,
          hookTimeout: HOOK_TIMEOUT_MS,
          // Vitest 5 flipped clearMocks to true. Suites that assert cumulative
          // call counts across the `it`s of one file were written against the
          // old default, so hold it rather than re-scope those assertions here.
          clearMocks: false,
          // Loaded through Vitest rather than Node, so a test's `electron` mock reaches its
          // `ipcMain` and the pinned consent blocker runs as it does in the app.
          server: { deps: { inline: ['@ghostery/adblocker-electron'] } },
          include: ['tests/**/*.test.ts', 'src/packages/**/tests/**/*.test.{ts,mts,cts}'],
          exclude: ['tests/renderer/**', 'tests/hooks/**'],
          globalSetup: ['./tests/setup/tmpdir.ts'],
          setupFiles: [
            './tests/setup/system-sharp.ts',
            './tests/setup/signing-key.ts',
            './tests/setup/installation-id.ts'
          ]
        }
      },
      {
        extends: false,
        plugins: [react(), babel(reactCompilerBabel(__dirname))],
        resolve: {
          alias: {
            '@main': resolve(__dirname, 'src/main'),
            '@shared': resolve(__dirname, 'src/shared'),
            '@renderer': resolve(__dirname, 'src/renderer'),
            '@extension': resolve(__dirname, 'extension/src')
          }
        },
        test: {
          name: 'jsdom',
          environment: 'jsdom',
          testTimeout: TEST_TIMEOUT_MS,
          hookTimeout: HOOK_TIMEOUT_MS,
          clearMocks: false,
          include: [
            'tests/components/**/*.test.tsx',
            'tests/renderer/**/*.test.ts',
            'tests/hooks/**/*.test.ts',
            'src/packages/**/tests/**/*.test.tsx'
          ],
          setupFiles: [
            './tests/setup/jsdom/layout.ts',
            './tests/setup/jsdom/focus.ts',
            './tests/setup/jsdom/cleanup.ts'
          ]
        }
      }
    ]
  }
})
