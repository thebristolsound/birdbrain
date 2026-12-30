import { X509Certificate, createHash } from 'crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http'
import { createServer as createHttpsServer } from 'https'
import { type AddressInfo } from 'net'
import type { ElectronApplication } from '@playwright/test'
import { WAYBACK_PARTITION, WAYBACK_REPLAY_PREFIX } from '@shared/constants'
import { makeTestCertificate } from './testCertificate'

// A stand-in for web.archive.org on 127.0.0.1 (#862): the snapshot list over http and the
// archived pages over https. The app takes the list's address from BIRDBRAIN_E2E_CDX_BASE, which
// only an unpackaged build reads. The pages keep their web.archive.org addresses, because the
// replay guest's policy admits no other: Chromium resolves the two host names below to this
// fixture, and the replay session trusts its certificate, both for the one launch under test.

const ARCHIVE = 'https://web.archive.org'
const OFF_LIST_HOST = 'off-list.test'
const OUTSIDE_REPLAY = `${ARCHIVE}/account`

/** The image on another host that each archived page names. */
export const OFF_LIST_IMAGE = `https://${OFF_LIST_HOST}/image.png`

/** The two snapshots the list names for any address it is asked about. */
export const SNAPSHOTS = { older: '20240102030405', newer: '20250607080910' } as const

/** The snapshot time of the two pages below. The list does not name it. */
const UNLISTED = '20230303030303'

/** The page a move inside the replay prefix lands on. */
const OTHER_PAGE = `${WAYBACK_REPLAY_PREFIX}${UNLISTED}/https://example.com/other`
const REDIRECTING_PAGE = `${WAYBACK_REPLAY_PREFIX}${UNLISTED}/https://example.com/leaves`

/** What each control on an archived page does when it is clicked, by element id. */
export const MOVES = {
  scriptToOtherHost: `https://${OFF_LIST_HOST}/by-script`,
  linkToOtherHost: `https://${OFF_LIST_HOST}/by-link`,
  linkOutsideReplay: OUTSIDE_REPLAY,
  linkToRedirect: REDIRECTING_PAGE,
  linkInsideReplay: OTHER_PAGE
} as const

export const replayUrl = (timestamp: string, original: string): string =>
  `${WAYBACK_REPLAY_PREFIX}${timestamp}/${original}`

export const archivedTitle = (url: string): string =>
  `Archived ${url.slice(WAYBACK_REPLAY_PREFIX.length).split('/')[0]}`

/** One page per snapshot time, so that no part of a request is written into a response. */
function archivedPage(timestamp: string): string {
  const title = `Archived ${timestamp}`
  const link = (id: keyof typeof MOVES) => `<p><a id="${id}" href="${MOVES[id]}">${id}</a></p>`
  return `<!doctype html><html><head><title>${title}</title></head><body>
<h1>${title}</h1>
<img src="${OFF_LIST_IMAGE}" alt="">
<button id="scriptToOtherHost">scriptToOtherHost</button>
<script>
  document.getElementById('scriptToOtherHost').addEventListener('click', () => {
    location.href = '${MOVES.scriptToOtherHost}'
  })
</script>
${link('linkToOtherHost')}${link('linkOutsideReplay')}${link('linkToRedirect')}${link('linkInsideReplay')}
</body></html>`
}

export interface WaybackFixture {
  /** The value for BIRDBRAIN_E2E_CDX_BASE. */
  cdxBase: string
  /**
   * Sends the two host names to this fixture, and no other: the app has servers of its own. With a
   * Direct Egress the replay session follows the system's proxy, and Chromium leaves the names to
   * a proxy to resolve, so on a machine that has one the guest would miss the fixture. Hence the
   * second switch.
   */
  chromiumArgs: string[]
  /** The `url` parameter of each query for the snapshot list, in order. */
  lookups: (string | null)[]
  /** The full address of each https request that arrived, in order, whatever its host. */
  pageRequests: string[]
  /** Makes the replay session of `app` accept this fixture's certificate, and no other new one. */
  trustIn: (app: ElectronApplication) => Promise<void>
  close: () => Promise<void>
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as AddressInfo).port
}

async function stop(server: Server): Promise<void> {
  server.closeAllConnections()
  await new Promise<void>((resolve) => server.close(() => resolve()))
}

export async function startWaybackFixture(): Promise<WaybackFixture> {
  const lookups: (string | null)[] = []
  const pageRequests: string[] = []

  const list = createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (pathname !== '/cdx') {
      res.writeHead(404).end()
      return
    }
    const original = searchParams.get('url')
    lookups.push(original)
    const row = (timestamp: string) => [timestamp, original, '200', 'text/html', timestamp, '1234']
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify([
        ['timestamp', 'original', 'statuscode', 'mimetype', 'digest', 'length'],
        row(SNAPSHOTS.newer),
        row(SNAPSHOTS.older)
      ])
    )
  })

  const { key, cert } = makeTestCertificate()
  const pages = createHttpsServer({ key, cert }, (req: IncomingMessage, res: ServerResponse) => {
    const url = `https://${req.headers.host}${req.url}`
    pageRequests.push(url)
    if (url === REDIRECTING_PAGE) {
      res.writeHead(302, { location: OUTSIDE_REPLAY }).end()
      return
    }
    if (url.endsWith('/favicon.ico')) {
      res.writeHead(404).end()
      return
    }
    const timestamp = [SNAPSHOTS.older, SNAPSHOTS.newer, UNLISTED].find((time) =>
      url.startsWith(`${WAYBACK_REPLAY_PREFIX}${time}/`)
    )
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end(timestamp ? archivedPage(timestamp) : '<title>Outside</title>')
  })

  const cdxPort = await listen(list)
  const pagesPort = await listen(pages)
  const fingerprint = `sha256/${createHash('sha256').update(new X509Certificate(cert).raw).digest('base64')}`
  const rules = ['web.archive.org', OFF_LIST_HOST].map(
    (host) => `MAP ${host}:443 127.0.0.1:${pagesPort}`
  )

  return {
    cdxBase: `http://127.0.0.1:${cdxPort}/cdx`,
    chromiumArgs: [`--host-resolver-rules=${rules.join(', ')}`, '--no-proxy-server'],
    lookups,
    pageRequests,
    trustIn: (app) =>
      app.evaluate(
        ({ session }, { partition, fingerprint }) => {
          // 0 accepts the certificate; -3 leaves the verdict to Chromium.
          session
            .fromPartition(partition)
            .setCertificateVerifyProc(({ certificate }, callback) =>
              callback(certificate.fingerprint === fingerprint ? 0 : -3)
            )
        },
        { partition: WAYBACK_PARTITION, fingerprint }
      ),
    close: async () => {
      await stop(list)
      await stop(pages)
    }
  }
}
