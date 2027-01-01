import { queryOptions, useMutation, useQueryClient } from '@tanstack/react-query'
import type {
  BrowserImportSite,
  PersonaBrowserImportResult,
  PersonaImportResult
} from '@shared/types'
import {
  refusalCode,
  type CreatePersonaParams,
  type ImportFromBrowserParams,
  type UpdatePersonaParams
} from '@shared/ipc'
import { queryKeys } from '@renderer/lib/api/keys'
import { birdbrain } from '@renderer/lib/birdbrain'

export interface ImportRefused {
  refused: string
}

const messageOf = (err: unknown): string => String((err as { message?: unknown }).message)

export const personasQueryOptions = queryOptions({
  queryKey: queryKeys.personas,
  queryFn: () => birdbrain.persona.list()
})

// Whether safeStorage reports an OS key, which decides whether import asks for
// the #414 acknowledgement; the cookie stores are unencrypted either way. A
// property of the install, not of a persona, so it is read once and never
// invalidated by a write.
export const personaStorageStateQueryOptions = queryOptions({
  queryKey: queryKeys.personaStorageState,
  queryFn: () => birdbrain.persona.storageState(),
  staleTime: Infinity
})

// The cookie count and earliest expiry of one Persona's session. The key
// sits under the list's, so the import's invalidation refetches it.
export const personaCookiesQueryOptions = (personaId: string) =>
  queryOptions({
    queryKey: [...queryKeys.personas, 'describe', personaId] as const,
    queryFn: () => birdbrain.persona.describe(personaId)
  })

// The browser profiles on this computer, and the sites of one (#2948). Read each time the dialog
// opens and dropped when it closes, because site names say where somebody has accounts.
export const browserProfilesQueryOptions = queryOptions({
  queryKey: [...queryKeys.browserImport, 'profiles'] as const,
  queryFn: () => birdbrain.persona.browserProfiles(),
  staleTime: 0,
  gcTime: 0
})

// Main's refusals resolve, because the dialog words them and none is a fault to log.
export const browserSitesQueryOptions = (profileId: string) =>
  queryOptions({
    queryKey: [...queryKeys.browserImport, 'sites', profileId] as const,
    queryFn: (): Promise<
      { sites: BrowserImportSite[] } | { refused: string; browserOpen: boolean }
    > =>
      birdbrain.persona.browserSites(profileId).then(
        (sites) => ({ sites }),
        (err: unknown) => {
          const code = refusalCode(err, 'persona:browserSites')
          if (code === undefined) throw err
          return { refused: messageOf(err), browserOpen: code === 'SOURCE_BROWSER_RUNNING' }
        }
      ),
    staleTime: 0,
    gcTime: 0
  })

// The sign-ins whose Persona the open database has no row for (#2637). A restore refetches every
// query, so one whose Persona came back leaves the list then.
export const keptSignInsQueryOptions = queryOptions({
  queryKey: queryKeys.keptSignIns,
  queryFn: () => birdbrain.persona.keptSignIns()
})

// Clears one of them. Main's two refusals for a running browser, which change nothing, resolve to
// 'browser-in-use', so that the confirmation says it and the app's failure toast is left to every
// other error. The list is read again even after a failure: part of the sign-in may be gone, or
// its Persona may be back.
export function useClearKeptSignIn() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (personaId: string): Promise<'cleared' | 'browser-in-use'> =>
      birdbrain.persona.clearKeptSignIn(personaId).then(
        () => 'cleared',
        (err: unknown) => {
          if (refusalCode(err, 'persona:clearKeptSignIn') === undefined) throw err
          return 'browser-in-use'
        }
      ),
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.keptSignIns }),
    meta: { action: 'clear the kept sign-in' }
  })
}

export function usePersonasMutations() {
  const queryClient = useQueryClient()
  const invalidate = () => queryClient.invalidateQueries({ queryKey: queryKeys.personas })
  // A deleted Persona's row stays mounted until the list returns, and main
  // refuses to describe a Persona that is gone, so a delete refetches the
  // list alone.
  const invalidateList = () =>
    queryClient.invalidateQueries({ queryKey: queryKeys.personas, exact: true })

  const create = useMutation({
    mutationFn: (params: CreatePersonaParams) => birdbrain.persona.create(params),
    onSuccess: invalidate,
    meta: { action: 'create persona' }
  })

  const update = useMutation({
    mutationFn: (params: UpdatePersonaParams) => birdbrain.persona.update(params),
    onSuccess: invalidate,
    meta: { action: 'rename persona' }
  })

  const remove = useMutation({
    mutationFn: (id: string) => birdbrain.persona.delete(id),
    onSuccess: invalidateList,
    meta: { action: 'delete persona' }
  })

  // The result carries the counts the row summary shows; the list is
  // refetched because the import time and count live on the row. A refusal
  // rejects with an Error that keeps main's code, which the row reads, except
  // main's refusal while the Persona's launched browser is open (#1833): that
  // resolves with its message, which the row shows in place of the toast.
  const importCookies = useMutation({
    mutationFn: (personaId: string): Promise<PersonaImportResult | ImportRefused | null> =>
      birdbrain.persona.import(personaId).catch((err: unknown) => {
        if (refusalCode(err, 'persona:import') !== 'PERSONA_BROWSER_OPEN') throw err
        return { refused: messageOf(err) }
      }),
    onSuccess: invalidate,
    meta: { action: 'import cookies' }
  })

  // The same import from an installed browser. Every refusal changed nothing and resolves with its
  // message, which the dialog and the row show in place of the toast.
  const importFromBrowser = useMutation({
    mutationFn: (
      params: ImportFromBrowserParams
    ): Promise<PersonaBrowserImportResult | ImportRefused> =>
      birdbrain.persona.importFromBrowser(params).catch((err: unknown) => {
        if (refusalCode(err, 'persona:importFromBrowser') === undefined) throw err
        return { refused: messageOf(err) }
      }),
    onSuccess: invalidate,
    meta: { action: 'import cookies from the browser' }
  })

  return { create, update, remove, importCookies, importFromBrowser }
}
