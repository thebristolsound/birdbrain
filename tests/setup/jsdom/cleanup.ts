import { afterEach } from 'vitest'
import { cleanup } from '@testing-library/react'

// A React callback that runs after jsdom has removed `window` throws
// `ReferenceError: window is not defined`. That is an unhandled error rather
// than a failed assertion, so the run exits non-zero with every test green
// (#837, from useCaptureTagEditor.test.tsx). Two things leave such a callback
// behind, and each needs its own step here.
//
// A tree still mounted at the end of a file can have work queued in React's
// scheduler. Testing Library unmounts what a test rendered only when it finds
// a global afterEach to register with. The jsdom project sets `extends: false`
// and no `globals`, so there is none, and cleanup() is called here instead.
//
// Unmounting does not cancel a React Query notification that is already
// queued. notifyManager delivers it on setTimeout(0), and useQuery's listener
// then calls into React, which reads `window.event`, mounted or not. Timers
// with the same delay fire in the order they were set, so waiting on one more
// setTimeout(0) lets every notification queued before it run first.
//
// setTimeout is captured before any test module loads: a test that leaves fake
// timers on would otherwise hang this hook.
//
// Vitest runs afterEach hooks in reverse order of registration, so a file's
// own hooks run before this one, with its components still mounted. A file
// that calls cleanup() itself is unaffected: the second call finds nothing.

const realSetTimeout = globalThis.setTimeout

afterEach(async () => {
  cleanup()
  await new Promise<void>((resolve) => realSetTimeout(resolve, 0))
})
