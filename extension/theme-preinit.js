/* global document, localStorage, matchMedia */
// Applies the theme before first paint to prevent a flash.
// Must stay a classic, render-blocking script: MV3 CSP (script-src 'self')
// blocks inline scripts, and it must run before the popup body renders.
// bb-theme is the app's theme, stored only after a successful status fetch.
// Until one has happened the app's theme is unknown, so the browser's own
// light or dark preference decides rather than a fixed default (#671).
;(function () {
  let theme = null
  try {
    theme = localStorage.getItem('bb-theme')
  } catch {
    // localStorage may be unavailable; fall through to the browser's preference
  }
  if (theme !== 'light' && theme !== 'dark') {
    theme = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  }
  if (theme === 'dark') document.documentElement.classList.add('dark')
})()
