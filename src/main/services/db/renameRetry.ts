// A rename refused while another program briefly holds a file fails with one
// of these; it is retried a bounded number of times before the caller gives up.
export const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
export const RENAME_ATTEMPTS = 5
export const RENAME_RETRY_MS = 50
