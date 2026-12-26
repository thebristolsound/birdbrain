// Removes script-src 'unsafe-inline' from the CSP meta of each renderer page in production
// builds only. Dev keeps it because @vitejs/plugin-react injects an inline refresh preamble and
// Vite's HMR client needs inline execution; the production bundle has no inline scripts (theme
// bootstrap is externalized to public/theme-init.js and modulePreload.polyfill is off), so
// 'self' alone is sufficient there.
//
// The page is parsed, not searched as text: a comment that quotes the policy must be neither
// rewritten nor checked in the meta's place (#936).
//
// Kept out of electron.vite.config.ts, as no-inlined-fonts.ts is, so the plugin has a module of
// its own. tests/rendererCsp.test.ts pins what each page ships with.
import { load } from 'cheerio'

// CSP separates tokens with ASCII whitespace only.
const WHITESPACE = /[\t\n\f\r ]+/

const tokens = (directive: string): string[] =>
  directive
    .split(WHITESPACE)
    .filter(Boolean)
    .map((token) => token.toLowerCase())

const isScriptSrc = (directive: string): boolean => tokens(directive)[0] === 'script-src'

type AttributeLocations = {
  attrs?: Record<string, { startOffset: number; endOffset: number }>
}
type CspMeta = { policy: string; start: number; end: number }

// `start` and `end` bound the whole content attribute in `html`.
function readCspMeta(html: string, page: string): CspMeta {
  const $ = load(html, { sourceCodeLocationInfo: true })
  const metas = $('meta[http-equiv="Content-Security-Policy" i]')
  if (metas.length > 1) {
    throw new Error(`strict-prod-csp: ${page} has ${metas.length} CSP metas, expected one`)
  }
  // A browser ignores a CSP meta outside <head>, so one there counts as absent.
  const meta = metas.filter('head > meta')
  if (meta.length === 0) throw new Error(`strict-prod-csp: ${page} has no CSP meta in its <head>`)

  const policy = meta.attr('content') ?? ''
  // parse5 records each attribute's place; domhandler's type for the element leaves it out.
  const location = (meta[0].sourceCodeLocation as AttributeLocations | null)?.attrs?.content
  if (!location || !policy.split(';').some(isScriptSrc)) {
    throw new Error(`strict-prod-csp: the CSP meta of ${page} has no script-src`)
  }
  return { policy, start: location.startOffset, end: location.endOffset }
}

// Fails the build loudly if the rewrite below ever leaves an unsafe policy behind.
export function assertStrictScriptSrc(html: string, page: string): void {
  const unsafe = readCspMeta(html, page)
    .policy.split(';')
    .find((directive) => isScriptSrc(directive) && tokens(directive).includes("'unsafe-inline'"))
  if (unsafe) {
    throw new Error(
      `strict-prod-csp: production script-src of ${page} still allows 'unsafe-inline'. ` +
        `Got: ${unsafe.trim()}`
    )
  }
}

export const strictProdCsp = {
  name: 'strict-prod-csp',
  transformIndexHtml: {
    order: 'post' as const,
    handler(html: string, ctx: { path: string; server?: unknown }): string {
      if (ctx.server) return html
      const { policy, start, end } = readCspMeta(html, ctx.path)
      const strict = policy
        .split(';')
        .map((directive) =>
          isScriptSrc(directive)
            ? directive.replace(/[\t\n\f\r ]+'unsafe-inline'(?=[\t\n\f\r ]|$)/gi, '')
            : directive
        )
        .join(';')
      const content = strict.replaceAll('&', '&amp;').replaceAll('"', '&quot;')
      const out = `${html.slice(0, start)}content="${content}"${html.slice(end)}`
      assertStrictScriptSrc(out, ctx.path)
      return out
    }
  }
}
