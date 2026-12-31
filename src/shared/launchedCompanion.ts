// The contract between the app and the Companion inside a browser the app launched (#2951). The app
// takes every Capture there. It loads the extension over the debugging connection, and calls the
// functions below in the extension's service worker over the same connection. The extension calls
// the app through the Capture Server, as everywhere else.

// The property of the worker's global object that holds `LaunchedCompanionCalls`.
export const LAUNCHED_COMPANION_CALLS = 'birdbrainLaunched'

// The pairing the app makes for one launch. The extension stores it where it stores one made with a
// code, and `launched` tells the two apart: its screens offer no code while it holds.
export interface LaunchedPairing {
  pairingId: string
  secret: string
  pairedAt: string
  launched: true
}

export interface LaunchedCompanionCalls {
  pair: (pairing: LaunchedPairing) => Promise<void>
  // Takes everything the extension drew off the tab's page and adds nothing until `release`.
  // Rejects when the extension cannot reach the page, which holds nothing of its then, or could not
  // clear it: the app looks at the page itself either way.
  clear: (targetId: string) => Promise<void>
  release: (targetId: string) => Promise<void>
}

export const LAUNCHED_CAPTURE_ROUTE = '/api/launched-browser/capture'

/** POST LAUNCHED_CAPTURE_ROUTE: success body. A Capture that was not stored answers an error. */
export interface LaunchedCaptureResult {
  captureId: string
  // The address the Capture is stored under, which is the tab's at the Capture and not at the click.
  url: string
  title: string
}
