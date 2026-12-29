// The made-up websites the two investigators work on, and the answer. Nothing here is real: the
// phone numbers are from the UK range reserved for drama, the addresses end in `.example`, and
// each site is served on this machine under a `.localhost` name of its own, so the app counts
// five sources. One page changes once the app has read it.
//
// A page is a title and a list of blocks, rendered as HTML for the app and as plain text for the
// desk's `browse` command. A block is a string (a paragraph) or one of the shapes in BLOCKS.

import { URL } from 'node:url'

export const ANSWER =
  'Dale Marrow is behind Northmere Cottages, and very likely behind Fellside Lets too. The ' +
  'register, the pottery shop, the shared email, phone and bank account, and the office address ' +
  'tie them together. "Daniel Hale since 2011" is contradicted by the register. Dara Marlowe, the ' +
  'photographer, is a victim with a similar name.'

const CHANGES_AFTER_MS = 5 * 60_000
const TRACKER = 'var siteId = "UA-55501234-2"'

const lakeHouse = { picture: ['#c9b17e', '#5b6e4a'], shows: 'a stone cottage by a lake' }
const office = ['Office', 'Unit 4, Tannery Row, Eskholme']
const director = ['Director', 'MARROW, Dale']

const SITES = {
  northmere: {
    name: 'Northmere Cottages',
    color: '#2f5d50',
    tracked: true,
    pages: {
      '/': ['Welcome', 'Lakeside cottages. Secure your week with a 50% deposit by bank transfer.'],
      '/cottages': [
        'Cottages',
        { heading: "Heron's Rest, sleeps 6" },
        lakeHouse,
        '£740 a week. Photo by D. Marlowe Photography.',
        { heading: 'Alder Boathouse, sleeps 4' },
        '£620 a week. Reference NM-ALD-04.',
        'Deposits to: Northmere Holidays, account 00004471.'
      ],
      '/about': [
        'About us',
        'A family business run by Daniel Hale since 2011.',
        'Northmere Holidays Ltd. Registered office: Unit 4, Tannery Row, Eskholme.'
      ],
      '/contact': [
        'Contact',
        'Bookings: bookings@northmere.example',
        'Out of hours: mossgate77@post.example',
        'Phone: 01632 960417'
      ]
    },
    changed: {
      '/contact': [
        'Contact',
        'Bookings: bookings@northmere.example',
        'Phone: 01632 960555',
        'We are not taking calls at the moment.'
      ]
    }
  },
  fellside: {
    name: 'Fellside Lets',
    color: '#5a3d6b',
    tracked: true,
    pages: {
      '/': ['Home', 'New for this season: lakeside weeks at honest prices.'],
      '/lets': [
        'Our lets',
        { heading: 'Tarn View, sleeps 6' },
        lakeHouse,
        '£795 a week. Reference NM-HER-01.',
        'Pay your deposit to account 00004471.'
      ],
      '/contact': ['Contact', 'hello@fellsidelets.example', 'Phone: 01632 960417. Ask for Dan.']
    }
  },
  parishboard: {
    name: 'Eskholme Parish Board',
    color: '#7a4b1e',
    pages: {
      '/': ['Board', 'Holiday lets: 4 replies. Craft fair: 1 reply.'],
      '/holiday-lets': [
        'Northmere Cottages: did anyone get keys?',
        { post: 'tarnwalker, 3 May', text: "Paid £370 for Heron's Rest. Nobody there knew of it." },
        { post: 'beck_lane, 4 May', text: 'Same. My bank says the account ends 4471.' },
        { post: 'mossgate77, 4 May', text: 'I know the family, they are genuine. Stop this.' },
        { post: 'tarnwalker, 6 May', text: 'There is a new one with the same photo:' },
        { link: 'Fellside Lets', site: 'fellside', path: '/' }
      ],
      '/craft-fair': [
        'Spring craft fair stalls',
        { post: 'mossgate77, 11 March', text: 'The pottery table again, please. Dale. My shop:' },
        { link: 'Mossgate Pottery', site: 'handmade', path: '/mossgate' }
      ]
    }
  },
  handmade: {
    name: 'Handmade Market',
    color: '#a13d3d',
    pages: {
      '/': ['Market', 'Two featured makers: Mossgate Pottery and D. Marlowe Photography.'],
      '/mossgate': [
        'Mossgate Pottery',
        'Stoneware by Dale Marrow, Eskholme.',
        'Contact: mossgate77@post.example, 01632 960417'
      ],
      '/dmarlowe': [
        'D. Marlowe Photography',
        "Dara Marlowe, landscape photographer. A rental site is using my photo of Heron's Rest " +
          'without permission.',
        'dara@marlowephoto.example'
      ]
    }
  },
  register: {
    name: 'Company Index',
    color: '#1f3f77',
    pages: {
      '/': ['Search', 'Two companies share the office at Unit 4, Tannery Row.'],
      '/northmere': [
        'Northmere Holidays Ltd',
        {
          table: [['Status', 'Active'], ['Incorporated', '14 January this year'], office, director]
        }
      ],
      '/skiddle': ['Skiddle Stays Ltd', { table: [['Status', 'Dissolved'], office, director] }]
    }
  }
}

export const SITE_NAMES = Object.keys(SITES)

const BLOCKS = {
  heading: { html: (b) => `<h3>${b.heading}</h3>`, text: (b) => b.heading },
  picture: {
    html: (b) =>
      `<div role="img" aria-label="${b.shows}" style="height:180px;border-radius:8px;` +
      `background:linear-gradient(160deg,${b.picture.join(',')})"></div>`,
    text: (b) => `[picture: ${b.shows}]`
  },
  post: {
    html: (b) => `<article><b>${b.post}</b><p>${b.text}</p></article>`,
    text: (b) => `${b.post}: ${b.text}`
  },
  link: {
    html: (b, url) => `<p><a href="${url(b.site, b.path)}">${b.link}</a></p>`,
    text: (b, url) => `${b.link}: ${url(b.site, b.path)}`
  },
  table: {
    html: (b) =>
      `<table>${b.table.map(([k, v]) => `<tr><th>${k}</th><td>${v}</td></tr>`).join('')}</table>`,
    text: (b) => b.table.map(([k, v]) => `${k}: ${v}`).join('\n')
  }
}
const shapeOf = (block) => BLOCKS[Object.keys(BLOCKS).find((key) => key in block)]

const linkLabel = (path) => (path === '/' ? 'Home' : path.slice(1).replaceAll('-', ' '))

function asHtml(site, [title, ...blocks], url) {
  const links = Object.keys(site.pages).map((path) => `<a href="${path}">${linkLabel(path)}</a>`)
  const body = blocks.map((b) => (typeof b === 'string' ? `<p>${b}</p>` : shapeOf(b).html(b, url)))
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>${title} | ${site.name}</title><style>
body{font:17px/1.55 Georgia,serif;margin:0;color:#222}
header{background:${site.color};color:#fff;padding:22px 40px}header a{color:#fff;margin-right:18px}
main{max-width:820px;margin:24px auto;padding:0 20px}
article{border:1px solid #ccc;border-radius:6px;padding:12px 16px;margin:14px 0}
td,th{border:1px solid #bbb;padding:6px 10px;text-align:left}
</style>${site.tracked ? `<script>${TRACKER}</script>` : ''}</head>
<body><header><h1>${site.name}</h1><nav>${links.join('')}</nav></header>
<main><h2>${title}</h2>${body.join('\n')}</main></body></html>`
}

function asText(name, site, [title, ...blocks], url) {
  const links = Object.keys(site.pages).map((path) => `  ${linkLabel(path)}: ${url(name, path)}`)
  const body = blocks.map((b) => (typeof b === 'string' ? b : shapeOf(b).text(b, url)))
  const script = site.tracked ? [`[page script: ${TRACKER}]`] : []
  return [`${site.name}: ${title}`, ...body, ...script, 'Pages on this site:', ...links].join('\n')
}

/** Answers page requests by address. A changing page changes a while after the app first reads it. */
export function createSites({ port, now = Date.now, changesAfterMs = CHANGES_AFTER_MS }) {
  const url = (name, path = '/') => `http://${name}.localhost:${port}${path}`
  const firstRead = new Map()

  function find(host, path, startsClock) {
    const name = String(host ?? '').split('.')[0]
    const site = Object.hasOwn(SITES, name) ? SITES[name] : null
    if (!site || !Object.hasOwn(site.pages, path)) return null
    const key = `${name}${path}`
    const later = site.changed?.[path]
    if (later && startsClock && !firstRead.has(key)) firstRead.set(key, now())
    const changed = later && firstRead.has(key) && now() - firstRead.get(key) >= changesAfterMs
    return { name, site, page: changed ? later : site.pages[path] }
  }

  return {
    urls: SITE_NAMES.map((name) => url(name)),
    /** What the app loads, or null for an address no site has. */
    html(host, path) {
      const found = find(host, path, true)
      return found && asHtml(found.site, found.page, url)
    },
    /** What a person reads in their own browser. It never starts the clock. */
    text(address) {
      const { host, pathname } = new URL(address)
      const found = find(host, pathname, false)
      return found && asText(found.name, found.site, found.page, url)
    }
  }
}
