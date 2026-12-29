export interface SearchPage {
  engine: string
  words: string
}

interface SearchEngine {
  name: string
  /** Matches the whole host, with any leading `www.` already removed. */
  host: RegExp
  /** The results path without a slash at its end. */
  path: string
  param: string
}

const ENGINES: SearchEngine[] = [
  // google.com, and the country forms google.de, google.co.uk and google.com.au.
  {
    name: 'Google',
    host: /^google\.(?:com|(?:com?\.)?[a-z]{2})$/,
    path: '/search',
    param: 'q'
  },
  { name: 'Bing', host: /^bing\.com$/, path: '/search', param: 'q' },
  { name: 'DuckDuckGo', host: /^duckduckgo\.com$/, path: '', param: 'q' },
  { name: 'Yahoo', host: /^search\.yahoo\.com$/, path: '/search', param: 'p' },
  { name: 'Baidu', host: /^baidu\.com$/, path: '/s', param: 'wd' },
  { name: 'Yandex', host: /^yandex\.(?:com|ru)$/, path: '/search', param: 'text' },
  { name: 'Brave Search', host: /^search\.brave\.com$/, path: '/search', param: 'q' },
  { name: 'Startpage', host: /^startpage\.com$/, path: '/do/search', param: 'query' },
  { name: 'Ecosia', host: /^ecosia\.org$/, path: '/search', param: 'q' }
]

/**
 * The search engine and the search words an address holds, or null when it is not a search
 * results page with words in it. Reads the address alone, so it says nothing about what the
 * page showed.
 */
export function readSearchPage(address: string): SearchPage | null {
  let url: URL
  try {
    url = new URL(address)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  // `host` and not `hostname`: it keeps a port that is not the scheme's own, so such a host
  // matches no engine.
  const host = url.host.replace(/^www\./, '')
  const path = url.pathname.replace(/\/$/, '')
  const engine = ENGINES.find((e) => e.path === path && e.host.test(host))
  const words = engine && url.searchParams.get(engine.param)?.trim()
  return words ? { engine: engine.name, words } : null
}
