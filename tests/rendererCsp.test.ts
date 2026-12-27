// Pins the Content-Security-Policy of every page the renderer ships.
//
// This reads the source pages and applies the build's own rewrite to them, so it needs no
// `pnpm build` first. The rewrite is the `strict-prod-csp` plugin as electron.vite.config.ts
// registers it, so dropping the plugin from the configuration fails here too.
//
// The policy is read with the code in this file, not with a helper from
// scripts/strict-prod-csp.ts: a reader shared with the rewrite would share its mistakes.
import { beforeAll, describe, expect, it } from 'vitest'
import { load } from 'cheerio'
import { readdirSync, readFileSync } from 'fs'
import { join, resolve } from 'path'
import { loadConfigFromFile, type Plugin, type PluginOption } from 'vite'
import { assertStrictScriptSrc } from '../scripts/strict-prod-csp'

const ROOT = resolve(__dirname, '..')
const RENDERER = resolve(ROOT, 'src/renderer')

type Policy = Record<string, string>

const APP_WINDOW: Policy = {
  'default-src': "'self'",
  'script-src': "'self'",
  'style-src': "'self' 'unsafe-inline'",
  'img-src': "'self' data:",
  'connect-src': "'self' http://127.0.0.1:19845",
  'font-src': "'self'",
  'frame-src': "'self' data:",
  'form-action': "'none'"
}

const EXPECTED: Record<string, Policy> = {
  'index.html': APP_WINDOW,
  'pop-out.html': APP_WINDOW,
  // No frame-src, so frames fall back to default-src.
  'recovery.html': {
    'default-src': "'self'",
    'script-src': "'self'",
    'style-src': "'self' 'unsafe-inline'",
    'img-src': "'self' data:",
    'connect-src': "'self'",
    'font-src': "'self'",
    'form-action': "'none'"
  }
}

function readPolicy(html: string): Policy {
  const $ = load(html)
  const metas = $('meta')
    .toArray()
    .filter((el) => $(el).attr('http-equiv')?.toLowerCase() === 'content-security-policy')
  if (metas.length === 0) throw new Error('the page has no CSP meta')
  if (metas.length > 1) throw new Error(`the page has ${metas.length} CSP metas`)
  // A browser ignores a CSP meta outside <head>.
  if (!$(metas[0]).parent().is('head')) throw new Error('the CSP meta is outside <head>')

  const policy: Policy = {}
  for (const directive of ($(metas[0]).attr('content') ?? '').split(';')) {
    const [name, ...sources] = directive.split(/[\t\n\f\r ]+/).filter(Boolean)
    if (!name) continue
    const key = name.toLowerCase()
    // A browser honours the first of two, so keeping either one here could hide a widening.
    if (key in policy) throw new Error(`the CSP states ${key} twice`)
    policy[key] = sources.join(' ')
  }
  if (Object.keys(policy).length === 0) throw new Error('the CSP is empty')
  return policy
}

function unpinnedPages(found: string[], expected: string[]): string[] {
  return [
    ...found
      .filter((page) => !expected.includes(page))
      .map((page) => `${page}: no expected policy`),
    ...expected.filter((page) => !found.includes(page)).map((page) => `${page}: page is missing`)
  ]
}

function flatten(options: PluginOption[]): Plugin[] {
  return options.flatMap((option) => {
    if (Array.isArray(option)) return flatten(option)
    if (option && typeof option === 'object' && 'name' in option) return [option]
    return []
  })
}

type Rewrite = (html: string, ctx: { path: string; server?: unknown }) => string

let rewrite: Rewrite

const build = (html: string): string => rewrite(html, { path: '/page.html' })

const meta = (policy: string): string =>
  `<meta http-equiv="Content-Security-Policy" content="${policy}" />`

const page = (head: string): string =>
  `<!doctype html>\n<html>\n  <head>\n    <meta charset="UTF-8" />\n    ${head}\n` +
  `    <title>Page</title>\n  </head>\n  <body></body>\n</html>\n`

beforeAll(async () => {
  const loaded = await loadConfigFromFile(
    { command: 'build', mode: 'production' },
    resolve(ROOT, 'electron.vite.config.ts'),
    ROOT
  )
  const { renderer } = loaded!.config as { renderer?: { plugins?: PluginOption[] } }
  const plugin = flatten(renderer?.plugins ?? []).find(({ name }) => name === 'strict-prod-csp')
  if (!plugin) throw new Error('electron.vite.config.ts does not register strict-prod-csp')
  rewrite = (plugin.transformIndexHtml as unknown as { handler: Rewrite }).handler
})

describe('renderer pages', () => {
  it('pins every page in src/renderer, and no page that is gone', () => {
    const found = readdirSync(RENDERER).filter((name) => name.endsWith('.html'))
    expect(unpinnedPages(found, Object.keys(EXPECTED))).toEqual([])
  })

  it.each(Object.keys(EXPECTED))('ships the pinned policy on %s', (name) => {
    const html = readFileSync(join(RENDERER, name), 'utf-8')
    expect(readPolicy(build(html))).toEqual(EXPECTED[name])
  })
})

describe('strict-prod-csp', () => {
  const SOURCE = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'"
  const BUILT = "default-src 'self'; script-src 'self'; style-src 'unsafe-inline'"

  it('changes script-src and nothing else on the page', () => {
    expect(build(page(meta(SOURCE)))).toBe(page(meta(BUILT)))
  })

  it('leaves the page unchanged on the dev server', () => {
    const html = page(meta(SOURCE))
    expect(rewrite(html, { path: '/page.html', server: {} })).toBe(html)
  })

  it.each([
    ['the directive', "<!-- script-src 'self' 'unsafe-inline' -->"],
    ['a whole meta tag', `<!-- ${meta(SOURCE)} -->`]
  ])('ignores a comment that quotes script-src: %s', (_what, comment) => {
    const out = build(page(comment + meta(SOURCE)))
    expect(readPolicy(out)['script-src']).toBe("'self'")
    expect(out).toBe(page(comment + meta(BUILT)))
  })

  it.each([
    ['no CSP meta', '', /no CSP meta/],
    ['only a commented-out CSP meta', `<!-- ${meta(SOURCE)} -->`, /no CSP meta/],
    ['more than one CSP meta', meta(SOURCE) + meta(SOURCE), /2 CSP metas/],
    ['a policy without script-src', meta("default-src 'self'"), /no script-src/]
  ])('throws when a page has %s', (_what, head, message) => {
    expect(() => build(page(head))).toThrow(message)
  })

  // The build's backstop. The rewrite handles every form below, so only a direct call reaches it.
  it.each(["script-src 'unsafe-inline' 'self'", "SCRIPT-SRC 'self' 'UNSAFE-INLINE'"])(
    'throws when script-src would keep unsafe-inline: %s',
    (policy) => {
      expect(() => assertStrictScriptSrc(page(meta(policy)), '/page.html')).toThrow(
        /\/page\.html still allows 'unsafe-inline'/
      )
    }
  )

  // The rewrite handles these forms, so the result is asserted rather than an error.
  it.each([
    ['another order', "script-src 'unsafe-inline' 'self'"],
    ['upper case', "SCRIPT-SRC 'self' 'UNSAFE-INLINE'"],
    ['character references', 'script-src &#39;self&#39; &#39;unsafe-inline&#39;']
  ])('never keeps unsafe-inline in script-src: %s', (_what, policy) => {
    expect(readPolicy(build(page(meta(policy))))).toEqual({ 'script-src': "'self'" })
  })
})

describe('the policy reader of this test', () => {
  it.each([
    ['no CSP meta', '', 'the page has no CSP meta'],
    ['two CSP metas', meta("img-src 'self'") + meta('img-src *'), 'the page has 2 CSP metas'],
    ['an empty policy', meta(' ; '), 'the CSP is empty'],
    ['a repeated directive', meta("img-src *; IMG-SRC 'self'"), 'the CSP states img-src twice'],
    ['a CSP meta in the body', `</head><body>${meta("img-src 'self'")}`, 'outside <head>']
  ])('rejects %s', (_what, head, message) => {
    expect(() => readPolicy(page(head))).toThrow(message)
  })

  it('compares directive names without regard to case', () => {
    expect(readPolicy(page(meta("Script-Src 'self'")))).toEqual({ 'script-src': "'self'" })
  })

  it('reports a page with no expected policy and an expected page that is missing', () => {
    expect(unpinnedPages(['index.html', 'new.html'], ['index.html', 'gone.html'])).toEqual([
      'new.html: no expected policy',
      'gone.html: page is missing'
    ])
  })
})
