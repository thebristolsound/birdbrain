import { afterEach } from 'vitest'
import { cleanup } from '@testing-library/react'

// Testing Library unmounts what a test rendered only when it finds a global
// afterEach to register with. The jsdom project sets `extends: false` and no
// `globals`, so there is none, and a file that never calls cleanup() ends with
// its components and hooks still mounted.
//
// A mounted tree outlives the file. React Query's notifyManager and React's
// scheduler both run on macrotasks, and one that fires after jsdom has removed
// `window` throws `ReferenceError: window is not defined`. That is an unhandled
// error rather than a failed assertion, so the run exits non-zero with every
// test green (#837, from useCaptureTagEditor.test.tsx).
//
// A file that already calls cleanup() in its own afterEach is unaffected: the
// second call finds nothing mounted. Vitest runs afterEach hooks in reverse order of registration, so a
// file's own hooks run before this one, with its components still mounted.

afterEach(() => {
  cleanup()
})
