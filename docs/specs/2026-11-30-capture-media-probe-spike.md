# Capture media probe: which media bodies the recording path receives

**Date:** 2026-11-30

**Status:** Complete. A measurement, not a decision.

Measures four things the
[media archiving research](2026-11-30-capture-media-archiving-research.md) left unconfirmed and
that issue #2309 needs before a design:

1. Whether `Network.getResponseBody` returns a body for a request a `video` or `audio` element
   makes, and whether that body matches the bytes the server sent.
2. What the recording path holds when the player does not download the whole file.
3. Whether the CDP `Fetch` stream or `Network.streamResourceContent` reads a media body in full.
4. Whether yt-dlp's output file is the served bytes unchanged.

## Method

A throwaway Electron main script, reproduced at the end of this page, opened one `BrowserWindow`
configured like the background renderer (`show: false`, `offscreen: true`, `sandbox`,
`contextIsolation`, no `nodeIntegration`, a fresh session partition) and attached
`webContents.debugger`. It loaded `about:blank`, sent `Network.enable` and
`Network.configureDurableMessages`, then loaded a page from a local HTTP server on `127.0.0.1`.
Each page held one media element. Each case ran in its own Electron process.

The server offered every file under two paths. Under `/r/` it honored a `Range` header with a
`206` response. Under `/n/` it ignored the header and answered `200` with the whole file.

`ffmpeg` generated the fixtures:

| Fixture      | Content                             |       Bytes |
| ------------ | ----------------------------------- | ----------: |
| `small.mp4`  | H.264 and AAC, 4 seconds            |      59,087 |
| `small.webm` | VP8 and Vorbis, 4 seconds           |     152,468 |
| `tone.mp3`   | MP3, 4 seconds                      |      32,617 |
| `poster.png` | One image                           |       1,765 |
| `big.mp4`    | H.264, 4 seconds                    |  19,160,573 |
| `huge.mp4`   | H.264, 6 seconds                    |  35,253,281 |
| `long.mp4`   | H.264, 90 seconds                   | 226,124,005 |
| `frag.mp4`   | Fragmented H.264 and AAC, 6 seconds |     100,231 |
| `hls/`       | A playlist and three MPEG-TS files  |     112,800 |

Unless a row says otherwise, the probe passed the limits the recorder passes: 50,000,000 bytes
in total and 10,000,000 bytes for one resource (`TRANSACTION_RECORD_TOTAL_BYTES` and
`TRANSACTION_RECORD_RESOURCE_BYTES` in `src/shared/constants.ts`). "Larger limits" means
400,000,000 and 100,000,000.

A body "matches" when its SHA-256 equals the SHA-256 of the file the server sent, or of the byte
range the `Content-Range` header named.

Runtime: Electron `45.2.3` on Chromium `156.0.8078.80`, the version this branch installs, under
`xvfb-run`. The probe adds the `no-sandbox` and `disable-dev-shm-usage` switches, which the app
does not set. The yt-dlp check used yt-dlp `2026.10.26` and `ffmpeg` `n9.0.2` against the same
fixtures served by `python3 -m http.server` on `127.0.0.1`. No request left the machine.

## Results

**`Network.getResponseBody` returned every media body that finished, and every one matched.**

| Case                                     | Request the element made | Response | Body returned    | Matches |
| ---------------------------------------- | ------------------------ | -------- | ---------------- | ------- |
| `video`, `small.mp4`, played to the end  | `Range: bytes=0-`        | `206`    | 59,087 bytes     | yes     |
| Same, server ignores ranges              | `Range: bytes=0-`        | `200`    | 59,087 bytes     | yes     |
| `video`, `small.webm`, played            | `Range: bytes=0-`        | `206`    | 152,468 bytes    | yes     |
| `audio`, `tone.mp3`, played              | `Range: bytes=0-`        | `206`    | 32,617 bytes     | yes     |
| `video`, `big.mp4`, played               | `Range: bytes=0-`        | `206`    | 19,160,573 bytes | yes     |
| Same, server ignores ranges              | `Range: bytes=0-`        | `200`    | 19,160,573 bytes | yes     |
| `video`, `huge.mp4`, larger limits       | `Range: bytes=0-`        | `206`    | 35,253,281 bytes | yes     |
| `huge.mp4`, `preload="auto"`, not played | `Range: bytes=0-`        | `206`    | 35,253,281 bytes | yes     |

CDP reported each of these requests with the resource type `Media`, and returned each body
base64-encoded. A media element sent `Range: bytes=0-` in every case, so a server that honors
ranges answers `206` with a `Content-Range` that covers the whole file.

**The CDP buffer limit did not stop a media body over it.** The 19,160,573-byte body came back
with the per-resource limit set to 10,000,000 bytes, and gave the same result with the larger
limits. What excludes that body from a Transaction Record today is the recorder's own check:
`fetchBody` in `src/main/services/transactionRecorder.ts` does not send the command when the
exchange's data length is over the per-resource budget.

**A `poster` loads without the video.** With `preload="none"` the page requested the poster
image, type `Image`, and made no request for the video. The poster body matched.

**A video the Operator does not play through leaves no body.** The player opens a request for
the rest of the file, stops reading when it has buffered enough, cancels, and later opens
another request at a new offset.

| Case                                    | Requests                                    | Each request ended             | Bodies returned |
| --------------------------------------- | ------------------------------------------- | ------------------------------ | --------------- |
| `big.mp4`, `preload="metadata"`, 3 s    | Five, at offsets 0 to 10,059,776            | Cancelled after 1.1 to 3.8 MB  | None            |
| `long.mp4`, played for 15 of 90 seconds | Three, at offsets 0, 38,862,848, 39,845,888 | Two cancelled, one still open  | None            |
| `long.mp4`, `preload="auto"`, 8 seconds | One, at offset 0                            | Still open at 35,848,192 bytes | None            |

For every one of these exchanges `Network.getResponseBody` answered "No data found for resource
with given identifier". The second case had buffered 30 seconds of video when it had played 15.
The `Content-Range` header of each response claimed the rest of the file, to its last byte, so
the header does not say how much the browser received.

**A script that feeds the player leaves ordinary bodies.** The Media Source Extensions page
fetched `frag.mp4` in three byte ranges and appended them. CDP reported three exchanges of type
`Fetch`, each `206`, and each body matched its range. The element's own address was a `blob:`
URL and produced no exchange.

**The `Fetch` stream read every media body in full, and playback went on.** With `Fetch.enable`
set to pause `Media` responses, the probe read each body with `Fetch.takeResponseBodyAsStream`
and `IO.read` in 65,536-byte reads, then handed the body back with `Fetch.fulfillRequest`.

| Case                                    | Paused response        |  Bytes read | Read time | Matches |
| --------------------------------------- | ---------------------- | ----------: | --------: | ------- |
| `small.mp4`                             | `206`, whole file      |      59,087 |      1 ms | yes     |
| `big.mp4`                               | `206`, whole file      |  19,160,573 |    111 ms | yes     |
| `big.mp4`, server ignores ranges        | `200`                  |  19,160,573 |    116 ms | yes     |
| `huge.mp4`                              | `206`, whole file      |  35,253,281 |    237 ms | yes     |
| `long.mp4`, played for 15 of 90 seconds | `206`, whole file      | 226,124,005 |  1,596 ms | yes     |
| Same page, the player's second request  | `206`, from 34,963,456 | 191,160,549 |  1,196 ms | yes     |

Each video played to its end, or to 15 seconds in the `long.mp4` case. The stream reads the
response to its end whatever the player does, so the first request of the `long.mp4` case
yielded the whole 226 MB file where the `Network` path yielded nothing. The player still opened
a second request, and the stream read that one to its end as well: 417 MB transferred for 15
seconds of viewing. The `big.mp4` page took 5.5 seconds with the stream and 5.0 without.

**`Network.streamResourceContent` lost bytes.** Called on `Network.responseReceived`, it
delivered 18,177,764 bytes in one run and 19,062,423 in another of a 19,160,573-byte body, with
no error. The probe did not find out why.

**yt-dlp's default output for an HLS stream is a remux, and one flag turns that off.**

| Command                                | Output                               | Equals the served bytes                 |
| -------------------------------------- | ------------------------------------ | --------------------------------------- |
| `yt-dlp <playlist URL>`                | MP4 container, 93,315 bytes          | No                                      |
| `yt-dlp --fixup never <playlist URL>`  | MPEG transport stream, 112,800 bytes | Yes, the three segments joined in order |
| `yt-dlp --fixup never <small.mp4 URL>` | 59,087 bytes                         | Yes                                     |

The verbose log shows the native HLS downloader, then a `FixupM3u8` step that runs `ffmpeg` with
`-c copy -f mp4 -bsf:a aac_adtstoasc`. With `--write-info-json` yt-dlp wrote the URL, the
request headers it sent, the retrieval time, and its own version beside the file.

## What this does not show

- Nothing about a launched browser. The probe ran the background renderer's window
  configuration only.
- Nothing about a real site. Every fixture came from `127.0.0.1` over plain HTTP/1.1, so TLS,
  HTTP/2, HTTP/3, a content delivery network, signed or expiring URLs, and a sign-in are
  untested.
- Nothing about network speed. The local server sends 226 MB in under two seconds. The time and
  the page effect of a `Fetch` stream on a slow connection are untested.
- Nothing about memory. The probe held each body whole, and sent `long.mp4` back to the page as
  one 226 MB `Fetch.fulfillRequest` command.
- Nothing about what a page can observe when the `Fetch` domain pauses its media responses.
- Nothing about HLS or DASH played by a site's own player, about DRM, or about live streams.
- Nothing about yt-dlp on a site extractor, a merge of separate audio and video tracks, or DASH.
  The check used the generic extractor on one HLS playlist and one file.
- One run of each case, on one machine.
- The probe measured the limits passed to `Network.enable` and
  `Network.configureDurableMessages` together. It does not show which of the two commands lets a
  body over the limit through.

## Effect on the research

- "Whether `Network.getResponseBody` returns bodies for requests made by media elements":
  answered. It does, for a request that finished.
- "Whether a decoded media body from CDP is byte-identical to the served body": answered for
  these fixtures. Every body matched.
- "Whether yt-dlp's file for one HLS format is the served segments joined unchanged": answered
  for the generic extractor. It is with `--fixup never`, and it is not by default.
- Recommendation row 1 (keep what the page loaded) holds for images, posters, audio, and short
  video once the recorder's per-resource budget is raised for media. It yields nothing for a
  video longer than the player buffers, which is the YouTube case issue #2309 names.
- New: the `Fetch` stream turns the page's own first request into a complete copy of a plain
  media file. That is a candidate for the Operator-started step in issue #2309, at the cost of
  downloading the whole file, and sometimes more than once.
- New: a `206` response's `Content-Range` cannot be read as "the browser received this range".
  A rule for byte ranges has to count the bytes received.
- New: `Network.streamResourceContent` is not a route to a complete body as the probe used it.

## The probe

`PROBE_CASE` names the case, `PROBE_FX` the fixture directory, and `PROBE_OUT` the output
directory. Run it as `xvfb-run --auto-servernum node_modules/.bin/electron --no-sandbox main.mjs`.

```js
// Throwaway media probe: which media bodies does the CDP Network domain hand back in a window
// configured like the background renderer, do they match the served bytes, and can the Fetch
// stream or Network.streamResourceContent read a body over the buffer limits?
// One case per process: PROBE_CASE names it, PROBE_FX is the fixture directory, PROBE_OUT the
// output directory.
import { app, BrowserWindow, session } from 'electron'
import { Buffer } from 'buffer'
import http from 'http'
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'

const FX = process.env.PROBE_FX
const OUT = process.env.PROBE_OUT
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex').slice(0, 16)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const TYPES = { mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', png: 'image/png' }
const files = new Map()
const file = (name) => {
  if (!files.has(name)) files.set(name, fs.readFileSync(path.join(FX, name)))
  return files.get(name)
}

const APP = { maxTotalBufferSize: 50e6, maxResourceBufferSize: 10e6 }
const BIG = { maxTotalBufferSize: 400e6, maxResourceBufferSize: 100e6 }
const el = (tag, src, attrs) => `<${tag} id="m" src="${src}" ${attrs}></${tag}>`
const PLAY = 'autoplay muted playsinline'
const MSE = `<video id="m" muted playsinline></video><script>
const v = document.getElementById('m'), ms = new MediaSource()
v.src = URL.createObjectURL(ms)
ms.addEventListener('sourceopen', async () => {
  try {
    const sb = ms.addSourceBuffer('video/mp4; codecs="avc1.64001e, mp4a.40.2"')
    const size = SIZE, step = Math.ceil(size / 3)
    for (let o = 0; o < size; o += step) {
      const r = await fetch('/r/frag.mp4', { headers: { Range: 'bytes=' + o + '-' + (Math.min(size, o + step) - 1) } })
      sb.appendBuffer(await r.arrayBuffer())
      await new Promise((d) => sb.addEventListener('updateend', d, { once: true }))
    }
    ms.endOfStream()
    await v.play()
  } catch (e) { window.__mseError = String(e) }
})
</script>`
const CASES = {
  'small-mp4-range': { html: el('video', '/r/small.mp4', PLAY), limits: APP },
  'small-mp4-norange': { html: el('video', '/n/small.mp4', PLAY), limits: APP },
  'small-webm-range': { html: el('video', '/r/small.webm', PLAY), limits: APP },
  'audio-mp3-range': { html: el('audio', '/r/tone.mp3', 'autoplay muted'), limits: APP },
  'poster-preload-none': {
    html: el('video', '/r/small.mp4', 'preload="none" poster="/r/poster.png"'),
    limits: APP,
    fixedWait: 2500
  },
  'big-preload-metadata': {
    html: el('video', '/r/big.mp4', 'preload="metadata" muted'),
    limits: APP,
    fixedWait: 3000
  },
  'huge-preload-auto-paused': {
    html: el('video', '/r/huge.mp4', 'preload="auto" muted'),
    limits: BIG,
    fixedWait: 5000
  },
  'big-range-app': { html: el('video', '/r/big.mp4', PLAY), limits: APP },
  'big-norange-app': { html: el('video', '/n/big.mp4', PLAY), limits: APP },
  'big-range-big': { html: el('video', '/r/big.mp4', PLAY), limits: BIG },
  'big-norange-big': { html: el('video', '/n/big.mp4', PLAY), limits: BIG },
  'huge-range-big': { html: el('video', '/r/huge.mp4', PLAY), limits: BIG },
  'long-range-app': { html: el('video', '/r/long.mp4', PLAY), limits: APP, fixedWait: 15000 },
  'long-range-paused': {
    html: el('video', '/r/long.mp4', 'preload="auto" muted'),
    limits: APP,
    fixedWait: 8000
  },
  'long-range-fetchstream': {
    html: el('video', '/r/long.mp4', PLAY),
    limits: APP,
    mode: 'fetch',
    fixedWait: 15000
  },
  'mse-fetch': { html: MSE, limits: APP },
  'small-range-fetchstream': {
    html: el('video', '/r/small.mp4', PLAY),
    limits: APP,
    mode: 'fetch'
  },
  'big-range-fetchstream': { html: el('video', '/r/big.mp4', PLAY), limits: APP, mode: 'fetch' },
  'big-norange-fetchstream': { html: el('video', '/n/big.mp4', PLAY), limits: APP, mode: 'fetch' },
  'huge-range-fetchstream': { html: el('video', '/r/huge.mp4', PLAY), limits: APP, mode: 'fetch' },
  'big-range-streamcontent': { html: el('video', '/r/big.mp4', PLAY), limits: APP, mode: 'stream' },
  'big-norange-streamcontent': {
    html: el('video', '/n/big.mp4', PLAY),
    limits: APP,
    mode: 'stream'
  }
}

const served = []
const server = http.createServer((req, res) => {
  const range = req.headers.range ?? null
  const log = { url: req.url, range }
  served.push(log)
  if (req.url.startsWith('/page/')) {
    const c = CASES[req.url.slice(6)]
    const html = `<!doctype html><title>media probe</title>${c.html}`.replace(
      'SIZE',
      String(file('frag.mp4').length)
    )
    return res.writeHead(200, { 'content-type': 'text/html' }).end(html)
  }
  const m = /^\/([rn])\/(.+)$/.exec(req.url)
  if (!m || !fs.existsSync(path.join(FX, m[2]))) return res.writeHead(404).end()
  const body = file(m[2])
  const type = TYPES[m[2].split('.').pop()]
  const rm = range && /^bytes=(\d+)-(\d*)$/.exec(range)
  res.on('close', () => {
    log.sentBytes = res.socket ? res.socket.bytesWritten : undefined
    log.complete = res.writableFinished
  })
  if (m[1] === 'r' && rm) {
    const start = Number(rm[1])
    const end = rm[2] === '' ? body.length - 1 : Math.min(Number(rm[2]), body.length - 1)
    log.status = 206
    return res
      .writeHead(206, {
        'content-type': type,
        'accept-ranges': 'bytes',
        'content-range': `bytes ${start}-${end}/${body.length}`,
        'content-length': end - start + 1
      })
      .end(body.subarray(start, end + 1))
  }
  log.status = 200
  const headers = { 'content-type': type, 'content-length': body.length }
  if (m[1] === 'r') headers['accept-ranges'] = 'bytes'
  res.writeHead(200, headers).end(body)
})

// What a body should hash to: the whole file for a 200, the named slice for a 206.
function expected(url, status, contentRange) {
  const m = /^\/[rn]\/(.+)$/.exec(url)
  if (!m) return null
  const body = file(m[1])
  if (status === 206 && contentRange) {
    const r = /bytes (\d+)-(\d+)\/(\d+)/.exec(contentRange)
    const slice = body.subarray(Number(r[1]), Number(r[2]) + 1)
    return { len: slice.length, sha: sha(slice), whole: slice.length === body.length }
  }
  return { len: body.length, sha: sha(body), whole: true }
}

async function run(base, name) {
  const c = CASES[name]
  const win = new BrowserWindow({
    show: false,
    width: 1280,
    height: 900,
    webPreferences: {
      offscreen: true,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      session: session.fromPartition('media-probe-' + Date.now()),
      backgroundThrottling: false
    }
  })
  const wc = win.webContents
  const dbg = wc.debugger
  dbg.attach('1.3')
  const reqs = new Map()
  const order = []
  const fetched = []
  const streams = new Map()
  const pending = []
  const rel = (u) => u.replace(base, '')
  dbg.on('message', (_e, method, p) => {
    if (method === 'Network.requestWillBeSent') {
      const h = p.request.headers
      const r = { url: rel(p.request.url), type: p.type, range: h.Range ?? h.range ?? null }
      reqs.set(p.requestId, r)
      order.push(p.requestId)
    }
    const r = reqs.get(p.requestId)
    if (method === 'Network.responseReceived' && r) {
      const h = p.response.headers
      r.status = p.response.status
      r.contentRange = h['Content-Range'] ?? h['content-range'] ?? null
      r.type = p.type
      if (c.mode === 'stream' && p.type === 'Media') {
        const s = { chunks: [], error: null }
        streams.set(p.requestId, s)
        pending.push(
          dbg.sendCommand('Network.streamResourceContent', { requestId: p.requestId }).then(
            ({ bufferedData }) => s.chunks.unshift(Buffer.from(bufferedData, 'base64')),
            (err) => (s.error = String(err.message || err))
          )
        )
      }
    }
    if (method === 'Network.dataReceived' && r) {
      r.dataLength = (r.dataLength ?? 0) + p.dataLength
      const s = streams.get(p.requestId)
      if (s && p.data) s.chunks.push(Buffer.from(p.data, 'base64'))
    }
    if (method === 'Network.loadingFinished' && r) {
      r.finished = true
      r.encodedDataLength = p.encodedDataLength
    }
    if (method === 'Network.loadingFailed' && r) {
      r.failed = p.errorText + (p.canceled ? ' (canceled)' : '')
    }
    if (method === 'Fetch.requestPaused') {
      pending.push(
        (async () => {
          const started = Date.now()
          const h = Object.fromEntries(
            (p.responseHeaders ?? []).map(({ name: n, value }) => [n.toLowerCase(), value])
          )
          const entry = {
            url: rel(p.request.url),
            range: p.request.headers.Range ?? p.request.headers.range ?? null,
            status: p.responseStatusCode,
            contentRange: h['content-range'] ?? null
          }
          fetched.push(entry)
          try {
            const { stream } = await dbg.sendCommand('Fetch.takeResponseBodyAsStream', {
              requestId: p.requestId
            })
            const parts = []
            let reads = 0
            for (;;) {
              const { data, base64Encoded, eof } = await dbg.sendCommand('IO.read', {
                handle: stream,
                size: 65536
              })
              reads++
              if (data) parts.push(Buffer.from(data, base64Encoded ? 'base64' : 'utf8'))
              if (eof) break
            }
            await dbg.sendCommand('IO.close', { handle: stream })
            const body = Buffer.concat(parts)
            Object.assign(entry, { len: body.length, sha: sha(body), reads })
            entry.readMs = Date.now() - started
            entry.expected = expected(entry.url, entry.status, entry.contentRange)
            await dbg.sendCommand('Fetch.fulfillRequest', {
              requestId: p.requestId,
              responseCode: p.responseStatusCode,
              responseHeaders: p.responseHeaders,
              body: body.toString('base64')
            })
            entry.fulfilled = true
          } catch (err) {
            entry.error = String(err.message || err)
          }
        })()
      )
    }
  })
  await wc.loadURL('about:blank')
  await dbg.sendCommand('Network.enable', c.limits)
  await dbg.sendCommand('Network.configureDurableMessages', c.limits)
  if (c.mode === 'fetch') {
    await dbg.sendCommand('Fetch.enable', {
      patterns: [{ urlPattern: '*', resourceType: 'Media', requestStage: 'Response' }]
    })
  }
  const started = Date.now()
  await wc.loadURL(base + '/page/' + name)
  const facts = () =>
    wc.executeJavaScript(`(() => { const m = document.getElementById('m'); return {
      readyState: m.readyState, currentTime: m.currentTime, duration: m.duration, ended: m.ended,
      paused: m.paused, error: m.error && m.error.message, networkState: m.networkState,
      srcScheme: m.currentSrc.split(':')[0], mseError: window.__mseError ?? null,
      buffered: Array.from({ length: m.buffered.length }, (_, i) => [m.buffered.start(i), m.buffered.end(i)])
    } })()`)
  let media
  if (c.fixedWait) {
    await sleep(c.fixedWait)
    media = await facts()
  } else {
    for (;;) {
      media = await facts()
      if (media.ended || media.error || media.mseError || Date.now() - started > 40000) break
      await sleep(250)
    }
  }
  await sleep(700)
  await Promise.all(pending)
  const exchanges = []
  for (const id of order) {
    const r = reqs.get(id)
    if (r.url.startsWith('/page/')) continue
    const x = { ...r, expected: expected(r.url, r.status, r.contentRange) }
    try {
      const { body, base64Encoded } = await dbg.sendCommand('Network.getResponseBody', {
        requestId: id
      })
      const buf = Buffer.from(body, base64Encoded ? 'base64' : 'utf8')
      x.body = { len: buf.length, sha: sha(buf), base64Encoded }
      x.matches = x.expected ? x.body.sha === x.expected.sha : null
    } catch (err) {
      x.bodyError = String(err.message || err)
    }
    const s = streams.get(id)
    if (s) {
      const buf = Buffer.concat(s.chunks)
      x.streamed = { len: buf.length, sha: sha(buf), error: s.error }
      x.streamMatches = x.expected ? x.streamed.sha === x.expected.sha : null
    }
    exchanges.push(x)
  }
  win.destroy()
  return {
    case: name,
    mode: c.mode ?? 'network',
    limits: c.limits,
    elapsedMs: Date.now() - started,
    media,
    exchanges,
    fetched,
    served: served.filter((s) => !s.url.startsWith('/page/'))
  }
}

app.commandLine.appendSwitch('no-sandbox')
app.commandLine.appendSwitch('disable-dev-shm-usage')
setTimeout(() => {
  console.error('probe timeout')
  app.exit(2)
}, 80000)
app
  .whenReady()
  .then(async () => {
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const base = 'http://127.0.0.1:' + server.address().port
    const name = process.env.PROBE_CASE
    const result = await run(base, name)
    result.versions = { electron: process.versions.electron, chrome: process.versions.chrome }
    fs.writeFileSync(path.join(OUT, name + '.json'), JSON.stringify(result, null, 2))
    app.exit(0)
  })
  .catch((err) => {
    console.error('FATAL', (err && err.stack) || err)
    app.exit(1)
  })
process.on('unhandledRejection', (e) => console.error('UNHANDLED', (e && e.stack) || e))
```
