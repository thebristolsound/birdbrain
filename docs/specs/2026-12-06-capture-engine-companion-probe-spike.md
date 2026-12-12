# Capture engine stage-3 probe: `chrome.debugger` in the everyday browser

**Date:** 2026-12-06

**Status:** A measurement, not a decision. Complete for Chromium 155 and Chrome for Testing 159 on
one Linux host, apart from the entries marked not measured. A second run on 2026-12-07 measured
Brave 158 on one Windows host; [The Windows run](#the-windows-run) holds its answers. A third run on
2026-12-08 measured Chrome 158 on that host; [The Chrome run](#the-chrome-run) holds its answers.
Edge is not measured on any platform, and no macOS row is measured.

Answers probe questions P1 to P12 of the
[Companion design](2026-10-17-capture-engine-companion-design.md) (Open questions, "Probe questions
for step 1") by loading a throwaway extension that holds the `debugger` permission into each browser
and driving fixture pages on loopback through `chrome.debugger`. Issue #2376 asked for it as step 1
of the design's pull request split. "The design" below means that spec, and D and Q numbers are its
decisions and questions.

## Method

A throwaway script, reproduced under [The probe](#the-probe), served every page itself, wrote two
unpacked extensions to a temporary directory, and launched a browser on a new profile with both
loaded. The first extension's service worker ran one configuration and posted each result to the
script. The second extension exists only so P6 has another extension's page and another
extension's debugger session to meet. Each configuration ran once per browser on 2026-12-06, apart
from the reruns [P3](#p3-size) names and one later run [P4](#p4-device-pixels) names. The Linux run is described here, and the Windows run and the
Chrome run each in a section of its own. Runs made while the script was written are not counted.

**Host.** Omarchy 4.5.0 (Arch Linux), kernel `7.2.15-1-omarchy`, x86-64, 18 processor cores, 14 GB of memory.
The shell that ran the probe had `DISPLAY` and `WAYLAND_DISPLAY` unset.

**Display.** Every browser ran under `xvfb-run --auto-servernum -s "-screen 0 1280x1024x24"`, with
no window manager. The script read the whole screen with ImageMagick 7.1.2-34 (`import -window
root`) and sent one click or key press per run with `xdotool` 4.20260303.1.

**Script runtime.** Node 24.23.0.

**Browsers.**

| Product                              | `--version`                              | Executable                                                   | Installed as                                              |
| ------------------------------------ | ---------------------------------------- | ------------------------------------------------------------ | --------------------------------------------------------- |
| Chromium                             | `Chromium 155.0.8059.84 Arch Linux`      | `/usr/bin/chromium`                                          | Distribution package `chromium` `155.0.8059.84-1`         |
| Chrome for Testing                   | `Google Chrome for Testing 159.0.8154.6` | `~/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome` | Vendor archive, downloaded before this work by Playwright |
| Google Chrome, Microsoft Edge, Brave | Not measured on this host                | None found on `PATH`                                         | Not installed                                             |

Chrome for Testing is not a browser an Operator uses every day. It is the kind of build the
design's [Validation](2026-10-17-capture-engine-companion-design.md#validation) section runs its
suite in, so each entry gives it a row of its own. This build is newer than the 149 build that
`scripts/fetch-chrome-for-testing.mjs` pins.

**Launch.** `--user-data-dir=<new temporary directory>`, `--no-first-run`,
`--no-default-browser-check`, `--disable-sync`, `--password-store=basic`,
`--proxy-server=http://127.0.0.1:1`, `--ozone-platform=x11`, `--window-size=1200,900`,
`--window-position=0,0`, `--load-extension=<both extensions>`,
`--disable-features=DisableLoadExtensionCommandLineSwitch`, and `about:blank`. Nothing listens on
port 1, so the browser's own traffic stopped there, and fixture pages on `127.0.0.1` and
`127.0.0.2` bypassed the proxy. `--ozone-platform=x11` is there because this host's Chromium
otherwise looks for a Wayland display. Chrome for Testing also ran with
`--disable-field-trial-config`, apart from the one run P2 names. The display-scale runs added
`--force-device-scale-factor`, and one developer tools run added `--auto-open-devtools-for-tabs`.

**The extension.** Manifest version 3, with `debugger`, `pageCapture`, `tabs`, `scripting`,
`storage`, `management`, and `<all_urls>`. An extension loaded with `--load-extension` got access to
`file:` pages without being asked (P6), and the launch never showed a permission warning (P10).
The Chrome run found both of an extension loaded by hand at `chrome://extensions` as well.

**Reading the page.** Where an entry says what the page recorded, the fixture page kept its own
log of `resize`, `scroll`, `focus`, `blur`, `visibilitychange`, `beforeprint`, `afterprint`,
`pageshow`, and `pagehide` events, and the extension read that log with
`chrome.scripting.executeScript` in the main world, without the debugger.

## Results

Each entry gives the measured answer, then a row for each product.

### P1: Commands over `chrome.debugger`

**Every command on D3's list answered on both browsers, with no `Runtime.enable`.** The session
attached with protocol version `1.3` to a tab showing the fixture page of P2.

| Command                                                                                       | Chromium 155                                                                                                                                 | Chrome for Testing 159                                                                   |
| --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `Page.getFrameTree`                                                                           | Answered. The tree held the main frame and the same-site iframe, and not the cross-site iframe                                               | Same                                                                                     |
| `Page.createIsolatedWorld`                                                                    | Answered with an execution context                                                                                                           | Same                                                                                     |
| `Runtime.evaluate` with that `contextId`, reading `document.body.innerText`                   | Answered with the page's text                                                                                                                | Same                                                                                     |
| `Runtime.evaluate` there, reading `typeof window.__log`, a variable the page's own script set | `undefined`: the page's variables are out of reach from the isolated world                                                                   | Same                                                                                     |
| `Page.getNavigationHistory`                                                                   | Answered with the URL and title                                                                                                              | Same                                                                                     |
| `Page.getLayoutMetrics`                                                                       | Answered; `cssContentSize` 1,200 × 2,363                                                                                                     | Answered; `cssContentSize` 1,185 × 2,363, because this build draws a 15-pixel scroll bar |
| `Page.captureScreenshot` with `captureBeyondViewport` and a clip of the content size          | A PNG of 1,200 × 2,363 in 77 ms                                                                                                              | A PNG of 1,185 × 2,363                                                                   |
| `Page.captureSnapshot`                                                                        | 3,389 characters in 7 ms                                                                                                                     | Answered                                                                                 |
| `Page.printToPDF`                                                                             | 39,428 base64 characters in 21 ms                                                                                                            | Answered                                                                                 |
| `Page.printToPDF` with `transferMode: 'ReturnAsStream'`, then `IO.read` and `IO.close`        | A stream handle and no data; two `IO.read` calls returned the same 39,428 base64 characters, with `base64Encoded: true`; `IO.close` answered | Same                                                                                     |
| `Network.enable`, `Network.disable`                                                           | Answered                                                                                                                                     | Same                                                                                     |

Two commands off the list ran as controls. `Browser.getVersion` failed with `'Browser.getVersion'
wasn't found`, which matches the design's reading that `chrome.debugger` offers no `Browser`
domain. `Target.getTargets` failed with `Not allowed`. The session received no event during these
commands; it enabled no domain but `Network`, briefly.

The cross-site iframe was absent from `Page.getFrameTree` and present in the MHTML of P2. D7 step
2 reads the frame tree to create the isolated world in the main frame, which this does not affect.

| Product and platform          | Answer                                     |
| ----------------------------- | ------------------------------------------ |
| Chromium 155, Linux           | Every listed command answers               |
| Chrome for Testing 159, Linux | Same                                       |
| Brave 158, Windows            | Every listed command answers               |
| Chrome 158, Windows           | Every listed command answers               |
| Edge, any platform            | Not measured: not installed on either host |

### P2: MHTML equivalence

**`Page.captureSnapshot` matched `chrome.pageCapture.saveAsMHTML` part for part on the fixture, on
both browsers.** The extension called `pageCapture.saveAsMHTML` on the tab first, with no debugger
attached, then attached and called `Page.captureSnapshot`. The fixture page, `/page` in the script,
has a stylesheet with a background image, an image, a same-site and a cross-site iframe, text
written by a script, a sticky header, and a fixed footer. The comparison is the stage-2 probe's
P24 method: each file parsed into parts, and the header names, each part's `Content-Location`,
type, transfer encoding, and the SHA-256 of its decoded body compared, with the per-load frame
token in `cid:frame-…@mhtml.blink` references masked.

Both files had the same six header names and the same six parts, with every digest equal:

| `Content-Location`                       | Type        | Decoded bytes | SHA-256 of the decoded body                                        |
| ---------------------------------------- | ----------- | ------------- | ------------------------------------------------------------------ |
| `http://127.0.0.1:18991/page`            | `text/html` | 886           | `0afa9144df0849dfcb4c03dc649588471ffad4dcdfdc4966b37e77514d67a4de` |
| `http://127.0.0.1:18991/img.png`         | `image/png` | 79            | `8580edc6bac5307583563c3d0d9519164f0b3f51baac471daacba73445c0b4f0` |
| `http://127.0.0.1:18991/bg.png`          | `image/png` | 79            | `8580edc6bac5307583563c3d0d9519164f0b3f51baac471daacba73445c0b4f0` |
| `http://127.0.0.1:18991/style.css`       | `text/css`  | 93            | `d697611d49e2c189bdf37f96bc267a356f954cfb433a51fed7ae9c9c39bf5cf8` |
| `http://127.0.0.1:18991/frame?who=same`  | `text/html` | 175           | `f5585db95c5e854a3fe86a465254dc197611f07096cf885948048e983fec5aca` |
| `http://127.0.0.2:18991/frame?who=cross` | `text/html` | 176           | `40aa29c634be5afabd0aba04ace70a22c656c405952679c213665f330770cbdf` |

The whole files differ, as two saves of one page always do: each carries its own `Date` header and
multipart boundary. Chrome for Testing 159 gave the same six parts and digests with
`--disable-field-trial-config` and without it. The stage-2 probe found that Chrome for Testing 149
needed that switch (its P24); this build did not on this fixture.

The `pageCapture` output from the Chromium run is the known answer the design asks this probe to
commit, because step 5 of the split removes `pageCapture` from the Companion. It is under
[The known answer](#the-known-answer), and the table above is the form a test compares against.

| Product and platform          | Answer                                                        |
| ----------------------------- | ------------------------------------------------------------- |
| Chromium 155, Linux           | Equal to `pageCapture.saveAsMHTML` on this fixture            |
| Chrome for Testing 159, Linux | Equal, with and without `--disable-field-trial-config`        |
| Brave 158, Windows            | Equal to `pageCapture.saveAsMHTML`, with the same six digests |
| Chrome 158, Windows           | Equal to `pageCapture.saveAsMHTML`, with the same six digests |
| Edge, any platform            | Not measured: not installed on either host                    |

### P3: Size

**On the Linux host, the largest answers one `sendCommand` carried were an MHTML of 54.6 million characters, a PDF of
29.1 million base64 characters, and a PNG of 1,200 × 30,000 pixels. Larger pages did not stay loaded
on this host, so no ceiling of `sendCommand` itself was found.** The Windows run carried an MHTML
of 163.8 million characters. The MHTML fixture, `/big` in the
script, is one page holding that many megabytes of text that does not compress.

| Page           | `Page.captureSnapshot`, Chromium 155                                                                                                   |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| 10 MB of text  | 10,923,465 characters in 231 to 334 ms, over three runs                                                                                |
| 50 MB of text  | 54,614,105 characters in 1,049 ms and in 1,504 ms, over two runs. The page took 88 seconds to load in the second                       |
| 100 MB of text | No answer. After 132 seconds the tab's status read `unloaded`, and the attach that followed never settled inside the run's 700 seconds |
| 150 MB of text | In the first run, `Failed to generate MHTML` after 193,985 ms. In a second run the tab read `unloaded`, as for 100 MB                  |

The first Chromium run loaded 10, 50, 150, and 250 MB pages in one browser, and its 250 MB row
returned 37.9 million characters, fewer than the 50 MB page: the page had not finished loading, and
that run did not check. The later runs record the page's text length before the snapshot and load
one size per browser. On Chrome for Testing 159 the 10 MB page gave the same 10,923,465 characters
in 202 ms, and the 50 MB page's tab read `unloaded` after 131 seconds in its one run of that size.
An `unloaded` tab is one the browser discarded or whose renderer ended; the probe did not find out
which, and the host had about 6 GB of memory available.

`MAX_MHTML_SIZE` is 200 MB. No MHTML above 55 million characters came back on this host. On the
Windows host one answer carried 163.8 million characters, and the 200 MB page did not finish
loading, so whether one `sendCommand` answer can carry an MHTML at that cap is not measured.

| Artifact                         | Chromium 155                                                                     |
| -------------------------------- | -------------------------------------------------------------------------------- |
| PDF of the 10 MB page            | 29,129,396 base64 characters in 8,751 ms; 29,129,696 in 8,536 ms in a second run |
| PNG of a page 5,000 pixels tall  | 1,200 × 5,000; 125,372 base64 characters in 122 to 212 ms                        |
| PNG of a page 16,384 pixels tall | 1,200 × 16,384; 405,896 characters in 262 to 568 ms                              |
| PNG of a page 30,000 pixels tall | 1,200 × 30,000; 700,784 characters in 466 to 879 ms                              |
| PDF of each of those three pages | 11,748 to 26,268 characters in 12 to 30 ms                                       |

The tall pages are a plain gradient, which compresses well, so these PNG sizes are a floor.
`Page.captureScreenshot` returned the whole 30,000-pixel height in one image: the browser applied no
cap of its own at that size.

| Product and platform          | Answer                                                                                                           |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Chromium 155, Linux           | 54.6 million characters of MHTML in one answer in about 1 to 1.5 s; no larger page stayed loaded                 |
| Chrome for Testing 159, Linux | 10.9 million characters in one answer; the 50 MB page did not stay loaded                                        |
| Brave 158, Windows            | 163.8 million characters of MHTML in one answer in 5.4 s; the 200 MB page did not finish loading                 |
| Chrome 158, Windows           | 109.2 million characters of MHTML in one answer in 2.1 s; the 150 MB and 200 MB runs ended with the browser gone |
| Edge, any platform            | Not measured: not installed on either host                                                                       |

### P4: Device pixels

**The screenshot comes back in device pixels, so D8's caps need the ratio.** Each run launched the
browser with `--force-device-scale-factor` and took two screenshots of the P2 fixture with
`captureBeyondViewport`: one with a clip of `cssContentSize` at `scale: 1`, and one with no clip.

| Scale | `devicePixelRatio` | `cssContentSize` | `contentSize` | PNG with the clip, Chromium 155 | PNG with the clip, Chrome for Testing 159 |
| ----- | ------------------ | ---------------- | ------------- | ------------------------------- | ----------------------------------------- |
| 1     | 1                  | 1,200 × 2,363    | 1,200 × 2,363 | 1,200 × 2,363                   | 1,185 × 2,363                             |
| 1.25  | 1.25               | 1,200 × 2,362    | 1,500 × 2,953 | 1,500 × 2,953                   | 1,480 × 2,953                             |
| 1.5   | 1.5                | 1,200 × 2,364    | 1,800 × 3,546 | 1,800 × 3,546                   | 1,776 × 3,546                             |
| 2     | 2                  | 1,200 × 2,363    | 2,400 × 4,727 | 2,400 × 4,726                   | 2,370 × 4,726                             |

The `cssContentSize` and `contentSize` columns are Chromium's. The image is the CSS size times the
ratio, to within one pixel, and matches `Page.getLayoutMetrics`'s `contentSize`. A clip `scale` of 1
does not bring it back to CSS pixels. The CSS height itself moved by a pixel between scales. On
Chromium the screenshot with no clip had the same size as the one with the clip; on Chrome for
Testing it was 15 CSS pixels wider, the scroll bar.

`--force-device-scale-factor` stands in for a display's scale here. The Windows run read a real
ratio of 1.18 with no switch.

**A clip `scale` of one over the ratio brings the image back to CSS pixels.** A further run on
2026-12-08, on the Linux host, added one screenshot to the `scale` configuration with the clip
`scale` set to `1 / devicePixelRatio`, on the fixture page and on a page 20,000 pixels tall.

| Build and ratio            | CSS content size | Image, clip `scale` 1 | Image, clip `scale` 1 / ratio |
| -------------------------- | ---------------- | --------------------- | ----------------------------- |
| Chromium 155, 1.25         | 1,200 × 2,362    | 1,500 × 2,953         | 1,200 × 2,362                 |
| Chromium 155, 1.5          | 1,200 × 2,364    | 1,800 × 3,546         | 1,200 × 2,364                 |
| Chromium 155, 2            | 1,200 × 2,363    | 2,400 × 4,726         | 1,200 × 2,363                 |
| Chromium 155, 2, tall page | 1,200 × 20,000   | 2,400 × 40,000        | 1,200 × 20,000                |
| Chrome for Testing 159, 2  | 1,185 × 2,363    | 2,370 × 4,726         | 1,185 × 2,363                 |

The tall page came back at 1,200 × 20,000 at ratios 1.25 and 1.5 as well, and Chrome for Testing
gave 1,184 × 2,362 and 1,184 × 20,000 at 1.25. Each ran once. Brave and Chrome on Windows, and a
ratio that is not forced, were not run this way. The scale passed was `1 / devicePixelRatio`, with
the ratio read in the isolated world; an over-wide page, where a second factor multiplies it, was
not run.

The script under [The probe](#the-probe) does not hold this run. It added these lines to the
`scale` configuration in `sw.js`, after the `const out = { ... }` object closes, and ran the
`scale` commands of `batch.sh`:

```js
const dpr = out.devicePixelRatio
const inv = async (tabId, size) =>
  brief(
    await cmd(tabId, 'Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width: size.width, height: size.height, scale: 1 / dpr }
    }),
    (r) => ({ base64Chars: r.data.length, ...pngSize(r.data) })
  )
out.clipInverse = await inv(tab.id, m.r.cssContentSize)
const tall = await openTab(`${BASE}/tall?h=20000`)
await sleep(500)
await attach(tall.id)
const mt = await cmd(tall.id, 'Page.getLayoutMetrics')
out.tall = {
  cssContentSize: mt.r?.cssContentSize,
  contentSize: mt.r?.contentSize,
  clipScale1: await screenshot(tall.id, mt.r?.cssContentSize),
  clipInverse: await inv(tall.id, mt.r.cssContentSize)
}
await detach(tall.id)
```

| Product and platform          | Answer                                                                                       |
| ----------------------------- | -------------------------------------------------------------------------------------------- |
| Chromium 155, Linux           | Image size is the CSS content size times `devicePixelRatio`; the caps need the ratio         |
| Chrome for Testing 159, Linux | Same, less the scroll bar's width                                                            |
| Brave 158, Windows            | Image size is the CSS content size times `devicePixelRatio`, at a real ratio of 1.18 as well |
| Chrome 158, Windows           | The same image sizes as Brave at every scale                                                 |
| Edge, any platform            | Not measured: not installed on either host                                                   |

### P5: The infobar

**The infobar showed in every window, took 56 CSS pixels from each page, stayed about 5.3 seconds
after the detach, and its Cancel button ended the session at once.** The label read `"Companion
Probe" started debugging this browser`, the extension's `name`, with a **Cancel** button, and a close
button at the right edge.

- **Which windows.** With a second window open, the tab in each window lost 56 pixels of
  `innerHeight` after the attach to the first window's tab: 813 to 757 on Chromium, and 757 to 700
  on Chrome for Testing, whose own infobar already takes 56. The screenshot of the display showed
  the infobar on the first window; with no window manager the second window was not drawn on top,
  so its infobar is read from its viewport, not seen.
- **How long.** The script read `innerHeight` every 250 ms after the detach. On Chromium, with one
  window, the height came back at the reading 5,328 ms after the detach, and at 5,329 ms in a
  second trial. In that second trial the script had attached and detached twice in the five seconds
  before, so each detach starts the wait again. With two windows the second window's tab came back
  at 5,337 ms on Chromium and 5,293 ms on Chrome for Testing.
- **What the page receives.** One `resize` event when the infobar appears and one when it goes. A
  tab in a window that had lost the focus to the second window had become `hidden`, recorded no
  `resize` event, and still read the shorter `innerHeight` ten seconds after the detach.
- **Cancel.** With one `Runtime.evaluate` pending on a promise, a click on **Cancel** failed the
  pending command with `Detached while handling command.` 108 ms after the click on Chromium and
  111 ms on Chrome for Testing. `chrome.debugger.onDetach` reported `canceled_by_user`, the next
  command failed with `Debugger is not attached to the tab with id: …`, and `innerHeight` was back
  within half a second: Cancel closes the infobar without the five-second wait.
- **The close button.** On Chromium a click on the close button did the same as Cancel: the same
  error on the pending command after 109 ms, and `canceled_by_user`. The design says the infobar's
  only button is Cancel.

| Product and platform          | Answer                                                                                                                 |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Chromium 155, Linux           | Every window; 56 pixels; about 5.3 s after the last detach; Cancel and the close button detach with `canceled_by_user` |
| Chrome for Testing 159, Linux | Same; the close button was not clicked                                                                                 |
| Brave 158, Windows            | Every window; 55 pixels; about 5 s after the last detach; Cancel and the close button detach with `canceled_by_user`   |
| Chrome 158, Windows           | Every window; 56 pixels; about 5 s after the last detach; Cancel and the close button detach with `canceled_by_user`   |
| Edge, any platform            | Not measured: not installed on either host                                                                             |

### P6: Refused attaches

**Chrome refused `chrome://` pages, the Chrome Web Store, another extension's page, and
`view-source:`. It did not refuse the PDF viewer, a second extension's session, or the developer tools.** Both
browsers gave the same answers and the same text.

| Target                                                                                     | `chrome.debugger.attach`                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `chrome://version`, `chrome://extensions`                                                  | Refused: `Cannot access a chrome:// URL`                                                                                                                                                                                                                             |
| `https://chromewebstore.google.com/`, which did not load, because the probe has no network | Refused: `The extensions gallery cannot be scripted.`                                                                                                                                                                                                                |
| Another extension's page                                                                   | Refused: `Cannot access a chrome-extension:// URL of different extension`                                                                                                                                                                                            |
| `view-source:` of a fixture page                                                           | Refused: `Cannot access contents of url "view-source:…". Extension manifest must request permission to access this host.`                                                                                                                                            |
| A `file:` page                                                                             | Attached, and `Page.captureSnapshot` answered. `chrome.extension.isAllowedFileSchemeAccess()` was `true`: an extension loaded from the command line has file access. The refusal without it was measured on Chrome 158 only, under [The Chrome run](#the-chrome-run) |
| A PDF in Chrome's viewer                                                                   | Attached. `Page.captureSnapshot` returned 67,191 characters, which the probe did not open                                                                                                                                                                            |
| `about:blank`, a `data:` page                                                              | Attached                                                                                                                                                                                                                                                             |
| A tab the second extension had already attached to                                         | Attached, and commands answered. Two extensions held sessions on one tab                                                                                                                                                                                             |
| A tab this extension had already attached to                                               | Refused: `Another debugger is already attached to the tab with id: …`                                                                                                                                                                                                |
| A tab with the developer tools already open (`--auto-open-devtools-for-tabs`)              | Attached; commands and `Page.captureSnapshot` answered                                                                                                                                                                                                               |
| The developer tools opened with F12 while a command was pending                            | The session stayed. The pending command finished after its 12 seconds, the next command answered, and `onDetach` did not fire. A screenshot shows them docked in the tab with the infobar above it                                                                   |
| The tab closed while a command was pending                                                 | The command failed with `Detached while handling command.`; `onDetach` reported `target_closed`                                                                                                                                                                      |
| The tab navigated while a command was pending in the isolated world                        | The command failed with `Inspected target navigated or closed`, and the next command failed with `Not attached to an active page`. `onDetach` did not fire for it                                                                                                    |

A screenshot policy (`DisableScreenshots`, or a Data Loss Prevention rule) was not measured: the
host has no managed policy.

| Product and platform          | Answer                                                                                       |
| ----------------------------- | -------------------------------------------------------------------------------------------- |
| Chromium 155, Linux           | As the table                                                                                 |
| Chrome for Testing 159, Linux | Same                                                                                         |
| Brave 158, Windows            | As the table, with the same error strings                                                    |
| Chrome 158, Windows           | As the table, with the same error strings; a `file:` page is refused once file access is off |
| Edge, any platform            | Not measured: not installed on either host                                                   |

### P7: Service worker lifetime

**With the debugger attached, the service worker stayed alive through every wait the probe tried,
the longest a single command of 330 seconds.** The worker posts a line when it starts, and a second
start would post `reboot`; none did. During each phase the worker made no other extension API call
and no `fetch`.

| Phase                                                                              | Chromium 155                                   | Chrome for Testing 159    |
| ---------------------------------------------------------------------------------- | ---------------------------------------------- | ------------------------- |
| Attached; one `Runtime.evaluate` every 10 s for 150 s                              | Alive at 150.2 s                               | Alive at 150.2 s          |
| Attached; no call at all for 75 s                                                  | Alive                                          | Alive                     |
| Attached; one `Runtime.evaluate` awaiting a promise for 120 s                      | Answered after 120,002 ms                      | Answered after 120,002 ms |
| Attached; one `Runtime.evaluate` awaiting a promise for 330 s, in a run of its own | Answered after 330,002 ms                      | Not run                   |
| Detached; no call at all for 75 s, a control                                       | The worker posted nothing more: it had stopped | Same                      |

The 330-second command outlasted the five minutes the lifecycle page gives a single request. A
120-second Scroll-to-load made of round trips (D9) is inside what was measured.

| Product and platform          | Answer                                                            |
| ----------------------------- | ----------------------------------------------------------------- |
| Chromium 155, Linux           | An attached session keeps the worker alive; one command ran 330 s |
| Chrome for Testing 159, Linux | An attached session keeps the worker alive; one command ran 120 s |
| Brave 158, Windows            | An attached session keeps the worker alive; one command ran 330 s |
| Chrome 158, Windows           | An attached session keeps the worker alive; one command ran 330 s |
| Edge, any platform            | Not measured: not installed on either host                        |

### P8: Waiting for lazy loads

**Without `Network`, the engine can see a lazy load in the page's resource timing list only once
its response has ended.** The fixture page starts two image requests when its foot scrolls into
view: one answered at once and one held for three seconds. The session read
`performance.getEntriesByType('resource')` in the isolated world and set a `PerformanceObserver`
there, then scrolled to the foot with `window.scrollTo`.

| Reading                       | Resource timing list     | Observer    |
| ----------------------------- | ------------------------ | ----------- |
| Before the scroll             | Empty                    | Not set yet |
| One second after              | `/lazy.png`              | `/lazy.png` |
| Four and a half seconds after | `/lazy.png`, `/slow.png` | Both        |

One second after the scroll the held request was in flight and neither reading showed it. A wait
for quiet built on resource timing alone cannot tell "nothing in flight" from "one request not yet
answered"; it can only wait for the list to stop growing.

`Network.enable` answered (P1). With it on for 1.5 seconds, nothing the page recorded changed: the
event log, `navigator.webdriver`, `document.hasFocus()`, `visibilityState`, and the resource list
were the same before and after. The probe's one detector check, the stage-1 `Error.stack` getter
count, read zero with `Runtime.enable` on as well, so it failed its positive control and shows
nothing about `Network`. The stage-2 probe's stronger check for `Runtime.enable` (its P3, second
host) was not run here.

| Product and platform          | Answer                                                                                                                                                |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chromium 155, Linux           | Finished loads are visible without `Network`; in-flight requests are not. Nothing recorded changed with `Network` on, by checks that cannot detect it |
| Chrome for Testing 159, Linux | Same                                                                                                                                                  |
| Brave 158, Windows            | Same as Chromium                                                                                                                                      |
| Chrome 158, Windows           | Same as Chromium                                                                                                                                      |
| Edge, any platform            | Not measured: not installed on either host                                                                                                            |

### P9: What the page can observe

**Across the D7 sequence the page recorded the infobar's resize, the scroll, one more resize at the
screenshot, and the print events, and nothing else.** The session ran the sequence on the P8
fixture, and the extension read the page's log after each step.

| Step                                                                                            | What the page recorded                                                                                                                                         |
| ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Attach                                                                                          | One `resize`, 56 pixels shorter, when the infobar appeared. In this run the infobar was already showing from P1's session, so the event came before the attach |
| `Page.createIsolatedWorld`, and reads of `visibilityState`, `hasFocus()`, and `innerText` there | Nothing                                                                                                                                                        |
| `window.scrollTo` to the foot and back, in the isolated world                                   | Two `scroll` events, and the page's own `IntersectionObserver` fired and started its lazy loads                                                                |
| `Page.captureScreenshot` with `captureBeyondViewport`                                           | One `resize` event, with `innerHeight` unchanged                                                                                                               |
| `Page.captureSnapshot`                                                                          | Nothing                                                                                                                                                        |
| `Page.printToPDF`                                                                               | `beforeprint` and `afterprint`                                                                                                                                 |
| `Network.enable`                                                                                | Nothing                                                                                                                                                        |
| Detach                                                                                          | One `resize` when the infobar went, about five seconds later                                                                                                   |

Throughout, `navigator.webdriver` was `false`, `document.hasFocus()` was `true`, and
`visibilityState` was `visible`. In a launched browser the stage-2 probe read `navigator.webdriver`
as `true`.

The comparison with today's stitcher was not measured: the probe did not load the shipped
extension, which needs the app running to capture.

| Product and platform          | Answer                                                                                                                    |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Chromium 155, Linux           | `resize` at the infobar and at the screenshot, `scroll`, `beforeprint`, `afterprint`; `navigator.webdriver` stays `false` |
| Chrome for Testing 159, Linux | Same                                                                                                                      |
| Brave 158, Windows            | Same as Chromium                                                                                                          |
| Chrome 158, Windows           | Same events as Chromium, and one `blur` in each run whose cause is not established                                        |
| Edge, any platform            | Not measured: not installed on either host                                                                                |

### P10: Install and reload

**A Reload at `chrome://extensions` that adds `debugger` left the extension enabled with no
warning, on Chrome 158 on Windows, in a profile that had held the permission before. A packed
update is not measured.** The Reload reading is under
[The Chrome run](#the-chrome-run). The Linux run and the Brave run could not press Reload, and no
run packed an extension.

What those two runs measured is narrower. The probe launched each browser with the extension's
manifest lacking `debugger`, closed it, added `debugger` and a higher version to the manifest, and launched again on
the same profile with the same `--load-extension`. On the second launch the worker ran,
`chrome.management.getSelf()` reported `enabled: true`, `installType: 'development'`, and no
`disabledReason`, `chrome.permissions.contains` reported `debugger`, and the screenshot of the
display showed no warning. An extension loaded from the command line is loaded anew at each launch,
so this says nothing about what an Operator sees on Reload, and nothing about a packed update.

| Product and platform                                                          | Answer                                                                                                            |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Reload of an unpacked extension at `chrome://extensions`, Chrome 158, Windows | Enabled, `debugger` granted, no warning or prompt; the profile had held the permission before                     |
| Reload of an unpacked extension at `chrome://extensions`, any other product   | Not measured: needs a person at the browser                                                                       |
| Update of a packed extension, any product                                     | Not measured: no packed extension was built                                                                       |
| Command-line load, Chromium 155 and Chrome for Testing 159, Linux             | The permission is granted with no warning                                                                         |
| Command-line load, Brave 158, Windows                                         | The permission is granted with no warning                                                                         |
| Chrome 158, Windows                                                           | A Reload that adds `debugger` leaves the extension enabled, with no warning, in a profile that had held it before |
| Edge, any platform                                                            | Not measured: not installed on either host                                                                        |

### P11: Browser identity

**The service worker's user agent carries the major version only, and its brand list names
"Chromium" on both builds.**

| Reading in the service worker                                       | Chromium 155                                                                                            | Chrome for Testing 159           |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | -------------------------------- |
| `navigator.userAgent`                                               | `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36` | The same with `Chrome/159.0.0.0` |
| `navigator.userAgentData.brands`                                    | `Chromium` 155, `Not(A:Brand` 24                                                                        | `Chromium` 159, `Not/A)Brand` 8  |
| `getHighEntropyValues`: `fullVersionList`                           | `Chromium` `155.0.8059.84`                                                                              | `Chromium` `159.0.8154.6`        |
| `getHighEntropyValues`: `uaFullVersion`, `platform`, `architecture` | `155.0.8059.84`, `Linux`, `x86`                                                                         | `159.0.8154.6`, `Linux`, `x86`   |
| `getHighEntropyValues`: `platformVersion`, `model`                  | Empty strings                                                                                           | Empty strings                    |

Neither build names a product beyond `Chromium`, so these readings do not tell Chrome for Testing
from Chromium. Brave on Windows adds `Brave` to the brand list, and Chrome on Windows adds
`Google Chrome`. What Edge puts there was not measured.

| Product and platform          | Answer                                                                                       |
| ----------------------------- | -------------------------------------------------------------------------------------------- |
| Chromium 155, Linux           | Reduced user agent; full version only through `getHighEntropyValues`                         |
| Chrome for Testing 159, Linux | Same; brands name `Chromium`                                                                 |
| Brave 158, Windows            | Reduced user agent; brands name `Brave`; the full version is reduced as well                 |
| Chrome 158, Windows           | Reduced user agent; brands name `Google Chrome`; full version through `getHighEntropyValues` |
| Edge, any platform            | Not measured: not installed on either host                                                   |

### P12: Tabs not in front

**A tab behind another in its window gave a screenshot, MHTML, and a PDF, and stayed behind.** The
extension opened a 2,000-pixel fixture page, opened `about:blank` in front of it, and attached to
the fixture tab. Its `visibilityState` read `hidden`. `Page.captureScreenshot` returned a PNG of the
full content size (1,200 × 2,000 on Chromium, 1,185 × 2,000 on Chrome for Testing),
`Page.captureSnapshot` and `Page.printToPDF` answered, and the tab was still not active afterwards.
The page recorded one `resize` event, then `beforeprint` and `afterprint`. The probe checked the
image's size, not that it showed the page's current content.

A tab in a minimized window was not measured on Linux. With no window manager,
`chrome.windows.update({ state: 'minimized' })` returned `normal` and the window stayed as it was.
The Windows run measured it.

| Product and platform                                                        | Answer                                                                                                                      |
| --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| A background tab, Chromium 155 and Chrome for Testing 159, Linux            | All three artifacts returned; the tab stayed behind                                                                         |
| A tab in a minimized window, Chromium 155 and Chrome for Testing 159, Linux | Not measured: the display has no window manager                                                                             |
| Brave 158, Windows                                                          | A background tab as Linux. In a minimized window MHTML and PDF return at once, and the screenshot after 1.5 to 3 minutes    |
| Chrome 158, Windows                                                         | A background tab as Linux. In a minimized window MHTML and PDF return at once, and the screenshot after 111 and 114 seconds |
| Edge, any platform                                                          | Not measured: not installed on either host                                                                                  |

## The Windows run

A second run on 2026-12-07 took the same probe to a Windows desktop. It measured Brave. Chrome
did not load the extension from the command line, and Edge is not installed there. Chrome was
measured a day later, under [The Chrome run](#the-chrome-run). Each
configuration ran once, apart from `main`, the 10 MB size, and the 50 MB size, which ran twice.

**Host.** Windows 11 Pro 25H2, build `26200.10075`, 20 logical processors, 63.7 GB of memory with
18.9 GB free at the start. The primary monitor is 3440 × 1440 at 100% scale, and the Windows text
size setting is 118%. Node `24.14.0` ran the script.

**Desktop.** The browser ran on the real desktop, and a person was using that desktop during the
runs. Three readings were affected, and each is named where it appears.

| Product        | Version                        | Executable                                                           | Extension loaded |
| -------------- | ------------------------------ | -------------------------------------------------------------------- | ---------------- |
| Brave          | `Brave Browser 158.1.100.62`   | `C:\Program Files\BraveSoftware\Brave-Browser\Application\brave.exe` | Yes              |
| Google Chrome  | `Google Chrome 158.0.8127.108` | `C:\Program Files\Google\Chrome\Application\chrome.exe`              | No               |
| Microsoft Edge | None                           | No `msedge.exe` on the machine                                       | Not run          |

Both installed browsers came from the per-machine installer. The versions come from each
executable's version resource: on Windows `chrome.exe --version` prints nothing.

- **Chrome ignores `--load-extension`.** With the probe's switches, the service worker posted
  nothing in `reload` or in `main` within 30 seconds. The browser's log reads
  `--load-extension is not allowed in Google Chrome, ignoring.`, from `extension_service.cc`. The
  same line appears with and without `--disable-features=DisableLoadExtensionCommandLineSwitch`.
  The probe did not work around it: it changed no policy and used no existing profile.
- **Edge is not installed.** The machine holds the WebView2 runtime, a Store stub package, and a
  folder of leftover files with no browser executable. The run installed nothing.
- **Brave loaded the extension** with the same switches and logged no warning. Brave without the
  `--disable-features` switch was not tried.

### What changed in the script

The Windows port is not reproduced in this document. Its changes to the files under
[The probe](#the-probe) were these:

- **Display helpers.** A PowerShell helper replaced `import` and `xdotool`. It captures each window
  of the browser process with `PrintWindow`, sends F12 with `keybd_event`, and clicks with
  `SetCursorPos` and `mouse_event`. The script no longer runs under `xvfb-run`, and
  `--ozone-platform=x11` is gone.
- **Launch and exit.** The version comes from the executable's version resource. The script closes
  the browser with `WM_CLOSE`, then `taskkill` after eight seconds. Brave asks for confirmation
  when a window with several tabs closes, so most runs ended with `taskkill`.
- **Server.** The fixture server listens on `127.0.0.1` and `127.0.0.2`, not on every address, so
  Windows Firewall does not prompt.
- **Window on top.** A new `top=1` argument keeps the browser's windows above the others without
  activating them. The first `main` run lacked it, and another window covered the probe.
- **Service worker.** The Cancel run records the time the pending command settled, the size run
  takes its load wait from a `waitTicks` argument, and the size run records detaches.

### Answers for Brave 158

**P1.** Every listed command answered, with no `Runtime.enable`, over protocol version `1.3`, and
the session received no event. `Page.getFrameTree` returned the main frame and the same-site
iframe, not the cross-site iframe. `Browser.getVersion` failed with
`'Browser.getVersion' wasn't found`, and `Target.getTargets` failed with `Not allowed`.
`Page.printToPDF` returned the fixture's PDF as 86,704 base64 characters, and with
`ReturnAsStream` it returned a handle that `IO.read` and `IO.close` served.

**P2.** `Page.captureSnapshot` matched `pageCapture.saveAsMHTML` part for part. All six parts have
the decoded sizes and SHA-256 digests of the table under [P2](#p2-mhtml-equivalence).

**P3.** The largest answer one `sendCommand` carried was an MHTML of 163.8 million characters. No
ceiling was found, and nothing at or above the 200 MB cap was measured.

| Page           | Loaded after       | `Page.captureSnapshot`                                          |
| -------------- | ------------------ | --------------------------------------------------------------- |
| 10 MB of text  | 19 s and 22 s      | 10,923,465 characters in 216 ms and in 156 ms, over two runs    |
| 50 MB of text  | 554 s              | 54,614,105 characters in 664 ms                                 |
| 100 MB of text | 920 s              | 109,227,407 characters in 1,737 ms                              |
| 150 MB of text | 4,910 s            | 163,840,707 characters in 5,352 ms                              |
| 200 MB of text | Not within 4,862 s | Not measured: the browser's window was closed, not by the probe |
| 250 MB of text | Not run            | Not measured                                                    |

The 150 MB page's renderer used about 5.2 GB of memory and more than 5,400 seconds of processor
time, so on this host the page's load was the limit, not memory. The 150 MB and 200 MB runs
overlapped, which may have slowed both. A first 50 MB run read the page after 120 seconds while the
tab was still loading and is not counted. After its snapshot the 150 MB run stalled with its window
minimized, not by the probe, so that run has no tall-page readings.

| Artifact                         | Brave 158                                                                                                                                                   |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PDF of the 10 MB page            | 17,785,704 base64 characters in 6,213 ms. An earlier run failed with `Detached while handling command.` after 5,923 ms, for a reason the run did not record |
| PNG of a page 5,000 pixels tall  | 1,383 × 5,900; 99,504 base64 characters in 109 to 175 ms                                                                                                    |
| PNG of a page 16,384 pixels tall | 1,383 × 19,333; 327,288 characters in 306 to 574 ms                                                                                                         |
| PNG of a page 30,000 pixels tall | 1,383 × 35,400; 593,264 characters in 475 to 985 ms                                                                                                         |
| PDF of each of those three pages | 22,316 to 36,876 characters in 25 to 75 ms                                                                                                                  |

**P4.** The image is the CSS content size times `devicePixelRatio`, with a clip `scale` of 1. With
no scale switch the browser read a `devicePixelRatio` of 1.18, from the Windows text size, so this
is a reading at a real display setting.

| Scale                           | `cssContentSize` | PNG with the clip | PNG with no clip |
| ------------------------------- | ---------------- | ----------------- | ---------------- |
| `--force-device-scale-factor=1` | 1,169 × 2,363    | 1,169 × 2,363     | 1,184 × 2,363    |
| 1.25                            | 1,171 × 2,361    | 1,464 × 2,951     | 1,483 × 2,951    |
| 1.5                             | 1,170 × 2,363    | 1,755 × 3,545     | 1,779 × 3,545    |
| 2                               | 1,172 × 2,363    | 2,344 × 4,726     | 2,374 × 4,726    |
| No switch, ratio 1.18           | 1,172 × 2,362    | 1,383 × 2,787     | 1,401 × 2,787    |

The image with no clip is wider by the scroll bar, as on Chrome for Testing.

**P5.** The label reads `"Companion Probe" started debugging this browser`, with a Cancel button
and a close button, the same wording as Chromium's.

- **Size.** `innerHeight` went from 813 to 758, which is 55 CSS pixels.
- **Which windows.** With a second window open, both tabs lost the 55 pixels, and a screenshot of
  each window shows the infobar. On Windows `--window-size` and `--window-position` also placed the
  second window, so it sat exactly over the first.
- **How long.** `innerHeight` was back at readings between 5,010 and 5,259 ms after the last
  detach, at a 250 ms poll. The covered window's tab was `hidden` and still read 758 after 10
  seconds.
- **Cancel and the close button.** Each failed the pending command with
  `Detached while handling command.`, 267 ms and 268 ms after the click was sent, and `onDetach`
  reported `canceled_by_user`.

**P6.** Every row of the table under [P6](#p6-refused-attaches) had the same outcome and the same
error string. The PDF viewer's snapshot was 421,517 characters. The developer tools did not detach
the session, whether they were open before the attach or opened with F12 during a command.

**P7.** An attached session kept the worker alive through 150 seconds of commands, 75 idle
seconds, one command of 120 seconds, and one command of 330 seconds. Detached and idle for 75
seconds, the worker posted nothing more.

**P8.** The same as Linux: `/lazy.png` showed one second after the scroll, `/slow.png` only once
it finished, and nothing the page recorded changed with `Network` on. The detector check failed its
positive control here too.

**P9.** In the second `main` run the page recorded one `resize` at the infobar, two `scroll`
events, one `resize` at the screenshot, `beforeprint` and `afterprint`, and one `resize` when the
infobar went. `navigator.webdriver` stayed `false`. The first `main` run recorded `blur` and
`visibilitychange` while another window covered the probe, and is not counted.

**P10.** The command-line case matched Linux: after the reload that added `debugger`, the
extension was enabled with no `disabledReason` and no warning on screen. The two cases the design
asks about were not driven.

**P11.**

| Reading in the service worker               | Brave 158                                                                                                         |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `navigator.userAgent`                       | `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36` |
| `navigator.userAgentData.brands`            | `Chromium` 158, `Not.A/Brand` 24, `Brave` 158                                                                     |
| `fullVersionList`                           | `Chromium` `158.0.0.0`, `Not.A/Brand` `24.0.0.0`, `Brave` `158.0.0.0`                                             |
| `uaFullVersion`, `platform`, `architecture` | `158.0.0.0`, `Windows`, `x86`                                                                                     |
| `platformVersion`, `model`                  | `19.0.0`, an empty string                                                                                         |

Brave names itself in the brand list, and it reduces the full version to the major version even
through `getHighEntropyValues`.

**P12.** A background tab gave all three artifacts and stayed behind: a PNG of 1,383 × 2,360 in
560 ms, a snapshot, and a PDF. A tab in a minimized window was measured here.
`chrome.windows.update` returned `minimized`, the attach succeeded, and `visibilityState` read
`hidden`. `Page.captureSnapshot` answered in 10 ms and `Page.printToPDF` in 26 to 33 ms.
`Page.captureScreenshot` returned an image of the right size only after 91,584 ms in one run and
178,548 ms in the other. These readings come from both `main` runs, including the one another
window covered, which P9 does not count.

### Where Brave on Windows differs from Linux

- **Size (P3).** Pages of 100 MB and 150 MB stayed loaded and came back in one answer. The 50 MB
  count is the same number as on Linux.
- **A minimized window (P12).** The screenshot takes one and a half to three minutes. The other two
  artifacts are immediate.
- **Brands (P11).** The list names `Brave`, the full version is reduced, and `platformVersion` is
  `19.0.0`.
- **The infobar (P5).** It is 55 pixels, not 56. Cancel took about 267 ms from the click, against
  about 110 ms on Linux, with a different way of sending the click.
- **PDF sizes.** The fixture's PDF is 86,704 base64 characters, against 39,428 on Linux, and the 10
  MB page's is 17.8 million, against 29.1 million. The PDF viewer's snapshot is 421,517 characters,
  against 67,191.

Brave on Windows agrees with each of the seven items under
[Answers that contradict the design](#answers-that-contradict-the-design).

## The Chrome run

A third run on 2026-12-08 measured Google Chrome `158.0.8127.108` on the Windows host of
[The Windows run](#the-windows-run). Chrome ignores `--load-extension`, so a person loaded the
probe's two extensions by hand: Developer mode at `chrome://extensions`, then "Load unpacked" for
each folder, in a throwaway profile that every run then reused. The run changed no policy and no
registry key. Each configuration ran once, apart from `main`, which ran twice. A person was using
the desktop during the runs, and the host had 25.2 GB of memory free at the start.

### What the hand load showed

- **The extensions page.** The card read "Companion Probe 1.0.1", enabled, with no warning, no
  prompt, and no Errors button. The details page lists "Access the page debugger backend", "Read
  and change all your data on all websites", and "Manage your apps, extensions, and themes".
- **File access was on from the start.** `chrome.extension.isAllowedFileSchemeAccess()` read
  `true` straight after the load, before anyone touched the switch. The run expected it off for an
  extension loaded this way. The switch's on state was read from the API, not from a screenshot.
- **`chrome.management.getSelf()`.** It reported `enabled: true`, `installType: 'development'`,
  and no `disabledReason`, and `chrome.permissions.contains` reported `debugger`.
- **Later launches.** The extension stayed in the profile. A launch read the manifest again from
  disk, so a new version showed with no click, and kept the worker script of the last Reload.

### What changed in the script

The changes are to the Windows port, and are not reproduced here. With a `manual` argument the
script reuses one profile directory, passes no `--load-extension`, writes the extensions to fixed
folders, and keeps the profile at the end. The service worker gained a `chrome.runtime.onStartup`
listener, so it starts at each launch with no manual step. A `hold` argument keeps the browser
open for a person's click, and a `filetab` test attaches to a `file:` tab that is already open.

### Answers for Chrome 158

**P1.** Every listed command answered, with no `Runtime.enable`, over protocol version `1.3`, and
the session received no event. The outcomes and the two control errors are those of Brave. The frame
tree lacked the cross-site iframe, the PNG was 1,383 × 2,787, the snapshot 3,389 characters, and
the PDF 86,704 base64 characters, also through `ReturnAsStream` and `IO.read`.

**P2.** `Page.captureSnapshot` matched `pageCapture.saveAsMHTML` part for part in both `main`
runs. All six parts have the decoded sizes and SHA-256 digests of the table under
[P2](#p2-mhtml-equivalence).

**P3.** The largest answer one `sendCommand` carried was an MHTML of 109.2 million characters.
The two larger pages ended with the browser gone, so no ceiling of `sendCommand` was found.

| Page           | Loaded after | `Page.captureSnapshot`                                                                  |
| -------------- | ------------ | --------------------------------------------------------------------------------------- |
| 10 MB of text  | 1.6 s        | 10,923,465 characters in 144 ms                                                         |
| 50 MB of text  | 31.3 s       | 54,614,105 characters in 635 ms                                                         |
| 100 MB of text | 100.9 s      | 109,227,407 characters in 2,082 ms                                                      |
| 150 MB of text | Did not load | Not measured: the browser exited 357 s after launch, not closed by the probe            |
| 200 MB of text | Did not load | Not measured: a crash dump appeared 13 minutes in, and the browser exited 22 minutes in |
| 250 MB of text | Not run      | Not measured                                                                            |

The crash dump was not opened, so which process ended is not known, and neither run was repeated.
The PDF of the 10 MB page was 17,786,316 base64 characters in 5,978 ms. The tall pages gave PNG
files of 1,383 × 5,900, 1,383 × 19,333, and 1,383 × 35,400 in 103 to 518 ms, the same pixel sizes
as on Brave.

**P4.** Every image size in the P4 table of the Windows run is the same on Chrome, at each forced
scale and at the real ratio of 1.18.

**P5.** The label and both buttons are the same as on Chromium and Brave.

- **Size.** `innerHeight` went from 808 to 752, which is 56 CSS pixels.
- **Which windows.** With a second window open, both tabs read 752, and a screenshot of each
  window shows the infobar. The second window sat exactly over the first, as on Brave.
- **How long.** `innerHeight` was back at readings between 5,031 and 5,260 ms after the last
  detach, at a 250 ms poll.
- **Cancel and the close button.** Each failed the pending command with
  `Detached while handling command.`, 322 ms and 340 ms after the click was sent, and `onDetach`
  reported `canceled_by_user`.

**P6.** Every row of the table under [P6](#p6-refused-attaches) had the same outcome and the same
error string, and the PDF viewer's snapshot was 122,137 characters. One row is new. With file
access switched off by the person, the attach to a `file:` page was refused with
`Cannot navigate to a file URL without local file access.` With it on, the attach succeeded.

**P7.** An attached session kept the worker alive through 150 seconds of commands, 75 idle
seconds, one command of 120 seconds, and one command of 330 seconds. Detached and idle for 75
seconds, the worker posted nothing more.

**P8.** The same as Linux and Brave. The detector check failed its positive control here too.

**P9.** Both `main` runs recorded the sequence Brave recorded: a `resize` at the infobar, two
`scroll` events, a `resize` at the screenshot, `beforeprint` and `afterprint`, and a `resize` when
the infobar went. `navigator.webdriver` stayed `false`. Each run also recorded one `blur`, at a
different time in each, after which `document.hasFocus()` read `false`. A person was using the
desktop, and the cause is not established, so the run does not show that the session caused it.

**P10.** A Reload at `chrome://extensions` was measured. Chrome ran with the loaded extension at
version `1.0.7` and no `debugger` permission, and `chrome.debugger` was `undefined` in the worker.
The script wrote version `1.0.8` with `debugger` to the manifest, and the person clicked Reload
once. Afterwards the extension was enabled with no `disabledReason`, `chrome.permissions.contains`
reported `debugger`, and the card showed no warning, prompt, or Errors button. The profile had
already held `debugger` for this extension, from the hand load, so this does not show what Chrome
does the first time an update adds the permission. A packed update was
not measured: branded Chrome on Windows installs a packed extension from outside the store only
through policy or the registry.

**P11.**

| Reading in the service worker               | Chrome 158                                                                                                        |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `navigator.userAgent`                       | `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36` |
| `navigator.userAgentData.brands`            | `Chromium` 158, `Not.A/Brand` 24, `Google Chrome` 158                                                             |
| `fullVersionList`                           | `Chromium` `158.0.8127.108`, `Not.A/Brand` `24.0.0.0`, `Google Chrome` `158.0.8127.108`                           |
| `uaFullVersion`, `platform`, `architecture` | `158.0.8127.108`, `Windows`, `x86`                                                                                |
| `platformVersion`, `model`                  | `19.0.0`, an empty string                                                                                         |

Chrome names itself in the brand list and gives its full version through `getHighEntropyValues`.
Its user agent string is the same as Brave's.

**P12.** A background tab gave all three artifacts and stayed behind. In a minimized window the
snapshot answered in 10 to 11 ms and the PDF in 25 to 28 ms, and `Page.captureScreenshot`
returned an image of the right size only after 110,531 ms and 113,547 ms.

### Where Chrome differs from Brave on Windows

- **Loading the extension.** Chrome needs the hand load.
- **Size (P3).** Chrome loaded the 50 MB page in 31 seconds against 554, and the 100 MB page in
  101 seconds against 920, with the same character counts. Its 150 MB run did not survive, where
  Brave's returned 163.8 million characters.
- **The infobar (P5).** It is 56 pixels, as on Linux, against Brave's 55.
- **Brands (P11).** Chrome gives its full version. Brave reduces it.
- **The PDF viewer's snapshot (P6).** It is 122,137 characters, against 421,517.
- **File access (P6).** The refusal with file access off was measured on Chrome only.
- **Timings.** Cancel took 322 and 340 ms from the click, against 267 and 268 ms. The 10 MB page
  loaded in 1.6 seconds, against 19 and 22. The minimized-window screenshot took 111 and 114
  seconds, against 92 and 179.
- **Focus (P9).** Both Chrome runs recorded a `blur`. The one Brave run that did is not counted.

Chrome agrees with each of the seven items under
[Answers that contradict the design](#answers-that-contradict-the-design).

## Answers that contradict the design

Each item names the answer and the part of the design it affects. None was put to the maintainer
before this report. The items come from the Linux run, and Brave 158 and Chrome 158 on Windows
gave the same answer for each.

- **D8, the caps (P4).** The design's arithmetic takes the screenshot's size in CSS pixels. Over
  `chrome.debugger` the image is the CSS content size times `devicePixelRatio`, with a clip
  `scale` of 1. `MAX_CAPTURE_DIMENSION_PX` and `MAX_CAPTURE_PIXELS` need the ratio, or the clip
  needs a `scale` of one over the ratio. A later run tried that on Linux and got the CSS size back
  (P4).
- **The developer tools row of the failure table (P6).** The design's section on how each failure
  is recorded says that when the developer tools open on the tab the session detaches and the
  Capture is abandoned, from the API reference. On both builds the session survived the developer
  tools opening, and attached with them already open. Whether the artifacts of such a Capture are
  sound was not measured: open developer tools dock into the tab and narrow the page.
- **The infobar's buttons (P5).** The design's section on the `debugger` permission says the
  infobar's only button is Cancel. The infobar also has
  a close button, which on Chromium 155 did what Cancel does. The failure row for Cancel covers it,
  since the detach reason is the same.
- **Another extension attached (P6).** The design's probe question P6 lists it among refused attaches.
  It was not refused: both extensions held a session on the tab.
- **The `debugger` permission, the PDF viewer (P6).** The design's P6 lists the PDF viewer among
  attaches to test for refusal. The attach succeeded, and `Page.captureSnapshot` returned a file
  the probe did not inspect. What a `companion` Capture of a PDF should hold is not in the design.
- **D7 step 4, the settle wait (P8).** Without `Network` the engine cannot see a request in
  flight, only a finished one. D3 already allows `Network.enable` "only if probe question P8 shows
  the engine needs them to wait for lazy loads, and that the page cannot tell". This probe shows
  the first half and cannot show the second.
- **A navigation during the Capture (P6).** `onDetach` did not fire when the tab navigated, and
  commands then failed with `Not attached to an active page`. D7 abandons on a changed URL at steps
  5 and 10; the relay also has to treat this error as the end of the session.

Answers that agree with the design: the infobar shows in every window and goes about five seconds
after the last detach (Q3's amended wording); Cancel answers pending commands as detached with
`canceled_by_user`; an attached session keeps the service worker alive (D2); `chrome.debugger`
offers no `Browser` domain (D3, D12); and `Page.captureSnapshot` equals `pageCapture` on the
fixture.

## What this does not show

- Edge on any platform, Chrome or Brave on Linux or macOS, and anything on macOS.
- An MHTML answer at or above the 200 MB cap (P3). On Chrome the 150 MB and 200 MB runs ended with
  the browser gone, for a cause the run did not find.
- An extension installed packed, or one loaded at `chrome://extensions` anywhere but Chrome 158 on
  Windows. On Linux and on Brave the probe's extension came from `--load-extension`.
- Why the hand-loaded extension had file access from the start on Chrome (P6).
- What Chrome shows the first time a Reload or an update adds `debugger` to an extension whose
  profile never held it (P10).
- A desktop session on Linux. Every Linux run used `Xvfb` with no window manager: no minimized
  window, no window stacking, and focus as `Xvfb` gives it.
- Two windows side by side on Windows. The second window sat exactly over the first (P5).
- A real display scale on Linux. P4 used `--force-device-scale-factor` there.
- Anything beyond one run per configuration per browser, apart from the named reruns. Timings are
  from those runs on one machine per platform.
- That a page cannot detect the session. P8 and P9 cover the listed facts; the one detector check
  failed its positive control.
- Whether a screenshot of a background tab is current (P12), and what a PDF viewer's MHTML holds
  (P6).
- MHTML beyond one fixture page: no web fonts, canvas, shadow DOM, or form state.
- TLS. The fixtures speak plain HTTP/1.1 on loopback.
- The shipped extension. P9's comparison with today's stitcher did not run.
- Policy-managed browsers: no `DisableScreenshots`, no blocked hosts, no policy-installed
  extension.

## The known answer

The `chrome.pageCapture.saveAsMHTML` output for the P2 fixture, from the Chromium 155 run. Its
SHA-256 as saved, with CRLF line endings, is
`aa9f3f57ca207be24fcbed014ff2f42651424640ffe9af600927e2d8172db1ce`. The `Date` header and the
boundary change on every save, so a test compares the parts in P2's table, not this file's digest.

```text
From: <Saved by Blink>
Snapshot-Content-Location: http://127.0.0.1:18991/page
Subject: probe
Date: Sun, 06 Dec 2026 23:46:54 GMT
MIME-Version: 1.0
Content-Type: multipart/related;
	type="text/html";
	boundary="----MultipartBoundary--PCxmZjFz7xbxkgu7iC03ANofaRnnOF2YUda7qj1ZQr----"


------MultipartBoundary--PCxmZjFz7xbxkgu7iC03ANofaRnnOF2YUda7qj1ZQr----
Content-Type: text/html
Content-ID: <frame-C0038070CB1D8A9B402950727BAFEFD0@mhtml.blink>
Content-Transfer-Encoding: quoted-printable
Content-Location: http://127.0.0.1:18991/page

<!DOCTYPE html><html><head><meta http-equiv=3D"Content-Type" content=3D"tex=
t/html; charset=3DUTF-8"><title>probe</title><link rel=3D"stylesheet" href=
=3D"http://127.0.0.1:18991/style.css"></head><body style=3D"margin:0"><head=
er style=3D"position:sticky;top:0;background:#246;color:#fff;height:40px">s=
ticky</header>
           <h1 class=3D"bg">Probe fixture</h1><img src=3D"http://127.0.0.1:=
18991/img.png" width=3D"20" height=3D"20">
           <iframe src=3D"cid:frame-A12D5199C4335A03B2605AAD51B588D1@mhtml.=
blink" width=3D"300" height=3D"80"></iframe>
           <iframe src=3D"cid:frame-7604746744284D6AC3066A71C4399696@mhtml.=
blink" width=3D"300" height=3D"80"></iframe>
           <p id=3D"w">written by script</p>
           <footer style=3D"position:fixed;bottom:0;background:#642;color:#=
fff;height:30px;width:100%">fixed</footer><div style=3D"height:2105px;backg=
round:linear-gradient(#fff,#ccd)"></div></body></html>
------MultipartBoundary--PCxmZjFz7xbxkgu7iC03ANofaRnnOF2YUda7qj1ZQr----
Content-Type: image/png
Content-Transfer-Encoding: base64
Content-Location: http://127.0.0.1:18991/img.png

iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8Dwn4GBgYmBgYGB
AQAOCQECc0n9pwAAAABJRU5ErkJggg==

------MultipartBoundary--PCxmZjFz7xbxkgu7iC03ANofaRnnOF2YUda7qj1ZQr----
Content-Type: image/png
Content-Transfer-Encoding: base64
Content-Location: http://127.0.0.1:18991/bg.png

iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8Dwn4GBgYmBgYGB
AQAOCQECc0n9pwAAAABJRU5ErkJggg==

------MultipartBoundary--PCxmZjFz7xbxkgu7iC03ANofaRnnOF2YUda7qj1ZQr----
Content-Type: text/css
Content-Transfer-Encoding: quoted-printable
Content-Location: http://127.0.0.1:18991/style.css

@charset "utf-8";

.bg { background: url("/bg.png"); }

body { font-family: sans-serif; }
------MultipartBoundary--PCxmZjFz7xbxkgu7iC03ANofaRnnOF2YUda7qj1ZQr----
Content-Type: text/html
Content-ID: <frame-A12D5199C4335A03B2605AAD51B588D1@mhtml.blink>
Content-Transfer-Encoding: quoted-printable
Content-Location: http://127.0.0.1:18991/frame?who=same

<!DOCTYPE html><html><head><meta http-equiv=3D"Content-Type" content=3D"tex=
t/html; charset=3DUTF-8"><title>probe</title></head><body style=3D"margin:0=
"><p>frame same</p></body></html>
------MultipartBoundary--PCxmZjFz7xbxkgu7iC03ANofaRnnOF2YUda7qj1ZQr----
Content-Type: text/html
Content-ID: <frame-7604746744284D6AC3066A71C4399696@mhtml.blink>
Content-Transfer-Encoding: quoted-printable
Content-Location: http://127.0.0.2:18991/frame?who=cross

<!DOCTYPE html><html><head><meta http-equiv=3D"Content-Type" content=3D"tex=
t/html; charset=3DUTF-8"><title>probe</title></head><body style=3D"margin:0=
"><p>frame cross</p></body></html>
------MultipartBoundary--PCxmZjFz7xbxkgu7iC03ANofaRnnOF2YUda7qj1ZQr------
```

## The probe

Throwaway; not part of the build. Save the three files below in one scratch directory outside the
repository and run the commands from that directory. Each configuration writes `results.json`, its
screenshots, and any MHTML to `out/<label>-<configuration>[-<tag>]/`. The script needs Node 24,
`xvfb-run`, ImageMagick's `import`, and `xdotool`.

```sh
# Every short configuration, per browser. The third argument is extra browser switches.
bash batch.sh /usr/bin/chromium chromium
bash batch.sh ~/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome cft159 --disable-field-trial-config

# The runs batch.sh leaves out, shown for Chromium.
run() { xvfb-run --auto-servernum -s "-screen 0 1280x1024x24" node probe.mjs /usr/bin/chromium chromium "$@"; }
run main timeout=120
run reload timeout=40
run lifetime timeout=520
run long timeout=420
run infobar timeout=120 tag=single single=1
run cancel timeout=90 tag=cancel x=804 y=115   # the Cancel button; y=172 on Chrome for Testing
run cancel timeout=90 tag=close x=1170 y=115   # the close button
for mb in 10 50 100 150; do run size timeout=700 tag=$mb mb=$mb pdfMax=10; done
```

The click positions come from the `cancel-before.png` screenshot of a first run without `x` and
`y`.

`probe.mjs`:

```js
#!/usr/bin/env node
// Companion probe (#2376): measures chrome.debugger from an unpacked extension in an everyday
// Chromium browser, against fixture pages on loopback. Throwaway; run under xvfb-run.
//
// Usage: xvfb-run --auto-servernum -s "-screen 0 1280x1024x24" \
//   node probe.mjs <browser executable> <label> <config> [key=value ...]
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const [exe, label, config, ...rest] = process.argv.slice(2)
const args = Object.fromEntries(
  rest.map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)])
)
const PORT = Number(process.env.PROBE_PORT ?? 18991)
const BASE = `http://127.0.0.1:${PORT}`
const OTHER = `http://127.0.0.2:${PORT}`
const OUT = join(HERE, 'out', `${label}-${config}${args.tag ? '-' + args.tag : ''}`)
rmSync(OUT, { recursive: true, force: true })
mkdirSync(OUT, { recursive: true })

// A 2x2 PNG, and a one-page PDF.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8Dwn4GBgYmBgYGBAQAOCQECc0n9pwAAAABJRU5ErkJggg==',
  'base64'
)
const PDF = Buffer.from(
  '%PDF-1.1\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n'
)

const OBSERVER = `
<script>
  window.__log = []
  const note = (name, extra) => window.__log.push({ name, t: Math.round(performance.now()), ...extra })
  for (const name of ['resize', 'scroll', 'focus', 'blur', 'beforeprint', 'afterprint', 'pagehide', 'pageshow'])
    window.addEventListener(name, () => note(name, { h: innerHeight, w: innerWidth }))
  document.addEventListener('visibilitychange', () => note('visibilitychange', { v: document.visibilityState }))
  window.__stackReads = 0
  const bait = new Error('bait')
  Object.defineProperty(bait, 'stack', { get() { window.__stackReads++; return '' } })
  setInterval(() => console.debug(bait), 250)
  window.__facts = () => ({
    webdriver: navigator.webdriver,
    chromeKeys: Object.keys(window.chrome || {}),
    hasFocus: document.hasFocus(),
    visibility: document.visibilityState,
    innerHeight, innerWidth, dpr: devicePixelRatio,
    stackReads: window.__stackReads,
    resources: performance.getEntriesByType('resource').map((e) => new URL(e.name).pathname + new URL(e.name).search)
  })
</script>`

function page(body, { head = '', height = 0 } = {}) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>probe</title>${head}</head><body style="margin:0">${body}${
    height ? `<div style="height:${height}px;background:linear-gradient(#fff,#ccd)"></div>` : ''
  }</body></html>`
}

const results = []
let finish
const finished = new Promise((r) => (finish = r))
let browser
let clicked = false

function shot(name) {
  try {
    execFileSync('import', ['-window', 'root', join(OUT, `${name}.png`)])
    return true
  } catch (e) {
    return String(e.message)
  }
}

const server = createServer((req, res) => {
  const url = new URL(req.url, BASE)
  const send = (type, body, status = 200) => {
    res.writeHead(status, {
      'content-type': type,
      'cache-control': 'no-store',
      'access-control-allow-origin': '*'
    })
    res.end(body)
  }
  const body = () =>
    new Promise((r) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => r(Buffer.concat(chunks)))
    })
  const q = url.searchParams
  switch (url.pathname) {
    case '/config':
      return send(
        'application/json',
        JSON.stringify({
          name: config,
          args,
          other: OTHER,
          fileUrl: `file://${join(OUT, 'local.html')}`
        })
      )
    case '/result':
      return body().then((b) => {
        const r = JSON.parse(b.toString())
        results.push(r)
        process.stdout.write(`  ${r.k}\n`)
        if (r.k === 'done' || r.k === 'fatal') finish()
        send('text/plain', 'ok')
      })
    case '/blob':
      return body().then((b) => {
        writeFileSync(join(OUT, q.get('name')), b)
        send('text/plain', 'ok')
      })
    case '/shot':
      return send('application/json', JSON.stringify(shot(q.get('name'))))
    case '/key':
      // Sends a key to the focused window, for the DevTools case.
      try {
        execFileSync('xdotool', ['key', q.get('k')])
        return send('application/json', 'true')
      } catch (e) {
        return send('application/json', JSON.stringify(String(e.message)))
      }
    case '/click':
      if (args.x && !clicked) {
        clicked = true
        execFileSync('xdotool', ['mousemove', args.x, args.y, 'click', '1'])
        return send('application/json', 'true')
      }
      return send('application/json', 'false')
    case '/page':
      // The P2 fixture: a stylesheet with a background image, an image, a same-site and a
      // cross-site iframe, and text written by a script. 2,345 px tall, not a multiple of any
      // viewport height here.
      return send(
        'text/html',
        page(
          `<header style="position:sticky;top:0;background:#246;color:#fff;height:40px">sticky</header>
           <h1 class="bg">Probe fixture</h1><img src="/img.png" width="20" height="20">
           <iframe src="/frame?who=same" width="300" height="80"></iframe>
           <iframe src="${OTHER}/frame?who=cross" width="300" height="80"></iframe>
           <p id="w"></p><script>document.getElementById('w').textContent = 'written by script'</script>
           <footer style="position:fixed;bottom:0;background:#642;color:#fff;height:30px;width:100%">fixed</footer>`,
          { head: '<link rel="stylesheet" href="/style.css">', height: 2345 - 240 }
        )
      )
    case '/frame':
      return send('text/html', page(`<p>frame ${q.get('who')}</p>`))
    case '/style.css':
      return send('text/css', '.bg{background:url(/bg.png)} body{font-family:sans-serif}')
    case '/bg.png':
    case '/img.png':
    case '/lazy.png':
      return send('image/png', PNG)
    case '/slow.png':
      return void setTimeout(() => send('image/png', PNG), 3000)
    case '/observe':
      // A tall page that records what it can see, with a lazy image and a slow image at its foot.
      return send(
        'text/html',
        page(
          `<p>observe</p><div style="height:4000px"></div><div id="foot">foot</div>
           <script>
             new IntersectionObserver((es, o) => { if (es.some((e) => e.isIntersecting)) {
               o.disconnect(); note('lazy-started')
               for (const src of ['/lazy.png', '/slow.png']) { const i = new Image(); i.src = src; document.body.append(i) }
             } }).observe(document.getElementById('foot'))
           </script>`,
          { head: OBSERVER }
        )
      )
    case '/tall':
      return send(
        'text/html',
        page(`<p>tall ${q.get('h')}</p>`, { height: Number(q.get('h')) - 50, head: OBSERVER })
      )
    case '/big': {
      // N megabytes of text that does not compress, in one <pre>.
      const mb = Number(q.get('mb'))
      res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' })
      res.write('<!doctype html><html><head><title>big</title></head><body><pre>')
      for (let i = 0; i < mb; i++)
        res.write(
          randomBytes(786432)
            .toString('base64')
            .replace(/(.{120})/g, '$1\n')
        )
      return res.end('</pre></body></html>')
    }
    case '/file.pdf':
      return send('application/pdf', PDF)
    default:
      return send('text/plain', 'not found', 404)
  }
})

function writeExtensions(dir, { debuggerPermission = true } = {}) {
  const a = join(dir, 'a')
  const b = join(dir, 'b')
  mkdirSync(a, { recursive: true })
  mkdirSync(b, { recursive: true })
  writeFileSync(
    join(a, 'manifest.json'),
    JSON.stringify({
      manifest_version: 3,
      name: 'Companion Probe',
      version: debuggerPermission ? '1.0.1' : '1.0.0',
      permissions: [
        'tabs',
        'scripting',
        'storage',
        'pageCapture',
        'management',
        ...(debuggerPermission ? ['debugger'] : [])
      ],
      host_permissions: ['<all_urls>'],
      background: { service_worker: 'sw.js', type: 'module' }
    })
  )
  writeFileSync(
    join(a, 'sw.js'),
    readFileSync(join(HERE, 'sw.js'), 'utf8').replaceAll('__BASE__', BASE)
  )
  writeFileSync(
    join(b, 'manifest.json'),
    JSON.stringify({
      manifest_version: 3,
      name: 'Probe Other',
      version: '1.0.0',
      permissions: ['debugger', 'tabs'],
      background: { service_worker: 'sw.js' }
    })
  )
  writeFileSync(join(b, 'page.html'), '<!doctype html><p>another extension page</p>')
  writeFileSync(
    join(b, 'sw.js'),
    `chrome.runtime.onMessageExternal.addListener((m, s, reply) => {
       const done = () => reply(chrome.runtime.lastError ? chrome.runtime.lastError.message : 'ok')
       if (m.attach) chrome.debugger.attach({ tabId: m.attach }, '1.3', done)
       if (m.detach) chrome.debugger.detach({ tabId: m.detach }, done)
       return true
     })`
  )
  return `${a},${b}`
}

function launch(profile, extDir, extra = []) {
  const flags = [
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    '--password-store=basic',
    // Nothing answers on port 1, so the browser's own traffic stops there. Loopback bypasses it.
    '--proxy-server=http://127.0.0.1:1',
    // This host's Chromium picks Wayland by default; the probe runs under Xvfb.
    '--ozone-platform=x11',
    '--window-size=1200,900',
    '--window-position=0,0',
    `--load-extension=${extDir}`,
    '--disable-features=DisableLoadExtensionCommandLineSwitch',
    ...extra,
    'about:blank'
  ]
  writeFileSync(join(OUT, 'flags.txt'), flags.join('\n'))
  browser = spawn(exe, flags, { stdio: ['ignore', 'ignore', 'pipe'] })
  let err = ''
  browser.stderr.on('data', (d) => (err += d))
  browser.on('exit', () => writeFileSync(join(OUT, 'stderr.txt'), err.slice(-20000)))
}

async function stop() {
  if (!browser || browser.exitCode !== null) return
  browser.kill('SIGTERM')
  await new Promise((r) => {
    const t = setTimeout(() => (browser.kill('SIGKILL'), r()), 5000)
    browser.on('exit', () => (clearTimeout(t), r()))
  })
}

// The P24 method: parts by Content-Location, type, transfer encoding, and the SHA-256 of the
// decoded body, with the per-load frame token in cid:frame-...@mhtml.blink masked.
function parseMhtml(buf) {
  const text = buf.toString('latin1')
  const boundary = /boundary="([^"]+)"/.exec(text)?.[1]
  if (!boundary) return { error: 'no boundary' }
  const [top, ...raw] = text.split(`--${boundary}`)
  const mask = (s) =>
    s.replace(/cid:(frame|css|js)-[0-9A-Za-z-]+@mhtml\.blink/g, 'cid:$1-MASK@mhtml.blink')
  const headerNames = top
    .split(/\r\n(?=\S)/)
    .map((l) => l.split(':')[0])
    .filter(Boolean)
  const parts = raw
    .filter((p) => p.trim() && p.trim() !== '--')
    .map((p) => {
      const [head, ...bodyParts] = p.replace(/^\r\n/, '').split('\r\n\r\n')
      const h = Object.fromEntries(
        head
          .split('\r\n')
          .map((l) => [l.split(': ')[0].toLowerCase(), l.split(': ').slice(1).join(': ')])
      )
      const enc = h['content-transfer-encoding']
      let body = bodyParts.join('\r\n\r\n').replace(/\r\n$/, '')
      let decoded
      if (enc === 'base64') decoded = Buffer.from(body, 'base64')
      else if (enc === 'quoted-printable')
        decoded = Buffer.from(
          body
            .replace(/=\r\n/g, '')
            .replace(/=([0-9A-F]{2})/g, (_, x) => String.fromCharCode(parseInt(x, 16))),
          'latin1'
        )
      else decoded = Buffer.from(body, 'latin1')
      const masked = Buffer.from(mask(decoded.toString('latin1')), 'latin1')
      return {
        location: mask(h['content-location'] ?? h['content-id'] ?? ''),
        type: h['content-type'],
        encoding: enc,
        bytes: decoded.length,
        sha256: createHash('sha256').update(masked).digest('hex')
      }
    })
  return { headerNames, parts }
}

server.listen(PORT, '0.0.0.0', async () => {
  writeFileSync(join(OUT, 'local.html'), '<!doctype html><p>local file</p>')
  const work = mkdtempSync(join(tmpdir(), 'companion-probe-'))
  const profile = join(work, 'profile')
  const extra = (args.flags ?? '').split(' ').filter(Boolean)
  const timeoutMs = Number(args.timeout ?? 180) * 1000
  const version = execFileSync(exe, ['--version']).toString().trim()
  console.log(`${label} (${version}) ${config}`)

  if (config === 'reload') {
    // First launch without `debugger`, second with it, on one profile.
    launch(profile, writeExtensions(join(work, 'ext'), { debuggerPermission: false }), extra)
    await Promise.race([finished, new Promise((r) => setTimeout(r, 30000))])
    shot('reload-1')
    await stop()
    results.push({ k: 'relaunch' })
    finish = null
    const second = new Promise((r) => (finish = r))
    launch(profile, writeExtensions(join(work, 'ext'), { debuggerPermission: true }), extra)
    await Promise.race([second, new Promise((r) => setTimeout(r, 30000))])
    shot('reload-2')
  } else {
    launch(profile, writeExtensions(join(work, 'ext')), extra)
    const timedOut = await Promise.race([
      finished.then(() => false),
      new Promise((r) => setTimeout(() => r(true), timeoutMs))
    ])
    if (timedOut) results.push({ k: 'timeout', v: timeoutMs })
    shot('end')
  }
  await stop()

  const out = { label, version, config, args, results }
  for (const [a, b] of [['pagecapture.mhtml', 'snapshot.mhtml']]) {
    try {
      const pa = parseMhtml(readFileSync(join(OUT, a)))
      const pb = parseMhtml(readFileSync(join(OUT, b)))
      out.mhtml = {
        [a]: pa,
        [b]: pb,
        sameHeaderNames: JSON.stringify(pa.headerNames) === JSON.stringify(pb.headerNames),
        sameParts: JSON.stringify(pa.parts) === JSON.stringify(pb.parts)
      }
    } catch {
      // This configuration saved no MHTML.
    }
  }
  writeFileSync(join(OUT, 'results.json'), JSON.stringify(out, null, 2))
  rmSync(work, { recursive: true, force: true })
  server.close()
  process.exit(0)
})
```

`sw.js`, the probe extension's service worker:

```js
// The probe extension's service worker. __BASE__ is replaced with the fixture server's origin.
const BASE = '__BASE__'
const boot = Math.random().toString(36).slice(2)
const t0 = Date.now()
const post = (k, v) =>
  fetch(`${BASE}/result`, {
    method: 'POST',
    body: JSON.stringify({ k, v, boot, at: Date.now() - t0 })
  }).catch(() => {})
const saveBlob = (name, body) => fetch(`${BASE}/blob?name=${name}`, { method: 'POST', body })
const ask = async (path) => (await fetch(`${BASE}${path}`)).json()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const events = []
const detaches = []
chrome.debugger?.onEvent.addListener((source, method) => events.push(method))
chrome.debugger?.onDetach.addListener((source, reason) =>
  detaches.push({ tabId: source.tabId, reason, at: Date.now() - t0 })
)

async function cmd(tabId, method, params = {}) {
  const start = performance.now()
  try {
    const r = await chrome.debugger.sendCommand({ tabId }, method, params)
    return { ok: true, ms: Math.round(performance.now() - start), r }
  } catch (e) {
    return { ok: false, ms: Math.round(performance.now() - start), error: String(e?.message ?? e) }
  }
}
async function attach(tabId) {
  try {
    await chrome.debugger.attach({ tabId }, '1.3')
    return 'ok'
  } catch (e) {
    return String(e?.message ?? e)
  }
}
async function detach(tabId) {
  try {
    await chrome.debugger.detach({ tabId })
    return 'ok'
  } catch (e) {
    return String(e?.message ?? e)
  }
}
async function openTab(url, options = {}) {
  const tab = await chrome.tabs.create({ url, active: true, ...options })
  for (let i = 0; i < 100; i++) {
    const now = await chrome.tabs.get(tab.id)
    if (now.status === 'complete') return now
    await sleep(100)
  }
  return chrome.tabs.get(tab.id)
}
// Reads what the page recorded, from the main world, without a debugger.
async function pageFacts(tabId) {
  try {
    const [r] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: () => ({ ...window.__facts?.(), log: window.__log?.slice() })
    })
    return r.result
  } catch (e) {
    return { error: String(e?.message ?? e) }
  }
}
async function isolatedWorld(tabId) {
  const tree = await cmd(tabId, 'Page.getFrameTree')
  const world = await cmd(tabId, 'Page.createIsolatedWorld', {
    frameId: tree.r?.frameTree.frame.id,
    worldName: 'probe'
  })
  return { tree, world, contextId: world.r?.executionContextId }
}
const evaluate = (tabId, contextId, expression, extra = {}) =>
  cmd(tabId, 'Runtime.evaluate', { expression, contextId, returnByValue: true, ...extra })
function pngSize(base64) {
  const head = Uint8Array.from(atob(base64.slice(0, 44)), (c) => c.charCodeAt(0))
  const view = new DataView(head.buffer)
  return { width: view.getUint32(16), height: view.getUint32(20) }
}
const brief = (res, pick) => (res.ok ? { ok: true, ms: res.ms, ...pick(res.r) } : res)
async function screenshot(tabId, clipSize) {
  const params = { format: 'png', captureBeyondViewport: true }
  if (clipSize)
    params.clip = { x: 0, y: 0, width: clipSize.width, height: clipSize.height, scale: 1 }
  return brief(await cmd(tabId, 'Page.captureScreenshot', params), (r) => ({
    base64Chars: r.data.length,
    ...pngSize(r.data)
  }))
}
const snapshot = async (tabId) => cmd(tabId, 'Page.captureSnapshot', { format: 'mhtml' })
async function pdf(tabId) {
  return brief(await cmd(tabId, 'Page.printToPDF', {}), (r) => ({ base64Chars: r.data.length }))
}

const TESTS = {
  // P1, P2, P8, P9, P11, P12.
  async main(cfg) {
    const uaData = await navigator.userAgentData?.getHighEntropyValues([
      'fullVersionList',
      'platformVersion',
      'architecture',
      'model',
      'uaFullVersion'
    ])
    await post('p11', {
      userAgent: navigator.userAgent,
      brands: navigator.userAgentData?.brands,
      uaData
    })

    // P2 first, before any debugger is attached to the tab.
    const fixture = await openTab(`${BASE}/page`)
    const saved = await chrome.pageCapture.saveAsMHTML({ tabId: fixture.id })
    await saveBlob('pagecapture.mhtml', saved)
    await post('p2-pagecapture', { bytes: saved.size })

    // P1.
    const p1 = { attach: await attach(fixture.id) }
    const { tree, world, contextId } = await isolatedWorld(fixture.id)
    p1['Page.getFrameTree'] = brief(tree, (r) => ({
      frames: 1 + (r.frameTree.childFrames?.length ?? 0)
    }))
    p1['Page.createIsolatedWorld'] = brief(world, (r) => ({
      hasContext: typeof r.executionContextId === 'number'
    }))
    p1['Runtime.evaluate (isolated world, no Runtime.enable)'] = brief(
      await evaluate(fixture.id, contextId, 'document.body.innerText'),
      (r) => ({
        value: String(r.result.value).slice(0, 60)
      })
    )
    p1['Runtime.evaluate (main world var from isolated world)'] = brief(
      await evaluate(fixture.id, contextId, 'typeof window.__log'),
      (r) => r.result
    )
    p1['Page.getNavigationHistory'] = brief(
      await cmd(fixture.id, 'Page.getNavigationHistory'),
      (r) => r.entries[r.currentIndex]
    )
    const metrics = await cmd(fixture.id, 'Page.getLayoutMetrics')
    p1['Page.getLayoutMetrics'] = brief(metrics, (r) => ({
      cssContentSize: r.cssContentSize,
      cssLayoutViewport: r.cssLayoutViewport
    }))
    p1['Page.captureScreenshot'] = await screenshot(fixture.id, metrics.r?.cssContentSize)
    const snap = await snapshot(fixture.id)
    p1['Page.captureSnapshot'] = brief(snap, (r) => ({ chars: r.data.length }))
    if (snap.ok) await saveBlob('snapshot.mhtml', snap.r.data)
    p1['Page.printToPDF'] = await pdf(fixture.id)
    const stream = await cmd(fixture.id, 'Page.printToPDF', { transferMode: 'ReturnAsStream' })
    p1['Page.printToPDF (ReturnAsStream)'] = brief(stream, (r) => ({
      hasStream: Boolean(r.stream),
      dataChars: r.data?.length ?? 0
    }))
    if (stream.r?.stream) {
      let chars = 0
      let reads = 0
      let last
      do {
        last = await cmd(fixture.id, 'IO.read', { handle: stream.r.stream, size: 1 << 20 })
        chars += last.r?.data?.length ?? 0
        reads++
      } while (last.ok && !last.r.eof && reads < 500)
      p1['IO.read'] = {
        ok: last.ok,
        reads,
        chars,
        base64Encoded: last.r?.base64Encoded,
        error: last.error
      }
      p1['IO.close'] = brief(
        await cmd(fixture.id, 'IO.close', { handle: stream.r.stream }),
        () => ({})
      )
    }
    p1['Network.enable'] = brief(await cmd(fixture.id, 'Network.enable'), () => ({}))
    p1['Network.disable'] = brief(await cmd(fixture.id, 'Network.disable'), () => ({}))
    p1['Browser.getVersion (not on the list; a control)'] = await cmd(
      fixture.id,
      'Browser.getVersion'
    )
    p1['Target.getTargets (not on the list; a control)'] = brief(
      await cmd(fixture.id, 'Target.getTargets'),
      (r) => ({ targets: r.targetInfos.length })
    )
    p1.events = [...new Set(events)]
    p1.detach = await detach(fixture.id)
    await post('p1', p1)

    // P9, with P8's reads along the way: the D7 sequence on a page that records what it sees.
    const obs = await openTab(`${BASE}/observe`)
    await sleep(1200)
    const phases = []
    const mark = async (name) => phases.push({ name, facts: await pageFacts(obs.id) })
    await mark('before attach')
    await attach(obs.id)
    await sleep(1500)
    await mark('attached')
    const w = await isolatedWorld(obs.id)
    await evaluate(
      obs.id,
      w.contextId,
      'document.visibilityState + document.hasFocus() + document.body.innerText.length'
    )
    await mark('isolated world read')
    const p8 = {}
    p8.resourcesBefore = (
      await evaluate(
        obs.id,
        w.contextId,
        "performance.getEntriesByType('resource').map(e => e.name)"
      )
    ).r?.result.value
    await evaluate(
      obs.id,
      w.contextId,
      "globalThis.__seen = []; new PerformanceObserver(l => globalThis.__seen.push(...l.getEntries().map(e => [e.name, Math.round(e.responseEnd)]))).observe({ type: 'resource' }); 1"
    )
    await evaluate(
      obs.id,
      w.contextId,
      'window.scrollTo(0, document.documentElement.scrollHeight); 1'
    )
    await sleep(1000)
    p8.after1s = (
      await evaluate(
        obs.id,
        w.contextId,
        "({ list: performance.getEntriesByType('resource').map(e => e.name), observer: globalThis.__seen })"
      )
    ).r?.result.value
    await sleep(3500)
    p8.after4s = (
      await evaluate(
        obs.id,
        w.contextId,
        "({ list: performance.getEntriesByType('resource').map(e => e.name), observer: globalThis.__seen })"
      )
    ).r?.result.value
    await evaluate(obs.id, w.contextId, 'window.scrollTo(0, 0); 1')
    await mark('scrolled in the isolated world')
    const m = await cmd(obs.id, 'Page.getLayoutMetrics')
    await screenshot(obs.id, m.r?.cssContentSize)
    await mark('screenshot')
    await snapshot(obs.id)
    await mark('snapshot')
    await pdf(obs.id)
    await mark('pdf')
    await cmd(obs.id, 'Network.enable')
    await sleep(1500)
    await mark('Network.enable')
    await cmd(obs.id, 'Network.disable')
    await cmd(obs.id, 'Runtime.enable')
    await sleep(1500)
    await mark('Runtime.enable (a control)')
    await cmd(obs.id, 'Runtime.disable')
    await detach(obs.id)
    await sleep(7000)
    await mark('7 s after detach')
    await post('p8', p8)
    await post('p9', phases)

    // P12: a tab that is not in front, then a tab in a minimized window.
    const behind = await openTab(`${BASE}/tall?h=2000`)
    await openTab('about:blank')
    const p12 = {
      behind: { active: (await chrome.tabs.get(behind.id)).active, attach: await attach(behind.id) }
    }
    const bw = await isolatedWorld(behind.id)
    p12.behind.visibility = (
      await evaluate(behind.id, bw.contextId, 'document.visibilityState')
    ).r?.result.value
    const bm = await cmd(behind.id, 'Page.getLayoutMetrics')
    p12.behind.screenshot = await screenshot(behind.id, bm.r?.cssContentSize)
    p12.behind.snapshot = brief(await snapshot(behind.id), (r) => ({ chars: r.data.length }))
    p12.behind.pdf = await pdf(behind.id)
    p12.behind.stillBehind = !(await chrome.tabs.get(behind.id)).active
    p12.behind.pageSaw = (await pageFacts(behind.id)).log
    await detach(behind.id)
    const win = await chrome.windows.create({ url: `${BASE}/tall?h=2000`, width: 900, height: 700 })
    await sleep(1500)
    const tabId = win.tabs[0].id
    let minimized
    try {
      minimized = (await chrome.windows.update(win.id, { state: 'minimized' })).state
    } catch (e) {
      minimized = String(e?.message ?? e)
    }
    await sleep(1000)
    p12.minimized = {
      stateAfterUpdate: minimized,
      stateRead: (await chrome.windows.get(win.id)).state,
      attach: await attach(tabId)
    }
    const mw = await isolatedWorld(tabId)
    p12.minimized.visibility = (
      await evaluate(tabId, mw.contextId, 'document.visibilityState')
    ).r?.result.value
    const mm = await cmd(tabId, 'Page.getLayoutMetrics')
    p12.minimized.screenshot = await screenshot(tabId, mm.r?.cssContentSize)
    p12.minimized.snapshot = brief(await snapshot(tabId), (r) => ({ chars: r.data.length }))
    p12.minimized.pdf = await pdf(tabId)
    await detach(tabId)
    await post('p12', p12)
  },

  // P5: the infobar, measured through the viewport of a tab in each of two windows.
  async infobar(cfg) {
    const one = await openTab(`${BASE}/observe`)
    // With args.single, one window only: a second window takes the focus from the first.
    const two = cfg.args.single
      ? one
      : (
          await chrome.windows.create({
            url: `${BASE}/observe`,
            width: 800,
            height: 600,
            left: 300,
            top: 300
          })
        ).tabs[0]
    await sleep(2000)
    const read = async () => ({
      one: (await pageFacts(one.id)).innerHeight,
      two: (await pageFacts(two.id)).innerHeight
    })
    const p5 = { before: await read() }
    await ask('/shot?name=infobar-before')
    p5.attach = await attach(one.id)
    await sleep(1500)
    p5.attached = await read()
    await ask('/shot?name=infobar-attached')
    const detachedAt = Date.now()
    p5.detach = await detach(one.id)
    p5.afterDetach = []
    for (let i = 0; i < 40; i++) {
      p5.afterDetach.push({ ms: Date.now() - detachedAt, ...(await read()) })
      await sleep(250)
    }
    await ask('/shot?name=infobar-after')
    p5.pageSaw = { one: (await pageFacts(one.id)).log, two: (await pageFacts(two.id)).log }
    // A second attach inside the five seconds, then a detach: does the timer restart?
    await attach(one.id)
    await sleep(500)
    await detach(one.id)
    await sleep(2000)
    await attach(one.id)
    await sleep(500)
    const again = Date.now()
    await detach(one.id)
    p5.reattach = []
    for (let i = 0; i < 32; i++) {
      p5.reattach.push({ ms: Date.now() - again, ...(await read()) })
      await sleep(250)
    }
    await post('p5', p5)
  },

  // P5: Cancel on the infobar while a command is pending. The harness clicks at args.x, args.y.
  async cancel() {
    const tab = await openTab(`${BASE}/observe`)
    await sleep(1000)
    const out = { attach: await attach(tab.id) }
    const w = await isolatedWorld(tab.id)
    await sleep(1500)
    const pending = evaluate(
      tab.id,
      w.contextId,
      'new Promise(r => setTimeout(() => r("finished"), 20000))',
      { awaitPromise: true }
    )
    await sleep(500)
    await ask('/shot?name=cancel-before')
    const clickAt = Date.now()
    out.clicked = await ask('/click')
    out.pending = await pending
    out.pendingSettledMsAfterClick = Date.now() - clickAt
    await sleep(500)
    out.detaches = detaches.slice()
    out.afterCancel = await cmd(tab.id, 'Page.getNavigationHistory')
    await ask('/shot?name=cancel-after')
    out.innerHeight = (await pageFacts(tab.id)).innerHeight
    await post('p5-cancel', out)
  },

  // P6: where Chrome refuses the attach.
  async refused(cfg) {
    const out = {}
    const other = (await chrome.management.getAll()).find((e) => e.name === 'Probe Other')
    const targets = {
      'chrome://version': 'chrome://version',
      'chrome://extensions': 'chrome://extensions',
      'Chrome Web Store (no network; the address only)': 'https://chromewebstore.google.com/',
      'file: page': cfg.fileUrl,
      'PDF viewer': `${BASE}/file.pdf`,
      "another extension's page": `chrome-extension://${other?.id}/page.html`,
      'about:blank': 'about:blank',
      'view-source:': `view-source:${BASE}/page`,
      'data: page': 'data:text/html,<p>data</p>'
    }
    for (const [name, url] of Object.entries(targets)) {
      const tab = await openTab(url)
      await sleep(700)
      const now = await chrome.tabs.get(tab.id)
      const result = await attach(tab.id)
      const entry = { url: now.url, attach: result }
      if (result === 'ok') {
        entry.history = brief(await cmd(tab.id, 'Page.getNavigationHistory'), (r) => ({
          url: r.entries[r.currentIndex].url
        }))
        entry.snapshot = brief(await snapshot(tab.id), (r) => ({ chars: r.data.length }))
        await detach(tab.id)
      }
      out[name] = entry
    }
    out.fileSchemeAccess = await chrome.extension.isAllowedFileSchemeAccess()
    // Another extension attached first.
    const shared = await openTab(`${BASE}/page`)
    const first = await chrome.runtime.sendMessage(other.id, { attach: shared.id })
    out['another extension attached first'] = {
      otherAttach: first,
      attach: await attach(shared.id)
    }
    if (out['another extension attached first'].attach === 'ok') {
      out['another extension attached first'].command = brief(
        await cmd(shared.id, 'Page.getNavigationHistory'),
        () => ({})
      )
      await detach(shared.id)
    }
    await chrome.runtime.sendMessage(other.id, { detach: shared.id })
    // A second attach from this extension to a tab it already holds.
    const twice = await openTab(`${BASE}/page`)
    await attach(twice.id)
    out['this extension attached twice'] = { attach: await attach(twice.id) }
    await detach(twice.id)
    // A tab that closes during a command.
    const closing = await openTab(`${BASE}/observe`)
    await attach(closing.id)
    const cw = await isolatedWorld(closing.id)
    const pending = evaluate(closing.id, cw.contextId, 'new Promise(r => setTimeout(r, 10000))', {
      awaitPromise: true
    })
    await sleep(300)
    await chrome.tabs.remove(closing.id)
    out['tab closed during a command'] = { pending: await pending }
    // A navigation during a command.
    const moving = await openTab(`${BASE}/observe`)
    await attach(moving.id)
    const nw = await isolatedWorld(moving.id)
    const pending2 = evaluate(moving.id, nw.contextId, 'new Promise(r => setTimeout(r, 10000))', {
      awaitPromise: true
    })
    await sleep(300)
    await chrome.tabs.update(moving.id, { url: `${BASE}/page` })
    out['navigation during a command'] = {
      pending: await pending2,
      stillAttached: brief(await cmd(moving.id, 'Page.getNavigationHistory'), (r) => ({
        url: r.entries[r.currentIndex].url
      }))
    }
    await detach(moving.id)
    await sleep(300)
    out.detaches = detaches.slice()
    await post('p6', out)
  },

  // P6: DevTools. With args.devtools=before the browser opens DevTools on every tab; with
  // args.devtools=after the harness presses F12 while a command is pending.
  async devtools(cfg) {
    const tab = await openTab(`${BASE}/observe`)
    await sleep(3000)
    const out = { attach: await attach(tab.id) }
    if (out.attach === 'ok') {
      const w = await isolatedWorld(tab.id)
      out.isolatedWorld = w.world.ok
      if (cfg.args.devtools === 'after') {
        const pending = evaluate(
          tab.id,
          w.contextId,
          'new Promise(r => setTimeout(() => r("finished"), 12000))',
          { awaitPromise: true }
        )
        await sleep(500)
        out.key = await ask('/key?k=F12')
        out.pending = await pending
        await sleep(1000)
        out.afterKey = brief(await cmd(tab.id, 'Page.getNavigationHistory'), () => ({}))
      } else {
        out.command = brief(await cmd(tab.id, 'Page.getNavigationHistory'), () => ({}))
        out.snapshot = brief(await snapshot(tab.id), (r) => ({ chars: r.data.length }))
      }
    }
    await ask('/shot?name=devtools')
    out.detaches = detaches.slice()
    await post('p6-devtools', out)
  },

  // P3: the largest answer one sendCommand carries, and the time.
  async size(cfg) {
    const out = { mhtml: [], screenshot: [], pdf: [] }
    for (const mb of (cfg.args.mb ?? '10,50,150').split(',').map(Number)) {
      const tab = await openTab(`${BASE}/big?mb=${mb}`)
      for (let i = 0; i < 600 && (await chrome.tabs.get(tab.id)).status !== 'complete'; i++)
        await sleep(200)
      await post('p3-step', { mb, step: 'loaded', status: (await chrome.tabs.get(tab.id)).status })
      const a = await attach(tab.id)
      const w = await isolatedWorld(tab.id)
      await post('p3-step', { mb, step: 'attached' })
      // The text the page holds, so a page that did not finish loading shows as one.
      const text = (await evaluate(tab.id, w.contextId, 'document.body.innerText.length')).r?.result
        .value
      await post('p3-step', { mb, step: 'text read', text })
      const snap = await snapshot(tab.id)
      out.mhtml.push({
        pageMb: mb,
        status: (await chrome.tabs.get(tab.id)).status,
        textChars: text,
        attach: a,
        ...brief(snap, (r) => ({ chars: r.data.length }))
      })
      await post('p3-progress', out.mhtml.at(-1))
      if (mb <= Number(cfg.args.pdfMax ?? 10)) out.pdf.push({ pageMb: mb, ...(await pdf(tab.id)) })
      await detach(tab.id)
      await chrome.tabs.remove(tab.id)
    }
    for (const h of [5000, 16384, 30000]) {
      const tab = await openTab(`${BASE}/tall?h=${h}`)
      await attach(tab.id)
      const m = await cmd(tab.id, 'Page.getLayoutMetrics')
      out.screenshot.push({
        pageHeight: h,
        content: m.r?.cssContentSize,
        ...(await screenshot(tab.id, m.r?.cssContentSize))
      })
      out.pdf.push({ pageHeight: h, ...(await pdf(tab.id)) })
      await detach(tab.id)
      await chrome.tabs.remove(tab.id)
    }
    await post('p3', out)
  },

  // P4: device pixels. The harness passes --force-device-scale-factor.
  async scale(cfg) {
    const tab = await openTab(`${BASE}/page`)
    await sleep(500)
    await attach(tab.id)
    const w = await isolatedWorld(tab.id)
    const m = await cmd(tab.id, 'Page.getLayoutMetrics')
    const out = {
      flag: cfg.args.flags,
      devicePixelRatio: (await evaluate(tab.id, w.contextId, 'devicePixelRatio')).r?.result.value,
      inner: (await evaluate(tab.id, w.contextId, '[innerWidth, innerHeight]')).r?.result.value,
      cssContentSize: m.r?.cssContentSize,
      contentSize: m.r?.contentSize,
      clipScale1: await screenshot(tab.id, m.r?.cssContentSize),
      noClip: await screenshot(tab.id)
    }
    const png = await cmd(tab.id, 'Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: true,
      clip: {
        x: 0,
        y: 0,
        ...{ width: m.r.cssContentSize.width, height: m.r.cssContentSize.height },
        scale: 1
      }
    })
    if (png.ok)
      await saveBlob(
        'screenshot.png',
        Uint8Array.from(atob(png.r.data), (c) => c.charCodeAt(0))
      )
    await detach(tab.id)
    await post('p4', out)
  },

  // P7: service worker lifetime. Each phase posts when it starts and when it ends; a worker
  // that stops posts nothing more, and a restarted worker posts `reboot`.
  async lifetime() {
    const tab = await openTab(`${BASE}/observe`)
    await attach(tab.id)
    const w = await isolatedWorld(tab.id)
    await post('p7a-start', 'attached; one sendCommand every 10 s for 150 s, no other call')
    for (let i = 0; i < 15; i++) {
      await sleep(10000)
      await evaluate(tab.id, w.contextId, 'window.scrollBy(0, 100); 1')
    }
    await post('p7a-alive', { ms: Date.now() - t0 })
    await post('p7b-start', 'attached; no call at all for 75 s')
    await sleep(75000)
    await post('p7b-alive', { ms: Date.now() - t0 })
    await post('p7c-start', 'one Runtime.evaluate that awaits a 120 s promise')
    const long = await evaluate(
      tab.id,
      w.contextId,
      'new Promise(r => setTimeout(() => r("finished"), 120000))',
      { awaitPromise: true }
    )
    await post('p7c-alive', long.ok ? { ms: long.ms, value: long.r.result.value } : long)
    await detach(tab.id)
    await post('p7d-start', 'detached; no call at all for 75 s (a control)')
    await sleep(75000)
    await post('p7d-alive', { ms: Date.now() - t0 })
  },

  // P7: one Runtime.evaluate that outlasts five minutes.
  async long() {
    const tab = await openTab(`${BASE}/observe`)
    await attach(tab.id)
    const w = await isolatedWorld(tab.id)
    await post('long-start', 'one Runtime.evaluate that awaits a 330 s promise')
    const long = await evaluate(
      tab.id,
      w.contextId,
      'new Promise(r => setTimeout(() => r("finished"), 330000))',
      { awaitPromise: true }
    )
    await post('long-end', long.ok ? { ms: long.ms, value: long.r.result.value } : long)
    await detach(tab.id)
  },

  // P10: what the worker can read about itself after a relaunch that added `debugger`.
  async reload() {
    const self = await chrome.management.getSelf()
    await post('p10', {
      version: self.version,
      enabled: self.enabled,
      disabledReason: self.disabledReason,
      installType: self.installType,
      permissions: self.permissions,
      hasDebugger: await chrome.permissions.contains({ permissions: ['debugger'] }),
      debuggerApi: typeof chrome.debugger
    })
  }
}

async function run() {
  // On a new profile the first fetch can fail before the network service is up.
  let cfg
  for (let i = 0; i < 40 && !cfg; i++) {
    try {
      cfg = await ask('/config')
    } catch {
      await sleep(500)
    }
  }
  const { started } = await chrome.storage.session.get('started')
  if (started) return post('reboot', { firstBoot: started })
  await chrome.storage.session.set({ started: boot })
  await post('boot', { config: cfg.name })
  try {
    await TESTS[cfg.name](cfg)
    await post('done', cfg.name)
  } catch (e) {
    await post('fatal', String(e?.stack ?? e))
  }
}
run()
```

`batch.sh`:

```sh
#!/usr/bin/env bash
# Usage: batch.sh <executable> <label> [extra flags]
exe=$1; label=$2; extra=${3:-}
run() { xvfb-run --auto-servernum -s "-screen 0 1280x1024x24" node probe.mjs "$exe" "$label" "$@"; }
[ "$label" != chromium ] && run main timeout=120 "flags=$extra" && run reload timeout=40 "flags=$extra"
run infobar timeout=120 "flags=$extra"
run cancel timeout=90 "flags=$extra"
run refused timeout=180 "flags=$extra"
run devtools timeout=60 tag=before devtools=before "flags=--auto-open-devtools-for-tabs $extra"
run devtools timeout=60 tag=after devtools=after "flags=$extra"
for s in 1 1.25 1.5 2; do run scale timeout=60 tag=$s "flags=--force-device-scale-factor=$s $extra"; done
```
