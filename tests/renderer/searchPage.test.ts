import { describe, it, expect } from 'vitest'
import { readSearchPage } from '@renderer/components/captures/searchPage'

describe('readSearchPage', () => {
  it.each([
    ['Google', 'https://www.google.com/search?q=acme+holdings&hl=en'],
    ['Bing', 'https://www.bing.com/search?form=QBLH&q=acme+holdings'],
    ['DuckDuckGo', 'https://duckduckgo.com/?q=acme+holdings&ia=web'],
    ['Yahoo', 'https://search.yahoo.com/search?p=acme+holdings'],
    ['Baidu', 'https://www.baidu.com/s?ie=utf-8&wd=acme+holdings'],
    ['Yandex', 'https://yandex.com/search/?text=acme+holdings&lr=10'],
    ['Yandex', 'https://yandex.ru/search/?text=acme+holdings'],
    ['Brave Search', 'https://search.brave.com/search?q=acme+holdings&source=web'],
    ['Startpage', 'https://www.startpage.com/do/search?query=acme+holdings'],
    ['Ecosia', 'https://www.ecosia.org/search?method=index&q=acme+holdings']
  ])('reads the engine and the words from a %s address: %s', (engine, url) => {
    expect(readSearchPage(url)).toEqual({ engine, words: 'acme holdings' })
  })

  it.each(['google.de', 'www.google.ca', 'www.google.co.uk', 'google.com.au'])(
    'reads the country form %s as Google',
    (host) => {
      expect(readSearchPage(`https://${host}/search?q=acme`)).toEqual({
        engine: 'Google',
        words: 'acme'
      })
    }
  )

  it.each([
    ['a plus sign as a space', 'q=acme+holdings', 'acme holdings'],
    ['%20 as a space', 'q=acme%20holdings', 'acme holdings'],
    ['an encoded plus sign as itself', 'q=c%2B%2B', 'c++'],
    ['Cyrillic words', 'q=%D0%B0%D0%BA%D0%BC%D0%B5', 'акме'],
    ['Chinese words that are not encoded', 'q=公司 地址', '公司 地址'],
    ['words with spaces around them', 'q=++acme%20', 'acme'],
    ['a stray percent sign', 'q=100%', '100%']
  ])('decodes %s', (_name, search, words) => {
    expect(readSearchPage(`https://www.google.com/search?${search}`)?.words).toBe(words)
  })

  it('takes http, and one slash after the path', () => {
    expect(readSearchPage('http://bing.com/search/?q=acme')).toEqual({
      engine: 'Bing',
      words: 'acme'
    })
  })

  it.each([
    'https://google.evil.com/search?q=acme',
    'https://google.com.evil.com/search?q=acme',
    'https://notgoogle.com/search?q=acme',
    'https://google.evil/search?q=acme',
    'https://google.com@evil.com/search?q=acme',
    'https://maps.google.com/search?q=acme',
    'https://www.www.google.com/search?q=acme',
    'https://google.com:8443/search?q=acme',
    'https://uk.search.yahoo.com/search?p=acme',
    'https://yahoo.com/search?p=acme',
    'https://brave.com/search?q=acme',
    'https://duckduckgo.com.evil.com/?q=acme'
  ])('gives null for a host that is not an engine: %s', (url) => {
    expect(readSearchPage(url)).toBeNull()
  })

  it.each([
    'https://baidu.com/something?wd=acme',
    'https://www.google.com/searchbyimage?q=acme',
    'https://www.google.com/search/howsearchworks?q=acme',
    'https://www.google.com/search//?q=acme',
    'https://www.google.com/?q=acme',
    'https://duckduckgo.com/settings?q=acme',
    'https://www.startpage.com/search?query=acme'
  ])('gives null for another path on an engine: %s', (url) => {
    expect(readSearchPage(url)).toBeNull()
  })

  it.each([
    'https://example.com/?next=https://www.google.com/search?q=acme',
    'https://example.com/go?url=https%3A%2F%2Fwww.google.com%2Fsearch%3Fq%3Dacme',
    'https://web.archive.org/web/2026/https://www.google.com/search?q=acme'
  ])('gives null for a page that only carries a results address: %s', (url) => {
    expect(readSearchPage(url)).toBeNull()
  })

  it.each([
    'https://www.google.com/search',
    'https://www.google.com/search?q=',
    'https://www.google.com/search?q=+%20+',
    'https://www.google.com/search?wd=acme',
    'https://duckduckgo.com/',
    'https://www.google.com/search#q=acme'
  ])('gives null when the address holds no words: %s', (url) => {
    expect(readSearchPage(url)).toBeNull()
  })

  it.each([
    '',
    'not an address',
    'www.google.com/search?q=acme',
    'https://',
    'ftp://www.google.com/search?q=acme',
    'file:///search?q=acme',
    'view-source:https://www.google.com/search?q=acme'
  ])('gives null, and does not throw, for %j', (url) => {
    expect(readSearchPage(url)).toBeNull()
  })
})
