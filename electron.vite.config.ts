import { resolve } from 'path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import babel from '@rolldown/plugin-babel'
import tailwindcss from '@tailwindcss/vite'
import { noInlinedFonts } from './scripts/no-inlined-fonts'
import { reactCompilerBabel } from './scripts/react-compiler'
import { strictProdCsp } from './scripts/strict-prod-csp'

export default defineConfig({
  main: {
    // `cborg` publishes an `import` condition only, so the CommonJS main bundle
    // cannot `require` it from node_modules; it is bundled in instead.
    // `age-encryption` and `unpdf` are ES modules only, and are bundled in with
    // it so that the app does not depend on `require` loading an ES module.
    plugins: [externalizeDepsPlugin({ exclude: ['cborg', 'age-encryption', 'unpdf'] })],
    resolve: {
      alias: {
        '@main': resolve('src/main'),
        '@shared': resolve('src/shared')
      }
    },
    build: {
      rollupOptions: {
        // The MCP server (ADR-0038) is a second main-side entry: it reuses the
        // app's services, so it builds with them and shares their chunks. The
        // extraction utility process (#598) is a third, forked by the main
        // process from out/main/extraction.js. The process that lists an MHTML
        // archive's parts (#2183) is a fourth, forked from out/main/mhtmlParts.js,
        // and the one that reads a PDF (#1190) a fifth, from out/main/pdfReader.js. The one
        // that reads an image's EXIF data (#47) is a sixth, from out/main/exifReader.js.
        input: {
          index: resolve('src/main/index.ts'),
          mcp: resolve('src/mcp/index.ts'),
          extraction: resolve('src/main/services/extraction/process.ts'),
          mhtmlParts: resolve('src/main/services/mhtmlPartsProcess.ts'),
          pdfReader: resolve('src/main/services/pdfReader/process.ts'),
          exifReader: resolve('src/main/services/exifReader/process.ts')
        }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    resolve: {
      alias: {
        '@shared': resolve('src/shared')
      }
    }
  },
  renderer: {
    resolve: {
      alias: {
        '@renderer': resolve('src/renderer'),
        '@shared': resolve('src/shared')
      }
    },
    build: {
      // Electron's Chromium supports modulepreload natively, so skip Vite's
      // inline polyfill script — that keeps the production HTML free of inline
      // scripts so the strict CSP (scripts/strict-prod-csp.ts) holds even if
      // code-splitting is added.
      modulePreload: { polyfill: false },
      // Emit every asset as a file instead of inlining the small ones. Vite's
      // default 4096-byte threshold inlined one @fontsource-variable font
      // subset as a data: URI, which `font-src 'self'` then blocked (#512). The
      // app loads from the local filesystem, so the extra request costs
      // nothing measurable and the CSP stays as strict as it was.
      assetsInlineLimit: 0,
      // The main window's page, the Capture Session pop-out's (#1831), and the startup
      // recovery window's (#1739).
      rollupOptions: {
        input: {
          index: resolve('src/renderer/index.html'),
          popOut: resolve('src/renderer/pop-out.html'),
          recovery: resolve('src/renderer/recovery.html')
        }
      }
    },
    plugins: [
      react(),
      babel(reactCompilerBabel(__dirname)),
      tailwindcss(),
      strictProdCsp,
      noInlinedFonts
    ]
  }
})
