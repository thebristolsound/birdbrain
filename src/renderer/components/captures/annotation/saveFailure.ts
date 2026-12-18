/**
 * Why a save of the annotation layer failed, as the editor's banner says it (#2535). `title` and
 * `body` together are the approved sentence. A failure Birdbrain can clear by trying again is
 * retried every 30 seconds; a Capture that is gone is not.
 */
export interface SaveFailure {
  kind: 'disk-full' | 'read-only' | 'capture-deleted' | 'other'
  title: string
  body: string
  retries: boolean
  error: unknown
}

const NOT_SAVED = 'Not saved.'

function codeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : undefined
}

export function saveFailure(error: unknown): SaveFailure {
  const code = codeOf(error)
  if (code === 'SQLITE_FULL') {
    return {
      kind: 'disk-full',
      title: NOT_SAVED,
      body: 'The disk is full. Free some space, then retry.',
      retries: true,
      error
    }
  }
  // SQLite's read-only codes all start so: SQLITE_READONLY_DBMOVED, SQLITE_READONLY_DIRECTORY...
  if (code?.startsWith('SQLITE_READONLY')) {
    return {
      kind: 'read-only',
      title: NOT_SAVED,
      body: "Birdbrain's data folder is read-only. Retrying every 30 seconds.",
      retries: true,
      error
    }
  }
  if (code === 'CAPTURE_DELETED') {
    // The refusal names the member whose chain records the deletion, or nobody.
    const member = error instanceof Error ? error.message : ''
    return {
      kind: 'capture-deleted',
      title: NOT_SAVED,
      // "Your pin notes are kept in Notes." waits for #2540, which makes it true.
      body: member ? `${member} deleted this Capture.` : 'This Capture was deleted.',
      retries: false,
      error
    }
  }
  return {
    kind: 'other',
    title: NOT_SAVED,
    body: 'Retrying every 30 seconds.',
    retries: true,
    error
  }
}
