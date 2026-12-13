import { queryOptions, useMutation, useQueryClient } from '@tanstack/react-query'
import type { PersonaImportResult } from '@shared/types'
import { refusalCode, type CreatePersonaParams, type UpdatePersonaParams } from '@shared/ipc'
import { queryKeys } from '@renderer/lib/api/keys'
import { birdbrain } from '@renderer/lib/birdbrain'

export interface ImportRefused {
  refused: string
}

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
        return { refused: String((err as { message?: unknown }).message) }
      }),
    onSuccess: invalidate,
    meta: { action: 'import cookies' }
  })

  return { create, update, remove, importCookies }
}
