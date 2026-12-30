import { MutationCache, QueryCache, QueryClient } from '@tanstack/react-query'
import { notify } from '@renderer/lib/notify'
import { ContactStoppedError } from '@renderer/lib/vpnWarning'

// `action` completes "Couldn't ..." in the global notice. `failure` replaces its words, for a
// call that can fail after it did its work. `toast: false` turns that notice off, for a caller
// that reports the failure itself. A type literal, because TanStack ignores a registered
// interface: it has no index signature.
declare module '@tanstack/react-query' {
  interface Register {
    mutationMeta: { action?: string; failure?: string; toast?: boolean }
  }
}

// Mutations toast; queries only log. With retry:false and services that are
// not ready at launch, toasting query errors would greet every tester with a
// wall of toasts on startup. A mutation is user-initiated, so a silent failure
// there is always worth surfacing.

export function failureMessage(mutation: { options?: { meta?: unknown } }): string {
  const meta = mutation.options?.meta
  if (meta && typeof meta === 'object' && 'failure' in meta && typeof meta.failure === 'string') {
    return meta.failure
  }
  const action =
    meta && typeof meta === 'object' && 'action' in meta && typeof meta.action === 'string'
      ? meta.action
      : null
  return action ? `Couldn't ${action}.` : 'Something went wrong. Please try again.'
}

// networkMode 'always': every query and mutation is an IPC call to this
// machine's main process, so the default 'online' mode would pause local reads
// and saves whenever Chromium reports the network down (#1665).
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
      staleTime: 30_000,
      refetchOnWindowFocus: false,
      networkMode: 'always'
    },
    mutations: {
      networkMode: 'always'
    }
  },
  mutationCache: new MutationCache({
    onError: (error, _vars, _ctx, mutation) => {
      // The Operator stopped it at the VPN warning; nothing failed.
      if (error instanceof ContactStoppedError) return
      // The screen that sent it says so itself, as the annotation editor's banner does.
      if (mutation.options.meta?.toast === false) return
      notify.error(failureMessage(mutation), { code: 'mutation.failed', cause: error })
    }
  }),
  queryCache: new QueryCache({
    onError: (error, query) => {
      if (error instanceof ContactStoppedError) return
      // .catch, not bare void: if the main process is gone or the handler is
      // not registered yet, invoke() rejects. An unconsumed rejection here
      // turns one handled query failure into a second, renderer-level
      // unhandledrejection — the logging path manufacturing the very event
      // class it exists to record.
      window.birdbrain.diagnostics
        .log({
          level: 'warn',
          code: 'query.failed',
          context: { domain: String(query.queryKey[0] ?? 'unknown') },
          error: error instanceof Error ? error.name : 'UnknownError'
        })
        .catch(() => {})
    }
  })
})
