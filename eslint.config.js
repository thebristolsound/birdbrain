import js from '@eslint/js'
import tseslint from 'typescript-eslint'
import prettierConfig from 'eslint-config-prettier'
import reactHooks from 'eslint-plugin-react-hooks'

// The plugin's React Compiler diagnostics. Its two classic hooks rules are left out: they
// check hook order and dependency arrays, not what the compiler can optimize, and would mix
// unrelated warnings into this list. Warnings, so the existing findings do not fail lint.
// They are not a safety net: the compiler cannot see a mutable object read during render
// (the Tiptap editor, for one), and a component it compiled can still warn.
const reactCompilerRules = Object.fromEntries(
  Object.keys(reactHooks.configs['recommended-latest'].rules)
    .filter((name) => !['react-hooks/rules-of-hooks', 'react-hooks/exhaustive-deps'].includes(name))
    .map((name) => [name, 'warn'])
)

export default tseslint.config(
  js.configs.recommended,
  ...tseslint.configs.recommended,
  prettierConfig,
  {
    ignores: [
      'out/',
      'dist/',
      'extension/dist/',
      'node_modules/',
      '.worktrees/',
      '.design-bundle/',
      '.claude/',
      '.agents/',
      '.codex/',
      '.kilo/',
      // sharp built for the test runner by scripts/build-test-sharp.mjs.
      '.cache/test-sharp/',
      // The Chrome for Testing build from scripts/fetch-chrome-for-testing.mjs ships .js files.
      '.cache/chrome-for-testing/',
      // The bundled seed step written by scripts/dev-seed/launch.mjs.
      '.cache/dev-seed/',
      // Stryker's sandbox copies of the tree, present while pnpm test:mutation runs.
      '.cache/stryker-tmp/',
      'Python/',
      'tests/**/*.js',
      'tests/**/*.d.ts',
      'extension/src/**/*.js',
      'extension/src/**/*.d.ts',
      '*.config.js',
      '*.config.d.ts',
      'vitest.config.js',
      'vitest.config.d.ts',
      'extension/vite.config.js',
      'extension/vite.config.d.ts',
      'electron.vite.config.js',
      'electron.vite.config.d.ts'
    ]
  },
  {
    files: ['scripts/**/*.mjs', '.github/scripts/**/*.mjs', 'design-system/**/*.mjs'],
    languageOptions: {
      globals: {
        console: 'readonly',
        process: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        fetch: 'readonly'
      }
    }
  },
  {
    files: ['src/renderer/**/*.{ts,tsx}'],
    plugins: { 'react-hooks': reactHooks },
    rules: reactCompilerRules
  },
  {
    // A refused call crosses the context bridge as a plain object. lib/birdbrain.ts turns it
    // back into an Error that keeps the code, so every invoke call goes through it. A
    // subscription (`window.birdbrain.on...`) returns no promise and may stay on the bridge.
    // The four error-reporting modules stay on it too. The query layer design
    // (docs/specs/2026-07-30-renderer-query-layer-design.md) keeps error-reporting paths off
    // any further layer and names three of them; globalErrorLog.ts reports errors the same
    // way. All four discard a rejection.
    files: ['src/renderer/**/*.{ts,tsx}'],
    ignores: [
      'src/renderer/lib/birdbrain.ts',
      'src/renderer/lib/queryClient.ts',
      'src/renderer/lib/mainLogBridge.ts',
      'src/renderer/lib/notify.ts',
      'src/renderer/lib/globalErrorLog.ts'
    ],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...[
          "MemberExpression[property.name='birdbrain']:not(MemberExpression[property.name=/^on[A-Z]/] > MemberExpression)",
          "MemberExpression[property.value='birdbrain']",
          "ObjectPattern > Property[key.name='birdbrain']"
        ].map((selector) => ({
          selector,
          message:
            "Call the bridge through `birdbrain` from '@renderer/lib/birdbrain'; only a subscription may use `window.birdbrain`."
        }))
      ]
    }
  },
  {
    files: ['e2e/**/*.ts'],
    rules: {
      'no-empty-pattern': 'off'
    }
  },
  {
    // Raw connection access is restricted to the aggregate repos in services/db/
    files: ['src/main/**/*.ts'],
    ignores: ['src/main/services/db/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@main/services/db/core',
              importNames: ['getDb'],
              message: 'Raw connection access is restricted to src/main/services/db/'
            }
          ]
        }
      ]
    }
  },
  {
    // The tool report package reads bytes it was handed (ADR-0061): no network and no
    // process state. .dependency-cruiser.cjs refuses the imports; this refuses the globals,
    // and `checkGlobalObject` covers `globalThis.fetch`.
    files: ['src/packages/tool-report/**/*.{ts,tsx,mts,cts}'],
    ignores: ['src/packages/tool-report/tests/**'],
    rules: {
      'no-restricted-globals': [
        'error',
        {
          globals: ['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'process'].map(
            (name) => ({
              name,
              message: 'The tool report package takes bytes and returns data; it reaches nothing.'
            })
          ),
          checkGlobalObject: true
        }
      ]
    }
  }
)
